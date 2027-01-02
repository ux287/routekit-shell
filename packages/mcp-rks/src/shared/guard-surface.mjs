// The one definition of "this file is a guard", and the one decision about whether a story that
// touches a guard may be built. Every unknown answers "guard" or "refuse", never "allow".
import { isUserOnlySystemFile } from '../../../hooks/lib/user-only-system-files.mjs';

// Folders end with "/". Everything under them is a guard.
export const GUARD_PATHS = Object.freeze([
  'CLAUDE.md',
  '.claude/',
  '.cursor/',
  '.rks/',
  '.routekit/',
  'packages/hooks/',
  'packages/mcp-rks/src/',
  'packages/cli/src/cli/guard.js',
  // `routekit system-file apply` writes user-only system files after a signed approval
  // (backlog.feat.system-file-signed-apply-rail).
  'packages/cli/src/cli/system-file.js',
  'packages/cli/bin/routekit.js',
  'templates/',
  // Entry points and the manifests that name them: which server code runs, and what env it keeps.
  'packages/mcp-rks/bin/',
  'packages/mcp-rks/package.json',
  'packages/cli/package.json',
  'package.json',
  '.mcp.json',
  // What puts hooks in place, arms the pre-commit scan, and checks it in CI.
  '.github/workflows/',
  'scripts/sync-hooks.mjs',
  'scripts/install-git-hooks.mjs',
  'scripts/vendor-project.mjs',
  'scripts/vendor-rks.sh',
  'scripts/guardrails/',
  // CLI code that writes hooks and permissions into a project, or checks provenance.
  'packages/cli/src/project/',
  'packages/cli/src/plugin/',
  'packages/cli/src/provenance/',
  'packages/cli/src/cli/dispatch.js',
  // The RAG path resolver the server's RAG context imports (rag-context.mjs:5 imports getRagPaths
  // from the relative path ../../cli/src/rag/config.mjs). It decides which index the planner's
  // context is read from. Found by the AC37 import walk during the off-rail build (amendment of 2026-12-14).
  'packages/cli/src/rag/config.mjs',
  // Modules outside the server that its gates call.
  'packages/rag/package.json',
  'packages/rag/src/index.mjs',
  'packages/rag/src/tools.mjs',
  'packages/rag/src/capability-token.mjs',
  'packages/rag/src/capability-profiles.mjs',
  // The one protected-path rule (backlog.fix.rag-embed-refuses-secret-bearing-paths). The content
  // egress policy imports it, and so does the RAG embedder, so narrowing it changes what both refuse.
  'packages/rag/src/protected-paths.mjs',
  // The .env* floor runExhaustiveSearch applies with or without the caller's rule
  // (backlog.fix.agent-read-tools-honor-read-policy). tools.mjs imports it, so narrowing it changes what
  // exhaustive search reads.
  'packages/rag/src/dotenv-family.mjs',
  // The RAG embedder: it decides which files enter the index rks_rag_query serves, refuses
  // secret-bearing paths and purges their rows (same story).
  'packages/rag/src/embed.mjs',
  'packages/telemetry/package.json',
  'packages/telemetry/src/redact.mjs',
  // Shareable telemetry exports: export.mjs:18 imports redactValue and redactEvent, so it decides what
  // is scrubbed from a file the user attaches to an issue.
  'packages/telemetry/src/export.mjs',
  // The telemetry barrel and the event store. index.mjs:33 re-exports the redaction core and index.mjs:34
  // exports export.mjs; index.mjs:7 exports storage.mjs, which scrubs secrets from every stored event
  // (storage.mjs:3 imports redactEventSecretsOnly, applied at storage.mjs:46). By the export.mjs rule above,
  // both decide what is scrubbed, so both are guards (ARCH version-2 finding E(b)).
  'packages/telemetry/src/index.mjs',
  'packages/telemetry/src/storage.mjs',
  // Outside the server, run or read by it: the process runner every run_command goes through
  // (exec/command-runner.mjs:6 and :1354), and the secret-scan binary pin (preflight.mjs:819,
  // install-git-hooks.mjs:31).
  'scripts/lib/spawn-managed.mjs',
  'scripts/gitleaks-pin.json',
]);

// What rks installs into a project that uses it (a child) to enforce its rules there. In a child, a
// story that changes any of these is refused outright: no review and no approval clears it (AC43).
// In a routekit copy each of these is also a guard, so a routekit copy is never guarded less than a
// child. 'packages/mcp-rks/' is here so that a child cannot create the marker that would make it
// look like a routekit copy (AC45).
export const RKS_OWNED_IN_CHILD = Object.freeze([
  '.routekit/',
  '.rks/',
  '.claude/',
  // The three files rks writes under .cursor/ in a child (cursor-mcp.mjs:13, cursor-hooks.mjs:4,
  // cursor-rules.mjs:14), not the whole folder: the child's own Cursor files stay its own (user decision
  // 2026-12-14). GUARD_PATHS keeps '.cursor/' whole for a routekit copy.
  '.cursor/mcp.json',
  '.cursor/hooks.json',
  '.cursor/rules/rks-dispatcher.mdc',
  '.codex/',
  '.vscode/mcp.json',
  '.mcp.json',
  'routekit/',
  'tools/routekit-shell/',
  'scripts/vitest-runner.mjs',
  'scripts/lib/spawn-managed.mjs',
  // The test configs attach installs (bootstrap.mjs:272, :275; rks-owned at content-only.mjs:39-40) and
  // that exec's scoped test runs use (doctor.mjs:1258, bootstrap.mjs:267) (ARCH version-2 finding E(a)).
  'vitest.config.unit.mjs',
  'vitest.config.base.mjs',
  'packages/mcp-rks/',
]);

// Files a child owns whose rks-managed section only is locked (AC50). The rest of the file is the child's.
export const CHILD_SECTION_LOCKED = Object.freeze(['CLAUDE.md']);

// The boundary, byte-equal to CLAUDE_MD_MANAGED_BEGIN and CLAUDE_MD_MANAGED_END in
// packages/cli/src/project/claude-md-managed.mjs:7-8 (a test asserts the equality; that file is a guard).
export const MANAGED_BEGIN =
  '<!-- rks-managed:begin (routekit project upgrade rewrites everything from here to rks-managed:end; put your own rules outside these markers) -->';
export const MANAGED_END = '<!-- rks-managed:end -->';

/**
 * The rks-managed block of a file's text: { block: null } when the file has no marker at all,
 * { block } (begin line through end line, verbatim) when it has exactly one begin line before exactly
 * one end line, and { malformed: true } otherwise. Any other line that contains "rks-managed:" is
 * malformed too, so a near-copy of a marker cannot open a second boundary. null text means no file.
 */
export function parseManagedBlock(text) {
  if (text === null) return { block: null };
  if (typeof text !== 'string') return { malformed: true };
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const begins = [];
  const ends = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trimEnd();
    if (line === MANAGED_BEGIN) begins.push(i);
    else if (line === MANAGED_END) ends.push(i);
    else if (line.includes('rks-managed:')) return { malformed: true };
  }
  if (begins.length === 0 && ends.length === 0) return { block: null };
  if (begins.length !== 1 || ends.length !== 1 || begins[0] >= ends[0]) return { malformed: true };
  return { block: lines.slice(begins[0], ends[0] + 1).join('\n') };
}

/**
 * Why a change to a section-locked file in a child is refused, or null when it is not (AC50, AC51).
 * before/after are the file's text before the run or session and after it, or null when absent.
 * Refused: either side malformed; a block before that is missing or differs after; a block after
 * that was not there before. Text outside the block may change freely.
 */
export function managedBlockChange(before, after) {
  const a = parseManagedBlock(before);
  const b = parseManagedBlock(after);
  if (a.malformed) return 'boundary_unparseable_before';
  if (b.malformed) return 'boundary_unparseable_after';
  if (a.block === null && b.block !== null) return 'managed_block_added';
  if (a.block !== null && b.block === null) return 'managed_block_removed';
  if (a.block !== b.block) return 'managed_block_changed';
  return null;
}

export const SECTION_LOCK_MESSAGE =
  'This change touches the rks-managed section of CLAUDE.md (the lines from <!-- rks-managed:begin to ' +
  '<!-- rks-managed:end -->, markers included), or its markers cannot be parsed. In a project that uses rks ' +
  'that section is not changed through rks, and no approval clears this. Edit only the lines outside the ' +
  'markers. To change rks, either change your own local copy of routekit or file a bug or enhancement ' +
  'request with rks-core.';

// Exact files inside a guard folder that are known not to be guards. Adding one is a guard change,
// because this file is itself under a guard folder.
export const NOT_GUARD_FILES = Object.freeze([]);

// backlog.fix.bare-commit-refuses-guard-paths: the guard files rks renders from another guard file, each
// with its source. Each reaches a commit only through the off-rail ship, whose render gate checks it
// against its source; no runGitCommit route commits one, whatever scope its caller declares.
export const GENERATED_GUARD_FILES = Object.freeze([
  Object.freeze({ path: '.cursor/hooks.json', source: '.claude/settings.json' }),
  Object.freeze({ path: '.cursor/rules/rks-shell-dispatcher.mdc', source: 'CLAUDE.md' }),
]);

// Imports from the server or the hooks that resolve to a file that is not a guard, each with the
// reason it decides no refusal. The import test (AC37) fails on any import that is neither a guard
// nor listed here. The build adds any further @routekit/telemetry/* entry the test finds, with a
// reason; it may not add the specifiers AC38 names (the gate-called rag and redact modules, and
// @routekit/telemetry, @routekit/telemetry/storage and @routekit/telemetry/export, which resolve to
// guards above).
export const GUARD_IMPORT_EXEMPT = Object.freeze([
  { specifier: '@routekit/telemetry/collector', reason: 'records events; decides no refusal' },
  { specifier: '@routekit/telemetry/query', reason: 'reads recorded events for reports' },
  { specifier: '@routekit/telemetry/reports', reason: 'reads recorded events for reports' },
  { specifier: '@routekit/telemetry/analysis', reason: 'reads recorded events for reports' },
  { specifier: '@routekit/telemetry/digest', reason: 'reads recorded events for reports' },
  { specifier: '@routekit/telemetry/cost-report', reason: 'reads recorded events for reports' },
  { specifier: '@routekit/rag/embed-lock', reason: 'an exit-code constant for the embed lock' },
  { specifier: '@routekit/rag/memory-rank', reason: 'ranks retrieval results' },
  { specifier: '@routekit/rag/query-expander', reason: 'expands retrieval queries' },
  { specifier: '@routekit/rag/reranker', reason: 'ranks retrieval results' },
]);

export const GUARD_RESULTS = Object.freeze(['kept', 'stricter', 'weaker', 'cannot_tell']);

export const WEAKER_MESSAGE =
  'This change makes a guard weaker, so rks will not build it. Keep the refusal and fix what makes ' +
  'it hard to work with: pass the missing input, ask the user, or name the right tool.';

/** Repo-relative path with "/" separators and no "." or ".." parts, or null when it has no such form. */
export function normalizeRepoPath(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  const raw = value.trim().replace(/\\/g, '/');
  if (raw.startsWith('/') || /^[A-Za-z]:/.test(raw)) return null;
  const parts = [];
  for (const part of raw.split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') {
      if (parts.length === 0) return null;
      parts.pop();
    } else {
      parts.push(part);
    }
  }
  return parts.length > 0 ? parts.join('/') : null;
}

/** True when the path is a guard. A path that cannot be read counts as a guard, and so does every user-only system file. */
export function isGuardPath(value) {
  const file = normalizeRepoPath(value);
  if (file === null) return true;
  // backlog.feat.system-file-signed-apply-rail: checked before NOT_GUARD_FILES, so no exemption drops one.
  if (isUserOnlySystemFile(file)) return true;
  if (NOT_GUARD_FILES.includes(file)) return false;
  return matchesAny(file, GUARD_PATHS) || matchesAny(file, RKS_OWNED_IN_CHILD);
}

/** Case-insensitive match of a normalized path against a list. Folder entries end with "/". */
function matchesAny(file, list) {
  const lower = file.toLowerCase();
  return list.some((entry) => {
    const guard = entry.toLowerCase();
    return guard.endsWith('/') ? lower === guard.slice(0, -1) || lower.startsWith(guard) : lower === guard;
  });
}

/**
 * Why a targetFiles entry names no file, or null when it names one. An entry names its file only as a
 * non-empty string or as an object whose `path` is a non-empty string. `file`, `name` and `target` are
 * not read, so an entry keyed by them is refused by name instead of being read as the path "undefined".
 */
function unreadableTargetReason(t) {
  if (typeof t === 'string') return t.trim() === '' ? 'is an empty string' : null;
  if (t === null || t === undefined || typeof t !== 'object' || Array.isArray(t)) {
    const kind = t === null ? 'null' : t === undefined ? 'missing' : Array.isArray(t) ? 'a list' : `a ${typeof t}`;
    return `is ${kind}, not a path string or an object with a path key`;
  }
  const keys = `keys: ${Object.keys(t).join(', ') || 'none'}`;
  if (!Object.hasOwn(t, 'path')) return `has no path key (${keys})`;
  if (typeof t.path !== 'string') return `has a path that is not a string (${keys})`;
  return t.path.trim() === '' ? `has an empty path (${keys})` : null;
}

/** The guard_targets_unreadable message naming every entry that names no file, or null when there is none. */
function unreadableTargetsMessage(targetFiles) {
  const problems = [];
  for (let i = 0; i < targetFiles.length; i += 1) {
    const why = unreadableTargetReason(targetFiles[i]);
    if (why !== null) problems.push(`entry ${i} ${why}`);
  }
  if (problems.length === 0) return null;
  return `rks cannot tell whether this story touches a guard, because a targetFiles entry names its file only as a string or as an object's string path key: ${problems.join('; ')}.`;
}

/** True when, in a child project, the path is one rks installed there. A path that cannot be read counts. */
export function isRksOwnedInChild(value) {
  const file = normalizeRepoPath(value);
  if (file === null) return true;
  return matchesAny(file, RKS_OWNED_IN_CHILD);
}

/**
 * The guard_review_incomplete message naming every guard target in `paths`, in the order given.
 * One target keeps the single-file wording.
 */
function incompleteReviewMessage(paths) {
  if (paths.length === 1) return `ARCH has not compared this story with ${paths[0]} as it is today. Re-run /arch.`;
  return `ARCH has not compared this story with these ${paths.length} guard files as they are today: ${paths.join(', ')}. Re-run /arch.`;
}

/**
 * The sentence naming a guard target whose quote check could not run, with the error it threw. The
 * error is the check's own refusal text (quoteIsInFile's "content withheld: ..." names the path and the
 * egress rule, never file content); the quote and the file are not included.
 */
function uncheckedReviewMessage({ file, error }) {
  return `The guard check for ${file} could not run (${error}).`;
}

/**
 * May this story be built? Pure: the caller supplies what it read.
 * - quoteInFile(file, quote) returns true only when the quote is in the file on disk.
 * - fileExists(file) lets a truly new file skip the quote; one that already exists still needs it.
 * - approvedKey is the key recorded by `routekit guard approve`; currentKey covers the story text
 *   and the guard review as they are now.
 */
export function decideGuardClearance({ targetFiles, guardReview, quoteInFile, fileExists, approvedKey, currentKey, anchorError, approvalRecord } = {}) {
  const refuse = (reason, message, files = []) => ({ clear: false, reason, message, files });
  if (!Array.isArray(targetFiles) || targetFiles.length === 0) {
    return refuse('guard_targets_unreadable', 'The story has no readable targetFiles, so rks cannot tell whether it touches a guard.');
  }
  const targets = targetFiles.map((t) => (typeof t === 'string' ? { path: t } : t || {}));
  const unreadable = unreadableTargetsMessage(targetFiles);
  if (unreadable !== null) return refuse('guard_targets_unreadable', unreadable);
  const guards = targets.filter((t) => isGuardPath(t.path));
  const files = guards.map((t) => String(t.path));
  if (guards.length === 0) return { clear: true, reason: 'no_guard_files', files };

  const review = Array.isArray(guardReview) ? guardReview.filter((r) => r && typeof r === 'object') : [];
  const weaker = review.filter((r) => r.result === 'weaker').map((r) => String(r.file));
  // backlog.feat.guard-review-gate-reports-every-missing-file: every guard target is checked before
  // any refusal is returned, so one refusal names every target without a complete entry.
  const reviewComplete = (target) => {
    const wanted = normalizeRepoPath(target.path);
    const entries = wanted === null ? [] : review.filter((r) => normalizeRepoPath(r.file) === wanted);
    return entries.length > 0 && entries.every((r) => {
      if (!GUARD_RESULTS.includes(r.result)) return false;
      if (typeof r.after !== 'string' || !r.after.trim()) return false;
      if (target.op === 'create' && fileExists?.(wanted) === false) return true;
      return typeof r.today === 'string' && r.today.trim() !== '' && quoteInFile?.(wanted, r.today) === true;
    });
  };
  if (weaker.length > 0) {
    // guard_weakened keeps precedence, so the refusal is already decided. Every guard target is still
    // checked so the same refusal names the targets without a complete entry. A quote check that throws
    // is not an incomplete entry: the check could not run. Its target goes in uncheckedFiles with the
    // error text it threw, and the message says so; it cannot turn this refusal into anything else.
    const incompleteFiles = [];
    const uncheckedFiles = [];
    for (const t of guards) {
      try {
        if (!reviewComplete(t)) incompleteFiles.push(String(t.path));
      } catch (err) {
        uncheckedFiles.push({ file: String(t.path), error: String(err?.message || err) });
      }
    }
    const parts = [WEAKER_MESSAGE];
    if (incompleteFiles.length > 0) parts.push(incompleteReviewMessage(incompleteFiles));
    for (const unchecked of uncheckedFiles) parts.push(uncheckedReviewMessage(unchecked));
    return { ...refuse('guard_weakened', parts.join(' '), weaker), incompleteFiles, uncheckedFiles };
  }

  // A quote check that throws still throws here, as before; every caller refuses with guard_check_failed.
  const incomplete = guards.filter((t) => !reviewComplete(t)).map((t) => String(t.path));
  if (incomplete.length > 0) {
    return refuse('guard_review_incomplete', incompleteReviewMessage(incomplete), incomplete);
  }

  // No enrolled key, or an anchor that cannot be trusted: nothing can approve, and nothing falls back.
  if (typeof anchorError === 'string' && anchorError !== '') {
    return refuse('guard_approval_unverifiable', `This story changes a guard, and no approval can be verified. ${anchorError}`, files);
  }
  const approved = typeof currentKey === 'string' && currentKey !== '' && approvedKey === currentKey;
  if (!approved) {
    const state = Object.hasOwn(APPROVAL_RECORD_TEXT, approvalRecord) ? approvalRecord : 'unknown';
    return {
      ...refuse('guard_change_needs_user', `This story changes a guard. ${APPROVAL_RECORD_TEXT[state]} The user must read it, run \`routekit guard approve <storyId>\`, then enter their enrolled security key's PIN and touch the key.`, files),
      approvalRecord: state,
    };
  }
  return { clear: true, reason: 'user_approved', files };
}

// What the guard_change_needs_user refusal says about the stored record (AC47). Text only: every state
// refuses the same way, and only a valid signature over the current key clears (AC25).
const APPROVAL_RECORD_TEXT = Object.freeze({
  missing: 'No approval is recorded.',
  signature_invalid: 'An approval record exists, but it does not verify as an approval of this story signed by an enrolled security key with its PIN and touch, so it does not count.',
  stale: 'The recorded approval was signed for an earlier version of this story or its guard review, so it does not count.',
  unknown: 'Whether an approval is recorded was not checked.',
});

export const CHILD_REFUSAL_MESSAGE =
  'This story changes files that rks installed into this project to enforce its rules. A project that uses ' +
  'rks does not change them through rks, and no approval clears this. To change rks, either change your own ' +
  'local copy of routekit (the routekit repo, where the guard review and your enrolled security key apply), ' +
  'or file a bug or enhancement request with rks-core. Remove these files from targetFiles to build the rest.';

/** May this story be built in a child project? Pure. No review and no approval clears an rks-owned file (AC43). */
export function decideChildGuardClearance({ targetFiles } = {}) {
  if (!Array.isArray(targetFiles) || targetFiles.length === 0) {
    return { clear: false, reason: 'guard_targets_unreadable', message: 'The story has no readable targetFiles, so rks cannot tell whether it touches a guard.', files: [] };
  }
  const targets = targetFiles.map((t) => (typeof t === 'string' ? { path: t } : t || {}));
  const unreadable = unreadableTargetsMessage(targetFiles);
  if (unreadable !== null) return { clear: false, reason: 'guard_targets_unreadable', message: unreadable, files: [] };
  const owned = targets.filter((t) => isRksOwnedInChild(t.path)).map((t) => String(t.path));
  if (owned.length === 0) return { clear: true, reason: 'no_guard_files', files: [] };
  return { clear: false, reason: 'guard_change_in_child', message: `${CHILD_REFUSAL_MESSAGE} Files: ${owned.join(', ')}.`, files: owned };
}

/**
 * The paths among `paths` that one rks_exec run may not write (AC41, AC42). In a routekit copy that is
 * every guard path not in allowedGuardFiles (the guard files of a user-approved story), and every user-only
 * system file whatever allowedGuardFiles lists: those are written only by `routekit system-file apply`,
 * never by an exec run (backlog.feat.system-file-signed-apply-rail). In a child it is every rks-owned path,
 * whatever is allowed. Any other projectKind allows nothing.
 */
export function guardWritesNotCleared({ paths, projectKind, allowedGuardFiles } = {}) {
  const isGuard = projectKind === 'routekit' ? isGuardPath : projectKind === 'child' ? isRksOwnedInChild : () => true;
  const allowed = new Set(
    projectKind === 'routekit' && Array.isArray(allowedGuardFiles) ? allowedGuardFiles.map(normalizeRepoPath).filter(Boolean) : [],
  );
  const neverCleared = (p) => projectKind === 'routekit' && isUserOnlySystemFile(normalizeRepoPath(p) ?? p);
  return (Array.isArray(paths) ? paths : []).filter((p) => isGuard(p) && (neverCleared(p) || !allowed.has(normalizeRepoPath(p))));
}

// In a child, the one kind of path a commit scope may declare: exec's own plan archive, .rks/plans/<runId>.json.
const CHILD_DECLARABLE_PATH = /^\.rks\/plans\/[^/]+\.json$/;

/**
 * backlog.fix.bare-commit-refuses-guard-paths: which of `paths` (every path one commit would contain) the
 * commit may not carry. Pure. guardPaths lists every guard path that allowedPaths does not admit, plus every
 * generated guard path; generatedGuardPaths lists the generated guard paths, which no declared scope admits.
 * Guard means isGuardPath in a routekit copy, isRksOwnedInChild in a child, and every path for any other
 * projectKind. A declared path admits only its exact normalized form: no folder, prefix, glob or case
 * variant. A child admits only a plan archive path; any other projectKind admits nothing. A path is reported
 * once, in its normalized form, or as given when it has none (such a path counts as a guard).
 */
export function commitGuardPathsOutsideScope({ paths, projectKind, allowedPaths } = {}) {
  const isGuard = projectKind === 'routekit' ? isGuardPath : projectKind === 'child' ? isRksOwnedInChild : () => true;
  const declared = projectKind === 'routekit' || projectKind === 'child' ? (Array.isArray(allowedPaths) ? allowedPaths : []) : [];
  const allowed = new Set(
    declared
      .map(normalizeRepoPath)
      .filter((p) => p !== null && (projectKind === 'routekit' || CHILD_DECLARABLE_PATH.test(p))),
  );
  const generated = GENERATED_GUARD_FILES.map((g) => g.path.toLowerCase());
  const guardPaths = [];
  const generatedGuardPaths = [];
  for (const p of Array.isArray(paths) ? paths : []) {
    const file = normalizeRepoPath(p);
    const shown = file === null ? String(p) : file;
    const isGenerated = file !== null && generated.includes(file.toLowerCase());
    if (isGenerated && !generatedGuardPaths.includes(shown)) generatedGuardPaths.push(shown);
    const refused = isGenerated || file === null || (isGuard(p) && !allowed.has(file));
    if (refused && !guardPaths.includes(shown)) guardPaths.push(shown);
  }
  return { guardPaths, generatedGuardPaths };
}
