import fs from "node:fs";
import path from "node:path";
import { normalizeTargetFiles, inspectTargetFiles, findTargetFilesVocabularyViolation } from "./shared/normalize-target-files.mjs";


import { VALID_PHASES } from "./workflow/phases.mjs";
import { EMBED_LOCK_HELD_EXIT_CODE } from "@routekit/rag/embed-lock";
export { VALID_PHASES } from "./workflow/phases.mjs";

/**
 * Field to permitted-value vocabulary, enforced at the entry of BOTH dendron writers.
 *
 * backlog.fix.field-vocabulary-guard-parity: the phase check used to live inline inside
 * `updateField` only, so the array-valued router path through `updateFieldDirect` —
 * reached from server.mjs and agents/dendron.mjs, both of which dispatch on
 * `Array.isArray(value)` — met no guard at all, and `phase: ["not-a-real-phase"]` was
 * writable. One registry plus one helper called from both entry points gives the rule
 * exactly one home.
 *
 * Seeded with `phase` alone. A field absent from this map is untouched.
 */
export const FIELD_VOCABULARIES = {
  phase: VALID_PHASES,
};

// Fields that must always be stored as YAML arrays
export const ARRAY_FIELDS = new Set(["targetFiles", "dependsOn", "testFiles", "testRequirements", "baselineRedTests"]);

/**
 * Frontmatter fields owned exclusively by the `rks_arch_verdict` tool.
 *
 * backlog.fix.arch-reserved-fields-write-contract: guarding `arch_verdict` alone
 * guarded nothing. The verdict is a PURE FUNCTION of `arch_round` and the frozen
 * `arch_ledger`, so anything able to write those two could choose the verdict
 * without ever naming it — and the array-valued router path reached
 * `updateFieldDirect`, which carried no guard at all, so even `arch_verdict`
 * itself was writable as `["approved"]`.
 *
 * Reserved at the two write chokepoints rather than at their callers: there are
 * three call sites passing a caller-supplied field name (`server.mjs`,
 * `agents/dendron.mjs`, `agents/research.mjs`), and guarding inside the write
 * functions covers all three plus any future caller.
 *
 * `phase` is deliberately NOT reserved. Four production sites legitimately reset a
 * story to `arch-approved` (exec-start-durability, exec ×2, plan-ready), so
 * reserving it would not be a lockout but a re-assignment of phase-write
 * authority — a separate decision this contract does not settle.
 *
 * The `rks_arch_verdict` handler is unaffected: it reaches the note through
 * `writeNoteRaw` + `formatWithFrontmatter`, so the table never sees it.
 */
export const ARCH_RESERVED_FIELDS = new Set([
  "arch_verdict",
  "arch_round",
  "arch_ledger",
  "arch_deferred",
  "arch_findings_count",
  // backlog.fix.arch-ledger-subject-rebinding: the digest the ledger is bound to.
  // Reserved because the guard is exact-membership, not an arch_ prefix rule — an
  // unreserved arch_subject could be written with junk to force a rebase, or with
  // the current digest to SUPPRESS a legitimate one after amending a story, which
  // would make "reset is derived, never requested" false in both directions.
  "arch_subject",
  // backlog.fix.arch-subject-digest-whitespace-robust: the fingerprint version of arch_subject.
  // It selects which comparison applies, so an unreserved write could forge it.
  "arch_subject_version",
  // backlog.fix.arch-no-cumulative-round-bound-across-rebases: advisory cumulative cost.
  // Reserved for the same reason as arch_subject — the guard is exact membership, not an
  // arch_ prefix rule, so an unlisted arch_* field is forgeable by any direct field write.
  // Advisory does not mean unprotected: a forged trajectory would misreport review cost.
  "arch_total_rounds",
  "arch_round_findings",
  // backlog.fix.arch-cross-story-finding-batch-identity: advisory <findingKey>=<relatedStoryId>
  // relations. Reserved for the same exact-membership reason as the two fields above.
  "arch_finding_relations",
  // backlog.feat.guard-change-refused-before-build: the guard review ARCH sends with its verdict.
  // The approval key covers it, so a direct write could forge what the user is asked to approve.
  "arch_guard_review",
]);

/**
 * Identity of one array entry, for delta reporting.
 *
 * Key order must not decide identity: `targetFiles` entries are objects built by two
 * different normalizers, and a bare `JSON.stringify` would report an entry as removed
 * and re-added purely because `op` sorted before `path` on one side.
 */
function arrayEntryKey(entry) {
  if (entry === null || entry === undefined) return String(entry);
  if (Array.isArray(entry)) return `[${entry.map(arrayEntryKey).join(",")}]`;
  if (typeof entry !== "object") return String(entry);
  return JSON.stringify(
    Object.keys(entry)
      .sort()
      .map((k) => [k, arrayEntryKey(entry[k])]),
  );
}

/**
 * What a write is about to do to an `ARRAY_FIELDS` array.
 *
 * MULTISET, not set: removing one of two identical entries is a removal. A set
 * difference would report `["a"]` over `["a","a"]` as removing nothing, which is
 * exactly the silent loss this exists to surface.
 *
 * Exported so the comparison can be unit-tested directly, without driving a write —
 * the catch-fallback assignment inside `updateField` is otherwise awkward to reach.
 *
 * @returns {{beforeCount: number, afterCount: number, removed: unknown[]}}
 */
export function arrayFieldDelta(prior, next) {
  const before = Array.isArray(prior) ? prior : [];
  const after = Array.isArray(next) ? next : [];
  const remaining = new Map();
  for (const entry of after) {
    const key = arrayEntryKey(entry);
    remaining.set(key, (remaining.get(key) || 0) + 1);
  }
  const removed = [];
  for (const entry of before) {
    const key = arrayEntryKey(entry);
    const count = remaining.get(key) || 0;
    if (count > 0) remaining.set(key, count - 1);
    else removed.push(entry);
  }
  return { beforeCount: before.length, afterCount: after.length, removed };
}

/**
 * Coerce a value destined for an `ARRAY_FIELDS` member into the array the file will
 * actually hold, so the reported count and the serialized value cannot disagree.
 *
 * `updateField` already did this for the string door at its own call site; the direct
 * door did not, which is how a scalar could land in a field the schema calls a list.
 */
function coerceArrayFieldValue(value) {
  if (Array.isArray(value)) return value;
  if (value === undefined || value === null) return [];
  const str = String(value).trim();
  return str ? [str] : [];
}

/**
 * The refusal returned — never thrown — when a write would shrink an array field.
 *
 * RETURNED rather than thrown on purpose. `commitDendronWriteResult` short-circuits on
 * `innerResult.ok === false` and yields `writeOk: false` / `commitOk: false`; a throw
 * would bypass that and lose the structured payload a caller needs to recover.
 *
 * `afterCount` here is PROSPECTIVE — the count the rejected write would have produced.
 * Nothing was serialized, and the file still holds `beforeCount`. Reporting the file's
 * count instead would make the `afterCount < beforeCount` trigger unfireable.
 */
/**
 * Apply the array-shrink guard to the value FINALLY assigned to `fm[field]`.
 *
 * Deliberately sited after every assignment rather than at each of them. `updateField`
 * assigns in three places — the normal path, the array-coercion path, and a catch
 * fallback — and at the normal one the identifier holding the parsed value SHADOWS the
 * outer parse of the note, so a guard written there would compare the incoming value
 * with itself and never fire. Guarding the serialized value closes all three at once
 * and cannot be outflanked by a fourth.
 *
 * Keyed on `ARRAY_FIELDS` membership, NOT on `Array.isArray(value)`: the latter would
 * extend the guard to every array-valued field, including the reserved ARCH ones whose
 * ledger shrinks by design.
 *
 * Mutates `fm[field]` into its array form as a side effect, so the count reported is
 * the count the file will hold.
 *
 * @returns {null | {ok: false, delta: object} | {delta: object}}
 */
function guardArrayFieldWrite({ fm, field, priorArray, options }) {
  if (!ARRAY_FIELDS.has(field)) return null;
  fm[field] = coerceArrayFieldValue(fm[field]);
  const delta = arrayFieldDelta(priorArray, fm[field]);
  if (delta.afterCount < delta.beforeCount && (!options || options.acknowledgeRemoval !== true)) {
    return { ok: false, delta };
  }
  return { delta };
}

function arrayRemovalRefusal({ field, delta, notesDir, notePath, id }) {
  return {
    ok: false,
    error: "array_entries_removed",
    field,
    beforeCount: delta.beforeCount,
    afterCount: delta.afterCount,
    removed: delta.removed,
    path: path.relative(notesDir, notePath),
    id,
    detail:
      `Refusing to write '${field}': the incoming value holds ${delta.afterCount} entries where the note holds ${delta.beforeCount}, ` +
      `so ${delta.removed.length} would be lost. Nothing was written and nothing was committed. ` +
      `Re-read the field from the note, merge your change into the entries it actually holds, and write the whole array back — ` +
      `or pass acknowledgeRemoval true if the removal is intended.`,
  };
}

/**
 * Refuse a write to `id` before the note is read or touched, so a refused call leaves the
 * file byte-identical. backlog.fix.dendron-update-field-id-write-silently-discarded
 *
 * A note's id must match its filename, so changing it is a rename. The field writers below
 * re-assert the pre-write id after applying the field (`fm.id = id`), so before this guard a
 * write to `id` reported success while the old id stayed on disk. Renames go through
 * dendron_rename_note, or a frontmatter splice followed by a rename (archiveShippedStory,
 * cycle-complete mark_implemented).
 *
 * Takes no `options`: there is no internal caller to exempt, so no bypass is offered.
 */
function assertNotIdField(field) {
  if (field !== "id") return;
  throw new Error(
    `Direct writes to 'id' are refused: a note's id must match its filename, so changing it is a rename. Use dendron_rename_note, which renames the file and updates its id together. Nothing was written.`,
  );
}

/**
 * backlog.fix.reserved-key-line-in-authored-block: the ARCH-reserved fields, in ARCH_RESERVED_FIELDS order,
 * that `text` holds as a YAML key line: optional blanks or list dashes, the field name (optionally quoted),
 * optional blanks, then a colon, at the start of any line (the "m" flag, so every JavaScript line terminator
 * counts). The rule dendron_edit_note has applied to patch text since
 * backlog.feat.guard-change-refused-before-build (AC14), moved here unchanged.
 */
export function archReservedKeyLineFields(text) {
  const src = String(text ?? "");
  return [...ARCH_RESERVED_FIELDS].filter((field) => new RegExp(`^[ \\t-]*["']?${field}["']?[ \\t]*:`, "m").test(src));
}

/**
 * backlog.fix.reserved-key-line-in-authored-block: which lines of a note body are authored code rather than
 * note text. One entry per line of body.split("\n"); true means strictly inside a CLOSED authored region:
 * a column-0 line exactly "@@SEARCH" through the next column-0 line exactly "@@END" (the @@REPLACE marker
 * sits inside), or a column-0 fence opener (three backticks, optionally followed by an info string, never a
 * fourth backtick) through the next line that is exactly three backticks. Marker lines are outside.
 * Fails closed (no line is inside):
 * - for a region with no closing marker;
 * - for a whole body whose trimmed text begins with "---", because updateField, updateFieldDirect and
 *   updateFields lift a second frontmatter block at the top of the body into the frontmatter;
 * - for a whole body holding a carriage return, U+2028 or U+2029, which a regex or YAML reader may treat as
 *   a line break where split("\n") does not.
 */
export function authoredBlockLineMask(body) {
  const text = String(body ?? "");
  const lines = text.split("\n");
  const mask = new Array(lines.length).fill(false);
  if (text.trim().startsWith("---")) return mask;
  if (/[\r\u2028\u2029]/.test(text)) return mask;
  const fence = "`".repeat(3);
  let openKind = null;
  let openAt = -1;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (openKind === null) {
      if (line === "@@SEARCH") {
        openKind = "edit";
        openAt = i;
      } else if (line.startsWith(fence) && !line.startsWith(fence + "`")) {
        openKind = "fence";
        openAt = i;
      }
      continue;
    }
    if ((openKind === "edit" && line === "@@END") || (openKind === "fence" && line === fence)) {
      for (let j = openAt + 1; j < i; j++) mask[j] = true;
      openKind = null;
    }
  }
  return mask;
}

/**
 * backlog.fix.reserved-key-line-in-authored-block: the lines of a note body, in order, that hold an
 * ARCH-reserved key line and are not inside a closed authored region (authoredBlockLineMask).
 */
export function archReservedKeyLinesOutsideAuthoredBlocks(body) {
  const lines = String(body ?? "").split("\n");
  const mask = authoredBlockLineMask(body);
  return lines.filter((line, i) => mask[i] !== true && archReservedKeyLineFields(line).length > 0);
}

/**
 * Refuse a reserved-field write before the note is read or touched, so a refused
 * call leaves the file byte-identical.
 */
function assertNotReservedArchField(field, options) {
  if (!ARCH_RESERVED_FIELDS.has(field)) return;
  if (options && options.internalWriter === true) return;
  throw new Error(
    `Direct writes to '${field}' are refused. Use rks_arch_verdict, which computes the ARCH verdict from the frozen finding ledger and writes these fields itself.`,
  );
}

/**
 * Refuse an out-of-vocabulary field write before the note is read or touched, so a
 * refused call leaves the file byte-identical.
 *
 * Takes no `options`, deliberately. `assertNotReservedArchField` carries an
 * `internalWriter` escape hatch; a vocabulary violation has no legitimate internal
 * caller, so the signature simply offers nowhere for a bypass to be threaded.
 *
 * `Object.hasOwn` rather than a truthiness test: a bare `FIELD_VOCABULARIES[field]`
 * lookup resolves inherited keys such as `constructor` to a truthy non-array.
 */
function assertValidFieldVocabulary(field, value) {
  if (field === "channel") {
    throw new Error(
      "Direct writes to 'channel' are refused: a string or array value would replace the channel map. " +
        "Author channel: in the frontmatter passed to dendron_create_note, and record the remote key with setChannelKey (shared/channel-frontmatter.mjs).",
    );
  }
  if (!Object.hasOwn(FIELD_VOCABULARIES, field)) return;
  const vocabulary = FIELD_VOCABULARIES[field];
  if (!vocabulary.includes(value)) {
    throw new Error(`Invalid ${field} '${value}'. Valid ${field}s: ${vocabulary.join(", ")}`);
  }
}

export function resolveProjectRoot(explicitRoot) {
  if (explicitRoot && typeof explicitRoot === "string") {
    return path.resolve(explicitRoot);
  }
  // Guard env-derived roots with an existence check (mirrors envProjectRoot in
  // project-context.mjs). An unexpanded/stale value — e.g. a literal "${workspaceFolder}"
  // the editor never expanded — must NOT resolve to <cwd>/${workspaceFolder}; fall back to cwd.
  for (const envVar of ["ROUTEKIT_PROJECT_ROOT", "RKS_PROJECT_ROOT"]) {
    const raw = process.env[envVar] && String(process.env[envVar]).trim();
    if (!raw) continue;
    const resolved = path.resolve(raw);
    if (fs.existsSync(resolved)) return resolved;
    console.error(`[mcp] ${envVar} points to non-existent path: ${resolved} — ignoring, falling back to cwd`);
  }
  return process.cwd();
}

export function resolveNotesDir(projectRoot) {
  if (process.env.DENDRON_VAULT_PATH) {
    const raw = String(process.env.DENDRON_VAULT_PATH || "").trim();
    if (raw) return path.isAbsolute(raw) ? raw : path.resolve(projectRoot, raw);
  }
  if (process.env.ROUTEKIT_NOTES_DIR) {
    return path.resolve(projectRoot, process.env.ROUTEKIT_NOTES_DIR);
  }
  return path.join(projectRoot, "notes");
}

export function ensureDir(dirPath) {
  fs.mkdirSync(dirPath, { recursive: true });
}

export function readNoteRaw(notePath) {
  return fs.readFileSync(notePath, "utf8");
}

/**
 * Read and parse a note by its ID within a notes directory.
 * Returns { title, desc, content, ...frontmatter }.
 */
export function readNote(notesDir, noteId) {
  const notePath = path.join(notesDir, `${noteId}.md`);
  const raw = fs.readFileSync(notePath, "utf8");
  const parsed = parseFrontmatter(raw);
  return { ...parsed.data, content: parsed.content };
}

// Background-embed lifecycle state. Module-level so a burst of note writes
// collapses to ONE embedder instead of one per write.
//
// Exposed as `embedSettled()` because the spawn is deferred into an
// `import(...).then()` microtask — it happens AFTER writeNoteRaw returns, so a
// test asserting "no subprocess was spawned" immediately after the call passes
// against the BROKEN code too. There is no other handle to await.
let embedInFlight = null;

/** Resolves once any in-flight background embed has been dispatched. */
export function embedSettled() {
  return embedInFlight ?? Promise.resolve();
}

// Bound the child's lifetime. Incremental embeds are seconds; anything running
// far longer is wedged and must not linger at ~200MB.
const EMBED_TIMEOUT_MS = 120_000;

/**
 * Evaluated at CALL time, never captured in a module-scope const — `vi.mock`
 * hoisting would freeze a const before a test could vary it, silently making
 * the positive control unfalsifiable.
 */
function backgroundEmbedDisabled() {
  return Boolean(process.env.VITEST || process.env.RKS_SKIP_BACKGROUND_EMBED);
}

export function writeNoteRaw(notePath, content, options = {}) {
  ensureDir(path.dirname(notePath));
  // Atomic write: write to temp file then rename. Same-filesystem rename is
  // POSIX-atomic — the target file is never observed in a partial state, even
  // if the calling process is interrupted (max_turns timeout, crash, signal).
  // Prevents the data-loss class fixed in backlog.fix.dendron-write-atomicity.
  const tmpPath = notePath + ".tmp";
  fs.writeFileSync(tmpPath, content, "utf8");
  fs.renameSync(tmpPath, notePath);
  // Trigger background RAG embed to keep index fresh. Do not block main flow.
  // Skipped when the caller drives the embed itself after a commit (e.g.
  // commitAndEmbedNote — preserves "nothing embedded that's not committed"
  // by sequencing write → commit → embed).
  if (options.skipEmbed) return;
  // Never spawn a real embedder from a test run. Six bare writeNoteRaw calls in
  // the unit tier were each launching a full-corpus embed inside CI.
  if (backgroundEmbedDisabled()) return;
  // Single-flight: a Governor run performs many note writes, and each one used
  // to start its own embedder.
  if (embedInFlight) return;

  try {
    embedInFlight = import("node:child_process").then(({ spawn }) => {
      // `--files=` is REQUIRED, not cosmetic. embed.mjs filters argv with
      // `.startsWith('--files=')` and falls back to incrementalFiles: null —
      // i.e. a FULL-CORPUS re-index (lancedb + transformers, ~200MB, minutes) —
      // for anything else, including bare positional paths.
      const proc = spawn(
        process.execPath,
        ["packages/rag/src/embed.mjs", `--files=${notePath}`],
        {
          cwd: process.cwd(),
          stdio: "ignore",
          // Deliberately NOT detached. Detaching placed the child in its OWN
          // process group, so a signal to the parent's group never reached it —
          // which is how dozens of these survived as PID-1 orphans at ~200MB
          // for 20+ minutes, and why CI's SIGTERM left them running. Staying in
          // the parent's group means the child dies with the run. unref() alone
          // still keeps it off the event loop, so nothing blocks.
        },
      );
      proc.unref();

      const killTimer = setTimeout(() => {
        try { proc.kill("SIGTERM"); } catch { /* already gone */ }
      }, EMBED_TIMEOUT_MS);
      killTimer.unref?.();

      const clear = () => {
        clearTimeout(killTimer);
        embedInFlight = null;
      };
      // Observe the exit instead of dropping it: clear the latch, then report a lock refusal,
      // any other non-zero code, or a signal on stderr (the MCP stdout channel is untouched).
      proc.on("exit", (code, signal) => {
        clear();
        if (code === EMBED_LOCK_HELD_EXIT_CODE) {
          console.error(`[mcp] background embed of ${notePath} refused: RAG embed lock held by another embed; note not re-indexed`);
        } else if (code !== null && code !== undefined && code !== 0) {
          console.error(`[mcp] background embed of ${notePath} exited with code ${code}`);
        } else if (signal) {
          console.error(`[mcp] background embed of ${notePath} killed by signal ${signal}`);
        }
      });
      proc.on("error", clear);
    }).catch(() => {
      embedInFlight = null;
    });
  } catch (e) {
    embedInFlight = null;
    // ignore embed errors
  }
}

// Import from shared module for local use AND re-export for backwards compatibility
import { hasFrontmatter, parseFrontmatter, formatWithFrontmatter, spliceNoteFrontmatter, spliceNoteFrontmatterWithBody, splitNoteFrontmatter } from "./shared/frontmatter.mjs";
import { readChannel } from "./shared/channel-frontmatter.mjs";
import { plannerNoteIdFor } from "./shared/planner-note.mjs";
export { hasFrontmatter, parseFrontmatter, formatWithFrontmatter };

/**
 * backlog.fix.planner-note-moves-with-archived-story
 *
 * Move notes/<storyId>.planner-note.md to notes/<newStoryId>.planner-note.md and rewrite its `id`
 * and `forStory` to match, with a frontmatter splice (the body is carried through byte-for-byte).
 * Every path that archives a story calls this right after the story's own rename.
 *
 * Returns null when the story has no planner note, or when the two ids are the same. Never
 * overwrites: when the target already exists, nothing moves and an error is thrown. Makes no git
 * call: the caller stages { oldPath, newPath } with the story's own rename.
 *
 * @returns {{ oldPath: string, newPath: string } | null}
 */
export function movePlannerNoteWithStory(notesDir, storyId, newStoryId) {
  if (!storyId || !newStoryId || storyId === newStoryId) return null;
  const oldPath = path.join(notesDir, `${plannerNoteIdFor(storyId)}.md`);
  if (!fs.existsSync(oldPath)) return null;
  const newPlannerId = plannerNoteIdFor(newStoryId);
  const newPath = path.join(notesDir, `${newPlannerId}.md`);
  if (fs.existsSync(newPath)) throw new Error(`planner note ${newPath} already exists; ${oldPath} was not moved`);
  const raw = fs.readFileSync(oldPath, "utf8");
  const spliced = spliceNoteFrontmatter(raw, { id: newPlannerId, forStory: newStoryId });
  if (spliced !== null) fs.writeFileSync(oldPath, spliced);
  fs.renameSync(oldPath, newPath);
  return { oldPath, newPath };
}

export function frontmatterDefaults({ id, title, desc } = {}) {
  const now = Date.now();
  return {
    id: id || "untitled",
    title: title || id || "Untitled",
    desc: desc || "",
    created: now,
    updated: now,
  };
}


export function validateNoteFrontmatter(content) {
  const result = {
    ok: true,
    issues: [],
    data: null,
  };
  if (!hasFrontmatter(content)) {
    result.ok = false;
    result.issues.push({ code: "missing_frontmatter", message: "Missing YAML frontmatter" });
    return result;
  }
  try {
    const parsed = parseFrontmatter(content);
    result.data = parsed.data || {};
    const channelCheck = readChannel(result.data);
    if (!channelCheck.ok) {
      result.ok = false;
      result.issues.push(...channelCheck.issues);
    }
    const required = ["id", "title", "created", "updated"];
    for (const field of required) {
      if (result.data[field] === undefined || result.data[field] === null || result.data[field] === "") {
        result.ok = false;
        result.issues.push({ code: "missing_field", field, message: `Missing field: ${field}` });
      }
    }
    return result;
  } catch (error) {
    result.ok = false;
    result.issues.push({ code: "frontmatter_parse_error", message: error.message || String(error) });
    return result;
  }
}

export function canonicalIdFromFilename(filename) {
  const base = path.basename(filename);
  return base.replace(/\.md$/i, "");
}

export function findMatchingSchema(notesDir, filename) {
  try {
    // backlog.fix.schema-discovery-dendron-standard-filenames: accept BOTH filename
    // conventions. `<name>.schema.yml` is the legacy form child-project scaffolds still
    // ship (templates/app.web.react.spa/skeleton/notes/root.schema.yml), and
    // `schema.<name>.yml` is the Dendron-standard form this vault migrated to and that
    // dendron.yml registers by path. Matching only the legacy form meant
    // notes/schema.backlog.yml — the sole file whose id is `backlog` — was never a
    // candidate, so no backlog note ever received its template frontmatter.
    const candidates = (fs.readdirSync(notesDir) || []).filter(
      (f) => f.endsWith(".schema.yml") || (f.startsWith("schema.") && f.endsWith(".yml")),
    );
    for (const f of candidates) {
      const p = path.join(notesDir, f);
      const raw = String(fs.readFileSync(p, "utf8") || "");
      const idMatch = raw.match(/^[\s-]*id:\s*([\w.\-]+)/mi);
      const nsMatch = raw.match(/^[\s-]*namespace:\s*(true|false)/mi);
      const templateMatch = raw.match(/^[\s-]*template:\s*([\w.\-]+)/mi) || raw.match(/^[\s-]*template:\s*\n[\s\S]*?^[\s-]*id:\s*([\w.\-]+)/mi);
      const id = idMatch ? String(idMatch[1]).trim() : null;
      const namespace = nsMatch ? String(nsMatch[1]).trim() === "true" : false;
      const template = templateMatch ? String(templateMatch[1]).trim() : null;
      if (!id) continue;
      if (namespace) {
        if (String(filename) === id || String(filename).startsWith(`${id}.`)) {
          // Check for child schema match before returning parent
          const childTemplate = matchChildSchema(raw, id, String(filename));
          if (childTemplate) {
            return { id, template: childTemplate, raw, path: p };
          }
          return { id, template, raw, path: p };
        }
      }
      if (!namespace && template) {
        if (String(filename) === id || String(filename).startsWith(`${id}.`)) {
          return { id, template, raw, path: p };
        }
      }
    }
    return null;
  } catch (err) {
    return null;
  }
}

/**
 * Parse child schema entries from schema YAML and match against filename.
 * Children are defined as:
 *   children:
 *     - pattern: feat
 *       template: templates.backlog
 *     - pattern: fix
 *       template: templates.backlog-fix
 *
 * A filename like "backlog.fix.some-bug" matches child pattern "fix"
 * when the segment after the schema id matches the pattern.
 *
 * Returns the child template string if matched, null otherwise.
 */
function matchChildSchema(schemaRaw, schemaId, filename) {
  const suffix = filename.slice(schemaId.length + 1); // e.g. "fix.some-bug" from "backlog.fix.some-bug"
  if (!suffix) return null;
  const segment = suffix.split(".")[0]; // e.g. "fix"
  if (!segment) return null;

  // Extract children block from YAML using regex
  const childrenMatch = schemaRaw.match(/children:\s*\n((?:[\t ]+- .*\n?(?:[\t ]+\w.*\n?)*)*)/m);
  if (!childrenMatch) return null;

  const childrenBlock = childrenMatch[1];
  // Parse each child entry: "- pattern: X\n  template: Y"
  const childEntries = childrenBlock.matchAll(/- pattern:\s*([\w.\-]+)\s*\n\s*template:\s*([\w.\-]+)/g);
  for (const entry of childEntries) {
    const pattern = entry[1].trim();
    const childTemplate = entry[2].trim();
    if (segment === pattern) {
      return childTemplate;
    }
  }
  return null;
}

export function loadSchemaTemplate(notesDir, templateRef) {
  try {
    if (!templateRef) return null;
    const templateId = typeof templateRef === "string" ? templateRef : (templateRef && templateRef.id) || null;
    if (!templateId) return null;
    const templateFilename = `${templateId}.md`;
    const templatePath = path.join(notesDir, templateFilename);
    if (!fs.existsSync(templatePath)) return null;
    const raw = fs.readFileSync(templatePath, "utf8");
    const parsed = parseFrontmatter(raw);
    return { templatePath, parsed };
  } catch (err) {
    return null;
  }
}

export function mergeTemplateWithGenerated({ generated, templateParsed, content = "", id }) {
  const tmplFm = (templateParsed && templateParsed.data) || {};
  const tmplBody = (templateParsed && templateParsed.content) || "";
  const base = frontmatterDefaults({ id, title: generated.title || tmplFm.title || null, desc: generated.desc || tmplFm.desc || null });
  const merged = Object.assign({}, base, tmplFm || {}, generated || {});
  merged.id = id;
  merged.created = merged.created || base.created;
  merged.updated = Date.now();
  // Use provided content exclusively; template body is only a fallback
  const hasContent = content && String(content || "").trim();
  const body = hasContent
    ? String(content).trim()
    : (tmplBody && String(tmplBody || "").trim()) || "";
  return { merged, body };
}

export function parsePossibleArray(value) {
  // If it's not a string, return as-is (numbers/booleans/arrays already fine)
  if (typeof value !== "string") return value;
  let s = String(value || "").trim();
  if (!s) return value;

  // Handle double-encoded JSON from MCP transport
  // When MCP passes a JSON array string, transport may encode it as: "[\"a\"]"
  // We need to detect and unwrap this double-encoding
  if ((s.startsWith('"[') && s.endsWith(']"')) || (s.startsWith("'[") && s.endsWith("]'"))) {
    try {
      const unwrapped = JSON.parse(s);
      if (typeof unwrapped === "string" && unwrapped.startsWith("[")) {
        s = unwrapped; // Use the inner JSON array string
      }
    } catch (err) {
      // fall through to other parsing attempts
    }
  }

  // JSON array like: ["a","b"]
  if (s.startsWith("[") && s.endsWith("]")) {
    try {
      const parsed = JSON.parse(s);
      if (Array.isArray(parsed)) return parsed;
    } catch (err) {
      // Try single-quoted variant: ['a','b'] → ["a","b"]
      try {
        const normalized = s.replace(/'/g, '"');
        const parsed = JSON.parse(normalized);
        if (Array.isArray(parsed)) return parsed;
      } catch {
        // fall through to other parsing attempts
      }
    }
  }

  // YAML-style list: lines starting with '- '
  const lines = s.split(/\r?\n/).map((l) => l.trim());
  const listLines = lines.filter((l) => l.startsWith("- "));
  if (listLines.length) {
    return listLines.map((l) => {
      let v = l.replace(/^\-\s*/, "").trim();
      if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith('\'') && v.endsWith('\''))) {
        v = v.slice(1, -1);
      }
      return v;
    });
  }

  // Not an array representation, return original
  return value;
}

/**
 * Normalize a `targetFiles` array to the `{ path, op, desc?, reason? }` shape written to disk,
 * returning the inspection report so callers can surface what normalization discarded.
 *
 * backlog.feat.dendron-update-fields-multi-field: extracted verbatim from the two copies that
 * lived inline in `updateField` and `updateFieldDirect`, so `updateFields` resolves each value
 * through the exact code the single-field writers use rather than a third copy.
 */
/**
 * A targetFiles write whose entry carries an `op` outside {create, edit, delete} or an `action`
 * outside {CREATE, EDIT, DELETE}. backlog.fix.targetfiles-op-silently-rewritten-to-edit
 *
 * A distinct class so `resolveStringFieldValue` can rethrow it from the catch that otherwise
 * falls back to the raw string, and `updateFields` can turn it into a `refused` entry.
 */
class TargetFilesVocabularyError extends Error {
  constructor(violation) {
    super(violation.message);
    this.name = "TargetFilesVocabularyError";
    this.violation = violation;
  }
}

/** Refuse the whole targetFiles write, before any normalization can coerce the value. */
function assertTargetFilesVocabulary(entries) {
  const violation = findTargetFilesVocabularyViolation(entries);
  if (violation) throw new TargetFilesVocabularyError(violation);
}

function normalizeTargetFilesValue(entries) {
  // Every write door converges here, so the vocabulary refusal sits here too. It runs on the
  // RAW entries: the normalized output has already lost the submitted op.
  assertTargetFilesVocabulary(entries);
  // Report what normalization discards. The keys are still dropped — the write contract
  // is unchanged — but a caller no longer learns of the loss only by reading the note
  // back and diffing. See backlog.fix.dendron-update-field-drops-unknown-targetfile-keys.
  const inspected = inspectTargetFiles(entries);
  const value = inspected.normalized.map(t => {
    const obj = { path: t.path, op: t.action?.toLowerCase() || "edit" };
    if (t.desc) obj.desc = t.desc;
    if (t.reason) obj.reason = t.reason;
    return obj;
  });
  return { value, targetFilesReport: inspected };
}

/**
 * The value `updateFieldDirect` assigns for a pre-parsed (structured) value.
 * @returns {{value: unknown, targetFilesReport: object|null}}
 */
function resolveDirectFieldValue(field, value) {
  if (field === "targetFiles" && Array.isArray(value)) return normalizeTargetFilesValue(value);
  return { value, targetFilesReport: null };
}

/**
 * The value `updateField` assigns for a non-`body.*` field given a string-door value:
 * array-literal parsing, array-field coercion, then `targetFiles` normalization. A throw
 * anywhere falls back to the raw value, as the inline block always did.
 * @returns {{value: unknown, targetFilesReport: object|null}}
 */
function resolveStringFieldValue(field, value) {
  let targetFilesReport = null;
  try {
    let parsed = parsePossibleArray(value);
    // For known array fields, ensure the value is always an array
    if (ARRAY_FIELDS.has(field) && !Array.isArray(parsed)) {
      const str = String(parsed || "").trim();
      if (str.includes(",")) {
        parsed = str.split(",").map(s => s.trim()).filter(Boolean);
      } else if (str) {
        parsed = [str];
      } else {
        parsed = [];
      }
    }
    // Normalize targetFiles to consistent { path, op, desc } shape on write
    if (field === "targetFiles" && Array.isArray(parsed)) {
      // Same report on the JSON-string route. A fix confined to the shared normalizer
      // would be invisible here, which is why both call sites are touched.
      const normalized = normalizeTargetFilesValue(parsed);
      targetFilesReport = normalized.targetFilesReport;
      parsed = normalized.value;
    }
    return { value: parsed, targetFilesReport };
  } catch (err) {
    // A vocabulary refusal must not be swallowed into "write the raw string".
    if (err instanceof TargetFilesVocabularyError) throw err;
    return { value, targetFilesReport };
  }
}

/**
 * Update a frontmatter field with a pre-parsed value (no string parsing needed).
 * Used when the caller already has structured data (e.g., targetFiles as array of objects).
 */
export function updateFieldDirect(notesDir, filename, field, value, options = {}) {
  let _targetFilesReport = null;
  assertNotIdField(field);
  assertNotReservedArchField(field, options);
  assertValidFieldVocabulary(field, value);
  const safe = String(filename || "").trim();
  if (!safe) throw new Error("Invalid filename");
  const notePath = path.join(notesDir, safe.endsWith(".md") ? safe : `${safe}.md`);
  if (!fs.existsSync(notePath)) throw new Error(`Note not found: ${notePath}`);

  const raw = readNoteRaw(notePath);
  const parsed = parseFrontmatter(raw);
  if (!parsed) throw new Error("Failed to parse note frontmatter");

  const id = (parsed.data && parsed.data.id) || canonicalIdFromFilename(filename);
  let body = parsed.content || "";
  let fm = Object.assign({}, parsed.data || {});
  let _mergedDuplicate = false;

  const bodyTrimmed = body.trim();
  if (bodyTrimmed.startsWith("---")) {
    const secondParsed = parseFrontmatter(bodyTrimmed);
    if (secondParsed && secondParsed.data && Object.keys(secondParsed.data).length > 0) {
      fm = Object.assign({}, secondParsed.data, fm);
      body = secondParsed.content || "";
      _mergedDuplicate = true;
    }
  }

  // Sourced from the note's own frontmatter, BEFORE any assignment below. The caller's
  // input is not evidence of what the field held.
  const _priorArray = ARRAY_FIELDS.has(field) ? coerceArrayFieldValue(fm[field]) : null;

  const _resolved = resolveDirectFieldValue(field, value);
  _targetFilesReport = _resolved.targetFilesReport;
  value = _resolved.value;
  fm[field] = value;
  fm.id = id;
  fm.updated = Date.now();

  const _arrayDelta = guardArrayFieldWrite({ fm, field, priorArray: _priorArray, options });
  if (_arrayDelta && _arrayDelta.ok === false) {
    return arrayRemovalRefusal({ field, delta: _arrayDelta.delta, notesDir, notePath, id });
  }

  // backlog.fix.dendron-update-field-rewrites-untouched-frontmatter — splice only the written
  // field (+ `updated`, + `id` only when the note had none); every other frontmatter line and the
  // body stay byte-identical. A merged duplicate-frontmatter note is already corrupt and has no
  // single original block to preserve, so that repair path keeps the rebuild.
  const _updates = { [field]: fm[field], updated: fm.updated };
  if (!(parsed.data && parsed.data.id)) _updates.id = fm.id;
  const out = (!_mergedDuplicate && spliceNoteFrontmatter(raw, _updates)) || formatWithFrontmatter(fm, body);
  writeNoteRaw(notePath, out, options);

  const _result = { ok: true, path: path.relative(notesDir, notePath), id };
  if (_arrayDelta) {
    _result.field = field;
    _result.beforeCount = _arrayDelta.delta.beforeCount;
    _result.afterCount = _arrayDelta.delta.afterCount;
    _result.removed = _arrayDelta.delta.removed;
  }
  // Attached ONLY when something was actually discarded. An always-present empty array
  // would change the result shape for every write and break existing toEqual assertions,
  // and would also report "nothing dropped" as a positive claim on writes that never
  // normalized a targetFiles array at all.
  if (_targetFilesReport) {
    if (_targetFilesReport.droppedKeys.length > 0) _result.droppedKeys = _targetFilesReport.droppedKeys;
    if (_targetFilesReport.droppedEntries.length > 0) _result.droppedEntries = _targetFilesReport.droppedEntries;
  }
  return _result;
}

export function updateField(notesDir, filename, field, value, options = {}) {
  let _targetFilesReport = null;
  assertNotIdField(field);
  assertNotReservedArchField(field, options);
  assertValidFieldVocabulary(field, value);
  const safe = String(filename || "").trim();
  if (!safe) throw new Error("Invalid filename");
  const notePath = path.join(notesDir, safe.endsWith(".md") ? safe : `${safe}.md`);
  if (!fs.existsSync(notePath)) throw new Error(`Note not found: ${notePath}`);

  const raw = readNoteRaw(notePath);
  const parsed = parseFrontmatter(raw);
  if (!parsed) throw new Error("Failed to parse note frontmatter");

  const id = (parsed.data && parsed.data.id) || canonicalIdFromFilename(filename);
  let body = parsed.content || "";
  let fm = Object.assign({}, parsed.data || {});

  // Fix corrupted notes with duplicate frontmatter blocks
  let _mergedDuplicate = false;
  let _rawBody = splitNoteFrontmatter(raw).body;
  const bodyTrimmed = body.trim();
  if (bodyTrimmed.startsWith("---")) {
    const secondParsed = parseFrontmatter(bodyTrimmed);
    if (secondParsed && secondParsed.data && Object.keys(secondParsed.data).length > 0) {
      fm = Object.assign({}, secondParsed.data, fm);
      body = secondParsed.content || "";
      _mergedDuplicate = true;
    }
  }

  // Captured BEFORE the assignment block below, because `parsed` is rebound inside it to
  // hold the INCOMING value — a guard reading that identifier at the assignment site
  // would compare the incoming array with itself.
  const _priorArray = ARRAY_FIELDS.has(field) ? coerceArrayFieldValue(fm[field]) : null;

  if (String(field || "").startsWith("body.")) {
    const bodyField = String(field).slice(5);
    const pattern = new RegExp(`(\\*\\*${bodyField}\\*\\*:\\s*)([^\\n]+)`, "i");
    if (pattern.test(body)) {
      body = body.replace(pattern, `$1${value}`);
      _rawBody = _rawBody.replace(pattern, `$1${value}`);
    } else {
      throw new Error(`Body field '${bodyField}' not found`);
    }
  } else {
    const _resolved = resolveStringFieldValue(field, value);
    _targetFilesReport = _resolved.targetFilesReport;
    fm[field] = _resolved.value;
  }

  fm.id = id;
  fm.updated = Date.now();

  const _arrayDelta = guardArrayFieldWrite({ fm, field, priorArray: _priorArray, options });
  if (_arrayDelta && _arrayDelta.ok === false) {
    return arrayRemovalRefusal({ field, delta: _arrayDelta.delta, notesDir, notePath, id });
  }

  // Splice, as in updateFieldDirect. A body.* write changes body text only, so its frontmatter
  // write is `updated` alone (+ `id` when absent), and the body edit is applied to the raw body.
  const _isBodyField = String(field || "").startsWith("body.");
  const _updates = _isBodyField ? { updated: fm.updated } : { [field]: fm[field], updated: fm.updated };
  if (!(parsed.data && parsed.data.id)) _updates.id = fm.id;
  const _split = splitNoteFrontmatter(raw);
  const _spliced = _split.frontmatter === null ? null : spliceNoteFrontmatter(raw, _updates);
  const out = (!_mergedDuplicate && _spliced !== null)
    ? (_isBodyField ? _spliced.slice(0, _spliced.length - _split.body.length) + _rawBody : _spliced)
    : formatWithFrontmatter(fm, body);
  writeNoteRaw(notePath, out, options);

  const _result = { ok: true, path: path.relative(notesDir, notePath), id };
  if (_arrayDelta) {
    _result.field = field;
    _result.beforeCount = _arrayDelta.delta.beforeCount;
    _result.afterCount = _arrayDelta.delta.afterCount;
    _result.removed = _arrayDelta.delta.removed;
  }
  // Attached ONLY when something was actually discarded. An always-present empty array
  // would change the result shape for every write and break existing toEqual assertions,
  // and would also report "nothing dropped" as a positive claim on writes that never
  // normalized a targetFiles array at all. DISTINCT from `removed` above: normalization
  // discarding an unknown per-entry key is not an entry disappearing.
  if (_targetFilesReport) {
    if (_targetFilesReport.droppedKeys.length > 0) _result.droppedKeys = _targetFilesReport.droppedKeys;
    if (_targetFilesReport.droppedEntries.length > 0) _result.droppedEntries = _targetFilesReport.droppedEntries;
  }
  return _result;
}

/**
 * Set several frontmatter fields in ONE write. backlog.feat.dendron-update-fields-multi-field
 *
 * Each field goes through the single-field writers' own checks and value resolution — the
 * ARCH-reserved refusal, the vocabulary/channel refusal, `resolveStringFieldValue` for a string
 * value or `resolveDirectFieldValue` for an array (mirroring the `dendron_update_field`
 * handler's `Array.isArray(value)` dispatch), and the array-shrink guard — and every written key
 * is emitted by the same `spliceNoteFrontmatter` call `updateField` uses, so a field's line is
 * byte-identical to the line the single-field tool would write for the same value.
 *
 * ALL-OR-NOTHING. Every field is evaluated before anything is written, so the refusal names
 * every refused field with a reason, not just the first. A refusal is RETURNED (`ok: false`),
 * never thrown, so the caller keeps the structured `refused` list and the note stays
 * byte-identical. `body.*` fields are refused: they edit body text, not frontmatter, and have
 * no place in a frontmatter batch.
 *
 * `acknowledgeRemoval` applies to every array field in the call.
 *
 * @returns {{ok: true, path: string, id: string, fields: object[]}
 *          | {ok: false, error: "fields_refused", refused: object[], path: string, id: string, detail: string}}
 */
export function updateFields(notesDir, filename, fields, options = {}) {
  if (!fields || typeof fields !== "object" || Array.isArray(fields)) throw new Error("fields must be an object of field -> value");
  const entries = Object.entries(fields);
  if (entries.length === 0) throw new Error("fields must name at least one field");
  const safe = String(filename || "").trim();
  if (!safe) throw new Error("Invalid filename");
  const notePath = path.join(notesDir, safe.endsWith(".md") ? safe : `${safe}.md`);
  if (!fs.existsSync(notePath)) throw new Error(`Note not found: ${notePath}`);

  const refused = [];
  const accepted = [];
  for (const [field, value] of entries) {
    if (String(field).startsWith("body.")) {
      refused.push({ field, reason: "body_field_unsupported", detail: `'${field}' edits body text, not frontmatter. Use dendron_update_field for body.* fields.` });
      continue;
    }
    try {
      assertNotIdField(field);
    } catch (err) {
      refused.push({ field, reason: "id_field_refused", detail: err.message });
      continue;
    }
    try {
      assertNotReservedArchField(field, options);
    } catch (err) {
      refused.push({ field, reason: "arch_reserved_field", detail: err.message });
      continue;
    }
    try {
      assertValidFieldVocabulary(field, value);
    } catch (err) {
      refused.push({ field, reason: "invalid_field_value", detail: err.message });
      continue;
    }
    accepted.push([field, value]);
  }

  const raw = readNoteRaw(notePath);
  const parsed = parseFrontmatter(raw);
  if (!parsed) throw new Error("Failed to parse note frontmatter");

  const id = (parsed.data && parsed.data.id) || canonicalIdFromFilename(filename);
  let body = parsed.content || "";
  let fm = Object.assign({}, parsed.data || {});

  // Same duplicate-frontmatter repair as updateField.
  let _mergedDuplicate = false;
  const bodyTrimmed = body.trim();
  if (bodyTrimmed.startsWith("---")) {
    const secondParsed = parseFrontmatter(bodyTrimmed);
    if (secondParsed && secondParsed.data && Object.keys(secondParsed.data).length > 0) {
      fm = Object.assign({}, secondParsed.data, fm);
      body = secondParsed.content || "";
      _mergedDuplicate = true;
    }
  }

  const fieldReports = [];
  for (const [field, value] of accepted) {
    // Sourced from the note's own frontmatter, before this field's assignment.
    const _priorArray = ARRAY_FIELDS.has(field) ? coerceArrayFieldValue(fm[field]) : null;
    let _resolved;
    try {
      _resolved = Array.isArray(value) ? resolveDirectFieldValue(field, value) : resolveStringFieldValue(field, value);
    } catch (err) {
      if (!(err instanceof TargetFilesVocabularyError)) throw err;
      refused.push({ field, reason: "invalid_field_value", detail: err.message });
      continue;
    }
    fm[field] = _resolved.value;
    const _arrayDelta = guardArrayFieldWrite({ fm, field, priorArray: _priorArray, options });
    if (_arrayDelta && _arrayDelta.ok === false) {
      const refusal = arrayRemovalRefusal({ field, delta: _arrayDelta.delta, notesDir, notePath, id });
      refused.push({
        field,
        reason: refusal.error,
        beforeCount: refusal.beforeCount,
        afterCount: refusal.afterCount,
        removed: refusal.removed,
        detail: refusal.detail,
      });
      continue;
    }
    const report = { field };
    if (_arrayDelta) {
      report.beforeCount = _arrayDelta.delta.beforeCount;
      report.afterCount = _arrayDelta.delta.afterCount;
      report.removed = _arrayDelta.delta.removed;
    }
    const tfr = _resolved.targetFilesReport;
    if (tfr) {
      if (tfr.droppedKeys.length > 0) report.droppedKeys = tfr.droppedKeys;
      if (tfr.droppedEntries.length > 0) report.droppedEntries = tfr.droppedEntries;
    }
    fieldReports.push(report);
  }

  if (refused.length > 0) {
    return {
      ok: false,
      error: "fields_refused",
      refused,
      path: path.relative(notesDir, notePath),
      id,
      detail:
        `Refused ${refused.length} of ${entries.length} field(s): ${refused.map((r) => r.field).join(", ")}. ` +
        `Nothing was written and nothing was committed. Fix or drop the refused fields and resend the whole call.`,
    };
  }

  fm.id = id;
  fm.updated = Date.now();

  const _updates = {};
  for (const { field } of fieldReports) _updates[field] = fm[field];
  _updates.updated = fm.updated;
  if (!(parsed.data && parsed.data.id)) _updates.id = fm.id;
  const _spliced = splitNoteFrontmatter(raw).frontmatter === null ? null : spliceNoteFrontmatter(raw, _updates);
  const out = (!_mergedDuplicate && _spliced !== null) ? _spliced : formatWithFrontmatter(fm, body);
  writeNoteRaw(notePath, out, options);

  return { ok: true, path: path.relative(notesDir, notePath), id, fields: fieldReports };
}

export function editNote(notesDir, filename, newBody, options = {}) {
  const safe = String(filename || "").trim();
  if (!safe) throw new Error("Invalid filename");
  const notePath = path.join(notesDir, safe.endsWith(".md") ? safe : `${safe}.md`);
  if (!fs.existsSync(notePath)) throw new Error(`Note not found: ${notePath}`);

  const raw = readNoteRaw(notePath);
  const parsed = parseFrontmatter(raw);
  if (!parsed) throw new Error("Failed to parse note frontmatter");

  const id = (parsed.data && parsed.data.id) || canonicalIdFromFilename(filename);
  let fm = Object.assign({}, parsed.data || {});
  fm.id = id;
  fm.updated = Date.now();

  // Splice `updated` (+ `id` only when absent); the new body keeps today's emitted form.
  const _updates = { updated: fm.updated };
  if (!(parsed.data && parsed.data.id)) _updates.id = fm.id;
  const out = spliceNoteFrontmatterWithBody(raw, _updates, newBody) || formatWithFrontmatter(fm, newBody);
  writeNoteRaw(notePath, out, options);

  return { ok: true, path: path.relative(notesDir, notePath), id };
}

/**
 * Mark a backlog story as implemented and move to z_implemented namespace.
 * Updates the id field to match the new filename hierarchy.
 */
export function markImplemented(notesDir, filename, commitId, options = {}) {
  const safe = String(filename || "").trim();
  if (!safe) throw new Error("Invalid filename");
  const notePath = path.join(notesDir, safe.endsWith(".md") ? safe : `${safe}.md`);
  if (!fs.existsSync(notePath)) throw new Error(`Note not found: ${notePath}`);

  const raw = readNoteRaw(notePath);
  const parsed = parseFrontmatter(raw);
  if (!parsed) throw new Error("Failed to parse note frontmatter");

  const originalId = (parsed.data && parsed.data.id) || canonicalIdFromFilename(filename);

  // Compute new filename with z_implemented prefix
  const baseFilename = safe.endsWith(".md") ? safe.slice(0, -3) : safe;
  const newFilename = baseFilename.includes("z_implemented")
    ? baseFilename
    : baseFilename.replace(/^backlog\./, "backlog.z_implemented.");

  // Update the id field to match the new filename hierarchy
  const newId = originalId.includes("z_implemented")
    ? originalId
    : originalId.replace(/^backlog\./, "backlog.z_implemented.");

  let fm = Object.assign({}, parsed.data || {});
  fm.id = newId;
  fm.updated = Date.now();
  if (commitId) {
    fm.implementedCommit = commitId;
  }

  // Splice id/updated/implementedCommit; the body is carried through byte-for-byte.
  const _updates = { id: fm.id, updated: fm.updated };
  if (commitId) _updates.implementedCommit = fm.implementedCommit;
  const out = spliceNoteFrontmatter(raw, _updates) || formatWithFrontmatter(fm, parsed.content);
  const newPath = path.join(notesDir, `${newFilename}.md`);

  // Write to new location
  writeNoteRaw(newPath, out, options);

  // Remove old file if different
  if (notePath !== newPath) {
    fs.unlinkSync(notePath);
  }

  // backlog.fix.planner-note-moves-with-archived-story: the planner note moves with its story.
  // The story is already archived here, so a failed planner move is reported, never thrown.
  let plannerNote = null;
  let plannerNoteError;
  try {
    plannerNote = movePlannerNoteWithStory(notesDir, baseFilename, newFilename);
  } catch (err) {
    plannerNoteError = err?.message || String(err);
  }

  return {
    ...(plannerNoteError ? { plannerNoteError } : {}),
    ok: true,
    path: path.relative(notesDir, newPath),
    id: newId,
    oldPath: path.relative(notesDir, notePath),
    plannerNote: plannerNote
      ? { oldPath: path.relative(notesDir, plannerNote.oldPath), newPath: path.relative(notesDir, plannerNote.newPath) }
      : null,
  };
}

