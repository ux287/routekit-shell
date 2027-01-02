/**
 * Guardrails-Off Governance Module
 *
 * Manages guardrails-off sessions with:
 * - Session logging (start/end times, reason, commits)
 * - Automatic PR/merge/complete_cycle on restore
 * - Audit trail for compliance
 */

import fs from "fs";
import path from "path";
import { execSync, spawnSync } from "child_process";
import { randomUUID, hash as cryptoHash } from "crypto";
import { ensureTelemetryStorage } from "@routekit/telemetry";
import { runCycleComplete } from "./git-tools.mjs";
import { getHooksHealth, restoreHooksFromTemplate } from "./hooks-health.mjs";
import { parseFrontmatter, resolveNotesDir } from "../dendron.mjs";
import { PHASE_GATE_GUARDRAIL } from "../workflow/phases.mjs";
import { noteSubjectDigest, noteV1SubjectDigest, noteLegacySubjectDigest, notePreCarveOutSubjectDigest, isCurrentArchSubjectVersion } from "../workflow/arch-verdict.mjs";
import { reconcileToIntegrated } from "../workflow/auto-phase.mjs";
import { truncatedReviewRecordPath, deleteTruncatedReviewRecord, REVIEW_RECORD_SUPPRESSED } from "../workflow/auto-phase.mjs";
import { normalizeTargetFiles } from "../shared/normalize-target-files.mjs";
import { OFFRAIL_SESSION_LOG_REL, OFFRAIL_HALTS_DIR_REL, offRailHaltRecordPath, validateOffRailHaltRecordShape, inspectOffRailHaltRecord, readOffRailHaltRecord, measureHaltedRangeInRef, getOffRailHaltClearRetryEntry, toBranchRef } from "../shared/offrail-halt-record.mjs";
export { inspectOffRailHaltRecord, readOffRailHaltRecord, measureHaltedRangeInRef, getOffRailHaltClearRetryEntry } from "../shared/offrail-halt-record.mjs";
import { checkGuardClearance, classifyProject, guardCheckIssue, readFileAtCommit, sectionLockChanges, SECTION_LOCK_MESSAGE } from "../shared/guard-review-store.mjs";
import { previewPhaseApproval } from "../shared/phase-repair-approval.mjs";
import { normalizeAcCoverage } from "../shared/ac-coverage.mjs";
// localMerge is NOT imported here any more: this rail's delivery is delegated to
// deliverFeatureBranch, which calls it. Importing it without a call site is the same dead
// reference AC 15 removes on the on-rail side.
import { isThreeBranchTopology, deliverFeatureBranch } from "./git/branch-delivery.mjs";
import { runFullSuiteGate, fullSuiteGateApplies, fullSuiteGateStep } from "../exec/full-suite-gate.mjs";
import { landingGateEnabled, prepareLandingCandidate, readHeadSha, verifyTargetUnmoved } from "../exec/landing-candidate.mjs";
import { loadStoryTestFiles, loadStoryExistingTestFiles } from "../shared/story-test-files.mjs";
import { runProjectTests, isScopedRunnableTestPath, unobservableTestPathReason } from "../exec/command-runner.mjs";
import { checkLease } from "../shared/project-lease.mjs";
import { offRailGitRead, OffRailGitReadError } from "../shared/offrail-git-read.mjs";
import { deriveCommandScope, commandScopeDigest, runScopedCommand, CommandScopeError } from "../shared/offrail-command-scope.mjs";
import { getBranchConfig } from "./project.mjs";
import { getCurrentBranch } from "../utils/git.mjs";
import { archiveShippedStory } from "./story-ship.mjs";
import { commitAndEmbed } from '../shared/commit-and-embed.mjs';
import { appendProvenanceTrailer } from '../shared/commit-provenance.mjs';
import { verifyCommitLanded, restoreBranchTo } from '../shared/commit-landed-paths.mjs';
import { coAuthorTrailer } from '../shared/commit-attribution.mjs';
// backlog.fix.offrail-ship-refuses-create-target-diverging-from-approved-block: the one create-block extractor
// and the create gate's segment-aware path predicate, bound one-to-one (never first-match). Imported from planner-utils.mjs and the shared matcher,
// never from the plan-ready module, which imports this one.
import { extractCreateFileBlocks } from "./planner-utils.mjs";
import { createTargetPathsMatch } from "../shared/create-target-path-match.mjs";
// backlog.fix.offrail-ship-refuses-edit-target-diverging-from-approved-blocks: the one SEARCH/REPLACE block extractor.
// reviewer.mjs imports only fs, path and ../validation/search-replace.mjs, so this import forms no cycle.
import { extractExplicitEdits } from "../llm/reviewer.mjs";

const HOOKS_DIR = ".routekit/hooks";
const HOOKS_BAK_DIR = ".routekit/hooks.bak"; // Active backup: hooks/ is renamed here when guardrails are off
const HOOKS_MANIFEST = ".routekit/hooks-manifest.json";
/**
 * The hook tier directories a guardrails-off session RELOCATES into hooks.bak.
 *
 * Everything else under .routekit/hooks/ is a non-tier sibling — `system/` (which
 * stays live and enforcing) and shared-module directories such as `lib/`. The
 * sibling mirror below derives its set by EXCLUDING these names rather than
 * listing the siblings, so a sibling added later is covered without anyone
 * remembering to update a second list.
 */
const RELOCATABLE_TIERS = ['write', 'read'];

// backlog.feat.off-rail-halted-ship-resume (Solution 17): the leaf module owns the session-log path.
const SESSION_LOG = OFFRAIL_SESSION_LOG_REL;
const SCOPE_FILE = ".rks/active-scope.json";
const GUARD_STATE_FILE = ".rks/guardrails-state.json";

/**
 * Check if a file path is listed in the current active scope (allowedFiles).
 * Fail-open: returns false on any error (missing file, bad JSON, missing field).
 * Used by hooks to pass through tool calls for files already declared in scope.
 * @param {string} filePath - Absolute or relative path to check
 * @param {string} [projectRoot] - Project root for resolving relative paths (defaults to cwd)
 * @returns {boolean}
 */
export function isFileInActiveScope(filePath, projectRoot) {
  try {
    const root = projectRoot || process.cwd();
    const scopePath = path.join(root, SCOPE_FILE);
    const data = JSON.parse(fs.readFileSync(scopePath, 'utf8'));
    const allowedFiles = Array.isArray(data.allowedFiles) ? data.allowedFiles : [];
    if (allowedFiles.length === 0) return false;
    const absTarget = path.isAbsolute(filePath) ? filePath : path.resolve(root, filePath);
    return allowedFiles.some(f => {
      const absAllowed = path.isAbsolute(f) ? f : path.resolve(root, f);
      return absTarget === absAllowed;
    });
  } catch {
    return false;
  }
}

/**
 * Commit + push a single note that was written to disk AFTER the primary auto-ship commit.
 *
 * bug #7 (backlog.fix.offrail-ship-commit-phase-note): the off-rail auto-ship advances the
 * story note to `phase: integrated` via a git-free disk write that lands AFTER the scoped
 * commit + push, stranding the note dirty in the working tree — which dirties the tree and
 * desyncs the integration branch, blocking the next rks_release. This persists that note so
 * `guardrailsOn()` ends with a CLEAN tree and a SYNCED branch.
 *
 * Idempotent no-op when git reports the note as not dirty (never makes an empty commit); a failed
 * `git status` is an error, not a clean note. Never throws —
 * returns a structured result the caller records as a `ship-note` shipStep. On push failure
 * the note is still committed locally (tree clean); the caller surfaces a manual-push hint,
 * mirroring the existing manual-push fallback used elsewhere in this module.
 *
 * @param {string} projectRoot
 * @param {string} notePath - absolute or repo-relative path to the note file
 * @param {string} branch - integration branch to push (e.g. "staging")
 * @param {string} message - commit message
 * @returns {{ok: boolean, skipped?: boolean, reason?: string, commitId?: string, pushed?: boolean, error?: string}}
 */
export function commitAndPushNote(projectRoot, notePath, branch, message) {
  try {
    // backlog.fix.offrail-ship-and-phase-repair-skip-archive: an ARRAY of paths commits an
    // archive rename (old path deleted, new path added) in one pathspec-limited commit. A single
    // string takes exactly the original path through every git call below.
    const multi = Array.isArray(notePath);
    const requested = multi ? notePath.filter(Boolean) : [notePath].filter(Boolean);
    if (requested.length === 0) return { ok: true, skipped: true, reason: "no note path" };
    // Only act when the note is actually dirty — never make an empty commit.
    const status = spawnSync("git", ["status", "--porcelain", ...(multi ? ["-z", "--untracked-files=all"] : []), "--", ...requested], { cwd: projectRoot, encoding: "utf8", timeout: 15_000 });
    // backlog.fix.story-note-commit-reports-failed-git-status: a failed call says nothing about the
    // note, so its output is not read, not even a part printed before it failed.
    if (status.error || status.signal || status.status !== 0) {
      const cause = status.error?.message
        || (status.signal ? `killed by ${status.signal}` : (status.stderr || "").trim() || `exit code ${status.status}`);
      return { ok: false, error: `git status of story note failed, so the note was not committed: ${cause}` };
    }
    if ((status.stdout || "").replace(/\0/g, "").trim().length === 0) {
      return { ok: true, skipped: true, reason: "note not dirty" };
    }
    // Adding a path that is neither on disk nor in the index fails the WHOLE add (the
    // not-yet-renamed new path, or an old path already gone), so for an array the pathspec is
    // the subset of the REQUESTED paths that exist on disk or are tracked in the index, each
    // resolved against projectRoot and passed relative to it (projectRoot is the cwd of every git
    // call here). backlog.fix.note-commit-multipath-drops-archived-note: it is never derived from
    // porcelain output, whose paths are repo-root relative and which omits untracked files under
    // status.showUntrackedFiles=no.
    const cwdRel = (p) => path.relative(projectRoot, path.resolve(projectRoot, p));
    const onDisk = (p) => fs.existsSync(path.resolve(projectRoot, p));
    const inIndex = (p) => spawnSync("git", ["ls-files", "--error-unmatch", "--", cwdRel(p)], { cwd: projectRoot, encoding: "utf8", timeout: 15_000 }).status === 0;
    const pathspec = multi ? requested.filter((p) => onDisk(p) || inIndex(p)).map(cwdRel) : requested;
    if (multi && pathspec.length === 0) {
      // Never run `git commit --` with an empty pathspec: that commits whatever the index holds.
      return { ok: true, skipped: true, reason: "no committable note path" };
    }
    const add = spawnSync("git", ["add", "--", ...pathspec], { cwd: projectRoot, encoding: "utf8", timeout: 15_000 });
    if (add.status !== 0) {
      return { ok: false, error: `git add of story note failed: ${(add.stderr || "").trim()}` };
    }
    // backlog.feat.commit-provenance-trailer: the off-rail note commit carries the trailer.
    const committedMessage = appendProvenanceTrailer(message, { defaultTool: "rks_guardrails_on" });
    // backlog.fix.named-path-commits-verify-what-landed: HEAD is recorded before the commit, so what the commit
    // landed can be read back and the branch put back before anything is pushed.
    const headRead = spawnSync("git", ["rev-parse", "HEAD"], { cwd: projectRoot, encoding: "utf8", timeout: 15_000 });
    const headBefore = headRead.status === 0 ? (headRead.stdout || "").trim() || null : null;
    const commit = spawnSync("git", ["commit", "-m", committedMessage, "--", ...pathspec], { cwd: projectRoot, encoding: "utf8", timeout: 15_000 });
    if (commit.status !== 0) {
      return { ok: false, error: `git commit of story note failed: ${(commit.stderr || commit.stdout || "").trim()}` };
    }
    // A pre-commit hook's `git add` lands in a pathspec commit, and a post-commit hook can commit on top of it.
    // Repository hooks still run; only the note path(s), in this one commit, may be pushed.
    const landed = verifyCommitLanded({ projectRoot, headBefore, intendedPaths: pathspec });
    if (!landed.ok) {
      const restore = restoreBranchTo({ projectRoot, headBefore, branch, paths: [...new Set([...(landed.landedPaths || []), ...landed.intendedPaths])] });
      const outcome = restore.restored
        ? `${branch} was reset to ${headBefore.slice(0, 7)} and every file is left in the working tree`
        : `${branch} was NOT restored (${restore.restoreError})`;
      console.error(`[guardrails] story note commit refused at verify: reason=${landed.reason}; extraPaths=${JSON.stringify(landed.extraPaths)}; restored=${restore.restored}; ${outcome}`);
      return {
        ok: false,
        pushed: false,
        reason: landed.reason,
        landedPaths: landed.landedPaths,
        extraPaths: landed.extraPaths,
        restored: restore.restored,
        restoreError: restore.restoreError,
        error: `story note commit refused and not pushed: ${landed.error}; ${outcome}`,
      };
    }
    const rev = spawnSync("git", ["rev-parse", "--short", "HEAD"], { cwd: projectRoot, encoding: "utf8", timeout: 15_000 });
    const commitId = (rev.stdout || "").trim();
    if (multi) {
      // Evidence-bound status: ok comes from HEAD's tree, never from the commit exit code alone.
      // Every requested path present on disk must be in HEAD. `HEAD:./<p>` resolves <p> against
      // the cwd, so this also holds when projectRoot is below the repo root.
      const missing = requested.filter(onDisk).map(cwdRel).filter((rel) =>
        spawnSync("git", ["cat-file", "-e", `HEAD:./${rel}`], { cwd: projectRoot, encoding: "utf8", timeout: 15_000 }).status !== 0);
      if (missing.length > 0) {
        return { ok: false, commitId, pushed: false, error: `story note committed (${commitId}) without ${missing.join(", ")}: HEAD's tree lacks a requested path that is on disk, so the commit was not pushed` };
      }
    }
    const push = spawnSync("git", ["push", "origin", branch], { cwd: projectRoot, encoding: "utf8", timeout: 30_000 });
    if (push.status !== 0) {
      // Tree is clean (committed); only the push failed. Do NOT fail the whole ship —
      // surface a manual-push hint, same posture as the primary manual-push fallback.
      return { ok: false, commitId, error: `story note committed (${commitId}) but push failed — manual push required: ${(push.stderr || "").trim()}` };
    }
    return { ok: true, commitId };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

/**
 * backlog.fix.offrail-ship-and-phase-repair-skip-archive
 *
 * Archive a story the off-rail auto-ship just took to integrated (archiveShippedStory, the
 * implementation rks_story_ship uses), then commit and push BOTH the old and the new note path
 * in one pathspec-limited commit. Both paths are passed on every archive outcome: when the
 * archive is skipped or fails, the phase write still sits at the old path and is persisted as
 * before, and a commit is made only when git reports one of the two paths dirty. Never throws;
 * `archive` and `note` are the observed results of the two helpers.
 *
 * @returns {{ archive: { archived: boolean, skipped?: boolean, reason?: string, error?: string, oldPath: string, newPath: string }, note: object }}
 */
export function archiveAndCommitIntegratedNote(projectRoot, problemId, branch, message) {
  let archive;
  try {
    archive = archiveShippedStory({ projectRoot, problemId });
  } catch (err) {
    // archiveShippedStory does not throw; this guards only a failure resolving the notes dir.
    archive = { archived: false, error: err?.message || String(err), oldPath: null, newPath: null };
  }
  // backlog.fix.planner-note-moves-with-archived-story: the planner-note move (when the story had
  // one) rides in the same pathspec-limited commit as the story rename.
  const plannerPaths = archive.plannerNote ? [archive.plannerNote.oldPath, archive.plannerNote.newPath] : [];
  const note = commitAndPushNote(projectRoot, [archive.oldPath, archive.newPath, ...plannerPaths], branch, message);
  return { archive, note };
}

// Core file patterns - off-rail is appropriate for these
const RKS_CORE_PATTERNS = [
  'packages/',
  '.routekit/',
  'templates/',
  'scripts/mcp/',
  'packages/rag/src',
  'tests/',  // Tests for core packages are core work
];

/**
 * Load .rks/project.json for the given project root. Returns null on any failure
 * (missing file, invalid JSON). Callers fall back to default behavior on null.
 */
function loadProjectJson(projectRoot) {
  try {
    const p = path.join(projectRoot, '.rks', 'project.json');
    if (!fs.existsSync(p)) return null;
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch {
    return null;
  }
}

/**
 * Read the active write-scope file without deleting it.
 *
 * Returns { writeMode, allowedFiles } or null when there is no scope (a session
 * opened with no problemId, or the file is absent/malformed). Deliberately
 * separate from isFileInActiveScope, which re-reads the file per call and
 * compares by exact path equality — the ship-time gate matches an in-memory
 * snapshot with glob semantics instead.
 */
export function readActiveScope(projectRoot) {
  try {
    const scopePath = path.join(projectRoot, SCOPE_FILE);
    if (!fs.existsSync(scopePath)) return null;
    const parsed = JSON.parse(fs.readFileSync(scopePath, "utf8"));
    if (!parsed || typeof parsed !== "object") return null;
    return {
      writeMode: parsed.writeMode ?? null,
      allowedFiles: Array.isArray(parsed.allowedFiles) ? parsed.allowedFiles : null,
    };
  } catch {
    return null;
  }
}

/**
 * Resolve the off-rail enforcement posture from a review policy.
 *
 * ADVISORY BY DEFAULT, AND DELIBERATELY SO — this is intentionally asymmetric
 * with the on-rail gate, which fails closed (story-ship.mjs halts when a review
 * could not run). CLAUDE.md designates guardrails-off as the escape hatch for
 * exactly the sessions where the on-rail path has wedged, and review.mjs already
 * defaults failOpen:false with buildUnavailableReview never returning 'pass', so
 * a user with no credential already cannot ship on-rail. Copying fail-closed here
 * would leave them unable to ship by EITHER route. The defect this gate fixes is
 * silence, not permissiveness: before it, off-rail shipped with no signal at all.
 *
 * Fails open to 'advisory' on anything unrecognized, so a malformed policy can
 * never wedge the escape hatch shut.
 */
export function resolveOffRailPosture(policy) {
  return policy?.offRail === "block" ? "block" : "advisory";
}

/**
 * The closed `cause` vocabulary, mirrored from review.mjs's RECOGNIZED_CAUSES.
 *
 * DUPLICATED DELIBERATELY, not imported. Importing review.mjs here would pull
 * @routekit/rag (lancedb, transformers) into every load of this module — the
 * same reason the redaction caller-contract below is stated in prose rather
 * than enforced by an import.
 *
 * An unrecognized cause still normalizes to call_failed: this is an allowlist,
 * never blanket passthrough, so a caller-supplied string cannot reach the ship
 * step or telemetry.
 */
const RECOGNIZED_REVIEW_CAUSES = ["not_configured", "call_failed", "malformed_response"];

function normalizeReviewCause(cause) {
  return RECOGNIZED_REVIEW_CAUSES.includes(cause) ? cause : "call_failed";
}

/**
 * Bounds on the acCoverage payload, RE-EXPORTED from shared/ac-coverage.mjs.
 *
 * The caps, normalizeAcCoverage and its list helper moved there so the review
 * ship step built below and the review.complete telemetry emit in review.mjs
 * apply ONE cleaning rule. This module still must not import review.mjs
 * statically (see RECOGNIZED_REVIEW_CAUSES above), and review.mjs importing
 * this module would reverse the one-way dynamic dependency, so both import the
 * zero-import leaf. Re-exported because tests read the caps from this module.
 */
export { MAX_AC_COVERAGE_ENTRIES, MAX_AC_COVERAGE_ENTRY_CHARS } from "../shared/ac-coverage.mjs";

/**
 * The plain "was this change reviewed?" statement for an off-rail ship (D-2,
 * backlog.feat.keyless-backend-aware-credential-presence AC10). Derived from the review step
 * buildOffRailReviewStep returns, WITHOUT changing that step's shape (strict toEqual pins).
 *
 * Posture stays advisory: this neither blocks the ship nor asks for an acknowledgement. It only
 * makes the gate return, the rks_guardrails_on response and the ship telemetry say so.
 *   reviewerUnavailable step → { reviewed: false, reviewNotice: "...was unavailable ... NOT reviewed..." }
 *   skipped step             → { reviewed: false, reviewNotice: "...skipped ... NOT reviewed..." }
 *   completed review         → { reviewed: true, reviewNotice: null }
 */
export function buildOffRailReviewNotice(reviewStep) {
  const s = reviewStep || {};
  if (s.reviewerUnavailable === true) {
    const cause = s.cause ? ` (cause: ${s.cause})` : "";
    return {
      reviewed: false,
      reviewNotice: `Off-rail review: the reviewer was unavailable${cause}, so this change was NOT reviewed. The ship proceeded under the advisory posture; review it yourself before relying on it.`,
    };
  }
  if (s.skipped === true) {
    const why = s.reason ? ` (${s.reason})` : "";
    return {
      reviewed: false,
      reviewNotice: `Off-rail review was skipped${why}, so this change was NOT reviewed.`,
    };
  }
  if (s.step === "review" && s.ok === true) {
    // backlog.feat.ship-review-findings-surfaced AC1: a completed review that produced
    // findings is not silent. The notice states the count, the per-severity counts and
    // points the reader at reviewFindings; zero findings keeps the null notice.
    const findings = Array.isArray(s.findings) ? s.findings : [];
    if (findings.length === 0) return { reviewed: true, reviewNotice: null };
    const bySeverity = new Map();
    for (const f of findings) {
      const sev = (f && typeof f.severity === "string" && f.severity) || "unspecified";
      bySeverity.set(sev, (bySeverity.get(sev) ?? 0) + 1);
    }
    const counts = [...bySeverity.entries()].map(([sev, n]) => `${n} ${sev}`).join(", ");
    return {
      reviewed: true,
      reviewNotice: `Off-rail review produced ${findings.length} finding(s) (${counts}). Read every entry of reviewFindings and decide which to act on.`,
    };
  }
  // No recognizable review step: say so rather than imply a review happened.
  return { reviewed: false, reviewNotice: "Off-rail review did not run, so this change was NOT reviewed." };
}

/**
 * backlog.feat.ship-review-findings-surfaced AC2/AC3: the review step's findings as a
 * caller-facing list, one entry per finding with exactly severity, category, file,
 * message and suggestion. Findings on the review step are already redacted by the gate.
 * Returns [] for a completed review with no findings, and for unavailable, skipped or
 * absent review steps. Defined here, BEFORE guardrailsOn, so that function never reads
 * the findings array itself (tests/unit/offrail-block-severity-gate.test.mjs).
 */
export function buildOffRailReviewFindings(reviewStep) {
  const s = reviewStep || {};
  if (s.step !== "review" || s.ok !== true || !Array.isArray(s.findings)) return [];
  return s.findings.map((f) => ({
    severity: f?.severity,
    category: f?.category,
    file: f?.file,
    message: f?.message,
    suggestion: f?.suggestion,
  }));
}

/**
 * backlog.feat.ship-review-findings-hardening: the ONE copy of the gate's reviewFindings
 * onto an rks_guardrails_on response, used by both the gate-alpha and gate-beta sites.
 * Non-empty array: copied. Anything else: the key is deleted, so no earlier value survives.
 * Defined BEFORE guardrailsOn (tests/unit/offrail-block-severity-gate.test.mjs).
 */
export function applyGateReviewFindings(response, gateOutcome) {
  const list = gateOutcome?.reviewFindings;
  if (Array.isArray(list) && list.length > 0) response.reviewFindings = list;
  else delete response.reviewFindings;
  return response;
}

/**
 * Build the `review` shipStep for the off-rail gate.
 *
 * A SKIPPED review (policy disabled, or no resolvable project context) is not a
 * failed review and must never halt. A review that ran and could not produce a
 * verdict reports 'unavailable' — never 'pass', matching buildUnavailableReview.
 */
export function buildOffRailReviewStep(reviewResult) {
  const r = reviewResult || {};
  if (r.skipped) {
    return { step: "review", skipped: true, reason: r.reason || "review_skipped" };
  }
  const acCoverage = normalizeAcCoverage(r.acCoverage);
  const unavailable = r.reviewerUnavailable === true || r.llmFailed === true || r.ok === false;
  const verdict = unavailable
    ? (r.verdict && r.verdict !== "pass" ? r.verdict : "unavailable")
    : r.verdict;
  return {
    step: "review",
    ok: !unavailable,
    verdict,
    findingCount: r.findings?.length || 0,
    ...(unavailable ? { reviewerUnavailable: true, cause: normalizeReviewCause(r.cause) } : {}),
    ...(r.error ? { error: r.error } : {}),
    // What the reviewer actually SAID, when it answered but unparseably. Without
    // it the operator sees a truncated error string and cannot tell a prompt
    // defect from a dead model. CONDITIONAL: absent unless supplied, so the
    // strict toEqual shape pins on the other branches do not redden. Already
    // scrubbed of secret-shaped literals at the producer (review.mjs callReviewer).
    ...(unavailable && r.rawResponse !== undefined ? { rawResponse: r.rawResponse } : {}),
    ...(r.findings?.length ? { categories: [...new Set(r.findings.map((f) => f?.category).filter(Boolean))] } : {}),
    // Findings are carried through so a block verdict is actionable — counts
    // alone left ship 54602ef4 reporting 15 blockers nobody could investigate.
    //
    // CALLER CONTRACT: the review result passed here MUST already be redacted.
    // A finding's `line` holds up to 100 chars of the matched diff line, which
    // for a security pattern is the credential assignment itself. Redaction
    // happens in runOffRailEnforcementGate, which has review.mjs imported;
    // importing it here instead would pull @routekit/rag (lancedb, transformers)
    // into every load of this module.
    ...(r.findings?.length ? { findings: r.findings } : {}),
    // A policy-softened block is not a genuine warn. computeFinalVerdict records
    // which one happened; carry it through so the rks_guardrails_on response the
    // Dispatcher reads can explain its own verdict instead of contradicting the
    // findings sitting beside it.
    //
    // CONDITIONAL, DELIBERATELY. These keys must appear only when a downgrade
    // actually occurred: absence is the signal for "genuine verdict". The skipped
    // branch returns above and keeps its exact { step, skipped, reason } shape —
    // strict toEqual pins in tests/unit/review-findings-redaction.test.mjs and
    // tests/unit/off-rail-enforcement-helpers.test.mjs redden on any extra key.
    ...(r.downgradedFrom ? { downgradedFrom: r.downgradedFrom } : {}),
    ...(r.downgradedFrom && r.downgradeReason ? { downgradeReason: r.downgradeReason } : {}),
    // What the reviewer was NOT shown (review.mjs computeDiffTruncation). CONDITIONAL,
    // like the two keys above: an untruncated review gains no key, so the strict toEqual
    // pins on this step stay green. backlog.fix.ship-review-truncated-diff-absence-findings
    ...(r.diffTruncation && r.diffTruncation.truncated === true ? { diffTruncation: r.diffTruncation } : {}),
    // Whether every story criterion resolved covered across a truncated review (review.mjs
    // assessCriteriaCoverage). CONDITIONAL: only a truncated review carries it, and rule 3a
    // permits on it only when it is present and allCovered is exactly true.
    // backlog.fix.review-ac-coverage-per-criterion
    ...(r.diffTruncation && r.diffTruncation.truncated === true &&
    r.acCriteriaCoverage && typeof r.acCriteriaCoverage === "object"
      ? {
          acCriteriaCoverage: {
            criteria: Number(r.acCriteriaCoverage.criteria) || 0,
            covered: Number(r.acCriteriaCoverage.covered) || 0,
            allCovered: r.acCriteriaCoverage.allCovered === true,
          },
        }
      : {}),
    // The acceptance-criteria evidence the phase-advance gate reads.
    //
    // CONDITIONAL, for the same reason as the keys above: the skipped early
    // return keeps its exact { step, skipped, reason } shape, and an absent key
    // is what the suppression predicate reads as "no evidence". Normalized and
    // bounded here, at the producer — the raw value is model-authored free text.
    ...(acCoverage ? { acCoverage } : {}),
  };
}

/**
 * Derive the phase-advance telemetry fields for an auto-ship emit from the
 * advance_phase entry the executed path RECORDED on shipSteps. It reads no gate
 * object and no topology flag, so every value is sourced from what this ship did.
 *
 * phaseAdvanceDecision is the gate's decision AS APPLIED on this ship.
 *   suppressed             the suppressed entry was recorded, so no reconcile ran
 *   permitted              a reconcile was attempted with no permit notice
 *   permitted_with_notice  a reconcile was attempted under a permit notice
 *   not_consulted          no entry was recorded. The 3-branch arm, and a ship
 *                          with no problemId, never read the gate's output.
 * phaseAdvanceResult is the OBSERVED outcome of the reconcile.
 *   not_attempted | reconcile_failed | reached_integrated |
 *   reconcile_ok_not_integrated
 * reached_integrated names the phase OBSERVED after the reconcile, read from
 * the recorded `to` and never inferred from `ok`. It is not proof this ship
 * moved the phase, since a note that was already integrated records the same.
 *
 * Pure and total. Never throws, never returns a key whose value is undefined,
 * and never reads the entry's remedy.
 */
export function buildPhaseAdvanceTelemetry(shipSteps) {
  const entry = Array.isArray(shipSteps)
    ? shipSteps.find((s) => s && s.step === "advance_phase")
    : undefined;
  if (!entry) {
    return { phaseAdvanceDecision: "not_consulted", phaseAdvanceResult: "not_attempted" };
  }
  if (entry.skipped === true) {
    return {
      phaseAdvanceDecision: "suppressed",
      phaseAdvanceResult: "not_attempted",
      ...(typeof entry.reason === "string" ? { phaseAdvanceSuppressionReason: entry.reason } : {}),
    };
  }
  const notice = typeof entry.notice === "string" && entry.notice.length > 0 ? entry.notice : null;
  let phaseAdvanceResult = "reconcile_failed";
  if (entry.ok === true) {
    phaseAdvanceResult = entry.to === "integrated" ? "reached_integrated" : "reconcile_ok_not_integrated";
  }
  return {
    phaseAdvanceDecision: notice ? "permitted_with_notice" : "permitted",
    phaseAdvanceResult,
    ...(notice ? { phaseAdvanceNotice: notice } : {}),
  };
}

/**
 * Build the `scope_reconcile` shipStep by matching the changed set against the
 * allowedFiles snapshot.
 *
 * Enumerates EVERY violating path — not a count, not a truncated sample — because
 * the point is to tell the operator exactly what escaped the write-time hook.
 * Anchored on the changed set rather than the git index: the empty-index path
 * (work committed mid-session) still has to be reconciled.
 */
export function buildScopeReconcileStep({ changedFiles = [], allowedFiles = null, unevaluated = null } = {}) {
  if (!Array.isArray(allowedFiles) || allowedFiles.length === 0) {
    return { step: "scope_reconcile", skipped: true, reason: "no_scope" };
  }
  // NOTHING WAS OBSERVED — say so, rather than reporting a clean reconcile.
  //
  // `ok` is OMITTED, deliberately, never set to false. resolveOffRailHalt reads
  // `if (scopeStep?.ok === false) return "scope_violation"`, and `undefined ===
  // false` is false, so neither unevaluated flavour can reach that branch. An
  // `ok: false` here would instead fire the scope_violation halt under `block`
  // posture at BOTH gates — including gate alpha, on every empty-index ship —
  // which would ship the deferred halt-posture decision by accident. The
  // `no_scope` skip shape above already sets the precedent for an `ok`-less step.
  //
  // The cost is paid in collectFailedShipSteps, which ignores `ok`-less steps by
  // design and therefore gains one explicit rule for `manifest_unreadable`.
  //
  // NOT INFERRED FROM AN EMPTY MANIFEST: a commit that genuinely touched nothing
  // still takes the evaluated path below and reports ok:true. Unevaluated is a
  // state the caller declares, never one deduced from silence.
  if (unevaluated) {
    return {
      step: "scope_reconcile",
      evaluated: false,
      reason: unevaluated.reason,
      ...(unevaluated.error ? { error: unevaluated.error } : {}),
    };
  }
  const matches = (file) =>
    allowedFiles.some((pattern) => {
      if (pattern === file) return true;
      if (pattern.endsWith("*")) return file.startsWith(pattern.slice(0, -1));
      return false;
    });
  const violations = (changedFiles || []).filter((f) => f && !matches(f));
  return {
    step: "scope_reconcile",
    ok: violations.length === 0,
    inScopeCount: (changedFiles || []).length - violations.length,
    violations,
  };
}

/**
 * Every distinct category among a review step's `severity: "block"` findings.
 *
 * The gate used to read only the COLLAPSED verdict. computeFinalVerdict
 * (review.mjs) downgrades a block-severity finding to a `warn` verdict whenever
 * the finding's category is absent from `policy.blockCategories` — and the
 * default policy lists only enforcement_modification and security_issue, putting
 * ac_coverage and test_coverage (exactly what a reviewer raises most) in
 * warnCategories. So `offRail: block` was inert against "zero acceptance
 * criteria are implemented". The downgrade is correct policy; discarding the
 * severity on the way to the halt predicate was not.
 *
 * THE SPLIT (backlog.fix.review-finding-severity-not-bound-to-block-categories,
 * option C, decided 2026-10-04). The two gates no longer read block severity the
 * same way:
 *   - The explicit `posture: block` halt (resolveOffRailHalt's
 *     review_block_finding branch) KEEPS reading per-finding severity in every
 *     category, so the behaviour above is preserved in full where the operator
 *     opted into blocking.
 *   - The ADVISORY phase advance (rule 1 of resolvePhaseAdvanceSuppression)
 *     honours only block findings whose category is in `policy.blockCategories`.
 *     A reviewer can emit `severity: "block"` in any category, and false warn-
 *     category blocks (missing_error_handling, ac_coverage, test_coverage)
 *     stranded stories that had shipped correctly. The phase advance no longer
 *     needs those findings for "criteria not implemented": the AC-evidence rules
 *     (ac_not_covered, ac_coverage_uncertain, ac_coverage_not_assessed) cover it
 *     with structured evidence rather than free-form severity.
 * Findings are not rewritten BY THIS GATE: a non-honoured finding keeps
 * `severity: "block"` here, in blockFindingCategories, on the ship payload and in
 * telemetry. Upstream, review.mjs does soften some findings before this gate ever
 * sees them — softenUnassessableAcFindings for a story-partial diff (partialDiff)
 * and softenTruncatedDiffFindings for a diff longer than the reviewer is shown
 * (diffTruncation) — and this gate reads whatever severity arrives.
 *
 * DEFENSIVE BY CONTRACT: buildOffRailReviewStep spreads `findings` onto the step
 * only under `r.findings?.length`, so the skipped and reviewer-unavailable paths
 * carry no `findings` key at all. Never throws on a missing, null or non-array
 * findings value, and never invents a category — an uncategorised block finding
 * still counts (see blockSeverityFindingCount) but contributes nothing here.
 */
export function blockSeverityCategories(reviewStep) {
  const findings = reviewStep?.findings;
  if (!Array.isArray(findings)) return [];
  return [
    ...new Set(
      findings
        .filter((f) => f && f.severity === "block")
        .map((f) => f?.category)
        .filter((c) => typeof c === "string" && c.length > 0),
    ),
  ];
}

/** How many of a review step's findings carry severity "block". Never throws. */
export function blockSeverityFindingCount(reviewStep) {
  const findings = reviewStep?.findings;
  if (!Array.isArray(findings)) return 0;
  return findings.filter((f) => f && f.severity === "block").length;
}

/**
 * The off-rail gate's halt decision, as a pure function.
 *
 * ONE implementation, exported so it is unit-testable without an LLM reviewer:
 * the integration fixtures run against an unregistered project, so runReview
 * always fails there and yields an `unavailable` verdict with NO findings —
 * there is no end-to-end route to a block-severity finding in CI. Follows the
 * exported-helper precedent already set by resolveOffRailPosture,
 * buildOffRailReviewStep and buildScopeReconcileStep.
 *
 * Branch order is load-bearing. review_block, review_unavailable and
 * scope_violation keep their exact prior meanings and their prior precedence, so
 * a genuine `verdict === "block"` — including one whose block-severity finding IS
 * in blockCategories — still reports review_block. review_block_finding is the
 * NEW, strictly-last branch: it fires only for a finding the policy downgraded,
 * which the collapsed verdict can never express. Keeping the two values distinct
 * keeps them separable in telemetry.
 *
 * Returns a haltReason string, or null for "do not halt".
 */
export function resolveOffRailHalt({
  posture,
  reviewStep,
  scopeStep,
  overrideApplied = false,
} = {}) {
  if (posture !== "block" || overrideApplied) return null;
  if (reviewStep?.verdict === "block") return "review_block";
  if (reviewStep?.reviewerUnavailable) return "review_unavailable";
  if (scopeStep?.ok === false) return "scope_violation";
  if (blockSeverityFindingCount(reviewStep) > 0) return "review_block_finding";
  return null;
}

/**
 * Whether the story's phase advance must be suppressed, as a pure function.
 *
 * Advisory posture stays advisory: the commit, the merge and the push all still
 * proceed, because off-rail is the documented escape hatch and refusing the
 * merge would wedge it. But advisory must not also mean "and mark the story
 * done". A review that found zero acceptance criteria implemented previously
 * ended with the story reconciled to `integrated` and that phase bump committed.
 * Refusing the PHASE ADVANCE costs the user nothing — the code still lands, the
 * branch still merges — and leaves the next run seeing work remaining.
 *
 * Reuses `downgradeReason` verbatim where backlog.fix.review-verdict-downgrade-
 * legibility supplied it, rather than recomputing the rationale; falls back to a
 * locally composed reason otherwise, and never emits the string "undefined".
 *
 * WHAT THE PHASE ADVANCE IS BOUND TO. Severity is a code-quality signal; it was
 * never a completion signal, and reading it as one let a review that assessed
 * NOTHING mark a story done, because a reviewer that never ran emits no findings
 * and no findings scored zero blockers. The advance is therefore bound to the
 * acceptance-criteria EVIDENCE, and "no evidence" is given its own state rather
 * than being folded into "nothing wrong".
 *
 * PREDICATE ORDER IS LOAD-BEARING: block -> skipped -> not-assessable -> coverage -> not-assessed.
 *
 *   1. Block-severity findings whose category is in `blockCategories` (option C,
 *      see blockSeverityCategories). First. A block finding in an unlisted
 *      category no longer suppresses here; it falls through to rules 2-5, and a
 *      non-suppressing exit then carries a notice naming `blockCategories` and
 *      the unlisted categories. When `blockCategories` is absent or not an
 *      array, rule 1 fails CLOSED and honours every block finding, as before.
 *   2. A skipped review, and ONLY with reason "policy_disabled". That is the one
 *      producer of `skipped` that is a DECISION. "review_module_unavailable" and
 *      "no_project_context" are FAILURES, and letting a failure return null is a
 *      gate passing on a checker that did not run. This rule must precede rule 3:
 *      production never emits acCoverage on the skipped branch, but the unit call
 *      can, and under the reverse order that case would be unreachable.
 *   3. Coverage evidence, when it was actually assessed and is non-empty.
 *   4. Everything else — absent, malformed, unassessed, or assessed-but-empty —
 *      suppresses as `ac_coverage_not_assessed`. An all-empty coverage object
 *      carrying `assessed: true` is an echo of the prompt's example JSON, not an
 *      assessment.
 *
 * The default direction of rule 4 is SUPPRESS, deliberately: buildUnavailableReview
 * emits no findings at all, so a broken reviewer is exactly the input that used to
 * sail through. `advanceOnUnassessedAC` opts out, and is a recorded policy decision.
 *
 * The remedy is composed HERE, where the cause is known, and carried on the
 * returned object — not hardcoded at the shipSteps push site, which would pin a
 * constant to itself and would need a second copy to reach the response.
 *
 * Returns null when there is nothing to suppress, so callers can branch on it.
 */
const AC_REMEDY =
  "set advancePhaseOnUnassessedAC: true in .rks/review-policy.yaml to advance the " +
  "phase without acceptance-criteria evidence, or re-run the ship with a working reviewer";

/**
 * The remedy for the two COVERAGE causes, and the reason it is a different string.
 *
 * backlog.fix.phase-advance-suppression-terminal-and-remedy-inoperative. Both coverage
 * branches used to carry AC_REMEDY, and following it does nothing: `advanceOnUnassessedAC`
 * is read at rule 5, BELOW both of their returns, so setting the flag cannot reach them. The
 * gate was emitting an instruction for recovering from its own decision that could not work —
 * a status not sourced from an observation, pointed at the operator.
 *
 * Widening the flag to cover these was the other option and is wrong: the flag deletes the
 * signal, and rule 5's case is a genuinely different fact (no evidence produced at all, versus
 * evidence produced and outstanding). So the causes keep their decision and gain a remedy that
 * is true.
 *
 * This string is also what gives `rks_phase_repair` a consumer, on the exact code path that
 * produces the condition the tool repairs. `migrateImplementedToIntegrated` is the counter-
 * example already in the tree: an exported phase-repair whose only occurrence in `packages` is
 * its own export line.
 */
const REPAIR_REMEDY =
  "resolve the outstanding acceptance criteria and re-ship, or — if the implementation is " +
  "already merged — open a governor session with rks_governor_init({ projectId }) and call " +
  "rks_phase_repair with this storyId and that session's token as _governorToken to advance " +
  "the phase on the evidence of the merged commit. rks_phase_repair refuses without a live " +
  "session token, and refuses unless a commit carrying this story's trailer is reachable " +
  "from the integration branch.";

/**
 * The remedy for a TRUNCATED review (rule 3a), and why it is not REPAIR_REMEDY.
 *
 * backlog.fix.offrail-ship-advances-on-truncated-review. AC_REMEDY is inoperative here
 * (advanceOnUnassessedAC is read at rule 5, below the truncated return) and, by user
 * decision, must not permit a truncated review anyway. Since
 * backlog.fix.ship-review-covers-whole-diff every part of the diff is sent to a reviewer,
 * so a truncated review means a review call failed: the remedy names that cause.
 */
const TRUNCATED_REMEDY =
  "the review was truncated: a failed review call left part of the change unseen, so that " +
  "part was never reviewed. Every part of the diff is sent to a reviewer, so a re-ship " +
  "reviews the whole diff again and clears this when every review call succeeds. If " +
  "the implementation is already merged and you accept the unreviewed remainder, open a " +
  "governor session with rks_governor_init({ projectId }) and call rks_phase_repair with " +
  "this storyId and that session's token as _governorToken to advance the phase on the " +
  "evidence of the merged commit. rks_phase_repair refuses without a live session token, " +
  "and refuses unless a commit carrying this story's trailer is reachable from the " +
  "integration branch.";

/**
 * Splits a review step's block-severity findings into those rule 1 honours and
 * those it does not, against the policy's `blockCategories`.
 *
 * FAILS CLOSED: when `blockCategories` is absent, null or not an array, every
 * block-severity finding is honoured — the pre-binding behaviour, and the same
 * posture as the null-policy case at the gate's call site. Never throws, and
 * never mutates a finding: a non-honoured finding keeps `severity: "block"`.
 */
function partitionBlockSeverityFindings(reviewStep, blockCategories) {
  const findings = reviewStep?.findings;
  const blocks = Array.isArray(findings) ? findings.filter((f) => f && f.severity === "block") : [];
  if (!Array.isArray(blockCategories)) return { honoured: blocks, skipped: [] };
  const listed = new Set(blockCategories);
  const honoured = [];
  const skipped = [];
  for (const f of blocks) (listed.has(f.category) ? honoured : skipped).push(f);
  return { honoured, skipped };
}

/**
 * Maps each suppression outcome object that rule 1 returned to the array of block-severity
 * findings rule 1 honoured for it (backlog.fix.suppression-record-honoured-findings-and-truncation-marker).
 * The suppression review record reads this observed set instead of inferring it from the
 * outcome's `categories` and `findingCount`, so the record is exact by construction. A WeakMap
 * adds no key to the outcome, whose key set other tests pin. Module-private: never exported.
 */
const HONOURED_BLOCK_FINDINGS = new WeakMap();

function distinctCategories(findings) {
  return [
    ...new Set(findings.map((f) => f?.category).filter((c) => typeof c === "string" && c.length > 0)),
  ];
}

/**
 * Every cut file of a diffTruncation as `{ file, lastIncludedLine }` elements, in call order:
 * `partialFiles` when the multi-call producer set it, otherwise `[partialFile]` when non-null,
 * otherwise `[]`. backlog.fix.phase-repair-records-unreviewed-remainder
 */
function normalizePartialFiles(diffTruncation) {
  if (Array.isArray(diffTruncation?.partialFiles)) {
    return diffTruncation.partialFiles.filter((p) => p && typeof p === "object").map((p) => ({ ...p }));
  }
  return diffTruncation?.partialFile ? [{ ...diffTruncation.partialFile }] : [];
}

/**
 * The flat truncated-review record persisted at suppression time
 * (backlog.fix.phase-repair-records-unreviewed-remainder). Every value is copied from the
 * suppression outcome, which copied it from the review result's server-measured diffTruncation;
 * `reviewedFrom`/`reviewedTo` are the reviewed range (session head commit .. the ship commit).
 * partialFiles is a string array of `<path>:<lastIncludedLine>`, the line number after the LAST
 * colon, so a path containing `:` stays unambiguous.
 */
export function buildTruncatedReviewRecord(storyId, advanceSuppression, { reviewedFrom = null, reviewedTo = null } = {}) {
  const partials = Array.isArray(advanceSuppression?.partialFiles) ? advanceSuppression.partialFiles : [];
  const first = advanceSuppression?.partialFile || null;
  return {
    storyId,
    reason: advanceSuppression?.reason ?? null,
    unseenFiles: Array.isArray(advanceSuppression?.unseenFiles) ? [...advanceSuppression.unseenFiles] : [],
    partialFile: first?.file ?? null,
    partialFileLastIncludedLine: first ? (first.lastIncludedLine ?? null) : null,
    partialFiles: partials.map((p) => `${p.file}:${p.lastIncludedLine ?? "none"}`),
    originalChars: advanceSuppression?.originalChars ?? null,
    includedChars: advanceSuppression?.includedChars ?? null,
    reviewedFrom,
    reviewedTo,
  };
}

/**
 * Write the record for a truncated-diff suppression to
 * `<projectRoot>/.rks/state/truncated-review/<storyId>.json`, creating the directory, and
 * overwriting any earlier record for the story. Never throws: `{ ok, path, error? }`.
 */
export function writeTruncatedReviewRecord(projectRoot, storyId, advanceSuppression, range = {}) {
  const p = truncatedReviewRecordPath(projectRoot, storyId);
  if (!p) return { ok: false, path: null, error: "storyId is not a safe file name" };
  try {
    fs.mkdirSync(path.dirname(p), { recursive: true });
    const body = JSON.stringify(buildTruncatedReviewRecord(storyId, advanceSuppression, range), null, 2) + "\n";
    fs.writeFileSync(p + ".tmp", body, "utf8");
    fs.renameSync(p + ".tmp", p);
    return { ok: true, path: path.relative(projectRoot, p) };
  } catch (err) {
    return { ok: false, path: path.relative(projectRoot, p), error: err?.message || String(err) };
  }
}

/**
 * The record for every NON-truncated suppressing reason (backlog.feat.suppression-review-record-all-reasons):
 * ac_not_covered, ac_coverage_uncertain, ac_coverage_not_assessed, block_severity_finding. It is the
 * same file as the truncated record (`truncatedReviewRecordPath`), told apart by its own `status`
 * (REVIEW_RECORD_SUPPRESSED). The criterion text and findings come from the review step, not the
 * suppression outcome, whose key set other tests pin.
 *
 * - notCovered / uncertain: the review step's acCoverage lists, verbatim.
 * - findings: exactly the block-severity findings rule 1 HONOURED for this outcome object, as
 *   `{ category, file, message }`, read from rule 1's own partition, so its length equals the
 *   outcome's `findingCount`; empty when rule 1 honoured nothing. For an outcome object rule 1
 *   did not return (spread, copied or built by hand) the honoured set cannot be known: every
 *   block-severity finding is recorded and `findingsExact: false` is set (fail closed, because
 *   enforcementFiles drives the phase-repair approval requirement).
 * - reviewerReasoning: every `ac_coverage` finding at any severity, as `{ category, file, message }`.
 * - enforcementFiles: the file of every honoured `enforcement_modification` finding.
 */
export function buildSuppressionReviewRecord(storyId, advanceSuppression, reviewStep, { reviewedFrom = null, reviewedTo = null } = {}) {
  const coverage = reviewStep?.acCoverage && typeof reviewStep.acCoverage === "object" ? reviewStep.acCoverage : {};
  const strs = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === "string") : []);
  const all = Array.isArray(reviewStep?.findings) ? reviewStep.findings.filter((f) => f && typeof f === "object") : [];
  const brief = (f) => ({ category: f.category ?? null, file: f.file ?? null, message: f.message ?? null });
  const ruleOneFired = Number.isFinite(advanceSuppression?.findingCount) && advanceSuppression.findingCount > 0;
  const observed =
    ruleOneFired && advanceSuppression && typeof advanceSuppression === "object"
      ? HONOURED_BLOCK_FINDINGS.get(advanceSuppression)
      : undefined;
  const exact = Array.isArray(observed);
  const honoured = !ruleOneFired
    ? []
    : exact
      ? observed.filter((f) => f && typeof f === "object")
      : all.filter((f) => f.severity === "block");
  return {
    status: REVIEW_RECORD_SUPPRESSED,
    storyId,
    reason: advanceSuppression?.reason ?? null,
    notCovered: strs(coverage.notCovered),
    uncertain: strs(coverage.uncertain),
    findings: honoured.map(brief),
    reviewerReasoning: all.filter((f) => f.category === "ac_coverage").map(brief),
    enforcementFiles: [
      ...new Set(honoured.filter((f) => f.category === "enforcement_modification" && typeof f.file === "string").map((f) => f.file)),
    ],
    ...(ruleOneFired && !exact ? { findingsExact: false } : {}),
    reviewedFrom,
    reviewedTo,
  };
}

/**
 * True exactly when a phase-advance suppression outcome is the truncated-diff cause (rule 3a):
 * a non-null object, `suppress` not false, and a `reason` that begins with
 * `ac_coverage_truncated_diff` followed by no word character. So the covered permit
 * `ac_coverage_truncated_diff_covered` is never classed as truncated. Decides on the cause only;
 * it never reads the `partialFiles` measurement field. guardrailsOn uses it to choose between the
 * truncated-review writer and the suppressed-review writer
 * (backlog.fix.guardrails-on-truncated-record-writer-choice).
 */
export function isTruncatedSuppression(advanceSuppression) {
  if (!advanceSuppression || typeof advanceSuppression !== "object") return false;
  if (advanceSuppression.suppress === false) return false;
  const reason = advanceSuppression.reason;
  return typeof reason === "string" && /^ac_coverage_truncated_diff(?![A-Za-z0-9_])/.test(reason);
}

/**
 * Write the record for a non-truncated suppression to `.rks/state/truncated-review/<storyId>.json`,
 * overwriting any earlier record. Called from exactly one place: guardrailsOn's suppressed-advance
 * branch, after the gate-beta clear. NEVER from runOffRailEnforcementGate. Never throws:
 * `{ ok, path, status?, record?, error? }`.
 */
export function writeSuppressionReviewRecord(projectRoot, storyId, advanceSuppression, reviewStep, range = {}) {
  const p = truncatedReviewRecordPath(projectRoot, storyId);
  if (!p) return { ok: false, path: null, error: "storyId is not a safe file name" };
  try {
    const record = buildSuppressionReviewRecord(storyId, advanceSuppression, reviewStep, range);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p + ".tmp", JSON.stringify(record, null, 2) + "\n", "utf8");
    fs.renameSync(p + ".tmp", p);
    return { ok: true, path: path.relative(projectRoot, p), status: record.status, record };
  } catch (err) {
    return { ok: false, path: path.relative(projectRoot, p), error: err?.message || String(err) };
  }
}

/**
 * guardrailsOn's call into the writer, taking the gate result whole so guardrailsOn reads no
 * review findings itself (offrail-block-severity-gate pins that). Returns the writer's result
 * without the record body: the response names the record, the file holds it.
 */
export function writeSuppressionReviewRecordForGate(projectRoot, storyId, advanceSuppression, gateResult, range = {}) {
  const reviewStep = Array.isArray(gateResult?.steps) ? gateResult.steps.find((s) => s && s.step === "review") : undefined;
  const { record, ...named } = writeSuppressionReviewRecord(projectRoot, storyId, advanceSuppression, reviewStep, range);
  return named;
}

/**
 * Record lifecycle at gate beta (ARCH round-2 item 10): when a story's gate-beta review step
 * carries no truncated diffTruncation, any earlier record for the story describes a review this
 * ship superseded, so it is deleted and a later rks_phase_repair takes the no-record path. A
 * truncated review keeps it; the suppression branch overwrites it after the merge. Called from
 * guardrailsOn's handling of the gate-beta result, NOT inside runOffRailEnforcementGate, which
 * tests drive directly against fixture roots. Never throws.
 */
export function clearTruncatedReviewRecordAfterGateBeta(projectRoot, storyId, gateBetaResult) {
  if (!storyId) return { deleted: false };
  const reviewStep = Array.isArray(gateBetaResult?.steps)
    ? gateBetaResult.steps.find((s) => s && s.step === "review")
    : undefined;
  if (reviewStep?.diffTruncation?.truncated === true) return { deleted: false };
  return deleteTruncatedReviewRecord(projectRoot, storyId);
}

export function resolvePhaseAdvanceSuppression(
  reviewStep,
  { advanceOnUnassessedAC = false, blockCategories } = {},
) {
  // 1. Block severity, bound to policy.blockCategories — and first.
  const { honoured, skipped } = partitionBlockSeverityFindings(reviewStep, blockCategories);
  const findingCount = honoured.length;
  if (findingCount > 0) {
    const categories = distinctCategories(honoured);
    // The inherited downgradeReason describes the WHOLE finding set; it is only
    // accurate when rule 1 filtered nothing out of it.
    const inherited = skipped.length === 0 ? reviewStep?.downgradeReason : undefined;
    const reason =
      typeof inherited === "string" && inherited.length > 0
        ? inherited
        : categories.length > 0
          ? `block_severity_finding (${categories.join(", ")})`
          : "block_severity_finding";
    const outcome = { reason, categories, findingCount };
    HONOURED_BLOCK_FINDINGS.set(outcome, honoured);
    return outcome;
  }

  // Rule 1 honoured nothing. Block-severity findings it skipped do not gate the
  // advance, but they are not dropped silently: every non-suppressing exit below
  // carries this notice, which reaches phaseAdvanceNotice and the advance_phase
  // ship step.
  let notHonoured = null;
  if (skipped.length > 0) {
    const skippedCategories = distinctCategories(skipped);
    notHonoured =
      `block_severity_finding_not_honoured (${skipped.length} block-severity finding(s) in ` +
      `[${skippedCategories.length > 0 ? skippedCategories.join(", ") : "uncategorised"}] ` +
      `are not listed in policy blockCategories [${blockCategories.join(", ")}], so they do not ` +
      `gate the phase advance)`;
  }
  const permit = () => (notHonoured ? { reason: notHonoured, suppress: false } : null);

  // 2. A recorded decision to not review. That reason and no other.
  if (reviewStep?.skipped === true && reviewStep?.reason === "policy_disabled") return permit();

  // 3. NOT ASSESSABLE FROM THIS DIFF — the fourth state. Two causes, two decisions.
  //
  // 3a. TRUNCATED (suppresses). The reviewer was shown a byte-truncated diff, so part of
  // the change was never seen by anyone. backlog.fix.offrail-ship-advances-on-truncated-review
  // reverses decision 2P (backlog.fix.ship-review-truncated-diff-absence-findings) for the
  // truncated case only: an unreviewed remainder must not advance the phase silently. This is
  // no longer a permanent block — rks_phase_repair advances a suppressed story on the evidence
  // of its merged trailer commit — so the advance becomes an explicit operator act. The
  // remedy is TRUNCATED_REMEDY, not AC_REMEDY: advanceOnUnassessedAC is read at rule 5, below
  // this return, and by user decision it must not let a truncated review through. The reason
  // still composes the option-C not-honoured notice.
  const coverage = reviewStep?.acCoverage;
  const usable = coverage && typeof coverage === "object" && !Array.isArray(coverage);
  //
  // COVERED PERMIT (backlog.fix.review-ac-coverage-per-criterion). A truncated review that is
  // NOT story-partial (assessable !== false), and whose step carries the runReview signal that
  // every story criterion resolved covered (acCriteriaCoverage.allCovered === true), advances
  // with an ac_coverage_truncated_diff_covered notice. FAIL-CLOSED on the signal: a truncated
  // step without it, or with any other value, suppresses exactly as before.
  if (usable && reviewStep?.diffTruncation?.truncated === true) {
    // What was never reviewed, copied from the server-measured diffTruncation on the review
    // step (the review result's own measurement, never the model's and never re-computed here).
    // backlog.fix.phase-repair-records-unreviewed-remainder. partialFile keeps its meaning (the
    // first cut file); partialFiles lists every cut file, normalized from the multi-call
    // producer's array when present, else the single partialFile, else none.
    const t = reviewStep.diffTruncation;
    const measured = {
      unseenFiles: Array.isArray(t.unseenFiles) ? [...t.unseenFiles] : [],
      partialFile: t.partialFile ? { ...t.partialFile } : null,
      partialFiles: normalizePartialFiles(t),
      originalChars: t.originalChars,
      includedChars: t.includedChars,
    };
    if (coverage.assessable !== false && reviewStep?.acCriteriaCoverage?.allCovered === true) {
      const coveredDiff =
        `ac_coverage_truncated_diff_covered (the diff shown to the reviewer was truncated: ` +
        `${measured.unseenFiles.length} file(s) never reviewed and ${measured.partialFiles.length} file(s) cut, ` +
        `but every acceptance criterion of the story resolved covered across the review)`;
      return {
        reason: notHonoured ? `${coveredDiff}; ${notHonoured}` : coveredDiff,
        suppress: false,
        ...measured,
      };
    }
    const truncatedDiff =
      "ac_coverage_truncated_diff (the diff shown to the reviewer was truncated, so acceptance-criteria coverage could not be assessed from it)";
    return {
      reason: notHonoured ? `${truncatedDiff}; ${notHonoured}` : truncatedDiff,
      remedy: TRUNCATED_REMEDY,
      ...measured,
    };
  }
  // 3b. STORY-PARTIAL (permits — decision 2P, unchanged). The diff under review covers part
  // of the story, so the criteria satisfied by earlier commits could never appear in it. This
  // differs from rule 5 in a way that decides the outcome: a reviewer that produced no
  // evidence can produce some on a re-run, but a partial diff can NEVER widen —
  // `targetBranch: activeSession.headCommit` is fixed. Failing closed here would be a
  // permanent block whose only exit is a manual advance that adjudicates nothing, so this
  // returns a non-suppressing result carrying its reason.
  if (usable && coverage.assessable === false) {
    const partialDiff =
      "ac_coverage_partial_diff (the diff under review spans only part of this story, so acceptance-criteria coverage could not be assessed from it)";
    return {
      reason: notHonoured ? `${partialDiff}; ${notHonoured}` : partialDiff,
      suppress: false,
    };
  }

  // 4. Coverage evidence, when there is any.
  if (usable && coverage.assessed === true) {
    const notCovered = Array.isArray(coverage.notCovered) ? coverage.notCovered : [];
    const uncertain = Array.isArray(coverage.uncertain) ? coverage.uncertain : [];
    const covered = Array.isArray(coverage.covered) ? coverage.covered : [];
    if (notCovered.length > 0) {
      return {
        reason: `ac_not_covered (${notCovered.length} of the story's acceptance criteria are not covered)`,
        remedy: REPAIR_REMEDY,
      };
    }
    if (uncertain.length > 0) {
      return {
        reason: `ac_coverage_uncertain (${uncertain.length} acceptance criteria have unclear coverage)`,
        remedy: REPAIR_REMEDY,
      };
    }
    // Assessed, nothing outstanding, and something was actually examined.
    if (covered.length > 0) return permit();
    // All three empty: falls through to rule 4. Nothing was examined.
  }

  // 5. No usable evidence. Suppress unless the opt-out is set.
  if (advanceOnUnassessedAC === true) return permit();
  return {
    reason:
      "ac_coverage_not_assessed (the review produced no acceptance-criteria evidence, so story completion was never assessed)",
    remedy: AC_REMEDY,
  };
}

/**
 * Session-artifact path prefixes the off-rail auto-ship stages even though they
 * never appear in a story's `targetFiles`.
 *
 * REQUIRED, NOT INCIDENTAL. The ship legitimately writes outside the story scope:
 * `runHookDeploy` rewrites `.routekit/hooks/**` (and the generic template copy of
 * it), the session's own bookkeeping lives under `.rks/`, and the ship advances
 * the story note itself. Scoping the index to `allowedFiles` alone would strand
 * the hook restore/deploy dirty in the worktree and break the hook-deploy commit
 * that tests/integration/guardrails-on-syncs-hooks.test.mjs pins against
 * `git show` — "in the allowlist" is not enough, the deployed hook has to reach
 * the index.
 *
 * Matched as a PREFIX so it covers UNTRACKED as well as modified paths beneath
 * these roots; a freshly deployed hook is untracked the first time it lands.
 *
 * `.rks/` IS ENUMERATED, NOT A BARE PREFIX. It used to be `".rks/"`, which by
 * prefix match admitted `.rks/prompts/**` and `.rks/project.json` — tracked
 * SOURCE — under an allowance whose stated purpose is session bookkeeping. That
 * is how the ship for commit `a9093f0d` declared 5 allowedFiles and committed 9,
 * four of them governor prompts, while reporting `violations: []` and
 * `unstagedOutOfScope: []`: an artifact-admitted path is staged, so it never
 * reaches `unstagedPaths`, and it was filtered out of the reconcile input too, so
 * it appeared in neither report. Only the three files the session itself writes
 * belong here. Anything else under `.rks/` is source and must fall to
 * `unstagedOutOfScope` like any other out-of-scope path.
 */
const SHIP_ARTIFACT_PREFIXES = [
  ".routekit/hooks/",
  ".routekit/hooks-manifest.json",
  SESSION_LOG,
  SCOPE_FILE,
  GUARD_STATE_FILE,
  "templates/generic/.routekit/hooks/",
];

/** Normalize any path to a repo-relative, forward-slash path — git's own shape. */
function toRepoRelative(projectRoot, p) {
  if (!p) return null;
  const rel = path.isAbsolute(p) ? path.relative(projectRoot, p) : p;
  return rel.split(path.sep).join("/");
}

/**
 * Match a path against an `allowedFiles` pattern set.
 *
 * PARITY OBLIGATION — these are exactly `buildScopeReconcileStep`'s semantics
 * (exact equality, or a trailing-`*` prefix wildcard). Staging and reconciliation
 * MUST agree: narrower semantics here would leave a glob-scoped story's own files
 * unstaged, wider semantics would make the audit flag paths staging deliberately
 * included. Duplicated rather than extracted because `buildScopeReconcileStep`'s
 * body is deliberately frozen (its output shape is pinned by three suites).
 *
 * A pattern is never handed to `git add` as a literal pathspec — entries such as
 * `tests/unit/*` are resolved against real worktree paths here first.
 */
function matchesScopePattern(patterns, file) {
  if (!Array.isArray(patterns) || patterns.length === 0) return false;
  return patterns.some((pattern) => {
    if (pattern === file) return true;
    if (typeof pattern === "string" && pattern.endsWith("*")) return file.startsWith(pattern.slice(0, -1));
    return false;
  });
}

/**
 * Read `vcs.contentOnly` from `.rks/project.json` on disk.
 *
 * A content-only child keeps rks-owned paths (hooks, the hooks manifest, the
 * `.rks/` session files) out of the remote it pushes to. Under that flag the
 * off-rail ship must not admit any SHIP_ARTIFACT_PREFIXES entry — only the
 * story note stays ship-owned.
 *
 * Local on purpose (no import from packages/cli), so the off-rail ship honours
 * the flag in any child, including one where it was set by hand.
 *
 * Returns `{ contentOnly, readError }` and never throws:
 *   - `contentOnly` is true ONLY when the file parses and `vcs.contentOnly` is
 *     the literal boolean `true`.
 *   - `readError` is null when the file is absent (ENOENT — a genuine absence,
 *     not a failure) or parses. It is a non-empty string naming the file and the
 *     underlying error when the file exists but cannot be read or parsed, so the
 *     caller can REPORT the degradation instead of it reading as an observed
 *     `false`.
 *
 * @param {string} projectRoot
 * @returns {{contentOnly: boolean, readError: string|null}}
 */
export function readContentOnlyFlag(projectRoot) {
  try {
    const file = path.join(projectRoot, ".rks", "project.json");
    let raw;
    try {
      raw = fs.readFileSync(file, "utf8");
    } catch (err) {
      if (err?.code === "ENOENT") return { contentOnly: false, readError: null };
      return {
        contentOnly: false,
        readError: `.rks/project.json could not be read: ${err?.message ?? String(err)}`,
      };
    }
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      return {
        contentOnly: false,
        readError: `.rks/project.json could not be parsed: ${err?.message ?? String(err)}`,
      };
    }
    return { contentOnly: parsed?.vcs?.contentOnly === true, readError: null };
  } catch (err) {
    return {
      contentOnly: false,
      readError: `.rks/project.json could not be read: ${err?.message ?? String(err)}`,
    };
  }
}

/**
 * True when a path is a session artifact the ship owns regardless of story scope.
 *
 * Under `contentOnly` (vcs.contentOnly in .rks/project.json) ONLY the story note
 * is ship-owned: no SHIP_ARTIFACT_PREFIXES entry is admitted, so a dirty
 * rks-owned path is left unstaged and a committed one is a violation.
 */
function isShipArtifactPath(file, noteRel = null, contentOnly = false) {
  if (noteRel && file === noteRel) return true;
  if (contentOnly === true) return false;
  return SHIP_ARTIFACT_PREFIXES.some((prefix) => file === prefix || file.startsWith(prefix));
}

/**
 * THE admission rule — the single predicate for "this ship may carry this path".
 *
 * PARITY OBLIGATION, now discharged by construction rather than by comment.
 * Staging (buildShipScope) and reconciliation (the gate's manifest partition)
 * MUST agree on what is in scope. They used to be two expressions that happened
 * to match; a divergence would either strand a story's own files unstaged or make
 * the audit flag paths staging deliberately included. One function, two callers.
 */
function isShipAdmissiblePath(file, allowedFiles, noteRel = null, contentOnly = false) {
  return isShipArtifactPath(file, noteRel, contentOnly) || matchesScopePattern(allowedFiles, file);
}

/**
 * Read the ACTUAL file manifest of a commit that exists.
 *
 * This is the evidence the scope reconcile was missing. Reconciling against the
 * staging-time intent set can only ever confirm the intent; reconciling against
 * `git diff-tree` observes what the ship really produced.
 *
 * Reads the exit STATUS, not just stdout: a non-zero exit with empty stdout would
 * otherwise be indistinguishable from a commit that legitimately touched nothing,
 * which is the same silence this whole area keeps producing. Carries the same
 * explicit `timeout` the other spawns in this file use.
 *
 * EXPORTED so the failure path can be DRIVEN rather than hand-built. An assertion
 * on a literal `{ error: ... }` object proves only that buildScopeReconcileStep
 * reshapes it; it cannot prove a real `git diff-tree` failure produces that shape
 * in the first place. A bogus SHA against a real repo does.
 *
 * @returns {{paths: string[]}|{error: string}} never both, never throws
 */
export function readCommitManifest(projectRoot, commitId) {
  // `--root` IS LOAD-BEARING, not decoration. Without it `git diff-tree` prints
  // NOTHING for a commit with no parent — it has nothing to diff against — and
  // exits 0. An initial commit would therefore have produced an empty manifest
  // that reconciled to `ok: true, violations: [], inScopeCount: 0`: a false clean,
  // which is precisely the defect this function exists to close, reintroduced at
  // its own source. A positive control on a real repo caught it.
  //
  // KNOWN LIMIT, stated rather than hidden: `diff-tree` is likewise silent for a
  // MERGE commit without `-m`/`--cc`. The ship only ever passes its own
  // single-parent work commit (created at the `commit` shipStep, before any
  // merge), so that case is unreachable from here — but a future caller passing a
  // merge SHA would get an empty manifest, not an error.
  const run = spawnSync("git", ["diff-tree", "--no-commit-id", "--name-only", "-r", "--root", commitId], {
    cwd: projectRoot,
    encoding: "utf8",
    timeout: 60_000,
  });
  if (run.error) return { error: run.error.message };
  if (run.status !== 0) {
    return { error: (run.stderr || "").trim() || `git diff-tree exited ${run.status}` };
  }
  return { paths: (run.stdout || "").split("\n").map((l) => l.trim()).filter(Boolean) };
}

/**
 * The file manifest of a commit RANGE, `<fromCommit>..<toCommit>` (backlog.feat.off-rail-halted-ship-resume,
 * Solution 4). A resumed ship reconciles every path changed since the recorded session-start commit,
 * not only its own last commit. `-z` keeps unusual names unquoted. Same never-throws contract as
 * readCommitManifest: `{ paths }` or `{ error }`.
 */
function readRangeManifest(projectRoot, fromCommit, toCommit) {
  if (typeof fromCommit !== "string" || !/^[0-9a-f]{40}$/.test(fromCommit)) {
    return { error: `range start is not a 40-hex commit id: ${JSON.stringify(fromCommit)}` };
  }
  if (typeof toCommit !== "string" || !/^[0-9a-f]{7,40}$/.test(toCommit)) {
    return { error: `range end is not a commit id: ${JSON.stringify(toCommit)}` };
  }
  const run = spawnSync("git", ["diff", "--no-renames", "--name-only", "-z", fromCommit, toCommit, "--"], {
    cwd: projectRoot,
    encoding: "utf8",
    timeout: 60_000,
  });
  if (run.error) return { error: run.error.message };
  if (run.status !== 0) {
    return { error: (run.stderr || "").trim() || `git diff exited ${run.status}` };
  }
  return { paths: (run.stdout || "").split("\0").filter(Boolean) };
}

/**
 * Partition a real commit manifest into the three sets the ship must account for.
 *
 * EXHAUSTIVE AND DISJOINT by construction — every manifest path lands in exactly
 * one bucket, so no committed path can be invisible in every report. That was the
 * defect: an artifact-admitted path was staged (so absent from `unstagedPaths`)
 * AND filtered out of the reconcile input (so absent from `violations`).
 *
 *   inScope     — matches allowedFiles. The announced scope.
 *   admitted    — outside allowedFiles but owned by the ship (hook deploy, session
 *                 bookkeeping, the story note). Legitimate, but must be NAMED.
 *   violations  — outside allowedFiles and not owned by the ship. The real thing
 *                 `violations` was always supposed to mean.
 */
function partitionCommitManifest(paths, allowedFiles, noteRel = null, contentOnly = false) {
  const inScope = [];
  const admitted = [];
  const violations = [];
  for (const p of paths) {
    if (matchesScopePattern(allowedFiles, p)) inScope.push(p);
    else if (isShipArtifactPath(p, noteRel, contentOnly)) admitted.push(p);
    else violations.push(p);
  }
  return { inScope, admitted, violations };
}

/**
 * Enumerate every dirty or untracked path as a repo-relative path.
 *
 * `-z` sidesteps git's path quoting (a path with a space or a quote would
 * otherwise come back mangled and stage nothing); `-uall` lists files inside
 * untracked directories individually, so an untracked hook deploy is addressable
 * by name rather than only by its parent directory.
 */
function listWorktreePaths(projectRoot) {
  // backlog.fix.offrail-ship-approved-block-check-reads-quoted-paths: no optional locks. guardrailsReviewPreview
  // reads this listing too, and a `git status` that takes optional locks refreshes stale stat entries and writes
  // .git/index back, which a read-only preview must never do. The listing and its output are unchanged.
  const run = spawnSync("git", ["status", "--porcelain", "-z", "-uall"], {
    env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
    cwd: projectRoot,
    encoding: "utf8",
    timeout: 60_000,
  });
  if (run.error) return { paths: [], error: run.error.message };
  if (run.status !== 0) {
    const how = run.signal ? `was killed by ${run.signal}` : `exited ${run.status}`;
    return { paths: [], error: (run.stderr || "").trim() || `git status --porcelain ${how}` };
  }
  const records = (run.stdout || "").split("\0");
  const paths = [];
  for (let i = 0; i < records.length; i++) {
    const rec = records[i];
    if (!rec || rec.length < 4) continue;
    paths.push(rec.slice(3));
    // A rename/copy record carries its ORIGINAL path as the NEXT NUL-delimited
    // field. Stage both halves or the rename is split across the boundary.
    if (rec[0] === "R" || rec[0] === "C") {
      const from = records[i + 1];
      i += 1;
      if (from) paths.push(from);
    }
  }
  return { paths };
}

/**
 * Partition the worktree into what this off-rail session may stage and what it
 * must leave alone.
 *
 * The ship scope is the session's `allowedFiles` UNION the session-artifact
 * allowlist above. Out-of-scope paths are returned rather than dropped, because
 * the caller has to enumerate every one of them — silence is the failure mode
 * this whole area keeps producing.
 *
 * `scoped: false` is returned for two distinct reasons, and the caller must tell
 * them apart:
 *   - `no_scope`  — the session has no `allowedFiles` (scope file missing, unreadable or
 *     empty). Nothing may be staged: guardrailsOn halts with `haltReason: 'no_scope'`
 *     and never sweeps the whole worktree (backlog.feat.offrail-scope-enforced-both-ends).
 *   - `enumeration_failed` — git could not describe the worktree (`error` says
 *     why). Nothing may be staged: sweeping everything would commit and push files
 *     the session does not own, so guardrailsOn refuses to ship
 *     (backlog.fix.offrail-ship-stops-when-git-status-fails).
 *
 * `contentOnly` narrows the session-artifact allowlist to the story note alone
 * (see isShipArtifactPath). It does not change the `no_scope` result.
 *
 * @param {{projectRoot: string, allowedFiles?: string[]|null, notePath?: string|null, contentOnly?: boolean}} args
 * @returns {{scoped: boolean, reason?: string, error?: string, stagePaths: string[], unstagedPaths: string[]}}
 */
/**
 * Drop staged deletions from the untracked stage set before the plain `git add`.
 *
 * After `git mv a b` or `git rm a`, `a` is in neither the index nor the worktree:
 * `git ls-files` does not list it, so the scoped stage block classifies it as
 * untracked, and a plain `git add -- a` dies with "pathspec did not match any
 * files" (backlog.fix.offrail-ship-staged-deletion-pathspec). Its deletion is
 * already staged, so it needs no staging at all.
 *
 * A path is dropped only when BOTH hold:
 *   - it is listed in `stagedDeletionsZ` (raw stdout of
 *     `git diff --cached --no-renames --name-only --diff-filter=D -z`); and
 *   - `existsInWorktree(p)` is false.
 * A staged deletion re-created on disk (`git rm p` then a new `p`) is retained,
 * so the plain add stages the new content. A never-tracked missing path is not
 * listed, so it is retained and git still fails loudly naming it.
 *
 * Pure: no I/O. The predicate is called only for listed paths. Input order is
 * preserved and no path outside `paths` is ever returned.
 *
 * @param {string[]} paths
 * @param {string} stagedDeletionsZ
 * @param {(p: string) => boolean} existsInWorktree
 * @returns {string[]}
 */
export function excludeStagedDeletions(paths, stagedDeletionsZ, existsInWorktree) {
  const staged = new Set(String(stagedDeletionsZ || "").split("\0").filter(Boolean));
  return paths.filter((p) => !(staged.has(p) && !existsInWorktree(p)));
}

export function buildShipScope({ projectRoot, allowedFiles = null, notePath = null, contentOnly = false } = {}) {
  if (!Array.isArray(allowedFiles) || allowedFiles.length === 0) {
    return { scoped: false, reason: "no_scope", stagePaths: [], unstagedPaths: [] };
  }
  const listed = listWorktreePaths(projectRoot);
  if (listed.error) {
    return { scoped: false, reason: "enumeration_failed", error: listed.error, stagePaths: [], unstagedPaths: [] };
  }
  const noteRel = toRepoRelative(projectRoot, notePath);
  const stagePaths = [];
  const unstagedPaths = [];
  for (const p of new Set(listed.paths)) {
    if (isShipAdmissiblePath(p, allowedFiles, noteRel, contentOnly)) stagePaths.push(p);
    else unstagedPaths.push(p);
  }
  return { scoped: true, stagePaths, unstagedPaths };
}

/**
 * The step-failure rule, mirrored from `reduceShipOk` in story-ship.mjs:
 * `ok === false` is a failure, and a step that merely OMITS `ok` (the
 * `{ step, skipped: true, reason }` shape the gate pushes for a suppressed
 * advance_phase) is a legitimate skip, not a failure. Deliberately NOT
 * `every(s => s.ok === true)` — that predicate treats every skip as a failure.
 *
 * Returns the names of the failed steps, in the order they were recorded, so a
 * caller never has to walk shipSteps to find out what degraded. A missing or
 * non-array shipSteps yields an empty list rather than throwing.
 */
function collectFailedShipSteps(response) {
  const steps = response?.shipSteps;
  if (!Array.isArray(steps)) return [];
  const failed = [];
  for (const step of steps) {
    if (!step || typeof step !== "object") continue;
    if (step.ok === false) { failed.push(step.step); continue; }
    // THE ONE EXCEPTION to the omits-`ok`-is-a-skip rule above.
    //
    // An unevaluated scope_reconcile step omits `ok` so it cannot trip the
    // scope_violation halt (see buildScopeReconcileStep). That is correct for the
    // halt, and wrong for the outcome: without this rule a ship whose containment
    // could not be observed would resolve to a clean `shipped`, which is the very
    // report-without-evidence this story exists to close, reintroduced one field
    // over.
    //
    // Only `manifest_unreadable` counts. `no_commit` is gate alpha, where no
    // commit exists to make a containment claim ABOUT — nothing was falsified,
    // and that path already reports its own outcome through the empty-index
    // early return.
    if (
      step.step === "scope_reconcile"
      && step.evaluated === false
      && step.reason === "manifest_unreadable"
    ) {
      failed.push(step.step);
    }
  }
  return failed;
}

/**
 * Classify what actually happened to the auto-ship, as one required field.
 *
 * `ok` deliberately does NOT mean "the ship succeeded" — it scopes the
 * guardrails-restore operation (hooks restored, session ended, scope file
 * removed), all of which genuinely succeed even when a ship throws. That left
 * no field meaning "did the ship work", so a crash, a policy halt and a no-op
 * were indistinguishable: all three returned ok:true with autoShipped:false.
 * A real CI failure surfaced as `expected [] to have a length of 1` because of
 * it.
 *
 * Derived rather than hand-set at each exit, so a new exit cannot forget it.
 * Order matters: an error outranks a halt, a halt outranks a completed ship.
 *
 *   failed               — threw, or a git operation reported failure
 *   halted               — the enforcement gate stopped it on purpose; work preserved
 *   shipped              — merged and pushed, every step clean
 *   shipped_with_failures — merged and pushed, but at least one step reported ok:false
 *   nothing_to_ship      — nothing staged and nothing unpushed
 *   skipped              — the caller suppressed the auto-ship
 *
 * `shipped_with_failures` is deliberately NOT `failed`. `failed` is the
 * shipError outcome and means the integration did not land, which sends
 * recovery down a path that would try to redo a merge that already happened.
 * A failed `delete-branch`, `cycle_complete`, `advance_phase` or `ship-note`
 * step leaves a landed merge plus something a human still has to finish.
 * Continuing after those failures is correct and unchanged by this — the
 * defect was that continuing was indistinguishable from succeeding.
 */

export function resolveShipOutcome(response) {
  if (!response || typeof response !== "object") return "skipped";
  if (response.shipError) return "failed";
  if (response.haltReason) return "halted";
  if (response.autoShipSuppressed) return "skipped";
  if (response.autoShipped === true) {
    // The ONLY branch the step reduction touches: everything above still
    // outranks it, so a shipError, a halt or a suppressed auto-ship resolves
    // exactly as it did before, failed steps or not.
    return collectFailedShipSteps(response).length > 0
      ? "shipped_with_failures"
      : "shipped";
  }
  if (response.autoShipped === false) return "nothing_to_ship";
  return "skipped";
}

/**
 * Stamp the derived outcome onto a response immediately before returning it.
 *
 * ALSO the single site that names the failed steps. resolveShipOutcome stays a
 * pure, non-mutating read of the response — its unit suite exercises it over
 * hand-built and deep-frozen objects, so stamping inside it would throw — which
 * is why the naming lives here and not there.
 *
 * The key is deliberately NOT `autoShipSuppressed`: that name ranks ABOVE
 * `autoShipped` in resolveShipOutcome's precedence chain, so reusing it would
 * report a merge that actually landed as "skipped".
 *
 * Stamped only when something actually failed. An absent key means "no failed
 * steps"; it is never an empty array a reader has to distinguish from silence.
 */
/**
 * The project kind at the session's starting commit (AC50, ship review D1): a session cannot skip the
 * child section lock by creating packages/mcp-rks/package.json. "routekit" only when the project is a
 * routekit copy now AND that marker is in the tree at headCommit; any read failure counts as "child".
 */
export function sessionStartProjectKind(projectRoot, headCommit) {
  try {
    if (classifyProject(projectRoot) !== "routekit") return "child";
    return readFileAtCommit(projectRoot, headCommit, "packages/mcp-rks/package.json") === null ? "child" : "routekit";
  } catch {
    return "child";
  }
}

export function finalizeShipOutcome(response) {
  response.shipOutcome = resolveShipOutcome(response);
  const failedSteps = collectFailedShipSteps(response);
  if (failedSteps.length > 0) response.failedShipSteps = failedSteps;
  return response;
}

// backlog.feat.mcp-tool-response-summary-default — summary contract for the
// rks_guardrails_on MCP response. Both helpers are pure: neither mutates its input.
function isScalarValue(v) {
  return typeof v === "string" || typeof v === "number" || typeof v === "boolean";
}

function scalarKeysOnly(obj) {
  const out = {};
  if (!obj || typeof obj !== "object") return out;
  for (const [k, v] of Object.entries(obj)) if (isScalarValue(v)) out[k] = v;
  return out;
}

function summarizeShipStep(step) {
  if (!step || typeof step !== "object") return step;
  const out = scalarKeysOnly(step);
  if (step.step === "review") {
    if (step.acCoverage && typeof step.acCoverage === "object") {
      const notCovered = step.acCoverage.notCovered;
      out.acNotCoveredCount = Array.isArray(notCovered) ? notCovered.length : 0;
    }
    if (step.diffTruncation && typeof step.diffTruncation === "object") {
      const unseen = step.diffTruncation.unseenFiles;
      out.unseenFileCount = Array.isArray(unseen) ? unseen.length : 0;
    }
  }
  return out;
}

/**
 * Summary form of an rks_guardrails_on response: every top-level key is kept
 * verbatim except changedFiles/newFiles (counts), hookDeploy/fullSuiteGate
 * (scalar top-level keys), artifactAdmissions (count) and shipSteps (same
 * order, each step reduced to its scalar keys).
 */
export function summarizeGuardrailsOnResponse(payload) {
  if (!payload || typeof payload !== "object") return payload;
  const out = {};
  for (const [k, v] of Object.entries(payload)) {
    switch (k) {
      case "changedFiles":
        out.changedFileCount = Array.isArray(v) ? v.length : 0;
        break;
      case "newFiles":
        out.newFileCount = Array.isArray(v) ? v.length : 0;
        break;
      case "hookDeploy":
      case "fullSuiteGate":
        out[k] = v && typeof v === "object" ? scalarKeysOnly(v) : v;
        break;
      case "artifactAdmissions":
        out.artifactAdmissionCount = Array.isArray(v) ? v.length : 0;
        break;
      case "shipSteps":
        out.shipSteps = Array.isArray(v) ? v.map(summarizeShipStep) : v;
        break;
      default:
        out[k] = v;
    }
  }
  return out;
}

/**
 * Responses that must be returned in full inline: anything not ok, any failed,
 * halted or shipped_with_failures outcome, and a rejected coAuthor.
 */
export function guardrailsOnMustInline(payload) {
  if (!payload || typeof payload !== "object") return true;
  if (payload.ok !== true) return true;
  if (["failed", "halted", "shipped_with_failures"].includes(payload.shipOutcome)) return true;
  return payload.coAuthorRejected === true;
}

/**
 * The off-rail auto-ship enforcement gate. ONE helper, TWO call sites.
 *
 * Before this existed the auto-ship block had no enforcement layer of any kind:
 * no code review, and no re-check of the session's write scope. It is invoked at
 * both pre-integration points so no committing or pushing exit can escape it —
 * gate alpha covers the empty-index path (work committed mid-session, then pushed
 * directly), gate beta covers the main commit → merge → push → note path.
 *
 * Never throws. A reviewer that errors becomes an `unavailable` verdict; a review
 * that was deliberately not asked becomes a `skipped` step, which is NOT a halt
 * under any posture — a reviewer nobody called is not a reviewer that failed.
 *
 * The policy is loaded HERE, with the off-rail projectRoot, rather than relying on
 * runReview's own registry lookup (review.mjs resolves projectRoot from
 * loadContext(projectId), which cannot see a fixture root and throws for an
 * unregistered id).
 */
// Exported for tests only (backlog.fix.offrail-ship-advances-on-truncated-review): the
// truncated-review witness drives the real gate rather than re-implementing its narrowing.
export async function runOffRailEnforcementGate({
  projectRoot,
  projectId,
  activeSession,
  changedFiles,
  allowedFiles,
  gate,
  override,
  // The commit to reconcile AGAINST. Null at gate alpha, where the index is empty
  // and this ship produced no commit — that call site gets the `no_commit`
  // unevaluated step rather than a reconcile of intent against itself.
  commitId = null,
  noteRel = null,
  // vcs.contentOnly, read ONCE per ship by guardrailsOn and passed down, so
  // staging and this reconciliation apply the same admission rule.
  contentOnly = false,
  // The test runner that produces OBSERVED test evidence for the review
  // (backlog.fix.ship-review-ignores-observed-test-results). DEFAULT NONE: with no
  // runner the gate runs no tests and forwards no evidence. Only the gate-beta call
  // site in guardrailsOn passes runProjectTests. A caller-supplied claim is never
  // evidence: no other argument of this gate reaches runReview as testEvidence.
  runner = null,
  // backlog.feat.preship-review-dry-run: OPT-IN, default off. Only guardrailsReviewPreview
  // passes them; gate alpha and gate beta in guardrailsOn pass neither, so a ship review
  // is byte-identical. workingTreeReview reviews headCommit → working tree (scoped to
  // allowedFiles); previewReview tags every runReview event preview: true.
  workingTreeReview = false,
  // The change the preview already built: { diff, changedFiles }. Null for every ship review.
  workingTreeChange = null,
  previewReview = false,
  // backlog.feat.off-rail-halted-ship-resume (Solution 4): a resumed or amended-route ship reconciles
  // the WHOLE range from the recorded session-start commit, so a commit made before the halt is
  // reconciled again. Null (every other ship): the manifest of `commitId` alone, as before.
  reconcileFrom = null,
}) {
  let reviewMod = null;
  try {
    reviewMod = await import("./review.mjs");
  } catch { /* review module unavailable — recorded as a skip, never a halt */ }

  const policy = reviewMod?.loadReviewPolicy ? reviewMod.loadReviewPolicy(projectRoot) : null;
  const posture = resolveOffRailPosture(policy);

  let reviewResult;
  if (!reviewMod) {
    reviewResult = { skipped: true, reason: "review_module_unavailable" };
  } else if (!policy?.enabled) {
    reviewResult = { skipped: true, reason: "policy_disabled" };
  } else if (!projectId || projectId === "unknown") {
    // guardrailsOn's projectId defaults to "unknown"; runReview would throw in
    // loadContext rather than degrade, so do not call it at all.
    reviewResult = { skipped: true, reason: "no_project_context" };
  } else {
    // Gathered only on the path that calls runReview, so a skipped review runs no tests.
    const testEvidence = typeof runner === "function"
      ? await gatherObservedTestEvidence(projectRoot, activeSession?.problemId, runner)
      : null;
    try {
      reviewResult = await reviewMod.runReview({
        projectId,
        problemId: activeSession.problemId,
        branch: activeSession.branch,
        // A commit SHA is a valid ref for getDiff's `${targetBranch}...HEAD`.
        // headCommit is an ancestor of HEAD at both gates, so this reduces to
        // <headCommit>..HEAD — exactly this session's commits, on 2- and
        // 3-branch topologies alike, with no previously-merged history.
        targetBranch: activeSession.headCommit,
        // CONDITIONAL: no observed run, no key.
        ...(testEvidence ? { testEvidence } : {}),
        ...(workingTreeReview === true ? { workingTree: { allowedFiles, ...(workingTreeChange ?? {}) } } : {}),
        ...(previewReview === true ? { preview: true } : {}),
      });
    } catch (err) {
      reviewResult = reviewMod.buildUnavailableReview
        ? reviewMod.buildUnavailableReview({ error: err?.message ?? String(err), cause: "call_failed" })
        : { reviewerUnavailable: true, llmFailed: true, cause: "call_failed", error: err?.message ?? String(err) };
    }
  }

  // Redact HERE — this is the one place with review.mjs already loaded, and
  // buildOffRailReviewStep's caller contract requires it.
  const reviewStep = buildOffRailReviewStep(
    reviewMod?.redactReview ? reviewMod.redactReview(reviewResult) : reviewResult,
  );
  // SCOPE RECONCILE, SOURCED FROM THE COMMIT — not from `changedFiles`.
  //
  // `changedFiles` is the staging-time intent set, already filtered by
  // allowedFiles at the call site. Reconciling it against allowedFiles was a
  // tautology: every non-matching element had been removed before it arrived, so
  // `violations` was `[]` for every scoped session on every input, and the field
  // named an evaluation that never happened. It is still passed, because the
  // no-scope and unevaluated shapes do not need a manifest.
  let scopeStep;
  let artifactAdmissions = [];
  const scoped = Array.isArray(allowedFiles) && allowedFiles.length > 0;
  if (!scoped) {
    scopeStep = buildScopeReconcileStep({ changedFiles, allowedFiles });
  } else if (!commitId) {
    scopeStep = buildScopeReconcileStep({ allowedFiles, unevaluated: { reason: "no_commit" } });
  } else {
    const manifest = reconcileFrom
      ? readRangeManifest(projectRoot, reconcileFrom, commitId)
      : readCommitManifest(projectRoot, commitId);
    if (manifest.error) {
      scopeStep = buildScopeReconcileStep({
        allowedFiles,
        unevaluated: { reason: "manifest_unreadable", error: manifest.error },
      });
    } else {
      const parts = partitionCommitManifest(manifest.paths, allowedFiles, noteRel, contentOnly);
      // Feed the reconcile everything EXCEPT the ship-owned admissions, so
      // `violations` carries exactly the paths nothing authorised — and
      // inScopeCount counts exactly the announced scope. The admissions are not
      // dropped; they are reported separately, which is the whole point.
      scopeStep = buildScopeReconcileStep({
        changedFiles: [...parts.inScope, ...parts.violations],
        allowedFiles,
      });
      artifactAdmissions = parts.admitted;
    }
  }

  const overrideApplied = posture === "block" && Boolean(override?.enabled);
  // THE one halt decision. Both gates inherit it from here; neither call site
  // re-implements it and neither call site scans findings of its own.
  const haltReason = resolveOffRailHalt({ posture, reviewStep, scopeStep, overrideApplied });

  // Bound ONCE here: the return literal reads it twice, and a second call would
  // break the exactly-two-call-sites invariant a withheld guard suite pins.
  const phaseAdvanceOutcome = resolvePhaseAdvanceSuppression(reviewStep, {
    advanceOnUnassessedAC: policy?.advancePhaseOnUnassessedAC === true,
    blockCategories: policy?.blockCategories,
  });

  const reviewNoticeOutcome = buildOffRailReviewNotice(reviewStep);

  const steps = [reviewStep, scopeStep];
  if (overrideApplied) {
    steps.push({
      step: "enforcement_override",
      ok: true,
      gate,
      reason: override.reason,
    });
  }

  return {
    posture,
    steps,
    haltReason,
    haltedAt: haltReason ? gate : null,
    reviewVerdict: reviewStep.skipped ? "skipped" : (reviewStep.verdict ?? null),
    // D-2: a plain statement of whether the change was reviewed. Advisory only.
    reviewed: reviewNoticeOutcome.reviewed,
    reviewNotice: reviewNoticeOutcome.reviewNotice,
    // backlog.feat.ship-review-findings-surfaced AC2: copied onto the response by guardrailsOn.
    reviewFindings: buildOffRailReviewFindings(reviewStep),
    scopeViolations: scopeStep.violations?.length ?? 0,
    // Committed paths the ship owns but the story never declared. Surfaced on the
    // RESPONSE by the caller, never on a shipSteps entry — these are precisely
    // `.routekit/hooks/**` strings, and
    // tests/unit/guardrails-on-hook-sync-ordering.test.mjs asserts no shipSteps
    // entry stringifies to a /hook|sync|drift/i match.
    artifactAdmissions,
    overrideApplied,
    overrideReason: overrideApplied ? override.reason : null,
    // The block-severity signal, surfaced once so BOTH callers inherit it.
    blockFindingCategories: blockSeverityCategories(reviewStep),
    // null, or { reason, remedy? } / { reason, categories, findingCount }.
    // Deliberately NOT named autoShipSuppressed: resolveShipOutcome ranks that
    // key above autoShipped and would reclassify a landed merge as "skipped".
    //
    // A NULL policy fails CLOSED to suppress: `policy` is null when review.mjs
    // could not be loaded at all, which is precisely the reviewer-broken case
    // this gate exists to stop advancing on.
    // NARROWED HERE, NOT AT THE CONSUMER. The consumer branches on truthiness,
    // and both that line and its assignment are pinned as source text by a guard
    // suite this story may not edit. So a non-suppressing outcome is published
    // as null, letting control fall to the existing `else` arm and reach the
    // sole reconcileToIntegrated call untouched.
    //
    // The consequence is worth stating: `response.phaseAdvanceSuppressed` is
    // then absent on a permit STRUCTURALLY — the branch that assigns it is never
    // entered — rather than by a coded exception someone could later delete.
    phaseAdvanceSuppression: phaseAdvanceOutcome?.suppress === false ? null : phaseAdvanceOutcome,
    // The reason survives the narrowing, so a permitted-under-partial-diff
    // advance stays distinguishable from a clean one. Named to carry neither
    // "severity" nor a findings access, because it is READ inside guardrailsOn
    // where a guard forbids both.
    phaseAdvanceNotice: phaseAdvanceOutcome?.suppress === false ? phaseAdvanceOutcome.reason : null,
  };
}

/**
 * Resolve the offRail config mode from project.json contents.
 * Returns one of:
 *   { mode: 'disabled' }                  — projectJson.offRail.enabled === false
 *   { mode: 'configured', roots }         — enabled === true with non-empty roots array
 *   { mode: 'default' }                   — offRail field absent (use RKS_CORE_PATTERNS)
 *   { mode: 'invalid', error }            — malformed config; do not throw
 */
export function resolveOffRailConfig(projectJson) {
  if (projectJson === null || projectJson === undefined) return { mode: 'default' };
  const offRail = projectJson.offRail;
  if (offRail === undefined || offRail === null) return { mode: 'default' };
  if (typeof offRail !== 'object' || Array.isArray(offRail)) {
    return { mode: 'invalid', error: 'offRail must be an object with `enabled` and `roots`' };
  }
  if (typeof offRail.enabled !== 'boolean') {
    return { mode: 'invalid', error: 'offRail.enabled must be a boolean' };
  }
  if (offRail.enabled === false) return { mode: 'disabled' };
  // enabled === true
  if (!Array.isArray(offRail.roots)) {
    return { mode: 'invalid', error: 'offRail.roots must be an array of pattern strings' };
  }
  if (offRail.roots.length === 0) {
    return { mode: 'invalid', error: 'offRail.roots must be a non-empty array' };
  }
  if (offRail.roots.some(r => typeof r !== 'string')) {
    return { mode: 'invalid', error: 'offRail.roots entries must be strings' };
  }
  return { mode: 'configured', roots: offRail.roots };
}

/**
 * Trailing-`*` prefix-wildcard match (e.g. `components/*` matches `components/Foo.tsx`).
 * Consistent with RKS_CORE_PATTERNS `startsWith` semantics.
 */
function matchesOffRailRoot(filePath, pattern) {
  const prefix = pattern.replace(/\/\*$/, '/').replace(/\*$/, '');
  return filePath.startsWith(prefix);
}

/** backlog.fix.offrail-admits-rendered-cursor-hooks-json: the one generated file off-rail admits. */
export const GENERATED_CURSOR_HOOKS_REL = '.cursor/hooks.json';
const CURSOR_HOOKS_GENERATOR_REL = 'scripts/sync-cursor-hooks.mjs';

/** True only when lstat reports a regular file; a directory, any symlink or an lstat error is absent. */
function generatedCursorHooksGeneratorPresent(projectRoot) {
  try {
    return fs.lstatSync(path.join(projectRoot, CURSOR_HOOKS_GENERATOR_REL)).isFile();
  } catch {
    return false;
  }
}

/** The renderer module the gate imports: the shipped rks copy, resolved relative to this module. */
const SHIPPED_CURSOR_HOOKS_RENDERER_URL = new URL("../../../../scripts/sync-cursor-hooks.mjs", import.meta.url);

/**
 * The ship gate's verdict on the worktree .cursor/hooks.json: null when its raw bytes equal a fresh
 * render of the worktree .claude/settings.json seeded from the file at `sessionStartCommit`, else the
 * cause. Every failure (missing file, renderer unavailable or throwing, a non-file status) is a cause.
 *
 * The session start commit is checked first, before any read or import: an absent value, an empty
 * string or a ref name such as HEAD is a cause that names the missing session start commit.
 *
 * The gate renders with the shipped rks renderer, intentionally. The project's own
 * scripts/sync-cursor-hooks.mjs is never imported or executed: rks must not run project-supplied code
 * inside the server. Instead the project generator must be a regular file (lstat; a directory, any
 * symlink or an lstat error is a cause) byte-identical to the shipped renderer, and that byte identity
 * is what binds the render to the generator whose presence admitted .cursor/hooks.json.
 *
 * When the session start commit has no .cursor/hooks.json, readFileAtCommit returns null and the
 * render is seeded with null.
 */
export async function generatedCursorHooksRenderCause(projectRoot, sessionStartCommit) {
  if (typeof sessionStartCommit !== 'string' || !/^[0-9a-f]{7,64}$/i.test(sessionStartCommit)) {
    return `the session start commit is missing or not a commit id (${sessionStartCommit === '' ? 'empty' : String(sessionStartCommit)})`;
  }
  let worktree;
  try {
    worktree = fs.readFileSync(path.join(projectRoot, GENERATED_CURSOR_HOOKS_REL));
  } catch (e) {
    return e?.code === 'ENOENT' ? 'the file is missing' : `the file is unreadable: ${e?.code || e?.message || String(e)}`;
  }
  if (!generatedCursorHooksGeneratorPresent(projectRoot)) {
    return `the generator ${CURSOR_HOOKS_GENERATOR_REL} is missing or not a regular file`;
  }
  try {
    const projectGenerator = fs.readFileSync(path.join(projectRoot, CURSOR_HOOKS_GENERATOR_REL));
    const shipped = fs.readFileSync(SHIPPED_CURSOR_HOOKS_RENDERER_URL);
    if (!projectGenerator.equals(shipped)) {
      return `the generator ${CURSOR_HOOKS_GENERATOR_REL} is not byte-identical to the shipped rks renderer`;
    }
  } catch (e) {
    return `the generator ${CURSOR_HOOKS_GENERATOR_REL} could not be compared with the shipped rks renderer: ${e?.code || e?.message || String(e)}`;
  }
  let renderer;
  try {
    // Dynamic for the same reason as the sync-hooks import: scripts/ is outside this package. Imported
    // through the same URL the byte-identity check read, so the compared file is the executed module.
    renderer = await import(SHIPPED_CURSOR_HOOKS_RENDERER_URL.href);
  } catch (e) {
    return `renderer unavailable: ${e?.message || String(e)}`;
  }
  try {
    const seed = readFileAtCommit(projectRoot, sessionStartCommit, GENERATED_CURSOR_HOOKS_REL);
    const rendered = renderer.renderShellCursorHooks({ repoRoot: projectRoot, seed });
    if (!rendered || rendered.status !== 'rendered' || !Buffer.isBuffer(rendered.bytes)) {
      return `render status ${rendered?.status ?? 'none'}`;
    }
    return rendered.bytes.equals(worktree) ? null : 'the file differs from the render';
  } catch (e) {
    return `render failed: ${e?.message || String(e)}`;
  }
}

function targetFilesMatchRoots(targetFiles, roots) {
  if (!Array.isArray(targetFiles) || targetFiles.length === 0) return true;
  return targetFiles.every(f => roots.some(r => matchesOffRailRoot(f, r)));
}

function getOffRailRootsGuidance(targetFiles, roots) {
  const fileList = targetFiles?.slice(0, 5).map(f => `  - ${f}`).join('\n') || '  (none specified)';
  const rootList = roots.map(r => `  - ${r}`).join('\n');
  return `⛔ Off-rail rejected: targetFiles do not match this project's configured offRail.roots.

## Your Target Files
${fileList}

## Configured offRail.roots (from .rks/project.json)
${rootList}

To allow this scope, either add a matching pattern to offRail.roots in .rks/project.json,
or scope the story to files within the existing roots.`;
}

/**
 * backlog.fix.build-route-conflict-found-before-exec — the off-rail admission rks_guardrails_off
 * enforces, extracted so rks_plan_ready reports the same verdict before planning. One predicate,
 * two callers; guardrailsOff calls it for the project posture (targetFiles null) before its
 * problemId/story gates and for the story paths after them, exactly where the inline checks ran.
 * Reason strings and messages are the ones the inline checks returned.
 *
 * @param {string} projectRoot
 * @param {string[]|null} targetFiles - story targetFile paths; null or [] evaluates posture only
 * @returns {{ admitted: boolean, reason: string|null, refusedTargets: string[], message?: string, guidance?: string, roots?: string[], error?: string }}
 */
export function evaluateOffRailPathAdmission(projectRoot, targetFiles) {
  const files = Array.isArray(targetFiles) ? targetFiles.filter(Boolean) : [];
  // A content-only child never goes off-rail, whatever offRail says (absent, enabled: true, or
  // malformed). Checked before invalid_offrail_config so a malformed offRail cannot mask it.
  if (readContentOnlyFlag(projectRoot).contentOnly === true) {
    return {
      admitted: false,
      reason: 'off_rail_disabled',
      refusedTargets: [...files],
      message: 'off-rail disabled: content-only project (.rks/project.json vcs.contentOnly: true)',
    };
  }
  const offRailConfig = resolveOffRailConfig(loadProjectJson(projectRoot));
  if (offRailConfig.mode === 'disabled') {
    return {
      admitted: false,
      reason: 'off_rail_disabled',
      refusedTargets: [...files],
      message: 'off-rail disabled for this project per .rks/project.json',
    };
  }
  if (offRailConfig.mode === 'invalid') {
    return {
      admitted: false,
      reason: 'invalid_offrail_config',
      refusedTargets: [...files],
      error: offRailConfig.error,
      message: `Invalid offRail config in .rks/project.json: ${offRailConfig.error}`,
    };
  }
  // Without targetFiles the path predicate cannot run; guardrailsOff admits that case today.
  if (files.length === 0) return { admitted: true, reason: null, refusedTargets: [] };
  if (offRailConfig.mode === 'configured') {
    // backlog.fix.offrail-admits-rendered-cursor-hooks-json: the generated file is admitted by exact
    // string equality only, and only while the shell generator is a regular file. guardrailsOn then
    // refuses to ship it unless it is a true render (generated_file_not_rendered).
    const generatorPresent = generatedCursorHooksGeneratorPresent(projectRoot);
    const judged = generatorPresent ? files.filter((f) => f !== GENERATED_CURSOR_HOOKS_REL) : files;
    if (!targetFilesMatchRoots(judged, offRailConfig.roots)) {
      return {
        admitted: false,
        reason: 'non_core_work',
        refusedTargets: judged.filter((f) => !offRailConfig.roots.some((r) => matchesOffRailRoot(f, r))),
        guidance: getOffRailRootsGuidance(files, offRailConfig.roots),
        roots: offRailConfig.roots,
        message: 'targetFiles do not match this project\'s configured offRail.roots.',
      };
    }
    return { admitted: true, reason: null, refusedTargets: [] };
  }
  // mode === 'default' — preserve existing RKS_CORE_PATTERNS behavior (any core target admits).
  if (!isRksCoreWork(files)) {
    return {
      admitted: false,
      reason: 'non_core_work',
      refusedTargets: [...files],
      guidance: getRksNonCoreGuidance(files),
      message: 'This work can be done on-rail with MCP tools. See guidance for alternatives.',
    };
  }
  return { admitted: true, reason: null, refusedTargets: [] };
}

/**
 * Build the deny-list for framework-update tier.
 * Lists project-layer paths that framework writes must not touch.
 */
function buildFrameworkDenyList() {
  return ['notes/', 'CLAUDE.md', '.claude/'];
}

/**
 * Get the routekit-shell root directory.
 * The MCP server lives at packages/mcp-rks/src/server/ within routekit-shell.
 */
function getRoutekitShellRoot() {
  // __dirname equivalent for ESM - go up from server/ to routekit-shell root
  const serverDir = path.dirname(new URL(import.meta.url).pathname);
  // serverDir = .../routekit-shell/packages/mcp-rks/src/server
  // Go up 4 levels to get to routekit-shell root
  return path.resolve(serverDir, '..', '..', '..', '..');
}

/**
 * Check if we're in a child project (not routekit-shell itself)
 */
function isChildProject(projectRoot) {
  const rksRoot = getRoutekitShellRoot();
  return path.resolve(projectRoot) !== path.resolve(rksRoot);
}

/**
 * Check if targetFiles include RKS core files
 */
function isRksCoreWork(targetFiles) {
  if (!targetFiles || targetFiles.length === 0) {
    // No targetFiles = can't determine scope, allow off-rail (assume core)
    return true;
  }
  return targetFiles.some(f => RKS_CORE_PATTERNS.some(p => f.startsWith(p)));
}

/**
 * Get guidance for child project agents
 */
function getChildProjectGuidance() {
  return `⛔ Guardrails-off requests from child projects are not permitted.

## FAQ: Common Issues and Solutions

**Q: I need to read a file but it's blocked?**
A: Use \`rks_rag_query\` to search for content, or \`rks_code_context\` for specific files.

**Q: I need to edit a file but the hook blocks me?**
A: Use the on-rail workflow: \`rks_plan\` → \`rks_exec\` → \`rks_story_ship\`

**Q: I need to create or edit a note?**
A: Use \`dendron_create_note\` or \`dendron_edit_note\`.

**Q: I need to commit changes?**
A: Use \`rks_git_commit\` for commits, \`rks_staging_pr\` for PRs.

**Q: The planner keeps failing?**
A: Check that your story has valid SEARCH/REPLACE blocks and correct targetFiles.

**Q: Tests are failing during exec?**
A: Use \`skipTests: true\` if tests aren't relevant, or fix the test failures first.

## Still Stuck?

If the FAQ doesn't answer your issue, raise a bug with the human:

"I'm blocked on [specific task]. I tried [what you tried]. The FAQ doesn't cover this case.
Can you help me find an MCP tool for this, or should I file a bug for missing tooling?"

The human will either point you to the right tool or escalate to the RKS agent.`;
}

/**
 * Get guidance for RKS agent doing non-core work
 */
function getRksNonCoreGuidance(targetFiles) {
  const fileList = targetFiles?.slice(0, 5).map(f => `  - ${f}`).join('\n') || '  (none specified)';

  return `⚠️ You're requesting off-rail access, but your current work doesn't involve RKS core files.

## Your Target Files
${fileList}

## Core File Patterns (off-rail appropriate)
- \`packages/*\` - MCP server, CLI, design system
- \`.routekit/*\` - Hooks, templates
- \`templates/*\` - Project scaffolding
- \`scripts/mcp/*\`, \`packages/rag/src/*\` - Tooling scripts

## Use MCP tools instead for non-core work:

**For code changes:**
\`rks_plan\` → \`rks_exec\` → \`rks_story_ship\`

**For notes/docs:**
\`dendron_create_note\`, \`dendron_edit_note\`

**For research:**
\`rks_rag_query\`, \`rks_code_context\`

**For git operations:**
\`rks_git_commit\`, \`rks_staging_pr\`, \`rks_story_ship\`

## Still Stuck?

If there's no suitable MCP tool for what you need, raise a bug with the human:

"I need to [specific task] but there's no MCP tool for this. Should I:
1. Go off-rail for this specific task?
2. File a bug for missing tooling?"`;
}

/** The repo's subprocess-timeout floor is 120000 ms; the run gets runProjectTests' own default. */
const OFF_RAIL_TEST_EVIDENCE_TIMEOUT_MS = 300000;
const OFF_RAIL_HEAD_READ_TIMEOUT_MS = 120000;

/** `git rev-parse HEAD` in projectRoot, or null when it cannot be read as a full SHA. */
function readHeadShaForEvidence(projectRoot) {
  try {
    const r = spawnSync("git", ["rev-parse", "HEAD"], {
      cwd: projectRoot,
      encoding: "utf8",
      timeout: OFF_RAIL_HEAD_READ_TIMEOUT_MS,
    });
    if (!r || r.error || r.status !== 0 || r.signal) return null;
    const sha = String(r.stdout || "").trim();
    return /^[0-9a-f]{40}$/.test(sha) ? sha : null;
  } catch {
    return null;
  }
}

/** Where runObservedTests asks runProjectTests to write the vitest JSON report (under .rks/). */
const OBSERVED_TESTS_REPORT_NAME = "offrail-review-test-results.json";

/**
 * Gate beta's runner: run `testPaths` through runProjectTests WITH per-test result
 * collection, and report NUMERIC counts observed from that collection. runProjectTests
 * alone returns a boolean `passed` and no `failed`, which is not evidence; its
 * `testResults` (the vitest JSON report, or pytest's -rA summary) lists every passed and
 * failing test id. Counts are the lengths of those lists — never inferred from the exit
 * code. When the collection is unavailable, the run found no tests, or the run's own
 * verdict disagrees with the collected counts, the result carries NO passed/failed
 * counts, so gatherObservedTestEvidence forwards no evidence.
 * Called exactly as any gate runner: runObservedTests(projectRoot, { testPaths, timeout }).
 * `runTests` is injectable for tests only.
 * backlog.fix.ship-review-ignores-observed-test-results
 */
// Exported for tests only.
// `reportName` (optional, backlog.feat.preship-review-dry-run): the preview passes its own
// report name so it never touches the ship's report file. Default: the ship's name.
export function runObservedTests(projectRoot, { testPaths, timeout, reportName = OBSERVED_TESTS_REPORT_NAME } = {}, { runTests = runProjectTests } = {}) {
  const result = runTests(projectRoot, {
    testPaths,
    timeout,
    collectTestResults: { reportName },
  });
  if (!result || typeof result !== "object" || Array.isArray(result)) return result;
  const base = {
    exitCode: result.exitCode,
    skipped: result.skipped === true,
    summary: result.summary ?? null,
    ...(result.noTestsFound === true ? { noTestsFound: true } : {}),
  };
  if (base.skipped || result.noTestsFound === true) return base;
  const tr = result.testResults;
  if (!tr || typeof tr !== "object" || tr.available !== true || !Array.isArray(tr.passed) || !Array.isArray(tr.failed)) {
    return base;
  }
  const failing = new Set([
    ...(Array.isArray(tr.failing) ? tr.failing : []),
    ...tr.failed,
    ...(Array.isArray(tr.error) ? tr.error : []),
  ]);
  const passed = tr.passed.filter((id) => !failing.has(id)).length;
  const failed = failing.size;
  // The run's own verdict and the collected counts must agree; a disagreement is not evidence.
  // A clean exit with failing ids, or a failing exit with none, is not evidence either way.
  const runSaysPass = result.passed === true && result.exitCode === 0;
  if (runSaysPass !== (failed === 0)) return base;
  // backlog.fix.offrail-review-attributes-test-failures-per-file: attribute outcomes to the
  // requested files. An id belongs to a requested path when it equals it or begins with it plus
  // " > " (the id shape parseVitestJsonReport emits). failingFiles is returned only when EVERY
  // failing id is attributed; seenFiles (the requested files observed in the collected results)
  // only when failingFiles is, and every passed id is attributed too. Requested is not ran.
  const attribution = attributeObservedOutcomes(testPaths, [...failing], tr.passed.filter((id) => !failing.has(id)));
  // backlog.fix.offrail-criteria-decided-from-bound-test-evidence: the collector's raw per-test
  // observations (one per assertion, never de-duplicated), forwarded only when every outcome was
  // attributed to a requested file (seenFiles present) and the collector named its runner.
  const testObservations = Array.isArray(attribution.seenFiles) && Array.isArray(tr.assertions) && typeof tr.runner === "string"
    ? tr.assertions.filter((a) => a && typeof a.id === "string" && typeof a.status === "string").map((a) => ({ id: a.id, status: a.status }))
    : null;
  return { ...base, passed, failed, ...attribution, ...(testObservations ? { testObservations, testRunner: tr.runner } : {}) };
}

/** failingFiles / seenFiles for runObservedTests, in requested order; {} when attribution is incomplete. */
function attributeObservedOutcomes(testPaths, failingIds, passedIds) {
  const requested = [];
  for (const p of Array.isArray(testPaths) ? testPaths : []) {
    if (typeof p !== "string") continue;
    const n = p.trim().replace(/\\/g, "/").replace(/^(\.\/)+/, "");
    if (n !== "" && !requested.includes(n)) requested.push(n);
  }
  const fileOf = (id) => {
    if (typeof id !== "string") return null;
    let best = null;
    for (const p of requested) {
      if ((id === p || id.startsWith(`${p} > `)) && (!best || p.length > best.length)) best = p;
    }
    return best;
  };
  const failingSet = new Set();
  for (const id of failingIds) {
    const file = fileOf(id);
    if (!file) return {};
    failingSet.add(file);
  }
  const failingFiles = requested.filter((p) => failingSet.has(p));
  const seenSet = new Set(failingSet);
  for (const id of passedIds) {
    const file = fileOf(id);
    if (!file) return { failingFiles };
    seenSet.add(file);
  }
  return { failingFiles, seenFiles: requested.filter((p) => seenSet.has(p)) };
}

/**
 * OBSERVED test evidence for the review: run the story's testFiles through `runner`
 * and bind the outcome to HEAD, read immediately before the run. Null — no evidence —
 * when there is no story or no testFiles (the runner is not called), when HEAD cannot
 * be read, when the runner throws, returns a non-object, reports a skipped run, or
 * reports no numeric passed/failed counts or exit code.
 * backlog.fix.ship-review-ignores-observed-test-results (Ruling 2)
 */
async function gatherObservedTestEvidence(projectRoot, problemId, runner) {
  const storyTests = loadStoryTestFiles(projectRoot, problemId) ?? [];
  const testPaths = [...storyTests];
  // backlog.fix.offrail-review-runs-process-requirement-witnesses: a witness the scoped runner
  // cannot execute is not passed to it (one such path would make its config partition select
  // nothing and discard the whole observed run); it is reported as droppedWitnessPaths instead.
  // The story's own testFiles are passed through unfiltered, as before.
  const droppedWitnessPaths = [];
  for (const p of loadStoryExistingTestFiles(projectRoot, problemId)) {
    if (testPaths.includes(p) || droppedWitnessPaths.includes(p)) continue;
    if (isScopedRunnableTestPath(projectRoot, p)) testPaths.push(p);
    else droppedWitnessPaths.push(p);
  }
  if (testPaths.length === 0) return null;
  const sha = readHeadShaForEvidence(projectRoot);
  if (!sha) return null;
  let result;
  try {
    result = await runner(projectRoot, { testPaths: [...testPaths], timeout: OFF_RAIL_TEST_EVIDENCE_TIMEOUT_MS });
  } catch {
    return null;
  }
  if (!result || typeof result !== "object" || Array.isArray(result)) return null;
  if (result.skipped === true) return null;
  const { exitCode, passed, failed } = result;
  if (!Number.isInteger(exitCode) || !Number.isInteger(passed) || !Number.isInteger(failed)) return null;
  const evidence = { sha, exitCode, passed, failed, testPaths: [...testPaths], source: "observed" };
  // backlog.fix.offrail-review-attributes-test-failures-per-file: forwarded only when present.
  if (Array.isArray(result.failingFiles)) evidence.failingFiles = [...result.failingFiles];
  if (Array.isArray(result.seenFiles)) evidence.seenFiles = [...result.seenFiles];
  // backlog.fix.offrail-criteria-decided-from-bound-test-evidence: per-test observations, forwarded
  // only when the runner returned them with its runner name. An element that is not a plain object
  // with a string id and a string status is dropped here, at gather time, so the evidence carries only
  // usable observations (backlog.fix.bound-test-evidence-hardening).
  if (Array.isArray(result.testObservations) && typeof result.testRunner === "string") {
    evidence.testObservations = result.testObservations
      .filter((o) => o !== null && typeof o === "object" && !Array.isArray(o) && typeof o.id === "string" && typeof o.status === "string")
      .map((o) => ({ id: o.id, status: o.status }));
    evidence.testRunner = result.testRunner;
  }
  if (droppedWitnessPaths.length > 0) evidence.droppedWitnessPaths = droppedWitnessPaths;
  return evidence;
}

/**
 * rks_offrail_git_read — governed git reads for the off-rail session. backlog.feat.offrail-git-read-rail
 *
 * The open-session check uses this module's getActiveSession, the same check rks_offrail_run makes
 * (backlog.feat.offrail-command-rail): no open session refuses no_active_offrail_session before the
 * lease is checked. Ownership, the fixed git environment, the config check, the output file and the
 * actions live in shared/offrail-git-read.mjs. Defined BEFORE guardrailsOn and outside the
 * classifyStoryGate-to-guardrailsOff region on purpose (both are pinned by witnesses).
 *
 * `deps` is for tests only: { checkLease, outputCapBytes }. The MCP handler passes none.
 */
export function guardrailsGitRead(projectRoot, { action, outputPath, rev, path: relPath, token = null, leaseRoot = projectRoot } = {}, deps = {}) {
  return offRailGitRead(projectRoot, { action, outputPath, rev, path: relPath }, { token, leaseRoot }, {
    ...deps,
    getActiveSession: () => getActiveSession(projectRoot),
  });
}

/**
 * backlog.feat.offrail-command-rail: the command scope rks_guardrails_off records, read from the story
 * note. Fails closed: a note that cannot be read, or a derivation that throws, is one invalid entry, so
 * the session is refused rather than opened with an unchecked scope.
 */
function readStoryCommandScope(projectRoot, problemId) {
  let parsed;
  try {
    parsed = parseFrontmatter(fs.readFileSync(path.join(resolveNotesDir(projectRoot), `${problemId}.md`), "utf8"));
  } catch (e) {
    return { commands: [], unavailable: [], invalid: [{ entry: null, reason: `the story note could not be read or parsed (${e?.message || String(e)})` }] };
  }
  const storyBody = parsed && typeof parsed.content === "string" ? parsed.content : "";
  try {
    return deriveCommandScope(projectRoot, problemId, { storyBody });
  } catch (e) {
    return { commands: [], unavailable: [], invalid: [{ entry: null, reason: `the command scope could not be derived (${e?.message || String(e)})` }] };
  }
}

/**
 * The invalid_command_scope refusal guardrailsOff returns. Nothing has been opened when it is returned:
 * no hook has moved and no scope file exists. The rks_guardrails_off handler converted the project lease
 * before calling guardrailsOff and rolls that conversion back on this non-ok result.
 */
function invalidCommandScopeRefusal(problemId, entries) {
  const text = entries.map((e) => `${typeof e.entry === "string" ? e.entry : JSON.stringify(e.entry)} (${e.reason})`).join("; ");
  return {
    ok: false,
    blocked: true,
    reason: "invalid_command_scope",
    entries,
    message: `Story ${problemId} cannot open an off-rail session: its command scope is invalid: ${text}. Nothing was opened. `
      + "Amend the story's testFiles or its Off-rail Commands section through PO, re-run QA and ARCH, then retry.",
  };
}

/**
 * rks_offrail_run — run one command the off-rail session's story scope recorded. backlog.feat.offrail-command-rail
 *
 * Checked in order before anything spawns: an open off-rail session (no_active_offrail_session), the
 * caller's token holding the project lease off-rail, a throw counting as not held (not_off_rail_owner),
 * a readable scope file with a commands array and a session digest (no_command_scope), that digest equal
 * to the digest of the file's commands (command_scope_tampered), and the id among the recorded commands
 * (command_not_in_scope). runScopedCommand then runs it: no shell, the server's node binary, a fixed
 * environment with a private HOME, masked and bounded output. Its refusals before the run
 * (test_file_missing, test_file_invalid, program_missing, and invalid_output_path for an outputPath
 * resolveScratchpadOutput refuses) are returned with their reason. When the command has been
 * attempted but its output file cannot be written (invalid_output_path, output_exists, write_failed),
 * no refusal is returned: the run result comes back with ok false and outputWriteError. Defined
 * beside guardrailsGitRead, outside the classifyStoryGate-to-guardrailsOff
 * region on purpose.
 *
 * `deps` is for tests only: { checkLease, spawn, timeout, execPath }. The MCP handler passes none.
 */
export function guardrailsRunCommand(projectRoot, { commandId, outputPath = null, token = null, leaseRoot = projectRoot } = {}, deps = {}) {
  const refuse = (reason, message, extra = {}) => ({ ok: false, reason, message, commandId: commandId ?? null, ...extra });
  let session = null;
  try {
    session = getActiveSession(projectRoot);
  } catch {
    session = null;
  }
  if (!session) {
    return refuse("no_active_offrail_session", "No off-rail session is active. rks_offrail_run runs commands only while guardrails are off (after rks_guardrails_off).");
  }
  const leaseCheck = typeof deps.checkLease === "function" ? deps.checkLease : checkLease;
  let lease = null;
  try {
    lease = token ? leaseCheck({ projectRoot: leaseRoot, token }) : null;
  } catch {
    lease = null;
  }
  if (!lease || lease.status !== "held" || lease.offRail !== true) {
    return refuse("not_off_rail_owner", "This governor token does not hold the project lease off-rail. Only the session that called rks_guardrails_off may use rks_offrail_run.");
  }
  let scope = null;
  try {
    scope = JSON.parse(fs.readFileSync(path.join(projectRoot, SCOPE_FILE), "utf8"));
  } catch {
    scope = null;
  }
  if (!scope || typeof scope !== "object" || !Array.isArray(scope.commands) || typeof session.commandScopeDigest !== "string") {
    return refuse("no_command_scope", `${SCOPE_FILE} is missing, unparseable or records no commands for this session, so no command can run. Re-open the session with rks_guardrails_off on a server that records the command scope.`);
  }
  if (commandScopeDigest(scope.commands) !== session.commandScopeDigest) {
    return refuse("command_scope_tampered", `The commands in ${SCOPE_FILE} differ from those rks_guardrails_off recorded for this session; nothing was run.`);
  }
  const entry = scope.commands.find((c) => c && typeof c === "object" && c.id === commandId);
  if (!entry) {
    return refuse("command_not_in_scope", `${commandId} is not a command this session's story scope recorded; nothing was run. To run it, amend the story's ## Off-rail Commands section through PO, re-run ARCH, then open a new session.`);
  }
  const runOptions = { outputPath: outputPath || null };
  if (typeof deps.spawn === "function") runOptions.spawn = deps.spawn;
  if (Number.isInteger(deps.timeout) && deps.timeout > 0) runOptions.timeout = deps.timeout;
  if (typeof deps.execPath === "string" && deps.execPath) runOptions.execPath = deps.execPath;
  try {
    return runScopedCommand(projectRoot, entry, runOptions);
  } catch (e) {
    // A refusal the rail raised on purpose carries a reason and a message written for the caller, and
    // is relayed. Any other throw is an internal error whose message can hold paths or text no refusal
    // was written to show, so only its class name and error code are reported.
    if (e instanceof CommandScopeError || e instanceof OffRailGitReadError) {
      return refuse(typeof e.reason === "string" && e.reason ? e.reason : "run_failed", e.message, Array.isArray(e.entries) ? { entries: e.entries } : {});
    }
    // The class name and code are read only from an object thrown value: a thrown primitive such as a
    // string reports its wrapper constructor (String), which names no error class, so it is unknown.
    // Both reads sit in one try, because a getter on a thrown object may itself throw.
    let name = "";
    let codeValue = "";
    if (typeof e === "object" && e !== null) {
      try {
        name = typeof e.constructor?.name === "string" ? e.constructor.name : "";
        codeValue = typeof e.code === "string" ? e.code : "";
      } catch {
        name = "";
        codeValue = "";
      }
    }
    const className = /^[A-Za-z]{1,64}$/.test(name) ? name : "unknown";
    const code = /^[A-Z][A-Z0-9_]{0,63}$/.test(codeValue) ? ` (${codeValue})` : "";
    return refuse("run_failed", `rks_offrail_run failed with an internal error: ${className}${code}. Nothing in this response comes from the error's message, and whether the command started is not known from this error.`);
  }
}

/** The preview's OWN observed-test report name (never the ship's). backlog.feat.preship-review-dry-run */
export const PREVIEW_TESTS_REPORT_NAME = "offrail-review-preview-test-results.json";

/** The preview's OWN full-suite gate report name (never the ship's). backlog.fix.review-preview-runs-full-suite-gate */
export const PREVIEW_FULL_SUITE_REPORT_NAME = "offrail-review-preview-full-suite-gate-results.json";

/**
 * backlog.fix.review-preview-runs-full-suite-gate: the preview's finding for a full-suite gate result that applies
 * and blocks, or null when the gate did not apply (not configured, disabled, unreadable project.json) or did not
 * block. Built only from the result's own fields.
 */
export function previewFullSuiteFinding(fullSuite) {
  if (!fullSuite || !fullSuiteGateApplies(fullSuite) || fullSuite.blocked !== true) return null;
  return {
    haltReason: "full_suite_gate",
    reason: fullSuite.reason ?? null,
    newFailures: Array.isArray(fullSuite.newFailures) ? [...fullSuite.newFailures] : [],
  };
}

/**
 * One message sentence for the preview's full-suite gate result; "" when the gate did not apply.
 * haltAhead (ARCH round 1 of story version 2, Item 10, R3): true when the preview reports another block ahead of
 * this gate (an approved-block finding, or a gate review whose result carries a haltReason). guardrailsOn runs its
 * full-suite gate only after the approved-block conformance check and after the gate_alpha / gate_beta review halt
 * check, so with haltAhead the sentence states only what the preview observed and predicts no ship outcome for this
 * gate. With haltAhead false the full-suite result is the preview's halt, and the sentence says when the ship
 * reaches the gate instead of asserting that it will.
 */
export function previewFullSuiteSentence(fullSuite, { haltAhead = false } = {}) {
  if (!fullSuite || !fullSuiteGateApplies(fullSuite)) return "";
  const finding = previewFullSuiteFinding(fullSuite);
  // The run scope is the result's own observed field (scope "paths" or "full"), never a config echo: a whole-suite
  // gate ignores extraTestPaths, so "plus the story's testFiles" is said only for a scoped run.
  const ranOn = fullSuite.scope === "paths"
    ? "its configured testPaths plus the story's testFiles"
    : fullSuite.scope === "full" ? "the whole suite" : "its configured scope";
  const onTree = `the ship's full-suite gate on the working tree (${ranOn})`;
  // Every exit of guardrailsOn that precedes its two runFullSuiteGate calls (a halt, a throw, or a ship that ends
  // with nothing to ship) means the gate is not reached.
  const reaches = " rks_guardrails_on reaches this gate only when no earlier ship stage ends the ship first.";
  // Gate alpha (nothing staged) calls the full-suite gate with projectRoot only, so it passes no extraTestPaths.
  // (This file carries no call-shaped gate text before guardrailsReviewPreview: full-suite-gate-ship-wiring pins it.)
  const alphaScope = fullSuite.scope === "paths"
    ? " When nothing is staged at ship time, rks_guardrails_on runs this gate without the story's testFiles."
    : "";
  const noShipPrediction = " The preview makes no prediction for this gate at ship time, because it reports another block ahead of it.";
  const also = haltAhead ? " Also found:" : "";
  if (!finding) {
    return ` The preview called ${onTree}, which reported ${fullSuite.reason}.`
      + (haltAhead ? "" : " rks_guardrails_on runs that gate again at ship time only if no earlier ship stage ends the ship first.");
  }
  if (fullSuite.ran === true) {
    const failures = finding.newFailures.length > 0
      ? ` New failures: ${finding.newFailures.map((id) => JSON.stringify(id)).join(", ")}.`
      : "";
    if (haltAhead) {
      return `${also} full_suite_gate (${finding.reason}): the preview called ${onTree} and it blocked.${failures}${noShipPrediction}`;
    }
    return ` rks_guardrails_on would halt with full_suite_gate (${finding.reason}) if it reaches this gate with the same result: `
      + `the preview called ${onTree} and it blocked.${failures}${reaches}${alphaScope}`;
  }
  // ran is not true: the gate's runner was never observed running (misconfigured, no_test_runner, no_result,
  // run_threw), so the sentence never says the gate ran or blocked on the working tree.
  const detail = typeof fullSuite.detail === "string" && fullSuite.detail !== "" ? ` (${fullSuite.detail})` : "";
  const failClosed = haltAhead
    ? " A gate that could not run never passes."
    : " The preview blocks because a gate that could not run never passes.";
  const noPrediction = " The preview does not predict what rks_guardrails_on does with this error.";
  if (fullSuite.threwIn === "loadStoryTestFiles") {
    return `${also} The preview could not read the story's testFiles${detail}, so it never called the ship's full-suite gate `
      + `(${finding.reason}).${failClosed}${noPrediction}`;
  }
  if (fullSuite.threwIn === "runFullSuiteGate") {
    return `${also} The ship's full-suite gate threw before returning a result${detail}, so it did not run (${finding.reason}).`
      + `${failClosed}${noPrediction}`;
  }
  if (haltAhead) {
    return `${also} full_suite_gate (${finding.reason}): the ship's full-suite gate did not run${detail}.${failClosed}${noShipPrediction}`;
  }
  return ` rks_guardrails_on would halt with full_suite_gate (${finding.reason}) if it reaches this gate with the same result: `
    + `the ship's full-suite gate did not run${detail}.${failClosed}${reaches}`;
}

// ---------------------------------------------------------------------------------------------------
// backlog.fix.offrail-ship-refuses-create-target-diverging-from-approved-block
//
// A build must not depart from what PO, QA and ARCH approved. Every op "create" target the session changed
// is compared with its approved `### <path>` block, read from the story note AS COMMITTED at the session
// start commit (never the working-tree note, which the session can rewrite). A difference, or an approved
// source that cannot be read, stops the ship and aborts the build. Defined here, before
// guardrailsReviewPreview, so the guardrailsOn-to-end-of-file slice gains only the call site. None of these
// helpers reads an option, an environment variable or a project.json key, so nothing can skip the check.
// ---------------------------------------------------------------------------------------------------

const APPROVED_BLOCK_ABORT_SUFFIX = ".approved-block-abort.patch";

/**
 * backlog.fix.offrail-ship-refuses-edit-target-diverging-from-approved-blocks
 * The story's non-identity SEARCH/REPLACE blocks, as { path, search, replace }. projectRoot is passed as null,
 * so nothing on disk decides attribution. An entry without a string file, search and replace (create, add_after, add_before), or whose
 * SEARCH equals its REPLACE (an anchor), authorizes no change.
 */
function approvedEditBlocks(body, declaredTargets) {
  return extractExplicitEdits(body, null, declaredTargets)
    .filter((e) => e && typeof e.file === "string" && typeof e.search === "string" && typeof e.replace === "string" && e.search !== e.replace)
    .map((e) => ({ path: approvedBlockPlainPath(e.file), search: e.search, replace: e.replace }));
}

/**
 * The divergentFiles entry for one changed edit target, or null when it conforms. Each reason is decided only by
 * the observation it names:
 *   worktree: file_missing (lstat ENOENT, of the target or a parent), worktree_unreadable (any other lstat, open,
 *     fstat or read error; carries error), ancestor_not_directory (a parent is a symlink or not a directory),
 *     not_regular_file (the target is a symlink, a directory or anything but a regular file; never followed),
 *     worktree_changed_during_check (the opened file is not a regular file or not the one lstat saw),
 *     worktree_not_utf8;
 *   base: base_unreadable (no commit id, a git failure, or a listing other than this one path; carries error),
 *     base_absent (git ls-tree lists nothing), base_not_regular_file (an object type other than blob, or a
 *     mode other than 100644 or 100755),
 *     base_not_utf8;
 *   mode_differs (the owner-executable bit differs from the base mode);
 *   blocks: no_approved_edit (no non-identity block), block_contains_replacement_character (U+FFFD, which a lossy
 *     decode of the note also produces), search_empty, search_not_found, search_ambiguous, then content_differs.
 * Both sides are read as bytes and compared as text only when they round-trip through UTF-8, so two different
 * invalid byte sequences never compare equal. The approved text is the base (CRLF turned to LF) with each block
 * applied by slicing, never String.prototype.replace, whose "$" patterns would rewrite the REPLACE
 * text. Only content_differs carries line fields; for every other reason they are null, since no line was compared.
 */
function approvedEditDivergence(projectRoot, approved, target) {
  // An error with an empty message is still an observed error: String(err) names it (Solution item 10), so a
  // base_unreadable or worktree_unreadable entry never carries an empty error.
  const entry = (reason, err) => ({
    path: target, op: "edit", reason, firstDifferingLine: null, approvedLine: null, shippedLine: null,
    ...(err === undefined ? {} : { error: err?.message || String(err) }),
  });
  const exactUtf8 = (bytes) => {
    const text = bytes.toString("utf8");
    return Buffer.from(text, "utf8").equals(bytes) ? text : null;
  };
  const lstat = (abs) => {
    try {
      return { st: fs.lstatSync(abs) };
    } catch (err) {
      return { failed: err?.code === "ENOENT" ? entry("file_missing") : entry("worktree_unreadable", err) };
    }
  };
  const segments = target.split("/");
  for (let i = 1; i < segments.length; i++) {
    const parent = lstat(path.join(projectRoot, ...segments.slice(0, i)));
    if (parent.failed) return parent.failed;
    if (!parent.st.isDirectory()) return entry("ancestor_not_directory");
  }
  const abs = path.join(projectRoot, target);
  const seen = lstat(abs);
  if (seen.failed) return seen.failed;
  if (!seen.st.isFile()) return entry("not_regular_file");
  let opened = null;
  let bytes = null;
  let fd = null;
  try {
    // O_NOFOLLOW: a symlink swapped in after the lstat is refused, never read through. O_NONBLOCK: a FIFO swapped
    // in cannot hang the ship.
    fd = fs.openSync(abs, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
    opened = fs.fstatSync(fd);
    if (opened.isFile() && opened.dev === seen.st.dev && opened.ino === seen.st.ino) bytes = fs.readFileSync(fd);
  } catch (err) {
    return entry("worktree_unreadable", err);
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // The bytes, if any, were already read; a close error changes none of them.
      }
    }
  }
  if (bytes === null) return entry("worktree_changed_during_check");
  const shippedText = exactUtf8(bytes);
  if (shippedText === null) return entry("worktree_not_utf8");
  const commit = approved.commit;
  if (typeof commit !== "string" || !/^[0-9a-f]{7,64}$/i.test(commit)) {
    return entry("base_unreadable", new Error(`the session start commit is not a commit id: ${String(commit)}`));
  }
  let listed;
  try {
    listed = approvedBlockGit(projectRoot, ["ls-tree", "-z", commit, "--", target]).split("\0").filter(Boolean);
  } catch (err) {
    return entry("base_unreadable", err);
  }
  if (listed.length === 0) return entry("base_absent");
  const record = listed.length === 1 ? /^(\d{6}) ([a-z]+) ([0-9a-f]{40,64})\t([\s\S]*)$/.exec(listed[0]) : null;
  if (!record || record[4] !== target) {
    return entry("base_unreadable", new Error(`git ls-tree listed ${JSON.stringify(listed)} for ${target}`));
  }
  if (record[2] !== "blob" || (record[1] !== "100644" && record[1] !== "100755")) return entry("base_not_regular_file");
  let baseBytes;
  try {
    baseBytes = approvedBlockGit(projectRoot, ["cat-file", "blob", record[3]], { raw: true });
  } catch (err) {
    return entry("base_unreadable", err);
  }
  const base = exactUtf8(baseBytes);
  if (base === null) return entry("base_not_utf8");
  if (((opened.mode & 0o100) !== 0) !== (record[1] === "100755")) return entry("mode_differs");
  const blocks = approved.editBlocks.filter((b) => b.path === target);
  if (blocks.length === 0) return entry("no_approved_edit");
  let expected = base.replace(/\r\n/g, "\n");
  for (const block of blocks) {
    if (block.search.includes("\uFFFD") || block.replace.includes("\uFFFD")) return entry("block_contains_replacement_character");
    if (block.search.length === 0) return entry("search_empty");
    const at = expected.indexOf(block.search);
    if (at === -1) return entry("search_not_found");
    if (expected.indexOf(block.search, at + 1) !== -1) return entry("search_ambiguous");
    expected = expected.slice(0, at) + block.replace + expected.slice(at + block.search.length);
  }
  const difference = approvedBlockFirstDifference(approvedBlockText(expected), approvedBlockText(shippedText));
  return difference ? { path: target, op: "edit", reason: "content_differs", ...difference } : null;
}

/**
 * backlog.fix.offrail-ship-refuses-edit-target-diverging-from-approved-blocks
 * How the halt message and the stderr halt line name an edit entry: its reason, and the observed git or
 * file-system error when the entry carries one.
 */
function approvedBlockEditLabel(d) {
  return d.error === undefined ? d.reason : `${d.reason}: ${d.error}`;
}

/**
 * backlog.fix.offrail-ship-refuses-edit-target-diverging-from-approved-blocks (ARCH round 3, Item 10)
 * How the stderr halt line names one divergentFiles entry: a create entry by its path and first differing line, an
 * edit entry with no compared line by its reason (and its observed error), and a content_differs edit entry by its
 * reason and first differing line. So the record outside the response says why each path diverged.
 */
function approvedBlockLogEntry(d) {
  if (d.op !== "edit") return `${d.path} (line ${d.firstDifferingLine})`;
  return d.firstDifferingLine === null
    ? `${d.path} (${approvedBlockEditLabel(d)})`
    : `${d.path} (${d.reason}: line ${d.firstDifferingLine})`;
}

/**
 * What readApprovedCreateBlocks observed for each approvedBlockSource cause. Each sentence states only that
 * observation: a cause whose note was read never says the note could not be read. A cause not named here is
 * stated as unavailable and nothing more.
 */
const APPROVED_BLOCK_SOURCE_OBSERVED = {
  no_story: "the off-rail session names no story, so no story note was read",
  read_failed: "locating or reading the story note at the session start commit failed",
  note_not_tracked: "the story note is not in the tree of the session start commit",
  frontmatter_unparseable: "the story note at the session start commit was read, and its frontmatter did not parse to an object",
  target_files_unreadable: "the story note at the session start commit was read, and its targetFiles is not a list of entries that each carry a non-empty path",
  edit_blocks_unreadable: "the story note at the session start commit was read, and the SEARCH/REPLACE block parser (extractExplicitEdits) threw on it",
};

/** The halt message's statement of an unavailable source: what was observed, then the observed error when there is one. */
export function approvedBlockSourceObserved(source, error) {
  const cause = source?.cause;
  const observed = typeof cause === "string" && Object.hasOwn(APPROVED_BLOCK_SOURCE_OBSERVED, cause)
    ? APPROVED_BLOCK_SOURCE_OBSERVED[cause]
    : "the approved source was not available";
  return typeof error === "string" && error.length > 0 ? `${observed}: ${error}` : observed;
}

/** The stderr halt line's statement of an unavailable source: its cause, then the observed error when there is one. */
export function approvedBlockSourceLabel(source, error) {
  const cause = String(source?.cause);
  return typeof error === "string" && error.length > 0 ? `${cause}: ${error}` : cause;
}

/**
 * backlog.fix.offrail-ship-approved-block-check-reads-quoted-paths: the entries of `paths` that are NOT a plain
 * repo-relative path inside the project: not a non-empty string, containing a NUL, absolute, having an empty, "."
 * or ".." segment, or resolving outside projectRoot. guardrailsOn halts on any of them (approved_block_path_unresolvable)
 * before the approved-block comparison, fail closed. Pure: no I/O.
 */
export function approvedBlockUnresolvablePaths(projectRoot, paths) {
  const root = path.resolve(projectRoot);
  return (Array.isArray(paths) ? paths : []).filter((p) => {
    if (typeof p !== "string" || p.length === 0 || p.includes("\0") || path.isAbsolute(p)) return true;
    if (p.split("/").some((seg) => seg === "" || seg === "." || seg === "..")) return true;
    return !path.resolve(root, p).startsWith(root + path.sep);
  });
}

/** A repo-relative path with any leading "./" removed. */
function approvedBlockPlainPath(p) {
  return typeof p === "string" ? p.replace(/^(?:\.\/)+/, "") : "";
}

/** The only normalisation allowed: CRLF to LF, and any run of trailing newlines counted as one. */
function approvedBlockText(text) {
  return String(text).replace(/\r\n/g, "\n").replace(/\n+$/, "");
}

/** The first differing line (1-based) of two normalised texts, or null when they are equal. */
function approvedBlockFirstDifference(approved, shipped) {
  if (approved === shipped) return null;
  const a = approved.split("\n");
  const b = shipped.split("\n");
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    if (a[i] !== b[i]) return { firstDifferingLine: i + 1, approvedLine: a[i] ?? null, shippedLine: b[i] ?? null };
  }
  return null;
}

/**
 * The key of the ONE approved block that belongs to `target`, or undefined (fail closed: the caller reports
 * approvedLine null). A key equal to the target after "./" removal binds first; when several keys equal it they
 * must hold the same normalised text, or nothing binds. Otherwise the plan-ready create gate's segment-aware
 * predicate (createTargetPathsMatch) binds a key only when it is the only key that matches the target AND the
 * target is the only op "create" target that key matches. Never first-match: two create targets that share a path
 * suffix are each compared with their own block, whatever order the blocks appear in, and an ambiguous key binds
 * to neither.
 */
function approvedBlockKeyFor(blocks, target, createTargets) {
  const keys = [...blocks.keys()];
  const exact = keys.filter((k) => approvedBlockPlainPath(k) === target);
  if (exact.length > 0) {
    const texts = new Set(exact.map((k) => approvedBlockText(blocks.get(k))));
    return texts.size === 1 ? exact[0] : undefined;
  }
  const candidates = keys.filter((k) => createTargetPathsMatch(target, k));
  if (candidates.length !== 1) return undefined;
  const claimants = createTargets.filter((t) => createTargetPathsMatch(t, candidates[0]));
  return claimants.length === 1 ? candidates[0] : undefined;
}

/**
 * Read the story note AS COMMITTED at `headCommit`. Never reads the working-tree note.
 * `error` sits beside `source`, never inside it, so a preview and a ship compare `source` deep-equal.
 */
export function readApprovedCreateBlocks(projectRoot, { problemId, headCommit }) {
  const commit = headCommit ?? null;
  if (typeof problemId !== "string" || problemId.length === 0) {
    return { ok: false, source: { notePath: null, commit, cause: "no_story" } };
  }
  let notePath = null;
  let raw;
  try {
    notePath = toRepoRelative(projectRoot, path.join(resolveNotesDir(projectRoot), `${problemId}.md`));
    raw = readFileAtCommit(projectRoot, commit, notePath);
  } catch (err) {
    // backlog.fix.offrail-ship-refuses-edit-target-diverging-from-approved-blocks: an error with an empty message
    // is still an observed error. approvedBlockSourceError is set only for a non-empty error, so String(err) names it.
    return { ok: false, source: { notePath, commit, cause: "read_failed" }, error: err?.message || String(err) };
  }
  if (raw === null) return { ok: false, source: { notePath, commit, cause: "note_not_tracked" } };
  let parsed;
  try {
    parsed = parseFrontmatter(raw);
  } catch (err) {
    // backlog.fix.offrail-ship-refuses-edit-target-diverging-from-approved-blocks: as read_failed above.
    return { ok: false, source: { notePath, commit, cause: "frontmatter_unparseable" }, error: err?.message || String(err) };
  }
  if (!parsed || typeof parsed !== "object" || !parsed.data || typeof parsed.data !== "object") {
    return { ok: false, source: { notePath, commit, cause: "frontmatter_unparseable" } };
  }
  const targetFiles = parsed.data.targetFiles;
  const readable = Array.isArray(targetFiles)
    && targetFiles.every((t) => t && typeof t === "object" && typeof t.path === "string" && t.path.length > 0);
  if (!readable) return { ok: false, source: { notePath, commit, cause: "target_files_unreadable" } };
  const createTargets = [...new Set(targetFiles.filter((t) => t.op === "create").map((t) => approvedBlockPlainPath(t.path)))];
  const body = typeof parsed.content === "string" ? parsed.content : "";
  const blocks = extractCreateFileBlocks(body, { declaredCreatePaths: createTargets });
  // backlog.fix.offrail-ship-refuses-edit-target-diverging-from-approved-blocks: every target that is neither
  // op "create" nor op "delete" (op "edit", a missing op or any other value) is an edit target, so no op spelling
  // escapes the check. A path that is also a create target is left to the create check.
  const editTargets = [...new Set(targetFiles
    .filter((t) => t.op !== "create" && t.op !== "delete")
    .map((t) => approvedBlockPlainPath(t.path))
    .filter((p) => p.length > 0 && !createTargets.includes(p)))];
  const declaredTargets = [...new Set(targetFiles.flatMap((t) => [t.path, approvedBlockPlainPath(t.path)]))];
  let editBlocks;
  try {
    editBlocks = approvedEditBlocks(body, declaredTargets);
  } catch (err) {
    // An error with an empty message is still an observed error: String(err) names it, so no output drops it.
    return { ok: false, source: { notePath, commit, cause: "edit_blocks_unreadable" }, error: err?.message || String(err) };
  }
  return { ok: true, notePath, commit, createTargets, blocks, editTargets, editBlocks };
}

/**
 * Compare every op "create" target in `changedPaths` with its approved block, and every changed edit target
 * (neither op "create" nor op "delete") through approvedEditDivergence. Read-only. Returns
 *   { ok: true, divergentFiles: [] };
 *   { ok: false, haltReason: "approved_block_divergence", divergentFiles }  (create entries, then edit entries);
 *   { ok: false, haltReason: "approved_block_source_unavailable", approvedBlockSource, approvedBlockSourceError? }.
 * The block is bound through approvedBlockKeyFor (exact first, then a one-to-one segment-aware match), never a
 * strict Map.has and never a first-match lookup.
 */
export function checkApprovedBlockConformance(projectRoot, { problemId, headCommit, changedPaths }) {
  const changed = new Set((Array.isArray(changedPaths) ? changedPaths : []).map(approvedBlockPlainPath).filter(Boolean));
  if (changed.size === 0) return { ok: true, divergentFiles: [] };
  const approved = readApprovedCreateBlocks(projectRoot, { problemId, headCommit });
  if (!approved.ok) {
    return {
      ok: false,
      haltReason: "approved_block_source_unavailable",
      approvedBlockSource: approved.source,
      ...(approved.error ? { approvedBlockSourceError: approved.error } : {}),
    };
  }
  const divergentFiles = [];
  for (const target of approved.createTargets) {
    if (!changed.has(target)) continue;
    let shipped = null;
    try {
      shipped = approvedBlockText(fs.readFileSync(path.join(projectRoot, target), "utf8"));
    } catch {
      shipped = null; // a changed create target missing from the worktree is a difference, never conforming
    }
    const blockKey = approvedBlockKeyFor(approved.blocks, target, approved.createTargets);
    const block = blockKey === undefined ? undefined : approved.blocks.get(blockKey);
    if (typeof block !== "string") {
      divergentFiles.push({ path: target, firstDifferingLine: 1, approvedLine: null, shippedLine: shipped === null ? null : shipped.split("\n")[0] });
      continue;
    }
    const approvedText = approvedBlockText(block);
    if (shipped === null) {
      divergentFiles.push({ path: target, firstDifferingLine: 1, approvedLine: approvedText.split("\n")[0], shippedLine: null });
      continue;
    }
    const difference = approvedBlockFirstDifference(approvedText, shipped);
    if (difference) divergentFiles.push({ path: target, ...difference });
  }
  for (const target of approved.editTargets) {
    if (!changed.has(target)) continue;
    const entry = approvedEditDivergence(projectRoot, approved, target);
    if (entry) divergentFiles.push(entry);
  }
  return divergentFiles.length > 0
    ? { ok: false, haltReason: "approved_block_divergence", divergentFiles }
    : { ok: true, divergentFiles: [] };
}

/**
 * Run git with an argv array (no shell) and an explicit timeout. Throws on a spawn error or a non-zero
 * exit. `raw: true` returns the stdout Buffer unchanged (the abort patch must survive byte-for-byte).
 */
function approvedBlockGit(projectRoot, args, { env = null, raw = false } = {}) {
  const run = spawnSync("git", args, {
    cwd: projectRoot,
    timeout: 60_000,
    maxBuffer: 256 * 1024 * 1024,
    ...(raw ? {} : { encoding: "utf8" }),
    ...(env ? { env } : {}),
  });
  if (run.error) throw new Error(`git ${args[0]} failed: ${run.error.message}`);
  if (run.status !== 0) {
    throw new Error(`git ${args[0]} exited ${run.status}: ${String(run.stderr || "").trim() || "no stderr"}`);
  }
  return raw ? run.stdout : String(run.stdout || "");
}

/** True when `p` was dirty when the session opened: an equal porcelain entry, or inside an untracked-directory entry. */
function approvedBlockIsPreExisting(preExisting, p) {
  return preExisting.some((e) => e === p || (e.endsWith("/") && p.startsWith(e)));
}

/**
 * Restore one path, in the index AND the worktree, to its state at `commit`. A path tracked there gets that
 * content back; a path absent there leaves the index and is deleted, so a pre-staged new file leaves
 * nothing staged. Never git reset --hard, never git clean.
 */
function approvedBlockRestorePath(projectRoot, commit, rel) {
  if (readFileAtCommit(projectRoot, commit, rel) !== null) {
    approvedBlockGit(projectRoot, ["checkout", commit, "--", rel]);
    return;
  }
  approvedBlockGit(projectRoot, ["rm", "--cached", "--quiet", "--ignore-unmatch", "--", rel]);
  fs.rmSync(path.join(projectRoot, rel), { force: true });
}

/**
 * Abort a build whose ship halted on approved_block_divergence or approved_block_source_unavailable.
 *
 * Touches ONLY the session's ship paths (shipScope.stagePaths) that match the session's allowedFiles.
 * Every other path is left exactly as it is: the off-rail session log, the scope file, the guard state
 * file, the hooks and hooks manifest guardrailsOn restored or deployed, and the story note. A ship
 * artifact that allowedFiles happens to match is kept and listed in keptArtifacts; a path already dirty
 * when the session opened is kept and listed in keptPreExisting.
 *
 * In order; every failure before step 4 discards NOTHING:
 *   1. pre_session_state_unknown  the session record does not say which paths were dirty at open.
 *   2. history_unreadable         the start commit is not a commit id, or git diff <start> HEAD failed.
 *      committed_in_session       an in-scope path differs between the start commit and HEAD: the session
 *                                 committed it, so restoring the worktree would not remove it. committedPaths
 *                                 names them; no history is rewritten.
 *   3. patch_write_failed         the patch of the discard set could not be written under
 *                                 .rks/state/offrail-halts/<problemId>/ and read back byte-identical.
 *      patch_incomplete           the patch does not name every discard path (git diff --name-only over the
 *                                 same temporary index); uncapturedPaths names them, nothing is discarded and
 *                                 no patch is written, so no path is ever removed that the patch cannot restore.
 *   4. discard_failed             a restore failed, or a discarded path still shows in git status afterwards;
 *                                 discardedPaths names what was restored before it stopped.
 * ok is true only when every discard path was restored and git status shows none of them.
 *
 * `deps.restorePath` exists only so a test can drive discard_failed; guardrailsOn passes no deps.
 */
export function abortApprovedBlockBuild(projectRoot, { activeSession, stagePaths, allowedFiles, noteRel = null }, deps = {}) {
  const restorePath = deps.restorePath ?? approvedBlockRestorePath;
  const headCommit = activeSession?.headCommit ?? null;
  const base = { ok: false, resetToCommit: headCommit, patchPath: null, discardedPaths: [], keptPreExisting: [], keptArtifacts: [] };

  const recorded = activeSession?.preExistingDirty;
  let preExisting;
  if (Array.isArray(recorded)) preExisting = recorded.filter((p) => typeof p === "string" && p.length > 0);
  else if (activeSession?.dirtyAtStart === false) preExisting = [];
  else {
    return { ...base, cause: "pre_session_state_unknown", error: "The session record does not say which paths were dirty when it opened, so no path can be discarded safely." };
  }

  const keptPreExisting = [];
  const keptArtifacts = [];
  const discardPaths = [];
  for (const p of new Set(Array.isArray(stagePaths) ? stagePaths : [])) {
    if (!matchesScopePattern(allowedFiles, p)) continue;
    if (isShipArtifactPath(p, noteRel, false)) keptArtifacts.push(p);
    else if (approvedBlockIsPreExisting(preExisting, p)) keptPreExisting.push(p);
    else discardPaths.push(p);
  }
  const kept = { keptPreExisting, keptArtifacts };

  if (typeof headCommit !== "string" || !/^[0-9a-f]{7,64}$/i.test(headCommit)) {
    return { ...base, ...kept, cause: "history_unreadable", error: `the session start commit is not a commit id: ${String(headCommit)}` };
  }
  let committedPaths;
  try {
    committedPaths = approvedBlockGit(projectRoot, ["diff", "--no-renames", "--name-only", "-z", headCommit, "HEAD", "--"])
      .split("\0").filter(Boolean).filter((p) => matchesScopePattern(allowedFiles, p));
  } catch (err) {
    return { ...base, ...kept, cause: "history_unreadable", error: err?.message ?? String(err) };
  }
  if (committedPaths.length > 0) {
    return {
      ...base, ...kept, cause: "committed_in_session", committedPaths,
      error: `${committedPaths.length} in-scope path(s) were committed during the session; restoring the worktree would not remove them`,
    };
  }

  if (discardPaths.length === 0) return { ...base, ...kept, ok: true };

  let patchPath = null;
  try {
    const story = typeof activeSession.problemId === "string" && /^[A-Za-z0-9._-]+$/.test(activeSession.problemId)
      ? activeSession.problemId
      : "no-story";
    const dir = path.join(projectRoot, OFFRAIL_HALTS_DIR_REL, story);
    fs.mkdirSync(dir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    // A temporary index: the patch holds tracked changes AND new files, and the real index is never touched.
    const indexFile = path.join(dir, `.${stamp}.abort-index`);
    const env = { ...process.env, GIT_INDEX_FILE: indexFile };
    let patch;
    let captured;
    try {
      approvedBlockGit(projectRoot, ["read-tree", headCommit], { env });
      approvedBlockGit(projectRoot, ["update-index", "--add", "--remove", "--", ...discardPaths], { env });
      // Which discard paths the patch actually holds. No external diff driver and no textconv runs, so the patch
      // carries the real bytes.
      captured = new Set(
        approvedBlockGit(projectRoot, ["diff", "--cached", "--no-ext-diff", "--no-textconv", "--no-renames", "--name-only", "-z", headCommit, "--", ...discardPaths], { env })
          .split("\0").filter(Boolean),
      );
      patch = approvedBlockGit(projectRoot, ["diff", "--cached", "--no-ext-diff", "--no-textconv", "--binary", "--no-renames", headCommit, "--", ...discardPaths], { env, raw: true });
    } finally {
      fs.rmSync(indexFile, { force: true });
    }
    if (!patch || patch.length === 0) throw new Error("the patch of the session's changes is empty");
    // Never discard a path the patch did not capture: it could not be restored from the patch.
    const uncapturedPaths = discardPaths.filter((p) => !captured.has(p));
    if (uncapturedPaths.length > 0) {
      return {
        ...base, ...kept, cause: "patch_incomplete", uncapturedPaths,
        error: `the abort patch does not capture ${uncapturedPaths.join(", ")}; nothing was discarded`,
      };
    }
    const target = path.join(dir, `${stamp}${APPROVED_BLOCK_ABORT_SUFFIX}`);
    fs.writeFileSync(target, patch, { flag: "wx" });
    if (!fs.readFileSync(target).equals(patch)) throw new Error(`${target} did not read back as written`);
    patchPath = toRepoRelative(projectRoot, target);
  } catch (err) {
    return { ...base, ...kept, cause: "patch_write_failed", error: err?.message ?? String(err) };
  }

  const discardedPaths = [];
  for (const p of discardPaths) {
    try {
      restorePath(projectRoot, headCommit, p);
    } catch (err) {
      return { ...base, ...kept, patchPath, discardedPaths, cause: "discard_failed", error: `${p}: ${err?.message ?? String(err)}` };
    }
    discardedPaths.push(p);
  }
  let residue;
  try {
    residue = approvedBlockGit(projectRoot, ["status", "--porcelain", "-z", "-uall", "--ignored", "--", ...discardedPaths]).split("\0").filter(Boolean);
  } catch (err) {
    return { ...base, ...kept, patchPath, discardedPaths, cause: "discard_failed", error: `the discarded paths could not be re-checked: ${err?.message ?? String(err)}` };
  }
  if (residue.length > 0) {
    return { ...base, ...kept, patchPath, discardedPaths, cause: "discard_failed", error: `still changed after the discard: ${residue.map((r) => r.slice(3)).join(", ")}` };
  }
  return { ...base, ...kept, ok: true, patchPath, discardedPaths };
}

/** The halt message. It always names PO, QA and ARCH, and never says the build was aborted unless it was. */
function approvedBlockHaltMessage({ conformance, abort, storyId }) {
  const story = storyId ?? "(none)";
  const why = conformance.haltReason === "approved_block_divergence"
    ? `${conformance.divergentFiles.length} target(s) differ from the approved blocks in story ${story} as committed at the session start: `
      + `${conformance.divergentFiles.map((d) => `${d.path} (${d.firstDifferingLine === null ? approvedBlockEditLabel(d) : `line ${d.firstDifferingLine}`})`).join(", ")}.`
    // backlog.fix.offrail-ship-refuses-edit-target-diverging-from-approved-blocks: the source is stated as what was
    // observed for its cause, with the observed error (approvedBlockSourceObserved), so the message is true for every
    // cause. Only note_not_tracked observed an uncommitted note, so only it is told to commit the note.
    : `the approved source of story ${story} is unavailable (${conformance.approvedBlockSource.cause}): `
      + `${approvedBlockSourceObserved(conformance.approvedBlockSource, conformance.approvedBlockSourceError)}.`
      + `${conformance.approvedBlockSource.cause === "note_not_tracked" ? " The story note must be committed, and the story approved through PO, QA and ARCH, before an off-rail session can ship." : ""}`;
  const route = "The story goes back to PO, then QA and ARCH, and must be re-signed with routekit guard approve when it is a guard story, before it can ship.";
  const kept = [...abort.keptPreExisting, ...abort.keptArtifacts];
  const keptText = kept.length > 0 ? ` Kept in the worktree, not this session's to discard: ${kept.join(", ")}.` : "";
  if (abort.ok === true) {
    const done = abort.discardedPaths.length > 0
      ? `the session's changes to ${abort.discardedPaths.length} path(s) were saved to ${abort.patchPath} and restored to the session start commit ${String(abort.resetToCommit).slice(0, 8)}`
      : "no in-scope path of this session needed discarding";
    return `Off-rail ship halted (${conformance.haltReason}): ${why} The build was aborted: ${done}.${keptText} Nothing was staged, committed, merged or pushed. ${route}`;
  }
  return `Off-rail ship halted (${conformance.haltReason}): ${why} The build was NOT aborted (${abort.cause}: ${abort.error ?? "no detail"})`
    + `${abort.discardedPaths.length > 0 ? `; ${abort.discardedPaths.length} path(s) were restored before it stopped: ${abort.discardedPaths.join(", ")}` : ""}.`
    + `${abort.patchPath ? ` The patch ${abort.patchPath} holds every change it was about to discard.` : ""}`
    + ` Nothing was staged, committed, merged or pushed, and the session's changes are still in the worktree`
    + `${abort.cause === "committed_in_session" ? ` and its commits are still on the branch (${abort.committedPaths.join(", ")})` : ""}.${keptText} ${route}`;
}

/**
 * The stderr line every approved-block halt in guardrailsOn writes. The session log end entry and the
 * guardrails.on event are written before the halt and record neither the halt nor the abort, so without this
 * line a failed or partial abort would leave no record outside the MCP response (R9).
 */
function approvedBlockHaltLogLine({ conformance, abort, storyId }) {
  // backlog.fix.offrail-ship-refuses-edit-target-diverging-from-approved-blocks: each divergent entry is named with
  // what was observed for it (approvedBlockLogEntry), and an unavailable source with its cause and its observed error
  // (approvedBlockSourceLabel), so the record outside the response says why the ship halted.
  const what = conformance.haltReason === "approved_block_divergence"
    ? `divergentFiles: ${conformance.divergentFiles.map(approvedBlockLogEntry).join(", ")}`
    : `approvedBlockSource cause: ${approvedBlockSourceLabel(conformance.approvedBlockSource, conformance.approvedBlockSourceError)}`;
  const outcome = abort.ok === true
    ? "build aborted"
    : `build NOT aborted (abort cause ${abort.cause}: ${abort.error ?? "no detail"})`;
  return `[rks] guardrails_on: off-rail ship halted (${conformance.haltReason}) for story ${storyId ?? "(none)"}; ${what}; ${outcome}; `
    + `discardedPaths: ${abort.discardedPaths.length > 0 ? abort.discardedPaths.join(", ") : "(none)"}; `
    + `patchPath: ${abort.patchPath ?? "(none)"}`
    + `${Array.isArray(abort.committedPaths) ? `; committedPaths: ${abort.committedPaths.join(", ")}` : ""}`
    + `${Array.isArray(abort.uncapturedPaths) ? `; uncapturedPaths: ${abort.uncapturedPaths.join(", ")}` : ""}`;
}

// ---------------------------------------------------------------------------------------------------
// backlog.feat.offrail-apply-approved-blocks
//
// rks_guardrails_apply_blocks writes a story's approved blocks into the worktree of the caller's own off-rail
// session in one call. What it writes comes only from the story note AS COMMITTED at the session start commit
// (readApprovedCreateBlocks, the source the ship's approved-block check reads), never from the working-tree note
// or from a caller argument. It writes only targets in the session's allowedFiles, never a protected path, and
// only onto a file that still equals its blob at the session start commit. It plans every target before it
// writes any, writes nothing when one target is refused, and verifies its writes with
// checkApprovedBlockConformance, rolling every write back when that check does not pass. It stages, commits and
// pushes nothing and changes no scope, lease, hook, phase or story note. Defined before guardrailsReviewPreview,
// so the guardrailsOn-to-end-of-file slice is unchanged.
// ---------------------------------------------------------------------------------------------------

/** Path segments (at any depth) and file names rks_guardrails_apply_blocks never writes, compared lower-case. */
const APPLY_BLOCKS_PROTECTED_SEGMENTS = Object.freeze([".git", ".rks", ".routekit", ".claude"]);
const APPLY_BLOCKS_PROTECTED_NAMES = Object.freeze(["claude.md", ".mcp.json"]);

/**
 * True when rks_guardrails_apply_blocks must never write `target`, whatever the scope says: a protected segment at
 * any depth, a protected file name, or a file name starting with ".env". Case-insensitive. Pure: no I/O. Fail
 * closed: anything but a string is protected.
 */
export function applyBlocksProtectedPath(target) {
  if (typeof target !== "string") return true;
  const segments = target.toLowerCase().split("/");
  const name = segments[segments.length - 1];
  return segments.some((seg) => APPLY_BLOCKS_PROTECTED_SEGMENTS.includes(seg))
    || APPLY_BLOCKS_PROTECTED_NAMES.includes(name)
    || name.startsWith(".env");
}

/** The bytes as text only when they round-trip through UTF-8 exactly, else null. */
function applyBlocksUtf8(bytes) {
  const text = bytes.toString("utf8");
  return Buffer.from(text, "utf8").equals(bytes) ? text : null;
}

/**
 * The worktree state of `target`, never following a symlink: { absent: true } (the target or a parent is missing),
 * { bytes, mode } for a regular file, or { reason, error? } with reason ancestor_not_directory, not_regular_file,
 * worktree_changed_during_check or worktree_unreadable.
 */
function applyBlocksWorktreeState(projectRoot, target) {
  const segments = target.split("/");
  for (let i = 1; i < segments.length; i++) {
    let parent;
    try {
      parent = fs.lstatSync(path.join(projectRoot, ...segments.slice(0, i)));
    } catch (err) {
      if (err?.code === "ENOENT") return { absent: true };
      return { reason: "worktree_unreadable", error: err?.message || String(err) };
    }
    if (!parent.isDirectory()) return { reason: "ancestor_not_directory" };
  }
  const abs = path.join(projectRoot, target);
  let seen;
  try {
    seen = fs.lstatSync(abs);
  } catch (err) {
    if (err?.code === "ENOENT") return { absent: true };
    return { reason: "worktree_unreadable", error: err?.message || String(err) };
  }
  if (!seen.isFile()) return { reason: "not_regular_file" };
  let fd = null;
  try {
    fd = fs.openSync(abs, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
    const opened = fs.fstatSync(fd);
    if (!opened.isFile() || opened.dev !== seen.dev || opened.ino !== seen.ino) return { reason: "worktree_changed_during_check" };
    return { bytes: fs.readFileSync(fd), mode: opened.mode & 0o777 };
  } catch (err) {
    return { reason: "worktree_unreadable", error: err?.message || String(err) };
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch (err) {
        // The bytes, if any, were already read; a close error changes none of them, so the result stands and the error is logged.
        console.warn(`[rks] guardrails_apply_blocks: closing ${target} after reading it failed; the bytes read are unchanged; error: ${err?.message || String(err)}`);
      }
    }
  }
}

/** The blob of `target` at `commit`: { absent: true }, { bytes, mode }, or { reason, error? }. */
function applyBlocksBaseBlob(projectRoot, commit, target) {
  if (typeof commit !== "string" || !/^[0-9a-f]{7,64}$/i.test(commit)) {
    return { reason: "base_unreadable", error: `the session start commit is not a commit id: ${String(commit)}` };
  }
  let listed;
  try {
    listed = approvedBlockGit(projectRoot, ["ls-tree", "-z", commit, "--", target]).split("\0").filter(Boolean);
  } catch (err) {
    return { reason: "base_unreadable", error: err?.message || String(err) };
  }
  if (listed.length === 0) return { absent: true };
  const record = listed.length === 1 ? /^(\d{6}) ([a-z]+) ([0-9a-f]{40,64})\t([\s\S]*)$/.exec(listed[0]) : null;
  if (!record || record[4] !== target) {
    return { reason: "base_unreadable", error: `git ls-tree listed ${JSON.stringify(listed)} for ${target}` };
  }
  if (record[2] !== "blob" || (record[1] !== "100644" && record[1] !== "100755")) return { reason: "base_not_regular_file" };
  try {
    return {
      bytes: approvedBlockGit(projectRoot, ["cat-file", "blob", record[3]], { raw: true }),
      mode: record[1] === "100755" ? 0o755 : 0o644,
    };
  } catch (err) {
    return { reason: "base_unreadable", error: err?.message || String(err) };
  }
}

/**
 * Plan one target. Reads only. Returns { write: { path, op, content, mode, prior } }, { alreadyApplied: true },
 * { skipped: { path, op, reason } } or { refusal: { path, op, reason, error? } }. The edit text is computed as
 * approvedEditDivergence computes the approved text: each block applied in story order by slicing, never
 * String.prototype.replace, whose "$" patterns would rewrite the REPLACE text.
 */
function planApprovedBlockTarget(projectRoot, approved, target, op) {
  const refuse = (reason, error) => ({ refusal: { path: target, op, reason, ...(error === undefined ? {} : { error }) } });
  const worktree = applyBlocksWorktreeState(projectRoot, target);
  if (worktree.reason) return refuse(worktree.reason, worktree.error);
  const base = applyBlocksBaseBlob(projectRoot, approved.commit, target);
  if (base.reason) return refuse(base.reason, base.error);
  if (op === "create") {
    if (!base.absent) return refuse("create_target_exists_at_session_start");
    const key = approvedBlockKeyFor(approved.blocks, target, approved.createTargets);
    const block = key === undefined ? undefined : approved.blocks.get(key);
    if (typeof block !== "string") return refuse("no_approved_block");
    if (block.includes("\uFFFD")) return refuse("block_contains_replacement_character");
    const approvedText = approvedBlockText(block);
    if (worktree.absent) return { write: { path: target, op, content: `${approvedText}\n`, mode: 0o644, prior: null } };
    const current = applyBlocksUtf8(worktree.bytes);
    if (current !== null && approvedBlockText(current) === approvedText) return { alreadyApplied: true };
    return refuse("worktree_differs_from_base");
  }
  if (base.absent) return refuse("base_absent");
  const baseText = applyBlocksUtf8(base.bytes);
  if (baseText === null) return refuse("base_not_utf8");
  if (baseText.includes("\r")) return { skipped: { path: target, op, reason: "base_has_carriage_return" } };
  const blocks = approved.editBlocks.filter((b) => b.path === target);
  if (blocks.length === 0) return refuse("no_approved_edit");
  let expected = baseText;
  for (const block of blocks) {
    if (block.search.includes("\uFFFD") || block.replace.includes("\uFFFD")) return refuse("block_contains_replacement_character");
    if (block.search.length === 0) return refuse("search_empty");
    const at = expected.indexOf(block.search);
    if (at === -1) return refuse("search_not_found");
    if (expected.indexOf(block.search, at + 1) !== -1) return refuse("search_ambiguous");
    expected = expected.slice(0, at) + block.replace + expected.slice(at + block.search.length);
  }
  if (worktree.absent) return refuse("file_missing");
  if (worktree.bytes.equals(base.bytes)) {
    if ((worktree.mode & 0o100) !== (base.mode & 0o100)) return refuse("mode_differs");
    return { write: { path: target, op, content: expected, mode: worktree.mode, prior: worktree.bytes } };
  }
  if (applyBlocksUtf8(worktree.bytes) === expected) return { alreadyApplied: true };
  return refuse("worktree_differs_from_base");
}

/** Undo this call's writes, newest first: prior bytes and mode back, created files and directories removed. */
function applyBlocksRollBack(projectRoot, written, createdDirs) {
  const failures = [];
  for (const p of [...written].reverse()) {
    const abs = path.join(projectRoot, p.path);
    try {
      if (p.prior === null) {
        fs.unlinkSync(abs);
      } else {
        fs.writeFileSync(abs, p.prior);
        fs.chmodSync(abs, p.mode);
      }
    } catch (err) {
      failures.push({ path: p.path, error: err?.message || String(err) });
    }
  }
  for (const rel of [...createdDirs].reverse()) {
    try {
      fs.rmdirSync(path.join(projectRoot, rel));
    } catch (err) {
      failures.push({ path: rel, error: err?.message || String(err) });
    }
  }
  return failures;
}

/** The body of rks_guardrails_apply_blocks; guardrailsApplyBlocks adds the one telemetry event. */
function applyApprovedBlocksInSession(projectRoot, { token, leaseRoot }, deps) {
  const leaseCheck = deps.checkLease ?? checkLease;
  const checkConformance = deps.checkConformance ?? checkApprovedBlockConformance;
  const writeFile = deps.writeFile ?? fs.writeFileSync;
  const activeSession = getActiveSession(projectRoot);
  if (!activeSession || !activeSession.headCommit) {
    return {
      ok: false,
      reason: "no_active_offrail_session",
      written: [],
      message: "No off-rail session is active. rks_guardrails_apply_blocks writes only inside an off-rail session (after rks_guardrails_off). Nothing was written.",
    };
  }
  let lease = null;
  let leaseCheckError = null;
  try {
    lease = token ? leaseCheck({ projectRoot: leaseRoot, token }) : null;
  } catch (err) {
    leaseCheckError = err?.message || String(err);
  }
  if (leaseCheckError !== null) {
    // A throwing lease check observed an error, not non-ownership: refuse, write nothing, and report the error as is.
    console.warn(`[rks] guardrails_apply_blocks: the project lease could not be checked, so ownership of the off-rail session is unknown; error: ${leaseCheckError}`);
    return {
      ok: false,
      reason: "lease_check_failed",
      leaseCheckError,
      written: [],
      message: `The project lease could not be checked (${leaseCheckError}), so it is not known whether this governor token owns the active off-rail session. Nothing was written.`,
    };
  }
  if (!lease || lease.status !== "held" || lease.offRail !== true) {
    return {
      ok: false,
      reason: "not_off_rail_owner",
      written: [],
      message: "This governor token does not hold the project lease off-rail, so it does not own the active off-rail session. Only the session that called rks_guardrails_off may apply its story's blocks. Nothing was written.",
    };
  }
  const problemId = activeSession.problemId ?? null;
  const allowedFiles = readActiveScope(projectRoot)?.allowedFiles;
  if (!Array.isArray(allowedFiles) || allowedFiles.length === 0) {
    return {
      ok: false,
      reason: "no_scope",
      problemId,
      written: [],
      message: "The off-rail session has no readable scope (allowedFiles), so no target can be written. Nothing was written.",
    };
  }
  const approved = readApprovedCreateBlocks(projectRoot, { problemId, headCommit: activeSession.headCommit });
  if (!approved.ok) {
    console.warn(`[rks] guardrails_apply_blocks: approved_block_source_unavailable for story ${problemId ?? "(none)"}: ${approvedBlockSourceObserved(approved.source, approved.error)}; nothing was written`);
    return {
      ok: false,
      reason: "approved_block_source_unavailable",
      problemId,
      approvedBlockSource: approved.source,
      ...(approved.error ? { approvedBlockSourceError: approved.error } : {}),
      written: [],
      message: `The approved blocks could not be read: ${approvedBlockSourceObserved(approved.source, approved.error)}. Nothing was written.`,
    };
  }
  const targets = [
    ...approved.createTargets.map((p) => ({ path: p, op: "create" })),
    ...approved.editTargets.map((p) => ({ path: p, op: "edit" })),
  ];
  if (targets.length === 0) {
    return {
      ok: false,
      reason: "no_approved_targets",
      problemId,
      written: [],
      message: `The story ${problemId} has no op create or edit target at the session start commit. Nothing was written.`,
    };
  }
  const scoped = new Set(allowedFiles.filter((p) => typeof p === "string").map(approvedBlockPlainPath));
  const unresolvable = new Set(approvedBlockUnresolvablePaths(projectRoot, targets.map((t) => t.path)));
  const refusals = [];
  const skipped = [];
  const alreadyApplied = [];
  const planned = [];
  for (const t of targets) {
    if (unresolvable.has(t.path)) {
      refusals.push({ path: t.path, op: t.op, reason: "path_unresolvable" });
      continue;
    }
    if (applyBlocksProtectedPath(t.path)) {
      skipped.push({ path: t.path, op: t.op, reason: "protected_path" });
      continue;
    }
    if (!scoped.has(t.path)) {
      refusals.push({ path: t.path, op: t.op, reason: "not_in_scope" });
      continue;
    }
    const plan = planApprovedBlockTarget(projectRoot, approved, t.path, t.op);
    if (plan.refusal) refusals.push(plan.refusal);
    else if (plan.skipped) skipped.push(plan.skipped);
    else if (plan.alreadyApplied) alreadyApplied.push(t.path);
    else planned.push(plan.write);
  }
  if (refusals.length > 0) {
    const errored = refusals.filter((r) => r.error !== undefined);
    if (errored.length > 0) {
      // A refusal that carries an error observed a failed read, not a story defect: it is returned and logged once.
      console.warn(`[rks] guardrails_apply_blocks: targets_refused for story ${problemId ?? "(none)"}: reading ${errored.length} target(s) failed, so nothing was written: ${errored.map((r) => `${r.path} (${r.reason}: ${r.error})`).join(", ")}`);
    }
    const named = refusals.map((r) => `${r.path} (${r.error === undefined ? r.reason : `${r.reason}: ${r.error}`})`).join(", ");
    return {
      ok: false,
      reason: "targets_refused",
      problemId,
      refusals,
      skipped,
      alreadyApplied,
      written: [],
      message: `${refusals.length} target(s) were refused, so nothing was written: ${named}.`,
    };
  }
  const written = [];
  const createdDirs = [];
  const leftBehind = [];
  let writeFailure = null;
  for (const p of planned) {
    const abs = path.join(projectRoot, p.path);
    const segments = p.path.split("/");
    let tmp = null;
    try {
      for (let i = 1; i < segments.length; i++) {
        const rel = segments.slice(0, i).join("/");
        const dir = path.join(projectRoot, rel);
        if (!fs.existsSync(dir)) {
          fs.mkdirSync(dir);
          createdDirs.push(rel);
        }
      }
      tmp = path.join(path.dirname(abs), `.${path.basename(abs)}.rks-apply-${process.pid}-${Date.now()}.tmp`);
      writeFile(tmp, p.content, { flag: "wx", mode: p.mode });
      fs.chmodSync(tmp, p.mode);
      fs.renameSync(tmp, abs);
      tmp = null;
      written.push(p);
    } catch (err) {
      writeFailure = { path: p.path, error: err?.message || String(err) };
      if (tmp !== null && fs.existsSync(tmp)) {
        try {
          fs.unlinkSync(tmp);
        } catch (unlinkErr) {
          leftBehind.push({ path: toRepoRelative(projectRoot, tmp), error: unlinkErr?.message || String(unlinkErr) });
        }
      }
      break;
    }
  }
  const failed = (reason, extra, what) => {
    const rollbackFailures = applyBlocksRollBack(projectRoot, written, createdDirs);
    const rolledBack = rollbackFailures.length === 0;
    const restored = rolledBack
      ? "Every file and directory this call wrote was restored or removed."
      : `Restoring failed for ${rollbackFailures.map((f) => `${f.path} (${f.error})`).join(", ")}; those paths still hold what this call wrote.`;
    const left = leftBehind.length > 0
      ? ` A temporary file could not be removed: ${leftBehind.map((f) => `${f.path} (${f.error})`).join(", ")}.`
      : "";
    // Exactly one warning per failed call: the reason and its cause, then every path whose rollback failed and every
    // temporary file left behind, each with its error. A clean rollback names no rollback failure.
    const rollbackText = rolledBack
      ? " Every write was rolled back."
      : ` Rollback failed, so these paths still hold what this call wrote: ${rollbackFailures.map((f) => `${f.path} (${f.error})`).join(", ")}.`;
    console.warn(`[rks] guardrails_apply_blocks: ${reason} for story ${problemId ?? "(none)"}: ${what}${rollbackText}${left}`);
    return {
      ok: false,
      reason,
      problemId,
      ...extra,
      skipped,
      alreadyApplied,
      written: rollbackFailures.map((f) => f.path),
      rolledBack,
      rollbackFailures,
      ...(leftBehind.length > 0 ? { leftBehind } : {}),
      message: `${what} ${restored}${left} Nothing was staged, committed or pushed.`,
    };
  };
  if (writeFailure) {
    return failed("write_failed", { writeFailure }, `Writing ${writeFailure.path} failed (${writeFailure.error}).`);
  }
  const checkedPaths = [...written.map((p) => p.path), ...alreadyApplied];
  let conformance;
  try {
    conformance = checkConformance(projectRoot, { problemId, headCommit: activeSession.headCommit, changedPaths: checkedPaths });
  } catch (err) {
    conformance = { ok: false, check: "approved_block_conformance", error: err?.message || String(err) };
  }
  if (!conformance || conformance.ok !== true) {
    const cause = typeof conformance?.error === "string"
      ? `The ship's approved-block check threw (${conformance.error}).`
      : `The ship's approved-block check did not pass on what this call wrote${typeof conformance?.haltReason === "string" ? ` (${conformance.haltReason})` : ""}.`;
    return failed("post_write_conformance_failed", { conformance }, cause);
  }
  const skippedText = skipped.length > 0
    ? ` ${skipped.length} target(s) were skipped and are left to be made directly: ${skipped.map((s) => `${s.path} (${s.reason})`).join(", ")}.`
    : "";
  return {
    ok: true,
    problemId,
    written: written.map((p) => ({ path: p.path, op: p.op })),
    alreadyApplied,
    skipped,
    conformance: { ok: true, checkedPaths },
    message: `Wrote ${written.length} file(s) from the approved blocks of ${problemId} at session start commit ${activeSession.headCommit}; ${alreadyApplied.length} already held their approved content. The ship's approved-block check passed on ${checkedPaths.length} path(s).${skippedText} Nothing was staged, committed or pushed.`,
  };
}

/**
 * rks_guardrails_apply_blocks — apply the off-rail session's story blocks. Ownership comes from the project lease
 * (checkLease at `leaseRoot`), as for rks_guardrails_review_preview. Exactly one guardrails.apply_blocks event per
 * call, also when the body throws: the error is then logged once, recorded as reason "threw", and rethrown unchanged.
 * `deps` is for tests only: { checkLease, checkConformance, writeFile }.
 */
export async function guardrailsApplyBlocks(projectRoot, { projectId = "unknown", token = null, leaseRoot = projectRoot } = {}, deps = {}) {
  let result;
  let threw = false;
  let thrown;
  try {
    result = applyApprovedBlocksInSession(projectRoot, { token, leaseRoot }, deps);
  } catch (err) {
    threw = true;
    thrown = err;
    console.warn(`[rks] guardrails_apply_blocks: the call threw, so it produced no result and the error is rethrown; error: ${err?.message || String(err)}`);
    result = { ok: false, reason: "threw" };
  }
  try {
    ensureTelemetryStorage(projectRoot).emit("guardrails.apply_blocks", projectId, {
      ok: result.ok === true,
      reason: result.reason ?? null,
      problemId: result.problemId ?? null,
      writtenCount: Array.isArray(result.written) ? result.written.length : 0,
      alreadyAppliedCount: Array.isArray(result.alreadyApplied) ? result.alreadyApplied.length : 0,
      skippedCount: Array.isArray(result.skipped) ? result.skipped.length : 0,
      refusalCount: Array.isArray(result.refusals) ? result.refusals.length : 0,
      rolledBack: typeof result.rolledBack === "boolean" ? result.rolledBack : null,
    });
  } catch (err) {
    console.warn(`[rks] guardrails_apply_blocks: the telemetry event could not be written; error: ${err?.message || String(err)}`);
  }
  if (threw) throw thrown;
  return result;
}

/**
 * rks_guardrails_review_preview — run the SAME off-rail review gate over the change
 * rks_guardrails_on would ship now, and report what the ship would decide.
 * backlog.feat.preship-review-dry-run
 *
 * Side-effect free beyond the review itself: no commit, merge, push, phase write,
 * review record, scope-file change or lease release. The only file it may write is its
 * own observed-test report (PREVIEW_TESTS_REPORT_NAME). It calls runOffRailEnforcementGate
 * — it never calls the phase-advance resolver from a new site — with the working-tree
 * and preview options on. Defined BEFORE guardrailsOn on purpose: several witnesses pin
 * what the guardrailsOn-to-end-of-file slice contains.
 *
 * Ownership comes from the project lease (checkLease at `leaseRoot`): the caller's token
 * must hold the lease off-rail. Every refusal (no session, not owner, no_scope,
 * change_not_assembled, no_changes) runs no gate, tests or review and carries no verdict.
 *
 * `deps` is for tests only: { checkLease, runGate, runTests }.
 */
export async function guardrailsReviewPreview(projectRoot, { projectId = "unknown", token = null, leaseRoot = projectRoot } = {}, deps = {}) {
  const leaseCheck = deps.checkLease ?? checkLease;
  const runGate = deps.runGate ?? runOffRailEnforcementGate;
  const runTests = deps.runTests ?? runProjectTests;

  const activeSession = getActiveSession(projectRoot);
  if (!activeSession || !activeSession.headCommit) {
    return {
      ok: false,
      preview: true,
      reason: "no_active_offrail_session",
      message: "No off-rail session is active. rks_guardrails_review_preview reviews only while guardrails are off (after rks_guardrails_off).",
    };
  }

  let lease = null;
  try {
    lease = token ? leaseCheck({ projectRoot: leaseRoot, token }) : null;
  } catch {
    lease = null;
  }
  if (!lease || lease.status !== "held" || lease.offRail !== true) {
    return {
      ok: false,
      preview: true,
      reason: "not_off_rail_owner",
      message: "This governor token does not hold the project lease off-rail, so it does not own the active off-rail session. Only the session that called rks_guardrails_off may preview its review.",
    };
  }

  const scope = readActiveScope(projectRoot);
  const allowedFiles = scope?.allowedFiles ?? null;
  if (!Array.isArray(allowedFiles) || allowedFiles.length === 0) {
    return {
      ok: false,
      preview: true,
      reason: "no_scope",
      message: "The off-rail session has no readable scope (allowedFiles), so there is no change to preview. The whole repo is never reviewed instead.",
    };
  }

  // Build the change BEFORE the gate: the gate runs tests first and reports a thrown review
  // error as an unavailable review. A change that could not be read carries no verdict.
  // backlog.fix.review-preview-reviews-changed-story-note: the story note path is computed before the change is
  // built. rks_guardrails_on stages a changed story note (isShipArtifactPath) and gate beta reviews
  // <headCommit>..HEAD, so the ship's reviewer sees the note's edits. The preview's reviewer is handed the same:
  // reviewChange is the scoped change plus the story note when the note changed. `change` stays the scoped change
  // alone, so the approved-block comparison and the no_changes refusal read exactly what they read before.
  const previewNoteRel = activeSession.problemId
    ? toRepoRelative(projectRoot, path.join(resolveNotesDir(projectRoot), `${activeSession.problemId}.md`))
    : null;
  let change;
  let reviewChange;
  try {
    const { assembleWorkingTreeChange } = await import("./review.mjs");
    change = assembleWorkingTreeChange(projectRoot, activeSession.headCommit, allowedFiles);
    reviewChange = previewNoteRel && !matchesScopePattern(allowedFiles, previewNoteRel)
      ? assembleWorkingTreeChange(projectRoot, activeSession.headCommit, [...allowedFiles, previewNoteRel])
      : change;
  } catch (err) {
    return {
      ok: false,
      preview: true,
      reason: "change_not_assembled",
      step: err?.step ?? null,
      path: err?.path ?? null,
      error: err?.message ?? String(err),
      message: "The change rks_guardrails_on would ship could not be read, so nothing was reviewed and no tests were run. This is not a clean result.",
    };
  }
  // backlog.fix.offrail-ship-approved-block-check-reads-quoted-paths: the preview reads the stage set the ship
  // reads (the same buildShipScope call, story note path and content-only flag), so it predicts the same halt.
  // Placed after the change is assembled and BEFORE the no_changes refusal, which now follows the approved-block
  // comparison: a session whose only change lies outside allowedFiles (for example an untracked nested repository
  // under a ship-artifact prefix) previews the ship's approved_block_path_unresolvable halt instead of no_changes.
  // A stage set that cannot be listed is refused like a change that cannot be read. A staged path that is not a
  // plain repo-relative path inside the project blocks with approved_block_path_unresolvable, as rks_guardrails_on
  // halts with it. The listing takes no optional lock (listWorktreePaths), so the preview never rewrites .git/index.
  // previewNoteRel is computed above, before the change is built (backlog.fix.review-preview-reviews-changed-story-note).
  const previewScope = buildShipScope({
    projectRoot,
    allowedFiles,
    notePath: previewNoteRel,
    contentOnly: readContentOnlyFlag(projectRoot).contentOnly === true,
  });
  if (!previewScope.scoped) {
    return {
      ok: false,
      preview: true,
      reason: "change_not_assembled",
      step: "ship-listing",
      path: null,
      error: previewScope.error ?? previewScope.reason ?? "the files rks_guardrails_on would stage could not be listed",
      message: "The files rks_guardrails_on would stage could not be listed, so nothing was reviewed and no tests were run. This is not a clean result.",
    };
  }
  const previewUnresolvable = approvedBlockUnresolvablePaths(projectRoot, previewScope.stagePaths);
  // backlog.fix.offrail-abort-sweeps-every-issue: an unresolvable stage path no longer returns here. The preview
  // keeps looking: the approved-block comparison below still runs, and so does the gate when a listed file
  // changed. The block response is built after them (blockedPreview) and reports every finding.

  // backlog.fix.offrail-ship-refuses-create-target-diverging-from-approved-block: the same approved-block check
  // rks_guardrails_on runs, read-only. backlog.fix.offrail-ship-approved-block-check-reads-quoted-paths: placed
  // after the stage-set read above and before the no_changes refusal below; every other refusal keeps its place
  // and shape. The input is the change UNION every in-scope staged path, as the ship's is, so a create target
  // staged and then deleted is compared here too. backlog.fix.offrail-abort-sweeps-every-issue: it runs after an
  // unresolvable stage path too, and a failed check no longer returns here: the gate below is still called when a
  // listed file changed, and the block response reports every finding and what the gate observed. Nothing is
  // staged or discarded. The change handed to the gate is unchanged.
  // ARCH, story version 4, Item 2: a thrown check no longer rejects the preview, so it can no longer lose an
  // unresolvable finding already computed above. It is caught (argument evaluation included), logged once, and
  // recorded as { check: "approved_block_conformance", error } in previewBlocks, after any unresolvable entry. With
  // no other finding it is the block itself: a check that could not run never lets the preview pass.
  let conformance = null;
  let conformanceError = null;
  try {
    conformance = checkApprovedBlockConformance(projectRoot, {
      problemId: activeSession.problemId,
      headCommit: activeSession.headCommit,
      changedPaths: [...new Set([
        ...change.changedFiles,
        ...previewScope.stagePaths.filter((p) => matchesScopePattern(allowedFiles, p)),
      ])],
    });
  } catch (err) {
    // story version 10: an Error whose message is empty is reported as String(err) (for example "Error"), never as "".
    conformanceError = String(err?.message || err);
    // One line per caught throw. It names no halt reason and is not built by the approved-block halt log helper.
    console.warn(`[rks] guardrails_review_preview: the read-only approved-block conformance check threw for story ${activeSession.problemId ?? "(none)"}; error: ${conformanceError}`);
  }
  // backlog.fix.offrail-abort-sweeps-every-issue: every approved-block finding rks_guardrails_on would halt on,
  // in the ship's order (approved_block_path_unresolvable is checked before the comparison). None returns early.
  const previewBlocks = [
    ...(previewUnresolvable.length > 0
      ? [{ haltReason: "approved_block_path_unresolvable", unresolvablePaths: previewUnresolvable }]
      : []),
    // A thrown comparison (block P2) is recorded here, after any unresolvable entry. It carries check and error
    // instead of a haltReason, because the ship reports no halt reason for a check that threw.
    ...(conformanceError !== null
      ? [{ check: "approved_block_conformance", error: conformanceError }]
      : conformance.ok
      ? []
      : [{
          haltReason: conformance.haltReason,
          ...(conformance.divergentFiles ? { divergentFiles: conformance.divergentFiles } : {}),
          ...(conformance.approvedBlockSource ? { approvedBlockSource: conformance.approvedBlockSource } : {}),
          ...(conformance.approvedBlockSourceError ? { approvedBlockSourceError: conformance.approvedBlockSourceError } : {}),
        }]),
  ];
  // The block response. The first finding is the halt rks_guardrails_on would report; any later one is in
  // alsoFound. It always wins the verdict: a passing review or green tests never make it anything but "block".
  // Exactly one guardrails.review_preview event per call. `gate` is null when the gate was not called, and then no
  // gate key is reported. `gate.testRuns` is the preview's own count of runner calls on this call (block P5).
  // onShip/routeTo only when the ship would abort: never for the unresolvable halt, and never for a thrown check,
  // which carries no haltReason. `gate.gateError` is set, with no result, when the gate call threw (block P6).
  const blockedPreview = (gate) => {
    const [first, ...rest] = previewBlocks;
    const aborts = typeof first.haltReason === "string" && first.haltReason !== "approved_block_path_unresolvable";
    const gateThrew = gate !== null && typeof gate.gateError === "string";
    // backlog.fix.review-preview-runs-full-suite-gate: a blocking full-suite gate result is reported after every
    // approved-block finding. gate is null when no listed file changed, and then the gate was not run.
    const suiteFinding = previewFullSuiteFinding(gate?.fullSuite ?? null);
    // The blocked event keeps the shape today's blocked event has (suppressionReason null): the ship halts on this
    // finding before any phase advance, so no gate suppression is reported for it.
    try {
      ensureTelemetryStorage(projectRoot).emit("guardrails.review_preview", projectId, {
        problemId: activeSession.problemId ?? null,
        verdict: "block",
        suppressionReason: null,
        haltReason: first.haltReason ?? null,
      });
    } catch { /* telemetry is never load-bearing */ }
    // A thrown check leads with what was observed only: it threw, so whether the ship would halt on an approved
    // block is not known, and the preview blocks instead of passing a change it could not check (fail closed).
    // backlog.fix.offrail-abort-sweeps-every-issue: an approved-block halt the preview predicts is stated with what the
    // comparison observed, as the ship's stderr halt line states it (its halt message names a content_differs edit
    // entry by its line only), through the helpers backlog.fix.offrail-ship-refuses-edit-target-diverging-from-approved-blocks added to this file: each
    // divergent entry by approvedBlockLogEntry (a create entry's first differing line; an edit entry's reason, with
    // its observed error when it carries one, or its content_differs line), and an unavailable source by its cause and
    // approvedBlockSourceObserved (what was observed for that cause, then the observed error when there is one).
    // Nothing is stated that the comparison did not return.
    const observedHalt = (f) => (f.haltReason === "approved_block_divergence" && Array.isArray(f.divergentFiles)
      ? ` ${f.divergentFiles.length} target(s) differ from the approved blocks in story ${activeSession.problemId ?? "(none)"} `
        + `as committed at the session start: ${f.divergentFiles.map(approvedBlockLogEntry).join(", ")}.`
      : f.approvedBlockSource
      ? ` The approved source of story ${activeSession.problemId ?? "(none)"} is unavailable (${f.approvedBlockSource.cause}): `
        + `${approvedBlockSourceObserved(f.approvedBlockSource, f.approvedBlockSourceError)}.`
      : "");
    const lead = first.check
      ? `The read-only approved-block conformance check threw (${first.error}), so it is not known whether `
        + "rks_guardrails_on would halt on an approved block. The preview reports a block because the check could not run."
      : aborts
      ? `rks_guardrails_on would halt with ${first.haltReason} and abort the build: the session's in-scope changes are `
        + `saved to a patch and restored to the session start commit, and its response carries routeTo po.${observedHalt(first)}`
      : `rks_guardrails_on would halt with approved_block_path_unresolvable: ${first.unresolvablePaths.length} staged `
        + "path(s) are not a plain repo-relative path, so no approved block can be compared for them: "
        + `${first.unresolvablePaths.map((p) => JSON.stringify(p)).join(", ")}. That halt discards nothing: every change stays in the worktree.`;
    // backlog.fix.offrail-abort-sweeps-every-issue (story version 9): a later approved-block finding is stated with
    // what was observed for it, as the lead states the first one and as the ship's alsoFoundSentences states it: each
    // divergent entry by approvedBlockLogEntry (a create entry's first differing line; an edit entry's reason, with its
    // observed error when it carries one, or its content_differs line), and an unavailable source by its cause and
    // approvedBlockSourceObserved (what was observed for that cause, then the observed error when there is one).
    // Nothing is stated that the entry does not carry.
    const also = rest
      .map((f) => (f.check
        ? ` Also found: the approved-block check could not run (${f.error}).`
        : ` Also found: ${f.haltReason}`
          + (f.divergentFiles ? ` (${f.divergentFiles.map(approvedBlockLogEntry).join(", ")})` : "")
          + (f.approvedBlockSource
            ? ` (${f.approvedBlockSource.cause}: ${approvedBlockSourceObserved(f.approvedBlockSource, f.approvedBlockSourceError)})`
            : "")
          + "."))
      .join("");
    // backlog.fix.offrail-abort-sweeps-every-issue (ARCH, story version 2, Item 10): every clause below is derived
    // from what this call observed: whether it called the gate, the gate's reviewVerdict, reviewed flag and
    // review-step reason, and the preview's own count of runner calls (gate.testRuns). None claims a review or a
    // test run that no field shows.
    let swept;
    if (!gate) {
      swept = " No listed file has changed, so the gate was not called: nothing was reviewed and the preview ran no tests.";
    } else {
      const verdict = gate.result?.reviewVerdict ?? null;
      let review;
      if (gateThrew) {
        // ARCH, story version 4, Item 10: the gate call threw, so no review result exists to report.
        review = " The preview kept looking and called the gate, but the gate threw "
          + `(${gate.gateError}), so this change was NOT reviewed.`;
      } else if (verdict === "skipped") {
        review = " The preview kept looking and called the gate, but the review was skipped "
          + `(${gate.reviewStep?.reason ?? "no reason reported"}), so this change was NOT reviewed.`;
      } else if (gate.result?.reviewed === true) {
        review = " The preview kept looking and called the gate, which reported a completed review "
          + `(gateReviewVerdict ${verdict}). Every notCovered criterion and reviewFindings entry reported here `
          + "belongs in the same amendment.";
      } else {
        review = " The preview kept looking and called the gate, but the gate did not report a completed review "
          + `(gateReviewVerdict ${verdict ?? "null"}), so this change was NOT reviewed.`;
      }
      const calls = gate.testRuns.calls;
      const skippedRuns = gate.testRuns.skipped;
      const tests = calls === 0
        ? (gate.fullSuite?.ran === true
          ? " The preview's test runner was not called by the gate's review; the only tests this preview ran were the full-suite gate's."
          : " The preview's test runner was not called, so the preview ran no tests.")
        : ` The preview's test runner was called ${calls} time(s)`
          + `${skippedRuns > 0 ? `, and ${skippedRuns} of those run(s) reported skipped` : ""}.`;
      swept = `${review}${tests}`;
    }
    return {
      ok: true,
      preview: true,
      problemId: activeSession.problemId ?? null,
      reviewVerdict: "block",
      ...first,
      ...(aborts ? { onShip: "abort", routeTo: "po" } : {}),
      storyId: activeSession.problemId ?? null,
      ...(rest.length > 0 || suiteFinding ? { alsoFound: [...rest, ...(suiteFinding ? [suiteFinding] : [])] } : {}),
      ...(gate && !gateThrew
        ? {
            gateReviewVerdict: gate.result?.reviewVerdict ?? null,
            gateHaltReason: gate.result?.haltReason ?? null,
            acCoverage: gate.acCoverage,
            diffTruncation: gate.reviewStep?.diffTruncation ?? null,
          }
        : {}),
      // ARCH, story version 4, Item 10: a gate call that threw reports its error and none of the gate's fields.
      ...(gateThrew ? { gateError: gate.gateError } : {}),
      // ARCH, story version 3, Item 10(a) (R1/R8): a findings list and a reviewed range are reported only when the
      // gate reported a completed review (reviewed: true), and the findings list only when the gate returned one.
      // After a skipped or not-completed review both keys are absent, as on today's blocked preview: an empty list
      // or a range would claim a review that did not happen. No phaseAdvanceSuppression or phaseAdvanceNotice key
      // either: the ship halts on this finding before any phase advance, so the gate's permit or suppression
      // describes an advance this outcome never reaches.
      ...(gate?.result?.reviewed === true
        ? {
            ...(Array.isArray(gate.result.reviewFindings) ? { reviewFindings: gate.result.reviewFindings } : {}),
            reviewedRange: { from: activeSession.headCommit, to: "working-tree" },
          }
        : {}),
      ...(gate?.fullSuite && fullSuiteGateApplies(gate.fullSuite) ? { fullSuiteGate: gate.fullSuite } : {}),
      message: `PREVIEW ONLY — nothing was staged, committed or discarded. ${lead}${also}${swept}${previewFullSuiteSentence(gate?.fullSuite ?? null, { haltAhead: true })}`,
    };
  };

  // backlog.fix.offrail-ship-approved-block-check-reads-quoted-paths moved no_changes here; it is unchanged when
  // nothing blocks. backlog.fix.offrail-abort-sweeps-every-issue: when a finding exists and no listed file
  // changed, there is nothing for the gate to review, so the block is reported without it, never as no_changes.
  if (change.changedFiles.length === 0) {
    if (previewBlocks.length > 0) return blockedPreview(null);
    return {
      ok: false,
      preview: true,
      reason: "no_changes",
      message: "No listed file has changed, so nothing was reviewed. This is not a clean review.",
    };
  }

  // backlog.fix.offrail-abort-sweeps-every-issue: the preview counts its own runner calls on this call, so a block
  // message says whether tests ran from what happened, never from what the gate was asked to do. The gate calls
  // the runner only on its reviewer path, so a skipped review leaves both counts at 0. The runner, its report
  // name and what it returns are otherwise unchanged.
  // backlog.fix.review-preview-runs-full-suite-gate: the ship's full-suite gate, with gate beta's arguments, the
  // preview's runner and the preview's own report name, run only when a listed file changed. A throw is a blocked
  // result (fail closed), never a pass. An inert gate (not configured, disabled, unreadable) adds nothing.
  // A throw caught here is marked with threwIn (which call threw), so the message neither says the gate ran nor
  // predicts the ship's outcome: guardrailsOn makes both calls outside any try of its own.
  let previewFullSuite;
  let previewStoryTests = [];
  try {
    previewStoryTests = loadStoryTestFiles(projectRoot, activeSession.problemId) ?? [];
  } catch (err) {
    previewFullSuite = {
      ran: false, blocked: true, reason: "run_threw", threwIn: "loadStoryTestFiles", detail: String(err?.message || err), newFailures: [],
    };
  }
  if (previewFullSuite === undefined) {
    try {
      previewFullSuite = runFullSuiteGate(projectRoot, {
        extraTestPaths: previewStoryTests,
        runTests,
        reportName: PREVIEW_FULL_SUITE_REPORT_NAME,
      });
    } catch (err) {
      previewFullSuite = {
        ran: false, blocked: true, reason: "run_threw", threwIn: "runFullSuiteGate", detail: String(err?.message || err), newFailures: [],
      };
    }
  }
  const previewFullSuiteBlock = previewFullSuiteFinding(previewFullSuite);

  const previewTestRuns = { calls: 0, skipped: 0 };
  const previewRunner = (root, opts = {}) => {
    previewTestRuns.calls += 1;
    const ran = runObservedTests(root, { ...opts, reportName: PREVIEW_TESTS_REPORT_NAME }, { runTests });
    if (ran?.skipped === true) previewTestRuns.skipped += 1;
    return ran;
  };

  // backlog.fix.offrail-abort-sweeps-every-issue (ARCH, story version 4, Item 10, R5/R9): once an approved-block
  // finding exists (previewBlocks, block P3), a gate call that throws must not lose it. On that path only, the call
  // is caught: the block is returned with gateError and none of the gate's fields, with the preview's own runner
  // count as observed (block P5), and one console.warn line is written that names no halt reason. With no finding
  // the call is unchanged, so a gate failure still rejects the preview as it does today: it is never a pass. The
  // request handed to the gate is unchanged.
  const gateRequest = {
    projectRoot,
    projectId,
    activeSession,
    changedFiles: [],
    allowedFiles,
    gate: "preview",
    override: null,
    commitId: null,
    noteRel: null,
    contentOnly: false,
    runner: previewRunner,
    workingTreeReview: true,
    workingTreeChange: reviewChange,
    previewReview: true,
  };
  let result;
  if (previewBlocks.length > 0) {
    try {
      result = await runGate(gateRequest);
    } catch (err) {
      // story version 10: an Error whose message is empty is reported as String(err), never as "". The value is
      // always a string, which blockedPreview's gateThrew test (typeof gate.gateError === "string") relies on.
      const gateError = String(err?.message || err);
      console.warn(`[rks] guardrails_review_preview: the gate threw after an approved-block finding for story ${activeSession.problemId ?? "(none)"}, so the change was not reviewed; error: ${gateError}`);
      return blockedPreview({ gateError, testRuns: { ...previewTestRuns }, fullSuite: previewFullSuite });
    }
  } else {
    result = await runGate(gateRequest);
  }

  const reviewStep = Array.isArray(result?.steps) ? result.steps.find((s) => s && s.step === "review") ?? null : null;
  const suppression = result?.phaseAdvanceSuppression ?? null;
  const acCoverage = reviewStep?.acCoverage
    ? {
        covered: reviewStep.acCoverage.covered ?? [],
        notCovered: reviewStep.acCoverage.notCovered ?? [],
        uncertain: reviewStep.acCoverage.uncertain ?? [],
      }
    : null;

  // backlog.fix.offrail-abort-sweeps-every-issue: the gate was called after an approved-block finding; the block
  // wins. testRuns is a copy of the preview's own runner count for this call (block P5). The gate's phase-advance
  // suppression is not passed: a blocked ship never reaches a phase advance (blockedPreview, block P3).
  if (previewBlocks.length > 0) {
    return blockedPreview({ result, acCoverage, reviewStep, testRuns: { ...previewTestRuns }, fullSuite: previewFullSuite });
  }

  // backlog.fix.review-preview-runs-full-suite-gate: guardrailsOn returns at `if (gateBeta.haltReason) {` before it
  // reaches the full-suite gate, so a review result that carries a haltReason keeps the lead and a blocking
  // full-suite result is reported in alsoFound. A reviewVerdict "block" with no haltReason (the advisory posture:
  // resolveOffRailHalt returns null) does not stop the ship there, so then the full-suite result is the halt.
  // A blocking full-suite result always makes the verdict "block".
  const reviewHalted = typeof result?.haltReason === "string" && result.haltReason !== "";
  const fullSuiteLeads = previewFullSuiteBlock !== null && !reviewHalted;
  const previewVerdict = previewFullSuiteBlock !== null ? "block" : result?.reviewVerdict ?? null;
  const previewHaltReason = result?.haltReason ?? (fullSuiteLeads ? "full_suite_gate" : null);
  // backlog.feat.phase-repair-enforcement-approval-signed: report, never decide. Whether a verified signed phase
  // approval covers the working-tree bytes of every enforcement_modification finding's file. reviewVerdict and
  // haltReason above are unchanged by it.
  const previewEnforcementFiles = [
    ...new Set(
      (Array.isArray(result?.reviewFindings) ? result.reviewFindings : [])
        .filter((f) => f && f.category === "enforcement_modification" && typeof f.file === "string" && f.file !== "")
        .map((f) => f.file),
    ),
  ];
  const previewEnforcementApproval =
    previewEnforcementFiles.length > 0 ? previewPhaseApproval(projectRoot, activeSession.problemId ?? null, previewEnforcementFiles) : null;

  try {
    ensureTelemetryStorage(projectRoot).emit("guardrails.review_preview", projectId, {
      problemId: activeSession.problemId ?? null,
      verdict: previewVerdict,
      suppressionReason: suppression?.reason ?? null,
      ...(previewFullSuiteBlock !== null ? { haltReason: previewHaltReason } : {}),
    });
  } catch { /* telemetry is never load-bearing */ }

  return {
    ok: true,
    preview: true,
    problemId: activeSession.problemId ?? null,
    reviewVerdict: previewVerdict,
    phaseAdvanceSuppression: suppression,
    phaseAdvanceNotice: result?.phaseAdvanceNotice ?? null,
    haltReason: previewHaltReason,
    ...(fullSuiteLeads ? { newFailures: previewFullSuiteBlock.newFailures, gateReviewVerdict: result?.reviewVerdict ?? null } : {}),
    ...(previewFullSuiteBlock !== null && reviewHalted ? { alsoFound: [previewFullSuiteBlock] } : {}),
    ...(fullSuiteGateApplies(previewFullSuite) ? { fullSuiteGate: previewFullSuite } : {}),
    acCoverage,
    reviewFindings: Array.isArray(result?.reviewFindings) ? result.reviewFindings : [],
    enforcementApproval: previewEnforcementApproval,
    diffTruncation: reviewStep?.diffTruncation ?? null,
    reviewedRange: { from: activeSession.headCommit, to: "working-tree" },
    message:
      "PREVIEW ONLY — nothing was committed, recorded or changed. rks_guardrails_on runs its own review again at ship time and can differ (the reviewer is a model and the tree can change). Fix any notCovered criterion before shipping."
      + previewFullSuiteSentence(previewFullSuite, { haltAhead: reviewHalted }),
  };
}

/**
 * Read a story's targetFiles exactly as the frontmatter holds them, without the
 * normalisation normalizeTargetFiles applies. normalizeTargetFiles silently drops
 * an entry whose path is empty, so the scope check below has to see the raw list
 * (backlog.feat.offrail-scope-enforced-both-ends).
 *
 * Fails closed: a note that cannot be found, read or parsed is `unreadable`, never
 * an empty answer the caller could mistake for "nothing to check".
 *
 * @returns {{status: 'unreadable', error: string}
 *   | {status: 'absent'}
 *   | {status: 'not_a_list', value: unknown}
 *   | {status: 'list', files: unknown[]}}
 */
export function readStoryRawTargetFiles(projectRoot, problemId) {
  let parsed;
  try {
    const notesDir = resolveNotesDir(projectRoot);
    const notePath = path.join(notesDir, `${problemId}.md`);
    if (!fs.existsSync(notePath)) {
      return { status: "unreadable", error: `story note ${notePath} does not exist` };
    }
    parsed = parseFrontmatter(fs.readFileSync(notePath, "utf8"));
  } catch (e) {
    return { status: "unreadable", error: e?.message ?? String(e) };
  }
  if (!parsed || typeof parsed !== "object" || !parsed.data || typeof parsed.data !== "object") {
    return { status: "unreadable", error: "the story note's frontmatter could not be parsed" };
  }
  const files = parsed.data.targetFiles;
  if (files === undefined || files === null) return { status: "absent" };
  if (!Array.isArray(files)) return { status: "not_a_list", value: files };
  return { status: "list", files };
}

/** The real path of `p`, resolving symlinks through its nearest existing ancestor. */
function realpathThroughNearestAncestor(p) {
  const tail = [];
  let cur = p;
  for (;;) {
    try {
      return path.join(fs.realpathSync(cur), ...tail);
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) return p;
      tail.unshift(path.basename(cur));
      cur = parent;
    }
  }
}

/**
 * The off-rail write scope check (backlog.feat.offrail-scope-enforced-both-ends, AC1, AC2).
 *
 * Every targetFiles entry that would become `allowedFiles` must name one file, by a
 * repo-relative path, inside the project root. An entry is refused when it is empty or
 * not a string, absolute, holds a `..` segment, resolves outside the root (also through
 * a symlinked directory), holds a wildcard character (`*`, `?`, `[`; no wildcard is
 * admitted, not only match-everything ones), or names an existing directory.
 *
 * Pure apart from filesystem reads. Returns every offending entry, each with its reason,
 * in the order the story lists them; an empty array means the scope is valid.
 *
 * @param {string} projectRoot
 * @param {unknown[]} rawTargetFiles - targetFiles as the frontmatter holds them
 * @returns {{ entry: unknown, reason: string }[]}
 */
export function validateOffRailScopeEntries(projectRoot, rawTargetFiles) {
  return checkOffRailScopeEntries(projectRoot, rawTargetFiles).invalid;
}

/**
 * The scope check itself: every offending entry with its reason, and the paths it accepted,
 * in story order. `accepted` is what allowedFiles is built from, so the session's write scope
 * is exactly the set of paths this check passed (backlog.feat.offrail-scope-enforced-both-ends).
 *
 * @param {string} projectRoot
 * @param {unknown[]} rawTargetFiles
 * @returns {{ invalid: { entry: unknown, reason: string }[], accepted: string[] }}
 */
export function checkOffRailScopeEntries(projectRoot, rawTargetFiles) {
  const invalid = [];
  const accepted = [];
  if (!Array.isArray(rawTargetFiles)) {
    return { invalid: [{ entry: rawTargetFiles ?? null, reason: "targetFiles is not a list" }], accepted };
  }
  let rootReal = projectRoot;
  try {
    rootReal = fs.realpathSync(projectRoot);
  } catch {
    rootReal = path.resolve(projectRoot);
  }
  const outside = (rel) => rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel);
  for (const raw of rawTargetFiles) {
    let entry = raw;
    if (raw && typeof raw === "object" && !Array.isArray(raw)) {
      // A write scope reads an object entry by its path key only (backlog.fix.guard-check-targetfiles-entry-without-path-key).
      entry = raw.path;
      const aliases = ["file", "name", "target"].filter((key) => Object.hasOwn(raw, key));
      if (typeof entry !== "string" && aliases.length > 0) {
        invalid.push({
          entry: raw,
          reason: `object entry has no string path key (has: ${aliases.join(", ")}); file, name and target are not read in a write scope`,
        });
        continue;
      }
    }
    if (typeof entry !== "string") {
      invalid.push({ entry: entry ?? null, reason: "not a string" });
      continue;
    }
    // The same quote stripping normalizeTargetFiles applies to a string entry, so the
    // path checked is the path that would become allowedFiles.
    const p = typeof raw === "string" ? entry.replace(/^["']|["']$/g, "") : entry;
    if (p.trim() === "") {
      invalid.push({ entry: p, reason: "empty path" });
      continue;
    }
    if (path.isAbsolute(p) || /^[A-Za-z]:/.test(p) || p.startsWith("\\")) {
      invalid.push({ entry: p, reason: "absolute path" });
      continue;
    }
    if (p.split(/[\\/]/).includes("..")) {
      invalid.push({ entry: p, reason: "contains a .. segment" });
      continue;
    }
    if (/[*?[]/.test(p)) {
      invalid.push({ entry: p, reason: "contains a wildcard character (*, ? or [)" });
      continue;
    }
    const abs = path.resolve(rootReal, p);
    const lexicalRel = path.relative(rootReal, abs);
    if (outside(lexicalRel)) {
      invalid.push({ entry: p, reason: "resolves outside the project root" });
      continue;
    }
    if (lexicalRel === "") {
      invalid.push({ entry: p, reason: "names a directory, not a file" });
      continue;
    }
    const real = realpathThroughNearestAncestor(abs);
    const realRel = path.relative(rootReal, real);
    if (realRel === "" || outside(realRel)) {
      invalid.push({ entry: p, reason: "resolves outside the project root through a symlink" });
      continue;
    }
    let isDir = false;
    try {
      isDir = fs.statSync(abs).isDirectory();
    } catch {
      isDir = false;
    }
    if (isDir) {
      invalid.push({ entry: p, reason: "names a directory, not a file" });
      continue;
    }
    accepted.push(p);
  }
  return { invalid, accepted };
}

/**
 * backlog.fix.anchor-only-edit-story-reaches-build — the edit targets of a story that carry no
 * approved change. ONE predicate for every gate before Build: rks_plan_ready (blocking issue),
 * rks_arch_verdict and rks_test_block_check (through plan-ready's findAnchorOnlyEditTargetIssues)
 * and rks_guardrails_off (below). Its block set is approvedEditBlocks, the set the off-rail ship
 * compares against (no_approved_edit), so a story that passes here is never halted at ship for
 * want of a block, and the gates cannot disagree about what an approved change is.
 *
 * An edit target is every targetFiles entry whose op is neither "create" nor "delete" (a missing
 * op or any other spelling counts, as at ship), whose path is not also a create target, and whose
 * file exists under projectRoot. It has an approved change only when at least one block whose
 * REPLACE differs from its SEARCH is attributed to its path. An identity block (SEARCH equal to
 * REPLACE), a SEARCH with no REPLACE and no block at all each leave it with none. No marker
 * (the refine-anchor marker included: it is author-writable text, not provenance), label form,
 * desc text, parameter, environment variable or project config exempts a target.
 *
 * Not wrapped in a try/catch: a parser failure surfaces to the caller, which fails closed.
 *
 * @param {{ frontmatter: object, body: string, projectRoot: string }} input
 * @returns {Array<{ path: string, reason: "no_approved_edit" }>}
 */
export function findAnchorOnlyEditTargets({ frontmatter, body, projectRoot }) {
  const entries = (Array.isArray(frontmatter?.targetFiles) ? frontmatter.targetFiles : [])
    .map((t) => (typeof t === "string" ? { path: t } : t))
    .filter((t) => t && typeof t === "object" && typeof t.path === "string" && t.path.length > 0);
  const createTargets = new Set(entries.filter((t) => t.op === "create").map((t) => approvedBlockPlainPath(t.path)));
  const editTargets = [...new Set(entries
    .filter((t) => t.op !== "create" && t.op !== "delete")
    .map((t) => approvedBlockPlainPath(t.path))
    .filter((p) => p.length > 0 && !createTargets.has(p)))];
  const declaredTargets = [...new Set(entries.flatMap((t) => [t.path, approvedBlockPlainPath(t.path)]))];
  const approved = approvedEditBlocks(typeof body === "string" ? body : "", declaredTargets);
  return editTargets
    .filter((p) => fs.existsSync(path.resolve(projectRoot, p)))
    .filter((p) => !approved.some((b) => b.path === p))
    .map((p) => ({ path: p, reason: "no_approved_edit" }));
}

/**
 * guardrailsOff's reading of findAnchorOnlyEditTargets: reads the story note, then applies the
 * predicate. Fails closed: a note that cannot be read or parsed returns one entry with path null
 * and reason "story_note_unreadable"; a block parser that throws returns one entry with path null
 * and reason "edit_blocks_unreadable". Never an empty list on a failure.
 */
function readAnchorOnlyEditTargets(projectRoot, problemId) {
  let parsed;
  try {
    const notePath = path.join(resolveNotesDir(projectRoot), `${problemId}.md`);
    parsed = parseFrontmatter(fs.readFileSync(notePath, "utf8"));
  } catch (e) {
    return [{ path: null, reason: "story_note_unreadable", error: e?.message || String(e) }];
  }
  if (!parsed || typeof parsed !== "object" || !parsed.data || typeof parsed.data !== "object") {
    return [{ path: null, reason: "story_note_unreadable", error: "the story note's frontmatter could not be parsed" }];
  }
  try {
    return findAnchorOnlyEditTargets({
      frontmatter: parsed.data,
      body: typeof parsed.content === "string" ? parsed.content : "",
      projectRoot,
    });
  } catch (e) {
    return [{ path: null, reason: "edit_blocks_unreadable", error: e?.message || String(e) }];
  }
}

/**
 * The anchor_only_edit_target refusal guardrailsOff returns. guardrailsOff has written nothing when it
 * is returned: no hook has moved and no scope file exists. The rks_guardrails_off handler converted the
 * project lease before calling guardrailsOff and rolls that conversion back on this non-ok result.
 *
 * A path-null entry (story_note_unreadable, edit_blocks_unreadable) is built in a failure branch of
 * readAnchorOnlyEditTargets: the check could not run. Its message says what failed, as observed, and
 * never that the story approves no change.
 */
function anchorOnlyEditTargetRefusal(problemId, entries) {
  const failed = entries.filter((e) => e.path === null);
  const targets = entries.filter((e) => e.path !== null);
  const failureText = (e) => (e.reason === "story_note_unreadable"
    ? `the story note could not be read or parsed (${e.error})`
    : `the story's SEARCH/REPLACE blocks could not be parsed (${e.error})`);
  const targetText = targets.map((e) => `${e.path} (${e.reason})`).join("; ");
  const message = failed.length > 0
    ? `Story ${problemId} cannot open an off-rail session: rks could not check that every edit target carries an approved change, because ${failed.map(failureText).join("; ")}.`
      + (targets.length > 0 ? ` It also approves no change to ${targetText}.` : "")
      + ` Nothing was opened. Repair or restore the story note so it can be read and its SEARCH/REPLACE blocks parse, then retry.`
    : `Story ${problemId} cannot open an off-rail session: it approves no change to ${targetText}. `
      + `An edit target needs at least one SEARCH/REPLACE block whose REPLACE differs from its SEARCH; `
      + `anchor-only blocks (SEARCH equal to REPLACE) approve nothing, so the content would be written `
      + `off-rail without review. Amend the story through PO so it carries the full change, re-run QA and ARCH, then retry.`;
  return { ok: false, blocked: true, reason: "anchor_only_edit_target", entries, message };
}

/**
 * backlog.fix.unobservable-test-file-refused-before-build — the story's testFiles entries the ship's
 * full-suite gate could not observe, each with the reason unobservableTestPathReason gave, in testFiles
 * order. ONE predicate for every gate before Build: rks_plan_ready, rks_arch_verdict and
 * rks_test_block_check (through plan-ready's findTestFileUnobservableIssues) and rks_guardrails_off
 * (readUnobservableTestFiles below), so the gates cannot disagree.
 *
 * A frontmatter with no testFiles key names no test: []. A testFiles that is present but not a list
 * (null, a string, an object) is one entry with path null and reason "test_files_not_a_list": the tests
 * the ship must observe cannot be located, so it fails closed. Every raw entry, a non-string or blank
 * one included, goes to unobservableTestPathReason, which returns "invalid_path" for those; a
 * non-string entry is reported by its JSON text. No parameter, environment variable or project config
 * exempts an entry.
 *
 * @param {{ frontmatter: object, projectRoot: string }} input
 * @returns {Array<{ path: string|null, reason: string, error?: string }>}
 */
export function findUnobservableTestFiles({ frontmatter, projectRoot }) {
  const raw = frontmatter && typeof frontmatter === "object" ? frontmatter.testFiles : undefined;
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    return [{ path: null, reason: "test_files_not_a_list", error: `testFiles is ${raw === null ? "null" : typeof raw}, not a list` }];
  }
  const entries = [];
  for (const p of raw) {
    const reason = unobservableTestPathReason(projectRoot, p);
    if (reason !== null) entries.push({ path: typeof p === "string" ? p : String(JSON.stringify(p)), reason });
  }
  return entries;
}

/**
 * guardrailsOff's reading of findUnobservableTestFiles: reads the story note itself, as
 * readAnchorOnlyEditTargets does, then applies the predicate. Fails closed: a note that cannot be read
 * or parsed, or a predicate that throws, returns one entry with path null and reason
 * "test_files_unreadable". Never an empty list on a failure.
 */
function readUnobservableTestFiles(projectRoot, problemId) {
  let parsed;
  try {
    const notePath = path.join(resolveNotesDir(projectRoot), `${problemId}.md`);
    parsed = parseFrontmatter(fs.readFileSync(notePath, "utf8"));
  } catch (e) {
    return [{ path: null, reason: "test_files_unreadable", error: e?.message || String(e) }];
  }
  if (!parsed || typeof parsed !== "object" || !parsed.data || typeof parsed.data !== "object") {
    return [{ path: null, reason: "test_files_unreadable", error: "the story note's frontmatter could not be parsed" }];
  }
  try {
    return findUnobservableTestFiles({ frontmatter: parsed.data, projectRoot });
  } catch (e) {
    return [{ path: null, reason: "test_files_unreadable", error: e?.message || String(e) }];
  }
}

/**
 * The test_file_unobservable refusal guardrailsOff returns. Nothing has been opened when it is
 * returned: no hook has moved and no scope file exists. A path-null entry means the check could not
 * run, and the message says so, as observed.
 */
function unobservableTestFileRefusal(problemId, entries) {
  const failed = entries.filter((e) => e.path === null);
  const listed = entries.filter((e) => e.path !== null).map((e) => `${e.path} (${e.reason})`).join("; ");
  const failureText = (e) => (e.reason === "test_files_not_a_list"
    ? `its testFiles is not a list (${e.error})`
    : `the story note could not be read or parsed (${e.error})`);
  const message = failed.length > 0
    ? `Story ${problemId} cannot open an off-rail session: rks could not check that the ship's full-suite gate can observe every testFiles entry, because ${failed.map(failureText).join("; ")}.`
      + (listed ? ` It also lists ${listed}, which the ship's full-suite gate cannot observe.` : "")
      + ` Nothing was opened. Repair or restore the story note so testFiles is a list of test paths, re-run QA and ARCH, then retry.`
    : `Story ${problemId} cannot open an off-rail session: its testFiles list ${listed}, which the ship's full-suite gate `
      + `cannot observe, so the ship would halt at full_suite_gate (full_suite_gate_path_unobserved) after the work is done. `
      + `Every testFiles entry must be a test file that a vitest tier selects. Nothing was opened. Amend the story through PO, `
      + `re-run QA and ARCH, then retry.`;
  return { ok: false, blocked: true, reason: "test_file_unobservable", entries, message };
}

/** The invalid_scope refusal guardrailsOff returns. Nothing has been opened when it is returned. */
function invalidScopeRefusal(problemId, entries, detail) {
  const listed = entries.map((e) => `${JSON.stringify(e.entry)} (${e.reason})`).join("; ");
  return {
    ok: false,
    blocked: true,
    reason: "invalid_scope",
    entries,
    message:
      `Story ${problemId} cannot open an off-rail session: its targetFiles are not a valid write scope. `
      + (detail ? `${detail} ` : "")
      + (listed ? `Offending entries: ${listed}. ` : "")
      + `Every entry must be a repo-relative path to one file inside the `
      + `project root, with no wildcard. Correct the story's targetFiles, re-run QA and ARCH, then retry.`,
  };
}

/**
 * Write scope file for enforcement hook.
 * @param {string} projectRoot - Project root directory
 * @param {object} scopeData - Scope data including allowedFiles, sessionId, etc.
 */
function writeScopeFile(projectRoot, scopeData) {
  const scopePath = path.join(projectRoot, SCOPE_FILE);
  const scopeDir = path.dirname(scopePath);
  if (!fs.existsSync(scopeDir)) {
    fs.mkdirSync(scopeDir, { recursive: true });
  }
  fs.writeFileSync(scopePath, JSON.stringify(scopeData, null, 2));
  return scopePath;
}

/**
 * Remove scope file (called by guardrailsOn).
 * @param {string} projectRoot - Project root directory
 */
export function removeScopeFile(projectRoot) {
  const scopePath = path.join(projectRoot, SCOPE_FILE);
  try {
    if (fs.existsSync(scopePath)) {
      fs.unlinkSync(scopePath);
      return true;
    }
  } catch (e) {
    console.error(`[guardrails] Failed to remove scope file: ${e.message}`);
  }
  return false;
}

/**
 * Write guardrails state file.
 * Hooks read this file to determine whether to enforce.
 */
function writeGuardState(projectRoot, state) {
  const statePath = path.join(projectRoot, GUARD_STATE_FILE);
  const stateDir = path.dirname(statePath);
  if (!fs.existsSync(stateDir)) {
    fs.mkdirSync(stateDir, { recursive: true });
  }
  fs.writeFileSync(statePath, JSON.stringify(state, null, 2));
}

/**
 * Clear guardrails state file (restore to active/enforcing).
 */
export function clearGuardState(projectRoot) {
  writeGuardState(projectRoot, {
    active: true,
    scope: null,
    sessionId: null,
    sessionType: null,
    reason: null,
    disabledTiers: [],
  });
}

/**
 * Read current guardrails state.
 */
function readGuardState(projectRoot) {
  const statePath = path.join(projectRoot, GUARD_STATE_FILE);
  try {
    return JSON.parse(fs.readFileSync(statePath, "utf8"));
  } catch {
    return { active: true, disabledTiers: [] };
  }
}

/**
 * Map scope to disabled tiers.
 * "all" disables read + write. "write" disables write only. "read" disables read only.
 * System tier is never disabled.
 */
function scopeToDisabledTiers(scope) {
  switch (scope) {
    case "all": return ["read", "write"];
    case "write": return ["write"];
    case "read": return ["read"];
    default: return ["read", "write"];
  }
}

/**
 * Load hooks manifest for tier classification.
 * Returns a Map of hookName → { tier: "read"|"write"|"system" }.
 * Hooks not in manifest default to "write" (conservative — disabled when in doubt).
 */
function loadHooksManifest(projectRoot) {
  const manifestPath = path.join(projectRoot, HOOKS_MANIFEST);
  try {
    if (fs.existsSync(manifestPath)) {
      return JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    }
  } catch (e) {
    console.error(`[guardrails] Failed to read hooks manifest: ${e.message}`);
  }
  return {};
}

/**
 * Get tier for a hook name. Defaults to "write" if not in manifest.
 */
function getHookTier(manifest, hookName) {
  const entry = manifest[hookName];
  return entry?.tier || "write";
}

/**
 * Classify hooks in a directory by tier.
 * Returns { write: [...], read: [...], system: [...] }
 */
function classifyHooks(projectRoot, manifest) {
  const hooksPath = path.join(projectRoot, HOOKS_DIR);
  const result = { write: [], read: [], system: [] };
  if (!fs.existsSync(hooksPath)) return result;

  try {
    for (const tier of ['system', 'write', 'read']) {
      const tierDir = path.join(hooksPath, tier);
      if (!fs.existsSync(tierDir)) continue;
      const files = fs.readdirSync(tierDir).filter(f => f.endsWith('.mjs'));
      result[tier].push(...files);
    }
  } catch (e) {
    console.error(`[guardrails] Failed to classify hooks: ${e.message}`);
  }
  return result;
}

/**
 * Get current git state
 */
function getGitState(projectRoot) {
  try {
    const head = execSync("git rev-parse HEAD", { cwd: projectRoot, encoding: "utf8" }).trim();
    const branch = execSync("git branch --show-current", { cwd: projectRoot, encoding: "utf8" }).trim();
    const dirtyRaw = execSync("git status --porcelain", { cwd: projectRoot, encoding: "utf8" });
    const dirty = dirtyRaw.trim();
    // `dirtyPaths` is the porcelain path list, not just the boolean.
    //
    // backlog.fix.guardrails-abort-discards-pre-session-work: collapsing this to
    // `dirty.length > 0` and DISCARDING THE PATHS is the origin of that defect — abort
    // could tell THAT the tree was dirty at open but never WHICH files, so it had nothing
    // to spare and nothing to name in a refusal.
    //
    // Parsed from the UNTRIMMED output on purpose. Porcelain lines are `XY <path>`, and
    // `XY` may lead with a space (` M path`) — trimming the whole blob first eats that
    // space on the FIRST line only, so a fixed-width slice would silently drop a
    // character from exactly one path. A rename reads `R  old -> new`; the destination is
    // the path that exists on disk, so that is the one recorded.
    const dirtyPaths = dirtyRaw
      .split("\n")
      .filter((l) => l.length > 3)
      .map((l) => {
        const p = l.slice(3).trim();
        const arrow = p.indexOf(" -> ");
        return arrow === -1 ? p : p.slice(arrow + 4);
      })
      .filter(Boolean);
    return { head, branch, dirty: dirty.length > 0, dirtyPaths };
  } catch (e) {
    // `dirtyPaths: null` — UNKNOWN, deliberately not `[]`. An empty array means "measured
    // and clean"; a failed measurement must not be readable as one.
    // A killed command's message does not name the signal, so add it.
    const error = e.signal && !e.message.includes(e.signal) ? `${e.message} (killed by ${e.signal})` : e.message;
    return { head: null, branch: null, dirty: false, dirtyPaths: null, error };
  }
}

/**
 * Get changed files since a commit.
 *
 * `sinceCommit` is passed as an ARGV ELEMENT, never interpolated into a shell
 * string: it originates from the session log, so a ref carrying shell
 * metacharacters would otherwise execute as a second command. spawnSync with an
 * argv array runs git directly — no shell — so metacharacters are inert.
 *
 * The returned `error` field is LOAD-BEARING. A hard git failure (bogus ref,
 * rebased-away commit, undefined ref) yields total:0, which is byte-identical to
 * a genuinely clean worktree. Every caller MUST read `.error` to tell those two
 * apart; treating an errored count as "no changes" is what let a failed change
 * count report as a successful ship.
 *
 * @param {string} projectRoot
 * @param {string} sinceCommit
 * @returns {{changed: string[], newFiles: string[], total: number, error?: string}}
 */
function getChangedFilesSince(projectRoot, sinceCommit) {
  try {
    const diffRun = spawnSync("git", ["diff", "--name-only", "-z", sinceCommit], {
      cwd: projectRoot,
      encoding: "utf8",
      timeout: 60_000,
    });
    if (diffRun.error) throw diffRun.error;
    if (diffRun.status !== 0) {
      throw new Error(
        `git diff --name-only exited ${diffRun.status}: ${(diffRun.stderr || "").trim() || "no stderr"}`,
      );
    }
    const untrackedRun = spawnSync("git", ["ls-files", "--others", "--exclude-standard", "-z"], {
      cwd: projectRoot,
      encoding: "utf8",
      timeout: 60_000,
    });
    if (untrackedRun.error) throw untrackedRun.error;
    if (untrackedRun.status !== 0) {
      throw new Error(
        `git ls-files --others exited ${untrackedRun.status}: ${(untrackedRun.stderr || "").trim() || "no stderr"}`,
      );
    }
    // backlog.fix.offrail-ship-approved-block-check-reads-quoted-paths: -z, so every path is NUL-separated and never
    // C-quoted, the same form listWorktreePaths stages from. Not trimmed: a path may begin or end with a space.
    const changed = (diffRun.stdout || "").split("\0").filter(Boolean);
    const newFiles = (untrackedRun.stdout || "").split("\0").filter(Boolean);
    return { changed, newFiles, total: changed.length + newFiles.length };
  } catch (e) {
    return { changed: [], newFiles: [], total: 0, error: e.message };
  }
}

/**
 * Append session entry to log file
 */
function appendSessionLog(projectRoot, entry) {
  const logPath = path.join(projectRoot, SESSION_LOG);
  const logDir = path.dirname(logPath);

  if (!fs.existsSync(logDir)) {
    fs.mkdirSync(logDir, { recursive: true });
  }

  fs.appendFileSync(logPath, JSON.stringify(entry) + "\n");
  return logPath;
}

// ── hooks.bak removal provenance (backlog.fix.offrail-hooks-bak-orphan-restore-fail-closed) ──
//
// Every code path that removes or renames .routekit/hooks.bak appends a provenance record to
// the session log and emits a telemetry event, so a vanished backup always leaves a trace.
// The record carries the discriminator `kind: "hooks_bak_provenance"` and NEVER a problemId,
// startedAt, endedAt or aborted key: getActiveSession and getSessionHistory merge the log by
// sessionId and skip marked lines, so a provenance record can neither open nor close a
// session, overwrite a start entry's reason, nor count as a phantom session. The same record
// shape is written by shared/governor-token.mjs (restoreGuardrails / detectOrphanedGuardrails).
const HOOKS_BAK_PROVENANCE_KIND = "hooks_bak_provenance";

function isHooksBakProvenanceEntry(entry) {
  return !!entry && typeof entry === "object" && entry.kind === HOOKS_BAK_PROVENANCE_KIND;
}

/**
 * Record a hooks.bak removal: session-log record + telemetry event. Best-effort, never throws.
 * @returns {object|null} the record as written to the session log, or null if the write failed
 */
function recordHooksBakRemoval(projectRoot, { component, sessionId = null, reason, projectId = "unknown" } = {}) {
  const record = {
    kind: HOOKS_BAK_PROVENANCE_KIND,
    component,
    sessionId: typeof sessionId === "string" ? sessionId : null,
    pid: process.pid,
    timestamp: new Date().toISOString(),
    reason,
  };
  let written = null;
  try {
    appendSessionLog(projectRoot, record);
    written = record;
  } catch (e) {
    console.warn(`[guardrails] Failed to record hooks.bak provenance (${component}): ${e.message}`);
  }
  try {
    const collector = ensureTelemetryStorage(projectRoot);
    collector.emit("guardrails.hooks_bak_removed", projectId, {
      component: record.component,
      sessionId: record.sessionId,
      pid: record.pid,
      timestamp: record.timestamp,
      reason: record.reason,
    });
    Promise.resolve(collector.flush?.()).catch(() => {});
  } catch (e) { /* telemetry is best-effort */ }
  return written;
}

/**
 * The last recorded hooks.bak removal provenance record (optionally only those at or after
 * `sinceIso`), or null when no component recorded one.
 */
function lastHooksBakProvenance(projectRoot, sinceIso = null) {
  const logPath = path.join(projectRoot, SESSION_LOG);
  if (!fs.existsSync(logPath)) return null;
  let last = null;
  try {
    for (const line of fs.readFileSync(logPath, "utf8").split("\n")) {
      if (!line.trim()) continue;
      let entry;
      try { entry = JSON.parse(line); } catch { continue; }
      if (!isHooksBakProvenanceEntry(entry)) continue;
      if (sinceIso && typeof entry.timestamp === "string" && entry.timestamp < sinceIso) continue;
      last = entry;
    }
  } catch { return null; }
  return last;
}

/**
 * MEASURE whether the relocatable hook tiers are tracked in git in this repo, by running
 * `git ls-files -- .routekit/hooks/write .routekit/hooks/read` in projectRoot.
 *
 * `true`  — the command succeeded and listed at least one file (git can recreate them).
 * `false` — the command succeeded and listed nothing (untracked, e.g. `.routekit/` in
 *           `.git/info/exclude` on a content-only remote: git CANNOT recreate them).
 * `null`  — the command failed (not a repo, git missing, timeout): tracking is unknown, and
 *           callers must make no tracked-in-git claim.
 *
 * Reads the index, not the worktree, so it answers correctly while the tiers are relocated.
 * @param {string} projectRoot
 * @returns {boolean|null}
 */
export function measureHooksTrackedInGit(projectRoot) {
  try {
    const res = spawnSync(
      "git",
      ["ls-files", "--", ".routekit/hooks/write", ".routekit/hooks/read"],
      { cwd: projectRoot, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 10000 },
    );
    if (!res || res.error || res.status !== 0 || typeof res.stdout !== "string") return null;
    return res.stdout.trim().length > 0;
  } catch {
    return null;
  }
}

/**
 * The fail-closed response for a missing hooks.bak: no template install, guard state left
 * active=false, no auto-ship. `provenance` is the last recorded removal or an explicit null.
 * `hooksTrackedInGit` is MEASURED (measureHooksTrackedInGit), and the recovery text claims
 * git can recreate the tiers only when that measurement says they are tracked.
 */
function hooksBackupMissingResult(projectRoot, { sessionId = null, sinceIso = null, component = "guardrailsOn" } = {}) {
  const provenance = lastHooksBakProvenance(projectRoot, sinceIso);
  const hooksTrackedInGit = measureHooksTrackedInGit(projectRoot);
  let tierRecovery;
  if (hooksTrackedInGit === true) {
    tierRecovery =
      "Recover the write/ and read/ tiers from git (git ls-files lists them in this repo): " +
      "git checkout HEAD -- .routekit/hooks/write .routekit/hooks/read, ";
  } else if (hooksTrackedInGit === false) {
    tierRecovery =
      "The write/ and read/ tiers are NOT tracked in git in this repo (git ls-files lists none), " +
      "so git cannot recreate them. Recover them from another copy of the hooks, ";
  } else {
    tierRecovery =
      "Whether the write/ and read/ tiers are tracked in git could not be determined (git ls-files failed). " +
      "Recover them from a known copy of the hooks, ";
  }
  return {
    ok: false,
    reason: "hooks_backup_missing",
    error:
      "hooks_backup_missing: .routekit/hooks.bak is missing, so the relocated hook tiers cannot be restored from the backup. " +
      (provenance
        ? `Last recorded removal: ${provenance.component} at ${provenance.timestamp} (${provenance.reason}).`
        : "No component recorded removing it (provenance: null)."),
    sessionId,
    hooksRestored: false,
    provenance,
    hooksTrackedInGit,
    recovery:
      `${component} installed NO hooks and left .rks/guardrails-state.json at active=false. ` +
      tierRecovery +
      "or re-run rks_guardrails_on with restoreFromTemplate: true to restore the hook set from the template deliberately.",
  };
}

/** True when `p` exists and is a directory (never throws). */
function isDirectory(p) {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Move the relocated hook tiers from hooks.bak/ back to hooks/ (Step 1 of guardrailsOn).
 * Throws on a filesystem error; the caller decides how to report it.
 * @returns {{restoredFiles: string[], movedTiers: string[]}}
 */
function moveHookTiersFromBak(projectRoot, hooksBakPath, hooksPath) {
  const restoredFiles = [];
  const movedTiers = [];
  if (!fs.existsSync(hooksPath)) {
    fs.mkdirSync(hooksPath, { recursive: true });
  }
  const bakEntries = fs.readdirSync(hooksBakPath, { withFileTypes: true });
  const bakTierDirs = bakEntries.filter(e => e.isDirectory() && RELOCATABLE_TIERS.includes(e.name));
  const bakFlatFiles = bakEntries.filter(e => e.isFile() && e.name.endsWith('.mjs'));

  if (bakTierDirs.length > 0) {
    // Atomic tier restore (new layout)
    for (const dir of bakTierDirs) {
      const src = path.join(hooksBakPath, dir.name);
      const dst = path.join(hooksPath, dir.name);
      // Pre-remove destination if it exists — makes restore idempotent when
      // a prior guardrails_on was interrupted after partial rename (ENOTEMPTY).
      if (fs.existsSync(dst)) fs.rmSync(dst, { recursive: true, force: true });
      fs.renameSync(src, dst);
      movedTiers.push(dir.name);
      restoredFiles.push(...fs.readdirSync(dst).filter(f => f.endsWith('.mjs')));
    }
  } else if (bakFlatFiles.length > 0) {
    // Legacy compat: flat files from old per-file move code
    const manifest = loadHooksManifest(projectRoot);
    for (const f of bakFlatFiles) {
      const tier = getHookTier(manifest, f.name.replace('.mjs', ''));
      const tierDir = path.join(hooksPath, tier);
      if (!fs.existsSync(tierDir)) fs.mkdirSync(tierDir, { recursive: true });
      fs.renameSync(path.join(hooksBakPath, f.name), path.join(tierDir, f.name));
      if (!movedTiers.includes(tier)) movedTiers.push(tier);
      restoredFiles.push(f.name);
    }
  }
  return { restoredFiles, movedTiers };
}

/**
 * Get active session (if any)
 *
 * Merges start/end JSONL entries by sessionId before checking,
 * since guardrailsOn() appends a separate end entry rather than
 * updating the original start entry.
 */
function getActiveSession(projectRoot) {
  const logPath = path.join(projectRoot, SESSION_LOG);
  if (!fs.existsSync(logPath)) return null;

  const lines = fs.readFileSync(logPath, "utf8").trim().split("\n").filter(Boolean);
  if (lines.length === 0) return null;

  // Merge entries by sessionId (same logic as getSessionHistory)
  const sessionMap = new Map();
  for (const line of lines) {
    try {
      const entry = JSON.parse(line);
      if (!entry.sessionId) continue;
      // Provenance records neither open nor close a session.
      if (isHooksBakProvenanceEntry(entry)) continue;
      const existing = sessionMap.get(entry.sessionId) || {};
      sessionMap.set(entry.sessionId, { ...existing, ...entry });
    } catch (e) {
      continue;
    }
  }

  // Find the most recent session that has startedAt but no endedAt
  let latest = null;
  for (const session of sessionMap.values()) {
    if (session.startedAt && !session.endedAt) {
      if (!latest || new Date(session.startedAt) > new Date(latest.startedAt)) {
        latest = session;
      }
    }
  }
  return latest;
}

// ── backlog.feat.off-rail-halted-ship-resume: halt record, resume marker, settle ─────────────────
// BEGIN halt-record helpers. Everything between this line and "END halt-record helpers" reads no
// environment variable and no project configuration field: every decision comes from the halt record,
// the session log, the in-process marker registry and git. Placed before classifyStoryGate on
// purpose: the region from classifyStoryGate to guardrailsOff is pinned free of file reads and
// spawns, and the unit files slice guardrailsOn to the end of the file.

/**
 * The in-process resume-marker registry (Solution 12): sessionId → { kind, problemId, commitId,
 * haltedAt }. Written ONLY by guardrailsOff, after every resume (or amended-route) check passed and
 * the session-start entry was appended. No export writes it and no tool parameter reaches it, so a
 * hand-appended session-log marker, or a server restart (which empties it), never verifies.
 */
const OFFRAIL_RESUME_MARKERS = new Map();

const HALT_GIT_TIMEOUT_MS = 15_000;
const REVIEW_POLICY_REL = ".rks/review-policy.yaml";
const HALT_STATE_DIR_PREFIXES = [`${OFFRAIL_HALTS_DIR_REL}/`, ".rks/state/finding-disputes/"];
// Halts whose record carries the recorded review (Solution 1).
const REVIEW_RECORDED_HALTS = new Set(["review_block", "review_block_finding"]);
// Halts that start a review-halt chain (Solution 1, Solution 8).
const REVIEW_CHAIN_HALTS = new Set(["review_block", "review_block_finding", "review_unavailable"]);
const HEX40_COMMIT = /^[0-9a-f]{40}$/;

/** Canonical JSON: keys sorted at every level, array order kept, undefined-valued keys dropped. */
function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map((v) => canonicalJson(v === undefined ? null : v)).join(",")}]`;
  if (value && typeof value === "object") {
    const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(",")}}`;
  }
  return JSON.stringify(value === undefined ? null : value);
}

function sha256Hex(data) {
  // crypto.hash (one-shot): tests/unit/guardrails-off-story-gate-classification.test.mjs pins that this
  // module never re-implements the story-subject digest; these are halt-record digests, not that one.
  return cryptoHash("sha256", data, "hex");
}

/** sha256 over the canonical JSON of the allowedFiles list (recorded at rks_guardrails_off). */
function offRailAllowedFilesDigest(allowedFiles) {
  return sha256Hex(canonicalJson(Array.isArray(allowedFiles) ? allowedFiles : null));
}

/** sha256 over the canonical JSON of { subject, targetFiles }: the story content digest and its validated scope. */
function offRailStoryDigest(subject, targetFiles) {
  return sha256Hex(canonicalJson({ subject: subject ?? null, targetFiles: Array.isArray(targetFiles) ? targetFiles : null }));
}

/**
 * The digest of a recorded review (Solution 1): sha256 over the canonical JSON of { verdict, findings },
 * findings in recorded order and each whole. A change to the verdict alone, or to any one finding,
 * changes it.
 */
export function haltReviewDigest({ verdict, findings } = {}) {
  return sha256Hex(canonicalJson({ verdict: verdict ?? null, findings: Array.isArray(findings) ? findings : [] }));
}

/**
 * Solution 8: sha256 of the raw bytes of <projectRoot>/.rks/review-policy.yaml, or the literal
 * "absent" when the file does not exist. Any other read failure is `unreadable:<code>`, which a
 * comparison always treats as changed (fail closed). Never throws.
 */
export function reviewPolicyDigest(projectRoot) {
  try {
    return sha256Hex(fs.readFileSync(path.join(projectRoot, REVIEW_POLICY_REL)));
  } catch (err) {
    if (err && err.code === "ENOENT") return "absent";
    return `unreadable:${err?.code || "error"}`;
  }
}

/** True when the policy no longer matches the digest recorded at the first review-derived halt. */
function reviewPolicyChangedSince(projectRoot, recordedDigest) {
  const now = reviewPolicyDigest(projectRoot);
  return now !== recordedDigest || now.startsWith("unreadable:") || String(recordedDigest).startsWith("unreadable:");
}

/**
 * The review the gate recorded, taken WHOLE from its review step: the step's verdict exactly as built,
 * and every finding at every severity, each as the step carries it. null when there is no review step
 * or it was skipped. Lives here, not inside guardrailsOn, which is pinned free of findings access.
 */
export function extractHaltReview(gateResult) {
  const step = Array.isArray(gateResult?.steps) ? gateResult.steps.find((s) => s && s.step === "review") : undefined;
  if (!step || step.skipped) return null;
  return { verdict: step.verdict ?? null, findings: Array.isArray(step.findings) ? step.findings : [] };
}

/**
 * Solution 8(b): on a review-halt chain, a skipped review (any reason) and an unavailable review halt,
 * whatever the posture or override. null when neither applies (the gate's own decision stands).
 */
function reviewChainHaltReason(gateResult) {
  const step = Array.isArray(gateResult?.steps) ? gateResult.steps.find((s) => s && s.step === "review") : undefined;
  if (!step || step.skipped) return "review_skipped_after_review_halt";
  if (step.reviewerUnavailable === true) return "review_unavailable";
  return null;
}

function isUsableProblemId(problemId) {
  return typeof problemId === "string" && problemId.length > 0 && problemId !== "." && problemId !== ".."
    && !problemId.includes("/") && !problemId.includes("\\") && !problemId.includes("\0");
}

/**
 * The only writer of a halt record. Refuses a record that fails the shape (Solution 18), and a record
 * holding findings without a verdict or a review-derived halt without its review (Solution 1); a
 * refusal writes nothing. Atomic: a temp file in the same directory, then a rename. Never throws.
 * @returns {{ ok: boolean, path: string|null, error?: string }}
 */
export function writeOffRailHaltRecord(projectRoot, record) {
  let p = null;
  let tmp = null;
  try {
    const problemId = record?.problemId;
    if (typeof projectRoot !== "string" || projectRoot.length === 0) return { ok: false, path: null, error: "projectRoot is not a non-empty string" };
    if (!isUsableProblemId(problemId)) return { ok: false, path: null, error: "problemId is not a usable record name" };
    p = offRailHaltRecordPath(projectRoot, problemId);
    const defect = validateOffRailHaltRecordShape(record, problemId);
    if (defect) return { ok: false, path: p, error: defect };
    const review = record.review ?? null;
    const reviewHasFindings = !!review && Array.isArray(review.findings) && review.findings.length > 0;
    const reviewHasVerdict = !!review && typeof review.verdict === "string" && review.verdict.length > 0;
    if (reviewHasFindings && !reviewHasVerdict) {
      return { ok: false, path: p, error: "the record holds review findings without the review verdict" };
    }
    if (REVIEW_RECORDED_HALTS.has(record.haltReason) && !reviewHasVerdict) {
      return { ok: false, path: p, error: `a ${record.haltReason} halt record must carry the review verdict` };
    }
    fs.mkdirSync(path.dirname(p), { recursive: true });
    tmp = `${p}.${randomUUID()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(record, null, 2) + "\n");
    fs.renameSync(tmp, p);
    tmp = null;
    return { ok: true, path: p };
  } catch (err) {
    if (tmp) { try { fs.unlinkSync(tmp); } catch { /* best-effort */ } }
    return { ok: false, path: p, error: String(err?.message || err) };
  }
}

/** Deletes the record. Its only caller is settleOffRailHaltOnLanding. Throws on failure; the caller observes. */
export function clearOffRailHaltRecord(projectRoot, problemId) {
  if (!isUsableProblemId(problemId)) throw new Error("problemId is not a usable record name");
  fs.unlinkSync(offRailHaltRecordPath(projectRoot, problemId));
}

/** `git check-ignore -q -- <rel>`: exit 0 ignored, 1 not_ignored, anything else check_failed with its error. */
function checkHaltRecordIgnored(projectRoot, absPath) {
  try {
    const rel = toRepoRelative(projectRoot, absPath);
    const run = spawnSync("git", ["check-ignore", "-q", "--", rel], { cwd: projectRoot, encoding: "utf8", timeout: HALT_GIT_TIMEOUT_MS });
    if (run.error) return { ignoreCheck: "check_failed", error: String(run.error.message || run.error) };
    if (run.status === 0) return { ignoreCheck: "ignored" };
    if (run.status === 1) return { ignoreCheck: "not_ignored" };
    return { ignoreCheck: "check_failed", error: (run.stderr || "").trim() || `git check-ignore exited ${run.status}${run.signal ? ` (${run.signal})` : ""}` };
  } catch (err) {
    return { ignoreCheck: "check_failed", error: String(err?.message || err) };
  }
}

/**
 * One `git status --porcelain -z -uall` spawn: path → two-character status code. A rename or copy
 * record's origin path takes the same code. { ok, codes } or { ok: false, error }.
 */
function readPorcelainStatusCodes(projectRoot) {
  // `--porcelain=v1 --no-renames`: the same v1 records, every path its own record, and an argv no other
  // status call in this module uses, so a test can fail exactly this measurement by its argv (AC24(d)).
  const run = spawnSync("git", ["status", "--porcelain=v1", "-z", "-uall", "--no-renames"], { cwd: projectRoot, encoding: "utf8", timeout: HALT_GIT_TIMEOUT_MS });
  if (run.error) return { ok: false, error: `git status failed: ${run.error.message || run.error}` };
  if (run.status !== 0) return { ok: false, error: (run.stderr || "").trim() || `git status --porcelain exited ${run.status}${run.signal ? ` (${run.signal})` : ""}` };
  const codes = new Map();
  const records = (run.stdout || "").split("\0");
  for (let i = 0; i < records.length; i++) {
    const rec = records[i];
    if (!rec) continue;
    // Fail closed: a non-empty record that is not "XY <path>" is a measurement failure, never noise.
    if (rec.length < 4 || rec[2] !== " ") return { ok: false, error: `git status --porcelain record not parseable: ${JSON.stringify(rec.slice(0, 80))}` };
    const code = rec.slice(0, 2);
    codes.set(rec.slice(3), code);
    if (rec[0] === "R" || rec[0] === "C") {
      const from = records[i + 1];
      i += 1;
      if (from) codes.set(from, code);
    }
  }
  return { ok: true, codes };
}

function isDisregardableHaltStatePath(projectRoot, p, codes) {
  if (typeof p !== "string" || codes.get(p) !== "??") return false;
  const prefix = HALT_STATE_DIR_PREFIXES.find((d) => p.startsWith(d));
  if (!prefix || p.length === prefix.length) return false;
  if (p.split("/").some((seg) => seg === "" || seg === "." || seg === "..")) return false;
  try {
    return fs.lstatSync(path.join(projectRoot, p)).isFile();
  } catch {
    return false;
  }
}

/**
 * Solution 10 (ninth amendment): the one rule for the rail's own untracked state. A path is
 * disregarded only when git reports it untracked (`??`), it lies under .rks/state/offrail-halts/ or
 * .rks/state/finding-disputes/ with a non-empty remainder and no empty, `.` or `..` segment, and
 * lstat reports a regular file. Every other path stays out of scope. On a failed status read nothing
 * is disregarded. Never throws.
 * @returns {{ ok: boolean, outOfScopePaths: string[], disregardedPaths: string[], error: string|null }}
 */
export function partitionHaltStatePaths({ projectRoot, paths } = {}) {
  const input = Array.isArray(paths) ? [...paths] : [];
  try {
    const st = readPorcelainStatusCodes(projectRoot);
    if (!st.ok) return { ok: false, outOfScopePaths: input, disregardedPaths: [], error: st.error };
    const outOfScopePaths = [];
    const disregardedPaths = [];
    for (const p of input) (isDisregardableHaltStatePath(projectRoot, p, st.codes) ? disregardedPaths : outOfScopePaths).push(p);
    return { ok: true, outOfScopePaths, disregardedPaths, error: null };
  } catch (err) {
    return { ok: false, outOfScopePaths: input, disregardedPaths: [], error: String(err?.message || err) };
  }
}

/** `.routekit/hooks/<tier>/<rest>` with tier in RELOCATABLE_TIERS → { tier, rest }, else null. */
function relocatedHookParts(p) {
  const prefix = `${HOOKS_DIR}/`;
  if (typeof p !== "string" || !p.startsWith(prefix)) return null;
  const rest = p.slice(prefix.length);
  const slash = rest.indexOf("/");
  if (slash <= 0) return null;
  const tier = rest.slice(0, slash);
  const name = rest.slice(slash + 1);
  if (!RELOCATABLE_TIERS.includes(tier) || !name) return null;
  return { tier, rest: name };
}

/** HEAD's blob for a path as a Buffer: { ok, blob } or { ok: false, error }. */
function readHeadBlob(projectRoot, p) {
  const run = spawnSync("git", ["cat-file", "blob", `HEAD:${p}`], { cwd: projectRoot, timeout: HALT_GIT_TIMEOUT_MS });
  if (run.error) return { ok: false, error: `git cat-file failed for ${p}: ${run.error.message || run.error}` };
  if (run.status !== 0) return { ok: false, error: `no blob at HEAD for ${p}` };
  return { ok: true, blob: run.stdout };
}

/** Every path tracked at HEAD under .routekit/hooks/<tier>/ (one spawn per tier). */
function listHeadHookPaths(projectRoot, tier) {
  const run = spawnSync("git", ["ls-tree", "-r", "-z", "--name-only", "HEAD", "--", `${HOOKS_DIR}/${tier}/`], { cwd: projectRoot, encoding: "utf8", timeout: HALT_GIT_TIMEOUT_MS });
  if (run.error) return { ok: false, error: `git ls-tree failed: ${run.error.message || run.error}` };
  if (run.status !== 0) return { ok: false, error: (run.stderr || "").trim() || `git ls-tree exited ${run.status}` };
  return { ok: true, paths: new Set((run.stdout || "").split("\0").filter(Boolean)) };
}

/** Regular files under a directory, as paths relative to it. ENOENT is an empty list. */
function listRegularFilesUnder(dir) {
  const out = [];
  const walk = (abs, rel) => {
    for (const entry of fs.readdirSync(abs, { withFileTypes: true })) {
      const childRel = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(path.join(abs, entry.name), childRel);
      else if (entry.isFile()) out.push(childRel);
    }
  };
  try {
    walk(dir, "");
  } catch (err) {
    if (err && err.code === "ENOENT") return { ok: true, files: [] };
    return { ok: false, error: String(err?.message || err) };
  }
  return { ok: true, files: out };
}

/**
 * Solution 9: "unchanged" is this one measurement, taken BEFORE the hooks come back.
 * changedPaths: every buildShipScope stagePaths entry except (i) a relocated hook tier path that git
 * reports deleted in the worktree and whose .routekit/hooks.bak/<tier>/<rest> copy is a regular file
 * byte-identical to HEAD's blob, and (ii) the session log, scope file and guard state. Plus every
 * regular file under .routekit/hooks.bak/<tier>/ with no blob at HEAD (a hook created in the
 * session), reported under its .routekit/hooks/ path. outOfScopePaths / disregardedPaths come from
 * partitionHaltStatePaths over buildShipScope's unstagedPaths. ok: false on no_scope,
 * enumeration_failed, a failed partition, a failed spawn or an unreadable blob or backup: an
 * unreadable path is never reported as unchanged. Never throws.
 * @returns {{ ok: boolean, changedPaths: string[], outOfScopePaths: string[], disregardedPaths: string[], error: string|null }}
 */
export function measureResumedWorktree({ projectRoot, allowedFiles, notePath, contentOnly } = {}) {
  const fail = (error) => ({ ok: false, changedPaths: [], outOfScopePaths: [], disregardedPaths: [], error });
  try {
    const scope = buildShipScope({ projectRoot, allowedFiles, notePath, contentOnly });
    if (!scope.scoped) {
      return fail(scope.reason === "enumeration_failed"
        ? `the worktree could not be listed (${scope.error})`
        : "the session has no readable write scope (no_scope)");
    }
    const st = readPorcelainStatusCodes(projectRoot);
    if (!st.ok) return fail(st.error);
    const sessionFiles = new Set([SESSION_LOG, SCOPE_FILE, GUARD_STATE_FILE]);
    const changedPaths = [];
    for (const p of scope.stagePaths) {
      if (sessionFiles.has(p)) continue;
      const parts = relocatedHookParts(p);
      const code = st.codes.get(p);
      if (parts && code === " D") {
        const backup = path.join(projectRoot, HOOKS_BAK_DIR, parts.tier, parts.rest);
        let backupStat = null;
        try {
          backupStat = fs.lstatSync(backup);
        } catch (err) {
          if (!err || err.code !== "ENOENT") return fail(`the hooks.bak copy of ${p} could not be read (${err?.message || err})`);
        }
        if (backupStat && backupStat.isFile()) {
          const head = readHeadBlob(projectRoot, p);
          if (!head.ok) return fail(head.error);
          let bytes;
          try { bytes = fs.readFileSync(backup); } catch (err) { return fail(`the hooks.bak copy of ${p} could not be read (${err?.message || err})`); }
          if (Buffer.compare(bytes, head.blob) === 0) continue;
        }
      }
      changedPaths.push(p);
    }
    for (const tier of RELOCATABLE_TIERS) {
      const listed = listRegularFilesUnder(path.join(projectRoot, HOOKS_BAK_DIR, tier));
      if (!listed.ok) return fail(`the hooks.bak/${tier} copy could not be listed (${listed.error})`);
      if (listed.files.length === 0) continue;
      const tracked = listHeadHookPaths(projectRoot, tier);
      if (!tracked.ok) return fail(tracked.error);
      for (const rel of listed.files) {
        const hookPath = `${HOOKS_DIR}/${tier}/${rel}`;
        if (!tracked.paths.has(hookPath) && !changedPaths.includes(hookPath)) changedPaths.push(hookPath);
      }
    }
    const part = partitionHaltStatePaths({ projectRoot, paths: scope.unstagedPaths });
    if (!part.ok) return fail(part.error);
    return { ok: true, changedPaths, outOfScopePaths: part.outOfScopePaths, disregardedPaths: part.disregardedPaths, error: null };
  } catch (err) {
    return fail(String(err?.message || err));
  }
}

/** The exact tip of refs/heads/<branch> as a 40-hex commit id, or null. Never a tag. */
function readLocalBranchTip(projectRoot, branch) {
  const ref = toBranchRef(branch);
  if (!ref.ok) return null;
  const sr = spawnSync("git", ["show-ref", "--verify", "--hash", "--", ref.ref], { cwd: projectRoot, encoding: "utf8", timeout: HALT_GIT_TIMEOUT_MS });
  if (sr.error || sr.status !== 0) return null;
  const oid = String(sr.stdout || "").trim();
  if (!HEX40_COMMIT.test(oid)) return null;
  const pc = spawnSync("git", ["rev-parse", "--verify", "--quiet", `${oid}^{commit}`], { cwd: projectRoot, encoding: "utf8", timeout: HALT_GIT_TIMEOUT_MS });
  if (pc.error || pc.status !== 0) return null;
  const sha = String(pc.stdout || "").trim();
  return HEX40_COMMIT.test(sha) ? sha : null;
}

/** Raw session-log entries (parsed JSON objects only). Throws on a read failure; callers wrap it. */
function readSessionLogEntries(projectRoot) {
  const text = fs.readFileSync(path.join(projectRoot, SESSION_LOG), "utf8");
  const entries = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const e = JSON.parse(line);
      if (e && typeof e === "object" && !Array.isArray(e)) entries.push(e);
    } catch { /* an unparseable line marks nothing */ }
  }
  return entries;
}

const sameHaltTriple = (a, b) => !!a && !!b && typeof a === "object" && typeof b === "object"
  && a.problemId === b.problemId && a.commitId === b.commitId && a.haltedAt === b.haltedAt;

/**
 * Verify a session's resume marker (Solution 12). Three-way agreement: the session-start entry's
 * resumedHalt or supersededHalt (exactly one; no other line of that session may carry either key),
 * the in-process registry entry for the sessionId, and the halt record; the session's problemId
 * must equal the marker's. Reads files and the registry only; spawns nothing; never throws.
 * @returns {{ status: "none" } | { status: "verified", kind: "resumed"|"superseded", marker: object, record: object } | { status: "unverified", error: string }}
 */
function verifyOffRailResumeMarker(projectRoot, session) {
  try {
    const sessionId = session?.sessionId;
    if (typeof sessionId !== "string" || !sessionId) return { status: "unverified", error: "the session has no sessionId" };
    const registered = OFFRAIL_RESUME_MARKERS.get(sessionId) || null;
    let entries;
    try {
      entries = readSessionLogEntries(projectRoot);
    } catch (err) {
      return { status: "unverified", error: `the session log could not be read (${err?.message || err})` };
    }
    const own = entries.filter((e) => e.sessionId === sessionId);
    const starts = own.filter((e) => e.startedAt);
    const carriesMarker = (e) => Object.prototype.hasOwnProperty.call(e, "resumedHalt") || Object.prototype.hasOwnProperty.call(e, "supersededHalt");
    if (own.some((e) => !e.startedAt && carriesMarker(e))) return { status: "unverified", error: "a marker appears outside the session-start entry" };
    if (starts.length > 1) return { status: "unverified", error: "the session has more than one start entry" };
    const start = starts[0] || null;
    const hasMarker = !!start && carriesMarker(start);
    if (!hasMarker && !registered) return { status: "none" };
    if (!hasMarker) return { status: "unverified", error: "the registry holds a marker the session log does not" };
    if (!registered) return { status: "unverified", error: "the marker is not registered in this server process (a restart empties the registry)" };
    const resumed = start.resumedHalt ?? null;
    const superseded = start.supersededHalt ?? null;
    if ((resumed === null) === (superseded === null)) return { status: "unverified", error: "the session-start entry must carry exactly one marker" };
    const kind = resumed !== null ? "resumed" : "superseded";
    const marker = resumed !== null ? resumed : superseded;
    if (registered.kind !== kind || !sameHaltTriple(registered, marker)) return { status: "unverified", error: "the session-log marker and the registry disagree" };
    if (session.problemId !== marker.problemId) return { status: "unverified", error: "the session's problemId differs from the marker's" };
    const record = readOffRailHaltRecord(projectRoot, marker.problemId);
    if (!record || !sameHaltTriple(record, marker)) return { status: "unverified", error: "the halt record does not match the marker" };
    return { status: "verified", kind, marker: { problemId: marker.problemId, commitId: marker.commitId, haltedAt: marker.haltedAt }, record };
  } catch (err) {
    return { status: "unverified", error: String(err?.message || err) };
  }
}

/**
 * Solution 12: the active off-rail session, when its resume marker verifies:
 * { sessionId, problemId, resumedHalt, supersededHalt } with exactly one of the two non-null; else null.
 * Reads the session log, the halt record and the in-process registry; spawns nothing; never throws.
 */
export function getResumedOffRailSession(projectRoot) {
  try {
    let session;
    try {
      session = getActiveSession(projectRoot);
    } catch {
      return null;
    }
    if (!session) return null;
    const v = verifyOffRailResumeMarker(projectRoot, session);
    if (v.status !== "verified") return null;
    return {
      sessionId: session.sessionId,
      problemId: session.problemId,
      resumedHalt: v.kind === "resumed" ? { ...v.marker } : null,
      supersededHalt: v.kind === "superseded" ? { ...v.marker } : null,
    };
  } catch {
    return null;
  }
}

/**
 * Solution 14: the ONE settle site, and the only caller of clearOffRailHaltRecord. Clears the record
 * only when the landed ref contains the whole halted range, observes the clear as `absent`, and
 * otherwise keeps it byte-identical. Appends one session-log settle entry (sessionId, the settle
 * timestamp and haltRecordCleared). Never throws. The settle-timestamp key is spelled only in the body
 * below (AC19: the retry predicate reads it, and nothing else in this module may write it).
 */
export function settleOffRailHaltOnLanding({ projectRoot, sessionId, marker, landedRef } = {}) {
  let result;
  const retryCall = `rks_guardrails_off({ projectId, problemId: ${JSON.stringify(marker?.problemId ?? null)}, reason, resume: true })`;
  try {
    const inspected = inspectOffRailHaltRecord(projectRoot, marker?.problemId);
    const p = inspected.path;
    if (inspected.status === "absent") {
      result = { cleared: false, kept: false, path: p, reason: "record_absent" };
      console.warn(`[rks] guardrails_on: no halt record at ${p} to settle for ${marker?.problemId}`);
    } else if (inspected.status === "unreadable") {
      result = { cleared: false, kept: true, path: p, reason: "offrail_halt_record_unreadable", error: inspected.error };
      console.warn(`[rks] guardrails_on: the halt record at ${p} is unreadable (${inspected.error}); it was kept and not cleared`);
    } else if (!sameHaltTriple(inspected.record, marker)) {
      result = { cleared: false, kept: true, path: p, reason: "record_mismatch" };
    } else {
      const m = measureHaltedRangeInRef({ projectRoot, record: inspected.record, ref: landedRef });
      if (!m.ok) {
        result = { cleared: false, kept: true, path: p, reason: "halted_range_unmeasurable", error: m.error };
      } else if (!m.containsAll) {
        result = { cleared: false, kept: true, path: p, reason: "halted_range_not_contained", landedSha: m.sha, total: m.total, missing: m.missing };
      } else {
        try {
          clearOffRailHaltRecord(projectRoot, marker.problemId);
          const after = inspectOffRailHaltRecord(projectRoot, marker.problemId);
          result = after.status === "absent"
            ? { cleared: true, kept: false, path: p, landedSha: m.sha }
            : { cleared: false, kept: false, path: p, landedSha: m.sha, error: after.status === "present" ? "the halt record is still present after the clear" : after.error };
        } catch (err) {
          result = { cleared: false, kept: false, path: p, landedSha: m.sha, error: String(err?.message || err) };
        }
        if (!result.cleared) {
          console.warn(`[rks] guardrails_on: the halt record at ${p} could not be cleared (${result.error}); retry with ${retryCall}`);
        }
      }
    }
  } catch (err) {
    result = { cleared: false, kept: false, path: null, error: String(err?.message || err) };
  }
  let logged = false;
  try {
    appendSessionLog(projectRoot, {
      sessionId,
      haltRecordSettledAt: new Date().toISOString(),
      haltRecordCleared: {
        ...result,
        problemId: marker?.problemId ?? null,
        commitId: marker?.commitId ?? null,
        haltedAt: marker?.haltedAt ?? null,
        landedRef: landedRef ?? null,
      },
    });
    logged = true;
  } catch (err) {
    console.warn(`[rks] guardrails_on: the halt-record settle entry could not be logged (${err?.message || err})`);
  }
  return { ...result, logged };
}

/** Settle after a landing in guardrailsOn: qualifies the landed branch (Solution 19) and reports. */
function settleLandedHalt(response, projectRoot, activeSession, haltLineage, landedBranch) {
  if (!haltLineage) return;
  const ref = toBranchRef(landedBranch);
  response.haltRecordCleared = settleOffRailHaltOnLanding({
    projectRoot,
    sessionId: activeSession.sessionId,
    marker: haltLineage.marker,
    // A refused name is passed as-is: measureHaltedRangeInRef refuses it with no spawn, so the record
    // is kept as halted_range_unmeasurable.
    landedRef: ref.ok ? ref.ref : String(landedBranch ?? ""),
  });
}

/** One sentence on a landing whose halt record was kept, appended after the landing message is set. */
function noteHaltRecordKept(response) {
  const s = response.haltRecordCleared;
  if (!s || s.kept !== true) return;
  response.message = `${response.message || ""} The halt record at ${s.path} was kept (${s.reason}${s.error ? `: ${s.error}` : ""}).`.trim();
}

/**
 * Record a halt (Solutions 1, 11, 18): compose the record, refuse to overwrite an unreadable one,
 * carry the predecessor's reviewHaltChain forward or start one, write, read back and compare, then
 * name the resume call only when the write was observed. Sets response.haltRecord (and resumeCall,
 * warning). Never throws, and never changes the halt itself.
 */
function recordOffRailHalt({ projectRoot, projectId, response, activeSession, haltReason, recoveryLocation, commitId, baseBranch, gateResult = null }) {
  const problemId = activeSession?.problemId;
  const failWrite = (haltRecord) => {
    response.haltRecord = haltRecord;
    console.warn(`[rks] guardrails_on: the halt record at ${haltRecord.path ?? "(no path)"} was not written (${haltRecord.error}); no resume call is named`);
    try {
      appendSessionLog(projectRoot, { sessionId: activeSession?.sessionId ?? null, haltRecordWrittenAt: new Date().toISOString(), haltRecord });
    } catch (err) {
      console.warn(`[rks] guardrails_on: the halt-record log entry could not be appended (${err?.message || err})`);
    }
  };
  try {
    if (!isUsableProblemId(problemId)) {
      failWrite({ written: false, path: null, error: "the session has no usable problemId, so no halt record can be written" });
      return;
    }
    // FAIL CLOSED: haltedAt names the gate or step that halted and is part of the record triple the
    // marker and the retry predicate match on. It never falls back to anything; without it no record.
    if (typeof response.haltedAt !== "string" || response.haltedAt.length === 0) {
      failWrite({ written: false, path: offRailHaltRecordPath(projectRoot, problemId), reason: "halted_at_missing", error: "the halt carries no haltedAt, so no halt record is written" });
      return;
    }
    const prior = inspectOffRailHaltRecord(projectRoot, problemId);
    if (prior.status === "unreadable") {
      failWrite({ written: false, path: prior.path, reason: "offrail_halt_record_unreadable", error: prior.error });
      return;
    }
    let reviewHaltChain = prior.status === "present" ? (prior.record.reviewHaltChain ?? null) : null;
    if (reviewHaltChain === null && REVIEW_CHAIN_HALTS.has(haltReason)) {
      reviewHaltChain = { firstHaltReason: haltReason, reviewPolicyDigest: reviewPolicyDigest(projectRoot) };
    }
    const review = REVIEW_RECORDED_HALTS.has(haltReason) ? extractHaltReview(gateResult) : null;
    const record = {
      schemaVersion: 1,
      problemId,
      haltReason,
      // AC1: haltReason and haltedAt equal the response values (the gate or step that halted).
      haltedAt: response.haltedAt,
      recoveryLocation,
      commitId,
      baseBranch,
      sessionStartCommit: activeSession.headCommit,
      allowedFiles: Array.isArray(activeSession.allowedFiles) ? activeSession.allowedFiles : null,
      allowedFilesDigest: activeSession.allowedFilesDigest ?? null,
      storyDigest: activeSession.storyDigest ?? null,
      review,
      reviewDigest: review ? haltReviewDigest(review) : null,
      reviewHaltChain,
    };
    const written = writeOffRailHaltRecord(projectRoot, record);
    if (!written.ok) {
      failWrite({ written: false, path: written.path, error: written.error });
      return;
    }
    const back = inspectOffRailHaltRecord(projectRoot, problemId);
    if (back.status !== "present" || canonicalJson(back.record) !== canonicalJson(record)) {
      failWrite({ written: false, path: written.path, error: back.status === "present" ? "the record read back differs from the record written" : (back.error || `the record reads back ${back.status}`) });
      return;
    }
    const ignored = checkHaltRecordIgnored(projectRoot, written.path);
    response.haltRecord = { written: true, path: written.path, ignoreCheck: ignored.ignoreCheck, ...(ignored.error ? { ignoreCheckError: ignored.error } : {}) };
    response.resumeCall = `rks_guardrails_off({ projectId: ${JSON.stringify(projectId)}, problemId: ${JSON.stringify(problemId)}, reason: "<why the cause is fixed>", resume: true })`;
    if (ignored.ignoreCheck !== "ignored") {
      const note = `The halt record ${written.path} is not covered by any ignore rule (${ignored.ignoreCheck}${ignored.error ? `: ${ignored.error}` : ""}); it is rail state and must never be committed.`;
      response.warning = response.warning ? `${response.warning} ${note}` : note;
    }
  } catch (err) {
    failWrite({ written: false, path: null, error: String(err?.message || err) });
  }
}

/** Solution 2 / 13 refusal shape: nothing moved, nothing written. */
function offRailHaltRefusal(reason, message, extra = {}) {
  return { ok: false, reason, message, ...extra };
}

function haltRecordUnreadableRefusal(problemId, inspected) {
  return offRailHaltRefusal(
    "offrail_halt_record_unreadable",
    `The off-rail halt record for ${problemId} at ${inspected.path ?? "(no path)"} exists but cannot be used (${inspected.error}). `
    + `Nothing was moved or written. Repair the file, or delete it by hand outside rks (which sheds the halt); no rks parameter lifts this refusal.`,
    { recordPath: inspected.path ?? null, error: inspected.error },
  );
}

/**
 * The commit an abort of a halt-lineage session resets to, or null for every other session.
 * Reads the session-start marker and the halt record only; spawns nothing; never throws.
 */
function resolveAbortHaltResetTarget(projectRoot, activeSession) {
  try {
    const resumed = activeSession?.resumedHalt;
    const superseded = activeSession?.supersededHalt;
    if (resumed && typeof resumed === "object" && HEX40_COMMIT.test(String(resumed.commitId ?? ""))) return resumed.commitId;
    if (superseded && typeof superseded === "object" && HEX40_COMMIT.test(String(superseded.commitId ?? ""))) {
      const record = readOffRailHaltRecord(projectRoot, activeSession.problemId);
      if (record && record.commitId === superseded.commitId && activeSession.headCommit === record.sessionStartCommit) return record.commitId;
    }
    return null;
  } catch {
    return null;
  }
}

// END halt-record helpers

/**
 * Classify the story-note gate for rks_guardrails_off.
 *
 * This used to be a single `storyPhase !== 'arch-approved'` test whose subject
 * stayed null in three structurally different situations — note absent from the
 * worktree, note present with no phase field, and a swallowed read/parse throw —
 * all of which reported `story_not_ready` with "(current: not found)". Only the
 * middle one is a phase problem. A note that lives on another branch is a BRANCH
 * problem, and the advice attached to story_not_ready ("run PO → QA → ARCH") is
 * actively wrong for it: the story is frequently already arch-approved elsewhere.
 *
 * Pure by construction — the caller resolves every field and does all fs/git I/O,
 * mirroring the resolveOffRailConfig precedent above, so the reason logic is
 * testable in tests/unit where the purity guard rejects spawn-family calls.
 *
 * @param {object} descriptor
 * @param {string} descriptor.problemId
 * @param {string|null} descriptor.notePath          resolved path the note was looked for at
 * @param {boolean} descriptor.noteExists            whether that path exists in this worktree
 * @param {string|null} descriptor.phase             frontmatter phase, when the note was read
 * @param {Error|string|null} descriptor.readError   read/parse failure, if one occurred
 * @param {string|null} descriptor.archivedNotePath  backlog.z_implemented.* counterpart, if present
 * @param {string|null} descriptor.branch            current branch ('HEAD' when detached)
 * @param {string|null} [descriptor.archVerdict]     frontmatter arch_verdict, when the note was read
 * @param {*} [descriptor.archSubject]               frontmatter arch_subject (the digest ARCH recorded)
 * @param {string|null} [descriptor.currentSubject]  noteSubjectDigest() of the note as it is on disk now
 * @param {string|null} [descriptor.legacySubject]   noteLegacySubjectDigest() of the note on disk now —
 *        an archSubject equal to it was recorded under the pre-canonicalization digest of
 *        the SAME content and is treated as unchanged
 * @param {string|null} [descriptor.preCarveOutSubject] notePreCarveOutSubjectDigest() of the note on
 *        disk now — an archSubject equal to it was recorded before refine-owned content was
 *        carved out of the digest, and is treated as unchanged (same non-empty-string rule)
 * @param {*} [descriptor.archSubjectVersion]        frontmatter arch_subject_version. A current
 *        version (isCurrentArchSubjectVersion) is compared against currentSubject ONLY; anything
 *        else is unversioned and gets the previous condition with v1Subject in place of
 *        currentSubject (backlog.fix.arch-subject-digest-whitespace-robust)
 * @param {string|null} [descriptor.v1Subject]       noteV1SubjectDigest() of the note on disk now —
 *        consulted only for an unversioned arch_subject (same non-empty-string rule)
 *
 * Reason precedence: story_note_unreadable → story_note_not_on_branch → story_not_ready
 * (phase) → story_not_ready (arch_verdict needs-revision) → story_changed_since_arch → ok.
 * The two arch checks are additive: a note with no arch_verdict passes exactly as before,
 * and an approved note with no recorded arch_subject skips the digest comparison.
 * @returns {{ok: true} | {ok: false, reason: string, storyId: string, branch: string|null, notePath: string|null, message: string}}
 */
export function classifyStoryGate({
  problemId,
  notePath = null,
  noteExists = false,
  phase = null,
  readError = null,
  archivedNotePath = null,
  branch = null,
  archVerdict = null,
  archSubject = null,
  currentSubject = null,
  legacySubject = null,
  preCarveOutSubject = null,
  archSubjectVersion = null,
  v1Subject = null,
} = {}) {
  // getCurrentBranch returns the literal 'HEAD' on a detached checkout and null
  // when it cannot resolve at all — both must read as "no branch", not as a name.
  const onBranch = Boolean(branch) && branch !== 'HEAD';
  const branchLabel = onBranch ? `\`${branch}\`` : '(detached HEAD / no current branch)';
  const pathLabel = notePath ?? '<unresolved notes directory>';
  const common = {
    ok: false,
    storyId: problemId,
    branch: branch ?? null,
    notePath,
  };

  // Order matters: a read failure must not be mistaken for an absent note.
  if (readError) {
    const detail = readError?.message ?? String(readError);
    return {
      ...common,
      reason: 'story_note_unreadable',
      message: `Story note for ${problemId} at ${pathLabel} could not be read or parsed on branch ${branchLabel}: ${detail}. Fix or restore the note, then retry.`,
    };
  }

  if (!noteExists) {
    const archivedNote = archivedNotePath
      ? ` A shipped counterpart exists at ${archivedNotePath}, so this story appears to have already shipped and been archived.`
      : '';
    return {
      ...common,
      reason: 'story_note_not_on_branch',
      message: `Story note for ${problemId} is not present in the worktree on branch ${branchLabel} (looked for ${pathLabel}). This is a branch problem, not a phase problem: check out a branch that contains the note, then retry.${archivedNote}`,
    };
  }

  if (phase !== PHASE_GATE_GUARDRAIL) {
    const phaseLabel = phase ? `${phase}` : 'no phase field in frontmatter';
    return {
      ...common,
      reason: 'story_not_ready',
      message: `Story ${problemId} has not reached phase ${PHASE_GATE_GUARDRAIL} (current: ${phaseLabel}). Run PO → QA → ARCH review before using as a problemId.`,
    };
  }

  // backlog.fix.arch-verdict-never-retracts-arch-approved — the phase alone is not
  // evidence of standing. A note can hold phase arch-approved beside an open
  // needs-revision verdict (written by an rks version that never retracted, or by a
  // non-ARCH phase writer — phase is not a reserved field). ARCH has refused it.
  if (archVerdict === 'needs-revision') {
    return {
      ...common,
      reason: 'story_not_ready',
      message: `Story ${problemId} is at phase ${PHASE_GATE_GUARDRAIL} but its arch_verdict is needs-revision: ARCH has refused it. Amend the story to address the ARCH findings, re-run /arch until it is approved, then retry.`,
    };
  }

  // Digest check: the story must still be the story ARCH approved. arch_subject is the
  // content digest rks_arch_verdict recorded; currentSubject is the same helper applied to
  // the note on disk now. Absent arch_subject (older notes) passes; a present non-string
  // cannot be compared and fails closed.
  if (archVerdict === 'approved') {
    const subjectAbsent = archSubject === undefined || archSubject === null || archSubject === '';
    // A digest recorded before backlog.fix.arch-subject-digest-guidance-boundary-whitespace
    // equals the LEGACY digest of unchanged content; accept a match on either digest.
    const legacyMatch = typeof legacySubject === 'string' && legacySubject !== '' && archSubject === legacySubject;
    // Likewise a digest recorded before backlog.fix.arch-subject-digest-excludes-refine-context-sections
    // equals the PRE-CARVE-OUT digest of unchanged content.
    const preCarveOutMatch = typeof preCarveOutSubject === 'string' && preCarveOutSubject !== '' && archSubject === preCarveOutSubject;
    // FINGERPRINT VERSION (backlog.fix.arch-subject-digest-whitespace-robust). A current-version
    // recording is accepted by the current digest only. An unversioned one gets the previous
    // condition exactly, with the version-1 digest in place of currentSubject. The message names
    // the digest the recording was compared against.
    const currentVersion = isCurrentArchSubjectVersion(archSubjectVersion);
    const v1Match = typeof v1Subject === 'string' && v1Subject !== '' && archSubject === v1Subject;
    const changed = currentVersion
      ? typeof archSubject !== 'string' || archSubject !== currentSubject
      : typeof archSubject !== 'string' || (!v1Match && !legacyMatch && !preCarveOutMatch);
    if (!subjectAbsent && changed) {
      const recordedLabel = typeof archSubject === 'string' ? archSubject : `<non-string ${JSON.stringify(archSubject)}>`;
      const comparedLabel = currentVersion ? currentSubject : v1Subject;
      return {
        ...common,
        reason: 'story_changed_since_arch',
        message: `Story ${problemId} has changed since ARCH approved it: recorded arch_subject ${recordedLabel} differs from the current content digest ${comparedLabel}. Re-run /arch on ${problemId} so ARCH reviews the amended story, then retry.`,
      };
    }
  }

  return { ok: true };
}

/**
 * Turn guardrails OFF
 * - Logs session start with scope
 * - scope="all" (default): moves entire hooks/ to hooks.bak/ (backward compatible)
 * - scope="write": moves only write-tier hooks to hooks.bak/, keeps read+system active
 * - scope="read": moves only read-tier hooks (unusual but supported)
 *
 * If problemId is provided:
 * - Loads targetFiles from the story note
 * - Writes a scope file for the enforce-targetfile-scope hook to enforce
 * - Session is scoped to those files only
 *
 * If problemId is null/undefined:
 * - Session is read-only for code (no scoped files = no code writes allowed)
 * - The enforce-targetfile-scope hook will block all code writes
 */
export async function guardrailsOff(projectRoot, reason = "unspecified", scope = "all", problemId = null, projectId = "unknown", options = {}) {
  // backlog.feat.off-rail-halted-ship-resume: the only option read is `resume === true`.
  const resumeRequested = options?.resume === true;
  const hooksPath = path.join(projectRoot, HOOKS_DIR);
  const hooksBakPath = path.join(projectRoot, HOOKS_BAK_DIR);

  // Validate scope
  const validScopes = ["all", "write", "read"];
  if (!validScopes.includes(scope)) {
    return { ok: false, error: `Invalid scope "${scope}". Must be one of: ${validScopes.join(", ")}` };
  }

  // Child projects: Governor sessions may call guardrails_off to disable hooks.
  // The state machine + token gating enforce sequencing with hooks off.
  // No block here — hooks + CLAUDE.md are the Dispatcher-level protection.

  // Resolve per-project offRail config early — off_rail_disabled and invalid_offrail_config
  // must fire before the problemId and story-phase gates (otherwise they're unreachable when a
  // project has offRail.enabled: false and the caller provides a valid problemId).
  const projectJson = loadProjectJson(projectRoot);

  // backlog.feat.content-only-remote.offrail-disabled — content-only, offRail disabled and invalid
  // offRail config are the posture half of evaluateOffRailPathAdmission (the predicate rks_plan_ready
  // also reports, backlog.fix.build-route-conflict-found-before-exec). Content-only is checked first
  // inside it, so a malformed offRail cannot mask the posture. Same reasons, same messages.
  const postureAdmission = evaluateOffRailPathAdmission(projectRoot, null);
  if (!postureAdmission.admitted) {
    return {
      ok: false,
      blocked: true,
      reason: postureAdmission.reason,
      ...(postureAdmission.error !== undefined ? { error: postureAdmission.error } : {}),
      message: postureAdmission.message,
    };
  }

  // Phase gate: a valid arch-approved story ID is required for every off-rail session,
  // except for framework projects (frameworkProject: true) which use the framework-update tier.
  const isFrameworkProject = projectJson?.frameworkProject === true;
  // backlog.feat.guard-change-refused-before-build (AC23): a session with no story is refused on a
  // framework project too. The framework-update tier's deny list did not cover .rks/, .routekit/,
  // packages/hooks/ or packages/mcp-rks/src/, so a no-story session could write guards with no
  // guard check at all. Nothing is written before this return: the hooks stay, no scope is recorded.
  if (!problemId) {
    return {
      ok: false,
      reason: 'problemId_required',
      message: isFrameworkProject
        ? 'An arch-approved story ID is required to start an off-rail session, on a framework project too: a session with no story cannot be checked against the guards it would change. Identify the story this work belongs to (or run the PO Governor to create one), advance it to arch-approved, then retry with the storyId as problemId.'
        : 'An arch-approved story ID is required to start an off-rail session. Identify the story this work belongs to (or run the PO Governor to create one), advance it to arch-approved, then retry with the storyId as problemId.',
    };
  }

  // backlog.feat.off-rail-halted-ship-resume (Solutions 2, 16, 18): two halt-record decisions are made
  // here, before the story gate, because neither may depend on the story's phase. (a) An unreadable
  // record refuses every call, with or without resume. (b) On resume with a present record, the
  // failed-clear retry: admitted only by getOffRailHaltClearRetryEntry and whole-range containment on
  // refs/heads/<baseBranch>, and only with guard state on and no live session. It opens no session.
  const haltInspection = inspectOffRailHaltRecord(projectRoot, problemId);
  if (haltInspection.status === "unreadable") return haltRecordUnreadableRefusal(problemId, haltInspection);
  if (resumeRequested && haltInspection.status === "present") {
    const retryEntry = getOffRailHaltClearRetryEntry({ projectRoot, problemId });
    if (retryEntry) {
      const baseRef = toBranchRef(haltInspection.record.baseBranch);
      const onBase = baseRef.ok
        ? measureHaltedRangeInRef({ projectRoot, record: haltInspection.record, ref: baseRef.ref })
        : { ok: false, error: baseRef.error };
      if (onBase.ok && onBase.containsAll) {
        const retryGuardState = readGuardState(projectRoot);
        let liveSession = null;
        try { liveSession = getActiveSession(projectRoot); } catch { liveSession = { unreadable: true }; }
        if (retryGuardState.active === false || liveSession) {
          // The existing already-off error, unchanged (AC26(e)), plus a statement that the failed-clear
          // retry WAS recognised and was not run. Not `clearRetry`: that key means a retry ran.
          return {
            ok: false,
            error: `Guardrails already off (scope=${retryGuardState.scope || "unknown"})`,
            activeSession: liveSession,
            clearRetryRecognized: true,
            message: `A failed-clear retry of the halt record for ${problemId} was recognised, but it was not run: `
              + "guardrails are already off or an off-rail session is live. Nothing was cleared, appended or moved. "
              + "Finish or abort that session, then call the resume again.",
          };
        }
        const settled = settleOffRailHaltOnLanding({
          projectRoot,
          sessionId: retryEntry.sessionId,
          marker: { problemId: retryEntry.problemId, commitId: retryEntry.commitId, haltedAt: retryEntry.haltedAt },
          landedRef: baseRef.ref,
        });
        return {
          ok: settled.cleared === true,
          resumed: false,
          clearRetry: true,
          haltRecordCleared: settled,
          ...(settled.cleared === true ? {} : { reason: "halt_record_clear_failed" }),
          message: settled.cleared === true
            ? `The halt record for ${problemId} was cleared: its whole halted range is on ${haltInspection.record.baseBranch}. No session was opened and nothing moved.`
            : `The retried clear of the halt record for ${problemId} failed again (${settled.error || settled.reason}). No session was opened and nothing moved.`,
        };
      }
    }
  }
  let storySubjectDigest = null;

  // Verify the story has reached arch-approved phase before enabling writes.
  // I/O happens here; the classification itself is delegated to the pure
  // classifyStoryGate so the reason logic is unit-testable without a worktree.
  if (problemId) {
    let notePath = null;
    let archivedNotePath = null;
    let noteExists = false;
    let phase = null;
    let archVerdict = null;
    let archSubject = null;
    let currentSubject = null;
    let legacySubject = null;
    let preCarveOutSubject = null;
    let archSubjectVersion = null;
    let v1Subject = null;
    let readError = null;

    try {
      const notesDir = resolveNotesDir(projectRoot);
      notePath = path.join(notesDir, `${problemId}.md`);

      const archivedId = problemId.replace(/^backlog\./, 'backlog.z_implemented.');
      if (archivedId !== problemId) {
        const candidate = path.join(notesDir, `${archivedId}.md`);
        if (fs.existsSync(candidate)) archivedNotePath = candidate;
      }

      noteExists = fs.existsSync(notePath);
      if (noteExists) {
        const parsed = parseFrontmatter(fs.readFileSync(notePath, 'utf8'));
        phase = parsed?.data?.phase ?? null;
        archVerdict = parsed?.data?.arch_verdict ?? null;
        archSubject = parsed?.data?.arch_subject ?? null;
        // The fingerprint version of arch_subject, and below the version-1 digest an UNVERSIONED
        // recording is compared against — both in this try block, so a throw from any digest
        // fails closed as story_note_unreadable (backlog.fix.arch-subject-digest-whitespace-robust).
        archSubjectVersion = parsed?.data?.arch_subject_version ?? null;
        // The SAME helper rks_arch_verdict uses to record arch_subject — one hash, one
        // field mapping. A throw here lands in readError (story_note_unreadable), never a pass.
        currentSubject = noteSubjectDigest(parsed);
        // Same try block on purpose: a throw from either digest fails closed as
        // story_note_unreadable.
        legacySubject = noteLegacySubjectDigest(parsed);
        preCarveOutSubject = notePreCarveOutSubjectDigest(parsed);
        v1Subject = noteV1SubjectDigest(parsed);
      }
    } catch (err) {
      // Previously a bare `catch {}` that reclassified every read/parse failure
      // as a missing note. Carry the error through so it gets its own reason.
      readError = err;
    }

    const gate = classifyStoryGate({
      problemId,
      notePath,
      noteExists,
      phase,
      archVerdict,
      archSubject,
      currentSubject,
      legacySubject,
      preCarveOutSubject,
      archSubjectVersion,
      v1Subject,
      readError,
      archivedNotePath,
      branch: getCurrentBranch(projectRoot, { throwOnError: false }),
    });
    if (!gate.ok) return gate;
    storySubjectDigest = currentSubject;
  }

  // backlog.feat.offrail-scope-enforced-both-ends (AC1, AC2): the write scope must be valid before
  // anything else reads it as paths. Runs after the story gate and before path admission and the guard
  // check, so an absolute, `..`, outside-root, wildcard, directory, empty or non-string entry is refused
  // as invalid_scope rather than under whichever later check it happens to trip. Nothing has been
  // written yet: the hooks stay in place and no scope file is recorded. The rks_guardrails_off
  // handler converted the project lease before calling guardrailsOff and rolls that conversion
  // back when guardrailsOff refuses.
  //
  // Fails closed. A note the story gate parsed but this read cannot (it changed or vanished in between)
  // is refused here as invalid_scope, never skipped; a targetFiles that is present but not a list is
  // refused too. An ABSENT or EMPTY targetFiles is refused by the guard check below
  // (guard_targets_unreadable), and the backstop after it refuses again should that check ever clear.
  //
  // `validatedScope` is the ONE list of paths the session is scoped to: path admission, the backstop and
  // allowedFiles all read it, so nothing the validator did not accept can enter the write scope. As a
  // second line, the normaliser's reading of the same raw list must agree with it exactly; if the two
  // ever drift apart the session is refused rather than opened on either reading.
  let validatedScope = null;
  if (problemId) {
    const rawScope = readStoryRawTargetFiles(projectRoot, problemId);
    if (rawScope.status === "unreadable") {
      return invalidScopeRefusal(problemId, [], `Its targetFiles could not be read or parsed (${rawScope.error}), so no write scope can be established.`);
    }
    if (rawScope.status === "not_a_list") {
      return invalidScopeRefusal(problemId, [{ entry: rawScope.value, reason: "targetFiles is not a list" }]);
    }
    if (rawScope.status === "list") {
      const { invalid, accepted } = checkOffRailScopeEntries(projectRoot, rawScope.files);
      if (invalid.length > 0) return invalidScopeRefusal(problemId, invalid);
      const normalized = normalizeTargetFiles(rawScope.files).map((t) => t.path);
      if (normalized.length !== accepted.length || normalized.some((p, i) => p !== accepted[i])) {
        return invalidScopeRefusal(
          problemId,
          [],
          `The validated targetFiles (${JSON.stringify(accepted)}) and the normalised targetFiles `
          + `(${JSON.stringify(normalized)}) disagree, so the write scope is ambiguous.`,
        );
      }
      validatedScope = accepted;
    }
  }

  // For path-predicate check: require problemId + targetFiles. Without targetFiles we can't validate.
  // The path verdict is evaluateOffRailPathAdmission, the predicate rks_plan_ready reports before
  // planning (backlog.fix.build-route-conflict-found-before-exec). Posture refusals already returned above.
  if (problemId) {
    const targetFiles = validatedScope;
    if (targetFiles && targetFiles.length > 0) {
      const pathAdmission = evaluateOffRailPathAdmission(projectRoot, targetFiles);
      if (!pathAdmission.admitted) {
        return {
          ok: false,
          blocked: true,
          reason: pathAdmission.reason,
          guidance: pathAdmission.guidance,
          ...(pathAdmission.roots ? { roots: pathAdmission.roots } : {}),
          message: pathAdmission.message,
        };
      }
    }
  }

  // backlog.feat.guard-change-refused-before-build (AC4, AC10, AC15, AC43): the guard check runs
  // AFTER the story gate and the story's path admission, so a refusal path admission makes keeps its
  // reason (non_core_work and the rest). It sits at the top level, not inside the
  // `targetFiles && targetFiles.length > 0` condition above, because the validated scope is null
  // or an empty list for exactly the stories AC4 and AC15 refuse. It reads the note itself. Nothing
  // has been written yet: on refusal the hooks stay in place and no active scope is recorded.
  {
    const guardIssue = guardCheckIssue(projectRoot, problemId, checkGuardClearance);
    if (guardIssue) {
      return {
        ok: false,
        blocked: true,
        reason: guardIssue.check,
        message: guardIssue.message,
        files: guardIssue.files,
        ...(guardIssue.approvalRecord !== undefined ? { approvalRecord: guardIssue.approvalRecord } : {}),
        ...(guardIssue.command !== undefined ? { command: guardIssue.command } : {}),
        ...(guardIssue.review !== undefined ? { review: guardIssue.review } : {}),
      };
    }
  }

  // backlog.feat.offrail-scope-enforced-both-ends: backstop. A story session is never opened without a
  // validated write scope. The guard check above refuses an absent or empty targetFiles today; this
  // keeps the refusal if that check is ever mocked, relaxed or reordered.
  if (problemId && (!Array.isArray(validatedScope) || validatedScope.length === 0)) {
    return invalidScopeRefusal(problemId, [], "It has no targetFiles, so no write scope can be established.");
  }

  // backlog.fix.anchor-only-edit-story-reaches-build: an existing op:"edit" target with no
  // non-identity SEARCH/REPLACE block has no approved change, so the session would write it
  // unreviewed. Refused here, after the guard check and its no-targetFiles backstop (so their
  // guard_* and invalid_scope reasons are kept) and before tier inference, the already-off
  // checks, the orphaned hooks.bak cleanup, any hook move and any scope file write. The
  // rks_guardrails_off handler converted the project lease before calling guardrailsOff and
  // rolls that conversion back on this refusal. No parameter, environment variable or project
  // config skips it.
  if (problemId && Array.isArray(validatedScope) && validatedScope.length > 0) {
    const anchorOnly = readAnchorOnlyEditTargets(projectRoot, problemId);
    if (anchorOnly.length > 0) return anchorOnlyEditTargetRefusal(problemId, anchorOnly);
    // backlog.fix.unobservable-test-file-refused-before-build: a testFiles entry the ship's full-suite
    // gate cannot observe would halt the ship after the work is done. Refused here, after the
    // anchor-only refusal (which keeps its precedence) and before tier inference, any hook move and any
    // scope file write. No parameter, environment variable or project config skips it.
    const unobservable = readUnobservableTestFiles(projectRoot, problemId);
    if (unobservable.length > 0) return unobservableTestFileRefusal(problemId, unobservable);
  }

  // backlog.feat.offrail-command-rail: the commands this session may run (rks_offrail_run), derived from
  // the story: vitest on its testFiles (shape-checked and frozen), sync-hooks, and its ARCH-reviewed
  // Off-rail Commands section. An invalid scope refuses here, after the anchor-only and unobservable
  // refusals (which keep their precedence) and before tier inference, any hook move and any scope file
  // write. No parameter, environment variable or project config skips it.
  let commandScope = null;
  if (problemId) {
    commandScope = readStoryCommandScope(projectRoot, problemId);
    if (commandScope.invalid.length > 0) return invalidCommandScopeRefusal(problemId, commandScope.invalid);
  }

  // --- Tier inference ---
  // Determines which permission tier applies and populates denyList for framework-update.
  let tier;
  let denyList = null;
  if (problemId) {
    tier = 'build-only';
  } else if (projectJson !== null) {
    if (projectJson.frameworkProject === true) {
      tier = 'framework-update';
      denyList = buildFrameworkDenyList();
    } else {
      return {
        ok: false,
        reason: 'no_tier_available',
        message: 'guardrails-off requires a problemId (build-only) or frameworkProject: true in .rks/project.json (framework-update). No tier available.',
      };
    }
  } else {
    // No project.json — backward-compatible read-only session
    tier = 'read-only';
  }

  // Check if already off via state file
  const currentState = readGuardState(projectRoot);
  if (currentState.active === false) {
    const activeSession = getActiveSession(projectRoot);
    return {
      ok: false,
      error: `Guardrails already off (scope=${currentState.scope || "unknown"})`,
      activeSession,
    };
  }

  // Check if hooks.bak exists — may be a live off-session OR an orphan from a prior crash
  if (fs.existsSync(hooksBakPath)) {
    const activeSession = getActiveSession(projectRoot);
    if (activeSession) {
      // Live session: block as before — this is a real concurrent conflict
      return {
        ok: false,
        error: "Guardrails already off — hooks.bak exists. Call rks_guardrails_on to restore.",
        activeSession,
      };
    }
    // Orphan hooks.bak (no active session recorded): restore tiers then clean
    try {
      for (const tier of ['write', 'read']) {
        const src = path.join(hooksBakPath, tier);
        const dst = path.join(hooksPath, tier);
        if (fs.existsSync(src) && !fs.existsSync(dst)) {
          fs.renameSync(src, dst);
        }
      }
      fs.rmSync(hooksBakPath, { recursive: true, force: true });
      recordHooksBakRemoval(projectRoot, {
        component: "guardrailsOff",
        sessionId: null,
        reason: "guardrailsOff orphan cleanup: hooks.bak present with guard state on and no open session; tiers restored and hooks.bak removed",
        projectId,
      });
      console.error(`[guardrails] Auto-recovered orphan hooks.bak at ${hooksBakPath} (no active session found)`);
      try {
        const collector = ensureTelemetryStorage(projectRoot);
        collector.emit("guardrails.orphan_cleanup", projectId, {
          hooksBakPath,
          reason: "no_active_session",
        });
        await collector.flush();
      } catch (e) { /* telemetry is best-effort */ }
    } catch (e) {
      return {
        ok: false,
        error: `Failed to auto-recover orphan hooks.bak: ${e.message}`,
      };
    }
  }


  // Check if hooks directory exists
  if (!fs.existsSync(hooksPath)) {
    return {
      ok: false,
      error: "Guardrails infrastructure broken - hooks directory missing",
      severity: "critical",
      recovery: [
        "1. Restore from git: git checkout HEAD~10 -- .routekit/hooks/",
        "2. Or from template: cp -r templates/generic/.routekit/hooks/ .routekit/",
        "3. Commit the restored hooks before continuing"
      ],
    };
  }

  // Get git state
  const gitState = getGitState(projectRoot);
  // backlog.fix.offrail-session-refuses-unreadable-git-state: a session opened on a failed read would
  // take the hooks away with no start commit and record the tree as clean. Refuse before the hooks
  // move or any session file is written. No git field is returned: none was observed.
  if (gitState.error) {
    return {
      ok: false,
      reason: "git_state_unreadable",
      message:
        `Cannot open an off-rail session: the git state could not be read (${gitState.error.trim()}). Guardrails are still on. `
        + `Fix the git error, then retry. The folder must be a git repository with at least one commit.`,
    };
  }

  // backlog.feat.off-rail-halted-ship-resume (Solutions 2, 13, 19): the resume checks, and the plain
  // off over a halted story, run only here, after every existing precondition passed. Each refusal
  // returns before the hooks move or any session file is written; the record stays byte-identical.
  let haltResume = null; // { kind: "resumed"|"superseded", record, headCommit }
  if (problemId && haltInspection.status === "absent" && resumeRequested) {
    return offRailHaltRefusal(
      "resume_no_halt_record",
      `There is no off-rail halt record for ${problemId} (${haltInspection.path}), so there is nothing to resume. Nothing was moved or written. Open a plain session instead.`,
      { recordPath: haltInspection.path },
    );
  }
  if (problemId && haltInspection.status === "present") {
    const record = haltInspection.record;
    const storyDigestNow = offRailStoryDigest(storySubjectDigest, validatedScope);
    const resumeCall = `rks_guardrails_off({ projectId: ${JSON.stringify(projectId)}, problemId: ${JSON.stringify(problemId)}, reason, resume: true })`;
    if (resumeRequested) {
      if (record.storyDigest !== storyDigestNow) {
        return offRailHaltRefusal(
          "resume_story_changed",
          `Story ${problemId} changed since its off-rail ship halted (its content or targetFiles digest differs from the halt record). A resume never re-derives or widens the scope. Amend the story through PO, QA and ARCH and open a new session; the halted commits stay on ${record.recoveryLocation.branch}.`,
          { recordPath: haltInspection.path },
        );
      }
      const recordedScopeValid = Array.isArray(record.allowedFiles) && record.allowedFiles.length > 0
        && record.allowedFiles.every((f) => typeof f === "string" && f.length > 0)
        && typeof record.allowedFilesDigest === "string"
        && record.allowedFilesDigest === offRailAllowedFilesDigest(record.allowedFiles)
        && canonicalJson(record.allowedFiles) === canonicalJson(validatedScope);
      if (!recordedScopeValid) {
        return offRailHaltRefusal(
          "resume_scope_invalid",
          `The scope recorded in the halt record for ${problemId} is missing, altered or differs from the story's validated targetFiles. Nothing was moved or written.`,
          { recordPath: haltInspection.path },
        );
      }
      const recoveryBranch = record.recoveryLocation.branch;
      const recoveryRef = toBranchRef(recoveryBranch);
      const tip = recoveryRef.ok
        ? measureHaltedRangeInRef({ projectRoot, record, ref: recoveryRef.ref })
        : { ok: false, error: recoveryRef.error };
      if (!tip.ok || tip.sha !== record.commitId) {
        return offRailHaltRefusal(
          "resume_tip_mismatch",
          `The recovery branch ${recoveryBranch} does not point at the recorded commit ${record.commitId} (${tip.ok ? `it points at ${tip.sha}` : tip.error}). Nothing was moved or written.`,
          { recordPath: haltInspection.path, branch: recoveryBranch, expected: record.commitId, observed: tip.ok ? tip.sha : null },
        );
      }
      const checkout = spawnSync("git", ["checkout", "--quiet", recoveryBranch, "--"], { cwd: projectRoot, encoding: "utf8", timeout: 60_000 });
      const symbolic = spawnSync("git", ["symbolic-ref", "--quiet", "HEAD"], { cwd: projectRoot, encoding: "utf8", timeout: HALT_GIT_TIMEOUT_MS });
      const headNow = spawnSync("git", ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], { cwd: projectRoot, encoding: "utf8", timeout: HALT_GIT_TIMEOUT_MS });
      const onRef = symbolic.error || symbolic.status !== 0 ? null : String(symbolic.stdout || "").trim();
      const atCommit = headNow.error || headNow.status !== 0 ? null : String(headNow.stdout || "").trim();
      if (checkout.error || checkout.status !== 0 || onRef !== recoveryRef.ref || atCommit !== record.commitId) {
        return offRailHaltRefusal(
          "resume_tip_mismatch",
          `After checking out ${recoveryBranch}, HEAD is ${onRef ?? "(detached or unreadable)"} at ${atCommit ?? "(unreadable)"}, not ${recoveryRef.ref} at ${record.commitId}`
          + `${checkout.status !== 0 || checkout.error ? ` (checkout: ${(checkout.stderr || "").trim() || checkout.error?.message || `exit ${checkout.status}`})` : ""}. No session was opened and no hook moved.`,
          { recordPath: haltInspection.path, branch: recoveryBranch, headRef: onRef, headCommit: atCommit },
        );
      }
      const after = getGitState(projectRoot);
      if (after.error) {
        return { ok: false, reason: "git_state_unreadable", message: `The git state could not be read after checking out ${recoveryBranch} (${after.error.trim()}). No session was opened and no hook moved.` };
      }
      Object.assign(gitState, after);
      haltResume = { kind: "resumed", record, headCommit: record.sessionStartCommit };
    } else {
      if (record.storyDigest === storyDigestNow) {
        return offRailHaltRefusal(
          "halt_record_requires_resume",
          `Story ${problemId} has an off-rail halt record (${record.haltReason}, halted ${record.haltedAt}) and has not changed since. Fix the cause in a resumed session: ${resumeCall}. Nothing was moved or written.`,
          { recordPath: haltInspection.path, resumeCall },
        );
      }
      const inHead = measureHaltedRangeInRef({ projectRoot, record, ref: "HEAD" });
      if (!inHead.ok) {
        return offRailHaltRefusal(
          "halted_range_unmeasurable",
          `Whether HEAD holds the halted range of ${problemId} could not be measured (${inHead.error}). Nothing was moved or written.`,
          { recordPath: haltInspection.path },
        );
      }
      if (inHead.containsAny && !inHead.containsAll) {
        return offRailHaltRefusal(
          "halted_range_partial",
          `HEAD holds part of the halted range of ${problemId} but not all of it (total ${inHead.total}, missing ${inHead.missing}, HEAD ${inHead.sha}). Nothing was moved or written.`,
          { recordPath: haltInspection.path, total: inHead.total, missing: inHead.missing, sha: inHead.sha },
        );
      }
      haltResume = { kind: "superseded", record, headCommit: inHead.containsAny ? record.sessionStartCommit : gitState.head };
    }
  }

  // Create session entry
  const sessionId = randomUUID();
  const session = {
    sessionId,
    startedAt: new Date().toISOString(),
    reason,
    scope,
    branch: gitState.branch,
    // A resumed session, and an amended-route session whose HEAD holds the halted commits, start at the
    // recorded session-start commit, so every halted commit is inside the range the gates review.
    headCommit: haltResume ? haltResume.headCommit : gitState.head,
    // backlog.fix.ship-refuses-story-changed-since-arch (AC12): the commit whose story note the off-rail ship
    // compares the note with. It is the halt record's sessionStartCommit for a resumed session
    // (haltResume.kind === "resumed"), read from the record itself rather than through headCommit, and the HEAD
    // this session opens on for every other session, including an amended-route session (the story changed
    // since its halt and this session was admitted against the amended note), whose headCommit is the recorded
    // session-start commit.
    storyNoteBaseCommit: haltResume && haltResume.kind === "resumed" ? haltResume.record.sessionStartCommit : gitState.head,
    dirtyAtStart: gitState.dirty,
    // The PRE-SESSION DIRTY MANIFEST. Captured here, from `getGitState` above, BEFORE
    // this function performs any mutation of its own — before the .routekit/hooks ->
    // .routekit/hooks.bak relocation and before the scope-file write. Capturing it later
    // would record a non-empty manifest for a session that opened clean, because the hook
    // tiers are tracked, and every abort call site in the corpus would then refuse.
    //
    // EMPTY ARRAY and ABSENT are different answers and must stay distinguishable: `[]`
    // means measured-and-clean, an absent key means a session opened before this field
    // existed. guardrailsAbort keys its legacy branch on exactly that distinction.
    preExistingDirty: gitState.dirtyPaths,
    problemId: problemId || null,
  };

  // Load targetFiles if problemId provided (for scoped writes)
  let allowedFiles = null;
  let writeMode = "read-only"; // Default: no code writes allowed

  if (problemId) {
    // Exactly the entries the scope check accepted (backlog.feat.offrail-scope-enforced-both-ends):
    // the note is not re-read here, so the scope recorded is the scope that was validated.
    const targetFiles = validatedScope;
    if (targetFiles && Array.isArray(targetFiles) && targetFiles.length > 0) {
      // A resume carries the halt record's scope forward (verified deep-equal to targetFiles above).
      allowedFiles = haltResume?.kind === "resumed" ? [...haltResume.record.allowedFiles] : [...targetFiles];
      writeMode = "scoped";
      session.allowedFiles = allowedFiles;
      // Recorded so a halt record can carry the scope and story digests taken at rks_guardrails_off.
      session.allowedFilesDigest = offRailAllowedFilesDigest(allowedFiles);
      session.storyDigest = offRailStoryDigest(storySubjectDigest, validatedScope);
    } else {
      // problemId provided but no targetFiles found - warn but continue
      session.warning = `Story ${problemId} has no targetFiles defined. Session is read-only for code.`;
    }
  } else if (tier === 'framework-update') {
    writeMode = 'deny-list';
  }
  session.writeMode = writeMode;

  // Write scope file for enforce-targetfile-scope hook
  const scopeData = {
    sessionId,
    problemId: problemId || null,
    tier,
    allowedFiles,
    denyList,
    writeMode,
    startedAt: session.startedAt,
    reason,
    preExistingDirty: session.preExistingDirty,
    // backlog.feat.offrail-command-rail: the commands rks_offrail_run may run, derived above.
    commands: commandScope ? commandScope.commands : [],
    commandsUnavailable: commandScope ? commandScope.unavailable : [],
  };
  // The digest lives on the session (guard state, appended to the session log below), never in the
  // scope file it protects.
  session.commandScopeDigest = commandScopeDigest(scopeData.commands);
  const scopePath = writeScopeFile(projectRoot, scopeData);
  session.scopeFile = scopePath;

  // Write guardrails state file — hooks check this to decide enforcement
  const disabledTiers = scopeToDisabledTiers(scope);
  try {
    // Enumerate hooks from tier subdirectories
    const manifest = loadHooksManifest(projectRoot);
    const hooksByTier = { system: [], write: [], read: [] };
    for (const tier of ['system', 'write', 'read']) {
      const tierDir = path.join(hooksPath, tier);
      if (fs.existsSync(tierDir)) {
        hooksByTier[tier] = fs.readdirSync(tierDir).filter(f => f.endsWith('.mjs'));
      }
    }
    const allHooks = [...hooksByTier.system, ...hooksByTier.write, ...hooksByTier.read];

    // Determine which hooks are effectively disabled by scope
    const disabledHooks = allHooks.filter(f => {
      const name = f.replace(".mjs", "");
      const tier = getHookTier(manifest, name);
      return disabledTiers.includes(tier);
    });

    writeGuardState(projectRoot, {
      active: false,
      scope,
      sessionId,
      sessionType: null,
      reason,
      disabledTiers,
    });

    // Atomic tier-directory renames — system/ always stays
    if (!fs.existsSync(hooksBakPath)) {
      fs.mkdirSync(hooksBakPath, { recursive: true });
    }
    const movedHooks = [];
    for (const tier of RELOCATABLE_TIERS) {
      if (!disabledTiers.includes(tier)) continue;
      const src = path.join(hooksPath, tier);
      const dst = path.join(hooksBakPath, tier);
      if (fs.existsSync(src)) {
        fs.renameSync(src, dst);
        movedHooks.push(...(hooksByTier[tier] || []));
      }
    }
    session.movedHooks = movedHooks;

    // Every write/ and read/ hook imports the shared helper by RELATIVE path
    // ("../system/hook-output.mjs"). Once a tier dir is relocated under
    // hooks.bak/, that specifier resolves to hooks.bak/system/ — which does not
    // exist, because system/ deliberately stays live. Node then fails the hook
    // with ERR_MODULE_NOT_FOUND and exits 1 before any hook logic runs, which is
    // what made every deployed-hook test red for the duration of a session.
    //
    // COPY system/ alongside the relocated tiers so the relative import still
    // resolves. It MUST be a real directory, never a symlink: guardrailsAbort
    // rm -rf's the live hooks/ tree before renaming hooks.bak onto it, so a
    // symlink there would destroy the real system/ hooks. It must also be a
    // system/ SUBDIRECTORY, never flat files — the legacy restore branch treats
    // flat .mjs under hooks.bak/ as tier-less hooks and injects them into a live
    // tier dir. The live system/ tier keeps executing from hooks/system/; this
    // copy exists solely so relocated hooks can resolve their imports.
    //
    // Every close path (guardrailsOn's trailing cleanup, guardrailsAbort, and
    // orphan recovery) already removes hooks.bak/ wholesale, so nothing new is
    // required to undo this — which also makes it safe when a session opened by
    // older code is closed by this one, and vice versa. Those filters test the
    // TIER names and never 'system', so they hold for any number of siblings.
    // (backlog.fix.off-rail-hook-loadability)
    //
    // GENERALISED from the single name 'system' by
    // backlog.fix.unit-tier-offrail-hermeticity. The original mirrored exactly
    // one hard-coded sibling. It was never a list that lost an entry — it was
    // `path.join(hooksBakPath, 'system')` — so every sibling added to the
    // deployed tree AFTER 0.38.0 silently reopened the hole. `lib/` did exactly
    // that (vendored shared modules, reaching the deployed tree via
    // scripts/sync-hooks.mjs), leaving 14 relocatable hooks importing
    // '../lib/session-state.mjs' unloadable for the duration of every session.
    //
    // DERIVED, NOT ENUMERATED. The siblings are whatever is NOT a relocatable
    // tier, so a future sibling is covered on the day it lands and no one has to
    // remember this code exists. Note scripts/sync-hooks.mjs:84 models the same
    // distinction with the opposite polarity — `exclude: ["lib"]` names the
    // sibling, so a new sibling becomes a false-positive orphan there. Naming the
    // tiers and deriving the rest is the polarity that does not carry that defect
    // forward.
    //
    // isDirectory() IS LOAD-BEARING: the legacy restore branch treats a flat .mjs
    // at the hooks.bak root as a tier-less hook and renames it INTO a live tier
    // directory, so mirroring a stray file would inject it into hooks/.
    if (movedHooks.length > 0) {
      for (const entry of fs.readdirSync(hooksPath, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        if (RELOCATABLE_TIERS.includes(entry.name)) continue;
        const siblingSrc = path.join(hooksPath, entry.name);
        const siblingDst = path.join(hooksBakPath, entry.name);
        if (!fs.existsSync(siblingDst)) {
          fs.cpSync(siblingSrc, siblingDst, { recursive: true });
        }
      }
    }

    session.disabledHooks = disabledHooks;
    session.hookCount = allHooks.length;
  } catch (e) {
    return {
      ok: false,
      error: `Failed to write guardrails state: ${e.message}`,
    };
  }

  // backlog.feat.off-rail-halted-ship-resume (Solutions 12, 13): the marker, copied only from the
  // validated halt record, on the session-start entry; mirrored in the in-process registry below.
  const haltMarker = haltResume
    ? { problemId: haltResume.record.problemId, commitId: haltResume.record.commitId, haltedAt: haltResume.record.haltedAt }
    : null;
  if (haltResume?.kind === "resumed") session.resumedHalt = haltMarker;
  if (haltResume?.kind === "superseded") session.supersededHalt = haltMarker;

  // Log session start
  const logPath = appendSessionLog(projectRoot, session);
  if (haltMarker) OFFRAIL_RESUME_MARKERS.set(sessionId, { kind: haltResume.kind, ...haltMarker });

  // Emit telemetry
  try {
    const collector = ensureTelemetryStorage(projectRoot);
    collector.emit("guardrails.off", projectId, {
      sessionId,
      reason,
      scope,
      branch: gitState.branch,
      headCommit: gitState.head,
      dirtyAtStart: gitState.dirty,
      disabledHooks: session.disabledHooks,
      problemId: problemId || null,
      writeMode,
      allowedFiles: allowedFiles?.length || 0,
    });
    await collector.flush(); // Flush immediately for critical events
  } catch (e) { /* telemetry is best-effort */ }

  const scopeMsg = scope === "all" ? "" : ` (scope=${scope})`;
  const writeModeMsg = writeMode === "scoped"
    ? ` Writes scoped to ${allowedFiles.length} file(s) from story ${problemId}.`
    : " Session is READ-ONLY for code (no problemId).";

  return {
    ok: true,
    sessionId,
    scope,
    tier,
    startedAt: session.startedAt,
    headCommit: gitState.head,
    branch: gitState.branch,
    disabledHooks: session.disabledHooks,
    problemId: problemId || null,
    writeMode,
    allowedFiles,
    denyList,
    scopeFile: session.scopeFile,
    logPath,
    ...(haltResume
      ? {
        resumed: haltResume.kind === "resumed",
        sessionStartCommit: session.headCommit,
        ...(haltResume.kind === "resumed" ? { resumedHalt: haltMarker } : { supersededHalt: haltMarker }),
      }
      : {}),
    message: `Guardrails OFF${scopeMsg}.${writeModeMsg} Session ${sessionId.slice(0, 8)} started.${haltResume?.kind === "resumed"
      ? ` Resumed the halted ship of ${problemId} on ${gitState.branch} at ${haltResume.record.commitId.slice(0, 8)}; rks_guardrails_on re-runs every gate.`
      : haltResume ? ` The halt record of ${problemId} is kept (amended story); rks_guardrails_on re-runs every gate.` : ""} Remember to call rks_guardrails_on when done.`,
    ...(session.warning ? { warning: session.warning } : {}),
  };
}

// backlog.fix.guardrails-off-handler-requires-session: an active off-rail session is shipped
// (guardrailsOn) or discarded (guardrailsAbort) only by the session that opened it. Ownership is the
// project lease held off-rail by the caller's token (checkLease at leaseRoot), the same check
// guardrailsReviewPreview makes. Returns null for the owner, otherwise the refusal to return.
// A refusal writes nothing: the hooks stay relocated, and the guard state, scope file, session log
// and lease are left as found.
// Applied only when the caller passes requireOffRailOwner: true. The rks_guardrails_on and
// rks_guardrails_abort handlers (handlers/governance.mjs) always pass it. The in-process hook
// restores of rks_exec (exec.mjs reenableGuardrailsAfterExec, and the exec rollback in
// test-runner.mjs) pass skipAutoShip: true and not this flag: they end rks_exec's own session and
// ship or discard nothing. A static test pins that caller set, so a new caller fails the suite.
function offRailOwnerRefusal(projectRoot, options, verb) {
  if (options?.requireOffRailOwner !== true) return null;
  const token = typeof options?.token === "string" && options.token !== "" ? options.token : null;
  let lease = null;
  try {
    lease = token ? checkLease({ projectRoot: options.leaseRoot ?? projectRoot, token }) : null;
  } catch {
    lease = null;
  }
  if (lease && lease.status === "held" && lease.offRail === true) return null;
  return {
    ok: false,
    reason: "not_off_rail_owner",
    hooksRestored: false,
    message: `This governor token does not hold the project lease off-rail, so it does not own the active off-rail session. Only the session that called rks_guardrails_off may ${verb} it: pass that session's _governorToken. Nothing was ${verb === "ship" ? "committed, pushed or merged" : "discarded"}, and guardrails are still off.`,
  };
}

/**
 * ABORT an off-rail session WITHOUT shipping.
 *
 * The discard exit that rks_guardrails_on (which ALWAYS commits/ships) never provided.
 * Throws away working-tree changes by `git reset --hard` to the session's headCommit plus
 * `git clean -fd` for new untracked files, and restores the guardrails hooks, with NO
 * commit, branch, merge, or push.
 *
 * "Since the session started" is NOT enforced by the reset — the reset targets a COMMIT,
 * so it takes anything uncommitted, including work that predated the session. That scope
 * is enforced instead by the PRE-SESSION DIRTY MANIFEST recorded at session open and by
 * the refusal below: if the tree was already dirty when the session opened, this returns
 * `ok: false` and discards nothing unless the caller passes `discardPreExisting: true`.
 * See backlog.fix.guardrails-abort-discards-pre-session-work.
 *
 * Hook restoration is a FILESYSTEM restore from hooks.bak/, and it is authoritative: the
 * relocated tiers are moved back with moveHookTiersFromBak (the same helper guardrailsOn uses)
 * BEFORE any reset. Nothing assumes the hooks are in git — on a content-only remote
 * `.routekit/` is excluded, the reset recreates nothing, and hooks.bak/ is the only copy.
 * So the abort fails closed, with no reset, when the move throws (`hook_restore_failed`) or
 * when hooks.bak/ is gone while the relocated tiers are absent (`hooks_backup_missing`).
 * After the reset and clean, every tier the restore moved must be a directory under
 * .routekit/hooks/; only then is hooks.bak/ removed and the guard state cleared
 * (otherwise `hooks_missing_after_abort`). `hooksRestored`, `restoredTiers` and the message
 * are derived from that verification, not asserted.
 *
 * Note `git clean -fd` (no -x) preserves gitignored paths (node_modules, .env, .rks/rag, and the
 * session log/state under .rks/ which we clear explicitly) — only session-created source files go.
 */
export async function guardrailsAbort(projectRoot, options = {}, projectId = "unknown") {
  const hooksPath = path.join(projectRoot, HOOKS_DIR);
  const hooksBakPath = path.join(projectRoot, HOOKS_BAK_DIR);

  const currentState = readGuardState(projectRoot);
  if (currentState.active !== false) {
    return { ok: false, error: "Guardrails are already on — there is no off-rail session to abort." };
  }

  const activeSession = getActiveSession(projectRoot);

  // No tracked session (orphan hooks.bak): restore hooks, clear state, but DO NOT discard —
  // without a recorded headCommit we cannot safely decide what to reset to.
  if (!activeSession || !activeSession.headCommit) {
    let hooksRestored = false;
    try {
      if (fs.existsSync(hooksBakPath)) {
        if (fs.existsSync(hooksPath)) fs.rmSync(hooksPath, { recursive: true, force: true });
        fs.renameSync(hooksBakPath, hooksPath);
        hooksRestored = true;
        recordHooksBakRemoval(projectRoot, {
          component: "guardrailsAbort",
          sessionId: activeSession?.sessionId ?? currentState.sessionId ?? null,
          reason: "guardrailsAbort orphan branch (no session headCommit): renamed hooks.bak back to .routekit/hooks",
          projectId,
        });
      } else {
        // hooks.bak missing — fail closed, same policy as guardrailsOn: no template install,
        // guard state stays active=false, provenance reported (record or explicit null).
        return {
          ...hooksBackupMissingResult(projectRoot, {
            sessionId: activeSession?.sessionId ?? currentState.sessionId ?? null,
            sinceIso: activeSession?.startedAt ?? null,
            component: "guardrailsAbort",
          }),
          aborted: false,
        };
      }
    } catch (e) {
      return { ok: false, error: `Abort: no active session and hook restore failed: ${e.message}` };
    }
    clearGuardState(projectRoot);
    removeScopeFile(projectRoot);
    return {
      ok: true,
      aborted: true,
      hooksRestored,
      warning: "No active session found — hooks restored, but nothing was discarded (no session headCommit to reset to).",
    };
  }

  const ownerRefusal = offRailOwnerRefusal(projectRoot, options, "discard");
  if (ownerRefusal) return { ...ownerRefusal, aborted: false };

  // ── PRE-SESSION WORK GATE ──────────────────────────────────────────────────────────
  // backlog.fix.guardrails-abort-discards-pre-session-work
  //
  // The reset below targets the session's START COMMIT, so it destroys uncommitted work
  // that PREDATES the session and was never this session's to discard. That is not
  // hypothetical: an abort on 2026-09-05 took an uncommitted archive rename and a
  // never-committed research note with it, and neither was recoverable.
  //
  // A path-scoped reset cannot fix this. The overlap case — a path dirty at open AND
  // modified during the session — has no correct narrow answer: resetting it destroys the
  // pre-session work, skipping it leaves session work behind, so the abort is not an
  // abort. Refusal plus an explicit opt-in is the only shape that stays honest.
  //
  // ORDERING MATTERS TWICE. This sits AFTER the orphan early-return, so a session with no
  // headCommit keeps its warn-and-restore behaviour. And it sits BEFORE the hook
  // relocation below, so a refusal leaves the hooks EXACTLY as found — a half-abort that
  // restores hooks and then declines the discard leaves the caller in a state neither
  // rks_guardrails_on nor a retried abort describes.
  //
  // The refusal returns WITHOUT clearing guard state, so the session stays ACTIVE and an
  // immediate retry with discardPreExisting: true succeeds without re-opening it.
  const preExisting = activeSession.preExistingDirty;
  const manifestAbsent = preExisting === undefined || preExisting === null;

  if (options?.discardPreExisting !== true) {
    if (manifestAbsent) {
      // LEGACY session, opened before the manifest existed. Refuse only if the record
      // ALSO cannot establish the tree was clean — a CONJUNCTION, not an unconditional
      // gate. `dirtyAtStart` is truthful on legacy records, so refusing on every one of
      // them would WEDGE the session: guardrails are already off, it cannot be reopened,
      // and the only escape would be an opt-in to destroying nothing.
      if (activeSession.dirtyAtStart !== false) {
        return {
          ok: false,
          aborted: false,
          reason: "pre_session_state_unknown",
          sessionId: activeSession.sessionId,
          // NULL, not []. Reporting an empty list here would present an absence of
          // measurement as an observation of cleanliness.
          preExistingDirty: null,
          error:
            "This session predates the pre-session dirty manifest, and its record does not establish that the tree was clean when it opened. The specific paths are UNKNOWN. Refusing to discard: the reset targets the session's start commit and could destroy work that was never this session's.",
          hint: "Inspect the working tree yourself (git status), commit or stash anything worth keeping, then re-run with discardPreExisting: true.",
        };
      }
      // dirtyAtStart === false — provably clean at open. Nothing pre-session to protect,
      // so fall through to the unchanged discard.
    } else if (preExisting.length > 0) {
      return {
        ok: false,
        aborted: false,
        reason: "pre_session_work_present",
        sessionId: activeSession.sessionId,
        preExistingDirty: preExisting,
        error: `Refusing to discard: ${preExisting.length} path(s) were already modified when this session opened and are not this session's to throw away.`,
        hint: "Commit or stash those paths, then retry — or re-run with discardPreExisting: true to destroy them deliberately.",
      };
    }
  }

  // backlog.feat.off-rail-halted-ship-resume (Solution 7): an abort of a resumed (or amended-route)
  // session never discards the halted commits. A resumed session started on the recovery location at
  // the recorded commit, so it resets there; an amended-route session whose start commit is the
  // record's session-start commit (HEAD held the halted range) resets there too. Every other session
  // resets to its start commit exactly as before.
  const abortHaltReset = resolveAbortHaltResetTarget(projectRoot, activeSession);
  const headCommit = abortHaltReset ?? activeSession.headCommit;
  const gitBefore = getGitState(projectRoot);

  // Restore the relocated hook tiers BEFORE detecting what is about to be
  // discarded — same ordering defect as guardrailsOn. While off-rail, the write
  // and read tiers live in the gitignored .routekit/hooks.bak/, so every tracked
  // hook file reads as a DELETION and inflates changesDiscarded with phantoms
  // that were never session work. Doing it first is what makes the reported number honest.
  //
  // AUTHORITATIVE, FAIL-CLOSED (backlog.fix.guardrails-abort-restores-hooks-from-filesystem).
  // The reset below recreates the tiers only when they are git-tracked; on a content-only
  // remote (`.routekit/` in .git/info/exclude) it recreates nothing and hooks.bak/ is the ONLY
  // copy. So a restore failure returns BEFORE any reset, leaving guard state active=false and
  // hooks.bak/ in place so a retry is possible.
  let movedTiers = [];
  if (fs.existsSync(hooksBakPath)) {
    try {
      ({ movedTiers } = moveHookTiersFromBak(projectRoot, hooksBakPath, hooksPath));
    } catch (e) {
      return {
        ok: false,
        aborted: false,
        reason: "hook_restore_failed",
        sessionId: activeSession.sessionId,
        hooksRestored: false,
        error: `hook_restore_failed: moving the relocated hook tiers out of .routekit/hooks.bak failed: ${e.message}`,
        recovery:
          "Nothing was discarded: no git reset or clean ran, .routekit/hooks.bak was kept and the off-rail session is still open " +
          "(guard state active=false). Resolve the filesystem issue, then retry rks_guardrails_abort.",
      };
    }
  } else {
    // hooks.bak/ is gone. Fail closed when the tiers the session relocated are also absent
    // from .routekit/hooks/ — the reset cannot be trusted to bring them back. A session that
    // recorded relocating NO hook files (movedHooks: []) had nothing to lose.
    const relocatedTiers = Array.isArray(activeSession.movedHooks) && activeSession.movedHooks.length === 0
      ? []
      : RELOCATABLE_TIERS.filter((t) =>
          !Array.isArray(currentState.disabledTiers) || currentState.disabledTiers.length === 0
            ? true
            : currentState.disabledTiers.includes(t));
    const absent = relocatedTiers.filter((t) => !isDirectory(path.join(hooksPath, t)));
    if (absent.length > 0) {
      return {
        ...hooksBackupMissingResult(projectRoot, {
          sessionId: activeSession.sessionId,
          sinceIso: activeSession.startedAt ?? null,
          component: "guardrailsAbort",
        }),
        aborted: false,
      };
    }
  }

  const changes = getChangedFilesSince(projectRoot, headCommit);
  // An errored count is NOT a clean tree. The abort still proceeds — the hard
  // reset below repairs the worktree either way — but `changesDiscarded: 0` would
  // be a lie, so the error travels with the count to the log, telemetry and the
  // caller instead of being swallowed.
  const changeCountError = changes.error || null;

  // DISCARD via a hard reset to the session-start commit (the hook tiers were already
  // restored from hooks.bak above; for git-tracked hooks the reset lands headCommit's bytes).
  try {
    execSync(`git reset --hard ${headCommit}`, { cwd: projectRoot, encoding: "utf8" });
    // The rail's own untracked state (a halt record, a finding dispute) is never cleaned away.
    execSync("git clean -fd -e .rks/state/offrail-halts/ -e .rks/state/finding-disputes/", { cwd: projectRoot, encoding: "utf8" });
  } catch (e) {
    return {
      ok: false,
      error: `Abort failed during discard (git reset --hard ${headCommit.slice(0, 8)}): ${e.message}`,
      recovery: "Working tree may be partially reset and hooks may still be off. Resolve git state manually, then retry rks_guardrails_abort or rks_guardrails_on.",
    };
  }

  // VERIFY before deleting the backup: every tier the restore moved must be a directory under
  // .routekit/hooks/ after the reset and clean. The set is the movedTiers moveHookTiersFromBak
  // returned (empty passes vacuously — nothing was relocated), never the full RELOCATABLE_TIERS.
  // On a miss, hooks.bak/ is KEPT and the guard state is NOT cleared, so nothing reports a
  // restore that did not happen.
  const missingTiers = movedTiers.filter((t) => !isDirectory(path.join(hooksPath, t)));
  if (missingTiers.length > 0) {
    return {
      ok: false,
      aborted: false,
      reason: "hooks_missing_after_abort",
      sessionId: activeSession.sessionId,
      resetToCommit: headCommit,
      changesDiscarded: changes.total,
      ...(changeCountError ? { changeCountError } : {}),
      hooksRestored: false,
      restoredTiers: movedTiers.filter((t) => !missingTiers.includes(t)),
      missingTiers,
      error:
        `hooks_missing_after_abort: the working tree was reset to ${headCommit.slice(0, 8)}, but relocated hook tier(s) ` +
        `${missingTiers.join(", ")} are not present under .routekit/hooks/ afterwards.`,
      recovery:
        ".routekit/hooks.bak was kept and the guard state was left at active=false (the off-rail session is still open). " +
        "Recover the missing tier(s) under .routekit/hooks/, then run rks_guardrails_on (or rks_guardrails_abort again).",
    };
  }
  const hooksRestored = movedTiers.length > 0 && missingTiers.length === 0;

  // The relocated tiers are verified present under .routekit/hooks/; remove any leftover
  // hooks.bak/ (the clean skips it when it is gitignored or excluded) so isOffRailActive()
  // reads false, then clear the state + scope files.
  try {
    if (fs.existsSync(hooksBakPath)) {
      fs.rmSync(hooksBakPath, { recursive: true, force: true });
      recordHooksBakRemoval(projectRoot, {
        component: "guardrailsAbort",
        sessionId: activeSession.sessionId,
        reason: "guardrailsAbort post-reset cleanup removed the leftover hooks.bak",
        projectId,
      });
    }
  } catch (e) { /* best-effort */ }
  clearGuardState(projectRoot);
  const scopeFileRemoved = removeScopeFile(projectRoot);

  // Log the aborted session end (parallel to guardrailsOn's end entry, marked aborted).
  const endEntry = {
    sessionId: activeSession.sessionId,
    endedAt: new Date().toISOString(),
    durationMs: Date.now() - new Date(activeSession.startedAt).getTime(),
    aborted: true,
    discardedFromCommit: gitBefore.head,
    resetToCommit: headCommit,
    changesDiscarded: changes.total,
    discardedFiles: changes.changed.slice(0, 20),
    discardedNewFiles: changes.newFiles.slice(0, 20),
    ...(changeCountError ? { changeCountError } : {}),
    autoWorkflow: false,
  };
  appendSessionLog(projectRoot, endEntry);

  try {
    const collector = ensureTelemetryStorage(projectRoot);
    collector.emit("guardrails.abort", projectId, {
      sessionId: activeSession.sessionId,
      reason: activeSession.reason,
      durationMs: endEntry.durationMs,
      changesDiscarded: changes.total,
      resetToCommit: headCommit,
      ...(changeCountError ? { changeCountError } : {}),
    });
    await collector.flush();
  } catch (e) { /* telemetry is best-effort */ }

  return {
    ok: true,
    aborted: true,
    sessionId: activeSession.sessionId,
    reason: activeSession.reason,
    resetToCommit: headCommit,
    discardedFromCommit: gitBefore.head,
    changesDiscarded: changes.total,
    discardedFiles: endEntry.discardedFiles,
    discardedNewFiles: endEntry.discardedNewFiles,
    ...(changeCountError ? { changeCountError } : {}),
    // Named only when the caller EXPLICITLY opted in to destroying work that was not this
    // session's. Absent on the ordinary path, so its presence is a receipt for a
    // deliberate act rather than a field that always reads empty.
    ...(options?.discardPreExisting === true && !manifestAbsent && preExisting.length > 0
      ? { preExistingDiscarded: preExisting }
      : {}),
    hooksRestored,
    restoredTiers: movedTiers,
    scopeFileRemoved,
    message: `Guardrails ABORTED — off-rail session ${activeSession.sessionId.slice(0, 8)} discarded. Working tree reset to ${headCommit.slice(0, 8)} (${changes.total} change(s) thrown away), ${
      hooksRestored
        ? `hooks restored (${movedTiers.join(", ")})`
        : "no relocated hook tiers were found to restore"
    }, NO commit or push.`,
  };
}

// Canonical hook source + template deploy target, relative to the project root.
// HOOKS_DIR (".routekit/hooks") is the third path and is already defined above.
const CANONICAL_HOOKS_DIR = path.join("packages", "hooks");
const TEMPLATE_HOOKS_DIR = path.join("templates", "generic", ".routekit", "hooks");
// git reports repo-relative POSIX paths, so match the prefix in POSIX form.
const CANONICAL_HOOKS_PREFIX = "packages/hooks/";

/**
 * True when a repo-relative path from git lies under the canonical hook source.
 * @param {string} file
 * @returns {boolean}
 */
function touchesCanonicalHooks(file) {
  const norm = String(file).replace(/\\/g, "/");
  return norm === "packages/hooks" || norm.startsWith(CANONICAL_HOOKS_PREFIX);
}

/**
 * backlog.fix.offrail-ship-halts-on-incomplete-hook-deploy: the post-deploy check runHookDeploy runs after a
 * sync that reported success. Both deployed trees (.routekit/hooks and the generic template copy) must hold
 * every file of the canonical source with the same bytes, and no file the canonical source does not hold.
 * Throws when a tree cannot be listed or a file cannot be read; runHookDeploy records that as a failed check.
 *
 * @param {object} sync the loaded scripts/sync-hooks.mjs module (its listFilesRecursive is used)
 * @param {string} src canonical packages/hooks dir
 * @param {string} projectHooks deployed .routekit/hooks dir
 * @param {string} templateHooks templates/generic/.routekit/hooks dir
 * @returns {{ ok: boolean, canonicalCount: number, issues: string[] }}
 */
function checkHookDeployParity(sync, src, projectHooks, templateHooks) {
  const canonical = sync.listFilesRecursive(src);
  const canonicalSet = new Set(canonical);
  const issues = [];
  for (const [label, dest] of [[HOOKS_DIR, projectHooks], [TEMPLATE_HOOKS_DIR, templateHooks]]) {
    const deployed = sync.listFilesRecursive(dest);
    const deployedSet = new Set(deployed);
    for (const rel of canonical) {
      if (!deployedSet.has(rel)) {
        issues.push(`[${label}] missing after deploy: ${rel}`);
      } else if (!fs.readFileSync(path.join(src, rel)).equals(fs.readFileSync(path.join(dest, rel)))) {
        issues.push(`[${label}] content differs after deploy: ${rel}`);
      }
    }
    for (const rel of deployed) {
      if (!canonicalSet.has(rel)) issues.push(`[${label}] orphan after deploy (no packages/hooks source): ${rel}`);
    }
  }
  return { ok: issues.length === 0, canonicalCount: canonical.length, issues };
}

/**
 * backlog.fix.offrail-ship-halts-on-incomplete-hook-deploy: true when a runHookDeploy result does not show a
 * complete deploy: no successful sync, any recorded error (a failed drift check included), or a post-deploy
 * check that did not pass or did not run. The caller reads it only for a session that touched packages/hooks/.
 *
 * @param {Object|null|undefined} hookDeploy the runHookDeploy result
 * @returns {boolean}
 */
function hookDeployIncomplete(hookDeploy) {
  if (!hookDeploy || hookDeploy.synced !== true) return true;
  if (hookDeploy.error) return true;
  return hookDeploy.postDeploy?.ok !== true;
}

/**
 * Always-on hook drift check plus conditional hook deploy, run during guardrailsOn.
 *
 * backlog.fix.guardrails-on-syncs-hooks (defect register item A4): a hook change
 * could not reach runtime by ANY agent path. With guardrails ON the bash allowlist
 * denies `npm run sync-hooks`; with guardrails OFF, scripts/sync-hooks.mjs
 * self-skips while .routekit/hooks.bak exists. So .routekit/hooks/** only ever
 * updated via `npm install` or a human acting outside the agent loop, and a story
 * could ship green without its hook fix ever reaching runtime.
 *
 * Contract: NEVER throws and NEVER leaves hooks half-restored. It does not abort the ship itself:
 * every failure is reported through the returned object instead, and the caller halts the ship
 * (haltReason "hook_deploy_incomplete") when the session touched packages/hooks/ and this deploy
 * did not complete (see hookDeployIncomplete).
 *
 * @param {string} projectRoot
 * @param {{changed: string[], newFiles: string[], total: number}} changes
 * @returns {Promise<Object>} the hookDeploy payload field
 */
async function runHookDeploy(projectRoot, changes) {
  const result = {
    checked: false,
    synced: false,
    skipped: null,
    drift: null,
    deployedFiles: null,
    error: null,
  };

  const src = path.join(projectRoot, CANONICAL_HOOKS_DIR);
  const projectHooks = path.join(projectRoot, HOOKS_DIR);
  const templateHooks = path.join(projectRoot, TEMPLATE_HOOKS_DIR);

  // Attached child projects vendor their hooks and have no canonical source.
  // Absence is a NORMAL state, not an error — return a benign skip.
  //
  // This guard is mandatory, not defensive polish: syncAll/syncHooks THROW on a
  // missing src (after mkdirSync has already created an empty dest as a side
  // effect), and checkDrift/checkOrphans do not throw but fabricate one issue per
  // deployed file. Neither degrades benignly on its own. It is also the regression
  // shield for every pre-existing guardrailsOn test fixture, none of which has a
  // packages/hooks/ directory.
  if (!fs.existsSync(src)) {
    result.skipped = "no_canonical_hooks_source";
    return result;
  }

  let sync;
  try {
    // Dynamic, not a static top-level import: scripts/ lives outside this package
    // and is absent from its published `files` allowlist, so a static import would
    // fail resolution on a standalone install and take the whole module graph down
    // with it. Here, an unresolvable module degrades to a reported skip.
    sync = await import("../../../../scripts/sync-hooks.mjs");
  } catch (e) {
    result.skipped = "sync_hooks_unavailable";
    result.error = `Hook sync module unavailable: ${e.message}`;
    return result;
  }

  // backlog.fix.hook-deploy-drift-measured-after-sync: ONE measurement routine, run the
  // same way before and after any sync write, so the reported `drift` describes the hook
  // trees as they are when runHookDeploy returns. `measuredAt` records when it was taken:
  //   "no_sync"     - no sync ran; step 1 writes nothing, so its result IS the current state.
  //   "after_sync"  - re-measured after a sync wrote, self-skipped or threw (step 3).
  //   "before_sync" - the step-1 result once a sync was attempted; only ever on
  //                   `driftBeforeSync`, NEVER on `drift`.
  // This changes WHEN drift is measured, never WHAT counts as drift: the three checks and
  // their issue prefixes are unchanged.
  const measureDrift = (measuredAt) => {
    const templateDrift = sync.checkDrift(src, templateHooks);
    const projectOrphans = sync.checkOrphans(src, projectHooks);
    const templateOrphans = sync.checkOrphans(src, templateHooks);
    return {
      ok: templateDrift.ok && projectOrphans.ok && templateOrphans.ok,
      canonicalCount: templateDrift.srcCount,
      issues: [
        ...templateDrift.issues.map((i) => `[canonical<->template] ${i}`),
        ...projectOrphans.issues.map((i) => `[${HOOKS_DIR}] ${i}`),
        ...templateOrphans.issues.map((i) => `[${TEMPLATE_HOOKS_DIR}] ${i}`),
      ],
      measuredAt,
    };
  };
  // Every failure is appended, never overwritten: `error` is their "; "-joined text.
  const errors = [];

  // 1. ALWAYS: the read-only drift check (`--check` semantics). Cheap, no writes,
  //    and reported regardless of whether a sync follows.
  let preSyncDrift = null;
  try {
    preSyncDrift = measureDrift("no_sync");
    result.checked = true;
    result.drift = preSyncDrift;
  } catch (e) {
    errors.push(`Hook drift check failed: ${e.message}`);
    result.error = errors.join("; ");
  }

  // 2. CONDITIONAL: deploy only when THIS session actually touched the canonical
  //    hook source. Otherwise an unrelated story silently deploys someone else's
  //    pending drift, and the auto-ship commits .routekit/hooks/** under a story
  //    whose targetFiles never listed those paths. Both git signals must be
  //    tested: `changed` (tracked edits) and `newFiles` (untracked additions).
  const touched = [
    ...(changes?.changed || []),
    ...(changes?.newFiles || []),
  ].some(touchesCanonicalHooks);
  if (!touched) {
    result.skipped = "session_did_not_touch_canonical_hooks";
    return result;
  }

  try {
    // Computed live rather than hardcoded false. By this point the restore has
    // removed .routekit/hooks.bak, so this is false and the sync is real. If it
    // is somehow true we are running too early — sync-hooks self-skips, which is
    // silent and is the exact defect this story fixes, so surface it loudly
    // rather than letting a no-op masquerade as a deploy.
    const offRailActive = sync.isOffRailActive(projectRoot);
    const { projectSynced, templateSynced, skippedProject } = sync.syncAll({
      src,
      projectHooks,
      templateHooks,
      offRailActive,
    });
    result.offRailActive = offRailActive;
    if (skippedProject) {
      // syncAll still wrote the template seed on this path, so it falls through to the
      // step-3 re-measure instead of returning the step-1 result.
      result.skipped = "off_rail_still_active";
      errors.push(
        "Hook sync self-skipped: .routekit/hooks.bak still present at sync time — the deploy did NOT occur.",
      );
    } else {
      result.synced = true;
      result.deployedFiles = projectSynced;
      result.templateFiles = templateSynced;
    }
  } catch (e) {
    // LOUD, AND NEVER THROWN. The tier restore above has already completed, so hooks
    // are whole; this failure does not change guardrailsOn's ok:true and is not thrown
    // from here. It is reported, and the caller halts the ship (haltReason
    // "hook_deploy_incomplete") for a session that touched packages/hooks/.
    errors.push(`Hook sync failed: ${e.message}`);
  }

  // 2b. backlog.fix.offrail-ship-halts-on-incomplete-hook-deploy: after a sync that reported success, check
  //     that both deployed trees are in step with packages/hooks: every canonical file present with the same
  //     bytes, and no file the canonical source does not hold. `synced: true` alone is not trusted. A mismatch,
  //     or a check that cannot run, is recorded on `postDeploy`; the caller halts the ship on it for a session
  //     that touched packages/hooks/.
  if (result.synced) {
    try {
      result.postDeploy = checkHookDeployParity(sync, src, projectHooks, templateHooks);
    } catch (e) {
      result.postDeploy = { ok: false, issues: [], error: `Hook post-deploy check failed: ${e.message}` };
      errors.push(`Hook post-deploy check failed: ${e.message}`);
    }
  }

  // 3. RE-MEASURE after the sync attempt. Every branch of step 2 may have written: a
  //    successful syncAll wrote both trees, the off_rail_still_active path still wrote
  //    the template seed, and a sync that threw may have written part of either. The
  //    step-1 result describes a tree this call has since changed, so it is NEVER
  //    reported as `drift`; it is kept for diagnosis only, labelled, under driftBeforeSync.
  result.driftBeforeSync = preSyncDrift ? { ...preSyncDrift, measuredAt: "before_sync" } : null;
  result.drift = null;
  try {
    result.drift = measureDrift("after_sync");
    result.checked = true;
  } catch (e) {
    // No fallback to the pre-sync result: `drift` stays null so it cannot be read as
    // current, and this failure is appended to any sync failure, not written over it.
    errors.push(`Hook drift re-check after sync failed: ${e.message}`);
  }
  result.error = errors.length > 0 ? errors.join("; ") : null;

  return result;
}

/**
 * Build the off-rail `"cost-report"` ship step.
 *
 * Off-rail emitted NO cost report at all before this. That was a REGRESSION, not an
 * omission: `backlog.z_implemented.feat.off-rail-pr-body-parity` shipped cost reporting
 * into this file, and `guardrails-on-no-feature-branch-push` removed the off-rail PR six
 * days later — the report went with it, because the PR body was the only vehicle. The
 * vehicle is now a ship step on `shipSteps`, which the caller already reads.
 *
 * ACCURACY, not mere presence. Three ways a cost step can lie, each refused here:
 *   1. EMPTY DRESSED AS REAL — `generateCostReport` returns `{ ok: true, noData: true }`
 *      with NO `markdown` key when there are no token events. That yields a skipped step,
 *      never a report.
 *   2. WRONG SCOPE PRESENTED AS THIS STORY — cost-report.mjs's reader accepts EVERY event
 *      in the file when `storyId` is falsy, while still labelling the result
 *      `scope: 'story'`. A falsy story id therefore yields a skipped step, never a report,
 *      and the step carries the id the report was generated FOR.
 *   3. RE-RENDERED OR INVENTED — the step carries the generator's own `markdown`,
 *      `rawCost` and `efficientCost` by identity, not a re-render or a summary.
 *
 * NEVER FAILS A SHIP. `ok: true` only when a real report was observed; otherwise an
 * `ok`-less `skipped` step with a reason. NEVER `ok: false` — `collectFailedShipSteps`
 * promotes an `ok: false` step into failedShipSteps, and a missing cost figure is not a
 * ship failure.
 *
 * The payload must not contain `hook`, `sync` or `drift` in any case:
 * tests/integration/off-rail-scoped-staging.test.mjs serializes every shipSteps entry and
 * asserts against that pattern.
 */
export async function buildOffRailCostStep(projectRoot, storyId, projectJson) {
  const includeCostReport = projectJson?.prBodyIncludeCostReport !== false;
  if (!includeCostReport) {
    return { step: "cost-report", skipped: true, reason: "disabled_by_config" };
  }
  // Discriminator 2: a falsy story id would silently widen the report to every event in
  // the file while still labelling itself a story report. Refuse rather than fabricate.
  if (!storyId) {
    return { step: "cost-report", skipped: true, reason: "no_story_id" };
  }
  try {
    const { generateCostReport } = await import("@routekit/telemetry/cost-report");
    const report = generateCostReport(projectRoot, {
      scope: "story",
      storyId,
      format: "markdown",
    });
    // Discriminator 1: noData carries no `markdown` key at all.
    if (!report || report.noData || !report.markdown) {
      return { step: "cost-report", skipped: true, reason: "no_token_events", storyId };
    }
    // Discriminator 3: the generator's own output, carried by identity.
    return {
      step: "cost-report",
      ok: true,
      storyId,
      markdown: report.markdown,
      rawCost: report.rawCost,
      efficientCost: report.efficientCost,
    };
  } catch (e) {
    // Best-effort — a cost report must never block or fail a ship.
    return { step: "cost-report", skipped: true, reason: "generator_failed" };
  }
}

/**
 * Turn guardrails ON
 * - Restores hooks
 * - Logs session end
 * - Returns changes made during session
 */
export async function guardrailsOn(projectRoot, options = {}, projectId = "unknown") {
  const hooksPath = path.join(projectRoot, HOOKS_DIR);
  const hooksBakPath = path.join(projectRoot, HOOKS_BAK_DIR);

  // Check if guardrails are actually off via state file
  const currentState = readGuardState(projectRoot);
  if (currentState.active !== false) {
    return {
      ok: false,
      error: "Guardrails are already on (state file shows active)",
    };
  }

  // Get active session
  const activeSession = getActiveSession(projectRoot);
  if (!activeSession) {
    // No tracked session — still restore state but warn
    //
    // Perform the restore this branch reports (AC12). detectOrphanedGuardrails keeps hooks.bak
    // in exactly this state (guard active=false, no open session), so rks_guardrails_on is the
    // only way out of it and must not claim a restore it never did.
    if (!fs.existsSync(hooksBakPath)) {
      if (options.restoreFromTemplate === true) {
        const tpl = restoreHooksFromTemplate(projectRoot);
        if (tpl?.ok !== true) {
          return { ok: false, reason: "template_restore_failed", error: `Template hook restore failed: ${tpl?.error || "unknown error"}`, hooksRestored: false };
        }
        clearGuardState(projectRoot);
        return {
          ok: true,
          warning: "No active session found and hooks.bak was missing — the restored hook set came from the template, not the backup (restoreFromTemplate opt-in)",
          hooksRestored: true,
          hooksFallback: true,
          hooksSource: "template",
        };
      }
      return hooksBackupMissingResult(projectRoot, { sessionId: currentState.sessionId ?? null });
    }
    let moved;
    try {
      moved = moveHookTiersFromBak(projectRoot, hooksBakPath, hooksPath);
    } catch (renameErr) {
      return {
        ok: false,
        error: `Failed to restore hooks: ${renameErr.message}`,
        hooksRestored: false,
        recovery: "State unchanged (active=false), hooks still in hooks.bak. Retry rks_guardrails_on after resolving the filesystem issue.",
      };
    }
    let provenance = null;
    try {
      fs.rmSync(hooksBakPath, { recursive: true, force: true });
      provenance = recordHooksBakRemoval(projectRoot, {
        component: "guardrailsOn",
        sessionId: currentState.sessionId ?? null,
        reason: "guardrailsOn (no open session in the log) restored the hook tiers from hooks.bak and removed the backup",
        projectId,
      });
    } catch (e) { /* best-effort — the tiers are already back */ }
    const hooksRestored = moved.movedTiers.length > 0 &&
      moved.movedTiers.every((t) => fs.existsSync(path.join(hooksPath, t)));
    clearGuardState(projectRoot);
    return {
      ok: true,
      warning: "No active session found - hook tiers restored from hooks.bak and guardrails state restored, but no session audit trail",
      hooksRestored,
      hooksSource: "backup",
      restoredFiles: moved.restoredFiles,
      provenance,
    };
  }

  const ownerRefusal = offRailOwnerRefusal(projectRoot, options, "ship");
  if (ownerRefusal) return ownerRefusal;

  // Get git state. Change detection deliberately does NOT happen here — it runs
  // after the hook restore below. See the detection site for why counting at this
  // point produces phantom deletions.
  const gitState = getGitState(projectRoot);

  // Snapshot the write scope BEFORE destroying it. POSITION IS LOAD-BEARING:
  // removeScopeFile below deletes .rks/active-scope.json, and the auto-ship gate
  // further down needs allowedFiles to reconcile what is about to be committed.
  // Reading it after the delete is why ship-time scope verification did not exist.
  // backlog.feat.off-rail-halted-ship-resume (Solution 9, ARCH ruling (c)): read here, above the hook
  // restore, so the resumed-worktree measurement and the later buildShipScope call see the same inputs.
  const scopeSnapshot = readActiveScope(projectRoot);
  const storyNoteRel = activeSession.problemId
    ? toRepoRelative(projectRoot, path.join(resolveNotesDir(projectRoot), `${activeSession.problemId}.md`))
    : null;
  // CONTENT-ONLY ADMISSION — read ONCE per ship, here, and passed down to
  // staging and to both enforcement gates, so the staging partition and the
  // commit reconciliation can never apply different admission rules. An
  // unreadable project.json degrades to today's admission, but is REPORTED
  // (stderr warning + contentOnlyReadError on the response) rather than being
  // indistinguishable from an observed `false`.
  const contentOnlyRead = readContentOnlyFlag(projectRoot);

  // backlog.feat.off-rail-halted-ship-resume (Solution 8, checks 0a to 2): refusals, in this order,
  // before the hook restore. Each writes nothing, leaves the hooks relocated, the guard state, the
  // scope file and the halt record byte-identical, and leaves the off-rail session open.
  const sessionHaltProblemId = typeof activeSession.problemId === "string" && activeSession.problemId.length > 0
    ? activeSession.problemId
    : null;
  let haltLineage = null; // { kind: "resumed"|"superseded", marker, record }
  {
    const sessionHaltRecord = sessionHaltProblemId ? inspectOffRailHaltRecord(projectRoot, sessionHaltProblemId) : { status: "absent" };
    // 0a
    if (sessionHaltRecord.status === "unreadable") {
      return { ...haltRecordUnreadableRefusal(sessionHaltProblemId, sessionHaltRecord), sessionOpen: true };
    }
    // 0
    const markerCheck = verifyOffRailResumeMarker(projectRoot, activeSession);
    if (markerCheck.status === "unverified" || (markerCheck.status === "none" && sessionHaltRecord.status === "present")) {
      return {
        ok: false,
        reason: "resume_marker_unverified",
        sessionOpen: true,
        message: `The off-rail session ${activeSession.sessionId.slice(0, 8)} cannot ship: ${markerCheck.status === "unverified"
          ? `its resume marker does not verify (${markerCheck.error})`
          : `story ${sessionHaltProblemId} has a halt record and this session carries no verified resume marker`}. `
          + `Nothing was written and the session is still open. Call rks_guardrails_abort (it keeps the halt record and the halted commits), then resume with rks_guardrails_off({ projectId, problemId, reason, resume: true }).`,
      };
    }
    if (markerCheck.status === "verified") haltLineage = { kind: markerCheck.kind, marker: markerCheck.marker, record: markerCheck.record };
  }
  if (haltLineage) {
    // 1
    const worktree = measureResumedWorktree({
      projectRoot,
      allowedFiles: scopeSnapshot?.allowedFiles ?? null,
      notePath: storyNoteRel,
      contentOnly: contentOnlyRead.contentOnly === true,
    });
    if (!worktree.ok) {
      return {
        ok: false,
        reason: "resume_worktree_unmeasurable",
        sessionOpen: true,
        error: worktree.error,
        message: `The worktree of the resumed session could not be measured (${worktree.error}). Nothing was written and the session is still open.`,
      };
    }
    if (worktree.outOfScopePaths.length > 0) {
      return {
        ok: false,
        reason: "resume_worktree_out_of_scope_changes",
        sessionOpen: true,
        outOfScopePaths: worktree.outOfScopePaths,
        disregardedPaths: worktree.disregardedPaths,
        message: `The resumed session has ${worktree.outOfScopePaths.length} path(s) outside its write scope: ${worktree.outOfScopePaths.join(", ")}.`
          + `${worktree.disregardedPaths.length > 0 ? ` Disregarded rail state: ${worktree.disregardedPaths.join(", ")}.` : ""}`
          + ` Remove them or call rks_guardrails_abort. Nothing was written and the session is still open.`,
      };
    }
    // 1b
    const haltedRange = measureHaltedRangeInRef({ projectRoot, record: haltLineage.record, ref: "HEAD" });
    if (!haltedRange.ok) {
      return {
        ok: false,
        reason: "halted_range_unmeasurable",
        sessionOpen: true,
        error: haltedRange.error,
        message: `Whether HEAD holds the halted range could not be measured (${haltedRange.error}). Nothing was written and the session is still open.`,
      };
    }
    const rangeFacts = { total: haltedRange.total, missing: haltedRange.missing, sha: haltedRange.sha };
    if (haltedRange.containsAny && !haltedRange.containsAll) {
      return {
        ok: false,
        reason: "halted_range_partial",
        sessionOpen: true,
        ...rangeFacts,
        message: `HEAD (${haltedRange.sha}) holds part of the halted range but not all of it (total ${haltedRange.total}, missing ${haltedRange.missing}). Restore the branch to hold the whole range, or call rks_guardrails_abort. Nothing was written and the session is still open.`,
      };
    }
    if (haltLineage.kind === "resumed" && !haltedRange.containsAny && haltedRange.total > 0) {
      return {
        ok: false,
        reason: "resume_halted_range_absent",
        sessionOpen: true,
        ...rangeFacts,
        message: `HEAD (${haltedRange.sha}) holds none of the halted range (total ${haltedRange.total}). Restore the recovery branch, or call rks_guardrails_abort. Nothing was written and the session is still open.`,
      };
    }
    // 2
    const haltedOnReview = haltLineage.record.haltReason === "review_block" || haltLineage.record.haltReason === "review_block_finding";
    if (haltLineage.kind === "resumed" && haltedOnReview && haltedRange.sha === haltLineage.record.commitId && worktree.changedPaths.length === 0) {
      return {
        ok: false,
        reason: "resume_unchanged_after_review_halt",
        sessionOpen: true,
        message: `Nothing changed since the ${haltLineage.record.haltReason} halt of ${haltLineage.record.problemId}: re-running the reviewer on an unchanged diff is refused. Fix the cause, or call rks_guardrails_abort. Nothing was written and the session is still open.`,
      };
    }
    // A resume of a halt left on the disposable off-rail branch lands onto the recorded base branch,
    // never onto the recovery branch it is checked out on.
    if (haltLineage.kind === "resumed" && haltLineage.record.recoveryLocation.kind === "recoveryBranch") {
      gitState.branch = haltLineage.record.baseBranch;
    }
  }
  // A halt-lineage ship accepts no override of any kind (Solution 5).
  const shipOverride = haltLineage ? undefined : options.enforcementOverride;
  const haltRecordBase = haltLineage ? haltLineage.record : null;
  // True when the session resumed a halt left on the disposable off-rail branch: its commits are only
  // on that branch, so a ship with nothing staged still carries them (as HEAD) through gate beta.
  const shipsRecoveryTip = haltLineage?.kind === "resumed" && haltRecordBase.recoveryLocation.kind === "recoveryBranch";

  // Restore guardrails state file to active and move hooks back.
  //
  // Ordering rationale (atomic with rollback):
  //   1. Move hooks from hooks.bak/ back to hooks/ FIRST. System-tier hooks that
  //      were never moved remain in hooks/ untouched. If the per-file move fails,
  //      state is still active=false and partially moved hooks stay in .bak — recoverable.
  //   2. Only AFTER all moves succeed do we call clearGuardState. hooks.bak/ is
  //      cleaned up as a best-effort step after clearGuardState succeeds.
  //   3. If clearGuardState fails, attempt rollback: move restored hooks back to .bak.
  let hooksFallback = false;
  let renameSucceeded = false;
  let restoredFiles = [];
  try {
    // Step 1: per-file restore from hooks.bak/ to hooks/ (or fallback to template)
    if (fs.existsSync(hooksBakPath)) {
      try {
        ({ restoredFiles } = moveHookTiersFromBak(projectRoot, hooksBakPath, hooksPath));
        renameSucceeded = true;
      } catch (renameErr) {
        // Move failed: state is still active=false, partially-moved hooks tracked — recoverable
        return {
          ok: false,
          error: `Failed to restore hooks: ${renameErr.message}`,
          recovery: "State unchanged (active=false), hooks still in hooks.bak. Retry rks_guardrails_on after resolving the filesystem issue.",
        };
      }
    } else if (options.restoreFromTemplate === true) {
      // hooks.bak missing — fall back to restoring from template, ONLY on explicit caller opt-in.
      // The response states that the restored hook set came from the template (hooksSource).
      const tpl = restoreHooksFromTemplate(projectRoot);
      if (tpl?.ok !== true) {
        // Guard state untouched (active=false); nothing reported as restored.
        return {
          ok: false,
          reason: "template_restore_failed",
          error: `hooks.bak is missing and the opted-in template restore failed: ${tpl?.error || "unknown error"}`,
          sessionId: activeSession.sessionId,
          hooksRestored: false,
          provenance: lastHooksBakProvenance(projectRoot, activeSession.startedAt ?? null),
        };
      }
      hooksFallback = true;
      renameSucceeded = true; // template restore counts as the "hooks in place" milestone
    } else {
      // hooks.bak missing and no opt-in — fail closed: no template install, no clearGuardState
      // (guard state stays active=false), no auto-ship. Report the last recorded removal.
      return hooksBackupMissingResult(projectRoot, {
        sessionId: activeSession.sessionId,
        sinceIso: activeSession.startedAt ?? null,
      });
    }

    // Step 2: clear guard state (AFTER per-file restore succeeded)
    try {
      clearGuardState(projectRoot);
      // Best-effort cleanup of now-empty hooks.bak/, with provenance for the removal
      // (written here, before the session end entry and before any auto-ship).
      try {
        if (fs.existsSync(hooksBakPath)) {
          fs.rmSync(hooksBakPath, { recursive: true, force: true });
          recordHooksBakRemoval(projectRoot, {
            component: "guardrailsOn",
            sessionId: activeSession.sessionId,
            reason: "guardrailsOn restored the hook tiers from hooks.bak and removed the backup",
            projectId,
          });
        }
      } catch (e) { /* best-effort */ }
    } catch (clearErr) {
      // clearGuardState failed AFTER hooks were restored. Attempt rollback.
      if (!hooksFallback) {
        try {
          if (!fs.existsSync(hooksBakPath)) {
            fs.mkdirSync(hooksBakPath, { recursive: true });
          }
          const manifest = loadHooksManifest(projectRoot);
          const currentHooks = fs.existsSync(hooksPath) ? fs.readdirSync(hooksPath).filter(f => f.endsWith('.mjs')) : [];
          for (const file of currentHooks) {
            if (getHookTier(manifest, file.replace('.mjs', '')) !== 'system') {
              fs.renameSync(path.join(hooksPath, file), path.join(hooksBakPath, file));
            }
          }
          return {
            ok: false,
            error: `Failed to clear guardrails state: ${clearErr.message}`,
            rolledBack: true,
            recovery: "Rolled back: hooks restored to hooks.bak, state file unchanged. Retry rks_guardrails_on.",
          };
        } catch (rollbackErr) {
          // Rollback itself failed — split state requiring manual recovery
          return {
            ok: false,
            error: `Manual recovery required: clearGuardState failed (${clearErr.message}) AND rollback failed (${rollbackErr.message}). State=active may be partially written; hooks are physically in hooks/. Inspect .rks/guardrails-state.json and .routekit/hooks/ manually.`,
            manualRecoveryRequired: true,
            clearError: clearErr.message,
            rollbackError: rollbackErr.message,
          };
        }
      } else {
        // Template-fallback path: cannot rollback hook files. Surface manual recovery.
        return {
          ok: false,
          error: `Manual recovery required: clearGuardState failed (${clearErr.message}) after template-fallback hook restore. Hooks are in place but state file may be stale. Inspect .rks/guardrails-state.json manually.`,
          manualRecoveryRequired: true,
          clearError: clearErr.message,
        };
      }
    }
  } catch (e) {
    return {
      ok: false,
      error: `Failed to restore guardrails state: ${e.message}`,
    };
  }

  // The write scope was snapshotted above the hook restore (scopeSnapshot); only now is it destroyed.
  // Clean up scope file (if it exists from scoped write session)
  const scopeFileRemoved = removeScopeFile(projectRoot);

  // Detect changes AFTER the hook restore above — the ordering IS the fix.
  //
  // While a session is off-rail, the write- and read-tier hooks are physically
  // relocated to .routekit/hooks.bak/, which is gitignored. Every tracked file
  // under .routekit/hooks/ is therefore ABSENT from the worktree, and
  // `git diff --name-only` reports each one as a deletion. Counting before the
  // restore produced ~30 phantom deletions that can never reach a commit,
  // because the ship's staging below runs against the restored tree. That inflated
  // number gated auto-ship, stamped "Files: N" into the commit body, and was
  // reported to the caller, the session log and telemetry — e.g. 35 detected
  // against a 5-file commit.
  //
  // Filtering the hook paths out of a pre-restore count would not work either:
  // a GENUINE in-session hook edit lives in the gitignored .bak copy and is
  // equally invisible to git before the restore, so the filter would under-count
  // real work. Detecting after the restore gets both cases right.
  let changes = getChangedFilesSince(projectRoot, activeSession.headCommit);

  // Always drift-check the hooks; deploy them only if this session touched their
  // canonical source. See runHookDeploy above for the why.
  //
  // POSITION IS LOAD-BEARING — this call must stay:
  //   - AFTER the fs.rmSync(hooksBakPath) restore cleanup above, so sync-hooks
  //     does not self-skip, and so the tier restore cannot rename hooks.bak back
  //     over a freshly written deploy;
  //   - BEFORE the `const response = {` literal below, so the result is a property
  //     of that object and therefore reaches every exit — all of which return via
  //     finalizeShipOutcome — including the no-changes one at the end;
  //   - BEFORE the auto-ship gate below, so the read-only check still runs on the
  //     no-changes path and when the caller suppresses the auto-ship;
  //   - BEFORE the auto-ship stages files, so a real deploy is captured by the
  //     same commit rather than being left dirty in the worktree.
  // backlog.fix.offrail-ship-halts-on-incomplete-hook-deploy: whether THIS session touched the canonical hook
  // source, decided here by the caller from the same change set runHookDeploy receives (tracked changes and
  // untracked new files), never from runHookDeploy's `skipped` value, so the halt in the auto-ship block does
  // not depend on which of its early returns ran.
  const sessionTouchedCanonicalHooks = [
    ...(changes?.changed || []),
    ...(changes?.newFiles || []),
  ].some(touchesCanonicalHooks);
  const hookDeploy = await runHookDeploy(projectRoot, changes);

  // A real deploy WRITES: syncAll overwrites .routekit/hooks/{write,read,system}/
  // and templates/generic/.routekit/hooks/. Those writes are staged by the
  // ship's scoped staging below, so a count taken before the deploy would under-report
  // exactly as badly as the pre-restore count over-reported. Recompute so the
  // gate, the commit body, the session log, the response and telemetry all
  // describe the same committable set.
  if (hookDeploy?.synced) {
    changes = getChangedFilesSince(projectRoot, activeSession.headCommit);
  }

  // READ THE ERROR. Both getChangedFilesSince calls above return total:0 when git
  // itself failed, which is indistinguishable from a clean worktree by the count
  // alone — and total:0 routes into the no-changes branch below, which used to
  // push and report autoShipped:true. An uncomputable change count is a FAILURE,
  // not a clean tree: it is surfaced on the response, written to the session log
  // and emitted to telemetry, and it forces shipOutcome to "failed" via shipError.
  const changeCountError = changes.error || null;

  // backlog.feat.guard-change-refused-before-build (AC50, AC51): in a child project the rks-managed
  // block of CLAUDE.md may not change. Computed after the change set and checked below before the
  // first staging of session changes. `before` is the file at the session's starting commit, `after`
  // the working tree, so an edit the session already committed is checked too. Any error refuses.
  let sectionLock = null;
  try {
    // In a child the lock runs whatever the change count reports, a count of zero and an uncomputable
    // count (changeCountError) included: its reads are its own (the file at activeSession.headCommit and
    // the working-tree file), so a block change is checked exactly when rks cannot see what changed (AC50).
    if (sessionStartProjectKind(projectRoot, activeSession.headCommit) === "child") {
      const locked = sectionLockChanges(projectRoot, (file) => readFileAtCommit(projectRoot, activeSession.headCommit, file));
      if (locked.length > 0) sectionLock = { locked };
    }
  } catch (err) {
    sectionLock = { error: `The CLAUDE.md section lock could not be checked (${err?.message || err}).` };
  }

  // backlog.fix.ship-refuses-story-changed-since-arch (AC1, AC3, AC4, AC11, AC12): the story note at the session's
  // story-note baseline commit (storyNoteBaseCommit, recorded by guardrailsOff; headCommit for a session whose record
  // carries no such field) is the ARCH-approved baseline. The working-tree copy and the HEAD copy must keep its subject
  // digest and its arch_verdict, arch_subject and arch_subject_version, or the ship is refused before anything is
  // staged and before either enforcement gate. Computed whatever the change count is, like the section lock. Acted on
  // after the existing approved-block halts in the auto-ship block, and first in the branch that does not auto-ship.
  // A missing copy, an unparseable note or any throw refuses fail closed.
  let shipArchCheck = null;
  if (activeSession.problemId) {
    const archStoryId = activeSession.problemId;
    try {
      const archBaseCommit = activeSession.storyNoteBaseCommit || activeSession.headCommit;
      const archNoteRel = toRepoRelative(projectRoot, path.join(resolveNotesDir(projectRoot), `${archStoryId}.md`));
      const headProbe = spawnSync("git", ["rev-parse", "HEAD"], { cwd: projectRoot, encoding: "utf8", timeout: 30_000 });
      const headSha = headProbe.status === 0 ? String(headProbe.stdout || "").trim() : "";
      if (!headSha) throw new Error(`git rev-parse HEAD failed (${String(headProbe.stderr || headProbe.error?.message || "no output").trim()})`);
      if (!archBaseCommit) throw new Error("the session records no baseline commit");
      const archNoteAbs = path.join(projectRoot, archNoteRel);
      const copies = [
        { where: `the approved baseline commit ${archBaseCommit}`, text: readFileAtCommit(projectRoot, archBaseCommit, archNoteRel) },
        { where: "the working tree", text: fs.existsSync(archNoteAbs) ? fs.readFileSync(archNoteAbs, "utf8") : null },
        { where: "HEAD", text: readFileAtCommit(projectRoot, headSha, archNoteRel) },
      ];
      const missing = copies.filter((c) => typeof c.text !== "string").map((c) => c.where);
      if (missing.length > 0) {
        shipArchCheck = {
          failedClosed: true,
          message: `Story ${archStoryId}: its note ${archNoteRel} is missing at ${missing.join(" and ")}, so it cannot be compared with the ARCH-approved note. Refusing (fail closed).`,
        };
      } else {
        const stamped = copies.map((c) => {
          const parsed = parseFrontmatter(c.text);
          const d = parsed?.data || {};
          return {
            where: c.where,
            digest: noteSubjectDigest(parsed),
            approval: JSON.stringify([d.arch_verdict ?? null, d.arch_subject ?? null, d.arch_subject_version ?? null]),
          };
        });
        const [baseline, ...current] = stamped;
        const drifted = current.find((c) => c.digest !== baseline.digest || c.approval !== baseline.approval);
        if (drifted) {
          shipArchCheck = {
            failedClosed: false,
            message: `Story ${archStoryId} has changed since ARCH approved it: its note in ${drifted.where} has subject digest ${drifted.digest} and approval fields ${drifted.approval}, but at the approved baseline commit ${archBaseCommit} it had subject digest ${baseline.digest} and approval fields ${baseline.approval}.`,
          };
        }
      }
    } catch (err) {
      shipArchCheck = {
        failedClosed: true,
        message: `Story ${archStoryId}: its note could not be compared with the ARCH-approved note (${err?.message || err}). Refusing (fail closed).`,
      };
    }
  }
  // backlog.fix.ship-refuses-story-changed-since-arch (AC2, AC3, AC11): one refusal, returned from two places below:
  // after the approved-block halts in the auto-ship block, and first in the branch that does not auto-ship. It follows
  // the guard_section_locked refusal: ok stays true (the hooks are restored and the session is closed), shipError makes
  // shipOutcome "failed", nothing ships, and the session's changes stay in the worktree.
  const refuseStoryChangedSinceArch = (res) => {
    res.reason = "story_changed_since_arch";
    res.autoShipped = false;
    res.failedClosed = shipArchCheck.failedClosed === true;
    res.shipError = `Ship refused: story_changed_since_arch. ${shipArchCheck.message}`;
    res.message = `${res.shipError} Nothing was staged, committed, merged or pushed, and the session's changes are still in the worktree. Re-run /arch on ${activeSession.problemId}, then ship again.`;
    return finalizeShipOutcome(res);
  };

  // SCOPED STAGING — decide here, BEFORE anything is reported, what this session
  // is allowed to commit. Computed at this point on purpose:
  //   - AFTER the hook restore and runHookDeploy above, so a deployed hook is a
  //     real worktree path the partition can see;
  //   - BEFORE the session-log entry and the response literal below, so both
  //     describe the same committed set and the same left-behind set;
  //   - from the EXISTING `scopeSnapshot` (captured before removeScopeFile()).
  //     Calling readActiveScope() again at staging time returns null — the scope
  //     file is gone by then — which would silently collapse every scoped session
  //     back into the unscoped sweep. That failure is invisible: the ship still
  //     succeeds and still looks correct.
  // storyNoteRel and contentOnlyRead were read once, above the hook restore.
  const contentOnly = contentOnlyRead.contentOnly === true;
  const contentOnlyReadError = contentOnlyRead.readError || null;
  if (contentOnlyReadError) {
    console.warn(
      `[rks] guardrails_on: ${contentOnlyReadError} — content-only admission was NOT applied for this ship (rks-owned artifact paths are admitted as usual).`,
    );
  }
  const shipScope = buildShipScope({
    projectRoot,
    allowedFiles: scopeSnapshot?.allowedFiles ?? null,
    notePath: storyNoteRel,
    contentOnly,
  });
  const unstagedOutOfScope = shipScope.unstagedPaths;

  // backlog.fix.offrail-ship-stops-when-git-status-fails: the two git reads a ship depends on.
  // Without the listing the ship cannot tell the story's files from the rest, and without the git
  // state it has no branch to merge into. Recorded on the log, the response and telemetry whenever
  // they fail; the ship block below refuses on either. `no_scope` is not a failure.
  const shipListingError = shipScope.reason === "enumeration_failed" ? shipScope.error : null;
  const gitStateError = gitState.error || null;
  const gitReadErrors = {
    ...(shipListingError ? { shipListingError } : {}),
    ...(gitStateError ? { gitStateError } : {}),
  };

  // TWO TOTALS, DELIBERATELY. `touchedTotal` is what the session touched and is
  // what opens the auto-ship gate below — the gate must still open for a session
  // whose changes are entirely out of scope, or the newly-reachable empty-index
  // case would never be reported at all. `changes.total` becomes what the session
  // will COMMIT, which is what the response, the session log, telemetry and the
  // commit body's `Files: N` stamp all describe.
  //
  // The filter is `allowedFiles` only, NOT the artifact allowlist: `changedFiles`
  // stays the user-work count, so hook-restore/deploy churn cannot inflate it
  // (the reason the post-restore recount at :1802 exists) and so
  // buildScopeReconcileStep — which is fed this same set — reports ok:true with
  // zero violations for a scoped session, by construction.
  // backlog.feat.off-rail-halted-ship-resume (Solution 10, ninth and tenth amendments): ONE call, for
  // every session, of the rule for the rail's own untracked state. Only an untracked regular file
  // under .rks/state/offrail-halts/ or .rks/state/finding-disputes/ is disregarded; it is never staged
  // (it is not in stagePaths), so subtracting it below loses no commit. A failed check disregards
  // nothing. On a scoped session whose check succeeded, disregarded new files do not count as touched,
  // so a session whose only change is rail state takes the zero-change exit with no branch.
  const haltStatePartition = partitionHaltStatePaths({ projectRoot, paths: unstagedOutOfScope });
  const scopedOutOfScope = haltStatePartition.ok ? haltStatePartition.outOfScopePaths : unstagedOutOfScope;
  const disregardedHaltState = haltStatePartition.ok ? haltStatePartition.disregardedPaths : [];
  const disregardedNewFiles = shipScope.scoped && haltStatePartition.ok
    ? changes.newFiles.filter((f) => disregardedHaltState.includes(f)).length
    : 0;
  const touchedTotal = changes.total - disregardedNewFiles;
  if (shipScope.scoped) {
    const inScope = (f) => matchesScopePattern(scopeSnapshot.allowedFiles, f);
    changes = {
      ...changes,
      changed: changes.changed.filter(inScope),
      newFiles: changes.newFiles.filter(inScope),
    };
    changes.total = changes.changed.length + changes.newFiles.length;
  }

  // The session changed things and NONE of them were in scope. Distinguished
  // from a genuinely-already-committed session (which has in-scope changes
  // relative to headCommit) and consumed by the empty-index branch below.
  const allOutOfScope = shipScope.scoped && touchedTotal > 0 && changes.total === 0;

  // Log session end. Deliberately AFTER the deploy above so the logged count is
  // the same committable set the commit body and the auto-ship gate see; nothing
  // requires the log to be written before the deploy.
  const endEntry = {
    sessionId: activeSession.sessionId,
    endedAt: new Date().toISOString(),
    durationMs: Date.now() - new Date(activeSession.startedAt).getTime(),
    endCommit: gitState.head,
    changesDetected: changes.total,
    changedFiles: changes.changed.slice(0, 20), // Limit for readability
    newFiles: changes.newFiles.slice(0, 20),
    ...(changeCountError ? { changeCountError } : {}),
    ...gitReadErrors,
    // EVERY path, not a sample — unlike the two slice(0, 20) fields above. A
    // truncated list of files the ship deliberately left behind is the same
    // silence the scoped-staging change exists to remove.
    ...(shipScope.scoped ? { unstagedOutOfScope } : {}),
    autoWorkflow: options.autoWorkflow !== false,
  };

  const logPath = appendSessionLog(projectRoot, endEntry);

  // Build response
  const response = {
    ok: true,
    hookDeploy,
    sessionId: activeSession.sessionId,
    startedAt: activeSession.startedAt,
    endedAt: endEntry.endedAt,
    durationMs: endEntry.durationMs,
    durationHuman: formatDuration(endEntry.durationMs),
    reason: activeSession.reason,
    headCommitAtStart: activeSession.headCommit,
    headCommitAtEnd: gitState.head,
    changesDetected: changes.total,
    changedFiles: changes.changed,
    newFiles: changes.newFiles,
    ...(changeCountError ? { changeCountError } : {}),
    ...gitReadErrors,
    hooksRestored: true,
    hooksFallback,
    hooksSource: hooksFallback ? "template" : "backup",
    scopeFileRemoved,
    // Reported on the RESPONSE (and the session log), never as a shipSteps entry.
    // tests/unit/guardrails-on-hook-sync-ordering.test.mjs filters shipSteps with
    // /hook|sync|drift/i over the whole stringified step object and asserts zero
    // matches, so a step payload carrying a `.routekit/hooks/` path string would
    // redden it. Present (possibly empty) whenever the session was scoped, so
    // callers can rely on the key rather than inferring from its absence.
    ...(shipScope.scoped ? { unstagedOutOfScope } : {}),
    // Which admission rule this ship applied. Always present. A top-level field
    // only — never on a shipSteps entry (scope_reconcile keeps its four keys).
    contentOnly,
    // Present ONLY when .rks/project.json existed but could not be read/parsed:
    // its presence is a receipt of an observed failure, not an always-empty field.
    ...(contentOnlyReadError ? { contentOnlyReadError } : {}),
    // backlog.feat.off-rail-halted-ship-resume (Solution 10): the rail's own untracked state that was
    // disregarded (never staged, never committed), and a failed check of it.
    ...(disregardedHaltState.length > 0 ? { disregardedHaltState } : {}),
    ...(haltStatePartition.ok ? {} : { haltStateCheckError: haltStatePartition.error }),
    logPath,
    ...(hooksFallback ? { warning: "hooks.bak was missing — the restored hook set came from the template, not the backup (restoreFromTemplate opt-in)" } : {}),
  };

  // Emit telemetry
  try {
    const collector = ensureTelemetryStorage(projectRoot);
    collector.emit("guardrails.on", projectId, {
      sessionId: activeSession.sessionId,
      reason: activeSession.reason,
      durationMs: endEntry.durationMs,
      changesDetected: changes.total,
      changedFiles: changes.changed.length,
      newFiles: changes.newFiles.length,
      ...(changeCountError ? { changeCountError } : {}),
      ...gitReadErrors,
      branch: gitState.branch,
      headCommitAtStart: activeSession.headCommit,
      headCommitAtEnd: gitState.head,
    });
    // Emit restore verification telemetry
    // expected = hooks physically moved to .bak at session start (movedHooks);
    // falls back to disabledHooks for sessions recorded before selective-retention
    const expectedHooks = activeSession.movedHooks || activeSession.disabledHooks || [];
    let restoredHooks = [];
    try {
      for (const tier of ['system', 'write', 'read']) {
        const tierDir = path.join(hooksPath, tier);
        if (fs.existsSync(tierDir)) {
          restoredHooks.push(...fs.readdirSync(tierDir).filter(f => f.endsWith('.mjs')));
        }
      }
    } catch (e) { /* best-effort */ }
    const expectedSet = new Set(expectedHooks);
    const restoredSet = new Set(restoredHooks);
    const missingHooks = expectedHooks.filter(h => !restoredSet.has(h));
    const unexpectedHooks = restoredHooks.filter(h => !expectedSet.has(h));
    collector.emit("guardrails.restore.verified", projectId, {
      sessionId: activeSession.sessionId,
      expectedCount: expectedHooks.length,
      actualCount: restoredHooks.length,
      missingCount: missingHooks.length,
      unexpectedCount: unexpectedHooks.length,
      missingHooks,
      unexpectedHooks,
      verified: true,
    });
    await collector.flush(); // Flush immediately for critical events
  } catch (e) { /* telemetry is best-effort */ }

  // If changes exist, auto-ship through proper PR flow (mandatory)
  // Skip when called internally from exec — exec handles its own commit/ship flow
  //
  // Gated on `touchedTotal`, NOT the scope-filtered `changes.total`: a session
  // whose entire change set is out of scope still has to enter this block so the
  // empty-index branch can report what it left behind. Gating on the filtered
  // count would route it to the "No changes detected" exit, which is a different
  // and equally false claim.
  if (sectionLock) {
    // Refused before anything is staged or committed; the session's changes stay in the worktree. The
    // hooks are already restored and the session closed, so this follows the shipError pattern: ok stays
    // true (the lease is released and in-process callers see guardrails restored), shipOutcome is
    // "failed", nothing ships, and the refusal reason is surfaced.
    response.reason = "guard_section_locked";
    response.autoShipped = false;
    response.guardSectionLocked = sectionLock.locked || [];
    if (sectionLock.error) response.guardCheckError = sectionLock.error;
    response.shipError = `Ship refused: guard_section_locked. ${sectionLock.error || SECTION_LOCK_MESSAGE} ${
      (sectionLock.locked || []).map((l) => `${l.file}: ${l.change}`).join("; ")}`.trim();
    response.message = `${response.shipError} Nothing was staged, committed, merged or pushed, and the session's changes are still in the worktree.`;
    return finalizeShipOutcome(response);
  }

  if (touchedTotal > 0 && !options.skipAutoShip) {
    // Refuse before any branch, commit, merge or push. Outside the try on purpose: its catch checks
    // out gitState.branch, which is unknown here. shipError makes the outcome "failed".
    const unreadable = [
      ...(shipListingError ? [`could not list the files to ship (${shipListingError})`] : []),
      ...(gitStateError ? [`could not read the git state (${gitStateError})`] : []),
    ];
    if (unreadable.length > 0) {
      response.autoShipped = false;
      response.shipError = `Ship refused: ${unreadable.join("; ")}`;
      response.message =
        `${response.shipError}. Nothing was committed, merged or pushed, and uncommitted work is still in the worktree. `
        + `Fix the git failure, then ship the work.`;
      return finalizeShipOutcome(response);
    }

    // backlog.feat.offrail-scope-enforced-both-ends (AC4, AC5, AC9): the scope the session was opened
    // with must have been followed. Both halts sit here, inside the auto-ship block and after the git-read
    // refusal, so a skipAutoShip call (on-rail exec's hook restore) never reaches them, and they run before
    // any branch, staging, commit, push, PR or merge. The hooks are already back and the session closed;
    // like the other in-block refusals, `ok` stays as it is and the work stays in the worktree.
    // They read the existing shipScope and scopeSnapshot: no second readActiveScope.
    if (!shipScope.scoped) {
      // `enumeration_failed` was refused just above, so this is `no_scope`: no readable allowedFiles.
      // Nothing is staged: the session has no scope to stage by, and the whole worktree is never swept.
      response.autoShipped = false;
      response.haltReason = "no_scope";
      response.message =
        `Off-rail ship halted (no_scope): the session has no readable write scope (.rks/active-scope.json `
        + `missing, unreadable or with an empty allowedFiles), so nothing was staged, committed, merged or `
        + `pushed. The session's changes are still in the worktree.`;
      return finalizeShipOutcome(response);
    }
    // backlog.fix.offrail-abort-sweeps-every-issue: the two approved-block values are bound ONCE, here, after the
    // no_scope halt (so shipScope.stagePaths is the listed stage set) and before the first halt that can return.
    // Every later use reads these same two values: the out_of_scope_changes and approved_block_path_unresolvable
    // halts report them read-only in alsoFound, and the comparison further down halts on them. The comparison
    // input is the in-scope changed set UNION every in-scope path the ship stages
    // (backlog.fix.offrail-ship-approved-block-check-reads-quoted-paths), so an op create target the ship would
    // stage is always compared, whatever form the changed-set enumeration reported it in.
    // ARCH, story version 4 (the throw sweep): the out_of_scope_changes finding below is already computed
    // (unstagedOutOfScope, scopedOutOfScope), so these two bindings must not be able to lose it. A throw is caught
    // and logged once here. The out_of_scope_changes halt reports it in alsoFound; with no halt to report it beside,
    // it is rethrown after the approved_block_path_unresolvable halt (block S2), before the comparison and before
    // anything is staged, so it never lets the ship pass. A value bound before the throw is kept and reported.
    let unresolvablePaths = [];
    let conformanceInput = [];
    let approvedBlockInputError = null;
    try {
      unresolvablePaths = approvedBlockUnresolvablePaths(projectRoot, shipScope.stagePaths);
      conformanceInput = [...new Set([
        ...changes.changed,
        ...changes.newFiles,
        ...shipScope.stagePaths.filter((p) => matchesScopePattern(scopeSnapshot.allowedFiles, p)),
      ])];
    } catch (err) {
      approvedBlockInputError = err;
      // One line per caught throw. It names no halt reason and is not built by the approved-block halt log helper.
      console.warn(`[rks] guardrails_on: the read-only approved-block inputs could not be computed for story ${activeSession.problemId ?? "(none)"}; error: ${String(err?.message || err)}`);
    }
    // Read-only: the approved-block comparison over conformanceInput as an alsoFound entry, or null when it
    // passes. A thrown check is reported, never dropped. It never aborts, stages or discards anything. When the
    // inputs could not be computed, the comparison does not run over a partial input: the input error is reported
    // instead (already logged where it was caught).
    const conformanceAlsoFound = () => {
      if (approvedBlockInputError !== null) {
        return { check: "approved_block_inputs", error: String(approvedBlockInputError?.message || approvedBlockInputError) };
      }
      let found;
      try {
        found = checkApprovedBlockConformance(projectRoot, {
          problemId: activeSession.problemId,
          headCommit: activeSession.headCommit,
          changedPaths: conformanceInput,
        });
      } catch (err) {
        const error = String(err?.message || err);
        // ARCH, story version 3, Item 10(b) (R9): a caught failure is logged as well as reported. This line names
        // no halt reason (the halt beside it keeps its own log line, and its stderr count stays one) and is not
        // built by the approved-block halt log helper, whose call count in guardrailsOn stays one.
        console.warn(`[rks] guardrails_on: the read-only approved-block conformance check threw while another halt was reported for story ${activeSession.problemId ?? "(none)"}; error: ${error}`);
        return { check: "approved_block_conformance", error };
      }
      if (found.ok) return null;
      return {
        haltReason: found.haltReason,
        ...(found.divergentFiles ? { divergentFiles: found.divergentFiles } : {}),
        ...(found.approvedBlockSource ? { approvedBlockSource: found.approvedBlockSource } : {}),
        ...(found.approvedBlockSourceError ? { approvedBlockSourceError: found.approvedBlockSourceError } : {}),
      };
    };
    // One "Also found" sentence per entry, appended to the message of the halt that reports them.
    // An approved-block entry is stated with what was observed for it, as the ship's stderr halt line states it and as
    // the preview's "Also found" sentence states it: each divergent entry by
    // approvedBlockLogEntry (line, or reason with its observed error, or content_differs line), and an unavailable
    // source by its cause and approvedBlockSourceObserved (then the observed error when there is one).
    // story version 10: one clause per entry, shared by the message and the stderr halt line, so both state the same
    // observation for each entry. Each sentence is " Also found: <clause>.", byte for byte the sentence of story
    // version 9.
    const alsoFoundClause = (e) => (e.check === "approved_block_inputs"
      ? `the approved-block inputs could not be computed (${e.error})`
      : e.check
      ? `the approved-block check could not run (${e.error})`
      : `${e.haltReason}`
        + (e.unresolvablePaths ? ` (${e.unresolvablePaths.map((p) => JSON.stringify(p)).join(", ")})` : "")
        + (e.divergentFiles ? ` (${e.divergentFiles.map(approvedBlockLogEntry).join(", ")})` : "")
        + (e.approvedBlockSource
          ? ` (${e.approvedBlockSource.cause}: ${approvedBlockSourceObserved(e.approvedBlockSource, e.approvedBlockSourceError)})`
          : ""));
    const alsoFoundSentences = (entries) => entries.map((e) => ` Also found: ${alsoFoundClause(e)}.`).join("");
    // story version 10: the stderr record of what else a halt found. It is "; alsoFound: " followed by every clause, in
    // order, joined by "; ", and it is empty when nothing else was found, so a halt with no alsoFound writes the
    // stderr output it writes today. No clause contains "the read-only approved-block", so the warn-line filters of
    // AC7, AC19 and AC21 do not match a halt line.
    const alsoFoundLogSuffix = (entries) => (entries.length > 0
      ? `; alsoFound: ${entries.map(alsoFoundClause).join("; ")}`
      : "");
    if (unstagedOutOfScope.length > 0 && scopedOutOfScope.length > 0) {
      // Any dirty, untracked or pre-staged path outside allowedFiles that is not a ship-owned artifact,
      // except the rail's own untracked state (partitionHaltStatePaths; a failed check disregards nothing).
      response.autoShipped = false;
      response.haltReason = "out_of_scope_changes";
      response.message =
        `Off-rail ship halted (out_of_scope_changes): ${scopedOutOfScope.length} changed path(s) fall outside `
        + `the write scope of story ${activeSession.problemId ?? "(none)"}: ${scopedOutOfScope.join(", ")}. `
        + `Nothing was staged, committed, merged or pushed, and every change is still in the worktree.`;
      // backlog.fix.offrail-abort-sweeps-every-issue: keep looking after the first issue. The two approved-block
      // checks below this halt are reported beside it, in the order the ship runs them. The halt is unchanged:
      // haltReason stays out_of_scope_changes, nothing is staged, and no abort runs on this path.
      const alsoFound = [
        ...(unresolvablePaths.length > 0 ? [{ haltReason: "approved_block_path_unresolvable", unresolvablePaths }] : []),
        ...[conformanceAlsoFound()].filter(Boolean),
      ];
      if (alsoFound.length > 0) {
        response.alsoFound = alsoFound;
        response.message += alsoFoundSentences(alsoFound);
        // story version 10: this halt writes a stderr line only when it reports something else found, and that line
        // names every alsoFound entry with what was observed for it (alsoFoundLogSuffix). It names no out-of-scope
        // path: those stay in the response and the message.
        console.warn(`[rks] guardrails_on: off-rail ship halted (out_of_scope_changes) for story ${activeSession.problemId ?? "(none)"}${alsoFoundLogSuffix(alsoFound)}`);
      }
      return finalizeShipOutcome(response);
    }

    // backlog.fix.offrail-ship-refuses-create-target-diverging-from-approved-block: every op "create" target in
    // the session's in-scope changed set must equal its approved block in the story note AS COMMITTED at
    // activeSession.headCommit. A difference (approved_block_divergence) or an approved source that cannot be
    // read (approved_block_source_unavailable) halts here, after the scope halts and before any branch,
    // staging, commit, push, PR or merge, and the build is aborted by abortApprovedBlockBuild: the in-scope
    // ship paths are saved to a patch and restored to the session start commit, and the rail's own files and
    // the story note are left alone. ok stays true so the handler releases the lease and ends the session; no
    // halt record and no resume call are written. Reuses changes, shipScope and scopeSnapshot.
    // backlog.fix.offrail-ship-approved-block-check-reads-quoted-paths: every staged path must be a plain
    // repo-relative path inside the project before the approved blocks are compared. One that is not halts here,
    // fail closed, before any branch, staging, commit, push, PR or merge. Nothing is discarded: a path that cannot
    // be resolved cannot be addressed safely, so the session's changes stay in the worktree.
    if (unresolvablePaths.length > 0) {
      const named = unresolvablePaths.map((p) => JSON.stringify(p)).join(", ");
      response.autoShipped = false;
      response.haltReason = "approved_block_path_unresolvable";
      response.unresolvablePaths = unresolvablePaths;
      response.storyId = activeSession.problemId ?? null;
      response.message =
        `Off-rail ship halted (approved_block_path_unresolvable): ${unresolvablePaths.length} staged path(s) could not be `
        + `resolved to a plain repo-relative path, so no approved block was compared for them: ${named}. Nothing was `
        + `staged, committed, merged or pushed, nothing was discarded, and every change is still in the worktree.`;
      // backlog.fix.offrail-abort-sweeps-every-issue: keep looking. The comparison still runs here, read-only,
      // over the same conformanceInput, and a failure or a thrown check is reported in alsoFound. The halt is
      // unchanged: nothing is staged and nothing is discarded (no abort, no buildAborted, no routeTo), because
      // the abort cannot address a path that does not resolve.
      const alsoFound = [conformanceAlsoFound()].filter(Boolean);
      if (alsoFound.length > 0) {
        response.alsoFound = alsoFound;
        response.message += alsoFoundSentences(alsoFound);
      }
      // story version 10: the halt's one stderr line is written after alsoFound is computed and ends with every
      // alsoFound entry (alsoFoundLogSuffix). With nothing else found it is the line written today, byte for byte.
      console.warn(`[rks] guardrails_on: off-rail ship halted (approved_block_path_unresolvable) for story ${response.storyId ?? "(none)"}; unresolvablePaths: ${named}${alsoFoundLogSuffix(alsoFound)}`);
      return finalizeShipOutcome(response);
    }
    // A binding above that threw, with no halt to report it beside, is rethrown here: after both halts that report
    // it, before the comparison and before any branch, staging, commit, push, PR or merge. The ship stops where the
    // dependency's unguarded binding would have thrown; it never continues on an input it could not compute.
    if (approvedBlockInputError !== null) throw approvedBlockInputError;
    // The comparison below reads the conformanceInput bound once before the out_of_scope_changes halt.
    const conformance = checkApprovedBlockConformance(projectRoot, {
      problemId: activeSession.problemId,
      headCommit: activeSession.headCommit,
      changedPaths: conformanceInput,
    });
    if (!conformance.ok) {
      const abort = abortApprovedBlockBuild(projectRoot, {
        activeSession,
        stagePaths: shipScope.stagePaths,
        allowedFiles: scopeSnapshot.allowedFiles,
        noteRel: storyNoteRel,
      });
      response.autoShipped = false;
      response.haltReason = conformance.haltReason;
      if (conformance.divergentFiles) response.divergentFiles = conformance.divergentFiles;
      if (conformance.approvedBlockSource) response.approvedBlockSource = conformance.approvedBlockSource;
      if (conformance.approvedBlockSourceError) response.approvedBlockSourceError = conformance.approvedBlockSourceError;
      response.abort = abort;
      response.buildAborted = abort.ok === true;
      response.routeTo = "po";
      response.storyId = activeSession.problemId ?? null;
      response.message = approvedBlockHaltMessage({ conformance, abort, storyId: response.storyId });
      // Recorded outside the response: the session log entry and the guardrails.on event above predate this halt.
      console.warn(approvedBlockHaltLogLine({ conformance, abort, storyId: response.storyId }));
      return finalizeShipOutcome(response);
    }

    // backlog.fix.ship-refuses-story-changed-since-arch (AC5, AC11): after every halt above (the git-read refusal,
    // the scope halts, approved_block_path_unresolvable and the approved-block halts, whose abort, buildAborted and
    // routeTo are kept for their causes) and before the generated-file check, the halt-lineage check, any branch,
    // staging, commit, either enforcement gate, push, PR or merge.
    if (shipArchCheck) return refuseStoryChangedSinceArch(response);

    // backlog.fix.offrail-admits-rendered-cursor-hooks-json: a session whose scope holds the generated
    // .cursor/hooks.json ships it only as a true render of the worktree .claude/settings.json, seeded
    // from the file at the session start commit (never HEAD). Any doubt halts, before any branch or
    // commit, with no halt record and no resume call; it runs on halt-lineage ships too.
    if (Array.isArray(scopeSnapshot?.allowedFiles) && scopeSnapshot.allowedFiles.includes(GENERATED_CURSOR_HOOKS_REL)) {
      const renderCause = await generatedCursorHooksRenderCause(projectRoot, activeSession.headCommit);
      if (renderCause !== null) {
        response.autoShipped = false;
        response.haltReason = "generated_file_not_rendered";
        response.message =
          `Off-rail ship halted (generated_file_not_rendered): ${GENERATED_CURSOR_HOOKS_REL} is not a true render of `
          + `.claude/settings.json seeded from the session start commit (${renderCause}). Regenerate it with `
          + `node scripts/sync-cursor-hooks.mjs from the session start bytes. Nothing was staged, committed, merged `
          + `or pushed, and every change is still in the worktree.`;
        return finalizeShipOutcome(response);
      }
    }

    // backlog.feat.off-rail-halted-ship-resume (Solution 8, check 3): a halt-lineage ship on a review-halt
    // chain halts when the review policy changed since the chain began. A halt, not a refusal: the hooks
    // are back and the record is replaced. Placed after the scope halts and before any branch or commit,
    // so a skipAutoShip restore never reaches it.
    if (haltRecordBase?.reviewHaltChain && reviewPolicyChangedSince(projectRoot, haltRecordBase.reviewHaltChain.reviewPolicyDigest)) {
      response.autoShipped = false;
      response.haltReason = "review_policy_changed_since_review_halt";
      response.haltedAt = "review_policy";
      response.recoveryBranch = gitState.branch;
      const policyHaltOnRecovery = haltRecordBase.recoveryLocation.kind === "recoveryBranch" && haltLineage.kind === "resumed";
      recordOffRailHalt({
        projectRoot, projectId, response, activeSession,
        haltReason: "review_policy_changed_since_review_halt",
        recoveryLocation: policyHaltOnRecovery
          ? { kind: "recoveryBranch", branch: haltRecordBase.recoveryLocation.branch }
          : { kind: "workingBranch", branch: gitState.branch },
        commitId: policyHaltOnRecovery ? readLocalBranchTip(projectRoot, haltRecordBase.recoveryLocation.branch) : gitState.head,
        baseBranch: gitState.branch,
      });
      if (policyHaltOnRecovery) response.recoveryBranch = haltRecordBase.recoveryLocation.branch;
      response.message = `Off-rail ship halted (review_policy_changed_since_review_halt): .rks/review-policy.yaml changed since the `
        + `${haltRecordBase.reviewHaltChain.firstHaltReason} halt that began this chain. The reviewer was not called and nothing was staged, committed, merged or pushed.`;
      return finalizeShipOutcome(response);
    }

    // backlog.fix.offrail-ship-halts-on-incomplete-hook-deploy: a session that changed the canonical hook source
    // may not ship while .routekit/hooks/ or the template copy is out of step with it. After every halt above and
    // before any branch, staging, commit, either enforcement gate, push, PR or merge. Like the scope halts, the
    // hooks are already restored, `ok` stays true, nothing is staged and every change stays in the worktree.
    if (sessionTouchedCanonicalHooks && hookDeployIncomplete(hookDeploy)) {
      const postDeploy = hookDeploy?.postDeploy;
      const postDeployText = !postDeploy
        ? "not run"
        : postDeploy.ok === true
          ? "passed"
          : (Array.isArray(postDeploy.issues) && postDeploy.issues.length > 0)
            ? postDeploy.issues.join("; ")
            : (postDeploy.error || "failed");
      response.autoShipped = false;
      response.haltReason = "hook_deploy_incomplete";
      response.message =
        `Off-rail ship halted (hook_deploy_incomplete): this session changed packages/hooks/ but the hook deploy did `
        + `not leave .routekit/hooks/ and templates/generic/.routekit/hooks/ in step with it (skipped: `
        + `${hookDeploy?.skipped ?? "none"}; error: ${hookDeploy?.error ?? "none"}; post-deploy check: ${postDeployText}). `
        + `Nothing was staged, committed, merged or pushed, and every change is still in the worktree.`;
      return finalizeShipOutcome(response);
    }

    const sessionShort = activeSession.sessionId.slice(0, 8);
    const branchName = `off-rail/${sessionShort}`;

    // Branch topology: 3-branch projects (working !== integration) skip the
    // remote PR/merge auto-ship and do a local merge into the working branch
    // only. Promote/release are explicit, human-led steps in 3-branch mode.
    const projectJsonForBranchConfig = loadProjectJson(projectRoot);
    const branchConfig = getBranchConfig(null, projectJsonForBranchConfig);
    const isThreeBranch = isThreeBranchTopology(branchConfig);

    const storyLine = activeSession.problemId ? `\nStory: ${activeSession.problemId}` : "";
    const commitMessage = `feat(off-rail): ${activeSession.reason.slice(0, 50)}\n\nSession: ${activeSession.sessionId}\nDuration: ${formatDuration(endEntry.durationMs)}\nFiles: ${changes.total}${storyLine}\n\n#off-rail-work${coAuthorTrailer(options.coAuthor)}`;

    const shipSteps = [];

    // Where we got to. The first shipSteps push happens well inside the try, so
    // a throw before it leaves shipSteps legitimately empty — which reads as
    // "nothing happened" when in fact something failed. This records the stage
    // so the catch can say where it stopped.
    let shipStage = "branch_create";

    // backlog.fix.gate-beta-delivery-failure-reports-landing-merge-commit: set to the landing
    // candidate immediately before each of the two `Local merge failed:` throws, and only there,
    // so the catch can tell those two firing paths apart from every other throw after
    // `shipStage = "integrate"` (the 2-branch `Push failed:` among them). Declared outside the
    // try because the landing candidate itself is scoped inside it.
    let landingAtLocalMergeFailure = null;

    try {
      // Step 1: Create off-rail branch and commit
      execSync(`git checkout -b ${branchName}`, { cwd: projectRoot, encoding: "utf8" });
      shipStage = "stage_files";
      if (shipScope.scoped) {
        // SCOPED STAGE. Only the session's own write scope plus the session
        // artifacts enter the index; every other dirty or untracked path stays in
        // the worktree and is enumerated on the response. Prevention at staging,
        // not enumeration after the commit: `scope_reconcile` is a post-hoc audit
        // of a commit that already exists, and commit f8ff97b1 is the proof that
        // a report nobody acts on does not keep a foreign file out of a story.
        //
        // Pathspecs are REAL worktree paths resolved through matchesScopePattern,
        // never raw `allowedFiles` entries — a glob handed to `git add` as a
        // literal pathspec stages nothing at all.
        //
        // Tracked/untracked split, decided by `git ls-files` (never .gitignore
        // parsing): a plain `git add` of a TRACKED file under an ignored
        // directory stages it but exits 1 with git's "paths are ignored" advice
        // (backlog.fix.ship-path-commits-tracked-files-under-ignored-dirs).
        // Tracked paths go through `git add -u`, which cannot add an untracked
        // file by construction; untracked paths keep the plain `git add`, so an
        // untracked ignored file is still refused and never force-added.
        if (shipScope.stagePaths.length > 0) {
          const lsScoped = spawnSync("git", ["ls-files", "-z", "--", ...shipScope.stagePaths], {
            cwd: projectRoot,
            encoding: "utf8",
            timeout: 60_000,
          });
          if (lsScoped.status !== 0) {
            throw new Error(`git ls-files of the ship scope failed: ${(lsScoped.stderr || "").trim()}`);
          }
          const trackedSet = new Set((lsScoped.stdout || "").split("\0").filter(Boolean));
          const trackedStagePaths = shipScope.stagePaths.filter((p) => trackedSet.has(p));
          const untrackedStagePaths = shipScope.stagePaths.filter((p) => !trackedSet.has(p));
          if (trackedStagePaths.length > 0) {
            const addTracked = spawnSync("git", ["add", "-u", "--", ...trackedStagePaths], {
              cwd: projectRoot,
              encoding: "utf8",
              timeout: 60_000,
            });
            if (addTracked.status !== 0) {
              throw new Error(`git add of the ship scope failed (tracked paths ${trackedStagePaths.join(", ")}): ${(addTracked.stderr || "").trim()}`);
            }
          }
          // A path whose deletion is already staged (a `git mv` source, a
          // `git rm`'d file) lands in untrackedStagePaths but needs no staging,
          // and a plain `git add` of it dies on "pathspec did not match"
          // (backlog.fix.offrail-ship-staged-deletion-pathspec). `--no-renames`
          // makes a staged rename source report as D. lstatSync, not
          // existsSync, so a re-created dangling symlink counts as present.
          let addableUntrackedPaths = untrackedStagePaths;
          if (untrackedStagePaths.length > 0) {
            const stagedDeletions = spawnSync("git", ["diff", "--cached", "--no-renames", "--name-only", "--diff-filter=D", "-z"], {
              cwd: projectRoot,
              encoding: "utf8",
              timeout: 60_000,
            });
            if (stagedDeletions.status !== 0) {
              throw new Error(`git add of the ship scope failed (could not list staged deletions): ${(stagedDeletions.stderr || stagedDeletions.error?.message || "").trim()}`);
            }
            addableUntrackedPaths = excludeStagedDeletions(
              untrackedStagePaths,
              stagedDeletions.stdout || "",
              (p) => {
                try {
                  fs.lstatSync(path.resolve(projectRoot, p));
                  return true;
                } catch {
                  return false;
                }
              },
            );
          }
          if (addableUntrackedPaths.length > 0) {
            const addUntracked = spawnSync("git", ["add", "--", ...addableUntrackedPaths], {
              cwd: projectRoot,
              encoding: "utf8",
              timeout: 60_000,
            });
            if (addUntracked.status !== 0) {
              throw new Error(`git add of the ship scope failed (untracked paths ${addableUntrackedPaths.join(", ")}): ${(addUntracked.stderr || "").trim()}`);
            }
          }
        }
      }
      // No else: a session with no scope halted above with haltReason no_scope
      // (backlog.feat.offrail-scope-enforced-both-ends), and a worktree that could
      // not be listed was refused before that, so the whole worktree is never swept.
      shipStage = "staging_check";

      // Check if there's actually anything to commit (changes may already be committed during the session)
      const stagingCheck = spawnSync("git", ["diff", "--cached", "--quiet"], { cwd: projectRoot });
      // backlog.feat.off-rail-halted-ship-resume: a resumed halt from the disposable off-rail branch has
      // its commits on that branch only, so with nothing staged it does NOT take the empty-index exit
      // (which would return to the base branch and leave the halted work behind): it breaks out and
      // ships the recovery tip itself through gate beta and the normal delivery, re-committing nothing.
      emptyIndexExit:
      if (stagingCheck.status === 0) {
        if (shipsRecoveryTip) break emptyIndexExit;
        // Nothing staged — changes were committed during the session
        // Clean up the temp branch we created
        execSync(`git checkout ${gitState.branch}`, { cwd: projectRoot, encoding: "utf8", stdio: "ignore" });
        spawnSync("git", ["branch", "-D", branchName], { cwd: projectRoot, encoding: "utf8" });

        // ALL CHANGES OUT OF SCOPE — NOT the same thing as "already committed".
        //
        // This branch was written when staging swept the whole worktree, which could only
        // leave an empty index if the session genuinely had nothing uncommitted.
        // Scoped staging breaks that equivalence: a session whose entire change
        // set falls outside allowedFiles now stages nothing while its work sits in
        // the worktree. Neither exit below is honest for it —
        //   - aheadCount > 0 would direct-push unrelated commits and set
        //     autoShipped:true with telemetry guardrails.direct_pushed, i.e. a
        //     false `shipped`; that is exactly the defect class
        //     backlog.fix.offrail-autoship-else-branch-false-ship closed, and
        //     tests/unit/guardrails-zero-change-no-false-ship.test.mjs is its
        //     standing witness;
        //   - aheadCount === 0 would claim the changes "were already committed and
        //     pushed", which is false while they are uncommitted on disk.
        // Return before either. autoShipped stays false, so resolveShipOutcome
        // derives nothing_to_ship and can never derive shipped here.
        if (allOutOfScope) {
          response.autoShipped = false;
          response.message =
            `Nothing was committed: all ${scopedOutOfScope.length} changed path(s) fall outside the write `
            + `scope of story ${activeSession.problemId ?? "(none)"}, so nothing was staged. The work is still `
            + `in the worktree, unstaged — commit it under a story that owns those files.`
            + (disregardedHaltState.length > 0
              ? ` Rail state left untracked under .rks/state/ (never committed, and covered by no ignore rule): ${disregardedHaltState.join(", ")}.`
              : "");
          return finalizeShipOutcome(response);
        }

        // Check if there are unpushed commits that need to be pushed
        const aheadCheck = spawnSync("git", ["rev-list", "--count", `origin/${gitState.branch}..${gitState.branch}`], { cwd: projectRoot, encoding: "utf8" });
        const aheadCount = parseInt(aheadCheck.stdout?.trim() || "0", 10);

        if (aheadCount > 0) {
          // GATE ALPHA — the empty-index path. Nothing is staged because the work
          // was committed mid-session, but it is real session work about to be
          // pushed (:1639) or reported as shipped (:1631). Both exits sit inside
          // this `if`, so one gate here dominates them.
          const gateAlpha = await runOffRailEnforcementGate({
            projectRoot,
            projectId,
            activeSession,
            changedFiles: [...changes.changed, ...changes.newFiles],
            allowedFiles: scopeSnapshot?.allowedFiles ?? null,
            gate: "gate_alpha",
            // A halt-lineage session accepts no override (backlog.feat.off-rail-halted-ship-resume, Solution 5).
            override: shipOverride,
            // NO COMMIT EXISTS on this path — the index is empty and this ship
            // produced nothing to read. The gate reports the scope reconcile as
            // unevaluated (`reason: "no_commit"`) rather than manufacturing a
            // clean result out of the staging-time intent set. A halt-lineage
            // session instead reconciles its whole range, from the recorded
            // session-start commit to the working-branch tip (Solution 4).
            commitId: haltLineage ? gitState.head : null,
            reconcileFrom: haltLineage ? activeSession.headCommit : null,
            noteRel: storyNoteRel,
            contentOnly,
          });
          shipSteps.push(...gateAlpha.steps);
          response.shipSteps = shipSteps;
          response.reviewVerdict = gateAlpha.reviewVerdict;
          response.reviewed = gateAlpha.reviewed;
          response.reviewNotice = gateAlpha.reviewNotice;
          applyGateReviewFindings(response, gateAlpha);
          response.scopeViolations = gateAlpha.scopeViolations;
          if (gateAlpha.blockFindingCategories.length > 0) {
            response.blockFindingCategories = gateAlpha.blockFindingCategories;
          }
          if (gateAlpha.overrideApplied) {
            response.enforcementOverride = { applied: true, reason: gateAlpha.overrideReason };
          }
          // Solution 8(b): on a review-halt chain a skipped or unavailable review halts.
          if (haltRecordBase?.reviewHaltChain && !gateAlpha.haltReason) {
            const alphaChainHalt = reviewChainHaltReason(gateAlpha);
            if (alphaChainHalt) {
              gateAlpha.haltReason = alphaChainHalt;
              gateAlpha.haltedAt = "gate_alpha";
            }
          }
          if (gateAlpha.haltReason) {
            // The commits stay local and unpushed on the working branch —
            // recoverable, nothing stranded.
            response.autoShipped = false;
            response.haltReason = gateAlpha.haltReason;
            response.haltedAt = gateAlpha.haltedAt;
            response.recoveryBranch = gitState.branch;
            recordOffRailHalt({
              projectRoot, projectId, response, activeSession, gateResult: gateAlpha,
              haltReason: gateAlpha.haltReason,
              recoveryLocation: { kind: "workingBranch", branch: gitState.branch },
              commitId: gitState.head,
              baseBranch: gitState.branch,
            });
            response.message = `Off-rail ship halted at gate_alpha (${gateAlpha.haltReason}). ${aheadCount} commit(s) remain unpushed on ${gitState.branch}.`;
            return finalizeShipOutcome(response);
          }

          // FULL-SUITE GATE (backlog.feat.full-suite-regression-gate), empty-index path.
          // Opt-in only: with no fullSuiteGate in .rks/project.json it runs nothing and adds
          // no step or field. Before the isThreeBranch split, so it dominates both the
          // local-only exit and the direct push below. A block pushes nothing.
          const fullSuiteAlpha = runFullSuiteGate(projectRoot);
          if (fullSuiteGateApplies(fullSuiteAlpha)) {
            shipSteps.push(fullSuiteGateStep(fullSuiteAlpha));
            response.shipSteps = shipSteps;
            response.fullSuiteGate = fullSuiteAlpha;
            if (fullSuiteAlpha.blocked) {
              response.autoShipped = false;
              response.haltReason = "full_suite_gate";
              response.haltedAt = "full_suite_gate";
              response.recoveryBranch = gitState.branch;
              recordOffRailHalt({
                projectRoot, projectId, response, activeSession, gateResult: gateAlpha,
                haltReason: "full_suite_gate",
                recoveryLocation: { kind: "workingBranch", branch: gitState.branch },
                commitId: gitState.head,
                baseBranch: gitState.branch,
              });
              response.message = `Off-rail ship halted at full_suite_gate (${fullSuiteAlpha.reason}). ${aheadCount} commit(s) remain unpushed on ${gitState.branch}.`;
              return finalizeShipOutcome(response);
            }
          }

          // 3-branch: commits remain local on the working branch. Promote is a
          // separate, human-led step (rks_promote dev → integration, via an ops Governor session / the /ops skill).
          if (isThreeBranch) {
            response.autoShipped = true;
            settleLandedHalt(response, projectRoot, activeSession, haltLineage, gitState.branch);
            response.unpushedCommits = aheadCount;
            response.localOnly = true;
            response.message = `${aheadCount} off-rail commit(s) on ${gitState.branch} (3-branch local-only — use rks_promote from an ops Governor session (/ops skill) to advance to ${branchConfig.integration})`;
            noteHaltRecordKept(response);
            return finalizeShipOutcome(response);
          }

          // 2-branch: push directly to the working/integration branch
          const pushResult = spawnSync("git", ["push", "origin", gitState.branch], { cwd: projectRoot, encoding: "utf8" });
          if (pushResult.status !== 0) {
            response.autoShipped = false;
            response.shipError = `Failed to push ${aheadCount} commit(s): ${pushResult.stderr?.trim()}`;
            response.message = `Off-rail commits exist locally but push failed. Manual push required: git push origin ${gitState.branch}`;
            return finalizeShipOutcome(response);
          }

          response.autoShipped = true;
          settleLandedHalt(response, projectRoot, activeSession, haltLineage, gitState.branch);
          response.unpushedCommits = aheadCount;
          response.message = `Pushed ${aheadCount} off-rail commit(s) to ${gitState.branch}`;
          noteHaltRecordKept(response);

          // Telemetry for direct push
          try {
            const collector = ensureTelemetryStorage(projectRoot);
            collector.emit("guardrails.direct_pushed", projectId, {
              sessionId: activeSession.sessionId,
              branch: gitState.branch,
              commitCount: aheadCount,
              reviewVerdict: gateAlpha.reviewVerdict,
              reviewed: gateAlpha.reviewed,
              reviewNotice: gateAlpha.reviewNotice,
              scopeViolations: gateAlpha.scopeViolations,
              enforcementPosture: gateAlpha.posture,
              ...(gateAlpha.overrideApplied ? { enforcementOverride: gateAlpha.overrideReason } : {}),
            });
            await collector.flush();
          } catch (e) { /* telemetry is best-effort */ }

          return finalizeShipOutcome(response);
        }

        // No unpushed commits — truly nothing to do. Do NOT claim the work was
        // "already committed and pushed": reaching here means nothing staged, so
        // there may have been nothing to commit in the first place.
        response.autoShipped = false;
        response.message = "Nothing to ship: no staged changes and no unpushed commits on "
          + `${gitState.branch}. Any session changes were already committed and pushed.`;
        return finalizeShipOutcome(response);
      }

      shipStage = "commit";
      // A resumed recovery tip with nothing new staged is shipped as it is: the halted commits are not
      // re-committed, and HEAD (the off-rail branch just created at the recovery tip) is the commit.
      const recoveryTipOnly = shipsRecoveryTip && stagingCheck.status === 0;
      const { commitId: fullCommitId, ragEmbedWarning: embedWarn } = recoveryTipOnly
        ? { commitId: gitState.head, ragEmbedWarning: null }
        : await commitAndEmbed(projectRoot, commitMessage);
      const commitId = fullCommitId.slice(0, 8);
      if (embedWarn) response.ragEmbedWarning = embedWarn;
      shipSteps.push({ step: "commit", ok: true, branch: branchName, commitId });
      shipStage = "enforcement_gate";

      // GATE BETA — the main path. Placed AFTER the commit deliberately: the
      // commit is what makes the diff reviewable (<headCommit>..HEAD is empty
      // before it), and it is what makes a halt non-destructive — the work is a
      // reachable commit on off-rail/<sessionShort>, which is only deleted after
      // a successful merge. Placed BEFORE the isThreeBranch split so it dominates
      // the local merge, the branch delete, the push and commitAndPushNote.
      const gateBeta = await runOffRailEnforcementGate({
        projectRoot,
        projectId,
        activeSession,
        changedFiles: [...changes.changed, ...changes.newFiles],
        allowedFiles: scopeSnapshot?.allowedFiles ?? null,
        gate: "gate_beta",
        // A halt-lineage session accepts no override (backlog.feat.off-rail-halted-ship-resume, Solution 5).
        override: shipOverride,
        // THE COMMIT THIS SHIP JUST MADE. Gate beta runs after it, so there is a
        // real manifest to reconcile against — this is what makes `violations` an
        // observation rather than a restatement of intent. A halt-lineage session
        // reconciles the whole range from the recorded session-start commit (Solution 4).
        commitId,
        reconcileFrom: haltLineage ? activeSession.headCommit : null,
        noteRel: storyNoteRel,
        contentOnly,
        // Gate beta runs after the commit, so HEAD is the commit under review: the
        // ONLY call site that gathers observed test evidence. Gate alpha passes none.
        // runObservedTests wraps runProjectTests with per-test result collection so the
        // run yields numeric counts.
        runner: runObservedTests,
      });
      // backlog.fix.phase-repair-records-unreviewed-remainder: a review that finished without a
      // truncated diffTruncation supersedes any earlier truncated-review record for this story.
      if (activeSession.problemId) {
        clearTruncatedReviewRecordAfterGateBeta(projectRoot, activeSession.problemId, gateBeta);
      }
      shipSteps.push(...gateBeta.steps);
      response.reviewVerdict = gateBeta.reviewVerdict;
      response.reviewed = gateBeta.reviewed;
      response.reviewNotice = gateBeta.reviewNotice;
      applyGateReviewFindings(response, gateBeta);
      response.scopeViolations = gateBeta.scopeViolations;
      // ASSIGNED HERE, not spread into the response literal above — that literal
      // is built before the commit exists, so a manifest-sourced field written
      // there would itself be intent-sourced, which is the defect this story
      // closes reappearing one field over.
      // PRESENT WHENEVER THE SHIP WAS SCOPED, `[]` when nothing was admitted —
      // the convention its sibling `unstagedOutOfScope` already documents and
      // spreads on exactly this condition (see :2561 and :2592).
      //
      // Under the old `.length > 0` guard, "scoped ship, nothing admitted" and
      // "field not produced at all" were the SAME observation to a consumer, so
      // every reader needed a defensive `|| []` and could never tell an empty
      // disclosure from a missing one. Absence now means one thing only: the ship
      // was not scoped, so there was no admission decision to disclose.
      if (shipScope.scoped) {
        response.artifactAdmissions = gateBeta.artifactAdmissions;
      }
      if (gateBeta.blockFindingCategories.length > 0) {
        response.blockFindingCategories = gateBeta.blockFindingCategories;
      }
      if (gateBeta.overrideApplied) {
        response.enforcementOverride = { applied: true, reason: gateBeta.overrideReason };
      }
      // Solution 8(b): on a review-halt chain a skipped or unavailable review halts.
      if (haltRecordBase?.reviewHaltChain && !gateBeta.haltReason) {
        const betaChainHalt = reviewChainHaltReason(gateBeta);
        if (betaChainHalt) {
          gateBeta.haltReason = betaChainHalt;
          gateBeta.haltedAt = "gate_beta";
        }
      }
      if (gateBeta.haltReason) {
        response.autoShipped = false;
        response.shipSteps = shipSteps;
        response.haltReason = gateBeta.haltReason;
        response.haltedAt = gateBeta.haltedAt;
        response.recoveryBranch = branchName;
        response.commitId = commitId;
        recordOffRailHalt({
          projectRoot, projectId, response, activeSession, gateResult: gateBeta,
          haltReason: gateBeta.haltReason,
          recoveryLocation: { kind: "recoveryBranch", branch: branchName },
          commitId: readLocalBranchTip(projectRoot, branchName),
          baseBranch: gitState.branch,
        });
        response.message = `Off-rail ship halted at gate_beta (${gateBeta.haltReason}). Work is committed on ${branchName}; ${gitState.branch} is unchanged.`;
        return finalizeShipOutcome(response);
      }

      // FULL-SUITE GATE (backlog.feat.full-suite-regression-gate), main path. Opt-in only:
      // with no fullSuiteGate in .rks/project.json it runs nothing and adds no step or field.
      // Runs against the commit just made on the off-rail branch, before the isThreeBranch
      // split, so it dominates both deliverFeatureBranch calls. A block merges, pushes and
      // delivers nothing; the work stays committed on the off-rail branch.
      //
      // LANDING CANDIDATE (backlog.feat.landing-gate-combined-tree-test). Part of the opt-in
      // gate: only with a valid enabled fullSuiteGate is the tip of gitState.branch merged into
      // the off-rail branch first, so the gate tests the tree that will land. A refusal halts
      // with the work committed on the off-rail branch, exactly as a gate block does.
      let landingBeta = null;
      if (landingGateEnabled(projectRoot)) {
        shipStage = "landing_candidate";
        const landingPrep = prepareLandingCandidate({ projectRoot, target: gitState.branch, tool: "rks_guardrails_on" });
        shipSteps.push({ step: "landing_candidate", ...landingPrep });
        if (!landingPrep.ok) {
          response.autoShipped = false;
          response.shipSteps = shipSteps;
          response.haltReason = "landing_candidate";
          response.haltedAt = "landing_candidate";
          response.landingCandidate = landingPrep;
          response.recoveryBranch = branchName;
          response.commitId = commitId;
          recordOffRailHalt({
            projectRoot, projectId, response, activeSession, gateResult: gateBeta,
            haltReason: "landing_candidate",
            recoveryLocation: { kind: "recoveryBranch", branch: branchName },
            commitId: readLocalBranchTip(projectRoot, branchName),
            baseBranch: gitState.branch,
          });
          response.message = `Off-rail ship halted at landing_candidate (${landingPrep.reason}). Work is committed on ${branchName}; ${gitState.branch} is unchanged.`;
          return finalizeShipOutcome(response);
        }
        landingBeta = landingPrep;
      }
      shipStage = "full_suite_gate";
      const fullSuiteBeta = runFullSuiteGate(projectRoot, { extraTestPaths: loadStoryTestFiles(projectRoot, activeSession?.problemId) ?? [] });
      if (fullSuiteGateApplies(fullSuiteBeta)) {
        // testedSha is HEAD observed after the run, never the prepared SHA restated.
        const testedShaBeta = landingBeta ? readHeadSha(projectRoot) : null;
        shipSteps.push(fullSuiteGateStep(fullSuiteBeta, landingBeta ? { landing: landingBeta, testedSha: testedShaBeta } : undefined));
        response.fullSuiteGate = fullSuiteBeta;
        if (fullSuiteBeta.blocked) {
          response.autoShipped = false;
          response.shipSteps = shipSteps;
          response.haltReason = "full_suite_gate";
          response.haltedAt = "full_suite_gate";
          response.recoveryBranch = branchName;
          response.commitId = commitId;
          recordOffRailHalt({
            projectRoot, projectId, response, activeSession, gateResult: gateBeta,
            haltReason: "full_suite_gate",
            recoveryLocation: { kind: "recoveryBranch", branch: branchName },
            commitId: readLocalBranchTip(projectRoot, branchName),
            baseBranch: gitState.branch,
          });
          response.message = `Off-rail ship halted at full_suite_gate (${fullSuiteBeta.reason}). Work is committed on ${branchName}; ${gitState.branch} is unchanged.${landingMergeCommitNote(landingBeta, branchName, commitId)}`;
          return finalizeShipOutcome(response);
        }
      }

      // LANDING VERIFY (backlog.feat.landing-gate-combined-tree-test): gitState.branch must still
      // be the tip merged in before the gate, and HEAD the prepared tree, or nothing is delivered.
      if (landingBeta) {
        shipStage = "landing_verify";
        const landingVerify = verifyTargetUnmoved({ projectRoot, target: gitState.branch, expectedTargetSha: landingBeta.targetSha, preparedSha: landingBeta.preparedSha });
        shipSteps.push({ step: "landing_verify", ...landingVerify });
        if (!landingVerify.ok) {
          response.autoShipped = false;
          response.shipSteps = shipSteps;
          response.haltReason = "landing_verify";
          response.haltedAt = "landing_verify";
          response.landingVerify = landingVerify;
          response.recoveryBranch = branchName;
          response.commitId = commitId;
          recordOffRailHalt({
            projectRoot, projectId, response, activeSession, gateResult: gateBeta,
            haltReason: "landing_verify",
            recoveryLocation: { kind: "recoveryBranch", branch: branchName },
            commitId: readLocalBranchTip(projectRoot, branchName),
            baseBranch: gitState.branch,
          });
          response.message = `Off-rail ship halted at landing_verify (${landingVerify.reason}). Work is committed on ${branchName}; ${gitState.branch} is unchanged.${landingMergeCommitNote(landingBeta, branchName, commitId)}`;
          return finalizeShipOutcome(response);
        }
      }

      shipStage = "integrate";
      if (isThreeBranch) {
        // 3-branch: local merge off-rail branch into working branch (no push, no PR).
        // Promote/release are explicit, human-led steps.
        //
        // Delivery is delegated to the SHARED implementation. `target` is REQUIRED and has
        // no default: we pass `gitState.branch`, the branch the operator was on when
        // guardrails went off, which is what this rail has always merged into. Passing
        // `branchConfig.working` here would silently retarget an escape hatch that can be
        // started from any branch.
        const delivery = deliverFeatureBranch({
          projectRoot,
          featureBranch: branchName,
          branchConfig,
          target: gitState.branch,
        });
        const lmRecord = delivery.steps.find((s) => s.kind === "local_merge");
        // RE-RAISE (Decision 3, option a). The off-rail failure observable is preserved
        // byte-for-byte: same message shape, same `try`, so response.failedStage stays
        // "integrate" (set just above), response.shipError/message are unchanged and
        // shipOutcome stays "failed". Mapping this to an ok:false step instead would
        // reclassify a merge that never merged as "shipped_with_failures".
        if (!delivery.ok) {
          landingAtLocalMergeFailure = landingBeta;
          throw new Error(`Local merge failed: ${delivery.error}`);
        }
        // NOTE: this arm's step name is SNAKE `local_merge` — the 2-branch arm below uses
        // KEBAB `local-merge`. Off-rail's vocabulary is mixed, not uniformly kebab, and
        // tests/unit/guardrails-on-three-branch.spec.mjs:143/:145 pin this spelling.
        shipSteps.push({
          step: "local_merge",
          ok: true,
          from: branchName,
          to: gitState.branch,
          warning: lmRecord?.warning,
        });
        shipSteps.push({ step: "working_pr", skipped: true, reason: "three_branch_local_only" });
        shipSteps.push({ step: "working_merge", skipped: true, reason: "three_branch_local_only" });
        shipSteps.push({ step: "cycle_complete", skipped: true, reason: "three_branch_local_only" });
        shipSteps.push(await buildOffRailCostStep(projectRoot, activeSession.problemId, projectJsonForBranchConfig));

        response.autoShipped = true;
        settleLandedHalt(response, projectRoot, activeSession, haltLineage, gitState.branch);
        response.shipSteps = shipSteps;
        response.commitId = commitId;
        response.localOnly = true;
        response.message = `Off-rail changes merged locally into ${gitState.branch} (3-branch — use rks_promote from an ops Governor session (/ops skill) to advance to ${branchConfig.integration})`;
        noteHaltRecordKept(response);

        try {
          const collector = ensureTelemetryStorage(projectRoot);
          collector.emit("guardrails.auto_shipped", projectId, {
            sessionId: activeSession.sessionId,
            commitId,
            filesChanged: changes.total,
            localOnly: true,
            workingBranch: gitState.branch,
            ...buildPhaseAdvanceTelemetry(shipSteps),
            reviewVerdict: gateBeta.reviewVerdict,
            reviewed: gateBeta.reviewed,
            reviewNotice: gateBeta.reviewNotice,
            scopeViolations: gateBeta.scopeViolations,
            enforcementPosture: gateBeta.posture,
            ...(gateBeta.overrideApplied ? { enforcementOverride: gateBeta.overrideReason } : {}),
          });
          await collector.flush();
        } catch (e) { /* telemetry is best-effort */ }
      } else {
        // 2-branch: local merge into the working branch, delete feature branch,
        // push the working branch directly — no remote feature branch, one CI run.
        //
        // Delivery is delegated to the SHARED implementation. `target` is REQUIRED and has
        // no default: we pass `gitState.branch` for the same reason as the 3-branch arm.
        // The `git checkout` this block used to perform before deleting is gone — it was
        // redundant, because local-merge.mjs:19 already checks out the target, and the
        // delete now happens inside the shared module immediately after that checkout.
        const delivery = deliverFeatureBranch({
          projectRoot,
          featureBranch: branchName,
          branchConfig,
          target: gitState.branch,
        });

        // Map the shared module's NEUTRAL record kinds into THIS rail's own vocabulary.
        // Off-rail's vocabulary is mixed by history — kebab here, snake in the 3-branch
        // arm above — so the mapping is per-arm and neither spelling may drift.
        //
        // RE-RAISE (Decision 3, option a). Delivery failures are reported by THROWING, as
        // they always were: same two message shapes, inside the same `try`, after
        // `shipStage = "integrate"`. So response.failedStage, response.shipError,
        // response.message and shipOutcome "failed" are all preserved byte-for-byte.
        // Mapping these to ok:false steps instead would reclassify a merge that never
        // merged as "shipped_with_failures" — merged and pushed, but with a failed step —
        // which is false.
        if (delivery.mode === "local_merge_failed") {
          landingAtLocalMergeFailure = landingBeta;
          throw new Error(`Local merge failed: ${delivery.error}`);
        }
        shipSteps.push({ step: "local-merge", ok: true, from: branchName, to: gitState.branch });

        const deleteRecord = delivery.steps.find((s) => s.kind === "delete_branch");
        if (deleteRecord) {
          // `ok` is DERIVED from the shared module's observed record, never asserted as a
          // literal — same discipline as the on-rail mapping.
          shipSteps.push({ step: "delete-branch", ok: deleteRecord.ok === true, branch: branchName, ...(deleteRecord.error ? { error: deleteRecord.error } : {}) });
        }

        // A failed DELETE does NOT abort the push and does NOT throw — the shared module
        // pushes regardless, exactly as this block's fall-through did. Only a failed PUSH
        // re-raises.
        const pushRecord = delivery.steps.find((s) => s.kind === "push_working");
        if (!pushRecord || pushRecord.ok === false) {
          throw new Error(`Push failed: ${pushRecord?.error ?? delivery.error}`);
        }
        shipSteps.push({ step: "push-staging", ok: true, branch: gitState.branch });
        shipSteps.push(await buildOffRailCostStep(projectRoot, activeSession.problemId, projectJsonForBranchConfig));

        // backlog.fix.cycle-complete-ungated-hard-reset: this is caller #4 — the auto-ship that
        // terminates every documented off-rail build per CLAUDE.md, and therefore the most
        // dangerous route into the destructive reset. It is deliberately NOT opted in.
        //
        // On the healthy path the gate never fires: the push at the top of this block has already
        // sent `gitState.branch` to origin, so the working branch is not ahead and the reset is a
        // no-op. The gate only bites when that push was skipped or failed and local commits
        // remain — which is precisely the state in which the old unconditional reset destroyed
        // them. Refusing and reporting is the correct outcome there; hardcoding `true` here would
        // reinstate the defect at its worst call site.
        const cycleResult = await runCycleComplete({ projectRoot, discardLocalCommits: false });
        shipSteps.push({
          step: "cycle_complete",
          ok: cycleResult.ok,
          branch: cycleResult.branch,
          // backlog.fix.cycle-complete-discards-uncommitted-changes: on success, the tracked paths
          // observed dirty before AND after the sync — the post-condition backing
          // `unstagedOutOfScope` above. Always an array.
          ...(cycleResult.ok ? { preservedPaths: cycleResult.preservedPaths ?? [] } : {}),
          // collectFailedShipSteps already promotes an `ok: false` step into failedShipSteps;
          // carry the cause so the Dispatcher sees WHY and how to proceed, not just that it failed.
          ...(cycleResult.ok ? {} : {
            error: cycleResult.error,
            ...(cycleResult.hint ? { hint: cycleResult.hint } : {}),
            ...(cycleResult.localCommitsDiscarded ? { localCommitsDiscarded: cycleResult.localCommitsDiscarded } : {}),
            dirtyPaths: cycleResult.dirtyPaths ?? [],
          }),
        });

        // Advance the off-rail story's phase to `integrated` so rks_release sees it as
        // releasable (populates releasedStories). The off-rail flow never runs rks_exec, so
        // this is the only place the arch-approved → executing → executed → integrated ladder
        // advances. Best-effort: a phase-advance failure must NOT undo the merge+push that
        // already succeeded — reconcileToIntegrated never throws; we only record the step.
        if (activeSession.problemId) {
          // Advisory lets the merge land; it must NOT also mark the story done.
          // The decision is the gate's (one implementation, no findings scan
          // here) — this branch only records it. RESTRUCTURED, not no-op'd:
          // phaseResult is declared BY the reconcileToIntegrated call, so the
          // ship-note block below cannot simply be left reading it.
          const advanceSuppression = gateBeta.phaseAdvanceSuppression;
          if (advanceSuppression) {
            // NO `ok` KEY, deliberately. Key ABSENCE is what marks this a
            // legitimate skip rather than a failure to any step-reducing
            // consumer; `ok: false` would report the gate doing its job as a bug.
            shipSteps.push({
              step: "advance_phase",
              skipped: true,
              reason: advanceSuppression.reason,
              // CONDITIONAL SPREAD, not an unconditional key. The legacy
              // suppression cause supplies no remedy, and its step must stay the
              // byte-identical three-keyed shape the source-literal test pins.
              ...(advanceSuppression.remedy ? { remedy: advanceSuppression.remedy } : {}),
              // TRUNCATED CAUSE ONLY (backlog.fix.phase-repair-records-unreviewed-remainder): only
              // rule 3a sets partialFiles, so every other cause keeps its exact shape.
              ...(advanceSuppression.partialFiles
                ? {
                    unseenFiles: advanceSuppression.unseenFiles,
                    partialFile: advanceSuppression.partialFile,
                    partialFiles: advanceSuppression.partialFiles,
                    originalChars: advanceSuppression.originalChars,
                    includedChars: advanceSuppression.includedChars,
                  }
                : {}),
            });
            // Dispatcher-visible, and NOT named autoShipSuppressed — see
            // resolveShipOutcome, which ranks that key above autoShipped and
            // would report this completed merge as "skipped".
            response.phaseAdvanceSuppressed = {
              reason: advanceSuppression.reason,
              // ABSENT, not undefined. Only the legacy cause measures these two;
              // the coverage and not-assessed causes measure neither, and emitting
              // them as `undefined` would advertise a measurement never taken.
              // Those causes carry their measured quantity inside the reason
              // string instead — these two keys count something else entirely.
              ...(advanceSuppression.categories ? { categories: advanceSuppression.categories } : {}),
              ...(advanceSuppression.findingCount !== undefined
                ? { findingCount: advanceSuppression.findingCount }
                : {}),
              ...(advanceSuppression.remedy ? { remedy: advanceSuppression.remedy } : {}),
              // Same truncated-cause-only measurements as the ship step above.
              ...(advanceSuppression.partialFiles
                ? {
                    unseenFiles: advanceSuppression.unseenFiles,
                    partialFile: advanceSuppression.partialFile,
                    partialFiles: advanceSuppression.partialFiles,
                    originalChars: advanceSuppression.originalChars,
                    includedChars: advanceSuppression.includedChars,
                  }
                : {}),
            };
            // Persist what was never reviewed so a later rks_phase_repair, in any session, can
            // record it on the story (ARCH ruling option (b)). Reviewed range: the session's head
            // commit .. the ship commit gate beta reviewed.
            const truncatedSuppression = isTruncatedSuppression(advanceSuppression);
            if (truncatedSuppression) {
              response.truncatedReviewRecord = writeTruncatedReviewRecord(projectRoot, activeSession.problemId, advanceSuppression, {
                reviewedFrom: activeSession.headCommit ?? null,
                reviewedTo: fullCommitId ?? commitId ?? null,
              });
            }
            // Every OTHER suppressing reason leaves a record too (backlog.feat.suppression-review-
            // record-all-reasons), at the same path, after the gate-beta clear above, so this run's
            // record survives. The only call site of the writer.
            if (!truncatedSuppression) {
              response.suppressionReviewRecord = writeSuppressionReviewRecordForGate(projectRoot, activeSession.problemId, advanceSuppression, gateBeta, {
                reviewedFrom: activeSession.headCommit ?? null,
                reviewedTo: fullCommitId ?? commitId ?? null,
              });
            }
            // No reconcileToIntegrated, so no phase bump, so nothing to commit:
            // the ship-note step is not taken. That falls out of the existing
            // phaseResult.ok gate below — no second gate is added.
          } else {
            const phaseResult = await reconcileToIntegrated(projectRoot, activeSession.problemId, projectId);
            // Conditional spread so a permitted-under-partial-diff advance is
            // distinguishable in telemetry from a clean one. Reporting it as
            // clean would be the same defect wearing the opposite sign.
            shipSteps.push({ step: "advance_phase", ok: phaseResult.ok, to: phaseResult.to || null, ...(gateBeta.phaseAdvanceNotice ? { notice: gateBeta.phaseAdvanceNotice } : {}) });

            // bug #7: reconcileToIntegrated wrote the story note to `phase: integrated` on disk
            // with NO git (it runs after the commit+push above), leaving the note dirty and the
            // branch out of sync — which blocks the next rks_release. Persist the just-bumped
            // note so the tree ends clean and synced. Guarded on the phase advance actually
            // succeeding; a no-op when the note isn't dirty; never fails the ship on push error.
            if (phaseResult.ok) {
              const notePath = path.join(resolveNotesDir(projectRoot), `${activeSession.problemId}.md`);
              const noteMessage = `chore(story): advance ${activeSession.problemId} to ${phaseResult.to || "integrated"}`;
              // backlog.fix.offrail-ship-and-phase-repair-skip-archive: ok alone is not evidence
              // of integration. reconcileToIntegrated also reports ok with the note absent and at
              // a phase with no ladder step, and neither carries to "integrated". Archive (status
              // implemented, z_implemented rename, both paths committed) only when it does;
              // otherwise record the skip with NO ok key and persist the note exactly as before.
              let noteResult;
              if (phaseResult.to === "integrated") {
                const shipped = archiveAndCommitIntegratedNote(projectRoot, activeSession.problemId, gitState.branch, noteMessage);
                noteResult = shipped.note;
                const archive = shipped.archive;
                shipSteps.push(
                  archive.skipped
                    ? { step: "archive", skipped: true, reason: archive.reason, newPath: archive.newPath }
                    : {
                        step: "archive",
                        ok: archive.archived === true,
                        newPath: archive.newPath,
                        ...(archive.error ? { error: archive.error } : {}),
                      },
                );
              } else {
                shipSteps.push({ step: "archive", skipped: true, reason: `phase not integrated (to: ${phaseResult.to || "none"})` });
                noteResult = commitAndPushNote(projectRoot, notePath, gitState.branch, noteMessage);
              }
              if (!noteResult.skipped) {
                shipSteps.push({
                  step: "ship-note",
                  ok: noteResult.ok,
                  ...(noteResult.commitId ? { commitId: noteResult.commitId } : {}),
                  ...(noteResult.error ? { error: noteResult.error } : {}),
                });
              }
            }
          }
        }

        response.autoShipped = true;
        settleLandedHalt(response, projectRoot, activeSession, haltLineage, gitState.branch);
        response.shipSteps = shipSteps;
        response.commitId = commitId;
        response.message = `Off-rail changes merged to ${gitState.branch} and pushed to origin/${gitState.branch}`;
        noteHaltRecordKept(response);

        try {
          const collector = ensureTelemetryStorage(projectRoot);
          collector.emit("guardrails.auto_shipped", projectId, {
            sessionId: activeSession.sessionId,
            commitId,
            filesChanged: changes.total,
            reviewVerdict: gateBeta.reviewVerdict,
            reviewed: gateBeta.reviewed,
            reviewNotice: gateBeta.reviewNotice,
            ...buildPhaseAdvanceTelemetry(shipSteps),
            scopeViolations: gateBeta.scopeViolations,
            enforcementPosture: gateBeta.posture,
            ...(gateBeta.overrideApplied ? { enforcementOverride: gateBeta.overrideReason } : {}),
          });
          await collector.flush();
        } catch (e) { /* telemetry is best-effort */ }
      }

    } catch (shipError) {
      response.failedStage = shipStage;
      response.autoShipped = false;
      response.shipSteps = shipSteps;
      response.shipError = shipError.message;
      response.message = `Failed to auto-ship off-rail changes: ${shipError.message}. Manual intervention required.`;
      // Additive only: failedStage, shipError, message and shipOutcome above are untouched.
      const landingMergeCommit = observeLandingMergeCommit(projectRoot, landingAtLocalMergeFailure, branchName);
      if (landingMergeCommit) response.landingMergeCommit = landingMergeCommit;

      // Try to get back to working branch on failure
      try {
        execSync(`git checkout ${gitState.branch}`, { cwd: projectRoot, encoding: "utf8", stdio: "ignore" });
      } catch (e) { /* best effort */ }
    }
  } else {
    // backlog.fix.ship-refuses-story-changed-since-arch (AC3, AC11): the branch that does not auto-ship refuses
    // first, before the suppression flag below, the change-count failure and the unpushed-commit push.
    if (shipArchCheck) return refuseStoryChangedSinceArch(response);

    // Distinguish "the caller told us not to ship" from "there was nothing to
    // ship" — exec.mjs and test-runner.mjs always suppress, and would otherwise
    // report nothing_to_ship on sessions that had real changes.
    //
    // Deliberately set HERE rather than before the gate above: an earlier
    // reference to the suppression flag would move the start of the source slice
    // in tests/unit/off-rail-enforcement-helpers.test.mjs, which anchors on the
    // first occurrence of that token.
    if (options.skipAutoShip) response.autoShipSuppressed = true;

    // An UNCOMPUTABLE change count lands here too, because getChangedFilesSince
    // reports total:0 when git failed. That is not "nothing to ship" — it is "we
    // do not know what there was to ship", and it must never resolve to shipped.
    // shipError makes resolveShipOutcome return "failed" (it outranks every other
    // branch), and the return is immediate so the ahead-count below never runs
    // against a state we could not measure.
    if (changeCountError) {
      response.autoShipped = false;
      response.shipError = `Could not compute the off-rail change count: ${changeCountError}`;
      response.message =
        `Change detection FAILED (${changeCountError}). No ship was attempted and nothing was pushed — `
        + `the session's work, if any, is still in the worktree. Resolve the git state and inspect manually.`;
      return finalizeShipOutcome(response);
    }

    // No uncommitted changes, but check for unpushed commits on staging
    // This handles the case where work was committed during off-rail but not pushed
    const isStaging = gitState.branch === "staging";

    if (isStaging) {
      try {
        // FETCH BEFORE COUNTING. `origin/<branch>` is a local remote-tracking ref
        // that goes stale the moment anyone else pushes; counting against it
        // without a fetch reported commits that were already on the remote — the
        // "102 unpushed commits" on a session that changed nothing.
        // Best-effort: an offline or absent remote must not fail the restore, so a
        // failed fetch only marks the count as possibly stale.
        const fetchResult = spawnSync("git", ["fetch", "origin", gitState.branch], {
          cwd: projectRoot,
          encoding: "utf8",
          timeout: 120_000,
        });
        if (fetchResult.error || fetchResult.status !== 0) {
          response.aheadCountStale = true;
        }

        const aheadCheck = spawnSync("git", ["rev-list", "--count", `origin/${gitState.branch}..${gitState.branch}`], { cwd: projectRoot, encoding: "utf8" });
        const aheadCount = parseInt(aheadCheck.stdout?.trim() || "0", 10);

        if (aheadCount > 0) {
          // DO NOT PUSH. Reaching this branch means the session changed nothing,
          // so any ahead commits are by construction NOT this session's work.
          // Pushing them and reporting a successful auto-ship told the Dispatcher
          // a ship had happened when the session had shipped nothing, so the
          // ship-claiming fields are gone from this path entirely. Report the
          // count as unpushedCommits instead — matching the already-
          // corrected in-gate sites — and leave them alone.
          response.autoShipped = false;
          response.unpushedCommits = aheadCount;
          response.message =
            `No changes detected during guardrails-off session. ${aheadCount} pre-existing unpushed `
            + `commit(s) on ${gitState.branch} were NOT pushed — this session did not author them. `
            + `Push them explicitly if that is what you want.`;

          // Telemetry for the detection (no push happened).
          try {
            const collector = ensureTelemetryStorage(projectRoot);
            collector.emit("guardrails.unpushed_detected", projectId, {
              sessionId: activeSession.sessionId,
              branch: gitState.branch,
              commitCount: aheadCount,
              pushed: false,
              ...(response.aheadCountStale ? { aheadCountStale: true } : {}),
            });
            await collector.flush();
          } catch (e) { /* telemetry is best-effort */ }
        } else {
          response.autoShipped = false;
          response.message = "No changes detected during guardrails-off session.";
        }
      } catch (e) {
        response.autoShipped = false;
        response.message = "No changes detected during guardrails-off session.";
      }
    } else {
      response.autoShipped = false;
      response.message = "No changes detected during guardrails-off session.";
    }
    // backlog.feat.off-rail-halted-ship-resume (Solution 10, tenth amendment): disregarded rail state is
    // named, never counted as a change and never offered for commit.
    if (disregardedHaltState.length > 0) {
      response.message = `${response.message} Rail state under .rks/state/ was left untracked and is never committed `
        + `(no ignore rule covers it): ${disregardedHaltState.join(", ")}.`;
    }
  }

  return finalizeShipOutcome(response);
}

/**
 * Validate hooks registration
 * 
 * Compares hooks present in .routekit/hooks/ with those registered in .claude/settings.json
 * 
 * @param {string} projectRoot - Project root directory
 * @returns {Object} Analysis of hook registration status
 */
export function validateHooksRegistration(projectRoot) {
  const hooksDir = path.join(projectRoot, HOOKS_DIR);
  const settingsPath = path.join(projectRoot, ".claude/settings.json");

  // Get hook files from directory
  let hookFiles = [];
  if (fs.existsSync(hooksDir)) {
    try {
      for (const tier of ['system', 'write', 'read']) {
        const tierDir = path.join(hooksDir, tier);
        if (fs.existsSync(tierDir)) {
          fs.readdirSync(tierDir)
            .filter(f => f.endsWith('.mjs'))
            .forEach(f => hookFiles.push(f.replace('.mjs', '')));
        }
      }
    } catch (error) {
      // Directory exists but can't read - return empty array
    }
  }

  // Get registered hooks from settings
  let registeredHooks = [];
  let settingsExists = false;

  if (fs.existsSync(settingsPath)) {
    settingsExists = true;
    try {
      const settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
      if (settings.tools && settings.tools.bash && settings.tools.bash.hooks) {
        registeredHooks = settings.tools.bash.hooks;
      }
    } catch (error) {
      // Settings file exists but can't parse - treat as no registered hooks
    }
  }

  // Compare hooks
  const registered = hookFiles.filter(hook => registeredHooks.includes(hook));
  const unregistered = hookFiles.filter(hook => !registeredHooks.includes(hook));

  return {
    registered,
    unregistered,
    total: hookFiles.length,
    settingsExists
  };
}

/**
 * Get session history
 */
export function getSessionHistory(projectRoot, limit = 10) {
  const logPath = path.join(projectRoot, SESSION_LOG);
  if (!fs.existsSync(logPath)) {
    return { ok: true, sessions: [], total: 0 };
  }

  const lines = fs.readFileSync(logPath, "utf8").trim().split("\n").filter(Boolean);

  // Group start/end entries by sessionId
  const sessionMap = new Map();
  for (const line of lines) {
    try {
      const entry = JSON.parse(line);
      // Provenance records are not sessions: skipping them keeps a start entry's reason
      // intact and stops a sessionId:null record counting as a phantom session in total.
      if (isHooksBakProvenanceEntry(entry)) continue;
      const existing = sessionMap.get(entry.sessionId) || {};
      sessionMap.set(entry.sessionId, { ...existing, ...entry });
    } catch (e) {
      continue;
    }
  }

  // Convert to array and sort by startedAt
  const allSessions = Array.from(sessionMap.values())
    .sort((a, b) => new Date(b.startedAt) - new Date(a.startedAt))
    .slice(0, limit);

  // Get hooks health status
  const hooksHealth = getHooksHealth(projectRoot);

  // Detect state conflicts using state file
  const currentState = readGuardState(projectRoot);
  const activeSession = getActiveSession(projectRoot);

  const warnings = [];
  let resolvedActiveSession = activeSession;

  // Check for legacy hooks.bak directory
  const hooksBakPath = path.join(projectRoot, HOOKS_BAK_DIR);
  if (fs.existsSync(hooksBakPath)) {
    warnings.push("Legacy hooks.bak/ directory found. Next guardrails toggle will clean it up.");
  }

  // Auto-close stale sessions: state file says active but session log says open
  if (activeSession && currentState.active !== false) {
    const recoveryEntry = {
      sessionId: activeSession.sessionId,
      endedAt: new Date().toISOString(),
      endReason: "auto_recovered",
      durationMs: Date.now() - new Date(activeSession.startedAt).getTime(),
      changesDetected: 0,
      changedFiles: [],
      newFiles: [],
      autoWorkflow: false,
      note: "Session auto-closed on status check - state file shows active but session was never ended",
    };
    appendSessionLog(projectRoot, recoveryEntry);

    const closedSession = { ...activeSession, ...recoveryEntry };
    sessionMap.set(activeSession.sessionId, closedSession);
    const idx = allSessions.findIndex(s => s.sessionId === activeSession.sessionId);
    if (idx >= 0) {
      allSessions[idx] = closedSession;
    }

    warnings.push(`Auto-closed stale session ${activeSession.sessionId.slice(0, 8)}: state file shows active, session marked as recovered.`);
    resolvedActiveSession = null;
  }

  return {
    ok: true,
    sessions: allSessions,
    total: sessionMap.size,
    activeSession: resolvedActiveSession,
    hooksHealth,
    ...(warnings.length > 0 ? { warnings } : {}),
  };
}

/**
 * Format duration in human-readable form
 */
function formatDuration(ms) {
  const seconds = Math.floor(ms / 1000);
  const minutes = Math.floor(seconds / 60);
  const hours = Math.floor(minutes / 60);

  if (hours > 0) {
    return `${hours}h ${minutes % 60}m`;
  } else if (minutes > 0) {
    return `${minutes}m ${seconds % 60}s`;
  } else {
    return `${seconds}s`;
  }
}

/**
 * backlog.fix.landing-refusal-hints-observed-branch-state: the gate-beta full_suite_gate and
 * landing_verify halt messages report commitId (the work commit), but when landing preparation
 * merged the target in (landing.mergedTarget true) the off-rail branch's tip is that landing merge
 * commit, on top of the work commit. "" otherwise, so those messages are unchanged.
 */
/**
 * backlog.fix.gate-beta-delivery-failure-reports-landing-merge-commit. On a gate-beta
 * `Local merge failed:` path, returns `{ branch, sha, message }` when the landing candidate
 * merged the target in (mergedTarget true) AND refs/heads/<branchName>, rev-parsed now, still
 * equals preparedSha (R8: the observed SHA is reported, never the recorded one restated).
 * Returns null in every other case, including a failed or differing rev-parse.
 */
function observeLandingMergeCommit(projectRoot, landing, branchName) {
  if (landing?.mergedTarget !== true || typeof landing.preparedSha !== "string") return null;
  let observed;
  try {
    const r = spawnSync("git", ["rev-parse", "--verify", "--quiet", `refs/heads/${branchName}`], { cwd: projectRoot, encoding: "utf8", timeout: 15_000 });
    if (r.error || r.status !== 0) return null;
    observed = (r.stdout || "").trim();
  } catch {
    return null;
  }
  if (!observed || observed !== landing.preparedSha) return null;
  return {
    branch: branchName,
    sha: observed,
    message: `${branchName} carries the landing merge commit ${observed}; the local merge of ${branchName} into ${landing.target} failed.`,
  };
}

function landingMergeCommitNote(landing, branchName, commitId) {
  if (landing?.mergedTarget !== true) return "";
  return ` ${branchName} also carries the landing merge commit ${landing.preparedSha} (${landing.target} at ${landing.targetSha} merged in before the gate) on top of the work commit ${commitId}.`;
}
