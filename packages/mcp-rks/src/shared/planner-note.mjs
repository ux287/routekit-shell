// A <storyId>.planner-note note holds Build-only data for an approved story.
// It is never a story. See backlog.fix.approved-story-refine-to-planner-note.
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import yaml from "js-yaml";
import { parseFrontmatter, splitNoteFrontmatter, joinNoteFrontmatter } from "./frontmatter.mjs";

export const PLANNER_NOTE_SUFFIX = ".planner-note";

export function isPlannerNoteId(id) {
  if (typeof id !== "string") return false;
  const bare = id.endsWith(".md") ? id.slice(0, -3) : id;
  return bare.endsWith(PLANNER_NOTE_SUFFIX);
}

export function plannerNoteIdFor(storyId) {
  return storyId + PLANNER_NOTE_SUFFIX;
}

// ── Part 2: the writer and the reader ──────────────────────────────────────────────────────────
//
// Each item is a `### <kind>: <path>` heading, then a fence tagged rks-anchor, rks-exemplar or
// rks-context. Prettier leaves fences with unknown language tags alone. The fence is longer than
// any backtick run inside it, so the content can never close it early.
//
// backlog.fix.planner-note-survives-prettier: a formatter may rewrite the heading (Prettier turns the
// `__tests__` in `### anchor: src/__tests__/x.mjs` into `**tests**`), so the item path is also written
// into the fence info string after the tag and one space, as `path=<encodeURIComponent(path)>`. The
// encoded value holds no whitespace, backtick, backslash or `&`, so CommonMark keeps it verbatim. The
// reader takes the path from there; the heading is kept for people. A fence with no `path=` (a note
// written before this change) takes its path from the heading.

/** The fence tag each item kind is written with. */
export const PLANNER_NOTE_KIND_TAGS = Object.freeze({
  anchor: "rks-anchor",
  exemplar: "rks-exemplar",
  "test-fix": "rks-exemplar",
  context: "rks-context",
  "multi-file-ack": "rks-context",
  "destructive-rewrite": "rks-context",
});

const FENCE_TAGS = new Set(Object.values(PLANNER_NOTE_KIND_TAGS));
const ITEM_HEADING = /^### ([a-z][a-z-]*): (.+)$/;
const FENCE_OPEN = /^(`{3,})(rks-[a-z]+)(?: path=(\S*))?$/;

/** The info-string value an item path is written as. Throws, naming the item, when it cannot be encoded. */
function encodePlannerNotePath(kind, itemPath) {
  try {
    return encodeURIComponent(String(itemPath));
  } catch (err) {
    throw new Error(`planner-note item "${kind}: ${String(itemPath)}": its path cannot be encoded for the fence info string (${err?.message || err})`);
  }
}

/** The path a `path=` value names, or null when it does not decode to a non-empty path. */
function decodePlannerNotePath(value) {
  if (typeof value !== "string" || value === "") return null;
  try {
    const decoded = decodeURIComponent(value);
    return decoded === "" ? null : decoded;
  } catch {
    return null;
  }
}

/** The line a project can add to .prettierignore so Prettier skips planner notes. Offered only. */
export const PLANNER_NOTE_PRETTIER_IGNORE_LINE = "notes/*" + PLANNER_NOTE_SUFFIX + ".md";

/** notes/<storyId>.planner-note.md, relative to the project root. */
export function plannerNoteRelPath(storyId) {
  return path.join("notes", plannerNoteIdFor(storyId) + ".md");
}

function plannerNoteFile(projectRoot, storyId, notesDir) {
  return path.join(notesDir || path.join(projectRoot, "notes"), plannerNoteIdFor(storyId) + ".md");
}

/** A fence of backticks longer than any backtick run in the content (at least three). */
export function plannerNoteFenceFor(content) {
  let longest = 0;
  for (const run of String(content).match(/`+/g) || []) longest = Math.max(longest, run.length);
  return "`".repeat(Math.max(3, longest + 1));
}

/** The text of one item: heading, blank line, tagged fence whose info string carries the encoded path. */
export function renderPlannerNoteItem({ kind, path: itemPath, content }) {
  const tag = PLANNER_NOTE_KIND_TAGS[kind];
  if (!tag) throw new Error(`unknown planner-note item kind: ${kind}`);
  const fence = plannerNoteFenceFor(content);
  return `### ${kind}: ${itemPath}\n\n${fence}${tag} path=${encodePlannerNotePath(kind, itemPath)}\n${content}\n${fence}`;
}

/** Identity of an item, used to add no item twice. */
export function plannerNoteItemKey({ kind, path: itemPath, content }) {
  return `${kind}\u0000${itemPath}\u0000${content}`;
}

/**
 * backlog.fix.restore-result-survives-formatter: compare a planner note rks wrote with the note a
 * commit hook (for example a formatter) left, by meaning rather than bytes. The note counts as the
 * same when all of these hold:
 *  - the committed frontmatter parses and its values deeply equal the written values;
 *  - the committed items (parsePlannerNoteItems, keyed by plannerNoteItemKey) are exactly the
 *    written items, counted per key: none added, dropped, duplicated or changed;
 *  - the committed note has no tagged fence outside every item that the written note did not
 *    have (`newOrphanFences`, body line and text);
 *  - when `disk` is given, the file on disk equals the committed text (the hook added back what it
 *    changed).
 * Text outside the frontmatter values and the items (blank lines, quote style, prose wrapping) may
 * differ. `changedItems` names every item added, dropped or changed, in the { item, file } form
 * the refine read-back reports as hookChangedItems. `failedChecks` names each check that failed
 * ("frontmatter", "items", "orphan_fences", "disk_differs_from_head", or "parse"/"unreadable").
 * Never throws: a parse error gives same: false.
 */
export function comparePlannerNoteTexts({ written, committed, disk = undefined }) {
  const asText = (t) => (Buffer.isBuffer(t) ? t.toString("utf8") : t);
  const w = asText(written);
  const c = asText(committed);
  const d = asText(disk);
  const diskMatches = d === undefined ? null : d === c;
  if (typeof w !== "string" || typeof c !== "string") {
    return { same: false, failedChecks: ["unreadable"], bytesEqual: false, frontmatterMatches: false, itemsMatch: false, diskMatches, changedItems: [], newOrphanFences: [] };
  }
  const parsedFrontmatter = (text) => {
    try {
      const split = splitNoteFrontmatter(text);
      if (split.frontmatter === null) return { ok: false };
      const data = yaml.load(split.frontmatter);
      return data && typeof data === "object" ? { ok: true, data } : { ok: false };
    } catch {
      return { ok: false };
    }
  };
  const fw = parsedFrontmatter(w);
  const fc = parsedFrontmatter(c);
  const frontmatterMatches = fw.ok && fc.ok && isDeepStrictEqual(fw.data, fc.data);
  const parsed = (text) => {
    const body = splitNoteFrontmatter(text).body;
    const { items, orphanFences } = parsePlannerNoteItems(body);
    const lines = String(body ?? "").split("\n");
    return { items, orphans: orphanFences.map((line) => ({ line, text: lines[line - 1] })) };
  };
  let pw;
  let pc;
  try {
    pw = parsed(w);
    pc = parsed(c);
  } catch (err) {
    return {
      same: false, bytesEqual: w === c, frontmatterMatches, itemsMatch: false, diskMatches, changedItems: [], newOrphanFences: [],
      failedChecks: ["parse"], parseError: err?.message || String(err),
    };
  }
  // Count each item key on both sides, so a duplicated or dropped copy of an item is seen too.
  const counts = new Map();
  const tally = (items, side) => {
    for (const item of items) {
      const key = plannerNoteItemKey(item);
      const entry = counts.get(key) || { item, written: 0, committed: 0 };
      entry[side] += 1;
      counts.set(key, entry);
    }
  };
  tally(pw.items, "written");
  tally(pc.items, "committed");
  const changedItems = [];
  const named = new Set();
  // An item whose count differs was dropped, changed (its old and new text both differ) or added.
  for (const { item, written: nw, committed: nc } of counts.values()) {
    if (nw === nc) continue;
    const label = `${item.kind}: ${item.path}`;
    if (named.has(label)) continue;
    named.add(label);
    changedItems.push({ item: label, file: item.path });
  }
  const itemsMatch = changedItems.length === 0;
  // A tagged fence outside every item that the written note did not have: something broke an item.
  const writtenOrphanTexts = pw.orphans.map((o) => o.text);
  const newOrphanFences = [];
  for (const orphan of pc.orphans) {
    const at = writtenOrphanTexts.indexOf(orphan.text);
    if (at >= 0) writtenOrphanTexts.splice(at, 1);
    else newOrphanFences.push(orphan);
  }
  // Which of the checks failed, so a caller can say why the note is not the same.
  const failedChecks = [];
  if (!frontmatterMatches) failedChecks.push("frontmatter");
  if (!itemsMatch) failedChecks.push("items");
  if (newOrphanFences.length > 0) failedChecks.push("orphan_fences");
  if (diskMatches === false) failedChecks.push("disk_differs_from_head");
  return {
    same: failedChecks.length === 0,
    failedChecks,
    bytesEqual: w === c,
    frontmatterMatches,
    itemsMatch,
    diskMatches,
    changedItems,
    newOrphanFences,
  };
}

// The items of a planner note body with the body lines each one spans (heading to closing fence).
function scanPlannerNoteItems(body) {
  const lines = String(body ?? "").split("\n");
  const found = [];
  const inItem = new Set();
  for (let i = 0; i < lines.length; i += 1) {
    const heading = ITEM_HEADING.exec(lines[i]);
    if (!heading) continue;
    let j = i + 1;
    while (j < lines.length && lines[j] === "") j += 1;
    const open = FENCE_OPEN.exec(lines[j] ?? "");
    if (!open || !FENCE_TAGS.has(open[2]) || PLANNER_NOTE_KIND_TAGS[heading[1]] !== open[2]) continue;
    // The fence's path= value wins over the heading text. One that does not decode leaves the fence
    // outside every item, so parsePlannerNoteItems reports it as an orphan fence (fail closed).
    let itemPath = heading[2];
    if (open[3] !== undefined) {
      itemPath = decodePlannerNotePath(open[3]);
      if (itemPath === null) continue;
    }
    let k = j + 1;
    while (k < lines.length && lines[k] !== open[1]) k += 1;
    if (k >= lines.length) continue;
    found.push({
      item: { kind: heading[1], path: itemPath, content: lines.slice(j + 1, k).join("\n"), fence: open[1], tag: open[2] },
      start: i,
      end: k,
    });
    for (let n = j; n <= k; n += 1) inItem.add(n);
    i = k;
  }
  return { lines, found, inItem };
}

/**
 * Parse the items of a planner note body. An item is a heading line, optional blank lines, an
 * opening tagged fence, and a closing line that is exactly the same fence. A tagged fence that is
 * not part of a whole item is reported in `orphanFences` (line numbers, 1-based in the body), so
 * a reader can tell that something rewrote the note.
 */
export function parsePlannerNoteItems(body) {
  const { lines, found, inItem } = scanPlannerNoteItems(body);
  const items = found.map(({ item }) => item);
  // A tagged fence line outside every parsed item: its heading or fence was changed.
  const orphanFences = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (!inItem.has(i) && /^\s*`{3,}\s*rks-[a-z]+/.test(lines[i])) orphanFences.push(i + 1);
  }
  return { items, orphanFences };
}

/**
 * Read notes/<storyId>.planner-note.md. Items are returned only when the note was written for this
 * story (forStory) and for the approval the story carries now (archSubject equals the story's
 * arch_subject). Otherwise the note is stale: `stale: true` and no items. A new approval therefore
 * ignores old content.
 *
 * `storyFrontmatter` may be passed when the caller has already read the story; otherwise the story
 * note is read here. Never throws: an unreadable note is reported as stale with a reason.
 */
export function readPlannerNote(projectRoot, storyId, { notesDir = null, storyFrontmatter = null } = {}) {
  const file = plannerNoteFile(projectRoot, storyId, notesDir);
  const relPath = plannerNoteRelPath(storyId);
  const none = { exists: false, stale: false, items: [], orphanFences: [], path: file, relPath, text: null, frontmatter: null };
  if (!storyId || typeof storyId !== "string" || !projectRoot) return none;
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (err) {
    if (err?.code === "ENOENT") return none;
    return { ...none, exists: true, stale: true, staleReason: "unreadable" };
  }
  let frontmatter = null;
  try {
    const split = splitNoteFrontmatter(text);
    frontmatter = split.frontmatter === null ? null : yaml.load(split.frontmatter);
  } catch {
    frontmatter = null;
  }
  const base = { ...none, exists: true, text, frontmatter };
  if (!frontmatter || typeof frontmatter !== "object") return { ...base, stale: true, staleReason: "frontmatter_unreadable" };
  let storyData = storyFrontmatter;
  if (!storyData) {
    try {
      const storyFile = path.join(notesDir || path.join(projectRoot, "notes"), storyId + ".md");
      storyData = parseFrontmatter(fs.readFileSync(storyFile, "utf8")).data || {};
    } catch {
      storyData = {};
    }
  }
  if (frontmatter.forStory !== storyId) return { ...base, stale: true, staleReason: "for_another_story" };
  const subject = storyData?.arch_subject;
  if (typeof subject !== "string" || subject === "" || frontmatter.archSubject !== subject) {
    return { ...base, stale: true, staleReason: "arch_subject_differs" };
  }
  const { items, orphanFences } = parsePlannerNoteItems(splitNoteFrontmatter(text).body);
  return { ...base, stale: false, items, orphanFences };
}

/**
 * The run or session a refine call ran under, for the section heading. Never the token itself:
 * a session is named by a short hash of its token.
 */
export function plannerNoteSectionLabel({ runId = null, sessionToken = null } = {}) {
  if (typeof runId === "string" && runId) return `run=${runId}`;
  if (typeof sessionToken === "string" && sessionToken) {
    return `session=${createHash("sha256").update(sessionToken).digest("hex").slice(0, 12)}`;
  }
  const envRun = process.env.RKS_DISPATCH_RUN_ID;
  if (typeof envRun === "string" && envRun) return `run=${envRun}`;
  return "session=none";
}

function freshPlannerNoteText(storyId, archSubject) {
  const fm = yaml.dump({
    id: plannerNoteIdFor(storyId),
    title: `Planner note for ${storyId}`,
    desc: "Build-only refine data for an approved story. Not a story.",
    forStory: storyId,
    archSubject,
  }, { lineWidth: -1, quotingType: '"', forceQuotes: true }).trim();
  return joinNoteFrontmatter(fm, `\n\nrks_refine_apply writes this note after ARCH approved ${storyId}, so the story itself never changes. ` +
    "The planner, plan_ready and plan review read it while archSubject matches the story's arch_subject.\n");
}

/**
 * The planner note text after one refine call: the current note (or a fresh one when there is none
 * or it is stale) plus ONE new section holding the items not already present.
 *
 * backlog.fix.planner-note-outdated-anchor-replaceable: `replaceAnchorsIn` maps a file path to that
 * file's text now (a Map or a plain object). For each such file, the current note's anchor items whose
 * text is no longer in the file are removed. Anchors still in the file, anchors of other files and
 * every other item kind are kept. The note is split with splitNoteFrontmatter, only the body changes,
 * and it is put back with joinNoteFrontmatter, so the frontmatter keeps its exact bytes.
 *
 * Returns { text, added, removed }. When nothing is new and nothing is removed, `text` is the current
 * text (or null when there is no current note), so the caller can see the result is byte-identical.
 */
export function buildPlannerNoteText({ storyId, archSubject, current, items, sectionLabel, replaceAnchorsIn = null, now = new Date() }) {
  const keep = current && current.exists && !current.stale && typeof current.text === "string";
  let keptText = keep ? current.text : null;
  const removed = [];
  if (keep && replaceAnchorsIn) {
    const fileTexts = replaceAnchorsIn instanceof Map ? replaceAnchorsIn : new Map(Object.entries(replaceAnchorsIn));
    const outdated = (item) => {
      if (item.kind !== "anchor" || !fileTexts.has(item.path)) return false;
      const fileText = fileTexts.get(item.path);
      return typeof fileText === "string" && (item.content === "" || !fileText.includes(item.content));
    };
    const split = splitNoteFrontmatter(current.text);
    const { lines, found } = scanPlannerNoteItems(split.body);
    const drop = new Set();
    for (const { item, start, end } of found) {
      if (!outdated(item)) continue;
      removed.push({ kind: item.kind, path: item.path, content: item.content });
      for (let n = start; n <= end; n += 1) drop.add(n);
      // The blank lines that separated the removed item from what follows go with it.
      for (let n = end + 1; n < lines.length && lines[n] === "" && n < lines.length - 1; n += 1) drop.add(n);
    }
    if (removed.length > 0) {
      // A "## Refinement" heading whose section lost an item and is left with only blank lines goes too.
      for (let h = 0; h < lines.length; h += 1) {
        if (!lines[h].startsWith("## Refinement ")) continue;
        let next = h + 1;
        while (next < lines.length && !lines[next].startsWith("## ")) next += 1;
        let emptied = true;
        let lostItem = false;
        for (let n = h + 1; n < next; n += 1) {
          if (drop.has(n)) lostItem = true;
          else if (lines[n] !== "") emptied = false;
        }
        if (!emptied || !lostItem) continue;
        for (let n = h; n < next && n < lines.length - 1; n += 1) drop.add(n);
      }
      // One trailing newline, as the builder writes it.
      const body = lines.filter((_, n) => !drop.has(n)).join("\n").replace(/\n+$/, "") + "\n";
      keptText = joinNoteFrontmatter(split.frontmatter, body);
    }
  }
  const removedKeys = new Set(removed.map(plannerNoteItemKey));
  const seen = new Set((keep ? current.items : []).map(plannerNoteItemKey).filter((key) => !removedKeys.has(key)));
  const added = [];
  for (const item of items) {
    const key = plannerNoteItemKey(item);
    if (seen.has(key)) continue;
    seen.add(key);
    added.push(item);
  }
  if (added.length === 0) return { text: keptText, added, removed };
  const baseText = keptText !== null ? keptText : freshPlannerNoteText(storyId, archSubject);
  const section = `## Refinement ${now.toISOString()} ${sectionLabel || "session=none"}\n\n` +
    added.map(renderPlannerNoteItem).join("\n\n") + "\n";
  return { text: baseText.trimEnd() + "\n\n" + section, added, removed };
}
