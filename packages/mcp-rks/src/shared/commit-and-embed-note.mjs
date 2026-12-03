/**
 * commitAndEmbedNote — atomic write → commit → embed for a single Dendron note.
 *
 * Two call shapes:
 *
 *   1. LEGACY (memory): { projectRoot, slug, content, title?, desc? }
 *      Writes notes/memories.<slug>.md, commits as `docs(memory): save <slug>`.
 *      Used by the /memory skill. Backward-compatible.
 *
 *   2. GENERAL (all dendron writes): { projectRoot, notePath, commitMessage,
 *      skipCommit?, skipEmbed? }
 *      Assumes the note is already on disk at `notePath` (the dendron tool
 *      handler called writeNoteRaw with {skipEmbed: true} first). This call
 *      stages → commits → embeds. Idempotent: if the working tree is clean
 *      for that path, no commit is created.
 *
 * Sequence (commit STRICTLY before embed):
 *   - (legacy only) writeNoteRaw(notePath, content, { skipEmbed: true })
 *   - git add <notePath>
 *   - git commit -m <message>  (skipped if nothing staged for that path)
 *   - runRagEmbed of the committed file (skipped if skipEmbed: true)
 *
 * Return envelope (general form): { ok, writeOk, commitOk, commitError?,
 * commitId?, notePath, ragEmbedWarning?, idempotent? }. Legacy form preserves
 * the original { ok, notePath, commitId, ragEmbedWarning?, error? } shape.
 * After a commit both forms add noteClean (true | false | null when git could not be read)
 * and dirtyPaths, plus commitWarning when a read or write after the commit went wrong.
 * commitOk says the commit happened; noteClean says the write is clean.
 *
 * Branch policy (backlog.fix.hook-memory-skill-contradiction): both forms refuse to
 * commit while the current branch is one of getProtectedBranches(projectRoot) — the
 * same topology-derived set rks_git_commit refuses on. branch-policy.yaml
 * (block_direct_commits_to) is NOT consulted. The general form checks AFTER its
 * skipCommit short-circuit; the legacy form checks BEFORE writing anything.
 *
 * No shell: every git call that carries a path, slug or message uses execFileSync argv.
 *
 * backlog.fix.dendron-writes-no-auto-commit
 */
import fs from "node:fs";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { writeNoteRaw, resolveNotesDir, frontmatterDefaults, formatWithFrontmatter } from "../dendron.mjs";
import { commitAndEmbed } from "./commit-and-embed.mjs";
import { appendProvenanceTrailer } from "./commit-provenance.mjs";
import { assertNotOnProtectedBranch } from "../server/branch-protection.mjs";

/**
 * The memory slug ALLOWLIST. One rule for both entry points (the legacy helper form
 * and the rks_memory_save tool, which delegates here). The slug becomes a single path
 * segment under `memories.`, so no separators, no leading dot, no `..`, and no shell
 * metacharacters or whitespace.
 */
export const MEMORY_SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export function isValidMemorySlug(slug) {
  return typeof slug === "string" && MEMORY_SLUG_RE.test(slug) && !slug.includes("..");
}

/** Current branch name, or null when detached / not a repo / unreadable. */
function readCurrentBranch(projectRoot) {
  try {
    const out = execFileSync("git", ["symbolic-ref", "--short", "-q", "HEAD"], {
      cwd: projectRoot,
      env: noteGitEnv(),
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
    return out || null;
  } catch {
    return null;
  }
}

/**
 * Returns an error string when the current branch is protected, else null.
 * Delegates to assertNotOnProtectedBranch so the protected set and the message are
 * exactly those rks_git_commit uses.
 */
function protectedBranchError(projectRoot) {
  const branch = readCurrentBranch(projectRoot);
  if (!branch) return null;
  try {
    assertNotOnProtectedBranch(projectRoot, branch, "commit");
    return null;
  } catch (err) {
    return err?.message || `refusing to commit on protected branch '${branch}'`;
  }
}

// ── Git state around a note commit (backlog.fix.note-write-leaves-stale-index) ──────────────────
//
// git runs the pre-commit hook of a path commit on a TEMPORARY index. A hook that rewrites and
// re-adds the note therefore updates HEAD and the file, but leaves the old text staged in the
// project index ("MM"). The code below records what was there before, checks what happened, and
// changes an index entry only while it is still exactly what this call staged. It never changes a
// file on disk.

// New read-only git calls are cut off after this; a timeout counts as "cannot be read". Calls that
// write the index, and `git commit`, get no limit: killing them can leave a lock file.
const READ_TIMEOUT_MS = 10_000;
const MAX_NEW_COMMITS = 50;
const MAX_BUFFER = 64 * 1024 * 1024;
const EMPTY_BLOBS = new Set([
  "e69de29bb2d1d6434b8b29ae775ad8c2e48c5391",
  "473a0f4c3be8a93681a267e3b1e9a7dcda1185436fe141f7749120a303721813",
]);
const INTENT_TO_ADD = 0x20000000;

const errText = (err) => err?.message || String(err);
const savedNotCommitted = (why) =>
  `${why}. The note is saved on disk but not committed; do not create it again.`;

/** The environment for note-write git calls: the project's own index, never an inherited one. */
export function noteGitEnv() {
  const env = { ...process.env };
  delete env.GIT_INDEX_FILE;
  return env;
}

/** Run one read-only git call. Throws when it cannot start, times out or exits non-zero. */
function readGit(projectRoot, args) {
  return execFileSync("git", args, {
    cwd: projectRoot,
    env: noteGitEnv(),
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: READ_TIMEOUT_MS,
    maxBuffer: MAX_BUFFER,
  });
}

/** Git prints and reads forward slashes, whatever the platform. */
const toGitPath = (rel) => rel.split(path.sep).join("/");

/** Folder of projectRoot inside its repository ("" at the root, else "sub/"). Throws if unreadable. */
function readPrefix(projectRoot) {
  return readGit(projectRoot, ["rev-parse", "--show-prefix"]).replace(/\r?\n$/, "");
}

/** The path from the repository root, as diff-tree, status and update-index --index-info use it. */
function repoPathOf(prefix, rel) {
  const full = path.posix.normalize(`${prefix}${toGitPath(rel)}`);
  if (full === ".." || full.startsWith("../") || path.posix.isAbsolute(full)) {
    throw new Error(`${rel} is outside the repository`);
  }
  return full;
}

/**
 * The HEAD commit id, or null when HEAD names a branch that clearly does not exist yet (no commits).
 * Throws on anything else: a broken branch or a failed read is not "no commits".
 */
export function readNoteHead(projectRoot) {
  const run = (args) => spawnSync("git", args, {
    cwd: projectRoot, env: noteGitEnv(), encoding: "utf8", timeout: READ_TIMEOUT_MS,
  });
  const fail = (r, what) => {
    throw new Error(`cannot read HEAD: ${what}: ${r.error ? errText(r.error) : String(r.stderr || "").trim() || `exit ${r.status}`}`);
  };
  const head = run(["rev-parse", "-q", "--verify", "HEAD"]);
  const id = String(head.stdout || "").trim();
  if (!head.error && head.status === 0 && id) return id;
  if (head.error || head.status !== 1) fail(head, "git rev-parse");
  const ref = run(["symbolic-ref", "-q", "HEAD"]);
  const name = String(ref.stdout || "").trim();
  if (ref.error || ref.status !== 0 || !name) fail(ref, "git symbolic-ref");
  // A missing branch prints nothing. A broken one prints a warning.
  const refs = run(["for-each-ref", "--format=%(refname)", name]);
  if (refs.error || refs.status !== 0 || String(refs.stdout).trim() || String(refs.stderr).trim()) {
    fail(refs, `${name} is not readable`);
  }
  return null;
}

/** Group `git ... -z` rows by write-set path. A row for any other path means we misread git. */
function byPath(rows, prefix, rels) {
  const relOf = new Map(rels.map((rel) => [repoPathOf(prefix, rel), rel]));
  const out = new Map(rels.map((rel) => [rel, []]));
  for (const { file, ...entry } of rows) {
    const rel = relOf.get(file);
    if (rel === undefined) throw new Error(`unexpected path from git: ${file}`);
    out.get(rel).push(entry);
  }
  return out;
}

function parseRow(row, re) {
  const m = re.exec(row);
  if (!m) throw new Error(`unexpected row from git: ${JSON.stringify(row.slice(0, 120))}`);
  return m;
}

/** Map rel -> [{ mode, id, stage, ita }] for the project index. Throws when it cannot be read. */
export function readNoteIndex(projectRoot, rels, prefix = readPrefix(projectRoot)) {
  const paths = rels.map(toGitPath);
  const rows = readGit(projectRoot, ["--literal-pathspecs", "ls-files", "-s", "-z", "--full-name", "--", ...paths])
    .split("\0").filter(Boolean)
    .map((row) => {
      const [, mode, id, stage, file] = parseRow(row, /^(\d{6}) ([0-9a-f]+) (\d)\t([\s\S]+)$/);
      return { file, mode, id, stage, ita: false };
    });
  // An intent-to-add entry always carries the empty blob, so only those need the flags.
  if (rows.some((r) => EMPTY_BLOBS.has(r.id))) {
    const text = readGit(projectRoot, ["--literal-pathspecs", "ls-files", "-s", "-z", "--full-name", "--debug", "--", ...paths]);
    const flags = new Map();
    const re = /(\d{6}) ([0-9a-f]+) (\d)\t([^\0]+)\0(?:  [^\n]*\n)*?  size: \d+\tflags: ([0-9a-f]+)\n/y;
    while (re.lastIndex < text.length) {
      const m = re.exec(text);
      if (!m) throw new Error("cannot read the index flags");
      flags.set(`${m[3]} ${m[4]}`, parseInt(m[5], 16));
    }
    for (const r of rows) {
      const f = flags.get(`${r.stage} ${r.file}`);
      if (f === undefined) throw new Error("the index changed while it was read");
      r.ita = (f & INTENT_TO_ADD) !== 0;
    }
  }
  return byPath(rows, prefix, rels);
}

/** Map rel -> { mode, id } or null for a commit's tree. Throws when it cannot be read. */
export function readNoteTree(projectRoot, commitId, rels, prefix = readPrefix(projectRoot)) {
  if (!commitId) return new Map(rels.map((rel) => [rel, null]));
  const rows = readGit(projectRoot, ["--literal-pathspecs", "ls-tree", "-z", "--full-name", commitId, "--", ...rels.map(toGitPath)])
    .split("\0").filter(Boolean)
    .map((row) => {
      const [, mode, , id, file] = parseRow(row, /^(\d{6}) (\w+) ([0-9a-f]+)\t([\s\S]+)$/);
      return { file, mode, id };
    });
  return new Map([...byPath(rows, prefix, rels)].map(([rel, list]) => [rel, list[0] || null]));
}

/** The blob id the file on disk would be staged as (clean filters applied). Throws if unreadable. */
export function hashNoteFile(projectRoot, rel) {
  return readGit(projectRoot, ["hash-object", "--", rel]).trim();
}

/**
 * Replace one path's index entries ([] removes it). Every stage changes under one index lock.
 * --index-info reads paths from the repository root, hence the prefix.
 */
export function writeNoteIndexEntry(projectRoot, rel, entries, prefix = readPrefix(projectRoot)) {
  const file = repoPathOf(prefix, rel);
  const zeros = "0".repeat(entries[0]?.id.length || 40);
  const lines = [`0 ${zeros}\t${file}`, ...entries.map((e) => `${e.mode} ${e.id} ${e.stage}\t${file}`)];
  execFileSync("git", ["update-index", "-z", "--index-info"], {
    cwd: projectRoot, env: noteGitEnv(), input: lines.map((l) => `${l}\0`).join(""), stdio: ["pipe", "pipe", "pipe"],
  });
}

const entryKey = (e) => `${e.mode} ${e.id} ${e.stage} ${e.ita ? "ita" : ""}`;
const sameEntries = (a, b) => a.length === b.length && a.every((e, i) => entryKey(e) === entryKey(b[i]));
const sameTree = (a, b) => (a === null || b === null ? a === b : a.mode === b.mode && a.id === b.id);
const treeAsEntries = (t) => (t ? [{ mode: t.mode, id: t.id, stage: "0", ita: false }] : []);

/** The tool's declared write set, relative to projectRoot. */
export function noteWriteSet(projectRoot, notePath, extraStagePaths) {
  const toRel = (p) => (path.isAbsolute(p) ? path.relative(projectRoot, p) : p);
  const writeSet = [toRel(notePath)];
  for (const extra of Array.isArray(extraStagePaths) ? extraStagePaths : []) {
    const rel = toRel(extra);
    if (rel && !writeSet.includes(rel)) writeSet.push(rel);
  }
  return writeSet;
}

/**
 * Record the git state before the first `git add` of a note write.
 * { ok: true, record } or { ok: false, error }. An unreadable state is never "no entry".
 */
export function takeNoteSnapshot(projectRoot, writeSet) {
  try {
    const prefix = readPrefix(projectRoot);
    const oldHead = readNoteHead(projectRoot);
    const record = {
      projectRoot, writeSet, prefix, oldHead,
      before: readNoteIndex(projectRoot, writeSet, prefix),
      headBefore: readNoteTree(projectRoot, oldHead, writeSet, prefix),
      staged: new Map(), // rel -> the entries this call staged
      unreadable: new Set(), // added, but the staged entry could not be read back
    };
    return { ok: true, record };
  } catch (err) {
    return { ok: false, error: savedNotCommitted(`cannot read the git state before staging (${errText(err)})`) };
  }
}

/** Call right after a successful `git add` of rel. */
export function recordStagedEntry(record, rel) {
  try {
    record.staged.set(rel, readNoteIndex(record.projectRoot, [rel], record.prefix).get(rel));
    record.unreadable.delete(rel);
  } catch {
    record.staged.delete(rel);
    record.unreadable.add(rel);
  }
}

function restoreIntentToAdd(record, rel, before, staged) {
  const { projectRoot, prefix } = record;
  if (!fs.existsSync(path.join(projectRoot, rel))) throw new Error("the file is gone");
  writeNoteIndexEntry(projectRoot, rel, [], prefix);
  try {
    execFileSync("git", ["add", "-N", "-f", "--", rel], { cwd: projectRoot, env: noteGitEnv(), stdio: "pipe" });
    const now = readNoteIndex(projectRoot, [rel], prefix).get(rel);
    if (!sameEntries(now, before)) throw new Error("the intent-to-add entry did not come back the same");
  } catch (err) {
    // Never leave the path without an entry.
    if (readNoteIndex(projectRoot, [rel], prefix).get(rel).length === 0) writeNoteIndexEntry(projectRoot, rel, staged, prefix);
    throw err;
  }
}

/**
 * Put index entries back when it is known that no commit of ours landed. Returns problems as text.
 * Each path: only while its entry is still exactly what this call staged.
 */
export function restoreNoteIndex(record, rels = record.writeSet) {
  const problems = [];
  const { projectRoot, prefix } = record;
  for (const rel of rels) {
    const staged = record.staged.get(rel);
    if (!staged) continue;
    const before = record.before.get(rel);
    try {
      const readNow = () => readNoteIndex(projectRoot, [rel], prefix).get(rel);
      if (sameEntries(before, staged)) continue;
      if (before.length > 0) {
        if (!sameEntries(readNow(), staged)) continue;
        if (before.length === 1 && before[0].ita) restoreIntentToAdd(record, rel, before, staged);
        else writeNoteIndexEntry(projectRoot, rel, before, prefix);
      } else if (record.headBefore.get(rel)) {
        if (sameEntries(readNow(), staged)) writeNoteIndexEntry(projectRoot, rel, [], prefix);
      } else {
        // A brand-new note stays staged, matching its file. An unreadable or deleted file leaves
        // the entry alone: it may hold the only copy of the text.
        let onDisk;
        try { onDisk = hashNoteFile(projectRoot, rel); } catch { continue; }
        if (staged.length === 1 && staged[0].id === onDisk) continue;
        if (!sameEntries(readNow(), staged)) continue;
        execFileSync("git", ["add", "--", rel], { cwd: projectRoot, env: noteGitEnv(), stdio: "pipe" });
      }
    } catch (err) {
      problems.push(`could not restore the index entry of ${rel}: ${errText(err)}`);
    }
  }
  return problems;
}

/**
 * Refresh stale index entries to HEAD and report whether the write set is clean.
 * { noteClean: true|false|null, dirtyPaths, warning? }. refreshRels limits what may be refreshed.
 */
function reconcileNoteIndex(record, refreshRels = record.writeSet) {
  const { projectRoot, prefix, writeSet } = record;
  const warnings = [];
  const done = (noteClean, dirtyPaths) =>
    ({ noteClean, dirtyPaths, ...(warnings.length > 0 ? { warning: warnings.join("; ") } : {}) });
  try {
    const tree = readNoteTree(projectRoot, readNoteHead(projectRoot), writeSet, prefix);
    const index = readNoteIndex(projectRoot, writeSet, prefix);
    const stale = refreshRels.filter((rel) => {
      const staged = record.staged.get(rel);
      if (!staged || !sameEntries(index.get(rel), staged)) return false;
      if (sameEntries(staged, treeAsEntries(tree.get(rel)))) return false;
      const onDisk = fs.lstatSync(path.join(projectRoot, rel), { throwIfNoEntry: false });
      const head = tree.get(rel);
      if (!head || !onDisk) return !head && !onDisk;
      return onDisk.isFile() && head.mode.startsWith("100") && hashNoteFile(projectRoot, rel) === head.id;
    });
    for (const rel of stale) {
      const now = readNoteIndex(projectRoot, [rel], prefix).get(rel);
      if (!sameEntries(now, record.staged.get(rel))) continue;
      try {
        writeNoteIndexEntry(projectRoot, rel, treeAsEntries(tree.get(rel)), prefix);
      } catch (err) {
        warnings.push(`could not refresh the index entry of ${rel}: ${errText(err)}`);
      }
    }
    const relOf = new Map(writeSet.map((rel) => [repoPathOf(prefix, rel), rel]));
    const dirty = readGit(projectRoot, [
      "--no-optional-locks", "--literal-pathspecs", "status", "--porcelain", "-z", "--no-renames", "--untracked-files=all",
      "--", ...writeSet.map(toGitPath),
    ]).split("\0").filter(Boolean).map((row) => relOf.get(row.slice(3)) ?? row.slice(3));
    return done(dirty.length === 0, dirty);
  } catch (err) {
    warnings.push(`cannot tell whether the note is clean: ${errText(err)}`);
    return done(null, []);
  }
}

/** Message as git stores it: no trailing whitespace, no runs of blank lines. */
const normalizeMessage = (m) => String(m).split("\n").map((l) => l.trimEnd()).join("\n").replace(/\n{3,}/g, "\n\n").trim();

function pathsOfCommit(projectRoot, id) {
  return readGit(projectRoot, ["diff-tree", "--no-commit-id", "--name-only", "-r", "--root", "-z", id]).split("\0").filter(Boolean);
}

/** Did our commit land? { kind: "none" | "ours" | "notFound" | "unknown", ... } */
function checkLanded(record, message) {
  const { projectRoot, prefix, oldHead, writeSet } = record;
  try {
    const newHead = readNoteHead(projectRoot);
    if (newHead === oldHead) return { kind: "none" };
    if (!newHead) return { kind: "notFound", newHead };
    const ids = readGit(projectRoot, ["rev-list", `--max-count=${MAX_NEW_COMMITS}`, newHead, ...(oldHead ? [`^${oldHead}`] : [])])
      .split("\n").filter(Boolean);
    const wanted = normalizeMessage(message);
    const mine = new Set(writeSet.map((rel) => repoPathOf(prefix, rel)));
    const ours = [];
    for (const id of ids) {
      const sameMessage = normalizeMessage(readGit(projectRoot, ["log", "-1", "--format=%B", id])) === wanted;
      const paths = pathsOfCommit(projectRoot, id);
      if (sameMessage && paths.some((p) => mine.has(p))) ours.push({ id, paths });
    }
    return ours.length === 1 ? { kind: "ours", ...ours[0] } : { kind: "notFound", newHead };
  } catch (err) {
    return { kind: "unknown", why: errText(err) };
  }
}

const withProblems = (text, problems) => [text, ...problems].join("; ");

/**
 * After `git commit` was tried and an error was raised: find out what happened, restore or
 * reconcile, and return the outcome in general-form fields. `errorText` describes the error.
 */
export function settleNoteCommit(record, message, errorText) {
  const landed = checkLanded(record, message);
  const failed = (commitError, extra = {}) => ({ ok: false, writeOk: true, commitOk: false, commitError, ...extra });
  if (landed.kind === "none") return failed(withProblems(errorText, restoreNoteIndex(record)));
  if (landed.kind === "unknown") {
    return failed(`${errorText}; the outcome is unknown: ${landed.why}. The index was left alone.`, { noteClean: null, dirtyPaths: [] });
  }
  if (landed.kind === "ours") {
    const { noteClean, dirtyPaths, warning } = reconcileNoteIndex(record);
    return {
      ok: true, writeOk: true, commitOk: true, commitId: landed.id, committedPaths: landed.paths,
      ragEmbedWarning: `the commit landed, but the RAG embed did not run after an error: ${errorText}`,
      noteClean, dirtyPaths, ...(warning ? { commitWarning: warning } : {}),
    };
  }
  const text = `${errorText}; HEAD moved from ${record.oldHead ?? "no commits"} to ${landed.newHead ?? "no commits"} and our commit was not found`;
  let tree;
  try {
    tree = readNoteTree(record.projectRoot, landed.newHead, record.writeSet, record.prefix);
  } catch (err) {
    return failed(`${text}; HEAD's entries cannot be read (${errText(err)}), so the index was left alone`, { noteClean: null, dirtyPaths: [] });
  }
  const changed = (rel) => !sameTree(tree.get(rel), record.headBefore.get(rel));
  const problems = restoreNoteIndex(record, record.writeSet.filter((rel) => !changed(rel)));
  const { noteClean, dirtyPaths, warning } = reconcileNoteIndex(record, record.writeSet.filter(changed));
  return failed(withProblems(text, warning ? [...problems, warning] : problems), { noteClean, dirtyPaths });
}

/**
 * Stage relPath and commit the write set. Shared by both forms; never throws. Returns general-form
 * fields without notePath. The snapshot is already taken.
 */
async function stageAndCommit({ record, relPath, message, skipEmbed, provenance, checkStaged }) {
  const { projectRoot, writeSet } = record;
  const env = noteGitEnv();
  const failed = (text, extra = {}) =>
    ({ ok: false, writeOk: true, commitOk: false, commitError: withProblems(text, restoreNoteIndex(record)), ...extra });
  const unreadable = () => failed(
    `not committed: the staged entry of ${[...record.unreadable].join(", ")} cannot be read back; the path may be staged`,
    { noteClean: null, dirtyPaths: [] },
  );
  let commitTried = false;
  try {
    if (record.unreadable.size > 0) return unreadable();
    try {
      execFileSync("git", ["add", "--", relPath], { cwd: projectRoot, env, stdio: "pipe" });
    } catch (err) {
      return failed(`git add failed: ${errText(err)}`);
    }
    recordStagedEntry(record, relPath);
    if (record.unreadable.size > 0) return unreadable();

    if (checkStaged) {
      // Idempotence: if nothing is staged for the write set, skip the commit. Only a READABLE,
      // empty check is idempotent.
      let staged;
      try {
        staged = readGit(projectRoot, ["diff", "--cached", "--name-only", "--", ...writeSet]).trim();
      } catch (err) {
        return failed(`cannot read what is staged: ${errText(err)}`);
      }
      if (!staged) return { ok: true, writeOk: true, commitOk: false, idempotent: true };
    }

    const result = { ok: true, writeOk: true, commitOk: true };
    const warnings = [];
    commitTried = true;
    if (skipEmbed) {
      // Bypass commitAndEmbed (which runs runRagEmbed) — do a raw git commit.
      // A trailing `-- <writeSet>` scopes it; anything else staged stays staged.
      execFileSync("git", ["commit", "-m", message, "--", ...writeSet], { cwd: projectRoot, env, stdio: "pipe" });
      // Exit 0: it landed. Nothing below may report it as failed.
      try {
        result.commitId = readGit(projectRoot, ["rev-parse", "HEAD"]).trim();
      } catch (err) {
        warnings.push(`committed, but the commit id cannot be read: ${errText(err)}`);
      }
      if (result.commitId) {
        // Read back from git, never echoed from the write set.
        try {
          result.committedPaths = pathsOfCommit(projectRoot, result.commitId);
        } catch (err) {
          warnings.push(`committed, but the list of committed paths cannot be read: ${errText(err)}`);
        }
      }
    } else {
      const done = await commitAndEmbed(projectRoot, message, { pathspec: writeSet, provenance, env });
      result.commitId = done.commitId;
      result.committedPaths = done.committedPaths;
      if (done.ragEmbedWarning !== undefined) result.ragEmbedWarning = done.ragEmbedWarning;
    }
    const { noteClean, dirtyPaths, warning } = reconcileNoteIndex(record);
    if (warning) warnings.push(warning);
    Object.assign(result, { noteClean, dirtyPaths });
    if (warnings.length > 0) result.commitWarning = warnings.join("; ");
    return result;
  } catch (err) {
    const text = `commit failed: ${errText(err)}`;
    return commitTried ? settleNoteCommit(record, message, text) : failed(text);
  }
}

export async function commitAndEmbedNote(args = {}) {
  // Detection: legacy memory form is signaled by `slug` (the primary
  // identifier), OR by `content` without `notePath` (a missing-slug caller
  // who still meant the memory form). The general form requires `notePath` +
  // `commitMessage` and never carries either `slug` or `content`.
  if (args.slug !== undefined || (args.content !== undefined && args.notePath === undefined)) {
    return commitAndEmbedNoteLegacyMemory(args);
  }
  return commitAndEmbedNoteGeneral(args);
}

// noteRecord: a caller that stages paths itself (commitDendronWriteResult) takes the snapshot first
// and passes its record. This form adds its own staged entries to the same record.
async function commitAndEmbedNoteGeneral({ projectRoot, notePath, commitMessage, skipCommit, skipEmbed, extraStagePaths, provenanceTool, noteRecord }) {
  if (!projectRoot || typeof projectRoot !== "string") {
    return { ok: false, writeOk: false, commitOk: false, commitError: "projectRoot is required" };
  }
  if (!notePath || typeof notePath !== "string") {
    return { ok: false, writeOk: false, commitOk: false, commitError: "notePath is required" };
  }
  if (!commitMessage || typeof commitMessage !== "string") {
    return { ok: false, writeOk: false, commitOk: false, commitError: "commitMessage is required" };
  }
  const relPath = path.isAbsolute(notePath) ? path.relative(projectRoot, notePath) : notePath;

  // THE WRITE SET, not "the file". A rename legitimately touches two paths, and the
  // caller declares them via extraStagePaths — which were staged upstream but invisible
  // here, so both the pre-check and the commit saw only relPath. The scope of a dendron
  // commit is the tool's own declared write set.
  const writeSet = noteWriteSet(projectRoot, notePath, extraStagePaths);

  if (skipCommit) {
    return { ok: true, writeOk: true, commitOk: false, notePath: relPath, skipped: true };
  }

  // Protected-branch refusal: AFTER the skipCommit short-circuit, BEFORE any git call.
  // The note is already on disk (the handler wrote it), so writeOk stays true.
  const branchError = protectedBranchError(projectRoot);
  if (branchError) {
    const commitError = noteRecord ? withProblems(branchError, restoreNoteIndex(noteRecord)) : branchError;
    return { ok: false, writeOk: true, commitOk: false, commitError, notePath: relPath };
  }

  // Stamped once, before the first `git add`: the commit and the "did it land" check use the same
  // text. The subject line is still commitMessage; the Rks-Provenance trailer follows.
  const provenance = { tool: provenanceTool, defaultTool: "commitAndEmbedNote" };
  const message = appendProvenanceTrailer(commitMessage, provenance);

  let record = noteRecord;
  if (!record) {
    const snapshot = takeNoteSnapshot(projectRoot, writeSet);
    if (!snapshot.ok) return { ok: false, writeOk: true, commitOk: false, commitError: snapshot.error, notePath: relPath };
    record = snapshot.record;
  }
  const result = await stageAndCommit({ record, relPath, message, skipEmbed, provenance, checkStaged: true });
  return { ...result, notePath: relPath };
}

async function commitAndEmbedNoteLegacyMemory({ projectRoot, slug, content, title, desc } = {}) {
  if (!projectRoot || typeof projectRoot !== "string") {
    return { ok: false, error: "commitAndEmbedNote: projectRoot is required" };
  }
  if (!slug || typeof slug !== "string") {
    return { ok: false, error: "commitAndEmbedNote: slug is required" };
  }
  // Allowlist BEFORE any write: a refused slug writes no file and makes no commit.
  if (!isValidMemorySlug(slug)) {
    return {
      ok: false,
      error: `commitAndEmbedNote: invalid slug ${JSON.stringify(slug)} — must match ${MEMORY_SLUG_RE} and contain no '..'`,
    };
  }
  if (typeof content !== "string") {
    return { ok: false, error: "commitAndEmbedNote: content must be a string" };
  }
  // Protected-branch refusal BEFORE writing: no file, no staged path, no commit.
  const branchError = protectedBranchError(projectRoot);
  if (branchError) {
    return { ok: false, error: branchError };
  }

  const notesDir = resolveNotesDir(projectRoot);
  const noteId = `memories.${slug}`;
  const notePath = path.join(notesDir, `${noteId}.md`);
  const relPath = path.relative(projectRoot, notePath);

  const fm = frontmatterDefaults({ id: noteId, title: title || slug, desc: desc || "" });
  const noteContent = formatWithFrontmatter(fm, content);

  try {
    writeNoteRaw(notePath, noteContent, { skipEmbed: true });
  } catch (err) {
    return { ok: false, error: `write failed: ${err.message || String(err)}` };
  }

  const provenance = { defaultTool: "rks_memory_save" };
  const message = appendProvenanceTrailer(`docs(memory): save ${slug}`, provenance);
  const snapshot = takeNoteSnapshot(projectRoot, [relPath]);
  if (!snapshot.ok) return { ok: false, error: snapshot.error, notePath: relPath };

  const { writeOk, commitOk, commitError, ...fields } = await stageAndCommit({
    record: snapshot.record, relPath, message, skipEmbed: false, provenance, checkStaged: false,
  });
  return { ...fields, ...(commitError ? { error: commitError } : {}), notePath: relPath };
}
