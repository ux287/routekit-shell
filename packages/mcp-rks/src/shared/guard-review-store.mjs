// Reads what the guard check needs from disk. Every read error throws, and the caller refuses.
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseFrontmatter, resolveNotesDir } from '../dendron.mjs';
import { noteSubjectDigest } from '../workflow/arch-verdict.mjs';
import { CHILD_SECTION_LOCKED, SECTION_LOCK_MESSAGE, decideChildGuardClearance, decideGuardClearance, isGuardPath, managedBlockChange } from './guard-surface.mjs';
import { approvalMessage, loadTrustAnchor, parseApprovalBatchMessage, verifyApprovalSignature } from './guard-approval-verify.mjs';
import { contentEgressDecision } from './content-egress-policy.mjs';

/** One key for the story text and its guard review together, so a change to either needs a new approval. */
export function guardApprovalKey(parsed) {
  const review = Array.isArray(parsed?.data?.arch_guard_review) ? parsed.data.arch_guard_review.map(String) : [];
  return crypto.createHash('sha256').update(JSON.stringify([noteSubjectDigest(parsed), review])).digest('hex');
}

/** The guard review ARCH stored on the story, one JSON string per entry, and the current key. */
export function readGuardReview(projectRoot, storyId) {
  const file = path.join(resolveNotesDir(projectRoot), `${storyId}.md`);
  const parsed = parseFrontmatter(fs.readFileSync(file, 'utf8'));
  const stored = Array.isArray(parsed?.data?.arch_guard_review) ? parsed.data.arch_guard_review : [];
  return { key: guardApprovalKey(parsed), entries: stored.map((entry) => JSON.parse(String(entry))) };
}

/**
 * The approval key the user signed, or null when there is no approval or its signature does not verify
 * against anchorKeys (the keys loadTrustAnchor returned). An unreadable or unparseable record throws.
 */
export function readApprovedKey(projectRoot, storyId, anchorKeys) {
  const file = path.join(projectRoot, '.rks', 'state', 'guard-approvals', `${storyId}.json`);
  if (!fs.existsSync(file)) return null;
  const record = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!record || record.storyId !== storyId || typeof record.key !== 'string' || typeof record.signature !== 'string') return null;
  if (record.version === 2) {
    // A batch record: the signed text is stored, and counts for this story only when it holds this
    // story's own line with exactly the key the record claims.
    if (typeof record.message !== 'string') return null;
    const signed = parseApprovalBatchMessage(record.message);
    if (!signed || !Object.prototype.hasOwnProperty.call(signed, storyId) || signed[storyId] !== record.key) return null;
    return verifyApprovalSignature({ message: record.message, armored: record.signature, anchorKeys }) ? record.key : null;
  }
  if (record.version !== undefined) return null;
  const message = approvalMessage(storyId, record.key);
  return verifyApprovalSignature({ message, armored: record.signature, anchorKeys }) ? record.key : null;
}

// The repo the running server's own source lives in: this file is packages/mcp-rks/src/shared/, the
// same depth as preflight.mjs, which reaches the shell's scripts/ with "../../../../" (preflight.mjs:819).
const SERVER_REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');

/**
 * 'routekit' when the project is a copy of routekit (this repo, or any clone of it): the project root is
 * the repo the running server's source lives in, or it holds packages/mcp-rks/package.json. 'child'
 * otherwise. .rks/project.json frameworkProject is never read: it is not what decides this (AC45).
 * Any read error throws, and the caller refuses.
 */
export function classifyProject(projectRoot) {
  const root = fs.realpathSync(projectRoot);
  if (root === fs.realpathSync(SERVER_REPO_ROOT)) return 'routekit';
  if (fs.existsSync(path.join(root, 'packages', 'mcp-rks', 'package.json'))) return 'routekit';
  return 'child';
}

/** What the stored approval record is, for the refusal text only (AC47). An unparseable record throws. */
export function approvalRecordState(projectRoot, storyId, anchorKeys, currentKey) {
  const file = path.join(projectRoot, '.rks', 'state', 'guard-approvals', `${storyId}.json`);
  if (!fs.existsSync(file)) return 'missing';
  const key = anchorKeys ? readApprovedKey(projectRoot, storyId, anchorKeys) : null;
  if (key === null) return 'signature_invalid';
  return key === currentKey ? 'valid' : 'stale';
}

/** The guard files one rks_exec run may write for this clearance: those of a user-approved story in a routekit copy, else none. */
export function guardWriteAllowance(clearance) {
  return clearance?.clear === true && clearance.reason === 'user_approved' && clearance.projectKind === 'routekit' && Array.isArray(clearance.files)
    ? clearance.files
    : [];
}

/** The one call rks_plan, rks_plan_ready, rks_exec, rks_guardrails_off and rks_arch_verdict make. Read errors throw; the gate refuses. */
export function checkGuardClearance(projectRoot, storyId) {
  const projectKind = classifyProject(projectRoot);
  const file = path.join(resolveNotesDir(projectRoot), `${storyId}.md`);
  const parsed = parseFrontmatter(fs.readFileSync(file, 'utf8'));
  if (projectKind === 'child') {
    return { ...decideChildGuardClearance({ targetFiles: parsed?.data?.targetFiles }), projectKind };
  }
  if (projectKind !== 'routekit') throw new Error(`Unknown project kind: ${String(projectKind)}`);
  const { key, entries } = readGuardReview(projectRoot, storyId);
  let anchorKeys = null;
  let anchorError = null;
  // The anchor decides nothing for a story with no guard target (decideGuardClearance clears it
  // before reading anchorError, and refuses unreadable targets before that), so it is loaded only
  // when some target is a guard. The decision is the same either way; the anchor is simply not read
  // when it cannot matter.
  const targets = Array.isArray(parsed?.data?.targetFiles) ? parsed.data.targetFiles : [];
  const anyGuard = targets.some((t) => isGuardPath(typeof t === 'string' ? t : t?.path));
  if (anyGuard) {
    try {
      anchorKeys = loadTrustAnchor();
    } catch (err) {
      // Kept as a reason, not thrown: a story with no guard file must still pass (AC1).
      anchorError = String(err?.message || err || 'the trust anchor could not be loaded');
    }
  }
  const clearance = decideGuardClearance({
    targetFiles: parsed?.data?.targetFiles,
    guardReview: entries,
    quoteInFile: (f, q) => quoteIsInFile(projectRoot, f, q),
    fileExists: (f) => fs.existsSync(path.join(projectRoot, f)),
    approvedKey: anchorKeys ? readApprovedKey(projectRoot, storyId, anchorKeys) : null,
    currentKey: key,
    anchorError,
    approvalRecord: anchorKeys ? approvalRecordState(projectRoot, storyId, anchorKeys, key) : 'unknown',
  });
  return { ...clearance, projectKind };
}

/**
 * True only when the quote is one or more consecutive whole lines of the file as it is on disk now,
 * compared without trailing whitespace, and at least one quoted line holds a letter or digit.
 * A single character or a blank line is never a quote.
 */
export function quoteIsInFile(projectRoot, file, quote) {
  if (typeof quote !== 'string') return false;
  const want = quote.replace(/\r\n/g, '\n').split('\n').map((l) => l.trimEnd());
  while (want.length && want[0] === '') want.shift();
  while (want.length && want[want.length - 1] === '') want.pop();
  if (want.length === 0 || !want.some((l) => /[A-Za-z0-9]/.test(l))) return false;
  // backlog.fix.gate-excerpts-withhold-protected-paths: a protected guard file is never opened. The
  // throw is a read refusal: guardCheckIssue reports guard_check_failed and checkArchGuardReview's
  // caller refuses, with the same message whatever the file holds.
  const egress = contentEgressDecision(projectRoot, file);
  if (!egress.allowed) {
    throw new Error(`content withheld: ${file} is a protected path (${egress.reason}); rks does not open it, so the guard review quote cannot be checked`);
  }
  const have = fs.readFileSync(path.join(projectRoot, file), 'utf8').replace(/\r\n/g, '\n').split('\n').map((l) => l.trimEnd());
  for (let i = 0; i + want.length <= have.length; i++) {
    if (want.every((line, j) => have[i + j] === line)) return true;
  }
  return false;
}

// The refusals rks_arch_verdict reports in gateIssues (AC5 to AC8, AC43). The user's approval comes
// after ARCH, so the two reasons that only wait for it do not block the verdict.
const ARCH_WAITS_FOR_USER = new Set(['guard_change_needs_user', 'guard_approval_unverifiable']);

/**
 * The guard check rks_arch_verdict runs on the review ARCH sent this call (never on a stored one),
 * for the note it already read. Returns { clear, reason, message, files, projectKind }, where clear is
 * false only for a refusal that blocks the verdict. Read errors throw; the caller refuses.
 */
export function checkArchGuardReview(projectRoot, parsed, guardReview) {
  const projectKind = classifyProject(projectRoot);
  const targetFiles = parsed?.data?.targetFiles;
  if (projectKind === 'child') {
    return { ...decideChildGuardClearance({ targetFiles }), projectKind };
  }
  if (projectKind !== 'routekit') throw new Error(`Unknown project kind: ${String(projectKind)}`);
  const clearance = decideGuardClearance({
    targetFiles,
    guardReview: Array.isArray(guardReview) ? guardReview : [],
    quoteInFile: (f, q) => quoteIsInFile(projectRoot, f, q),
    fileExists: (f) => fs.existsSync(path.join(projectRoot, f)),
    approvedKey: null,
    currentKey: null,
    anchorError: null,
    approvalRecord: 'unknown',
  });
  if (!clearance.clear && ARCH_WAITS_FOR_USER.has(clearance.reason)) {
    return { ...clearance, clear: true, waitsForUser: true, projectKind };
  }
  return { ...clearance, projectKind };
}

/**
 * The blocking plan-ready issue for this story's guard check, or null when it is cleared. Every
 * caller of runPlanReadyTool gets it (AC39). A check that throws is itself a refusal (AC15).
 */
/**
 * Text safe to show in a terminal or a refusal: every C0 control (newline and tab included), DEL and
 * every C1 control (ESC and CSI among them) is replaced by a visible \\u{XX} escape, so ARCH-written or
 * note-derived text cannot move the cursor, recolour, rewrite earlier lines or fake extra lines.
 */
export function displaySafe(value) {
  return String(value ?? '').replace(/[\u0000-\u001f\u007f-\u009f]/g, (c) => `\\u{${c.charCodeAt(0).toString(16).padStart(2, '0')}}`);
}

/**
 * displaySafe applied to every string inside a guard-gate result (backlog.fix.guard-gate-text-display-safe):
 * strings are escaped, arrays and plain objects are copied with every value made safe, and anything else
 * (null, undefined, booleans, numbers) is returned as it is. Keys are the gate's own field names and are
 * kept. Used once at every place a guard-gate refusal leaves rks, so a path, quote or error text holding a
 * control character never reaches the caller raw. It changes text only; displaySafe output holds no
 * control character, so applying it twice equals applying it once.
 */
export function displaySafeDeep(value) {
  if (typeof value === 'string') return displaySafe(value);
  if (Array.isArray(value)) return value.map((v) => displaySafeDeep(v));
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, displaySafeDeep(v)]));
  }
  return value;
}

export function guardCheckIssue(projectRoot, storyId, check = checkGuardClearance) {
  // `check` is the caller's own imported checkGuardClearance, so a test's module mock of this file
  // reaches the gate it is testing (an in-module call would not see the mock).
  let clearance;
  try {
    clearance = check(projectRoot, storyId);
  } catch (err) {
    return displaySafeDeep({
      check: 'guard_check_failed',
      blocking: true,
      message: displaySafe(`The guard check for ${storyId} could not run (${err?.message || err}), so rks refuses to build it until it can.`),
      files: [],
    });
  }
  if (clearance?.clear === true) return null;
  const issue = {
    check: String(clearance?.reason || 'guard_check_failed'),
    blocking: true,
    message: displaySafe(clearance?.message || 'The guard check refused this story.'),
    files: Array.isArray(clearance?.files) ? clearance.files : [],
    projectKind: clearance?.projectKind,
    // backlog.feat.guard-review-gate-reports-every-missing-file: a guard_weakened refusal also lists the
    // guard targets without a complete review entry.
    ...(Array.isArray(clearance?.incompleteFiles) ? { incompleteFiles: clearance.incompleteFiles } : {}),
    // A guard target whose quote check threw under guard_weakened, with the error text it threw.
    ...(Array.isArray(clearance?.uncheckedFiles)
      ? { uncheckedFiles: clearance.uncheckedFiles.map((u) => ({ file: String(u?.file), error: displaySafe(u?.error) })) }
      : {}),
  };
  if (issue.check === 'guard_change_needs_user') {
    // AC17: the exact command, and each guard file's today, after and result.
    const command = `routekit guard approve ${storyId}`;
    let entries = [];
    try {
      entries = readGuardReview(projectRoot, storyId).entries;
    } catch {
      entries = [];
    }
    const review = entries.map((e) => ({ file: e?.file, today: e?.today ?? null, after: e?.after, result: e?.result }));
    const lines = review.map((e) => `${displaySafe(e.file)} (${displaySafe(e.result)}): today: ${e.today === null ? '(new file)' : displaySafe(e.today)} | after: ${displaySafe(e.after)}`);
    issue.command = command;
    issue.approvalRecord = clearance.approvalRecord;
    issue.review = review;
    issue.message = `${issue.message.replace('routekit guard approve <storyId>', command)} Guard files: ${lines.join('; ')}`;
  }
  // backlog.fix.guard-gate-text-display-safe: files, review entries, command and every list the clearance
  // carries are made display-safe here, once, for rks_plan_ready, rks_plan and rks_guardrails_off alike.
  return displaySafeDeep(issue);
}

/** A file's text in the working tree, or null when it does not exist. Any other read error throws. */
export function readWorkingFileOrNull(projectRoot, file) {
  try {
    return fs.readFileSync(path.join(projectRoot, file), 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') return null;
    throw err;
  }
}

/** A file's text at a commit, or null when the commit has no such file. A git failure throws. */
export function readFileAtCommit(projectRoot, commit, file) {
  if (typeof commit !== 'string' || !/^[0-9a-f]{7,64}$/i.test(commit)) throw new Error(`not a commit id: ${String(commit)}`);
  const listed = spawnSync('git', ['ls-tree', '-z', commit, '--', file], { cwd: projectRoot, encoding: 'utf8', timeout: 30_000 });
  if (listed.error || listed.status !== 0) throw new Error(`git ls-tree ${commit} -- ${file} failed: ${listed.error?.message || listed.stderr || `status ${listed.status}`}`);
  if (listed.stdout === '') return null;
  const shown = spawnSync('git', ['show', `${commit}:${file}`], { cwd: projectRoot, encoding: 'utf8', timeout: 30_000, maxBuffer: 64 * 1024 * 1024 });
  if (shown.error || shown.status !== 0) throw new Error(`git show ${commit}:${file} failed: ${shown.error?.message || shown.stderr || `status ${shown.status}`}`);
  return shown.stdout;
}

/**
 * The CHILD_SECTION_LOCKED changes a child may not make (AC50, AC51): one { file, change } per file
 * whose rks-managed block changed between `beforeOf(file)` (text before the run or session, or null
 * when absent) and the working tree. [] when nothing is refused. Read errors throw; the caller refuses.
 */
export function sectionLockChanges(projectRoot, beforeOf) {
  const out = [];
  for (const file of CHILD_SECTION_LOCKED) {
    const change = managedBlockChange(beforeOf(file), readWorkingFileOrNull(projectRoot, file));
    if (change) out.push({ file, change });
  }
  return out;
}

export { SECTION_LOCK_MESSAGE };
