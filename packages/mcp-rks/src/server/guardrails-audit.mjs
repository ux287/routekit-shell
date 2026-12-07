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
import { randomUUID } from "crypto";
import { ensureTelemetryStorage } from "@routekit/telemetry";
import { runCycleComplete } from "./git-tools.mjs";
import { getHooksHealth, restoreHooksFromTemplate } from "./hooks-health.mjs";
import { parseFrontmatter, resolveNotesDir } from "../dendron.mjs";
import { PHASE_GATE_GUARDRAIL } from "../workflow/phases.mjs";
import { noteSubjectDigest, noteV1SubjectDigest, noteLegacySubjectDigest, notePreCarveOutSubjectDigest, isCurrentArchSubjectVersion } from "../workflow/arch-verdict.mjs";
import { reconcileToIntegrated } from "../workflow/auto-phase.mjs";
import { truncatedReviewRecordPath, deleteTruncatedReviewRecord, REVIEW_RECORD_SUPPRESSED } from "../workflow/auto-phase.mjs";
import { normalizeTargetFiles } from "../shared/normalize-target-files.mjs";
import { normalizeAcCoverage } from "../shared/ac-coverage.mjs";
// localMerge is NOT imported here any more: this rail's delivery is delegated to
// deliverFeatureBranch, which calls it. Importing it without a call site is the same dead
// reference AC 15 removes on the on-rail side.
import { isThreeBranchTopology, deliverFeatureBranch } from "./git/branch-delivery.mjs";
import { runFullSuiteGate, fullSuiteGateApplies, fullSuiteGateStep } from "../exec/full-suite-gate.mjs";
import { landingGateEnabled, prepareLandingCandidate, readHeadSha, verifyTargetUnmoved } from "../exec/landing-candidate.mjs";
import { loadStoryTestFiles, loadStoryExistingTestFiles } from "../shared/story-test-files.mjs";
import { runProjectTests } from "../exec/command-runner.mjs";
import { checkLease } from "../shared/project-lease.mjs";
import { getBranchConfig } from "./project.mjs";
import { getCurrentBranch } from "../utils/git.mjs";
import { archiveShippedStory } from "./story-ship.mjs";
import { commitAndEmbed } from '../shared/commit-and-embed.mjs';
import { appendProvenanceTrailer } from '../shared/commit-provenance.mjs';
import { coAuthorTrailer } from '../shared/commit-attribution.mjs';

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

const SESSION_LOG = ".rks/guardrails-off-sessions.jsonl";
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
 * Idempotent no-op when the note is not dirty (never makes an empty commit). Never throws —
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
    const commit = spawnSync("git", ["commit", "-m", committedMessage, "--", ...pathspec], { cwd: projectRoot, encoding: "utf8", timeout: 15_000 });
    if (commit.status !== 0) {
      return { ok: false, error: `git commit of story note failed: ${(commit.stderr || commit.stdout || "").trim()}` };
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
  "already merged — call rks_phase_repair with this storyId to advance the phase on the " +
  "evidence of the merged commit. rks_phase_repair refuses unless a commit carrying this " +
  "story's trailer is reachable from the integration branch.";

/**
 * The remedy for a TRUNCATED review (rule 3a), and why it is not REPAIR_REMEDY.
 *
 * backlog.fix.offrail-ship-advances-on-truncated-review. REPAIR_REMEDY tells the operator to
 * re-ship, which does not clear this cause: the review diff is cut at the review character
 * cap, so a re-ship of the same oversized diff is truncated again. AC_REMEDY is inoperative
 * here (advanceOnUnassessedAC is read at rule 5, below the truncated return) and, by user
 * decision, must not permit a truncated review anyway.
 */
const TRUNCATED_REMEDY =
  "the review diff exceeded the review character cap and was truncated, so part of the change " +
  "was never reviewed. A re-ship will be truncated again while the diff exceeds the cap. If " +
  "the implementation is already merged and you accept the unreviewed remainder, call " +
  "rks_phase_repair with this storyId to advance the phase on the evidence of the merged " +
  "commit. rks_phase_repair refuses unless a commit carrying this story's trailer is " +
  "reachable from the integration branch.";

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
  const run = spawnSync("git", ["status", "--porcelain", "-z", "-uall"], {
    cwd: projectRoot,
    encoding: "utf8",
    timeout: 60_000,
  });
  if (run.error) return { paths: [], error: run.error.message };
  if (run.status !== 0) {
    return { paths: [], error: (run.stderr || "").trim() || `git status --porcelain exited ${run.status}` };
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
 * `scoped: false` means "stage everything" and is returned for two distinct
 * reasons, both deliberate:
 *   - `no_scope`  — the session has no `allowedFiles` (no problemId, or a story
 *     with no targetFiles). The escape hatch must still ship; committing nothing
 *     would wedge exactly the sessions with the least structure.
 *   - `enumeration_failed` — git could not describe the worktree. Falling back to
 *     the historical sweep is safer than silently committing a partial set from a
 *     list we know is incomplete.
 *
 * `contentOnly` narrows the session-artifact allowlist to the story note alone
 * (see isShipArtifactPath). It does not change the `no_scope` fallback.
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
    const manifest = readCommitManifest(projectRoot, commitId);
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
  return { ...base, passed, failed };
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
  for (const p of loadStoryExistingTestFiles(projectRoot, problemId)) {
    if (!testPaths.includes(p)) testPaths.push(p);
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
  return { sha, exitCode, passed, failed, testPaths: [...testPaths], source: "observed" };
}

/** The preview's OWN observed-test report name (never the ship's). backlog.feat.preship-review-dry-run */
export const PREVIEW_TESTS_REPORT_NAME = "offrail-review-preview-test-results.json";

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
  let change;
  try {
    const { assembleWorkingTreeChange } = await import("./review.mjs");
    change = assembleWorkingTreeChange(projectRoot, activeSession.headCommit, allowedFiles);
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
  if (change.changedFiles.length === 0) {
    return {
      ok: false,
      preview: true,
      reason: "no_changes",
      message: "No listed file has changed, so nothing was reviewed. This is not a clean review.",
    };
  }

  const previewRunner = (root, opts = {}) =>
    runObservedTests(root, { ...opts, reportName: PREVIEW_TESTS_REPORT_NAME }, { runTests });

  const result = await runGate({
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
    workingTreeChange: change,
    previewReview: true,
  });

  const reviewStep = Array.isArray(result?.steps) ? result.steps.find((s) => s && s.step === "review") ?? null : null;
  const suppression = result?.phaseAdvanceSuppression ?? null;
  const acCoverage = reviewStep?.acCoverage
    ? {
        covered: reviewStep.acCoverage.covered ?? [],
        notCovered: reviewStep.acCoverage.notCovered ?? [],
        uncertain: reviewStep.acCoverage.uncertain ?? [],
      }
    : null;

  try {
    ensureTelemetryStorage(projectRoot).emit("guardrails.review_preview", projectId, {
      problemId: activeSession.problemId ?? null,
      verdict: result?.reviewVerdict ?? null,
      suppressionReason: suppression?.reason ?? null,
    });
  } catch { /* telemetry is never load-bearing */ }

  return {
    ok: true,
    preview: true,
    problemId: activeSession.problemId ?? null,
    reviewVerdict: result?.reviewVerdict ?? null,
    phaseAdvanceSuppression: suppression,
    phaseAdvanceNotice: result?.phaseAdvanceNotice ?? null,
    haltReason: result?.haltReason ?? null,
    acCoverage,
    reviewFindings: Array.isArray(result?.reviewFindings) ? result.reviewFindings : [],
    diffTruncation: reviewStep?.diffTruncation ?? null,
    reviewedRange: { from: activeSession.headCommit, to: "working-tree" },
    message:
      "PREVIEW ONLY — nothing was committed, recorded or changed. rks_guardrails_on runs its own review again at ship time and can differ (the reviewer is a model and the tree can change). Fix any notCovered criterion before shipping.",
  };
}

/**
 * Load targetFiles from a story note.
 * @param {string} projectRoot - Project root directory
 * @param {string} problemId - Story ID (e.g., "backlog.feat.my-feature")
 * @returns {string[]|null} Array of target file patterns or null if not found
 */
function loadStoryTargetFiles(projectRoot, problemId) {
  try {
    const notesDir = resolveNotesDir(projectRoot);
    const notePath = path.join(notesDir, `${problemId}.md`);
    if (!fs.existsSync(notePath)) return null;

    const raw = fs.readFileSync(notePath, "utf8");
    const parsed = parseFrontmatter(raw);
    const files = parsed?.data?.targetFiles || null;
    if (!files) return null;
    return normalizeTargetFiles(files).map(t => t.path);
  } catch (e) {
    console.error(`[guardrails] Failed to load targetFiles for ${problemId}: ${e.message}`);
    return null;
  }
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
    return { head: null, branch: null, dirty: false, dirtyPaths: null, error: e.message };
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
    const diffRun = spawnSync("git", ["diff", "--name-only", sinceCommit], {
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
    const untrackedRun = spawnSync("git", ["ls-files", "--others", "--exclude-standard"], {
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
    const diff = (diffRun.stdout || "").trim();
    const untracked = (untrackedRun.stdout || "").trim();
    const changed = diff ? diff.split("\n").filter(Boolean) : [];
    const newFiles = untracked ? untracked.split("\n").filter(Boolean) : [];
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
export async function guardrailsOff(projectRoot, reason = "unspecified", scope = "all", problemId = null, projectId = "unknown") {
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
  const offRailConfig = resolveOffRailConfig(projectJson);

  // backlog.feat.content-only-remote.offrail-disabled — a content-only child never goes
  // off-rail, whatever offRail says (absent, enabled: true, or malformed). Runs before the
  // invalid_offrail_config check so a malformed offRail cannot mask the posture.
  if (readContentOnlyFlag(projectRoot).contentOnly === true) {
    return {
      ok: false,
      blocked: true,
      reason: 'off_rail_disabled',
      message: 'off-rail disabled: content-only project (.rks/project.json vcs.contentOnly: true)',
    };
  }

  if (offRailConfig.mode === 'disabled') {
    return {
      ok: false,
      blocked: true,
      reason: 'off_rail_disabled',
      message: 'off-rail disabled for this project per .rks/project.json',
    };
  }
  if (offRailConfig.mode === 'invalid') {
    return {
      ok: false,
      blocked: true,
      reason: 'invalid_offrail_config',
      error: offRailConfig.error,
      message: `Invalid offRail config in .rks/project.json: ${offRailConfig.error}`,
    };
  }

  // Phase gate: a valid arch-approved story ID is required for every off-rail session,
  // except for framework projects (frameworkProject: true) which use the framework-update tier.
  const isFrameworkProject = projectJson?.frameworkProject === true;
  if (!problemId && !isFrameworkProject) {
    return {
      ok: false,
      reason: 'problemId_required',
      message: 'An arch-approved story ID is required to start an off-rail session. Identify the story this work belongs to (or run the PO Governor to create one), advance it to arch-approved, then retry with the storyId as problemId.',
    };
  }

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
  }

  // For path-predicate check: require problemId + targetFiles. Without targetFiles we can't validate.
  if (problemId) {
    const targetFiles = loadStoryTargetFiles(projectRoot, problemId);
    if (targetFiles && targetFiles.length > 0) {
      if (offRailConfig.mode === 'configured') {
        if (!targetFilesMatchRoots(targetFiles, offRailConfig.roots)) {
          return {
            ok: false,
            blocked: true,
            reason: 'non_core_work',
            guidance: getOffRailRootsGuidance(targetFiles, offRailConfig.roots),
            roots: offRailConfig.roots,
            message: 'targetFiles do not match this project\'s configured offRail.roots.',
          };
        }
      } else {
        // mode === 'default' — preserve existing RKS_CORE_PATTERNS behavior
        if (!isRksCoreWork(targetFiles)) {
          return {
            ok: false,
            blocked: true,
            reason: 'non_core_work',
            guidance: getRksNonCoreGuidance(targetFiles),
            message: 'This work can be done on-rail with MCP tools. See guidance for alternatives.',
          };
        }
      }
    }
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

  // Create session entry
  const sessionId = randomUUID();
  const session = {
    sessionId,
    startedAt: new Date().toISOString(),
    reason,
    scope,
    branch: gitState.branch,
    headCommit: gitState.head,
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
    preExistingDirty: gitState.dirtyPaths ?? [],
    problemId: problemId || null,
  };

  // Load targetFiles if problemId provided (for scoped writes)
  let allowedFiles = null;
  let writeMode = "read-only"; // Default: no code writes allowed

  if (problemId) {
    const targetFiles = loadStoryTargetFiles(projectRoot, problemId);
    if (targetFiles && Array.isArray(targetFiles) && targetFiles.length > 0) {
      allowedFiles = targetFiles;
      writeMode = "scoped";
      session.allowedFiles = allowedFiles;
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
  };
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

  // Log session start
  const logPath = appendSessionLog(projectRoot, session);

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
    message: `Guardrails OFF${scopeMsg}.${writeModeMsg} Session ${sessionId.slice(0, 8)} started. Remember to call rks_guardrails_on when done.`,
    ...(session.warning ? { warning: session.warning } : {}),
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

  const headCommit = activeSession.headCommit;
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
    execSync("git clean -fd", { cwd: projectRoot, encoding: "utf8" });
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
 * Always-on hook drift check plus conditional hook deploy, run during guardrailsOn.
 *
 * backlog.fix.guardrails-on-syncs-hooks (defect register item A4): a hook change
 * could not reach runtime by ANY agent path. With guardrails ON the bash allowlist
 * denies `npm run sync-hooks`; with guardrails OFF, scripts/sync-hooks.mjs
 * self-skips while .routekit/hooks.bak exists. So .routekit/hooks/** only ever
 * updated via `npm install` or a human acting outside the agent loop, and a story
 * could ship green without its hook fix ever reaching runtime.
 *
 * Contract: NEVER throws, NEVER leaves hooks half-restored, NEVER aborts the ship.
 * Every failure is reported through the returned object instead.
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

  // 1. ALWAYS: the read-only drift check (`--check` semantics). Cheap, no writes,
  //    and reported regardless of whether a sync follows.
  try {
    const templateDrift = sync.checkDrift(src, templateHooks);
    const projectOrphans = sync.checkOrphans(src, projectHooks);
    const templateOrphans = sync.checkOrphans(src, templateHooks);
    result.checked = true;
    result.drift = {
      ok: templateDrift.ok && projectOrphans.ok && templateOrphans.ok,
      canonicalCount: templateDrift.srcCount,
      issues: [
        ...templateDrift.issues.map((i) => `[canonical<->template] ${i}`),
        ...projectOrphans.issues.map((i) => `[${HOOKS_DIR}] ${i}`),
        ...templateOrphans.issues.map((i) => `[${TEMPLATE_HOOKS_DIR}] ${i}`),
      ],
    };
  } catch (e) {
    result.error = `Hook drift check failed: ${e.message}`;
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
      result.skipped = "off_rail_still_active";
      result.error =
        "Hook sync self-skipped: .routekit/hooks.bak still present at sync time — the deploy did NOT occur.";
      return result;
    }
    result.synced = true;
    result.deployedFiles = projectSynced;
    result.templateFiles = templateSynced;
  } catch (e) {
    // LOUD BUT NON-FATAL. The tier restore above has already completed, so hooks
    // are whole; this failure must not abort the ship or change guardrailsOn's
    // ok:true. Report it and carry on.
    result.error = `Hook sync failed: ${e.message}`;
  }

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

  // Get git state. Change detection deliberately does NOT happen here — it runs
  // after the hook restore below. See the detection site for why counting at this
  // point produces phantom deletions.
  const gitState = getGitState(projectRoot);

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

  // Snapshot the write scope BEFORE destroying it. POSITION IS LOAD-BEARING:
  // removeScopeFile below deletes .rks/active-scope.json, and the auto-ship gate
  // further down needs allowedFiles to reconcile what is about to be committed.
  // Reading it after the delete is why ship-time scope verification did not exist.
  const scopeSnapshot = readActiveScope(projectRoot);

  // Clean up scope file (if it exists from scoped write session)
  const scopeFileRemoved = removeScopeFile(projectRoot);

  // Detect changes AFTER the hook restore above — the ordering IS the fix.
  //
  // While a session is off-rail, the write- and read-tier hooks are physically
  // relocated to .routekit/hooks.bak/, which is gitignored. Every tracked file
  // under .routekit/hooks/ is therefore ABSENT from the worktree, and
  // `git diff --name-only` reports each one as a deletion. Counting before the
  // restore produced ~30 phantom deletions that can never reach a commit,
  // because the `git add -A` below runs against the restored tree. That inflated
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
  const hookDeploy = await runHookDeploy(projectRoot, changes);

  // A real deploy WRITES: syncAll overwrites .routekit/hooks/{write,read,system}/
  // and templates/generic/.routekit/hooks/. Those writes are staged by the
  // `git add -A` below, so a count taken before the deploy would under-report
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
  const touchedTotal = changes.total;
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
  if (touchedTotal > 0 && !options.skipAutoShip) {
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
      } else {
        // NO SCOPE (no problemId, or a story with no targetFiles) — or the
        // worktree could not be enumerated. Fall back to the historical sweep:
        // the escape hatch must still ship, and committing nothing here would
        // wedge exactly the sessions that have the least structure.
        execSync("git add -A", { cwd: projectRoot, encoding: "utf8" });
      }
      shipStage = "staging_check";

      // Check if there's actually anything to commit (changes may already be committed during the session)
      const stagingCheck = spawnSync("git", ["diff", "--cached", "--quiet"], { cwd: projectRoot });
      if (stagingCheck.status === 0) {
        // Nothing staged — changes were committed during the session
        // Clean up the temp branch we created
        execSync(`git checkout ${gitState.branch}`, { cwd: projectRoot, encoding: "utf8", stdio: "ignore" });
        spawnSync("git", ["branch", "-D", branchName], { cwd: projectRoot, encoding: "utf8" });

        // ALL CHANGES OUT OF SCOPE — NOT the same thing as "already committed".
        //
        // This branch was written when staging was `git add -A`, which could only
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
            `Nothing was committed: all ${unstagedOutOfScope.length} changed path(s) fall outside the write `
            + `scope of story ${activeSession.problemId ?? "(none)"}, so nothing was staged. The work is still `
            + `in the worktree, unstaged — commit it under a story that owns those files.`;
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
            override: options.enforcementOverride,
            // NO COMMIT EXISTS on this path — the index is empty and this ship
            // produced nothing to read. The gate reports the scope reconcile as
            // unevaluated (`reason: "no_commit"`) rather than manufacturing a
            // clean result out of the staging-time intent set.
            commitId: null,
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
          if (gateAlpha.haltReason) {
            // The commits stay local and unpushed on the working branch —
            // recoverable, nothing stranded.
            response.autoShipped = false;
            response.haltReason = gateAlpha.haltReason;
            response.haltedAt = gateAlpha.haltedAt;
            response.recoveryBranch = gitState.branch;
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
              response.message = `Off-rail ship halted at full_suite_gate (${fullSuiteAlpha.reason}). ${aheadCount} commit(s) remain unpushed on ${gitState.branch}.`;
              return finalizeShipOutcome(response);
            }
          }

          // 3-branch: commits remain local on the working branch. Promote is a
          // separate, human-led step (rks_promote dev → integration, via an ops Governor session / the /ops skill).
          if (isThreeBranch) {
            response.autoShipped = true;
            response.unpushedCommits = aheadCount;
            response.localOnly = true;
            response.message = `${aheadCount} off-rail commit(s) on ${gitState.branch} (3-branch local-only — use rks_promote from an ops Governor session (/ops skill) to advance to ${branchConfig.integration})`;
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
          response.unpushedCommits = aheadCount;
          response.message = `Pushed ${aheadCount} off-rail commit(s) to ${gitState.branch}`;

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
      const { commitId: fullCommitId, ragEmbedWarning: embedWarn } = await commitAndEmbed(projectRoot, commitMessage);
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
        override: options.enforcementOverride,
        // THE COMMIT THIS SHIP JUST MADE. Gate beta runs after it, so there is a
        // real manifest to reconcile against — this is what makes `violations` an
        // observation rather than a restatement of intent.
        commitId,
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
      if (gateBeta.haltReason) {
        response.autoShipped = false;
        response.shipSteps = shipSteps;
        response.haltReason = gateBeta.haltReason;
        response.haltedAt = gateBeta.haltedAt;
        response.recoveryBranch = branchName;
        response.commitId = commitId;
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
        response.shipSteps = shipSteps;
        response.commitId = commitId;
        response.localOnly = true;
        response.message = `Off-rail changes merged locally into ${gitState.branch} (3-branch — use rks_promote from an ops Governor session (/ops skill) to advance to ${branchConfig.integration})`;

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
        response.shipSteps = shipSteps;
        response.commitId = commitId;
        response.message = `Off-rail changes merged to ${gitState.branch} and pushed to origin/${gitState.branch}`;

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
