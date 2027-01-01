/**
 * Agent Code Review Module
 *
 * Spawns a distinct reviewer agent with isolated context to evaluate PRs.
 * The key insight: context separation provides unbiased review.
 * A fresh agent sees only the diff, story, and patterns - not the debugging journey.
 */

import { spawnSync } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import yaml from 'js-yaml';
import { loadEnv, DEFAULT_LLM_TIMEOUT_MS } from '../llm/clients.mjs';
import { resolveBackend } from '../llm/backend.mjs';
import { SUBSCRIPTION_REFUSAL_REASON } from '../llm/claude-cli/subscription-status.mjs';
import { loadContext } from './project.mjs';
import { resolveNotesDir, readNote } from '../dendron.mjs';
import { runRagQuery } from '@routekit/rag';
import { ensureTelemetryStorage } from '@routekit/telemetry';
import { normalizeAcCoverage, coerceAcCoverageEntry } from '../shared/ac-coverage.mjs';
import { DEFAULT_SONNET_MODEL } from '../shared/default-models.mjs';
import { isProcessRequirement, observedIdMatchesEntry } from '../exec/test-results.mjs';
import { extractTestPathsFromText } from '../shared/story-test-files.mjs';
import {
  findSubprocessTimeoutViolations,
  findUndecidedSubprocessCalls,
  hasSetTimeoutKillGuard,
  isSubprocessTimeoutRequirement,
  TEST_CODE_FILE_BASENAME_RE,
} from '../shared/subprocess-timeout-scan.mjs';

/**
 * The ONE definition of "secret-shaped" in this module.
 *
 * Lifted out of the loadReviewPolicy defaults so `redactReview` can scrub free
 * text on a path that carries no policy object. Reusing this list rather than
 * writing a second set of regexes is what keeps `scrubSecretLiterals`' promise
 * that "secret-shaped" has one definition here.
 */
export const DEFAULT_SECURITY_PATTERNS = [
  'password.*=.*[\'"]',
  'api[_-]?key.*=.*[\'"]',
  'secret.*=.*[\'"]',
];

/**
 * Load review policy from .rks/review-policy.yaml
 */
export function loadReviewPolicy(projectRoot) {
  const policyPath = path.join(projectRoot, '.rks', 'review-policy.yaml');
  const defaults = {
    enabled: true,
    // Fail CLOSED by default: a reviewer that could not run must stop the ship.
    // Opting out has to be an explicit, recorded decision in the policy file —
    // never something you arrive at by forgetting to set a credential.
    failOpen: false,
    model: DEFAULT_SONNET_MODEL,
    verdictMode: 'warn',
    // Suppress the story's phase advance when the reviewer produced no usable
    // acceptance-criteria evidence. Same posture as failOpen above, for the same
    // reason: "the reviewer did not assess" and "the reviewer found nothing wrong"
    // are different facts, and only one of them means the story is done. Advancing
    // on absent evidence has to be an explicit, recorded decision in the policy
    // file — never something you arrive at by a reviewer failing to run.
    advancePhaseOnUnassessedAC: false,
    blockCategories: ['enforcement_modification', 'security_issue'],
    warnCategories: ['missing_error_handling', 'test_coverage', 'anti_patterns', 'ac_coverage'],
    enforcementPaths: ['.routekit/hooks/', '.rks/protected-files.yml', '.rks/review-policy.yaml'],
    securityPatterns: ['eval\\(', 'new Function\\(', ...DEFAULT_SECURITY_PATTERNS],
    antiPatterns: ['console\\.log\\(', '// TODO', '// FIXME', 'debugger;'],
  };

  try {
    if (fs.existsSync(policyPath)) {
      const content = fs.readFileSync(policyPath, 'utf8');
      const loaded = yaml.load(content) || {};
      return { ...defaults, ...loaded };
    }
  } catch (err) {
    console.error(`[review] Failed to load policy: ${err.message}`);
  }

  return defaults;
}

const REVIEW_DIFF_MAX_BUFFER = 10 * 1024 * 1024; // 10MB for large diffs

/**
 * Throw when a review `git diff` failed. A diff that could not be read is not an empty one: an empty
 * one passes as "No changes to review" without a reviewer call
 * (backlog.fix.review-failed-git-diff-is-not-a-pass). `error` is checked first, because node can
 * report a spawn error (ENOBUFS, truncated output) together with status 0.
 */
function assertReviewDiffRead(result, targetBranch) {
  let cause = null;
  if (result.error) cause = result.error.message || String(result.error);
  else if (result.signal) cause = `killed by ${result.signal}`;
  else if (result.status !== 0) cause = (result.stderr || '').trim() || `exit code ${result.status}`;
  if (cause) throw new Error(`git diff ${targetBranch}...HEAD failed: ${cause}`);
}

/**
 * Get the diff for review
 * @throws {Error} when git diff fails in any way
 */
export function getDiff(projectRoot, targetBranch = 'staging') {
  // backlog.fix.review-pattern-scan-file-attribution: pinned prefixes and unquoted paths, so every file header is
  // `+++ b/<path>` whatever diff.noprefix, diff.mnemonicPrefix or core.quotePath say; runPatternChecks reads only that form.
  const result = spawnSync('git', ['-c', 'core.quotePath=false', 'diff', `${targetBranch}...HEAD`, '--unified=5', '--src-prefix=a/', '--dst-prefix=b/'], {
    cwd: projectRoot,
    encoding: 'utf8',
    maxBuffer: REVIEW_DIFF_MAX_BUFFER,
  });
  assertReviewDiffRead(result, targetBranch);

  return result.stdout || '';
}

/**
 * Get list of changed files
 * @throws {Error} when git diff fails in any way
 */
export function getChangedFiles(projectRoot, targetBranch = 'staging') {
  const result = spawnSync('git', ['diff', `${targetBranch}...HEAD`, '--name-only'], {
    cwd: projectRoot,
    encoding: 'utf8',
    maxBuffer: REVIEW_DIFF_MAX_BUFFER,
  });
  assertReviewDiffRead(result, targetBranch);

  return (result.stdout || '').split('\n').filter(Boolean);
}

// backlog.feat.preship-review-dry-run — working-tree mode for the pre-ship review preview.
// The off-rail work is normally uncommitted until rks_guardrails_on commits it, so the
// committed-range getDiff/getChangedFiles above see nothing. Working-tree mode diffs
// `headCommit` to the WORKING TREE (session commits + uncommitted tracked edits + untracked
// files), limited to the paths the session's scope lists. It stages into a THROWAWAY index
// (GIT_INDEX_FILE in a temp dir), so the real index, HEAD and every file stay untouched.
// getDiff/getChangedFiles keep their signatures (pinned by off-rail-enforcement-helpers).
//
// FAIL CLOSED (backlog.fix.review-preview-fail-closed-on-unassembled-change): every git step
// is checked, and any failure throws. A change that could not be read is never an empty one.
const WORKING_TREE_GIT_TIMEOUT_MS = 60_000;
const WORKING_TREE_MAX_BUFFER = 10 * 1024 * 1024;

/** The change to preview could not be put together. `reason` is the preview's refusal reason. */
export class WorkingTreeAssemblyError extends Error {
  constructor(step, detail, { path: filePath = null, reason = 'change_not_assembled' } = {}) {
    super(`Could not assemble the working-tree change (${step}${filePath ? `: ${filePath}` : ''}): ${detail}`);
    this.name = 'WorkingTreeAssemblyError';
    this.reason = reason;
    this.step = step;
    this.path = filePath;
  }
}

// Mirrors guardrails-audit's matchesScopePattern. DUPLICATED because neither module may import
// the other at load time; the preview/ship parity test keeps the two equal.
function matchesWorkingTreeScope(patterns, file) {
  return patterns.some((pattern) => {
    if (pattern === file) return true;
    return typeof pattern === 'string' && pattern.endsWith('*') && file.startsWith(pattern.slice(0, -1));
  });
}

// rks session files: guardrails-audit's SESSION_LOG, SCOPE_FILE and GUARD_STATE_FILE. Not
// isRuntimeArtifact, whose `.rks/` entry also matches prompts and config.
const RKS_RUNTIME_FILES = new Set([
  '.rks/guardrails-off-sessions.jsonl',
  '.rks/active-scope.json',
  '.rks/guardrails-state.json',
]);
const RKS_RUNTIME_DIRS = ['rag', 'runs', 'session', 'state', 'telemetry', 'backups', 'approvals'].map((d) => `.rks/${d}/`);
const isRksRuntimePath = (p) => RKS_RUNTIME_FILES.has(p) || RKS_RUNTIME_DIRS.some((d) => p.startsWith(d));

function checkedGit(projectRoot, step, args, env, filePath = null) {
  const run = spawnSync('git', args, {
    cwd: projectRoot,
    encoding: 'utf8',
    env,
    timeout: WORKING_TREE_GIT_TIMEOUT_MS,
    maxBuffer: WORKING_TREE_MAX_BUFFER,
  });
  if (run.error || run.status !== 0) {
    const detail = run.error?.message || (run.stderr || '').trim() || `git exited ${run.status ?? run.signal}`;
    throw new WorkingTreeAssemblyError(step, detail, { path: filePath });
  }
  return run.stdout || '';
}

const splitZ = (out) => out.split('\0').filter(Boolean);

/** The real paths the scope lists that the ship would carry: changed now, or in session commits. */
function listScopedChangedPaths(projectRoot, headCommit, allowedFiles) {
  // No optional locks: `git status` must not rewrite the real index.
  const env = { ...process.env, GIT_OPTIONAL_LOCKS: '0' };
  // --no-renames: a rename is two plain records, so no record carries a second path.
  const status = checkedGit(projectRoot, 'status', ['status', '--porcelain', '-z', '-uall', '--no-renames'], env);
  const committed = checkedGit(projectRoot, 'committed-paths', ['diff', '--name-only', '-z', '--no-renames', headCommit, 'HEAD'], env);
  const records = splitZ(status);
  const all = new Set([...records.map((rec) => rec.slice(3)), ...splitZ(committed)]);
  const pathsWhere = (test) => new Set(records.filter(test).map((rec) => rec.slice(3)));
  return {
    paths: [...all].filter((p) => matchesWorkingTreeScope(allowedFiles, p)).sort(),
    // In `git status`. The other paths changed only in session commits.
    uncommitted: pathsWhere(() => true),
    // Staged deletions (X = D). With a copy still on disk, the deletion would not show.
    stagedDeletions: pathsWhere((rec) => rec[0] === 'D'),
    untracked: pathsWhere((rec) => rec.startsWith('??')),
  };
}

/** git prints paths from the repo top and the scope is matched from projectRoot: refuse unless equal. */
function assertProjectIsRepoTop(projectRoot) {
  const top = checkedGit(projectRoot, 'repo-root', ['rev-parse', '--show-toplevel'], process.env).replace(/\r?\n$/, '');
  if (!top) throw new WorkingTreeAssemblyError('repo-root', 'git gave no repo top level');
  let same;
  try {
    same = fs.realpathSync(top) === fs.realpathSync(projectRoot);
  } catch (err) {
    throw new WorkingTreeAssemblyError('repo-root', err.message);
  }
  if (!same) throw new WorkingTreeAssemblyError('repo-root', `the project root is not the repo top level (${top})`);
}

/** What is at this path on disk, or null. lstat, so a symlink with no target counts. */
function onDisk(projectRoot, p) {
  try {
    return fs.lstatSync(path.join(projectRoot, p));
  } catch (err) {
    if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return null;
    throw new WorkingTreeAssemblyError('disk-check', err.message, { path: p });
  }
}

/** Stage one listed path into the throwaway index as the ship would carry it. */
function stageListedPath(projectRoot, env, p, uncommitted) {
  if (!uncommitted.has(p)) {
    // Changed only in session commits: HEAD is what ships. A copy on disk may be ignored.
    checkedGit(projectRoot, 'restore-head', ['--literal-pathspecs', 'reset', '-q', 'HEAD', '--', p], env, p);
    return;
  }
  if (!onDisk(projectRoot, p)) {
    // The exact path: a folder of that name in the index is not this file.
    const indexed = splitZ(checkedGit(projectRoot, 'base-paths', ['--literal-pathspecs', 'ls-files', '-z', '--', p], env, p));
    // Nothing to remove: added in this session and gone again.
    if (!indexed.includes(p)) return;
  }
  // Literal paths, never patterns. -f: a tracked or staged path may match an ignore rule, and
  // it may not be in this index. Untracked ignored files were never listed by `git status`.
  checkedGit(projectRoot, 'add', ['--literal-pathspecs', 'add', '-A', '-f', '--', p], env, p);
}

/**
 * Build the change the preview reviews: `{ diff, changedFiles }`, both empty only when the ship
 * would carry no listed path. Throws WorkingTreeAssemblyError on everything else.
 */
export function assembleWorkingTreeChange(projectRoot, headCommit, allowedFiles) {
  if (!Array.isArray(allowedFiles) || allowedFiles.length === 0) {
    throw new WorkingTreeAssemblyError('scope', 'no scope is set, and the whole repo is never reviewed instead', { reason: 'no_scope' });
  }
  assertProjectIsRepoTop(projectRoot);
  const { paths, uncommitted, stagedDeletions, untracked } = listScopedChangedPaths(projectRoot, headCommit, allowedFiles);
  const runtime = paths.filter(isRksRuntimePath);
  if (runtime.length > 0) {
    throw new WorkingTreeAssemblyError('runtime-file', 'the scope lists an rks runtime file that the ship would carry', { path: runtime.join(', ') });
  }
  if (paths.length === 0) return { diff: '', changedFiles: [] };
  // Deleted in the real index, still on disk and not untracked: an ignored file. The ship's
  // plain `git add` would stop on it, so neither the deletion nor the disk copy is the change.
  // A folder there is not a copy of the file; the unlisted-file check guards its contents.
  const unstageable = paths.filter((p) => {
    if (!stagedDeletions.has(p) || untracked.has(p)) return false;
    const entry = onDisk(projectRoot, p);
    return entry !== null && !entry.isDirectory();
  });
  if (unstageable.length > 0) {
    throw new WorkingTreeAssemblyError('ignored-deletion', 'a listed file is deleted in the index but still on disk, and the ship could not stage it', { path: unstageable.join(', ') });
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rks-review-preview-index-'));
  const env = { ...process.env, GIT_INDEX_FILE: path.join(tmpDir, 'index') };
  try {
    checkedGit(projectRoot, 'read-tree', ['read-tree', headCommit], env);
    for (const p of paths) stageListedPath(projectRoot, env, p, uncommitted);
    // No pathspec: this index differs from headCommit only at the paths just added.
    // backlog.fix.review-pattern-scan-file-attribution: pinned prefixes, so every file header is `+++ b/<path>`.
    const diff = checkedGit(projectRoot, 'diff', ['-c', 'core.quotePath=false', 'diff', '--cached', headCommit, '--unified=5', '--no-renames', '--no-ext-diff', '--no-color', '--src-prefix=a/', '--dst-prefix=b/'], env);
    const changedFiles = splitZ(checkedGit(projectRoot, 'changed-files', ['diff', '--cached', headCommit, '--name-only', '-z', '--no-renames'], env));
    // A literal path also takes in a folder of that name. Compared with the listed changed paths,
    // not the scope patterns: a pattern can also match an ignored file in such a folder.
    const unlisted = changedFiles.filter((p) => !paths.includes(p));
    if (unlisted.length > 0) {
      throw new WorkingTreeAssemblyError('unlisted-file', 'the assembled diff holds a file that is not a listed change', { path: unlisted.join(', ') });
    }
    // A listed path absent here nets to no change (an edit that undoes a session commit, or a
    // file added and removed in the session), so the reviewer loses nothing. Refuse when that
    // leaves no diff at all, or when the path is a staged deletion that the copy on disk hides.
    const missing = paths.filter((p) => !changedFiles.includes(p));
    const hidden = missing.filter((p) => stagedDeletions.has(p) && onDisk(projectRoot, p));
    if (hidden.length > 0 || changedFiles.length === 0 || !diff) {
      throw new WorkingTreeAssemblyError('verify', 'a listed change is not in the assembled diff', { path: (hidden.length > 0 ? hidden : missing).join(', ') || null });
    }
    return { diff, changedFiles };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

export function getWorkingTreeDiff(projectRoot, headCommit, allowedFiles) {
  return assembleWorkingTreeChange(projectRoot, headCommit, allowedFiles).diff;
}

export function getWorkingTreeChangedFiles(projectRoot, headCommit, allowedFiles) {
  return assembleWorkingTreeChange(projectRoot, headCommit, allowedFiles).changedFiles;
}

// Preview flag (backlog.feat.preship-review-dry-run AC8): wrap the collector so every event
// runReview emits carries `preview: true`, WITHOUT editing any collector.emit call text
// (ship-review-fail-closed, review-findings-redaction and review-ac-coverage-telemetry pin
// those texts). preview off returns the collector itself, so a ship review is unchanged.
export function withPreviewTag(collector, preview) {
  if (!preview || !collector || typeof collector.emit !== 'function') return collector;
  return new Proxy(collector, {
    get(target, prop, receiver) {
      if (prop === 'emit') {
        return (type, projectId, payload, ...rest) =>
          target.emit(type, projectId, { ...(payload || {}), preview: true }, ...rest);
      }
      const v = Reflect.get(target, prop, receiver);
      return typeof v === 'function' ? v.bind(target) : v;
    },
  });
}

/**
 * Run pattern-based checks (fast, no LLM required)
 */
/**
 * Compute the final verdict from pattern findings, all findings, the LLM's
 * verdict, and policy. PURE — no git, no disk, no credential.
 *
 * Extracted from runReview because it was UNREACHABLE from a test: runReview
 * shells out to git via getDiff/getChangedFiles, loads policy from disk, and
 * calls a module-private reviewer needing a live credential, so nothing could
 * drive this logic. That is why its only coverage was a source-text scan — the
 * brittleness of those pins was a symptom of the untestability, not a separate
 * defect. This seam is what lets the verdict rules be asserted directly.
 *
 * Must stay in THIS file: tests/unit/ship-review-fail-closed.test.mjs asserts
 * against the whole source text of review.mjs, so relocating this would empty
 * those pins rather than merely moving them.
 *
 * RETURNS A STRUCTURED RESULT, not a bare string. The `verdict` value and every
 * decision that produces it are unchanged — what is added is the RECORD of why.
 * A policy-softened `block` and a genuine `warn` used to be the same byte in the
 * payload, so a ship report could say "warn, minor findings" over findings whose
 * own `severity` read `block`, and nothing in the object said which half won.
 * `downgradedFrom` is null whenever no downgrade occurred, so the two cases are
 * told apart by field presence rather than by re-deriving policy at the reader.
 *
 * An UPGRADE is not a downgrade: the hasPatternBlockers promotion below leaves
 * both fields null.
 *
 * @returns {{ verdict: 'pass'|'warn'|'block', downgradedFrom: string|null, downgradeReason: string|null }}
 */
export function computeFinalVerdict({ patternFindings = [], allFindings = [], llmVerdict, policy = {} }) {
  let finalVerdict = llmVerdict || 'pass';
  let downgradedFrom = null;
  let downgradeReason = null;

  // Upgrade to block only when a pattern finding is BOTH block-severity AND in
  // a blocking category. Keying on category alone meant a warn-severity finding
  // still forced a block, which then had to be softened back by verdictMode —
  // putting a policy value on the critical path of a correctness decision.
  const hasPatternBlockers = patternFindings.some(f =>
    f.severity === 'block' && policy.blockCategories?.includes(f.category)
  );
  if (hasPatternBlockers && finalVerdict !== 'block') {
    finalVerdict = 'block';
  }

  // Apply verdictMode from policy
  if (policy.verdictMode === 'warn' && finalVerdict === 'block') {
    // Hard blocks are whatever policy declares un-softenable. Previously the two
    // category names were hardcoded here, which made blockCategories decorative
    // on this branch — editing policy changed nothing.
    const hardBlockCategories = policy.blockCategories || [];
    const hasHardBlock = allFindings.some(f =>
      f.severity === 'block' && hardBlockCategories.includes(f.category)
    );
    if (!hasHardBlock) {
      // Name the categories that were softened AND the policy field that
      // permitted it, so the reader can act on the reason without re-reading
      // the policy file or the findings array.
      const softenedCategories = [...new Set(
        allFindings
          .filter((f) => f?.severity === 'block')
          .map((f) => f?.category)
          .filter(Boolean)
      )];
      downgradedFrom = 'block';
      downgradeReason =
        `verdictMode 'warn' downgraded block to warn: ` +
        (softenedCategories.length
          ? `block-severity finding categories [${softenedCategories.join(', ')}] are not listed in policy blockCategories [${hardBlockCategories.join(', ')}]`
          : `no block-severity finding matched policy blockCategories [${hardBlockCategories.join(', ')}]`);
      finalVerdict = 'warn';
    }
  } else if (policy.verdictMode === 'skip') {
    // Only a verdict that would otherwise NOT have been 'pass' is a downgrade.
    // Recording one for an already-passing review would make a genuine pass
    // indistinguishable from a forced one, which is the defect inverted.
    if (finalVerdict !== 'pass') {
      downgradedFrom = finalVerdict;
      downgradeReason = `verdictMode 'skip' forced pass, overriding verdict '${finalVerdict}'`;
    }
    finalVerdict = 'pass';
  }

  return { verdict: finalVerdict, downgradedFrom, downgradeReason };
}

export function runPatternChecks(diff, changedFiles, policy) {
  const findings = [];

  // Check for enforcement file modifications
  for (const file of changedFiles) {
    for (const enforcementPath of policy.enforcementPaths || []) {
      if (file.startsWith(enforcementPath) || file === enforcementPath) {
        findings.push({
          category: 'enforcement_modification',
          severity: 'block',
          file,
          message: `Modification to enforcement file: ${file}`,
          suggestion: 'Ensure this change is intentional and reviewed by a human',
        });
      }
    }
  }

  // backlog.fix.review-pattern-scan-file-attribution: attribute each added line to the file it belongs to.
  // Attribution decides only the `file` a finding carries and the heuristic tier's test-path skip; it never
  // changes a block-tier severity (scanSecurity keeps block on every path). Both review diff producers, getDiff
  // and assembleWorkingTreeChange, pin --src-prefix=a/ --dst-prefix=b/, so every header is `+++ b/<path>`.
  //
  // In a git-shaped diff (one with a `diff --git` line) a `+++` line is a file header only in a section's header,
  // before its first `@@` line, and it attributes the section only when its path is the one the section's
  // `diff --git` line ends with. Inside a hunk, a line starting `+++` is an ADDED line whose own text starts `++`:
  // it is scanned, and it does not change the attribution of the lines after it. A diff with no `diff --git`
  // line (callers and tests pass bare diffs) is read exactly as before.
  //
  // An added line whose file cannot be decided is UNATTRIBUTED (file null) and is treated as non-test. That
  // fails closed: the heuristic tier reports it instead of skipping it, and a block-tier match is block anyway.
  // It is a live case, not hypothetical: callers pass a bare '' diff.
  const attributedAddedLines = [];
  let currentFile = null;
  let gitSections = false;
  let inSectionHeader = false;
  let sectionLine = '';
  for (const line of diff.split('\n')) {
    if (line.startsWith('diff --git ')) {
      gitSections = true;
      inSectionHeader = true;
      sectionLine = line;
      currentFile = null;
      continue;
    }
    if (gitSections) {
      if (inSectionHeader) {
        if (line.startsWith('@@')) {
          inSectionHeader = false;
        } else if (line.startsWith('+++')) {
          const match = line.match(/^\+\+\+ b\/(.+)$/);
          const file = match ? match[1].trim() : null;
          // Decided only when the header names the path its `diff --git` line ends with; otherwise the
          // section stays unattributed (fail closed: treated as non-test, so the heuristic tier skips nothing).
          currentFile = file && sectionLine.endsWith(` b/${file}`) ? file : null;
        }
        continue;
      }
      if (line.startsWith('+')) attributedAddedLines.push({ line, file: currentFile });
      continue;
    }
    if (line.startsWith('+++')) {
      const match = line.match(/^\+\+\+ b\/(.+)$/);
      currentFile = match ? match[1].trim() : null;
      continue;
    }
    if (line.startsWith('---')) continue;
    if (line.startsWith('+')) attributedAddedLines.push({ line, file: currentFile });
  }
  const addedLines = attributedAddedLines.map(entry => entry.line);

  // Note the `tests/` prefix arm: diff paths are repo-relative, so a bare
  // `/tests/` substring check misses the top-level tests/ directory entirely —
  // tests/helpers/foo.mjs would not be recognised as a test file.
  const isTestPath = (f) => !!f && (
    f.includes('.test.') || f.includes('.spec.') || f.includes('__tests__') ||
    f.includes('/tests/') || f.startsWith('tests/')
  );

  // Two tiers, ONE category. securityPatterns are the enumerated hard-block set;
  // securityHeuristics carry the same security_issue category so telemetry and
  // reviewers still see them, at warn severity so they cannot hard-block.
  const scanSecurity = (patterns, baseSeverity) => {
    for (const pattern of patterns || []) {
      const regex = new RegExp(pattern, 'i');
      for (const { line, file } of attributedAddedLines) {
        if (!regex.test(line)) continue;
        // backlog.fix.review-pattern-scan-file-attribution: a block-tier match keeps block on EVERY path, test files
        // included, and is never dropped; the category is kept. Attribution decides only the `file` a finding
        // carries, so no git prefix setting, header form or path name can soften it. rks_plan_ready's
        // review_security_pattern gate already refuses every such authored line on every path before build.
        const severity = baseSeverity;
        findings.push({
          category: 'security_issue',
          severity,
          ...(file ? { file } : {}),
          message: `Potential security issue: pattern "${pattern}" found`,
          line: line.slice(1).trim().slice(0, 100),
          suggestion: 'Review this code for security implications',
        });
      }
    }
  };

  // Heuristic (warn) tier — backlog.fix.review-security-heuristic-noise.
  // Heuristics are advisory, so they must not bury real findings:
  //   - test paths are skipped (save/restore env plumbing is not exposure);
  //     an unattributed line (file null) is NOT a test path, so the fail-safe holds;
  //   - matches collapse to ONE finding per (pattern, file), with the occurrence
  //     count carried in `message` (redactFindings keeps `message`, drops `line`).
  // The matched source text never goes into `message`.
  const scanHeuristics = (patterns) => {
    for (const pattern of patterns || []) {
      const regex = new RegExp(pattern, 'i');
      const groups = new Map();
      for (const { line, file } of attributedAddedLines) {
        if (!regex.test(line)) continue;
        if (isTestPath(file)) continue;
        const key = file ?? null;
        const group = groups.get(key);
        if (group) group.count += 1;
        else groups.set(key, { file, count: 1, firstLine: line });
      }
      for (const { file, count, firstLine } of groups.values()) {
        const base = `Potential security issue: pattern "${pattern}" found`;
        findings.push({
          category: 'security_issue',
          severity: 'warn',
          ...(file ? { file } : {}),
          message: count > 1 ? `${base} (${count} occurrences)` : base,
          line: firstLine.slice(1).trim().slice(0, 100),
          suggestion: 'Review this code for security implications',
        });
      }
    }
  };

  scanSecurity(policy.securityPatterns, 'block');
  scanHeuristics(policy.securityHeuristics);

  // Check for anti-patterns in diff
  for (const pattern of policy.antiPatterns || []) {
    const regex = new RegExp(pattern, 'i');
    for (const line of addedLines) {
      if (regex.test(line)) {
        findings.push({
          category: 'anti_patterns',
          severity: 'warn',
          message: `Anti-pattern detected: "${pattern}"`,
          line: line.slice(1).trim().slice(0, 100),
          suggestion: 'Consider removing before shipping',
        });
      }
    }
  }

  // Check for test coverage (code changes without test changes)
  const codeFiles = changedFiles.filter(f =>
    (f.endsWith('.js') || f.endsWith('.mjs') || f.endsWith('.ts') || f.endsWith('.tsx')) &&
    !f.includes('.test.') && !f.includes('.spec.') && !f.includes('__tests__') && !f.includes('/tests/')
  );
  const testFiles = changedFiles.filter(f =>
    f.includes('.test.') || f.includes('.spec.') || f.includes('__tests__') || f.includes('/tests/')
  );

  if (codeFiles.length > 0 && testFiles.length === 0) {
    findings.push({
      category: 'test_coverage',
      severity: 'warn',
      message: `${codeFiles.length} code file(s) modified without test changes`,
      files: codeFiles.slice(0, 5),
      suggestion: 'Consider adding tests for new functionality',
    });
  }

  return findings;
}

/**
 * The ONE server-side observation of a story's acceptance-criteria section.
 *
 * THE SEAM. `buildReviewPrompt` renders `text`; `runReview` gates
 * `acCoverage.assessed` on `found`. Both read the SAME observation, so the field
 * the phase-advance gate trusts names the act that was actually performed. A
 * second copy of this regex anywhere in the file would let `assessed` drift from
 * what the reviewer was shown while every test still passed — which is why a
 * durable count assertion pins the regex-literal body at exactly one occurrence.
 *
 * The story note on disk, its frontmatter, or a parsed AC array would all
 * describe something the model never saw. The prompt input is the only thing
 * that makes `assessed` a measurement rather than a claim.
 *
 * `found` requires at least one NON-BLANK line after the heading. The regex
 * happily matches a heading followed immediately by the next `##`, so keying
 * `found` on the match alone would report `assessed: true` for a story whose AC
 * section is empty — the same vacuity the all-empty coverage guard rejects one
 * layer above, arriving underneath it where that guard cannot see it.
 *
 * Returns { text, found }. `text` is exactly what the prompt used to inline, so
 * the rendered prompt is byte-identical for every story that has a section.
 */
/**
 * Where a level-2 section ends: at the next LINE-INITIAL level-2 heading, or at
 * the end of the content.
 *
 * ONE definition, shared by every section extraction in this file. The previous
 * terminator was `(?=##|$)`, which is LEVEL-BLIND: a level-3 subheading begins
 * with two hashes, so the lookahead fired at the first `###` exactly as it would
 * at the next level-2 heading. With a lazy quantifier the match then collapsed to
 * the heading line, and a story whose criteria are organised into subsections
 * extracted to nothing — the reviewer was never shown them, and `found` read
 * false, so the phase-advance gate reported that nothing had been assessed.
 *
 * Requiring a newline before the hashes is what makes it line-initial; requiring
 * a SPACE after exactly two is what makes it level-2 and not level-3 or deeper.
 * `\n` also supplies the separator that a heading directly abutting the previous
 * line still satisfies, so adjacent headings with no blank line between them are
 * handled without demanding one.
 *
 * `$` here means END OF INPUT, and the pattern must never carry the `m` flag.
 * Under `m` the `$` would match before EVERY newline, the lazy quantifier would
 * terminate at the end of the heading line, and the result would be the same
 * empty extraction this fix exists to remove — for every story rather than only
 * subsectioned ones.
 */
const SECTION_TERMINATOR = '(?=\\n## |$)';

/**
 * Extraction pattern for one level-2 section, ANCHORED to the start of the slice
 * it is applied to. It is never run against whole note content — `selectSection`
 * finds the real heading first and applies this to the remainder.
 */
function sectionPattern(heading) {
  return new RegExp(`^## ${heading}[\\s\\S]*?${SECTION_TERMINATOR}`);
}

const AC_SECTION_PATTERN = sectionPattern('Acceptance Criteria');
const TESTING_SECTION_PATTERN = sectionPattern('Testing Requirements');

/**
 * Byte offset of the first REAL level-2 heading with this name, or -1.
 *
 * "Real" means LINE-INITIAL and not inside a fenced code block. The terminator
 * above was already line-anchored; the opener was not, and `String.match` on a
 * non-global pattern returns the first occurrence ANYWHERE. So a mention in
 * prose, in an inline code span, or in a fenced example opened the section and
 * the reviewer was shown text that is not the story's criteria — observed in
 * production, where two bullets of unrelated prose came back as `uncertain`.
 *
 * A line scan rather than a regex because fence membership depends on the lines
 * ABOVE a candidate, which no regex over this input can express.
 *
 * The START is anchored and the END deliberately is not: a heading carrying
 * trailing text after its name is still that heading.
 */
function findSectionStart(content, heading) {
  const lines = content.split('\n');
  const opener = `## ${heading}`;
  let fence = null;
  let offset = 0;
  for (const line of lines) {
    const marker = line.match(/^(```|~~~)/)?.[1];
    if (marker) {
      // Opened by either marker; closed only by the one that opened it.
      if (fence === null) fence = marker;
      else if (marker === fence) fence = null;
    } else if (fence === null && line.startsWith(opener)) {
      return offset;
    }
    offset += line.length + 1;
  }
  return -1;
}

/**
 * The text of one level-2 section, selected from its REAL heading.
 *
 * ONE selector for all three consumer sites — the rendered criteria slot, the
 * gate's `found` observation, and the rendered testing slot. Inlining at any one
 * of them would let the prompt be repaired while the gate still read the wrong
 * text, which is the fail-open surface this exists to close.
 */
function selectSection(content, pattern, heading) {
  if (typeof content !== 'string') return null;
  const start = findSectionStart(content, heading);
  if (start === -1) return null;
  const rest = content.slice(start);
  return rest.match(pattern)?.[0] ?? rest;
}

function extractAcSection(story) {
  const matched = selectSection(story?.content, AC_SECTION_PATTERN, 'Acceptance Criteria');
  if (!matched) return { text: 'Not specified', found: false };
  const body = matched.replace(/^##[^\n]*\n?/, '');
  const found = body.split('\n').some((line) => line.trim().length > 0);
  return { text: matched, found };
}

/**
 * The criteria of a story's Acceptance Criteria section, one string per list item, with the
 * list marker and an optional checkbox removed. PURE. backlog.fix.review-ac-coverage-per-criterion
 */
export function parseAcCriteria(acSectionText) {
  if (typeof acSectionText !== 'string') return [];
  const body = acSectionText.replace(/^##[^\n]*\n?/, '');
  const out = [];
  for (const raw of body.split('\n')) {
    const m = raw.match(/^\s*(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?(.*\S)\s*$/);
    if (m) out.push(m[1]);
  }
  return out;
}

const CRITERION_LABEL = /^([A-Za-z]{1,4}\d+)(?![A-Za-z0-9])/;
const criterionLabel = (text) => {
  const m = String(text).trim().match(CRITERION_LABEL);
  return m ? m[1].toUpperCase() : null;
};
const criterionText = (text) => String(text).replace(/\s+/g, ' ').trim();
/** Shorter side of a prefix/extension text match must be at least this long. backlog.fix.review-criterion-resolution-fail-closed */
const MIN_CRITERION_TEXT_MATCH_CHARS = 20;

/**
 * Resolve a coverage entry to the index of a story criterion, or -1. PURE. FAIL-CLOSED:
 * an unresolved entry fails closed downstream, a wrong resolution fails open.
 * - Label path: a leading label (AC4, AC4:, AC4 (a)+(c1)) resolves by label, token-bounded so
 *   AC1 never matches AC10. When more than one criterion carries that label the entry is
 *   ambiguous and returns -1 (no fall-through to text). No criterion with that label falls
 *   through to the text path.
 * - Text path: a criterion matches when its whitespace-collapsed text equals the entry, or one
 *   is a prefix of the other and the shorter side is at least MIN_CRITERION_TEXT_MATCH_CHARS.
 *   Exactly one match resolves; more than one returns -1. Exact equality takes no precedence.
 * backlog.fix.review-ac-coverage-per-criterion, backlog.fix.review-criterion-resolution-fail-closed
 */
export function resolveCriterionIndex(entry, criteria) {
  if (typeof entry !== 'string' || !Array.isArray(criteria) || criteria.length === 0) return -1;
  const label = criterionLabel(entry);
  if (label) {
    const i = criteria.findIndex((c) => criterionLabel(c) === label);
    if (i !== -1) {
      const labelMatches = criteria.filter((c) => criterionLabel(c) === label).length;
      return labelMatches === 1 ? i : -1;
    }
  }
  const e = criterionText(entry);
  if (e.length === 0) return -1;
  const matches = [];
  criteria.forEach((c, idx) => {
    const t = criterionText(c);
    if (t.length === 0) return;
    if (t === e) { matches.push(idx); return; }
    const shorter = Math.min(t.length, e.length);
    if (shorter >= MIN_CRITERION_TEXT_MATCH_CHARS && (t.startsWith(e) || e.startsWith(t))) matches.push(idx);
  });
  return matches.length === 1 ? matches[0] : -1;
}

/**
 * How many of the story's criteria a (merged) acCoverage resolves covered. PURE.
 * allCovered is true only when every criterion resolves covered and nothing is left in
 * notCovered or uncertain, resolved or not (an unresolved entry fails closed).
 * backlog.fix.review-ac-coverage-per-criterion
 */
export function assessCriteriaCoverage(acCoverage, criteria) {
  const n = Array.isArray(criteria) ? criteria.length : 0;
  const a = acCoverage && typeof acCoverage === 'object' && !Array.isArray(acCoverage) ? acCoverage : {};
  const list = (k) => (Array.isArray(a[k]) ? a[k] : []);
  const coveredIdx = new Set(list('covered').map((e) => resolveCriterionIndex(e, criteria)).filter((i) => i !== -1));
  const allCovered = n > 0 && coveredIdx.size === n && list('notCovered').length === 0 && list('uncertain').length === 0;
  return { criteria: n, covered: coveredIdx.size, allCovered };
}

/**
 * Does the diff under review span this story's whole contribution?
 *
 * THE DEFECT THIS MEASURES. The off-rail reviewer is handed
 * `targetBranch: activeSession.headCommit` — deliberately, one guardrails-off
 * session — so on an amendment ship, or a story built across two sessions, the
 * diff contains only the latest increment. The reviewer then reports criteria
 * satisfied by the EARLIER commits as not-covered, at block severity. Observed
 * in production: five "AC N is not implemented" block findings against a story
 * whose 649-line implementation sat in the immediately preceding commit.
 *
 * MEASURED, NOT ASSUMED. We ask git whether a commit for this story is already
 * reachable from the diff BASE. Off-rail commits carry `Story: <problemId>` in
 * their body, so a hit is direct evidence that earlier work exists behind the
 * base and cannot appear in this diff.
 *
 * The result is required to look like a commit hash rather than merely being
 * non-empty: `--format=%H` returns SHAs, and demanding one keeps this from
 * reading arbitrary command output as a match.
 *
 * FAILS TOWARD NOT-ASSESSABLE. Any ambiguity — a git error, an unreadable
 * result — resolves to partial, because claiming the criteria were assessed on
 * evidence we could not confirm is the intent-sourced status this gate exists to
 * remove. Absent a problemId there is no story and therefore no earlier session
 * to have existed, so that case is NOT partial.
 */
export function isDiffPartialForStory(projectRoot, targetBranch, problemId) {
  if (!problemId || !targetBranch) return false;
  try {
    // LINE-EXACT, matching findStoryTrailerCommit (workflow/auto-phase.mjs): a body line
    // whose trimmed text equals `Story: <problemId>`. git applies --grep per message line,
    // so an anchored extended regex with the id regex-escaped refuses both a strict-prefix
    // id (`Story: foo` vs `Story: foo.child`) and a dot-as-wildcard id (`a.b` vs `aXb`).
    // `-E` is explicit so a user's grep.patternType config cannot change the dialect.
    // Output stays `--format=%H` in one call, so callers' sha-only log mocks remain valid.
    const escaped = String(problemId).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const found = spawnSync(
      'git',
      [
        'log', '--format=%H', '-n', '1', '-E',
        `--grep=^[[:space:]]*Story: ${escaped}[[:space:]]*$`,
        String(targetBranch),
      ],
      { cwd: projectRoot, encoding: 'utf8' },
    );
    if (found.status !== 0) return true;
    const first = (found.stdout || '').trim().split('\n')[0].trim();
    return /^[0-9a-f]{7,40}$/.test(first);
  } catch {
    return true;
  }
}

/**
 * Bind a model-reported acCoverage to the server-side observations.
 *
 * Returns null for anything that is not a usable object, so an absent or
 * malformed coverage report stays absent rather than becoming a half-built one.
 *
 * `assessable` is a SEPARATE fact from `assessed`. `assessed` answers "did the
 * reviewer examine criteria"; `assessable` answers "could this diff have borne
 * on them at all". Collapsing them would make a structurally-unanswerable case
 * indistinguishable from a reviewer that simply produced nothing.
 */
function bindAcAssessment(acCoverage, found, partialDiff = false) {
  if (!acCoverage || typeof acCoverage !== 'object' || Array.isArray(acCoverage)) return null;
  return {
    ...acCoverage,
    assessed: found === true && acCoverage.assessed === true && partialDiff !== true,
    assessable: partialDiff !== true,
  };
}

/**
 * Strip block severity from acceptance-criteria findings the reviewer had no
 * basis to assert.
 *
 * LANDS FIRST, and the ordering is load-bearing. `resolvePhaseAdvanceSuppression`
 * evaluates block-severity findings BEFORE any coverage rule and returns on ANY
 * `severity: "block"` finding regardless of category — so until these are
 * downgraded, the coverage rules are unreachable and no partial-diff state is
 * observable end to end.
 *
 * DOWNGRADED, NOT DROPPED. The observation may still be useful to a reader; what
 * it may not do is carry block severity it cannot support. Every other category
 * is untouched — a security or enforcement finding still blocks.
 */
function softenUnassessableAcFindings(findings, partialDiff) {
  if (partialDiff !== true || !Array.isArray(findings)) return findings;
  return findings.map((f) =>
    f && f.severity === 'block' && f.category === 'ac_coverage'
      ? {
          ...f,
          severity: 'warn',
          message: `${f.message || ''} [downgraded: the diff under review covers only part of this story, so acceptance-criteria coverage was not assessable from it]`.trim(),
        }
      : f,
  );
}

/**
 * The most diff characters the reviewer is shown. The ONE definition: the prompt
 * slice in buildReviewPrompt and computeDiffTruncation both read it, so the
 * truncation record can never describe a different cut from the one the
 * reviewer actually received.
 */
export const REVIEW_DIFF_CHAR_CAP = 50000;

/**
 * Lockfile basenames whose diff is generated dependency state, not reviewable
 * source. The ONE list: filterLockfilesFromDiff reads only this constant, so a
 * project-level override can replace it without touching the prompt code.
 */
export const LOCKFILE_BASENAMES = Object.freeze([
  'package-lock.json',
  'npm-shrinkwrap.json',
  'yarn.lock',
  'pnpm-lock.yaml',
  'bun.lockb',
  'bun.lock',
  'Cargo.lock',
  'poetry.lock',
  'uv.lock',
  'Pipfile.lock',
  'Gemfile.lock',
  'composer.lock',
  'go.sum',
]);

/**
 * Remove the sections of recognised lockfiles from a unified diff. PURE.
 *
 * Sections are keyed on each `diff --git a/<p> b/<p>` header at a line start:
 * the b-side path names the file, or the a-side path for a deleted file
 * (`+++ /dev/null`). A file is a lockfile when its basename, at any depth, is in
 * LOCKFILE_BASENAMES — a name that merely contains `lock` is not. Content before
 * the first header is kept verbatim, and kept sections keep their order.
 *
 * Returns { diff, omittedLockfiles: [{ path, chars }] }, where `chars` is the
 * length of the removed section. A diff with no lockfile section (headerless
 * included) is returned exactly unchanged.
 */
export function filterLockfilesFromDiff(diff) {
  if (typeof diff !== 'string' || diff.length === 0) return { diff, omittedLockfiles: [] };

  const headerRe = /^diff --git a\/(.+?) b\/(.+)$/gm;
  const sections = [];
  let m;
  while ((m = headerRe.exec(diff)) !== null) {
    sections.push({ start: m.index, aPath: m[1].trim(), bPath: m[2].trim() });
  }
  if (sections.length === 0) return { diff, omittedLockfiles: [] };
  for (let i = 0; i < sections.length; i++) {
    sections[i].end = i + 1 < sections.length ? sections[i + 1].start : diff.length;
  }

  const omittedLockfiles = [];
  const kept = [diff.slice(0, sections[0].start)];
  for (const s of sections) {
    const text = diff.slice(s.start, s.end);
    const deleted = /^\+\+\+ \/dev\/null$/m.test(text);
    const file = deleted ? s.aPath : s.bPath;
    const basename = file.split('/').pop();
    if (LOCKFILE_BASENAMES.includes(basename)) {
      omittedLockfiles.push({ path: file, chars: text.length });
    } else {
      kept.push(text);
    }
  }
  if (omittedLockfiles.length === 0) return { diff, omittedLockfiles };
  return { diff: kept.join(''), omittedLockfiles };
}

/**
 * The lockfile-omission notice placed in the prompt: ONE paragraph (no blank
 * line) beginning `LOCKFILE DIFFS OMITTED`, naming each omitted lockfile.
 */
function buildLockfileOmissionNotice(omittedLockfiles) {
  const paths = omittedLockfiles.map((o) => o.path).join(', ');
  return (
    `LOCKFILE DIFFS OMITTED: the diffs of these lockfiles were omitted from the diff below as generated ` +
    `dependency state: ${paths}. They are still listed under Changed Files. Do NOT review them, and do NOT ` +
    `report them, or anything else, as missing or absent because their diff is not shown.`
  );
}

/**
 * Exec plan-archive paths (backlog.feat.exec-plan-commit-linkage): every on-rail
 * exec commit carries `.rks/plans/<runId>.json`, generated provenance (the
 * executed plan plus its fix plans), not reviewable source. Root-level only.
 */
export const PLAN_ARCHIVE_PATH_RE = /^\.rks\/plans\/[^/]+\.json$/;

/**
 * Remove plan-archive sections from a unified diff. PURE. Same section rule as
 * filterLockfilesFromDiff. Returns { diff, omittedPlanArchives: [{ path, chars }] };
 * a diff with no plan-archive section (headerless included) is returned unchanged.
 */
export function filterPlanArchivesFromDiff(diff) {
  if (typeof diff !== 'string' || diff.length === 0) return { diff, omittedPlanArchives: [] };

  const headerRe = /^diff --git a\/(.+?) b\/(.+)$/gm;
  const sections = [];
  let m;
  while ((m = headerRe.exec(diff)) !== null) {
    sections.push({ start: m.index, aPath: m[1].trim(), bPath: m[2].trim() });
  }
  if (sections.length === 0) return { diff, omittedPlanArchives: [] };
  for (let i = 0; i < sections.length; i++) {
    sections[i].end = i + 1 < sections.length ? sections[i + 1].start : diff.length;
  }

  const omittedPlanArchives = [];
  const kept = [diff.slice(0, sections[0].start)];
  for (const s of sections) {
    const text = diff.slice(s.start, s.end);
    const deleted = /^\+\+\+ \/dev\/null$/m.test(text);
    const file = deleted ? s.aPath : s.bPath;
    if (PLAN_ARCHIVE_PATH_RE.test(file)) {
      omittedPlanArchives.push({ path: file, chars: text.length });
    } else {
      kept.push(text);
    }
  }
  if (omittedPlanArchives.length === 0) return { diff, omittedPlanArchives };
  return { diff: kept.join(''), omittedPlanArchives };
}

/**
 * The plan-archive omission notice: ONE paragraph (no blank line) beginning
 * `PLAN ARCHIVE DIFFS OMITTED`, naming each omitted path.
 */
function buildPlanArchiveOmissionNotice(omittedPlanArchives) {
  const paths = omittedPlanArchives.map((o) => o.path).join(', ');
  return (
    `PLAN ARCHIVE DIFFS OMITTED: the diffs of these exec plan archives were omitted from the diff below as generated ` +
    `provenance: ${paths}. They are still listed under Changed Files. Do NOT review them, and do NOT ` +
    `report them, or anything else, as missing or absent because their diff is not shown.`
  );
}

/** The absence-claim categories a truncated view cannot support at block severity. */
const TRUNCATION_ABSENCE_CATEGORIES = ['ac_coverage', 'test_coverage'];

/**
 * Describe what the reviewer was NOT shown when the review diff exceeds
 * REVIEW_DIFF_CHAR_CAP. PURE, and derived server-side from the FULL diff string
 * that buildReviewPrompt slices — never from the model.
 *
 * Returns null when the diff fits (length at or under the cap). Otherwise:
 *   - truncated: true
 *   - originalChars / includedChars: the review diff's length and the cap
 *   - unseenFiles: every file whose `diff --git` header begins at or past the cut
 *   - partialFile: the one file whose section straddles the cut, with the
 *     new-side number of its last line WHOLLY inside the cap (null when the cut
 *     lands exactly on a file boundary, or no hunk line was wholly included)
 *   - reason: names `diff_truncated` and both sizes
 *
 * The sizes describe the diff handed to the reviewer, which is not necessarily
 * the whole branch diff (a caller may filter it first).
 */
/**
 * The file a `diff --git a/<x> b/<y>` header names. A same-path header whose path itself
 * contains " b/" (`diff --git a/docs/a b/c.md b/docs/a b/c.md`) is split at its midpoint, so
 * the path is `docs/a b/c.md`; any other header keeps the b-side of the non-greedy split.
 * backlog.fix.ship-review-multi-call-followups
 */
function diffHeaderPath(m) {
  const rest = m[0].slice('diff --git a/'.length);
  if ((rest.length - 3) % 2 === 0) {
    const half = (rest.length - 3) / 2;
    const path = rest.slice(0, half);
    if (rest.slice(half, half + 3) === ' b/' && rest.slice(half + 3) === path) return path.trim();
  }
  return m[2].trim();
}

export function computeDiffTruncation(diff) {
  if (typeof diff !== 'string' || diff.length <= REVIEW_DIFF_CHAR_CAP) return null;
  const cap = REVIEW_DIFF_CHAR_CAP;

  // Locate each file section by its `diff --git` header at a line start.
  const sections = [];
  const headerRe = /^diff --git a\/(.+?) b\/(.+)$/gm;
  let m;
  while ((m = headerRe.exec(diff)) !== null) {
    sections.push({ start: m.index, file: diffHeaderPath(m) });
  }
  for (let i = 0; i < sections.length; i++) {
    sections[i].end = i + 1 < sections.length ? sections[i + 1].start : diff.length;
  }

  const unseenFiles = sections.filter((s) => s.start >= cap).map((s) => s.file);

  let partialFile = null;
  const straddling = sections.find((s) => s.start < cap && s.end > cap);
  if (straddling) {
    // Walk only the lines whose terminating newline lies inside the cap.
    let lastIncludedLine = null;
    let newLine = null;
    let pos = straddling.start;
    while (pos < cap) {
      const nl = diff.indexOf('\n', pos);
      if (nl === -1 || nl >= cap) break;
      const line = diff.slice(pos, nl);
      const hunk = line.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
      if (hunk) {
        newLine = Number(hunk[1]);
      } else if (newLine !== null && (line.startsWith('+') || line.startsWith(' '))) {
        lastIncludedLine = newLine;
        newLine += 1;
      }
      pos = nl + 1;
    }
    partialFile = { file: straddling.file, lastIncludedLine };
  }

  return {
    truncated: true,
    originalChars: diff.length,
    includedChars: cap,
    unseenFiles,
    partialFile,
    reason:
      `diff_truncated (the review diff shown to the reviewer is ${diff.length} characters; ` +
      `only the first ${cap} were included in the review prompt)`,
  };
}

/**
 * Downgrade block-severity findings that assert ABSENCE from a truncated view.
 *
 * Decision 3 (2026-10-02): only an LLM finding (index at or past patternCount —
 * pattern findings are computed from the FULL diff and are never touched) at
 * `severity: 'block'`, whose category is NOT in policy.blockCategories, and that
 * is either an ac_coverage/test_coverage finding or about a file the reviewer
 * never saw or the file cut mid-hunk. Every other finding keeps its severity:
 * truncation is not a blanket pass.
 *
 * DOWNGRADED, NOT DROPPED, with `diff_truncated` named in `message` — redaction
 * keeps only message among the free-text fields, so a separate flag would not
 * survive to any consumer.
 */
function softenTruncatedDiffFindings(findings, diffTruncation, { patternCount = 0, blockCategories = [], multiCall = false } = {}) {
  if (!diffTruncation || diffTruncation.truncated !== true || !Array.isArray(findings)) return findings;
  const notSeen = new Set(diffTruncation.unseenFiles || []);
  if (diffTruncation.partialFile?.file) notSeen.add(diffTruncation.partialFile.file);
  for (const p of diffTruncation.partialFiles || []) if (p?.file) notSeen.add(p.file);
  const unseen = new Set(diffTruncation.unseenFiles || []);
  const cut = [diffTruncation.partialFile, ...(diffTruncation.partialFiles || [])].map((p) => p?.file).filter(Boolean);
  const cutFiles = [...new Set(cut)];
  const list = (files) => (files.length > 0 ? files.join(', ') : 'none');
  // A multi-call review sent more than one prefix, so the single-call "shown only the first"
  // claim would be false; name what is actually true for the finding instead.
  // backlog.fix.ship-review-multi-call-followups
  const multiCallNote = (f) => {
    if (typeof f.file === 'string' && unseen.has(f.file)) {
      return `[downgraded: diff_truncated — no successful review call saw ${f.file}, so this cannot be asserted at block severity from the review]`;
    }
    if (typeof f.file === 'string' && cutFiles.includes(f.file)) {
      return `[downgraded: diff_truncated — ${f.file} was cut at the per-call character cap, so no review call saw the whole file and this cannot be asserted at block severity]`;
    }
    return `[downgraded: diff_truncated — the diff was reviewed in several calls; files no successful call saw: ${list([...unseen])}; cut files: ${list(cutFiles)}; so this cannot be asserted at block severity from it]`;
  };
  const hardBlock = Array.isArray(blockCategories) ? blockCategories : [];
  return findings.map((f, i) => {
    if (i < patternCount || !f || f.severity !== 'block') return f;
    if (hardBlock.includes(f.category)) return f;
    const absenceCategory = TRUNCATION_ABSENCE_CATEGORIES.includes(f.category);
    const aboutUnseen = typeof f.file === 'string' && notSeen.has(f.file);
    if (!absenceCategory && !aboutUnseen) return f;
    return {
      ...f,
      severity: 'warn',
      message: multiCall
        ? `${f.message || ''} ${multiCallNote(f)}`.trim()
        : `${f.message || ''} [downgraded: diff_truncated — the reviewer was shown only the first ${diffTruncation.includedChars} of ${diffTruncation.originalChars} characters of the review diff, so this cannot be asserted at block severity from it]`.trim(),
    };
  });
}

/**
 * The FORMER ceiling on reviewer calls (backlog.feat.ship-review-covers-diff-past-char-cap).
 * It no longer bounds the plan: planReviewCalls sends every part of the diff to a reviewer,
 * however many calls that takes, and no code path may use this value to drop part of the
 * diff. Kept only so REVIEW_MAX_CALLS * REVIEW_DIFF_CHAR_CAP still names the old limit.
 * backlog.fix.ship-review-covers-whole-diff
 */
export const REVIEW_MAX_CALLS = 4;

/**
 * Split an over-cap review diff into reviewer calls. PURE.
 *
 * Returns null only when the diff is at or under the cap: one call serves it whole. Every
 * over-cap diff gets a plan. A diff with no `diff --git` header is split into consecutive
 * pieces of at most the cap by splitSectionIntoPieces, one call each, whose `files` entry
 * names the part (backlog.fix.ship-review-headerless-over-cap-diff-split). With headers, `{ calls, beyond }`:
 * consecutive whole sections are packed greedily, in diff order, into chunks of at most
 * REVIEW_DIFF_CHAR_CAP characters, and a section longer than the cap is split into
 * consecutive pieces of at most the cap (at hunk boundaries where one exists, otherwise at
 * line boundaries, otherwise at the cap), each piece a call of its own. EVERY chunk is a
 * call: there is no call ceiling and `beyond` is always empty, so the call diffs, joined
 * in order, equal the input byte for byte. Each call is `{ diff, files, cut: false }`; a
 * piece call also carries `split: { file, piece, pieces }` (1-based) and `header`, the
 * file's diff header, which is NOT repeated inside `diff` — the notice quotes it.
 * backlog.fix.ship-review-covers-whole-diff
 */
export function planReviewCalls(diff) {
  if (typeof diff !== 'string' || diff.length <= REVIEW_DIFF_CHAR_CAP) return null;
  const cap = REVIEW_DIFF_CHAR_CAP;
  const headerRe = /^diff --git a\/(.+?) b\/(.+)$/gm;
  const starts = [];
  let m;
  while ((m = headerRe.exec(diff)) !== null) starts.push({ start: m.index, file: diffHeaderPath(m) });
  if (starts.length < 1) {
    // No recognised `diff --git a/... b/...` header: the whole diff is split, so no part of
    // it is left to the single-call path's first-cap-characters slice. Each piece names its
    // part as its file, so a failed piece call still leaves that part unseen in
    // computeMultiCallTruncation (fail closed).
    // backlog.fix.ship-review-headerless-over-cap-diff-split
    const pieces = splitSectionIntoPieces(diff, cap);
    return {
      calls: pieces.map((text, k) => ({
        diff: text,
        files: [`(diff part ${k + 1} of ${pieces.length}, no diff header)`],
        cut: false,
      })),
      beyond: [],
    };
  }
  // Any text before the first header travels with the first section.
  starts[0].start = 0;
  const sections = starts.map((s, i) => ({
    file: s.file,
    text: diff.slice(s.start, i + 1 < starts.length ? starts[i + 1].start : diff.length),
  }));
  const chunks = [];
  let cur = null;
  for (const s of sections) {
    if (s.text.length > cap) {
      if (cur) chunks.push(cur);
      cur = null;
      const pieces = splitSectionIntoPieces(s.text, cap);
      const header = extractSectionHeader(s.text);
      pieces.forEach((text, k) => {
        chunks.push({
          sections: [{ file: s.file, text }],
          length: text.length,
          split: { file: s.file, piece: k + 1, pieces: pieces.length },
          header,
        });
      });
      continue;
    }
    if (cur && cur.length + s.text.length <= cap) {
      cur.sections.push(s);
      cur.length += s.text.length;
    } else {
      if (cur) chunks.push(cur);
      cur = { sections: [s], length: s.text.length };
    }
  }
  if (cur) chunks.push(cur);
  if (chunks.length < 2) return null;
  const toCall = (c) => ({
    diff: c.sections.map((s) => s.text).join(''),
    files: c.sections.map((s) => s.file),
    cut: false,
    ...(c.split ? { split: c.split, header: c.header } : {}),
  });
  return { calls: chunks.map(toCall), beyond: [] };
}

/**
 * Split one over-cap section into consecutive pieces of at most `cap` characters whose
 * concatenation is the section: cut at the last hunk boundary (a line starting `@@`) in
 * the window that leaves at least one hunk line in the piece, else at the last line
 * boundary, else at the cap. A cut before the piece's first hunk would leave a header-only
 * piece, so it is not taken. PURE.
 */
function splitSectionIntoPieces(text, cap) {
  const pieces = [];
  let rest = text;
  while (rest.length > cap) {
    const win = rest.slice(0, cap);
    const firstHunk = rest.startsWith('@@') ? 0 : rest.indexOf('\n@@') + 1;
    const hunk = win.lastIndexOf('\n@@') + 1;
    let at = hunk > firstHunk ? hunk : -1;
    if (at <= 0) {
      const nl = win.lastIndexOf('\n');
      at = nl >= 0 ? nl + 1 : cap;
    }
    pieces.push(rest.slice(0, at));
    rest = rest.slice(at);
  }
  if (rest.length > 0) pieces.push(rest);
  return pieces;
}

/**
 * A section's diff header: from its `diff --git` line through its `+++ ` line, or the
 * `diff --git` line alone when no `+++ ` line comes before the first hunk. PURE.
 */
function extractSectionHeader(text) {
  const lines = text.split('\n');
  const start = lines.findIndex((l) => l.startsWith('diff --git '));
  if (start === -1) return '';
  for (let i = start + 1; i < lines.length; i++) {
    if (lines[i].startsWith('@@') || lines[i].startsWith('diff --git ')) break;
    if (lines[i].startsWith('+++ ')) return lines.slice(start, i + 1).join('\n');
  }
  return lines[start];
}

/**
 * The per-call notice of a multi-call review: which part this is and what the other calls
 * hold. A call carrying a piece of a split file names the piece, the piece count and the
 * review call numbers carrying that file's other pieces; a non-first piece also quotes the
 * file's diff header, which its diff does not repeat. backlog.fix.ship-review-covers-whole-diff
 */
function buildMultiCallNotice({ index, count, otherFiles, unseenFiles, split = null, header = '', splitCallNumbers = [] }) {
  const list = (files) => (files.length > 0 ? [...new Set(files)].join(', ') : 'none');
  let pieceNote = '';
  if (split) {
    const others = splitCallNumbers.filter((n) => n !== index + 1);
    pieceNote =
      ` This call carries piece ${split.piece} of ${split.pieces} of ${split.file}; its other pieces are in ` +
      `review call(s) ${others.join(', ') || 'none'}. Do NOT report code of ${split.file} as missing, absent, ` +
      `untested or unimplemented because it is not in this piece: it may be in one of those calls.`;
    if (split.piece > 1 && header) {
      pieceNote += ` The diff header of ${split.file} (quoted here, not part of this call's diff):\n\n> ` +
        header.split('\n').join('\n> ') + '\n';
    }
  }
  return (
    `**Multi-call review:** this is review call ${index + 1} of ${count}. The diff was longer than one ` +
    `prompt, so it was split into parts reviewed in several calls; a file longer than one prompt is split ` +
    `into pieces across several calls. Files reviewed in ` +
    `the other calls: ${list(otherFiles)}. Files no call will see: ${list(unseenFiles)}.${pieceNote} Do NOT report ` +
    `anything as missing, absent, untested or unimplemented because it does not appear in this part of the ` +
    `diff: it may be in another call's part. Findings about code you can see are judged as usual.`
  );
}

const VERDICT_RANK = { pass: 0, warn: 1, block: 2 };

/**
 * Merge the successful calls of a multi-call review into one reviewer result. PURE.
 * Findings in call order; verdict the most severe; summaries joined in call order;
 * acCoverage merged by exact entry string: covered if any call covers it, notCovered
 * if some call says so and none covers it, uncertain only if every listing call left
 * it uncertain. The model's `assessed` claim merges to true only when every
 * successful call claimed true. No usable acCoverage in any call stays absent.
 *
 * PER CRITERION when `criteria` (the story's own acceptance criteria) is given: every entry
 * is resolved to a criterion first, so calls naming the same criterion with different text
 * agree. A criterion is covered if any call covered it; otherwise notCovered if any call said
 * so; otherwise uncertain. An entry that resolves to no criterion keeps the exact-string rule
 * in its original list (fail-closed). Without criteria the output is unchanged.
 * backlog.fix.review-ac-coverage-per-criterion
 */
export function mergeReviewCallResults(results, { criteria } = {}) {
  const ok = (results || []).filter((r) => r && r.ok);
  const verdict = ok.reduce((v, r) => ((VERDICT_RANK[r.verdict] ?? 0) > (VERDICT_RANK[v] ?? 0) ? r.verdict : v), 'pass');
  const summary = ok.map((r) => r.summary).filter((s) => typeof s === 'string' && s.trim() !== '').join(' ');
  // Deduped by (category, file, line, message), keeping the first in call order; an absent
  // field compares as absent. backlog.fix.ship-review-multi-call-followups
  const seenKeys = new Set();
  const findings = ok.flatMap((r) => (Array.isArray(r.findings) ? r.findings : [])).filter((f) => {
    const key = JSON.stringify(['category', 'file', 'line', 'message'].map((k) => (f && f[k] !== undefined ? ['v', f[k]] : ['absent'])));
    if (seenKeys.has(key)) return false;
    seenKeys.add(key);
    return true;
  });
  const usable = ok.map((r) => r.acCoverage).filter((a) => a && typeof a === 'object' && !Array.isArray(a));
  let acCoverage;
  if (usable.length > 0) {
    const union = (key) => [...new Set(usable.flatMap((a) => (Array.isArray(a[key]) ? a[key] : [])))];
    const covered = union('covered');
    const assessed = ok.every((r) => r.acCoverage && r.acCoverage.assessed === true);
    if (Array.isArray(criteria) && criteria.length > 0) {
      const idx = (e) => resolveCriterionIndex(e, criteria);
      const coveredIdx = new Set(covered.map(idx).filter((i) => i !== -1));
      const perCriterion = (entries, excluded) => {
        const seen = new Set();
        return entries.filter((e) => {
          const i = idx(e);
          if (i === -1) return !excluded.raw.includes(e);
          if (excluded.idx.has(i) || seen.has(i)) return false;
          seen.add(i);
          return true;
        });
      };
      const notCovered = perCriterion(union('notCovered'), { idx: coveredIdx, raw: covered });
      const notCoveredIdx = new Set(notCovered.map(idx).filter((i) => i !== -1));
      const uncertain = perCriterion(union('uncertain'), {
        idx: new Set([...coveredIdx, ...notCoveredIdx]),
        raw: [...covered, ...notCovered],
      });
      acCoverage = { covered, notCovered, uncertain, assessed };
    } else {
      const notCovered = union('notCovered').filter((e) => !covered.includes(e));
      const uncertain = union('uncertain').filter((e) => !covered.includes(e) && !notCovered.includes(e));
      acCoverage = { covered, notCovered, uncertain, assessed };
    }
  }
  return { ok: true, verdict, summary, findings, ...(acCoverage ? { acCoverage } : {}) };
}

/**
 * Paths whose diff sections a coverage-resolution call is shown first: test files carry the
 * evidence that a criterion is met. backlog.fix.ship-review-cross-call-coverage-resolution
 */
export const COVERAGE_RESOLUTION_TEST_PATH_RE = /(^|\/)(tests?|__tests__)\/|\.(test|spec)\.[cm]?[jt]sx?$/;

/**
 * Plan the ONE cross-call coverage-resolution call of a multi-call review. PURE.
 *
 * Each call of a multi-call review saw only its part, so a criterion whose code is in one
 * call and whose evidence is in another can be left uncertain by every call. This plans one
 * further call that may settle exactly those criteria. Returns null (no call) unless ALL of
 * these hold: the story has criteria; the merged acCoverage claimed assessed; notCovered is
 * empty (the advance is suppressed whatever the call says); uncertain is not empty; and EVERY
 * uncertain entry resolves to a story criterion (an unresolved entry stays uncertain whatever
 * the call says). Otherwise { uncertain, criteria, diff, files, excludedFiles }: `criteria` is
 * the story text of each uncertain criterion, in story order; `diff` holds whole file sections
 * of promptDiff, test files first and then the rest, each group in diff order, packed while
 * the total stays within REVIEW_DIFF_CHAR_CAP. A section that does not fit is left out and
 * named in excludedFiles. No section fits: null.
 * backlog.fix.ship-review-cross-call-coverage-resolution
 */
export function planCoverageResolution({ promptDiff, acCoverage, criteria } = {}) {
  if (!Array.isArray(criteria) || criteria.length === 0) return null;
  if (!acCoverage || typeof acCoverage !== 'object' || Array.isArray(acCoverage)) return null;
  if (acCoverage.assessed !== true) return null;
  if (Array.isArray(acCoverage.notCovered) && acCoverage.notCovered.length > 0) return null;
  const uncertain = Array.isArray(acCoverage.uncertain) ? acCoverage.uncertain : [];
  if (uncertain.length === 0) return null;
  const idx = uncertain.map((e) => resolveCriterionIndex(e, criteria));
  if (idx.some((i) => i === -1)) return null;
  if (typeof promptDiff !== 'string' || promptDiff.length === 0) return null;
  const headerRe = /^diff --git a\/(.+?) b\/(.+)$/gm;
  const starts = [];
  let m;
  while ((m = headerRe.exec(promptDiff)) !== null) starts.push({ start: m.index, file: diffHeaderPath(m) });
  if (starts.length < 1) return null;
  starts[0].start = 0;
  const sections = starts.map((s, i) => ({
    file: s.file,
    text: promptDiff.slice(s.start, i + 1 < starts.length ? starts[i + 1].start : promptDiff.length),
  }));
  const isTest = (s) => COVERAGE_RESOLUTION_TEST_PATH_RE.test(s.file);
  const ordered = [...sections.filter(isTest), ...sections.filter((s) => !isTest(s))];
  const picked = [];
  const excludedFiles = [];
  let length = 0;
  for (const s of ordered) {
    if (length + s.text.length <= REVIEW_DIFF_CHAR_CAP) {
      picked.push(s);
      length += s.text.length;
    } else {
      excludedFiles.push(s.file);
    }
  }
  if (picked.length === 0) return null;
  const order = [...new Set(idx)].sort((a, b) => a - b);
  return {
    uncertain: [...uncertain],
    criteria: order.map((i) => criteria[i]),
    diff: picked.map((s) => s.text).join(''),
    files: picked.map((s) => s.file),
    excludedFiles,
  };
}

/**
 * The notice of a coverage-resolution call, passed in the slot the per-call notice uses. It
 * names the criteria to settle (story text, never model text), the files shown and the files
 * not shown, and forbids listing a criterion covered on the assumption that unseen code meets
 * it. backlog.fix.ship-review-cross-call-coverage-resolution
 */
export function buildCoverageResolutionNotice({ callCount, criteria = [], files = [], excludedFiles = [] } = {}) {
  const list = (xs) => (xs.length > 0 ? [...new Set(xs)].join(', ') : 'none');
  return (
    `**Coverage resolution call:** the diff was reviewed in ${callCount} calls, each seeing only its own part, ` +
    `and no call could settle the acceptance criteria listed below. This call shows the diff of: ${list(files)}. ` +
    `Files of the change NOT shown in this call: ${list(excludedFiles)}. Judge ONLY these criteria, and quote ` +
    `each one exactly in acCoverage:\n` +
    criteria.map((c) => `- ${c}`).join('\n') +
    `\nList a criterion as covered only when the diff shown here, or the Observed Test Run, shows that it is met. ` +
    `List it as notCovered when what is shown here shows that it is not met. Otherwise leave it uncertain: never ` +
    `list a criterion as covered on the assumption that a file not shown here meets it.`
  );
}

/**
 * Fold the coverage-resolution call into the merged multi-call result. PURE.
 * Only entries of the resolution's acCoverage that resolve to one of the `uncertain` criteria
 * are read, and only when the resolution claimed assessed true. A criterion the resolution
 * lists covered moves from uncertain to covered; one it lists notCovered moves to notCovered;
 * one it lists as both, or not at all, stays uncertain. The merged covered and notCovered
 * entries are never removed. Verdict and findings merge through mergeReviewCallResults, so the
 * call can add a finding or raise the verdict but never lower either. A failed resolution, or
 * a merged result with no acCoverage, returns the merged result unchanged. `moved` names each
 * moved criterion by its story text. backlog.fix.ship-review-cross-call-coverage-resolution
 */
export function applyCoverageResolution(merged, resolution, { criteria, uncertain } = {}) {
  const moved = { covered: [], notCovered: [] };
  if (!merged || merged.ok !== true || !merged.acCoverage || !resolution || resolution.ok !== true) {
    return { result: merged, moved };
  }
  const idx = (e) => resolveCriterionIndex(e, criteria);
  const target = new Set((Array.isArray(uncertain) ? uncertain : []).map(idx).filter((i) => i !== -1));
  const rc = resolution.acCoverage;
  const usable = !!rc && typeof rc === 'object' && !Array.isArray(rc) && rc.assessed === true;
  const pick = (key) =>
    usable && Array.isArray(rc[key]) ? rc[key].filter((e) => typeof e === 'string' && target.has(idx(e))) : [];
  const notCoveredIdx = new Set(pick('notCovered').map(idx));
  const both = new Set(pick('covered').map(idx).filter((i) => notCoveredIdx.has(i)));
  const covered = pick('covered').filter((e) => !both.has(idx(e)));
  const notCovered = pick('notCovered').filter((e) => !both.has(idx(e)));
  const restricted = {
    ok: true,
    verdict: resolution.verdict,
    summary: resolution.summary,
    findings: resolution.findings,
    acCoverage: { covered, notCovered, uncertain: [], assessed: merged.acCoverage.assessed === true },
  };
  const result = mergeReviewCallResults([merged, restricted], { criteria });
  const texts = (entries) => [...new Set(entries.map(idx))].sort((a, b) => a - b).map((i) => criteria[i]);
  moved.covered = texts(covered);
  moved.notCovered = texts(notCovered);
  return { result, moved };
}

/**
 * What a multi-call review did NOT show any reviewer, in computeDiffTruncation's
 * shape, or null when every file reached a successful call uncut. unseenFiles are
 * the files no successful call saw (past the bound, or in a failed call);
 * partialFile is the first cut file (partialFiles lists all when more than one);
 * includedChars counts the diff characters actually sent across successful calls.
 */
function computeMultiCallTruncation(promptDiff, plan, callOutcomes) {
  // A file counts as seen only when EVERY planned call listing it succeeded, so a file split
  // across calls is never counted reviewed while one of its pieces went unseen.
  // backlog.fix.ship-review-covers-whole-diff
  const failedFiles = new Set();
  plan.calls.forEach((c, i) => {
    if (!callOutcomes[i]?.ok) for (const f of c.files) failedFiles.add(f);
  });
  const seen = new Set();
  const partials = [];
  let included = 0;
  plan.calls.forEach((c, i) => {
    if (!callOutcomes[i]?.ok) return;
    for (const f of c.files) if (!failedFiles.has(f)) seen.add(f);
    included += Math.min(c.diff.length, REVIEW_DIFF_CHAR_CAP);
    if (c.cut) {
      const t = computeDiffTruncation(c.diff);
      if (t?.partialFile) partials.push(t.partialFile);
    }
  });
  const allFiles = [...plan.calls, ...plan.beyond].flatMap((c) => c.files);
  const unseenFiles = [...new Set(allFiles.filter((f) => !seen.has(f)))];
  if (unseenFiles.length === 0 && partials.length === 0) return null;
  const failed = callOutcomes.map((o, i) => ({ o, i })).filter(({ o }) => o && !o.ok);
  const okCount = callOutcomes.filter((o) => o?.ok).length;
  return {
    truncated: true,
    originalChars: promptDiff.length,
    includedChars: included,
    unseenFiles,
    partialFile: partials[0] || null,
    ...(partials.length > 1 ? { partialFiles: partials } : {}),
    reason:
      `diff_truncated (the review diff is ${promptDiff.length} characters; ${included} were shown across ` +
      `${okCount} review call(s))` +
      failed.map(({ o, i }) => `; review_call_failed (call index ${i}: ${o.cause || 'call_failed'})`).join(''),
  };
}

/**
 * In a multi-call review each call saw only its part, so an absence finding at block
 * (ac_coverage / test_coverage, category not in blockCategories) is downgraded to
 * warn with `multi_call_partial_view` named; the criterion decision rests on the
 * merged acCoverage. Pattern findings and every other category are untouched.
 */
function softenMultiCallAbsenceFindings(findings, { patternCount = 0, blockCategories = [] } = {}) {
  const hardBlock = Array.isArray(blockCategories) ? blockCategories : [];
  return findings.map((f, i) => {
    if (i < patternCount || !f || f.severity !== 'block') return f;
    if (hardBlock.includes(f.category) || !TRUNCATION_ABSENCE_CATEGORIES.includes(f.category)) return f;
    return {
      ...f,
      severity: 'warn',
      message: `${f.message || ''} [downgraded: multi_call_partial_view — the diff was reviewed in several calls and each saw only its part, so an absence cannot be asserted at block severity from one]`.trim(),
    };
  });
}

/**
 * The CLOSED phrase set by which a finding's own text declares a lower severity
 * than its block severity field (P1-P6, then P7-P8). Every phrase refers to the
 * finding itself ("this" / "this finding"), so prose describing CODE cannot match.
 */
const SELF_DOWNGRADE_RE = /\bdowngrad(?:e|ing|ed)\s+this(?:\s+finding)?\s+to\s+(info|warn)\b/gi;
const SELF_LEVEL_RE = /\bthis\s+finding\s+is\s+(informational|non-blocking)\b/gi;

/** The lower severity a text self-declares ('warn' wins over 'info'), or null. */
function selfDeclaredLevel(text) {
  if (typeof text !== 'string' || !text) return null;
  const levels = new Set();
  for (const m of text.matchAll(SELF_DOWNGRADE_RE)) levels.add(m[1].toLowerCase());
  for (const m of text.matchAll(SELF_LEVEL_RE)) {
    levels.add(m[1].toLowerCase() === 'informational' ? 'info' : 'warn');
  }
  if (levels.has('warn')) return 'warn';
  if (levels.has('info')) return 'info';
  return null;
}

/**
 * Reconcile a block finding whose own text declares a lower severity.
 *
 * PURE. Only an LLM finding (index at or past patternCount) at
 * `severity: 'block'`, whose category is NOT in policy.blockCategories, is
 * considered; its `message` and `suggestion` are scanned for the closed phrase
 * set above. When one finding declares both info and warn, it reconciles to
 * warn. DOWNGRADED, NOT DROPPED, with `self_declared_severity` named in
 * `message`. Never throws; a non-array input is returned unchanged.
 */
export function reconcileSelfDeclaredSeverity(findings, { patternCount = 0, blockCategories = [] } = {}) {
  if (!Array.isArray(findings)) return findings;
  const hardBlock = Array.isArray(blockCategories) ? blockCategories : [];
  return findings.map((f, i) => {
    if (i < patternCount || !f || f.severity !== 'block') return f;
    if (hardBlock.includes(f.category)) return f;
    const fromMessage = selfDeclaredLevel(f.message);
    const fromSuggestion = selfDeclaredLevel(f.suggestion);
    const level =
      fromMessage === 'warn' || fromSuggestion === 'warn' ? 'warn' : fromMessage || fromSuggestion;
    if (!level) return f;
    return {
      ...f,
      severity: level,
      message: `${f.message || ''} [downgraded: self_declared_severity — the finding's own text declares severity ${level}, contradicting its block severity field]`.trim(),
    };
  });
}

/**
 * The closed phrase set for a finding that asserts a TEST, IMPORT or RUNTIME failure:
 * a claim an observed run of the code either bears out or disproves. Matched against
 * the finding's `message` only. backlog.fix.ship-review-ignores-observed-test-results
 */
const RUNTIME_FAILURE_CLAIM_PATTERNS = [
  /\bfail(?:s|ed|ing|ure)?\s+(?:at|on|during)\s+(?:import|load|runtime|run\s*time|module\s+load)\b/i,
  /\b(?:will|would|is\s+going\s+to)\s+(?:fail|throw|crash)\b/i,
  /\bcause\s+[^.;]{0,80}?\bto\s+(?:fail|throw|crash)\b/i,
  /\b(?:is|are)\s+not\s+exported\b|\bnot\s+exported\s+from\b|\bdoes\s+not\s+export\b/i,
  /\b(?:does\s+not|doesn't|never)\s+throws?\b/i,
  /\b(?:TypeError|ReferenceError|SyntaxError|ERR_MODULE_NOT_FOUND)\b/,
  /\bcannot\s+find\s+module\b/i,
  /\bis\s+not\s+(?:defined|a\s+function)\b/i,
  /\bimport\s+(?:error|failure)\b/i,
  /\btests?\s+(?:will|would)\s+(?:fail|not\s+pass)\b/i,
];

function assertsRuntimeFailure(message) {
  if (typeof message !== 'string' || message === '') return false;
  return RUNTIME_FAILURE_CLAIM_PATTERNS.some((re) => re.test(message));
}

const FULL_SHA_RE = /^[0-9a-f]{40}$/;

/** A repo-relative path in the one spelling the coverage check compares. */
function normalizeEvidencePath(p) {
  return typeof p === 'string' ? p.replace(/\\/g, '/').replace(/^\.\//, '') : null;
}

/**
 * Whether `testEvidence` is an observed passing run bound to `reviewedSha`.
 * Fails closed on every malformed or partial shape.
 */
function isPassingEvidenceFor(testEvidence, reviewedSha) {
  if (!testEvidence || typeof testEvidence !== 'object' || Array.isArray(testEvidence)) return false;
  if (typeof reviewedSha !== 'string' || !FULL_SHA_RE.test(reviewedSha)) return false;
  if (testEvidence.source !== 'observed') return false;
  if (testEvidence.sha !== reviewedSha) return false;
  if (testEvidence.exitCode !== 0) return false;
  if (testEvidence.failed !== 0) return false;
  // A run that executed nothing is not evidence about anything.
  if (!Number.isInteger(testEvidence.passed) || testEvidence.passed <= 0) return false;
  return Array.isArray(testEvidence.testPaths);
}

/**
 * Downgrade LLM block findings that an observed passing test run disproves.
 *
 * PURE. A finding is downgraded from block to warn only when ALL of these hold:
 * `testEvidence` is an observed passing run (exitCode 0, failed 0) whose `sha`
 * equals `reviewedSha` (runReview's own `git rev-parse HEAD` reading; null softens
 * nothing); the finding is an LLM finding (index at or past patternCount) whose
 * category is NOT in policy.blockCategories; its `message` asserts a test, import or
 * runtime failure; and (rule R8) its `file` is one of `testEvidence.testPaths` or one
 * of the `targetFiles` path strings. DOWNGRADED, NOT DROPPED, with
 * `test_evidence_contradicted`, the evidence SHA and the paths that ran named in
 * `message`. Every finding not downgraded is returned as the same reference.
 * backlog.fix.ship-review-ignores-observed-test-results
 */
export function softenTestEvidenceContradictedFindings(
  findings,
  { testEvidence, reviewedSha = null, patternCount = 0, blockCategories = [], targetFiles = [] } = {},
) {
  if (!Array.isArray(findings)) return findings;
  if (!isPassingEvidenceFor(testEvidence, reviewedSha)) return findings;
  const ran = testEvidence.testPaths.map(normalizeEvidencePath).filter(Boolean);
  const targets = (Array.isArray(targetFiles) ? targetFiles : []).map(normalizeEvidencePath).filter(Boolean);
  const covered = new Set([...ran, ...targets]);
  const hardBlock = Array.isArray(blockCategories) ? blockCategories : [];
  const note =
    `[downgraded: test_evidence_contradicted — an observed passing test run on ${testEvidence.sha} ` +
    `(exitCode 0, ${testEvidence.passed} passed, 0 failed; tests run: ${ran.length > 0 ? ran.join(', ') : 'none'}) ` +
    `covers this file and contradicts the test, import or runtime failure this finding asserts]`;
  return findings.map((f, i) => {
    if (i < patternCount || !f || f.severity !== 'block') return f;
    if (hardBlock.includes(f.category)) return f;
    const file = normalizeEvidencePath(f.file);
    if (!file || !covered.has(file)) return f;
    if (!assertsRuntimeFailure(f.message)) return f;
    return { ...f, severity: 'warn', message: `${f.message || ''} ${note}`.trim() };
  });
}

/** The repo's subprocess-timeout floor (tests/unit/subprocess-timeout-convention.test.mjs). */
const REVIEW_HEAD_READ_TIMEOUT_MS = 120000;

/**
 * runReview's OWN reading of the SHA it reviews: `git rev-parse HEAD` in projectRoot.
 * Null on a spawn error, a non-zero status, a signal or stdout that is not a 40-character
 * hex SHA. Never taken from a caller or from the evidence.
 */
function readReviewedHeadSha(projectRoot) {
  try {
    const r = spawnSync('git', ['rev-parse', 'HEAD'], {
      cwd: projectRoot,
      encoding: 'utf8',
      timeout: REVIEW_HEAD_READ_TIMEOUT_MS,
    });
    if (!r || r.error || r.status !== 0 || r.signal) return null;
    const sha = String(r.stdout || '').trim();
    return FULL_SHA_RE.test(sha) ? sha : null;
  } catch {
    return null;
  }
}

/**
 * The story's `[process]` frontmatter testRequirements, each tagged with a stable identifier
 * (`P1`, `P2`, ... in array order among the `[process]` entries). The prompt renders exactly
 * these, and server-side reconciliation keys on exactly these, so the reviewer and the server
 * read the same text. `story` is the object runReview loads with readNote, which spreads the
 * note's frontmatter onto it. backlog.fix.ship-review-process-criteria-observed-evidence
 */
function processRequirementsOf(story) {
  const reqs = Array.isArray(story?.testRequirements) ? story.testRequirements : [];
  return reqs.filter((r) => isProcessRequirement(r)).map((text, i) => ({ id: `P${i + 1}`, text }));
}

/** Path-shaped token: backtick-quoted, or a bare token holding a `/` or a file extension. */
const REQUIREMENT_PATH_TOKEN_RE = /`([^`\s]+)`|(?<![\w/.-])((?:[\w.-]+\/)*[\w-][\w.-]*\.[A-Za-z0-9]+|(?:[\w.-]+\/)+[\w.-]+)(?![\w/-])/g;
/** The requirement asserts non-modification. */
const NOT_MODIFIED_RE = /\b(?:is|are|remains?|stays?)\s+not\s+(?:modified|changed|touched|edited)\b|\b(?:is|are|remains?|stays?)\s+(?:unmodified|unchanged|untouched)\b/i;

/**
 * The requirement also asserts that a test passes (backlog.fix.named-witness-failing-files-scoped-to-requested).
 * A non-modification requirement carrying it is COMPOUND: both halves must be observed.
 */
const PASS_ASSERTION_RE = /\bpass(?:es|ed|ing)?\b/i;

/**
 * For a `[process]` requirement that asserts non-modification (matches NOT_MODIFIED_RE): its
 * distinct named paths and whether it is compound (also asserts a test passes). Null when the
 * requirement asserts nothing about modification.
 */
function nonModificationOf(requirementText) {
  if (typeof requirementText !== 'string') return null;
  const body = requirementText.startsWith('[process] ') ? requirementText.slice('[process] '.length) : requirementText;
  if (!NOT_MODIFIED_RE.test(body)) return null;
  const paths = new Set();
  for (const m of body.matchAll(REQUIREMENT_PATH_TOKEN_RE)) {
    const raw = (m[1] || m[2] || '').replace(/[.,;:]+$/, '');
    const p = normalizeEvidencePath(raw);
    if (p) paths.add(p);
  }
  return { paths: [...paths], compound: PASS_ASSERTION_RE.test(body) };
}

/** Output cap for one `git show HEAD:<path>` read of a changed test file. */
const TEST_FILE_READ_MAX_BUFFER = 10 * 1024 * 1024;

/**
 * Full content of one changed test file from the tree under review, or null when it cannot be
 * observed. tree 'HEAD' (ship path: runReview reviewed `${targetBranch}...HEAD`) reads the
 * committed blob with `git show HEAD:<path>` and never the disk, so an uncommitted edit to a
 * committed test file cannot decide the criterion. tree 'workingTree' (preview path) reads the
 * file on disk, the tree the preview assembled its change from.
 */
function readChangedTestFile(root, file, tree) {
  if (tree === 'workingTree') {
    try {
      return fs.readFileSync(path.resolve(root, file), 'utf8');
    } catch {
      return null;
    }
  }
  try {
    const r = spawnSync('git', ['show', `HEAD:${file}`], {
      cwd: root,
      encoding: 'utf8',
      timeout: REVIEW_HEAD_READ_TIMEOUT_MS,
      maxBuffer: TEST_FILE_READ_MAX_BUFFER,
    });
    if (!r || r.error || r.status !== 0 || r.signal || typeof r.stdout !== 'string') return null;
    return r.stdout;
  } catch {
    return null;
  }
}

/**
 * Read every changed test file IN FULL from the tree under review ('HEAD' on the ship path,
 * 'workingTree' on the preview path) and scan it for subprocess spawns that carry no timeout.
 * Returns { tree, files, violations } with violations as [{ file, line, fn }], or null when
 * there is no projectRoot, the tree is not named, no test file changed, or any changed test
 * file cannot be read, resolves outside projectRoot, is undecidable (findUndecidedSubprocessCalls:
 * any child_process access other than a plain named import of detector-visible names, any execa
 * reference, execFileSync / execFile or member-call spawns, or a bound-name reference the detector
 * does not judge correctly), or has a flagged call in a file that also holds a setTimeout kill guard
 * (hasSetTimeoutKillGuard): the server never decides a criterion it did not observe.
 * backlog.fix.ship-review-reconciles-subprocess-timeout-criterion
 */
function scanChangedTestFilesForTimeouts(changed, projectRoot, tree) {
  if (typeof projectRoot !== 'string' || projectRoot === '') return null;
  if (tree !== 'HEAD' && tree !== 'workingTree') return null;
  // Only JavaScript / TypeScript test files: a snapshot or a `*.test.*.md` note holds no spawn to scan.
  const files = [...changed].filter((p) => TEST_CODE_FILE_BASENAME_RE.test(path.posix.basename(p)));
  if (files.length === 0) return null;
  const root = path.resolve(projectRoot);
  const violations = [];
  for (const file of files) {
    const abs = path.resolve(root, file);
    if (!abs.startsWith(root + path.sep)) return null;
    const src = readChangedTestFile(root, file, tree);
    if (src === null) return null;
    // Subprocess access the detector cannot see or judge: no verdict is observed.
    if (findUndecidedSubprocessCalls(src).length > 0) return null;
    const found = findSubprocessTimeoutViolations(src);
    // A flagged call may be guarded by a setTimeout kill guard the detector cannot see.
    if (found.length > 0 && hasSetTimeoutKillGuard(src)) return null;
    for (const v of found) violations.push({ file, line: v.line, fn: v.fn });
  }
  return { tree, files, violations };
}

/** The rendered `[process]` requirement an acCoverage entry names: by identifier, or by exact text. */
function matchProcessRequirement(entry, rendered) {
  if (typeof entry !== 'string' || rendered.length === 0) return null;
  const ids = new Set([...entry.matchAll(/\[(P\d+)\]/g)].map((m) => m[1]));
  const byId = rendered.filter((r) => ids.has(r.id));
  if (byId.length === 1) return byId[0];
  if (byId.length > 1) return null;
  const trimmed = entry.trim();
  return rendered.find((r) => r.text === trimmed) || null;
}

/**
 * Reconcile the reviewer's UNCERTAIN acCoverage entries against the server-computed
 * changedFiles list. An entry matched to a rendered `[process]` requirement that asserts a
 * single named path is not modified moves to `covered` when that path is absent from
 * changedFiles and to `notCovered` when it is present. Every other entry stays where the
 * reviewer put it. Returns the bound coverage unchanged (same object) and an empty record list
 * when nothing moved, so an unreconciled review is byte-identical.
 */
function reconcileProcessCriteria(acCoverage, { story, changedFiles, projectRoot, tree, testEvidence = null, reviewedSha = null }) {
  const none = { acCoverage, records: [] };
  if (!acCoverage || typeof acCoverage !== 'object' || !Array.isArray(acCoverage.uncertain)) return none;
  const rendered = processRequirementsOf(story);
  if (rendered.length === 0) return none;
  const changed = new Set((Array.isArray(changedFiles) ? changedFiles : []).map(normalizeEvidencePath).filter(Boolean));
  const scrubPolicy = { securityPatterns: DEFAULT_SECURITY_PATTERNS };
  const keep = [];
  const toCovered = [];
  const toNotCovered = [];
  const records = [];
  // Computed once, on the first subprocess-timeout entry; undefined means not yet scanned.
  let timeoutScan;
  for (const entry of acCoverage.uncertain) {
    const req = matchProcessRequirement(entry, rendered);
    if (req && isSubprocessTimeoutRequirement(req.text)) {
      if (timeoutScan === undefined) timeoutScan = scanChangedTestFilesForTimeouts(changed, projectRoot, tree);
      if (!timeoutScan) {
        keep.push(entry);
        continue;
      }
      const compliant = timeoutScan.violations.length === 0;
      (compliant ? toCovered : toNotCovered).push(entry);
      records.push({
        criterion: scrubSecretLiterals(entry, scrubPolicy),
        requirement: scrubSecretLiterals(req.text, scrubPolicy),
        identifier: req.id,
        from: 'uncertain',
        to: compliant ? 'covered' : 'notCovered',
        observation: {
          source: 'subprocessTimeoutScan',
          tree: timeoutScan.tree,
          files: [...timeoutScan.files],
          violations: timeoutScan.violations.map((v) => ({ ...v })),
        },
      });
      continue;
    }
    const record = (to, observation) => {
      (to === 'covered' ? toCovered : toNotCovered).push(entry);
      records.push({
        criterion: scrubSecretLiterals(entry, scrubPolicy),
        requirement: scrubSecretLiterals(req.text, scrubPolicy),
        identifier: req.id,
        from: 'uncertain',
        to,
        observation,
      });
    };
    // backlog.fix.named-witness-failing-files-scoped-to-requested: a requirement asserting
    // non-modification is never decided by the witness rule on its own, because a passing run is no
    // observation about modification. One path, pure: decided from changedFiles only. One path,
    // compound ("passes and is not modified"): notCovered when the path changed; otherwise the
    // witness rule decides the pass half, and covered needs both observations. Several paths, or
    // none: stays uncertain for the reviewer. A compound requirement naming a single non-test path
    // stays uncertain too (the witness rule names no test path): the conservative direction.
    const nm = req ? nonModificationOf(req.text) : null;
    if (nm) {
      if (nm.paths.length !== 1) {
        keep.push(entry);
        continue;
      }
      const target = nm.paths[0];
      const inChangedFiles = changed.has(target);
      const changedObservation = { source: 'changedFiles', path: target, inChangedFiles };
      if (!nm.compound || inChangedFiles) {
        record(inChangedFiles ? 'notCovered' : 'covered', changedObservation);
        continue;
      }
      const passHalf = decideNamedWitnesses(req.text, testEvidence, reviewedSha);
      if (passHalf?.to === 'notCovered') {
        record('notCovered', passHalf.observation);
      } else if (passHalf?.to === 'covered') {
        record('covered', {
          source: 'changedFilesAndObservedTestRun',
          path: target,
          inChangedFiles: false,
          testRun: passHalf.observation,
        });
      } else {
        keep.push(entry);
      }
      continue;
    }
    // backlog.fix.offrail-review-attributes-test-failures-per-file: a [process] requirement that
    // names test files (and asserts no non-modification) is decided from the rail's own observed
    // run on the reviewed commit, by file.
    const witness = req ? decideNamedWitnesses(req.text, testEvidence, reviewedSha) : null;
    if (witness) {
      record(witness.to, witness.observation);
      continue;
    }
    keep.push(entry);
  }
  if (records.length === 0) return none;
  const list = (v) => (Array.isArray(v) ? v : []);
  return {
    acCoverage: {
      ...acCoverage,
      covered: [...list(acCoverage.covered), ...toCovered],
      notCovered: [...list(acCoverage.notCovered), ...toNotCovered],
      uncertain: keep,
    },
    records,
  };
}

/**
 * Reconcile the reviewer's UNCERTAIN acCoverage entries that resolve to a labelled Acceptance
 * Criteria item bound, through the story's own requirementCoverage, to tests the rail observed
 * per test on the reviewed SHA. backlog.fix.offrail-criteria-decided-from-bound-test-evidence
 * Binding: the non-[process] testRequirements carrying the criterion's label (AC7), each with at
 * least one usable requirementCoverage entry whose testFile the run requested. Observation: exactly
 * one per-test observation per mapped entry (observedIdMatchesEntry, the rule exec's coverage gate
 * uses). Decision: any observed failed moves the entry to notCovered; all observed passed moves it
 * to covered; anything else leaves it uncertain. covered and notCovered entries are never read.
 * Nothing moved: the same object and an empty record list.
 */
function reconcileBoundCriteria(acCoverage, { story, criteria, testEvidence = null, reviewedSha = null }) {
  const none = { acCoverage, records: [] };
  if (!acCoverage || typeof acCoverage !== 'object' || !Array.isArray(acCoverage.uncertain)) return none;
  if (acCoverage.uncertain.length === 0 || !Array.isArray(criteria) || criteria.length === 0) return none;
  if (!testEvidence || typeof testEvidence !== 'object' || Array.isArray(testEvidence)) return none;
  if (testEvidence.source !== 'observed') return none;
  if (typeof reviewedSha !== 'string' || reviewedSha === '' || testEvidence.sha !== reviewedSha) return none;
  if (!Array.isArray(testEvidence.testObservations) || typeof testEvidence.testRunner !== 'string') return none;
  if (!Array.isArray(testEvidence.testPaths)) return none;
  const binding = {
    criteria,
    reqs: Array.isArray(story?.testRequirements) ? story.testRequirements : [],
    coverage: Array.isArray(story?.requirementCoverage) ? story.requirementCoverage : [],
    requested: new Set(testEvidence.testPaths.map(normalizeEvidencePath).filter(Boolean)),
    observations: testEvidence.testObservations.filter((o) => o && typeof o.id === 'string' && typeof o.status === 'string'),
    runner: testEvidence.testRunner,
  };
  const scrubPolicy = { securityPatterns: DEFAULT_SECURITY_PATTERNS };
  const keep = [];
  const toCovered = [];
  const toNotCovered = [];
  const records = [];
  for (const entry of acCoverage.uncertain) {
    const decision = decideBoundCriterion(entry, binding);
    if (!decision) {
      keep.push(entry);
      continue;
    }
    (decision.to === 'covered' ? toCovered : toNotCovered).push(entry);
    records.push({
      criterion: scrubSecretLiterals(entry, scrubPolicy),
      requirement: scrubSecretLiterals(decision.requirements.join('\n'), scrubPolicy),
      identifier: decision.label,
      from: 'uncertain',
      to: decision.to,
      observation: {
        source: 'boundTestObservation',
        sha: testEvidence.sha,
        tests: decision.tests.map((t) => ({ ...t, path: scrubSecretLiterals(t.path, scrubPolicy) })),
      },
    });
  }
  if (records.length === 0) return none;
  const list = (v) => (Array.isArray(v) ? v : []);
  return {
    acCoverage: {
      ...acCoverage,
      covered: [...list(acCoverage.covered), ...toCovered],
      notCovered: [...list(acCoverage.notCovered), ...toNotCovered],
      uncertain: keep,
    },
    records,
  };
}

/**
 * One uncertain entry's bound decision: { to, label, requirements, tests }, or null when the entry
 * stays uncertain. Any unresolved binding or observation returns null, whatever the order.
 */
function decideBoundCriterion(entry, { criteria, reqs, coverage, requested, observations, runner }) {
  const idx = resolveCriterionIndex(entry, criteria);
  if (idx === -1) return null;
  const label = criterionLabel(criteria[idx]);
  if (!label) return null;
  const bound = [];
  reqs.forEach((text, index) => {
    if (typeof text === 'string' && !isProcessRequirement(text) && criterionLabel(text) === label) bound.push(index);
  });
  if (bound.length === 0) return null;
  const tests = [];
  for (const index of bound) {
    const mapped = coverage.filter((e) => e && typeof e === 'object' && e.index === index
      && typeof e.testFile === 'string' && e.testFile !== '' && typeof e.path === 'string' && e.path !== '');
    if (mapped.length === 0) return null;
    for (const m of mapped) {
      if (!requested.has(normalizeEvidencePath(m.testFile))) return null;
      const hits = observations.filter((o) => observedIdMatchesEntry(o.id, m, runner));
      if (hits.length !== 1) return null;
      tests.push({ requirement: index, testFile: m.testFile, path: m.path, status: hits[0].status });
    }
  }
  const requirements = bound.map((i) => reqs[i]);
  if (tests.some((t) => t.status === 'failed')) return { to: 'notCovered', label, requirements, tests };
  if (tests.every((t) => t.status === 'passed')) return { to: 'covered', label, requirements, tests };
  return null;
}

/**
 * Decide a [process] requirement that names test files from OBSERVED, same-SHA evidence that
 * carries per-file attribution (backlog.fix.offrail-review-attributes-test-failures-per-file).
 * Any named path in failingFiles: notCovered. Every named path in seenFiles (observed to run) and
 * none failing: covered. Anything else (no named path, stale or unobserved evidence, missing
 * attribution, a named path requested but not seen): null, the entry stays where it is.
 */
function decideNamedWitnesses(requirementText, testEvidence, reviewedSha) {
  if (!testEvidence || typeof testEvidence !== 'object' || Array.isArray(testEvidence)) return null;
  if (testEvidence.source !== 'observed') return null;
  if (typeof reviewedSha !== 'string' || reviewedSha === '' || testEvidence.sha !== reviewedSha) return null;
  if (!Array.isArray(testEvidence.failingFiles) || !Array.isArray(testEvidence.seenFiles)) return null;
  if (!Array.isArray(testEvidence.testPaths)) return null;
  const named = extractTestPathsFromText(requirementText).map(normalizeEvidencePath).filter(Boolean);
  if (named.length === 0) return null;
  const requested = new Set(testEvidence.testPaths.map(normalizeEvidencePath).filter(Boolean));
  // failingFiles, like seenFiles, is never trusted beyond testPaths
  // (backlog.fix.named-witness-failing-files-scoped-to-requested).
  const failing = new Set(testEvidence.failingFiles.map(normalizeEvidencePath).filter((p) => p && requested.has(p)));
  // Attribution must agree with the counts: no requested failing file while failures were counted.
  if (failing.size === 0 && testEvidence.failed !== 0) return null;
  // A file counts as seen only if it was also requested: seenFiles is never trusted beyond testPaths.
  const seen = new Set(testEvidence.seenFiles.map(normalizeEvidencePath).filter((p) => p && requested.has(p)));
  const observation = {
    source: 'observedTestRun',
    sha: testEvidence.sha,
    paths: named,
    seenFiles: [...seen],
    failingFiles: [...failing],
  };
  if (named.some((p) => failing.has(p))) return { to: 'notCovered', observation };
  if (named.every((p) => seen.has(p))) return { to: 'covered', observation };
  return null;
}

/**
 * The observed test-run summary for the prompt, or null. Rendered only for observed evidence
 * whose `sha` equals runReview's own `git rev-parse HEAD` reading (`reviewedSha`, never null
 * here) and whose counts are integers, naming only fields the producer carries: the testPaths
 * that ran, the SHA and the passed / failed counts. Absent, stale, unreadable-HEAD or
 * malformed evidence renders nothing, so the prompt stays byte-identical.
 */
function buildTestRunSummary(testEvidence, reviewedSha) {
  if (!testEvidence || typeof testEvidence !== 'object' || Array.isArray(testEvidence)) return null;
  if (typeof reviewedSha !== 'string' || !FULL_SHA_RE.test(reviewedSha)) return null;
  if (testEvidence.source !== 'observed' || testEvidence.sha !== reviewedSha) return null;
  const { passed, failed, exitCode } = testEvidence;
  if (!Number.isInteger(passed) || !Number.isInteger(failed) || !Number.isInteger(exitCode)) return null;
  if (!Array.isArray(testEvidence.testPaths)) return null;
  const ran = testEvidence.testPaths.map(normalizeEvidencePath).filter(Boolean);
  const outcome = exitCode === 0 && failed === 0 ? 'PASSED' : 'FAILED';
  return (
    `An observed test run on the reviewed commit ${reviewedSha} ${outcome}: ${passed} passed, ${failed} failed ` +
    `(exit code ${exitCode}). Test files run: ${ran.length > 0 ? ran.join(', ') : 'none'}.${failingFilesSentence(testEvidence)}\n` +
    `Judge a criterion that existing or named tests pass from this run, not from the diff alone. ` +
    `A test file not listed here was not run.`
  );
}

/**
 * backlog.fix.offrail-review-attributes-test-failures-per-file: the per-file failure sentence, or ''
 * when the evidence carries no failingFiles (the summary is then byte-identical to before).
 */
function failingFilesSentence(testEvidence) {
  if (!Array.isArray(testEvidence?.failingFiles)) return '';
  const files = testEvidence.failingFiles.map(normalizeEvidencePath).filter(Boolean);
  return files.length > 0
    ? ` Failing test files: ${files.join(', ')}.`
    : ' No listed test file had a failing test.';
}

/** The story's targetFiles as path strings: `{ path }` entries map to path; bare strings stay. */
function storyTargetFilePaths(story) {
  const entries = Array.isArray(story?.targetFiles) ? story.targetFiles : [];
  return entries
    .map((t) => (typeof t === 'string' ? t : t && typeof t.path === 'string' ? t.path : null))
    .filter((p) => typeof p === 'string' && p !== '');
}

/**
 * The truncation notice placed in the prompt: ONE paragraph (no blank line)
 * beginning `DIFF TRUNCATED`, naming the sizes and the unseen and cut files.
 */
function buildTruncationNotice(t) {
  const unseen = t.unseenFiles.length ? t.unseenFiles.join(', ') : 'none';
  const cut = t.partialFile
    ? `${t.partialFile.file}${t.partialFile.lastIncludedLine != null ? ` (shown up to new-side line ${t.partialFile.lastIncludedLine})` : ''}`
    : 'none';
  return (
    `DIFF TRUNCATED: the diff prepared for this review is ${t.originalChars} characters and only its first ` +
    `${t.includedChars} characters are shown below. ` +
    `Files whose diff is not shown at all: ${unseen}. ` +
    `File cut mid-diff: ${cut}. ` +
    `Do NOT report anything as missing, absent, untested or unimplemented because it does not appear in the ` +
    `diff shown: it may lie past the cut. Findings about code you can see are judged as usual.`
  );
}

/**
 * Build the review prompt for the LLM reviewer
 */
export function buildReviewPrompt({
  diff,
  story,
  ragContext,
  changedFiles,
  diffTruncation = computeDiffTruncation(diff),
  omittedLockfiles,
  omittedPlanArchives,
  multiCallNotice,
  testRunSummary,
}) {
  // OPTIONAL: absent or empty leaves the prompt byte-identical to before.
  const planArchiveNotice =
    Array.isArray(omittedPlanArchives) && omittedPlanArchives.length > 0
      ? `\n${buildPlanArchiveOmissionNotice(omittedPlanArchives)}\n\n`
      : '';
  const lockfileNotice =
    Array.isArray(omittedLockfiles) && omittedLockfiles.length > 0
      ? `\n${buildLockfileOmissionNotice(omittedLockfiles)}\n\n`
      : '';
  // The story's [process] testRequirements, tagged [P1], [P2], ... OPTIONAL: a story with none
  // (or no testRequirements field) gets no subsection, so its prompt is byte-identical.
  const processRequirements = processRequirementsOf(story);
  const processSection =
    processRequirements.length > 0
      ? `\n### Process Requirements\n` +
        `Cite the identifier (for example [${processRequirements[0].id}]) in any acCoverage entry about one of these.\n` +
        processRequirements.map((r) => `[${r.id}] ${r.text}`).join('\n') +
        '\n'
      : '';
  const storySection = story ? `
## Story Being Implemented
Title: ${story.title || 'Unknown'}
Description: ${story.desc || 'No description'}

### Acceptance Criteria
${extractAcSection(story).text}

### Testing Requirements
${selectSection(story.content, TESTING_SECTION_PATTERN, 'Testing Requirements') || 'Not specified'}
${processSection}` : '## Story: Not provided';

  // OPTIONAL: no observed same-SHA run, no section.
  const testRunSection = testRunSummary ? `\n## Observed Test Run\n${testRunSummary}\n` : '';

  const ragSection = ragContext?.length > 0 ? `
## Relevant Patterns from Codebase
${ragContext.map(r => `- ${r.path}: ${r.text?.slice(0, 200)}...`).join('\n')}
` : '';

  return `You are a code reviewer with a fresh perspective. You have NOT seen the conversation that led to these changes - you see ONLY the diff and requirements.

Your job is to find issues, not rubber-stamp changes. Be skeptical but fair.

## Changed Files
This list is the complete, server-computed set of files modified in the reviewed range. A criterion asserting that a file is or is not modified is judged from this list: a file not listed here is not modified.
${changedFiles.join('\n')}

${storySection}
${testRunSection}${ragSection}

## Diff to Review
${lockfileNotice}${planArchiveNotice}${diffTruncation ? `\n${buildTruncationNotice(diffTruncation)}\n\n` : ''}${multiCallNotice ? `\n${multiCallNotice}\n\n` : ''}\`\`\`diff
${diff.slice(0, REVIEW_DIFF_CHAR_CAP)}
\`\`\`

## Your Task

Review this diff and identify issues. Respond with JSON only:

{
  "verdict": "pass" | "warn" | "block",
  "summary": "One sentence summary of your review",
  "findings": [
    {
      "category": "ac_coverage" | "missing_error_handling" | "test_coverage" | "other",
      "severity": "block" | "warn" | "info",
      "file": "affected file or null",
      "line": <line number in the new file as a number, or null>,
      "message": "what's the issue",
      "suggestion": "how to fix it"
    }
  ],
  "acCoverage": {
    "assessed": true,
    "covered": ["list of AC that appear covered"],
    "notCovered": ["list of AC that may not be covered"],
    "uncertain": ["list of AC where coverage is unclear"]
  }
}

## How acCoverage Is Used

acCoverage is read as the STORY-COMPLETION SIGNAL. It decides whether the story
is recorded as done, independently of your verdict and of any finding severity.

- Set assessed to false when no acceptance criteria are present in this prompt.
  If the Acceptance Criteria section above reads "Not specified", or is empty,
  there was nothing to assess and assessed MUST be false.
- Do not copy the example object above. It is a shape, not an answer.
- Every notCovered and uncertain entry must QUOTE the acceptance-criterion text
  from this prompt, not paraphrase it, so the entry can be traced back to the
  criterion it names.
- Leave covered empty rather than listing a criterion you did not check.

## Review Checklist

1. **AC Coverage**: Does the diff implement the acceptance criteria? Check each criterion.
2. **Error Handling**: Are error paths considered? Try/catch where needed? Meaningful error messages?
3. **Test Quality**: If tests exist, do they test the actual behavior change?
4. **Code Quality**: Obvious bugs? Logic errors? Missing null checks?

## Verdict Rules

- **pass**: No issues or only informational notes
- **warn**: Issues found but not blocking (missing tests, minor concerns)
- **block**: Critical issues (security, obvious bugs, completely missing AC)

Each finding's \`severity\` field is authoritative and must agree with its message. If you decide a finding is lower severity, set its \`severity\` field to that level; do not describe a downgrade in prose.

Be specific. Reference findings by file and line number. Do NOT quote code, regular expressions or any text containing backslashes inside JSON string values.
`;
}

/**
 * Extract the first BALANCED top-level JSON object from a string.
 *
 * Not a regex, deliberately. A finding's `message` is model-authored free text
 * and routinely contains `{`, `}` and escaped quotes, so a naive
 * `slice(indexOf('{'), lastIndexOf('}'))` truncates mid-object on exactly the
 * responses worth salvaging. Tracks string state and backslash escapes so
 * braces inside string literals do not move the depth counter.
 *
 * Returns null when there is no complete object — never throws.
 */
function extractFirstJsonObject(text) {
  const start = text.indexOf('{');
  if (start === -1) return null;

  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (escaped) { escaped = false; continue; }
    if (ch === '\\') { if (inString) escaped = true; continue; }
    if (ch === '"') { inString = !inString; continue; }
    if (inString) continue;
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return null;
}

/**
 * Parse the reviewer's JSON payload out of a raw model response. PURE — no
 * credential, no network, no disk.
 *
 * This is the INVERSE of buildReviewPrompt: the prompt asks for "JSON only",
 * and this tolerates the model's deviation from that instruction. The two are
 * halves of one request/response contract, which is why this must stay in THIS
 * file rather than move to a new module — splitting them lets the prompt drift
 * from the parser with nothing to catch it, and
 * tests/unit/ship-review-fail-closed.test.mjs additionally asserts against the
 * whole source text of review.mjs, so relocating would empty those pins rather
 * than move them. Same precedent, same file: computeFinalVerdict above.
 *
 * Before this existed, callReviewer ran ONE JSON.parse on a fence-stripped
 * string and, on throw, gave up permanently. Three ships lost their review to a
 * response that began "I'll syste..." and then contained the requested object
 * verbatim.
 *
 * Order matters: fence-stripping and a whole-string parse are tried FIRST and
 * unchanged, so every response that parses today still parses byte-identically.
 * Salvage is strictly a fallback.
 *
 * @returns {object|null} the parsed review object, or null when none is present
 */
export function parseReviewerResponse(response) {
  if (typeof response !== 'string' || response.length === 0) return null;

  // Existing behaviour, preserved exactly: handle potential markdown fences.
  const cleaned = response.replace(/```json\n?/g, '').replace(/```\n?/g, '').trim();
  try {
    const parsed = JSON.parse(cleaned);
    if (parsed && typeof parsed === 'object') return parsed;
  } catch {
    // Not a bare JSON document — fall through to salvage.
  }

  const extracted = extractFirstJsonObject(cleaned);

  if (extracted !== null) {
    try {
      const parsed = JSON.parse(extracted);
      return parsed && typeof parsed === 'object' ? parsed : null;
    } catch {
      // Fall through to the escape-repair stage.
    }
  }

  // Third, strictly-fallback stage: repair invalid escapes inside string
  // literals (a reviewer quoting regex source emits \d, \., \s, \w — none legal
  // in JSON) and parse again. Runs only after both stages above failed, so any
  // response that parsed before still parses identically.
  const candidate = extracted !== null ? extracted : cleaned;
  try {
    const parsed = JSON.parse(repairInvalidJsonEscapes(candidate));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

const LEGAL_JSON_ESCAPE_CHARS = new Set(['"', '\\', '/', 'b', 'f', 'n', 'r', 't']);
const FOUR_HEX = /^[0-9a-fA-F]{4}$/;

/**
 * Double every backslash INSIDE a JSON string literal that does not begin a
 * legal JSON escape (`\"`, `\\`, `\/`, `\b`, `\f`, `\n`, `\r`, `\t`, or `\u`
 * followed by four hex digits), so the backslash survives as literal text.
 * Text outside string literals is never changed. PURE, never throws.
 */
function repairInvalidJsonEscapes(text) {
  let out = '';
  let inString = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (!inString) {
      if (ch === '"') inString = true;
      out += ch;
      continue;
    }
    if (ch === '"') {
      inString = false;
      out += ch;
      continue;
    }
    if (ch !== '\\') {
      out += ch;
      continue;
    }
    const next = text[i + 1];
    if (next !== undefined && LEGAL_JSON_ESCAPE_CHARS.has(next)) {
      out += ch + next;
      i++;
      continue;
    }
    if (next === 'u' && FOUR_HEX.test(text.slice(i + 2, i + 6))) {
      out += ch + next;
      i++;
      continue;
    }
    // Invalid escape (or a trailing backslash): keep it as a literal backslash.
    out += '\\\\';
  }
  return out;
}

/**
 * Redact secret-shaped literals out of free text before it is persisted.
 *
 * Scrubbing happens at the PRODUCER (the point rawResponse is constructed),
 * not at the redactReview boundary. redactReview is a shallow spread that
 * promises only findings work, and it is not a chokepoint every path crosses —
 * runOffRailEnforcementGate builds a review-shaped literal by hand and bypasses
 * it entirely. Scrubbing at construction makes the invariant independent of
 * which assembly path runs.
 *
 * Reuses policy.securityPatterns rather than inventing a second regex, so
 * "secret-shaped" has ONE definition in this module. A malformed pattern is
 * skipped rather than allowed to throw on the failure path.
 */
export function scrubSecretLiterals(text, policy = {}) {
  if (typeof text !== 'string' || text.length === 0) return text;

  let scrubbed = text;
  for (const pattern of policy.securityPatterns || []) {
    let regex;
    try {
      regex = new RegExp(pattern, 'gi');
    } catch {
      continue;
    }
    scrubbed = scrubbed.replace(regex, '[REDACTED]');
  }
  return scrubbed;
}

/**
 * The single strict reprompt used when the first response could not be salvaged.
 * Distinguishable from the original prompt so a stubbed transport can tell the
 * two attempts apart.
 */
function buildJsonOnlyRetryPrompt(prompt) {
  return `${prompt}

## RETRY — STRICT OUTPUT CONTRACT

Your previous response could not be parsed as JSON. Respond with the JSON object
ONLY. Do not write a preamble, an explanation, an apology, or a markdown code
fence. The first character of your response must be "{" and the last must be "}".
Any backslash inside a JSON string value must be escaped as \\\\.`;
}

/**
 * AC4: the callReviewer exit for a claude-cli one-shot refusal (no API fallback). The reviewer
 * never ran, so the cause stays inside RECOGNIZED_CAUSES ('not_configured'); the refusal itself
 * rides in subscriptionRefusal.
 */
function reviewerRefusal(refusal) {
  return {
    ok: false,
    cause: 'not_configured',
    error: refusal.message || refusal.error || SUBSCRIPTION_REFUSAL_REASON,
    subscriptionRefusal: {
      reason: SUBSCRIPTION_REFUSAL_REASON,
      fallback: 'none',
      ...(refusal.probeReason ? { probeReason: refusal.probeReason } : {}),
    },
  };
}

/**
 * Call the reviewer LLM
 */
/**
 * The reviewer-call failure causes a second attempt can clear: a transport failure
 * (call_failed) and a reply that never parsed, even after callReviewer's own JSON-only
 * reprompt (malformed_response). not_configured (no credential, or a subscription
 * refusal) is not in it: it fails the same way every time.
 * backlog.fix.ship-review-resends-failed-reviewer-call
 */
export const REVIEW_CALL_RESEND_CAUSES = Object.freeze(['call_failed', 'malformed_response']);

/**
 * One reviewer call, re-sent exactly ONCE when it failed with a cause in
 * REVIEW_CALL_RESEND_CAUSES, so a passing outage does not leave its part of the diff
 * unreviewed. Bounded: at most two callReviewer calls, never a loop. The second attempt's
 * result is returned as it is, success or failure, so a call that fails twice is still
 * recorded as failed and its files are never counted as seen.
 * backlog.fix.ship-review-resends-failed-reviewer-call
 */
async function callReviewerWithResend(args) {
  const first = await callReviewer(args);
  if (first?.ok || !REVIEW_CALL_RESEND_CAUSES.includes(first?.cause)) return first;
  return callReviewer(args);
}

async function callReviewer({ prompt, policy, projectId, problemId }) {
  const env = loadEnv();

  // backlog.feat.oneshot-callers-keyless-reachable (AC1, AC2): with no key the backend is resolved
  // first and the guard fires only when it is not the claude-cli one-shot. A throw counts as "not
  // claude-cli". The keyed path is unchanged.
  let noKeyBackend = null;
  if (!env.anthropicKey) {
    try {
      noKeyBackend = resolveBackend({ env, caller: 'reviewer', pinProvider: 'anthropic' });
    } catch {
      noKeyBackend = null;
    }
  }
  if (!env.anthropicKey && noKeyBackend?.id !== 'claude-cli') {
    return {
      ok: false,
      cause: 'not_configured',
      error: 'No ANTHROPIC_API_KEY configured for reviewer',
    };
  }

  const backend = noKeyBackend || resolveBackend({ env, caller: 'reviewer', pinProvider: 'anthropic' });
  const model = policy.model || DEFAULT_SONNET_MODEL;

  // Attribution for llm.token_usage on both reviewer calls
  // (backlog.fix.llm-token-usage-complete-coverage).
  const context = {
    projectId,
    caller: 'reviewer',
    ...(problemId ? { problemId } : {}),
  };

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), DEFAULT_LLM_TIMEOUT_MS);

  try {
    const first = await backend.complete({
      withUsage: false,
      model,
      prompt,
      signal: controller.signal,
      context,
    });
    // AC4: a one-shot refusal is detected from its reason field, never the error text, and is
    // terminal: no JSON-only reprompt.
    if (first?.reason === SUBSCRIPTION_REFUSAL_REASON) {
      clearTimeout(timeout);
      return reviewerRefusal(first);
    }
    const response = first?.content;

    let parsed = parseReviewerResponse(response);
    let lastResponse = response;

    // Exactly ONE strict JSON-only reprompt. Not a loop and not a backoff: both
    // attempts share the single DEFAULT_LLM_TIMEOUT_MS controller armed above,
    // and a retry storm against a degraded model is worse than an advisory skip.
    if (!parsed) {
      const retry = await backend.complete({
        withUsage: false,
        model,
        prompt: buildJsonOnlyRetryPrompt(prompt),
        signal: controller.signal,
        context,
      });
      if (retry?.reason === SUBSCRIPTION_REFUSAL_REASON) {
        clearTimeout(timeout);
        return reviewerRefusal(retry);
      }
      lastResponse = retry?.content;
      parsed = parseReviewerResponse(lastResponse);
    }

    clearTimeout(timeout);

    if (!parsed) {
      // The reviewer RAN and ANSWERED — it just never produced parseable JSON.
      // That is categorically different from a transport failure, which produced
      // no output at all to salvage, so it carries its own cause rather than
      // collapsing into 'call_failed'. One is a prompt/parser defect and is
      // retryable in band; the other is not.
      //
      // ORDER IS LOAD-BEARING: scrub the FULL response, THEN truncate.
      // Truncating first can cut a credential mid-literal, leaving a fragment
      // the secret pattern no longer matches and which therefore survives
      // scrubbing. Truncation is not redaction.
      return {
        ok: false,
        cause: 'malformed_response',
        error: 'Failed to parse reviewer response after salvage and one strict JSON-only retry',
        rawResponse: scrubSecretLiterals(lastResponse, policy).slice(0, 500),
      };
    }

    return {
      ok: true,
      ...parsed,
    };
  } catch (err) {
    clearTimeout(timeout);
    return {
      ok: false,
      cause: 'call_failed',
      error: `Reviewer LLM call failed: ${err.message}`,
    };
  }
}

/**
 * The closed vocabulary of `cause`. Three values, each stamped at a distinct
 * callReviewer exit:
 *
 *   not_configured     — no credential; the reviewer was never invoked
 *   call_failed        — the transport threw or aborted; NO output was produced
 *   malformed_response — the reviewer ran and answered, but neither salvage nor
 *                        one strict retry could parse it
 *
 * The last two used to be the same byte, which made a reviewer that answered
 * indistinguishable from one that never ran.
 */
export const RECOGNIZED_CAUSES = ['not_configured', 'call_failed', 'malformed_response'];

/**
 * Build the review result for a reviewer that did NOT run.
 *
 * Pattern-only output is a degraded MODE, not a pass. Absence of pattern hits is
 * evidence that a handful of regexes did not match — not evidence that the change
 * is correct. Before this existed, a 404 on a retired model id surfaced as
 * `verdict: 'pass', findingCount: 0`, and every story shipped through that path
 * had a review gate reporting a pass it never performed.
 *
 * `ok` is pinned to `true` DELIBERATELY. `ok` means "the review module produced a
 * result", not "the change is acceptable" — unavailability is carried by `verdict`,
 * `reviewerUnavailable` and `cause`. Returning `ok: false` here would be the natural
 * reading and is wrong twice over: story-ship.mjs branches on `reviewResult.ok`, so
 * `false` routes to the else path that records a skipped step and merges anyway —
 * reinstating this very fail-open under a new name — and it would also bypass the
 * pattern-derived `block` halt.
 *
 * `cause` is a three-value machine-readable discriminator stamped at the callReviewer
 * exit sites, never parsed back out of the free-text error string.
 *
 * @param {object} args
 * @param {string} [args.error]                     underlying reviewer error
 * @param {'not_configured'|'call_failed'|'malformed_response'} [args.cause]
 * @param {Array<{severity?: string}>} [args.patternFindings]
 * @param {string} [args.rawResponse]               scrubbed reviewer output, malformed_response only
 * @param {object} [args.subscriptionRefusal]       { reason, fallback, probeReason? }, claude-cli refusal only
 */
export function buildUnavailableReview({ error, cause, patternFindings = [], rawResponse, subscriptionRefusal } = {}) {
  const findings = Array.isArray(patternFindings) ? patternFindings : [];
  const hasBlockers = findings.some((f) => f?.severity === 'block');

  return {
    ok: true,
    // Never 'pass'. A blocking pattern finding still blocks; everything else
    // reports the truth, which is that the reviewer was unavailable.
    verdict: hasBlockers ? 'block' : 'unavailable',
    reviewerUnavailable: true,
    llmFailed: true,
    // An ALLOWLIST, not blanket passthrough. `cause` is a discriminator that
    // downstream code branches on, so an arbitrary caller-supplied string must
    // never reach the ship step or telemetry — that is the unvalidated-value
    // shape this field exists to prevent. Widen the vocabulary by one value;
    // do not remove the gate.
    cause: RECOGNIZED_CAUSES.includes(cause) ? cause : 'call_failed',
    error: error || 'Reviewer LLM unavailable',
    summary: error || 'Pattern-based review only (reviewer LLM unavailable)',
    findings,
    // CONDITIONAL: absent, not undefined, when the caller supplied none. A
    // non-malformed unavailable review must gain no new key.
    ...(rawResponse !== undefined ? { rawResponse } : {}),
    // CONDITIONAL (backlog.feat.oneshot-callers-keyless-reachable AC4): only a claude-cli
    // one-shot refusal carries it; every other unavailable review gains no new key.
    ...(subscriptionRefusal !== undefined ? { subscriptionRefusal } : {}),
  };
}

/**
 * How many findings survive into a persisted record.
 *
 * 25 renders incident 54602ef4 (21 findings, 15 blockers) in full, so the cap
 * never bites on the case that motivated persisting findings at all, while
 * still bounding any single record to a few KB.
 */
export const MAX_PERSISTED_FINDINGS = 25;

/**
 * Strip source text out of findings so they can be persisted.
 *
 * `line` is NOT a line number — runPatternChecks sets it to
 * `line.slice(1).trim().slice(0, 100)`, i.e. up to 100 characters of the matched
 * ADDED diff line. The configured securityPatterns include `password.*=.*['"]`,
 * `api[_-]?key.*=.*['"]` and `secret.*=.*['"]`, so for a security finding the
 * matched line IS the assignment including its literal value. Persisting a
 * finding verbatim writes a real credential into telemetry.
 *
 * Kept: category, severity, file, message, suggestion, files. The security
 * `message` embeds the PATTERN, not the matched value, so it is safe.
 *
 * Dropped: `line`, unconditionally — on EVERY finding, not just pattern ones.
 * An LLM finding's `line` is model-authored and untrusted, and `line:` occurs in
 * only two places in this file, so anything else claiming to be a line number
 * came from the model. Drop, do not validate: a helper that keeps values passing
 * a plausibility check is a helper that leaks the day a check is wrong.
 *
 * Blockers are kept first so a truncated record still shows what blocked.
 * Never mutates its input.
 */
export function redactFindings(findings, limit = MAX_PERSISTED_FINDINGS) {
  if (!Array.isArray(findings)) return [];
  const rank = (f) => (f?.severity === 'block' ? 0 : f?.severity === 'warn' ? 1 : 2);
  const ordered = findings
    .map((f, i) => ({ f, i }))
    .sort((a, b) => rank(a.f) - rank(b.f) || a.i - b.i)
    .map(({ f }) => f);

  return ordered.slice(0, limit).map((f) => {
    const safe = {
      category: f?.category,
      severity: f?.severity,
      message: f?.message,
    };
    if (f?.file !== undefined) safe.file = f.file;
    if (f?.suggestion !== undefined) safe.suggestion = f.suggestion;
    if (f?.files !== undefined) safe.files = f.files;
    return safe;
  });
}

/**
 * Shallow-copy a review result with its findings redacted.
 *
 * The whole review object is passed into ship failure payloads, so redacting
 * only the step entry would leave a raw `review.findings[].line` sitting beside
 * it in the same response. Never mutates its input.
 */
/**
 * Scrub secret-shaped literals out of an acCoverage object.
 *
 * `notCovered` and `uncertain` hold model-authored free text quoting story
 * criteria. This object reaches three sinks, and ALL THREE now apply
 * normalizeAcCoverage from shared/ac-coverage.mjs AFTER this function: the
 * rks_guardrails_on response through buildOffRailReviewStep, the review.complete
 * telemetry emit of a review whose reviewer ran, and the story-ship payloads,
 * which carry the whole redacted review and normalize it at the same boundary
 * they are redacted at. Reuses scrubSecretLiterals with
 * DEFAULT_SECURITY_PATTERNS so "secret-shaped" keeps ONE definition in this
 * module.
 *
 * Each entry of the three lists is coerced to a string by
 * coerceAcCoverageEntry, the normalizer's own rule, BEFORE it is scrubbed, so a
 * nested array cannot carry a credential past the scrubber and into the
 * normalizer's coercion. An entry that coercion throws on is kept unchanged,
 * so the throw never reaches the catch below, and normalizeAcCoverage, which
 * caps a list before it coerces, stays the only decider of whether coverage
 * survives. Keys are not allowlisted and lengths are not bounded
 * here. That is normalizeAcCoverage's job, and scrubbing first keeps a
 * truncation from cutting a credential mid-literal. Never mutates its input,
 * and never throws on a malformed one.
 */
function redactAcCoverage(acCoverage) {
  if (!acCoverage || typeof acCoverage !== 'object' || Array.isArray(acCoverage)) return acCoverage;
  const policy = { securityPatterns: DEFAULT_SECURITY_PATTERNS };
  const clean = (value) =>
    Array.isArray(value)
      ? value.map((entry) => {
          // Per-entry guard, DECISION-PRESERVING. An entry String() cannot
          // coerce is kept as it is, so normalizeAcCoverage, which caps the list
          // before it coerces, stays the only decider of whether coverage
          // survives. Do not make the coercion total instead, which flips the
          // phase-advance decision the other way.
          let coerced;
          try {
            coerced = coerceAcCoverageEntry(entry);
          } catch {
            return entry;
          }
          return scrubSecretLiterals(coerced, policy);
        })
      : value;
  try {
    return {
      ...acCoverage,
      covered: clean(acCoverage.covered),
      notCovered: clean(acCoverage.notCovered),
      uncertain: clean(acCoverage.uncertain),
    };
  } catch {
    return null;
  }
}

export function redactReview(reviewResult) {
  if (!reviewResult || typeof reviewResult !== 'object') return reviewResult;
  return {
    ...reviewResult,
    findings: redactFindings(reviewResult.findings),
    // CONDITIONAL: a result that carries no acCoverage must not gain the key
    // here. buildOffRailReviewStep emits the key only for a usable object, and
    // an explicitly-undefined key would defeat the in-operator absence check.
    ...(reviewResult.acCoverage !== undefined
      ? { acCoverage: redactAcCoverage(reviewResult.acCoverage) }
      : {}),
  };
}

/**
 * Main review entry point
 */
// `testEvidence` (optional): an observed test run { sha, exitCode, passed, failed, testPaths,
// source: 'observed' } forwarded by the off-rail gate. Absent, it changes nothing: no HEAD is
// read and every output is byte-identical (backlog.fix.ship-review-ignores-observed-test-results).
// `workingTree` (optional, backlog.feat.preship-review-dry-run): `{ allowedFiles, diff?,
// changedFiles? }` reviews targetBranch → working tree instead of targetBranch...HEAD. diff and
// changedFiles are a prebuilt change, used without assembling it again. `preview` (optional):
// tag every emitted event preview: true. Both default off, so a ship review is byte-identical.
export async function runReview({ projectId, problemId, branch, targetBranch = 'staging', testEvidence, workingTree, preview } = {}) {
  const context = await loadContext(projectId);
  const projectRoot = context.record.root;
  const policy = loadReviewPolicy(projectRoot);
  const collector = withPreviewTag(ensureTelemetryStorage(projectRoot), preview === true);

  // Check if review is enabled
  if (!policy.enabled) {
    return {
      ok: true,
      verdict: 'pass',
      skipped: true,
      reason: 'Review disabled in policy',
    };
  }

  collector.emit('review.started', projectId, { problemId, branch });

  try {
    // Get diff and changed files
    // A prebuilt change is used as is, so the reviewer sees exactly what the preview checked.
    const prebuilt = typeof workingTree?.diff === 'string' && Array.isArray(workingTree?.changedFiles);
    const assembled = workingTree
      ? (prebuilt ? workingTree : assembleWorkingTreeChange(projectRoot, targetBranch, workingTree.allowedFiles))
      : null;
    const diff = assembled ? assembled.diff : getDiff(projectRoot, targetBranch);
    const changedFiles = assembled ? assembled.changedFiles : getChangedFiles(projectRoot, targetBranch);

    // Working-tree mode: nothing to review is never a pass.
    if (workingTree && (!diff || changedFiles.length === 0)) {
      return { ok: false, reason: 'no_changes', findings: [] };
    }

    if (!diff || changedFiles.length === 0) {
      return {
        ok: true,
        verdict: 'pass',
        summary: 'No changes to review',
        findings: [],
      };
    }

    // The SHA this review is OF, read here by runReview itself and only when evidence was
    // supplied, so a review without evidence makes no extra spawn. Unreadable: null, which
    // softens nothing. backlog.fix.ship-review-ignores-observed-test-results (Ruling 4)
    const hasTestEvidence = testEvidence !== undefined && testEvidence !== null;
    const reviewedSha = hasTestEvidence ? readReviewedHeadSha(projectRoot) : null;

    // Run pattern-based checks first (fast)
    const patternFindings = runPatternChecks(diff, changedFiles, policy);

    // The PROMPT diff omits lockfile sections (generated dependency state), so a
    // large lockfile cannot crowd real changes past the prompt cut. The pattern
    // scan above and the empty-diff check keep the full diff. Measured here,
    // server-side, from the diff — never from the model.
    const { diff: lockfileFilteredDiff, omittedLockfiles } = filterLockfilesFromDiff(diff);
    // Exec plan archives (.rks/plans/<runId>.json) are generated provenance and are
    // omitted from the PROMPT diff the same way, after lockfiles.
    const { diff: promptDiff, omittedPlanArchives } = filterPlanArchivesFromDiff(lockfileFilteredDiff);
    const planArchiveOmission =
      omittedPlanArchives.length > 0
        ? {
            paths: omittedPlanArchives.map((o) => o.path),
            omittedChars: omittedPlanArchives.reduce((n, o) => n + o.chars, 0),
          }
        : null;
    const lockfileOmission =
      omittedLockfiles.length > 0
        ? {
            paths: omittedLockfiles.map((o) => o.path),
            omittedChars: omittedLockfiles.reduce((n, o) => n + o.chars, 0),
          }
        : null;

    // Load story if provided
    let story = null;
    if (problemId) {
      try {
        const notesDir = resolveNotesDir(projectRoot);
        story = readNote(notesDir, problemId);
      } catch {
        // Story not found - continue without it
      }
    }

    // Query RAG for relevant patterns (if available)
    let ragContext = [];
    try {
      const ragResult = await runRagQuery({
        projectId,
        q: `code patterns ${changedFiles.slice(0, 3).join(' ')}`,
        k: 3,
      });
      if (ragResult.ok && ragResult.matches) {
        ragContext = ragResult.matches;
      }
    } catch {
      // RAG not available - continue without it
    }

    // Build prompt and call reviewer
    // Is this diff even capable of bearing on the story's criteria? Measured
    // once, here, from git — not inferred from the note and not taken from the
    // model. See isDiffPartialForStory.
    const partialDiff = isDiffPartialForStory(projectRoot, targetBranch, problemId);
    // The SECOND route to an unassessable view: the diff is longer than the reviewer
    // is shown. Measured once, here, from the same string the prompt slices — the
    // lockfile-filtered diff, so an omitted lockfile is never reported as unseen.
    // A diff past the cap is reviewed in several calls: whole sections packed, an over-cap
    // section split into piece calls, every part sent to a reviewer
    // (backlog.fix.ship-review-covers-whole-diff). null: one call, as before.
    const plan = planReviewCalls(promptDiff);
    let diffTruncation = plan ? null : computeDiffTruncation(promptDiff);

    // The SAME observation the prompt is built from — read once, here, so the
    // `assessed` flag returned below names what the reviewer was actually shown.
    const acSection = extractAcSection(story);
    // Observed, same-SHA test evidence is summarized for the reviewer. Null otherwise, and the
    // key is then left out so the prompt is byte-identical.
    const testRunSummary = hasTestEvidence ? buildTestRunSummary(testEvidence, reviewedSha) : null;
    const promptArgs = {
      story,
      ragContext,
      changedFiles,
      omittedLockfiles,
      omittedPlanArchives,
      ...(testRunSummary ? { testRunSummary } : {}),
    };
    const callPrompts = plan
      ? plan.calls.map((c, i) =>
          buildReviewPrompt({
            ...promptArgs,
            diff: c.diff,
            diffTruncation: c.cut ? computeDiffTruncation(c.diff) : null,
            multiCallNotice: buildMultiCallNotice({
              index: i,
              count: plan.calls.length,
              otherFiles: plan.calls.filter((_, j) => j !== i).flatMap((o) => o.files),
              unseenFiles: plan.beyond.flatMap((o) => o.files),
              split: c.split || null,
              header: c.header || '',
              splitCallNumbers: c.split
                ? plan.calls.map((o, j) => (o.split && o.split.file === c.split.file ? j + 1 : null)).filter((n) => n !== null)
                : [],
            }),
          }),
        )
      : null;
    // On a multi-call review, `prompt` is call 0's prompt — the first prompt actually sent;
    // reviewCallPrompts below describes every call (backlog.fix.ship-review-multi-call-followups).
    const prompt = plan ? callPrompts[0] : buildReviewPrompt({ ...promptArgs, diff: promptDiff, diffTruncation });
    const promptHashOf = (text) => crypto.createHash('sha256').update(text).digest('hex').slice(0, 16);
    // What the plan already knows will reach no reviewer, for the assembled emit.
    const plannedTruncation = plan
      ? computeMultiCallTruncation(promptDiff, plan, plan.calls.map(() => ({ ok: true })))
      : diffTruncation;

    // Emit telemetry for auditability - track what went into the prompt
    collector.emit('review.prompt.assembled', projectId, {
      problemId,
      diffLines: diff.split('\n').length,
      diffBytes: diff.length,
      changedFileCount: changedFiles.length,
      changedFiles,
      storyIncluded: !!story,
      storyTitle: story?.title || null,
      ragContextCount: ragContext.length,
      promptLength: prompt.length,
      // On a multi-call review the top-level pair covers call 0 only.
      promptHash: promptHashOf(prompt),
      // CONDITIONAL: a single-call review gains no key.
      ...(plan ? { reviewCallPrompts: callPrompts.map((p, index) => ({ index, promptLength: p.length, promptHash: promptHashOf(p) })) } : {}),
      // CONDITIONAL: an untruncated review gains no key. The same object the result carries
      // on a single-call review; on a multi-call review, what the plan sends to no call.
      ...(plannedTruncation ? { diffTruncation: plannedTruncation } : {}),
      // CONDITIONAL: a single-call review gains no key.
      ...(plan ? { reviewCallCount: plan.calls.length } : {}),
      // CONDITIONAL: a lockfile-free diff gains no key. diffBytes above stays the
      // full, unfiltered diff length.
      ...(lockfileOmission ? { lockfileOmission } : {}),
      // CONDITIONAL: no plan archive omitted, no key.
      ...(planArchiveOmission ? { planArchiveOmission } : {}),
    });

    let llmResult;
    let reviewCalls = null;
    // The cross-call coverage-resolution record. CONDITIONAL: null unless that call was made.
    // backlog.fix.ship-review-cross-call-coverage-resolution
    let coverageResolution = null;
    if (!plan) {
      llmResult = await callReviewerWithResend({ prompt, policy, projectId, problemId });
    } else {
      // Calls run in order. Each call is re-sent once on a resendable failure
      // (callReviewerWithResend). A FIRST call that still fails keeps today's fail-closed path
      // (no further call). A later call that still fails is recorded, its files never counted
      // as seen. backlog.fix.ship-review-resends-failed-reviewer-call
      const outcomes = [];
      for (let i = 0; i < plan.calls.length; i++) {
        const r = await callReviewerWithResend({ prompt: callPrompts[i], policy, projectId, problemId });
        if (i === 0 && !r.ok) {
          llmResult = r;
          break;
        }
        outcomes.push(r);
      }
      if (!llmResult) {
        reviewCalls = plan.calls.map((c, i) => ({
          index: i,
          ok: outcomes[i].ok === true,
          files: c.files,
          ...(outcomes[i].ok ? {} : { cause: outcomes[i].cause || 'call_failed' }),
        }));
        llmResult = mergeReviewCallResults(outcomes, { criteria: parseAcCriteria(acSection.text) });
        diffTruncation = computeMultiCallTruncation(promptDiff, plan, outcomes);
        // Cross-call coverage resolution: every part reached a successful call, yet a criterion
        // stayed uncertain because no single call saw both its code and its evidence. ONE more
        // call, shown the packed evidence, may settle only those criteria; nothing else moves.
        // Runs before bindAcAssessment and reconcileProcessCriteria below.
        // backlog.fix.ship-review-cross-call-coverage-resolution
        const resolutionCriteria = parseAcCriteria(acSection.found ? acSection.text : '');
        const resolutionPlan = diffTruncation
          ? null
          : planCoverageResolution({ promptDiff, acCoverage: llmResult.acCoverage, criteria: resolutionCriteria });
        if (resolutionPlan) {
          const resolutionPrompt = buildReviewPrompt({
            ...promptArgs,
            diff: resolutionPlan.diff,
            diffTruncation: null,
            multiCallNotice: buildCoverageResolutionNotice({
              callCount: plan.calls.length,
              criteria: resolutionPlan.criteria,
              files: resolutionPlan.files,
              excludedFiles: resolutionPlan.excludedFiles,
            }),
          });
          const resolutionOutcome = await callReviewer({ prompt: resolutionPrompt, policy, projectId, problemId });
          const applied = applyCoverageResolution(llmResult, resolutionOutcome, {
            criteria: resolutionCriteria,
            uncertain: resolutionPlan.uncertain,
          });
          llmResult = applied.result;
          coverageResolution = {
            ok: resolutionOutcome?.ok === true,
            ...(resolutionOutcome?.ok === true ? {} : { cause: resolutionOutcome?.cause || 'call_failed' }),
            criteria: resolutionPlan.criteria,
            files: resolutionPlan.files,
            excludedFiles: resolutionPlan.excludedFiles,
            movedToCovered: applied.moved.covered,
            movedToNotCovered: applied.moved.notCovered,
            promptLength: resolutionPrompt.length,
            promptHash: promptHashOf(resolutionPrompt),
          };
        }
      }
    }

    if (!llmResult.ok) {
      // The reviewer did NOT run. Degrade to pattern-only, but never call it a pass.
      const unavailable = buildUnavailableReview({
        error: llmResult.error,
        cause: llmResult.cause,
        patternFindings,
        // Already scrubbed at the producer (callReviewer). Conditional so the
        // not_configured and call_failed results gain no new key.
        ...(llmResult.rawResponse !== undefined ? { rawResponse: llmResult.rawResponse } : {}),
        ...(llmResult.subscriptionRefusal !== undefined ? { subscriptionRefusal: llmResult.subscriptionRefusal } : {}),
      });

      collector.emit('review.complete', projectId, {
        problemId,
        verdict: unavailable.verdict,
        findingCount: patternFindings.length,
        blockerCount: patternFindings.filter(f => f.severity === 'block').length,
        warningCount: patternFindings.filter(f => f.severity === 'warn').length,
        llmFailed: true,
        reviewerUnavailable: true,
        cause: unavailable.cause,
        findings: redactFindings(patternFindings),
      });

      return unavailable;
    }

    // Combine pattern findings with LLM findings
    const allFindings = [...patternFindings, ...(llmResult.findings || [])];
    // The ONE bound acCoverage, read unchanged by the returned review.
    // llmResult.acCoverage carries the model's own assessed claim and must never
    // reach telemetry unbound. The emit carries the shape the gate reads from
    // the returned review — redacted, then normalized by the shared rule — so
    // the value on disk is allowlisted and bounded exactly as the gate reads it.
    // Server-side reconciliation of [process] file-scope criteria against changedFiles, AFTER
    // binding: an uncertain entry the server can decide is moved, and recorded with the
    // observation used. Nothing decidable: the same bound object and no record.
    const processReconciled = reconcileProcessCriteria(
      // Truncation no longer collapses into partialDiff: a truncated review is judged per
      // criterion by acCriteriaCoverage below. backlog.fix.review-ac-coverage-per-criterion
      bindAcAssessment(llmResult.acCoverage, acSection.found, partialDiff),
      { story, changedFiles, projectRoot, tree: assembled ? 'workingTree' : 'HEAD', testEvidence, reviewedSha },
    );
    // backlog.fix.offrail-criteria-decided-from-bound-test-evidence: an uncertain criterion whose
    // same-labelled testRequirements are all mapped (requirementCoverage) to tests observed in the
    // rail's own same-SHA run is decided from those observations; anything else stays uncertain.
    const boundReconciled = reconcileBoundCriteria(processReconciled.acCoverage, {
      story,
      criteria: parseAcCriteria(acSection.found ? acSection.text : ''),
      testEvidence,
      reviewedSha,
    });
    const boundAcCoverage = boundReconciled.acCoverage;
    const acCoverageReconciliation = [...processReconciled.records, ...boundReconciled.records];
    // Whether every story criterion resolved covered, carried BESIDE acCoverage (its key set
    // is pinned). CONDITIONAL: only a truncated review carries it.
    const acCriteriaCoverage =
      diffTruncation?.truncated === true
        ? assessCriteriaCoverage(boundAcCoverage, parseAcCriteria(acSection.found ? acSection.text : ''))
        : null;
    const emittedAcCoverage = normalizeAcCoverage(redactAcCoverage(boundAcCoverage));

    // Determine final verdict based on policy. The single call site of
    // computeFinalVerdict — it returns { verdict, downgradedFrom, downgradeReason }.
    const computed = computeFinalVerdict({
      patternFindings,
      allFindings,
      llmVerdict: llmResult.verdict,
      policy,
    });

    // The ONE findings array every consumer reads, computed once. The emit used to record
    // allFindings while the returned review carried the softened array, so on a partial diff
    // telemetry showed an ac_coverage finding at `block`, and a blockerCount counting it,
    // that no consumer ever saw — the phase-advance gate reads the softened one. Same
    // direction as the acCoverage fix on this emit: record the value the decision used.
    // findingCount is unaffected, the array's length is the same; only severities move.
    // A block finding whose own text declares a lower severity is reconciled first
    // (text-grounded), before the two structural softeners.
    const selfReconciledFindings = reconcileSelfDeclaredSeverity(allFindings, {
      patternCount: patternFindings.length,
      blockCategories: policy.blockCategories,
    });
    const selfReconciledCount = selfReconciledFindings.filter((f, i) => f !== allFindings[i]).length;
    const structurallySoftened = softenUnassessableAcFindings(
      softenTruncatedDiffFindings(selfReconciledFindings, diffTruncation, {
        patternCount: patternFindings.length,
        blockCategories: policy.blockCategories,
        multiCall: reviewCalls !== null,
      }),
      partialDiff,
    );
    // A multi-call review: no single call saw the whole diff, so its absence findings
    // cannot carry block severity (backlog.feat.ship-review-covers-diff-past-char-cap).
    const multiCallSoftened = reviewCalls
      ? softenMultiCallAbsenceFindings(structurallySoftened, {
          patternCount: patternFindings.length,
          blockCategories: policy.blockCategories,
        })
      : structurallySoftened;
    const multiCallSoftenedCount = multiCallSoftened.filter((f, i) => f !== structurallySoftened[i]).length;
    // Observed, SHA-bound test evidence: a block finding asserting a test, import or runtime
    // failure that a passing run on the reviewed SHA covering its file disproves is downgraded.
    // No evidence: the same array, so every consumer below is byte-identical.
    // backlog.fix.ship-review-ignores-observed-test-results
    const reportedFindings = hasTestEvidence
      ? softenTestEvidenceContradictedFindings(multiCallSoftened, {
          testEvidence,
          reviewedSha,
          patternCount: patternFindings.length,
          blockCategories: policy.blockCategories,
          targetFiles: storyTargetFilePaths(story),
        })
      : multiCallSoftened;
    const evidenceSoftenedCount = reportedFindings.filter((f, i) => f !== multiCallSoftened[i]).length;

    // Decision (i): cap the verdict on a truncated diff when no block finding survives
    // softening. Applied AFTER softening because computeFinalVerdict reads the unsoftened
    // allFindings. Covers a verdict still at block (verdictMode 'block') and one that
    // verdictMode 'warn' already softened from block; verdictMode 'skip' ('pass') is untouched.
    let { verdict: finalVerdict, downgradedFrom, downgradeReason } = computed;
    const wasBlock = finalVerdict === 'block' || (finalVerdict === 'warn' && downgradedFrom === 'block');
    if (diffTruncation && wasBlock && !reportedFindings.some((f) => f?.severity === 'block')) {
      downgradedFrom = 'block';
      downgradeReason =
        `${diffTruncation.reason}: no block-severity finding survived truncation softening, ` +
        `so the block verdict was capped to warn` +
        (downgradeReason ? `; ${downgradeReason}` : '');
      finalVerdict = 'warn';
    }

    // Cap a block verdict that rested only on findings whose own text disclaimed block
    // severity. Same shape as the truncation cap above; verdictMode 'skip' is untouched.
    const stillBlock = finalVerdict === 'block' || (finalVerdict === 'warn' && downgradedFrom === 'block');
    if (selfReconciledCount > 0 && stillBlock && !reportedFindings.some((f) => f?.severity === 'block')) {
      downgradedFrom = 'block';
      downgradeReason =
        `self_declared_severity: ${selfReconciledCount} block finding(s) declared a lower severity in their own text ` +
        `and no block-severity finding survived, so the block verdict was capped to warn` +
        (downgradeReason ? `; ${downgradeReason}` : '');
      finalVerdict = 'warn';
    }

    // Cap a block verdict that rested only on multi-call absence findings. Same shape.
    const blockAfterSelf = finalVerdict === 'block' || (finalVerdict === 'warn' && downgradedFrom === 'block');
    if (multiCallSoftenedCount > 0 && blockAfterSelf && !reportedFindings.some((f) => f?.severity === 'block')) {
      downgradedFrom = 'block';
      downgradeReason =
        `multi_call_partial_view: ${multiCallSoftenedCount} absence finding(s) came from a review call that saw only ` +
        `part of the diff and no block-severity finding survived, so the block verdict was capped to warn` +
        (downgradeReason ? `; ${downgradeReason}` : '');
      finalVerdict = 'warn';
    }

    // Cap a block verdict that rested only on findings observed test evidence contradicts. Same shape.
    const blockAfterMultiCall = finalVerdict === 'block' || (finalVerdict === 'warn' && downgradedFrom === 'block');
    if (evidenceSoftenedCount > 0 && blockAfterMultiCall && !reportedFindings.some((f) => f?.severity === 'block')) {
      downgradedFrom = 'block';
      downgradeReason =
        `test_evidence_contradicted: ${evidenceSoftenedCount} block finding(s) asserted a test, import or runtime failure ` +
        `that an observed passing test run on ${reviewedSha} contradicts, and no block-severity finding survived, ` +
        `so the block verdict was capped to warn` +
        (downgradeReason ? `; ${downgradeReason}` : '');
      finalVerdict = 'warn';
    }

    collector.emit('review.complete', projectId, {
      problemId,
      verdict: finalVerdict,
      findingCount: reportedFindings.length,
      blockerCount: reportedFindings.filter(f => f.severity === 'block').length,
      warningCount: reportedFindings.filter(f => f.severity === 'warn').length,
      findings: redactFindings(reportedFindings),
      ...(emittedAcCoverage ? { acCoverage: emittedAcCoverage } : {}),
      // CONDITIONAL: only a review of more than one call carries its coverage record.
      ...(reviewCalls ? { reviewCalls } : {}),
      // CONDITIONAL: only a review that made the cross-call coverage-resolution call carries it.
      ...(coverageResolution ? { coverageResolution } : {}),
      // CONDITIONAL: only a review that reconciled an entry carries the record.
      ...(acCoverageReconciliation.length > 0 ? { acCoverageReconciliation } : {}),
    });

    return {
      ok: true,
      verdict: finalVerdict,
      // Carried alongside `verdict` so the consumer chain
      // (redactReview -> buildOffRailReviewStep -> ship payload) can explain a
      // softened block instead of reporting it as a plain warn. Null when no
      // downgrade occurred.
      downgradedFrom,
      downgradeReason,
      summary: llmResult.summary || `Review complete: ${allFindings.length} finding(s)`,
      findings: reportedFindings,
      // ASSESSED IS DERIVED, NOT REPORTED. The model's own `assessed` is
      // byte-identical whether it assessed the criteria or copied the example
      // object out of the prompt, so no assertion on that field alone can tell
      // the two apart. Contradicting it with an independent server-side
      // observation can: when no acceptance criteria reached the prompt, there
      // was nothing to assess and the flag reads false regardless of the claim.
      acCoverage: boundAcCoverage,
      // Each acCoverage entry the server moved out of `uncertain`, with the observation used.
      // CONDITIONAL: absent when nothing was reconciled.
      ...(acCoverageReconciliation.length > 0 ? { acCoverageReconciliation } : {}),
      // What the reviewer was NOT shown, as its own signal. CONDITIONAL: absent on an
      // untruncated diff, so existing strict shape pins see no new key.
      ...(diffTruncation ? { diffTruncation } : {}),
      ...(acCriteriaCoverage ? { acCriteriaCoverage } : {}),
      // Lockfiles whose diff was omitted from the prompt. CONDITIONAL: absent when
      // nothing was omitted.
      ...(lockfileOmission ? { lockfileOmission } : {}),
      // Exec plan archives whose diff was omitted from the prompt. CONDITIONAL.
      ...(planArchiveOmission ? { planArchiveOmission } : {}),
      // How many reviewer calls were made and which files each covered. CONDITIONAL:
      // a single-call review gains no key.
      ...(reviewCalls ? { reviewCalls } : {}),
      // The cross-call coverage-resolution call and what it moved. CONDITIONAL: absent unless
      // that call was made. backlog.fix.ship-review-cross-call-coverage-resolution
      ...(coverageResolution ? { coverageResolution } : {}),
      changedFiles,
      policy: {
        verdictMode: policy.verdictMode,
        model: policy.model,
      },
    };
  } catch (err) {
    collector.emit('review.failed', projectId, { problemId, error: err.message });
    return {
      ok: false,
      error: `Review failed: ${err.message}`,
    };
  }
}

export default {
  loadReviewPolicy,
  getDiff,
  getChangedFiles,
  runPatternChecks,
  buildReviewPrompt,
  runReview,
};
