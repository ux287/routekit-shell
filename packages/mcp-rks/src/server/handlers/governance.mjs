/**
 * Governance handler family (S9b of research.2026.10.05.server-mjs-safe-decomposition).
 *
 * Bodies moved verbatim from server.mjs. Handler contract: see ./registry.mjs. No body reads ctx,
 * with sanctioned exceptions: the rks_governor_end handler reads ctx.governorToken, the caller's
 * own token (backlog.feat.governor-session-end, D17); rks_guardrails_off reads ctx.governorToken
 * (the off-rail lease conversion) and ctx.clientName, and rks_governor_init reads ctx.clientName
 * (attribution) — backlog.feat.project-lease-actor-attribution §5/§6. rks_guardrails_review_preview
 * reads ctx.governorToken (lease ownership, backlog.feat.preship-review-dry-run), and so does
 * rks_guardrails_apply_blocks (lease ownership, backlog.feat.offrail-apply-approved-blocks).
 * rks_guardrails_on and rks_guardrails_abort read ctx.governorToken too (off-rail ownership,
 * backlog.fix.guardrails-off-handler-requires-session). Nothing else on ctx.
 *
 * Project lease (backlog.feat.project-lease-actor-attribution §5, §5a, §5c): the three guardrails
 * handlers read and write the lease through the governor-token session root
 * (getSessionProjectRoot), never loadContext(...).record.root, so init and these handlers consult
 * one store. On the memory store exactly one key is added, lease: { store: "memory", degraded:
 * "no_project_root" }. On the disk store the response is the underlying result exactly, except that
 * a lease write refused by lock contention is volunteered
 * (backlog.fix.project-lease-release-runs-unlocked-on-contention):
 *   - leaseRelease: { released: false, contended: true, ... } is added to an ok rks_guardrails_on /
 *     rks_guardrails_abort result only when releaseOffRail returned contended: true;
 *   - leaseRollback: { reverted: false, contended: true, ... } is added to the non-ok
 *     rks_guardrails_off response only when revertOffRail returned contended: true.
 * A contended release cannot occur on the memory store, which takes no lock.
 *
 * Off-rail session end (backlog.fix.guardrails-on-ends-offrail-governor-session): after an ok
 * rks_guardrails_on / rks_guardrails_abort, each token releaseOffRail returns in offRailTokens (the
 * governor session that opened the off-rail session) is ended with endSession, under the same
 * end_blocked guards as rks_governor_end. The outcome is reported under offRailSessionEnd, present
 * only when offRailTokens was non-empty. No other session is ever ended, and a failed end never makes
 * the on/abort response non-ok.
 * The nine schema consts arrive as the second argument. getDendronContext, assertNotesDir,
 * notePathFromFilename, commitDendronWriteResult and reconcileActiveScopeOnInit stay defined in
 * server.mjs and arrive as the third.
 */
import fs from "fs";
import path from "path";
import { spawnSync } from "child_process";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import {
  resolveNotesDir,
  readNoteRaw,
  writeNoteRaw,
  formatWithFrontmatter,
  parseFrontmatter,
  canonicalIdFromFilename,
} from "../../dendron.mjs";
import { splitNoteFrontmatter, spliceNoteFrontmatter } from "../../shared/frontmatter.mjs";
import { getCurrentBranch } from "../exec.mjs";
import { loadContext, getBranchConfig } from "../project.mjs";
import { runGitCheckout } from "../git-tools.mjs";
import { guardrailsOff, guardrailsOn, guardrailsAbort, getSessionHistory, commitAndPushNote, summarizeGuardrailsOnResponse, guardrailsOnMustInline, guardrailsReviewPreview, guardrailsApplyBlocks, guardrailsGitRead, guardrailsRunCommand } from "../guardrails-audit.mjs";
import { buildToolResponse } from "../response-detail.mjs";
import { repairPhaseToIntegrated, findStoryCommitEvidence } from "../../workflow/auto-phase.mjs";
import { archiveShippedStory } from "../story-ship.mjs";
import { coAuthorTrailer, CO_AUTHOR_REJECTED_WARNING } from "../../shared/commit-attribution.mjs";
import { getTelemetryCollector } from "@routekit/telemetry/collector";
import { TOOL_NAME as GOVERNOR_INIT_TOOL, handleGovernorInit } from "../../tools/governor-init.mjs";
import { TOOL_NAME as GOVERNOR_END_TOOL, handleGovernorEnd } from "../../tools/governor-end.mjs";
import { serverToolFreshness, freshnessRemedy, SERVER_SOURCE_PATH } from "../../shared/server-tool-freshness.mjs";
import { TOOL_NAME as ARCH_VERDICT_TOOL, computeArchVerdict, noteSubjectDigest, noteV1SubjectDigest, noteLegacySubjectDigest, notePreCarveOutSubjectDigest, ARCH_MAX_ROUNDS } from "../../workflow/arch-verdict.mjs";
import { setProjectRoot, detectOrphanedGuardrails, validateToken, getSession, isSessionTerminal, getSessionProjectRoot, endSession } from "../../shared/governor-token.mjs";
import { convertToOffRail, revertOffRail, releaseOffRail, resolveAttribution, MEMORY_DEGRADATION, LEASE_MAX_AGE_MS, PENDING_STASH_UNBLOCK } from "../../shared/project-lease.mjs";
import { findCreateTargetNoAuthorableBlockIssues, findCreateTestBlockStaticAnalysisIssues, findAuthoredEditOverlapIssues, findAnchorOnlyEditTargetIssues, findCreateBlockFenceCutShortIssues, findRequiredTestNotAuthoredIssues, findServerImportParityIssues, findAuthoringGuardIssues, findTestFileUnobservableIssues, findReviewSecurityPatternIssues } from "../plan-ready.mjs";
import { checkArchGuardReview, displaySafeDeep } from "../../shared/guard-review-store.mjs";
import { findAnchoredLocationUneditedIssues } from "../plan-quality.mjs";
import { resolveInitCredential } from "../../llm/claude-cli/subscription-status.mjs";
import { tokenGateBypass } from "../../shared/token-gate-bypass.mjs";
import { envLane } from "../../shared/lane-policy.mjs";
import { proposeSystemFile } from "../../shared/system-file-proposals.mjs";

// backlog.feat.project-lease-actor-attribution §5c: on the memory store, exactly one key is added,
// lease. Derived from the store the lease operation reported, never from a separate root check. On
// the disk store the underlying result is returned unchanged, except that a contended release or
// rollback is volunteered as leaseRelease / leaseRollback by the two helpers below
// (backlog.fix.project-lease-release-runs-unlocked-on-contention).
const withLeaseDegradation = (res, store) => (store === "memory" && res && typeof res === "object"
  ? { ...res, lease: { ...MEMORY_DEGRADATION } }
  : res);

// The lease result is volunteered under `key` only when it reports contended: true; otherwise res is
// returned unchanged. The guardrails result stands either way (guardrails really changed state).
const withContendedLease = (res, key, leaseResult) => (leaseResult && leaseResult.contended === true && res && typeof res === "object"
  ? { ...res, [key]: { ...leaseResult } }
  : res);
// An ok rks_guardrails_on / rks_guardrails_abort: volunteer a contended off-rail release, then the
// memory-store degradation key.
const withOffRailRelease = (res, release) => withLeaseDegradation(withContendedLease(res, "leaseRelease", release), release?.store);

// backlog.fix.guardrails-on-ends-offrail-governor-session: end each released off-rail token's
// session. Only tokens from the release result are touched; each entry reports the branch observed.
const endOffRailSession = (token, projectId) => {
  const session = validateToken(token) ? getSession(token) : null;
  if (!session) return { token, ended: false, reason: "not_live" };
  if (session.projectId !== projectId) return { token, ended: false, reason: "other_project" };
  if (isSessionTerminal(token)) return { token, ended: false, reason: "terminal" };
  const blockedBy = [];
  if (session.guardrailsDisabled) blockedBy.push("guardrailsDisabled");
  if (session.pendingStash) blockedBy.push("pendingStash");
  if (blockedBy.length > 0) return { token, ended: false, reason: "end_blocked", blockedBy, ...(blockedBy.includes("pendingStash") ? { unblock: [{ ...PENDING_STASH_UNBLOCK }] } : {}) };
  try {
    endSession(token);
  } catch {
    // A failed end never turns an ok on/abort into a non-ok response; report what was observed.
  }
  return getSession(token) === null ? { token, ended: true } : { token, ended: false, reason: "end_not_observed" };
};

// An ok on/abort: release the off-rail lease, then end the session(s) that opened it. The payload
// gains offRailSessionEnd only when the release named at least one token.
const releaseOffRailAndEndSessions = (res, projectId, reason) => {
  const release = releaseOffRail({ projectRoot: getSessionProjectRoot(), projectId, reason });
  const out = withOffRailRelease(res, release);
  const tokens = Array.isArray(release?.offRailTokens) ? release.offRailTokens : [];
  if (tokens.length === 0) return out;
  return { ...out, offRailSessionEnd: tokens.map((t) => endOffRailSession(t, projectId)) };
};

// backlog.fix.phase-repair-records-unreviewed-remainder. The status repairPhaseToIntegrated
// (workflow/auto-phase.mjs REVIEW_RECORD_TRUNCATED) gives a persisted truncated-review record. Held
// as a literal, not imported: this module's import set mirrors server.mjs's (GV-TR14).
const REVIEW_RECORD_TRUNCATED = "truncated_review";
const truncatedRecordOf = (res) => (res && res.reviewRecord && res.reviewRecord.status === REVIEW_RECORD_TRUNCATED ? res.reviewRecord : null);
// backlog.feat.suppression-review-record-all-reasons: the record for every other suppressing reason
// (workflow/auto-phase.mjs REVIEW_RECORD_SUPPRESSED), held as a literal for the same reason.
const REVIEW_RECORD_SUPPRESSED = "suppressed_review";
const suppressedRecordOf = (res) => (res && res.reviewRecord && res.reviewRecord.status === REVIEW_RECORD_SUPPRESSED ? res.reviewRecord : null);
// Either kind of persisted record: the one rks_phase_repair writes, commits and clears.
const persistedRecordOf = (res) => truncatedRecordOf(res) || suppressedRecordOf(res);
const strList = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === "string") : []);
const findingLine = (f) => `${f?.category ?? "uncategorised"} | ${f?.file ?? "(no file)"} | ${f?.message ?? ""}`;
// True when the honoured enforcement_modification finding was the record's ONLY failure: no other
// honoured block category and nothing uncovered. Then the approval is the whole story, counted
// apart from failure suppressions (AC12).
const enforcementOnly = (record) =>
  strList(record?.enforcementFiles).length > 0 &&
  strList(record?.notCovered).length === 0 &&
  (Array.isArray(record?.findings) ? record.findings : []).every((f) => f?.category === "enforcement_modification");
// The diff of ONLY the enforcement files over the record's reviewed range. With no reviewedFrom
// it shows the evidence commit's own change (against its parent, or the empty tree on a root
// commit, via `git diff-tree -p --root`), and range names only that commit. Read-only git;
// produced here because repairPhaseToIntegrated is git-free.
const enforcementDiffOf = (projectRoot, record, evidenceCommit) => {
  const files = strList(record?.enforcementFiles);
  const from = record?.reviewedFrom || null;
  const to = from ? (record?.reviewedTo || evidenceCommit) : evidenceCommit;
  if (files.length === 0 || !to) return { ok: false, error: "no reviewed range or enforcement files" };
  const args = from ? ["diff", from, to, "--", ...files] : ["diff-tree", "-p", "--root", to, "--", ...files];
  const range = from ? `${from}..${to}` : to;
  const r = spawnSync("git", args, { cwd: projectRoot, encoding: "utf8", timeout: 15_000 });
  if (r.status !== 0) return { ok: false, range, error: (r.stderr || r.error?.message || "git diff failed").trim() };
  return { ok: true, range, files, diff: r.stdout || "" };
};
// Delete the record file repairPhaseToIntegrated read, at the relative path it reported. Never throws.
const deleteReviewRecordFile = (projectRoot, record) => {
  try {
    const rel = typeof record.recordFile === "string" ? record.recordFile : "";
    const stateDir = path.join(projectRoot, ".rks", "state", "truncated-review");
    const abs = path.resolve(projectRoot, rel);
    if (rel === "" || path.dirname(abs) !== stateDir) return { deleted: false, error: "record path is outside the truncated-review state directory" };
    fs.rmSync(abs, { force: true });
    return { deleted: !fs.existsSync(abs) };
  } catch (err) {
    return { deleted: false, error: err?.message || String(err) };
  }
};
// The flat frontmatter fields rks_phase_repair writes for a truncated-review record. Scalars and string arrays only; partialFiles entries are
// "<path>:<lastIncludedLine>". review_advance marks the advance as an operator acceptance. Dispositions are recorded as
// review_disposition_kinds, review_disposition_criteria and review_disposition_references (index-aligned).
const REVIEW_ADVANCE_OPERATOR_ACCEPTANCE = "operator_acceptance_via_rks_phase_repair";
const reviewRecordFields = (record, evidence, extra = {}) => {
  if (record && record.status === REVIEW_RECORD_SUPPRESSED) {
    const approval = extra.enforcementApproval || null;
    const dispositions = Array.isArray(extra.dispositions) ? extra.dispositions : [];
    const onlyEnforcement = approval && enforcementOnly(record);
    const fields = {
      // An approved enforcement-only record is an approval, not a failure suppression: no
      // review_* failure fields, only the approval's own fields.
      ...(onlyEnforcement
        ? {}
        : {
          review_record: REVIEW_RECORD_SUPPRESSED,
          review_suppression_reason: typeof record.reason === "string" ? record.reason : null,
          review_not_covered: strList(record.notCovered),
          review_uncertain: strList(record.uncertain),
          review_block_findings: (Array.isArray(record.findings) ? record.findings : []).map(findingLine),
          review_reviewer_reasoning: (Array.isArray(record.reviewerReasoning) ? record.reviewerReasoning : []).map(findingLine),
          review_reviewed_range: record.reviewedFrom || record.reviewedTo ? `${record.reviewedFrom ?? ""}..${record.reviewedTo ?? ""}` : null,
          review_advance: REVIEW_ADVANCE_OPERATOR_ACCEPTANCE,
          review_evidence_commit: typeof evidence?.commit === "string" ? evidence.commit : null,
        }),
      ...(dispositions.length > 0
        ? {
          // Three index-aligned arrays: entry i of each belongs to disposition i. Values are
          // stored whole (no delimiter), so a criterion or reason containing " | " reads back
          // unambiguously.
          review_disposition_kinds: dispositions.map((d) => String(d.kind)),
          review_disposition_criteria: dispositions.map((d) => String(d.criterion)),
          review_disposition_references: dispositions.map((d) => String(d.reference)),
        }
        : {}),
      ...(approval
        ? {
          enforcement_approval_files: strList(approval.files),
          enforcement_approval_commit: approval.commit,
          // backlog.fix.phase-repair-approval-signer-passes-secret-scan: no secret keyword ("key",
          // "token", ...) precedes the fingerprint on this line, which the pre-commit secret scan's
          // generic rule refuses. The scan is unchanged; the rendering is what changed.
          enforcement_approval_by: `${approval.approvedBy} (signer of the verified routekit phase approve signature)`,
        }
        : {}),
    };
    return Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== null && v !== undefined));
  }
  const fields = {
    review_record: REVIEW_RECORD_TRUNCATED,
    review_never_reviewed_files: Array.isArray(record.unseenFiles) ? record.unseenFiles.map(String) : [],
    review_partial_file: typeof record.partialFile === "string" ? record.partialFile : null,
    review_partial_file_last_line: Number.isFinite(record.partialFileLastIncludedLine) ? record.partialFileLastIncludedLine : null,
    review_partial_files: Array.isArray(record.partialFiles) ? record.partialFiles.map(String) : [],
    review_suppression_reason: typeof record.reason === "string" ? record.reason : null,
    review_original_chars: Number.isFinite(record.originalChars) ? record.originalChars : null,
    review_included_chars: Number.isFinite(record.includedChars) ? record.includedChars : null,
    review_reviewed_range: record.reviewedFrom || record.reviewedTo ? `${record.reviewedFrom ?? ""}..${record.reviewedTo ?? ""}` : null,
    review_advance: REVIEW_ADVANCE_OPERATOR_ACCEPTANCE,
    review_evidence_commit: typeof evidence?.commit === "string" ? evidence.commit : null,
  };
  return Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== null && v !== undefined));
};
// One write through writeNoteRaw (atomic swap), splicing only the review_* keys. Never throws.
const writeReviewRecordFrontmatter = (notesDir, storyId, record, evidence, extra = {}) => {
  try {
    const notePath = path.join(notesDir, `${storyId}.md`);
    const fields = reviewRecordFields(record, evidence, extra);
    const next = spliceNoteFrontmatter(readNoteRaw(notePath), fields);
    if (next === null) return { ok: false, error: "story note has no frontmatter block" };
    writeNoteRaw(notePath, next, { skipEmbed: true });
    return { ok: true, fields: Object.keys(fields) };
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  }
};
// The commit message body. Empty without a record, so the no-record message is the subject alone.
// Carries neither a `Story: <id>` line nor a `feat(exec): ` subject (either would mint evidence).
const reviewRecordCommitBody = (record, evidence, extra = {}) => {
  if (!record) return "";
  const list = (xs) => (xs.length > 0 ? xs.map((x) => `  - ${x}`).join("\n") : "  (none)");
  if (record.status === REVIEW_RECORD_SUPPRESSED) {
    const commit = typeof evidence?.commit === "string" ? evidence.commit : null;
    const approval = extra.enforcementApproval || null;
    const dispositions = Array.isArray(extra.dispositions) ? extra.dispositions : [];
    const parts = ["\n"];
    if (approval) {
      parts.push(
        `\nThe user approved an enforcement change to ${strList(approval.files).join(", ")} at commit ${approval.commit} ` +
          `(verified security-key signature).\nApproval signer: ${approval.approvedBy}\n`,
      );
    }
    if (!(approval && enforcementOnly(record))) {
      parts.push(
        "\nAdvanced by operator acceptance through rks_phase_repair" +
          (commit ? ` on evidence commit ${commit}` : "") +
          ` after the ship review suppressed the phase advance.\nSuppression reason: ${record.reason ?? "(none recorded)"}\n` +
          `Not covered criteria:\n${list(strList(record.notCovered))}\n` +
          `Uncertain criteria:\n${list(strList(record.uncertain))}\n` +
          `Honoured block findings:\n${list((Array.isArray(record.findings) ? record.findings : []).map(findingLine))}`,
      );
    }
    if (dispositions.length > 0) {
      parts.push(`\nDispositions:\n${list(dispositions.map((d) => `${d.kind}: ${d.criterion} -> ${d.reference}`))}`);
    }
    return parts.join("");
  }
  const fields = reviewRecordFields(record, evidence);
  return (
    "\n\nAdvanced by operator acceptance through rks_phase_repair" +
    (fields.review_evidence_commit ? ` on evidence commit ${fields.review_evidence_commit}` : "") +
    ". The ship review diff was truncated, so part of this change was never reviewed.\n" +
    (fields.review_suppression_reason ? `Suppression reason: ${fields.review_suppression_reason}\n` : "") +
    `Never reviewed files:\n${list(fields.review_never_reviewed_files)}\n` +
    `Partially reviewed files (path:last reviewed line):\n${list(fields.review_partial_files)}`
  );
};
// Telemetry for every repaired call; names the same files and reason as res.reviewRecord. Never throws.
const emitPhaseRepairReviewRecord = (projectId, storyId, res) => {
  // backlog.feat.suppression-review-record-all-reasons: an enforcement approval has its own event,
  // and when the enforcement finding was the record's only failure it emits no review_record event.
  const suppressed = suppressedRecordOf(res);
  if (suppressed && res.enforcementApproval) {
    try {
      getTelemetryCollector().emit("phase.repair.enforcement_approval", projectId, {
        storyId,
        files: strList(res.enforcementApproval.files),
        commit: res.enforcementApproval.commit ?? null,
        approvedBy: res.enforcementApproval.approvedBy ?? null,
        signature: res.enforcementApproval.signature ?? null,
        noteCommitted: res.note?.ok === true,
      });
    } catch { /* telemetry is never allowed to fail the repair */ }
    if (enforcementOnly(suppressed)) return;
  }
  if (suppressed) {
    try {
      getTelemetryCollector().emit("phase.repair.review_record", projectId, {
        storyId,
        reviewRecord: suppressed.status,
        suppressionReason: suppressed.reason ?? null,
        notCovered: strList(suppressed.notCovered),
        uncertain: strList(suppressed.uncertain),
        blockFindings: (Array.isArray(suppressed.findings) ? suppressed.findings : []).map(findingLine),
        dispositionCount: Array.isArray(res.dispositions) ? res.dispositions.length : 0,
        advance: REVIEW_ADVANCE_OPERATOR_ACCEPTANCE,
        frontmatterWritten: res.reviewRecordWrite?.ok === true,
        recordCleared: res.reviewRecordCleared?.deleted === true,
        evidenceCommit: res.evidence?.commit ?? null,
        noteCommitted: res.note?.ok === true,
      });
    } catch { /* telemetry is never allowed to fail the repair */ }
    return;
  }
  try {
    const record = truncatedRecordOf(res);
    getTelemetryCollector().emit("phase.repair.review_record", projectId, {
      storyId,
      reviewRecord: res.reviewRecord?.status ?? "absent",
      ...(record
        ? {
          neverReviewedFiles: Array.isArray(record.unseenFiles) ? [...record.unseenFiles] : [],
          partialFile: record.partialFile ?? null,
          partialFiles: Array.isArray(record.partialFiles) ? [...record.partialFiles] : [],
          suppressionReason: record.reason ?? null,
          advance: REVIEW_ADVANCE_OPERATOR_ACCEPTANCE,
          frontmatterWritten: res.reviewRecordWrite?.ok === true,
          recordCleared: res.reviewRecordCleared?.deleted === true,
        }
        : {}),
      evidenceCommit: res.evidence?.commit ?? null,
      noteCommitted: res.note?.ok === true,
    });
  } catch { /* telemetry is never allowed to fail the repair */ }
};

// backlog.feat.offrail-governance-refusal-telemetry: one guardrails.off_refused event per refused
// rks_guardrails_off call (lease exit and gate exit). The payload is built by the caller from an
// explicit allowlist (never a spread of res / conversion / holder, never message, notePath, branch or
// a filesystem path). Never throws, so it cannot change the response bytes or the rollback.
const emitOffRefused = (projectId, payload) => {
  try {
    getTelemetryCollector().emit("guardrails.off_refused", projectId, payload);
  } catch { /* telemetry is never allowed to fail the refusal */ }
};

// §5a: a caller token is valid for conversion only when it names a live, non-terminal session of
// this project. Absent, unknown, expired, terminal and other-project tokens all read as null.
const callerTokenValidForConversion = (token, projectId) => {
  if (typeof token !== "string" || token === "" || !validateToken(token)) return null;
  const session = getSession(token);
  if (!session || session.projectId !== projectId || isSessionTerminal(token)) return null;
  if (Date.now() - (session.lastActivity || session.createdAt || 0) > LEASE_MAX_AGE_MS) return null;
  return token;
};

// backlog.fix.arch-verdict-refuses-missing-or-empty-frontmatter: the ONE frontmatter-validity guard.
// A note must carry a frontmatter block that parses to a non-empty object. A parser that returns empty
// data for a malformed or missing block is refused here, never read as a story with no targets (which
// would yield an empty, passing list). readPlanReadyGate's read path and rks_arch_verdict both call it.
// Returns the parse result; throws on an invalid note.
const parseStoryNoteFrontmatter = (raw) => {
  if (!/^---\r?\n/.test(String(raw))) throw new Error("the note has no frontmatter block");
  const note = parseFrontmatter(raw);
  if (!note || typeof note.data !== "object" || note.data === null || Array.isArray(note.data) || Object.keys(note.data).length === 0) {
    throw new Error("the note's frontmatter did not parse to a non-empty object");
  }
  return note;
};

/**
 * The plan_ready part of ARCH's gate (backlog.feat.qa-test-block-static-analysis-check): the ONE place
 * governance.mjs runs plan_ready's gate predicates and projects their issues. Both
 * rks_arch_verdict and rks_test_block_check call it, so the two cannot disagree.
 *
 * Reads the note at `notePath` unless the caller already parsed it (`parsed`). Runs
 * create_target_no_authorable_block, then create_test_block_static_analysis, then authored_blocks_overlap
 * (backlog.fix.authored-edit-blocks-overlap-unchecked-before-build), then anchor_only_edit_target
 * (backlog.fix.anchor-only-edit-story-reaches-build), then create_block_fence_cut_short
 * (backlog.fix.create-block-cut-short-refused-before-build), then required_test_not_authored
 * (backlog.fix.required-test-not-authored-before-build), in that order, then pushes anchored_location_unedited
 * (backlog.fix.identity-anchor-gate-verdicts-disagree) after every check composed before it, then pushes
 * server_import_parity (backlog.fix.server-import-parity-refused-before-build), then pushes the project's
 * authoring guards (backlog.feat.plan-ready-runs-authoring-guards: authoring_guard, authoring_guard_error,
 * authoring_guard_misconfigured, authoring_guard_incomplete) after every check before it, then pushes
 * test_file_unobservable (backlog.fix.unobservable-test-file-refused-before-build) after every check before it, then pushes
 * review_security_pattern (backlog.fix.review-security-pattern-refused-before-build) after every check before it, and returns
 * `gateIssues` (each issue projected to { check, file, suggestion }) and `issues` (the same issues,
 * unprojected). Writes nothing. A read, parse or predicate failure throws; it never yields a pass.
 */
const readPlanReadyGate = ({ projectRoot, notePath, parsed }) => {
  let note = parsed;
  if (note === undefined) {
    // Read path: the shared frontmatter-validity guard refuses a missing or empty block.
    note = parseStoryNoteFrontmatter(readNoteRaw(notePath));
  }
  const input = { frontmatter: note?.data || {}, body: note?.content || "", projectRoot };
  // backlog.fix.anchor-only-edit-story-reaches-build: anchor_only_edit_target is composed here, in
  // the one expression that feeds the one projection below. An existing edit target with no
  // SEARCH/REPLACE block whose REPLACE differs from its SEARCH approves no change, so ARCH must not
  // approve the story and rks_test_block_check reports it.
  // backlog.fix.create-block-cut-short-refused-before-build: create_block_fence_cut_short is composed
  // here too, so rks_test_block_check reports a create block the extractors would cut short and
  // rks_arch_verdict refuses approved while it stands.
  // backlog.fix.required-test-not-authored-before-build: required_test_not_authored is the last term of this
  // expression, after create_block_fence_cut_short; anchored_location_unedited is still pushed after it, below.
  // A test requirementCoverage names that is neither on disk nor authored in the story would be written
  // unreviewed by the builder, so ARCH must not approve and rks_test_block_check reports it.
  const issues = findCreateTargetNoAuthorableBlockIssues(input).concat(findCreateTestBlockStaticAnalysisIssues(input), findAuthoredEditOverlapIssues(input), findAnchorOnlyEditTargetIssues(input), findCreateBlockFenceCutShortIssues(input), findRequiredTestNotAuthoredIssues(input));
  // backlog.fix.identity-anchor-gate-verdicts-disagree: rks_plan_review's anchored-location rule on
  // the story's authored blocks, after every check composed above.
  issues.push(...findAnchoredLocationUneditedIssues(input));
  // backlog.fix.server-import-parity-refused-before-build: a story whose authored blocks leave a server
  // handler's static import binding unmirrored in server.mjs is refused here, before QA, ARCH or Build.
  issues.push(...findServerImportParityIssues(input));
  // backlog.feat.plan-ready-runs-authoring-guards: the project's authoring guards (fullSuiteGate.authoringGuards)
  // on the story's targets as they will be once built, after every check above, so ARCH and QA see a failure the
  // ship's full-suite gate would otherwise be the first to find.
  issues.push(...findAuthoringGuardIssues(input));
  // backlog.fix.unobservable-test-file-refused-before-build: a testFiles entry the ship's full-suite gate cannot
  // observe, after every check above, so ARCH must not approve the story and rks_test_block_check reports it.
  issues.push(...findTestFileUnobservableIssues(input));
  // backlog.fix.review-security-pattern-refused-before-build: an authored line the review's block-tier security scan
  // matches, after every check above, so ARCH and QA see what rks_guardrails_review_preview would otherwise be the
  // first to block.
  issues.push(...findReviewSecurityPatternIssues(input));
  const gateIssues = issues.map(({ check, file, suggestion }) => ({ check, file, suggestion }));
  return { gateIssues, issues };
};
export { readPlanReadyGate };

export function registerGovernanceHandlers({ registerHandler }, {
  guardrailsOffSchema,
  guardrailsOnSchema,
  guardrailsAbortSchema,
  guardrailsStatusSchema,
  phaseRepairSchema,
  archVerdictSchema,
  governorInitSchema,
  governorEndSchema,
  guardrailsReviewPreviewSchema,
  offRailGitReadSchema,
  offRailRunSchema,
  guardrailsApplyBlocksSchema,
  testBlockCheckSchema,
  systemFileProposeSchema,
}, {
  getDendronContext,
  assertNotesDir,
  notePathFromFilename,
  commitDendronWriteResult,
  reconcileActiveScopeOnInit,
}) {
  registerHandler("rks_guardrails_off", async (cleanArgs, ctx) => {
    const input = guardrailsOffSchema.parse(cleanArgs);
    // backlog.fix.guardrails-off-handler-requires-session: refuse before any other work (loadContext
    // included) and before any lease or guard write when the caller presents no valid live token of
    // this project, whatever the dispatch token gate says. No anonymous off-rail holder is ever created.
    const callerToken = callerTokenValidForConversion(ctx.governorToken, input.projectId);
    if (callerToken === null) {
      emitOffRefused(input.projectId, { stage: "token", reason: "governor_token_required", problemId: input.problemId ?? null });
      const tokenRefusal = {
        ok: false,
        reason: "governor_token_required",
        message: `rks_guardrails_off needs the _governorToken of a live Governor session of project ${input.projectId}. Call rks_governor_init({ projectId, problemId }) first and pass its token. Guardrails were NOT turned off.`,
      };
      return { content: [{ type: "text", text: JSON.stringify(tokenRefusal, null, 2) }], isError: true };
    }
    // backlog.fix.guardrails-off-refuses-stale-server-tools: refuse, before loadContext and before any lease or guard
    // write, when the server.mjs on disk declares a tool this running process does not expose, and also when that
    // cannot be verified. Fail closed: no input, option or environment variable skips this check.
    let freshness;
    try {
      freshness = serverToolFreshness();
    } catch (err) {
      freshness = { checked: false, reason: "freshness_check_failed", detail: String(err?.message ?? err), missing: [] };
    }
    const freshnessVerified = freshness?.checked === true && Array.isArray(freshness.missing);
    if (!freshnessVerified || freshness.missing.length > 0) {
      const refusalReason = freshnessVerified ? "server_restart_required" : "server_tool_freshness_unverified";
      emitOffRefused(input.projectId, { stage: "server_tools", reason: refusalReason, problemId: input.problemId ?? null });
      const unverifiedReason = freshness?.reason ?? "unknown";
      const unverifiedDetail = freshness?.detail ?? null;
      const freshnessRefusal = freshnessVerified
        ? {
          ok: false,
          reason: refusalReason,
          missingTools: freshness.missing,
          sourcePath: SERVER_SOURCE_PATH,
          message: `The running rks MCP server does not expose ${freshness.missing.join(", ")}, which its source on disk (${SERVER_SOURCE_PATH}) declares. Restart the MCP server (for example /mcp reconnect) and retry. Guardrails were NOT turned off.`,
        }
        : {
          ok: false,
          reason: refusalReason,
          freshnessReason: unverifiedReason,
          detail: unverifiedDetail,
          sourcePath: SERVER_SOURCE_PATH,
          message: `rks_guardrails_off could not verify that the running rks MCP server exposes every tool its source on disk (${SERVER_SOURCE_PATH}) declares (${unverifiedReason}${unverifiedDetail ? `: ${unverifiedDetail}` : ""}), so it refuses rather than open an unverified off-rail session. ${freshnessRemedy(unverifiedReason)} Guardrails were NOT turned off.`,
        };
      return { content: [{ type: "text", text: JSON.stringify(freshnessRefusal, null, 2) }], isError: true };
    }
    const context = await loadContext(input.projectId);
    const projectRoot = context.record.root;
    // backlog.feat.project-lease-actor-attribution §5/§5a: take the project's exclusive off-rail
    // lease BEFORE guardrailsOff. The caller's holder is converted; any other live holder refuses.
    const leaseRoot = getSessionProjectRoot();
    const attribution = resolveAttribution({ clientName: ctx.clientName });
    const conversion = convertToOffRail({
      projectRoot: leaseRoot,
      projectId: input.projectId,
      token: callerToken,
      problemId: input.problemId ?? null,
      runId: attribution.runId,
      actor: attribution.actor,
      via: attribution.via,
      client: attribution.client,
    });
    if (!conversion.ok) {
      const refusal = {
        ok: false,
        reason: conversion.reason,
        holder: conversion.holder,
        requested: conversion.requested,
        message: conversion.reason === "project_leased"
          ? `Project ${input.projectId} is leased by another live Governor (${conversion.holder?.flowType ?? "off-rail"} flow${conversion.holder?.problemId ? ` for ${conversion.holder.problemId}` : ""}, since ${conversion.holder?.since ?? "unknown"}). Guardrails were NOT turned off.`
          : `Project ${input.projectId} lease acquisition is in progress in another process. Guardrails were NOT turned off; retry.`,
      };
      emitOffRefused(input.projectId, {
        stage: "lease",
        reason: conversion.reason,
        problemId: input.problemId ?? null,
        holderFlowType: conversion.holder?.flowType ?? null,
      });
      return { content: [{ type: "text", text: JSON.stringify(withLeaseDegradation(refusal, conversion.store), null, 2) }], isError: true };
    }
    // backlog.fix.project-lease-executing-holder-and-offrail-retry D2: a holder that was already
    // off-rail before this call (a retried rks_guardrails_off) is restored to its prior off-rail
    // state on rollback, never cleared: the project is still off-rail (hooks in hooks.bak).
    const rollBack = () => revertOffRail({
      projectRoot: leaseRoot,
      projectId: input.projectId,
      holderKey: conversion.holderKey,
      created: conversion.created,
      ...(conversion.alreadyOffRail === true ? { prior: conversion.prior } : {}),
    });
    let res;
    try {
      // backlog.feat.off-rail-halted-ship-resume: the sixth argument is passed ONLY for resume === true,
      // so every other call is exactly the five-argument call it was. No other input key is forwarded.
      res = input.resume === true
        ? await guardrailsOff(projectRoot, input.reason, input.scope || "all", input.problemId, input.projectId, { resume: true })
        : await guardrailsOff(projectRoot, input.reason, input.scope || "all", input.problemId, input.projectId);
    } catch (err) {
      // backlog.fix.lease-release-contended-result-discarded-by-callers: a rollback refused by lock
      // contention is logged and attached to the rethrown error as leaseRollback; the original
      // error is still the one thrown.
      const caughtRollback = rollBack();
      if (caughtRollback && caughtRollback.contended === true) {
        console.error(`[governance] contended revertOffRail on a throwing rks_guardrails_off (op revert, holderKey ${caughtRollback.holderKey}); rethrowing the original error`);
        if (err && typeof err === "object") err.leaseRollback = { ...caughtRollback };
      }
      throw err;
    }
    // A rollback refused by lock contention is volunteered as leaseRollback: the project may stay
    // leased for up to the conversion grace.
    // A failed-clear retry (backlog.feat.off-rail-halted-ship-resume, Solution 16) opens no off-rail
    // session, so the lease it converted is reverted whatever its ok.
    const rollback = !res || res.ok !== true || res.clearRetry === true ? rollBack() : null;
    if (!res || res.ok !== true) {
      emitOffRefused(input.projectId, { stage: "gate", reason: res?.reason ?? "unknown", problemId: input.problemId ?? null });
    }
    const out = withContendedLease(res, "leaseRollback", rollback);
    return { content: [{ type: "text", text: JSON.stringify(withLeaseDegradation(out, conversion.store), null, 2) }] };
  });

  registerHandler("rks_guardrails_on", async (cleanArgs, ctx) => {
    const input = guardrailsOnSchema.parse(cleanArgs);
    const context = await loadContext(input.projectId);
    const projectRoot = context.record.root;
    // backlog.fix.guardrails-off-handler-requires-session: guardrailsOn ships an active off-rail session
    // only for the token that holds the project lease off-rail, checked at the lease root init uses.
    const rawRes = await guardrailsOn(
      projectRoot,
      {
        requireOffRailOwner: true,
        token: ctx.governorToken ?? null,
        leaseRoot: getSessionProjectRoot(),
        ...(input.enforcementOverride ? { enforcementOverride: input.enforcementOverride } : {}),
        ...(input.coAuthor ? { coAuthor: input.coAuthor } : {}),
        ...(input.restoreFromTemplate === true ? { restoreFromTemplate: true } : {}),
      },
      input.projectId,
    );
    // backlog.feat.project-lease-actor-attribution §5/§5a: an ok guardrailsOn releases the project's
    // off-rail holder (per project, token or not); a non-ok one leaves it held (still off-rail).
    // §5c: the memory-store key rides in the payload, so it survives every detail level.
    const res = rawRes && rawRes.ok === true
      ? releaseOffRailAndEndSessions(rawRes, input.projectId, "guardrails_on")
      : rawRes;
    // ARCH R9: report a rejected coAuthor; never refuse here, a refusal would leave guardrails off.
    if (input.coAuthor !== undefined && coAuthorTrailer(input.coAuthor) === "") {
      console.error(CO_AUTHOR_REJECTED_WARNING);
      return buildToolResponse({ projectRoot, tool: "rks_guardrails_on", payload: { ...res, coAuthorRejected: true, coAuthorWarning: CO_AUTHOR_REJECTED_WARNING }, detail: input.detail, summarize: summarizeGuardrailsOnResponse, mustInline: guardrailsOnMustInline });
    }
    return buildToolResponse({ projectRoot, tool: "rks_guardrails_on", payload: res, detail: input.detail, summarize: summarizeGuardrailsOnResponse, mustInline: guardrailsOnMustInline });
  });

  registerHandler("rks_guardrails_abort", async (cleanArgs, ctx) => {
    const input = guardrailsAbortSchema.parse(cleanArgs);
    const context = await loadContext(input.projectId);
    const projectRoot = context.record.root;
    // backlog.fix.guardrails-off-handler-requires-session: an active off-rail session is discarded only for its owner.
    const rawRes = await guardrailsAbort(projectRoot, { discardPreExisting: input.discardPreExisting === true, requireOffRailOwner: true, token: ctx.governorToken ?? null, leaseRoot: getSessionProjectRoot() }, input.projectId);
    // backlog.feat.project-lease-actor-attribution §5/§5a: same per-project release as rks_guardrails_on.
    const res = rawRes && rawRes.ok === true
      ? releaseOffRailAndEndSessions(rawRes, input.projectId, "guardrails_abort")
      : rawRes;
    return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
  });

  // backlog.feat.preship-review-dry-run: preview the off-rail ship review. Ownership is the project
  // lease held off-rail by the caller's token, checked at the same lease root the other guardrails
  // handlers use. The whole payload is returned inline (no buildToolResponse summary, which would
  // write under .rks/state/), and the helper writes nothing but its own test report.
  registerHandler("rks_guardrails_review_preview", async (cleanArgs, ctx) => {
    const input = guardrailsReviewPreviewSchema.parse(cleanArgs);
    const context = await loadContext(input.projectId);
    const projectRoot = context.record.root;
    const res = await guardrailsReviewPreview(projectRoot, {
      projectId: input.projectId,
      token: ctx.governorToken ?? null,
      leaseRoot: getSessionProjectRoot(),
    });
    return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
  });

  // backlog.feat.offrail-apply-approved-blocks: write the off-rail session's approved story blocks. Ownership is
  // the project lease held off-rail by the caller's token, checked at the same lease root the preview uses. The
  // whole payload is returned inline.
  registerHandler("rks_guardrails_apply_blocks", async (cleanArgs, ctx) => {
    const input = guardrailsApplyBlocksSchema.parse(cleanArgs);
    const context = await loadContext(input.projectId);
    const projectRoot = context.record.root;
    const res = await guardrailsApplyBlocks(projectRoot, {
      projectId: input.projectId,
      token: ctx.governorToken ?? null,
      leaseRoot: getSessionProjectRoot(),
    });
    return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
  });

  // backlog.feat.offrail-git-read-rail: governed git reads for the off-rail session. Same ownership
  // and lease root as the preview; the payload is metadata only and returned inline. No deps are
  // passed, so the output cap cannot be set by a caller.
  registerHandler("rks_offrail_git_read", async (cleanArgs, ctx) => {
    const input = offRailGitReadSchema.parse(cleanArgs);
    const context = await loadContext(input.projectId);
    const projectRoot = context.record.root;
    const res = guardrailsGitRead(projectRoot, {
      action: input.action,
      outputPath: input.outputPath,
      rev: input.rev,
      path: input.path,
      token: ctx.governorToken ?? null,
      leaseRoot: getSessionProjectRoot(),
    });
    return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
  });

  // backlog.feat.offrail-command-rail: run one command the off-rail session's story scope recorded.
  // guardrailsRunCommand checks the open session, the off-rail lease owner, the scope digest and the id
  // before anything spawns; the result carries no raw output and is returned inline. No deps are passed.
  registerHandler("rks_offrail_run", async (cleanArgs, ctx) => {
    const input = offRailRunSchema.parse(cleanArgs);
    const context = await loadContext(input.projectId);
    const projectRoot = context.record.root;
    const res = guardrailsRunCommand(projectRoot, {
      commandId: input.commandId,
      outputPath: input.outputPath,
      token: ctx.governorToken ?? null,
      leaseRoot: getSessionProjectRoot(),
    });
    return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
  });

  registerHandler("rks_guardrails_status", async (cleanArgs, ctx) => {
    const input = guardrailsStatusSchema.parse(cleanArgs);
    const context = await loadContext(input.projectId);
    const projectRoot = context.record.root;
    const res = getSessionHistory(projectRoot, input.limit || 10);
    return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
  });

  // backlog.feat.system-file-signed-apply-rail: records the exact content of a user-only system file for
  // the user to sign with `routekit system-file apply`. Scope and clearance come from the story note and
  // checkGuardClearance, never from the caller; the target file is never written here.
  registerHandler("rks_system_file_propose", async (cleanArgs) => {
    const input = systemFileProposeSchema.parse(cleanArgs);
    const context = await loadContext(input.projectId);
    const projectRoot = context.record.root;
    const res = proposeSystemFile({ projectRoot, storyId: input.problemId, filePath: input.path, content: input.content });
    return { content: [{ type: "text", text: JSON.stringify(displaySafeDeep(res), null, 2) }] };
  });

  registerHandler("rks_phase_repair", async (cleanArgs, ctx) => {
    const input = phaseRepairSchema.parse(cleanArgs);
    const context = await loadContext(input.projectId);
    const projectRoot = context.record.root;
    // The integration branch is where a shipped story's commit must be reachable FROM. Taken
    // from branch topology rather than assumed, so a 2-branch project and a 3-branch project
    // are both answered against their own integration branch.
    const branchConfig = getBranchConfig(context.record, context.projectJson);
    const res = await repairPhaseToIntegrated(projectRoot, input.storyId, input.projectId, {
      integrationBranch: branchConfig.integration,
      dispositions: input.dispositions,
      enforcementApproval: input.enforcementApproval,
    });
    // backlog.feat.suppression-review-record-all-reasons: an enforcement-approval refusal carries
    // the diff of only the enforcement files, for the user to approve. Read-only git, no commit.
    // backlog.feat.phase-repair-enforcement-approval-signed: a phase_approval_unverifiable refusal holds the same
    // enforcement change, so it carries the same diff.
    if (res.reason === "enforcement_approval_required" || res.reason === "phase_approval_unverifiable") {
      res.enforcementDiff = enforcementDiffOf(projectRoot, res.reviewRecord, res.evidence?.commit);
    }
    // Persist the phase write. repairPhaseToIntegrated is git-free BY DESIGN (pinned in
    // offrail-phase-repair-evidence-bound.test.mjs); this caller owns persistence, as guardrailsOn
    // does with commitAndPushNote after reconcileToIntegrated. Refusals and already_advanced
    // (repaired !== true) make no git call at all.
    if (res.repaired === true) {
      const integrationBranch = branchConfig.integration;
      // backlog.fix.phase-repair-records-unreviewed-remainder: a story whose ship review was
      // truncated carries what was never reviewed onto its frontmatter BEFORE the archive rename,
      // so the z_implemented note keeps it. Only a truncated-review record writes; no record
      // writes nothing, and nothing here ever writes a field claiming the change was reviewed.
      // backlog.feat.suppression-review-record-all-reasons: a record for any other suppressing
      // reason writes too, with its dispositions and enforcement approval.
      const record = persistedRecordOf(res);
      const recordExtra = { dispositions: res.dispositions, enforcementApproval: res.enforcementApproval };
      if (record) res.reviewRecordWrite = writeReviewRecordFrontmatter(resolveNotesDir(projectRoot), input.storyId, record, res.evidence, recordExtra);
      // ARCH Q2: commit + push ONLY when the integration branch is checked out. On any other
      // branch (or detached HEAD, which reads as "") the commit would land somewhere other than
      // the branch being pushed, so make no commit and volunteer why.
      const branchProbe = spawnSync("git", ["branch", "--show-current"], { cwd: projectRoot, encoding: "utf8", timeout: 15_000 });
      const currentBranch = branchProbe.status === 0 ? (branchProbe.stdout || "").trim() : "";
      if (currentBranch !== "" && currentBranch === integrationBranch) {
        const notesDir = resolveNotesDir(projectRoot);
        let notePath = path.join(notesDir, `${input.storyId}.md`);
        // backlog.fix.offrail-ship-and-phase-repair-skip-archive: a repair that reached integrated
        // archives the story (status implemented, z_implemented rename) exactly as rks_story_ship
        // does, and the rename rides in this same commit. `repaired` alone is ok && advanced, so
        // `to` is checked as well. res.archive is the helper's observed filesystem outcome.
        if (res.to === "integrated") {
          res.archive = archiveShippedStory({ projectRoot, notesDir, problemId: input.storyId });
          notePath = [res.archive.oldPath, res.archive.newPath];
          // backlog.fix.planner-note-moves-with-archived-story: the planner-note move rides in
          // this same commit.
          if (res.archive.plannerNote) notePath.push(res.archive.plannerNote.oldPath, res.archive.plannerNote.newPath);
        }
        // No `Story: <id>` line and no `feat(exec): ` subject: either would mint its own
        // phase-repair evidence. Every field of res.note is the helper's observed git outcome.
        res.note = commitAndPushNote(
          projectRoot,
          notePath,
          integrationBranch,
          `chore(story): advance ${input.storyId} to integrated (rks_phase_repair)` + reviewRecordCommitBody(record, res.evidence, recordExtra),
        );
        // Record lifecycle (ARCH round-2 item 10): delete only once the frontmatter write AND the
        // note commit both succeeded. Any failure leaves the record file untouched.
        if (record && res.reviewRecordWrite?.ok === true && res.note?.ok === true && res.note?.skipped !== true) {
          res.reviewRecordCleared = deleteReviewRecordFile(projectRoot, record);
        }
      } else {
        res.note = { ok: false, skipped: true, reason: "not_on_integration_branch", currentBranch, integrationBranch };
      }
      emitPhaseRepairReviewRecord(input.projectId, input.storyId, res);
    }
    return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
  });

  // --- ARCH verdict (computed, never asserted) ---
  registerHandler(ARCH_VERDICT_TOOL, async (cleanArgs, ctx) => {
    const input = archVerdictSchema.parse(cleanArgs);
    const { notesDir, projectRoot } = getDendronContext();
    assertNotesDir(notesDir);
    const notePath = notePathFromFilename(notesDir, input.storyId);
    if (!fs.existsSync(notePath)) throw new McpError(ErrorCode.InvalidParams, `Note not found`);

    // Retain the WHOLE parse result AND the raw bytes, not just .data. The coalesced
    // write below writes only what it is handed — unlike updateField/updateFieldDirect,
    // which re-serialise the whole note. Keeping only .data here would leave no body in
    // scope at the write site and destroy the note. The raw text is retained because
    // the write rejoins the body VERBATIM; see the write site below.
    const rawNote = readNoteRaw(notePath);
    // The shared frontmatter-validity guard runs before every other check and any write: a note with
    // no frontmatter block, or frontmatter that is not a non-empty object, is refused and never gets a
    // synthesized block or a recorded verdict.
    let parsed;
    try {
      parsed = parseStoryNoteFrontmatter(rawNote);
    } catch (err) {
      return { content: [{ type: "text", text: JSON.stringify({
        ok: false,
        error: "invalid_frontmatter",
        detail: String(err?.message || err),
        storyId: input.storyId,
      }) }] };
    }
    const before = parsed?.data || {};

    // Refuse, do not coerce. computeArchVerdict's Number.isFinite fallback is
    // correct for a total pure function; the defect was that the caller handed it
    // a value needing the fallback — a corrupt arch_round became NaN, fell back to
    // 0, and silently restarted the round counter, re-freezing the ledger and
    // discarding the recorded round. Absent / null / "" still mean round 0.
    const rawRound = before.arch_round;
    if (rawRound !== undefined && rawRound !== null && rawRound !== "") {
      const isScalar = typeof rawRound === "string" || typeof rawRound === "number";
      if (!isScalar || !Number.isFinite(Number(rawRound))) {
        return { content: [{ type: "text", text: JSON.stringify({
          ok: false,
          error: "invalid_arch_round",
          field: "arch_round",
          value: rawRound,
          storyId: input.storyId,
          detail: "arch_round must be a finite numeric scalar. Refusing rather than coercing to 0, which would silently restart the round counter and re-freeze the ledger.",
        }, null, 2) }] };
      }
    }

    // The subject is digested from the note ALREADY READ above — body plus the two
    // reviewable frontmatter fields. Nothing arch-owned and nothing time-varying
    // reaches it: the frontmatter side by construction (subjectDigest is handed three
    // parameters and the arch fields are not among them), and the BODY side by
    // subjectDigest subtracting the ARCH-owned `## ARCH Guidance` section, which
    // governor-arch.md step 3(b) requires ARCH to rewrite on every pass.
    //
    // The body side was NOT sound before backlog.fix.arch-guidance-write-self-rebases-ledger:
    // ARCH's own mandated narrative write changed the digested body, so the next call
    // rebased, `round` was permanently 1 on the mandated path, and the deferred channel
    // and round cap were unreachable. Two things hold that closed, and BOTH are load
    // bearing — the digest-side subtraction above, and the byte-stable rejoin at the
    // write site below. Either one alone leaves the subject unstable across a pass.
    //
    // The parsed-note -> digest mapping lives in ONE exported helper (noteSubjectDigest)
    // that the guardrails-off story gate also calls, so the gate's arch_subject
    // comparison cannot drift from what is recorded here.
    const currentSubject = noteSubjectDigest(parsed);
    // Comparison-only: an arch_subject recorded under the pre-canonicalization digest
    // matches this, so it is not read as an amendment; only currentSubject is recorded
    // (backlog.fix.arch-subject-digest-guidance-boundary-whitespace).
    const legacySubject = noteLegacySubjectDigest(parsed);
    // Comparison-only: an arch_subject recorded before refine-owned content was carved out of
    // the digest matches this (backlog.fix.arch-subject-digest-excludes-refine-context-sections).
    const preCarveOutSubject = notePreCarveOutSubjectDigest(parsed);
    // Comparison-only, for an UNVERSIONED arch_subject (no current arch_subject_version): the
    // version-1 digest, i.e. the current digest before whitespace normalisation
    // (backlog.fix.arch-subject-digest-whitespace-robust). A version-2 recording is compared
    // against currentSubject only; computeArchVerdict branches on recordedVersion.
    const v1Subject = noteV1SubjectDigest(parsed);

    const computed = computeArchVerdict({
      priorLedger: Array.isArray(before.arch_ledger) ? before.arch_ledger : [],
      priorRound: Number(before.arch_round || 0),
      submitted: input.findings,
      recordedSubject: typeof before.arch_subject === "string" ? before.arch_subject : undefined,
      currentSubject,
      legacySubject,
      preCarveOutSubject,
      recordedVersion: before.arch_subject_version,
      v1Subject,
      priorTotalRounds: before.arch_total_rounds,
      priorRoundFindings: before.arch_round_findings,
    });

    // PLAN-READY CREATE GATE (backlog.fix.arch-verdict-enforces-plan-ready-create-gate).
    // ARCH must never approve a story that rks_plan_ready would block with
    // create_target_no_authorable_block, so the handler runs plan_ready's OWN exported
    // predicate on the note — one validator, two callers, no possible disagreement.
    // backlog.fix.plan-ready-static-analysis-on-authored-test-blocks adds a second check the
    // same way: create_test_block_static_analysis (rks_exec's test static analysis on an
    // authored test-file create block). backlog.fix.authored-edit-blocks-overlap-unchecked-before-build
    // adds authored_blocks_overlap the same way (rks_plan_review's overlapping_edit_regions check
    // applied to the story's authored edit blocks).
    //
    // Recomputed from the note on EVERY call and never handed to computeArchVerdict nor
    // written to arch_ledger / arch_deferred, so round-1 freezing cannot defer a gate
    // issue and the round cap cannot discard one: it refuses at every round, including
    // at and past ARCH_MAX_ROUNDS (`capped` keeps its meaning). Deliberately NOT wrapped
    // in a try/catch — a predicate failure surfaces as a tool error before the write,
    // rather than assembling a pass inside a catch (fail closed).
    // backlog.fix.identity-anchor-gate-verdicts-disagree adds anchored_location_unedited the same
    // way (rks_plan_review's anchored-location rule applied to the story's authored blocks).
    // Every one of these checks runs through readPlanReadyGate, which rks_test_block_check also calls
    // (backlog.feat.qa-test-block-static-analysis-check), on the note already parsed above.
    const { gateIssues } = readPlanReadyGate({ projectRoot, parsed: { data: before, content: parsed?.content || "" } });

    // GUARD REVIEW (backlog.feat.guard-change-refused-before-build, AC4 to AC8, AC15, AC43). Run
    // after every existing input refusal (missing note, invalid_arch_round: AC40), recomputed on
    // EVERY call from the note and the guardReview sent THIS call, and handled like the gate issues
    // above: never ledgered, so neither the round cap nor the after-round-1 deferral can clear it.
    // A check that throws refuses the verdict too (AC15); it never assembles a pass.
    const submittedGuardReview = Array.isArray(input.guardReview) ? input.guardReview : [];
    // backlog.fix.guard-gate-text-display-safe: every gateIssue the guard check adds below is made
    // display-safe in ONE place, after the last guard push. Their number, check codes and the verdict
    // are unchanged; the plan-ready gate issues already in the array are not touched.
    const guardIssuesStart = gateIssues.length;
    let guardCheck;
    try {
      guardCheck = checkArchGuardReview(projectRoot, parsed, submittedGuardReview);
    } catch (err) {
      guardCheck = { clear: false, reason: "guard_check_failed", message: `The guard check could not run: ${err?.message || String(err)}`, files: [] };
    }
    if (guardCheck.clear !== true) {
      const files = Array.isArray(guardCheck.files) && guardCheck.files.length > 0 ? guardCheck.files : [null];
      for (const file of files) {
        gateIssues.push({ check: String(guardCheck.reason), file, suggestion: String(guardCheck.message || guardCheck.reason) });
      }
      // backlog.feat.guard-review-gate-reports-every-missing-file: a guard_weakened refusal also carries
      // every guard target without a complete entry, so one call reports both kinds.
      for (const file of Array.isArray(guardCheck.incompleteFiles) ? guardCheck.incompleteFiles : []) {
        gateIssues.push({ check: "guard_review_incomplete", file, suggestion: `ARCH has not compared this story with ${file} as it is today. Re-run /arch.` });
      }
      // A guard target whose quote check threw: the check could not run, so it is reported as
      // guard_check_failed with the error text it threw, not as an incomplete entry.
      for (const unchecked of Array.isArray(guardCheck.uncheckedFiles) ? guardCheck.uncheckedFiles : []) {
        gateIssues.push({ check: "guard_check_failed", file: String(unchecked?.file), suggestion: `The guard check for ${unchecked?.file} could not run (${unchecked?.error}).` });
      }
    }
    for (let i = guardIssuesStart; i < gateIssues.length; i++) gateIssues[i] = displaySafeDeep(gateIssues[i]);
    const guardReviewStored = submittedGuardReview.map((entry) => JSON.stringify(entry));

    const finalVerdict = gateIssues.length > 0 ? "needs-revision" : computed.verdict;
    const findingsCount = computed.blocking.length + gateIssues.length;

    // QA-COMPLETE REFUSAL (backlog.fix.arch-verdict-refuses-qa-incomplete-story). An approved
    // verdict is never recorded on a story QA has not finished: one at phase draft, or one whose
    // body carries a `## QA Progress` line (backlog.fix.qa-multi-pass-test-planning leaves that
    // section, and leaves the remaining witness tests out of targetFiles, until QA completes).
    // Tested on the FINAL gated verdict, so it applies at every round, including at the cap where
    // computeArchVerdict approves with findings outstanding. It returns before the write below, like
    // invalid_arch_round: the note stays byte-identical and its phase unchanged. A needs-revision
    // verdict is not refused here, so ARCH's blocking finding and the arch-approved -> ready
    // retraction still land. Deliberately NOT keyed on "phase is not ready": a re-review of an
    // amended arch-approved story must stay possible.
    if (finalVerdict === "approved") {
      const qaIncompleteReasons = [];
      if (String(before.phase ?? "").trim() === "draft") qaIncompleteReasons.push("phase_draft");
      if (/^## QA Progress[ \t]*\r?$/m.test(parsed?.content || "")) qaIncompleteReasons.push("qa_progress_section");
      if (qaIncompleteReasons.length > 0) {
        return { content: [{ type: "text", text: JSON.stringify({
          ok: false,
          error: "story_not_qa_complete",
          reasons: qaIncompleteReasons,
          storyId: input.storyId,
          phase: before.phase ?? null,
          detail: "rks_arch_verdict does not record approved for a story QA has not finished: phase draft, or a ## QA Progress line in the body. Nothing was written. Finish QA (phase ready, no ## QA Progress section), then run ARCH again.",
        }, null, 2) }] };
      }
    }

    // ADVISORY cross-story relations (backlog.fix.arch-cross-story-finding-batch-identity):
    // derived by computeArchVerdict from this round's submission, limited to keys in this
    // round's ledger or deferred set, never carried forward and never read by the verdict.
    const findingRelations = Array.isArray(computed.relations) ? computed.relations.map(String) : [];

    const skipCommit = cleanArgs.skipCommit === true;
    const noteId = before.id || canonicalIdFromFilename(input.storyId);
    const nextFm = {
      ...before,
      id: noteId,
      // Both replaced primitives bumped this (dendron.mjs:395, :484). Omitting it
      // would silently stop the note advancing its mtime field.
      updated: Date.now(),
      arch_ledger: computed.ledger,
      arch_deferred: computed.deferred,
      arch_round: String(computed.round),
      arch_findings_count: String(findingsCount),
      arch_verdict: finalVerdict,
      arch_subject: computed.subject ?? currentSubject,
      // The fingerprint version travels with the digest it describes, on EVERY verdict. Written
      // only when computeArchVerdict reports one (null leaves the field untouched), so a version
      // is never stamped onto a digest it does not describe.
      ...(computed.subjectVersion !== null && computed.subjectVersion !== undefined
        ? { arch_subject_version: String(computed.subjectVersion) }
        : {}),
      arch_total_rounds: String(computed.totalRounds),
      arch_round_findings: computed.roundFindings.map(String),
      arch_finding_relations: findingRelations,
      // The guard review this call sent, one JSON string per entry. Written on every verdict, so a
      // review from an earlier call never stands for this one; the approval key covers it.
      arch_guard_review: guardReviewStored,
    };
    // Phase advances when and ONLY when the FINAL (gated) verdict is approved.
    if (finalVerdict === "approved") nextFm.phase = "arch-approved";
    // ...and RETRACTS when a needs-revision verdict lands on a story still at
    // arch-approved (backlog.fix.arch-verdict-never-retracts-arch-approved). Without this
    // a rebased ledger that recomputes needs-revision left phase: arch-approved beside
    // arch_verdict: needs-revision, and the phase-keyed guardrails-off gate admitted a
    // story ARCH had just refused. Retraction is arch-approved -> ready ONLY: draft and
    // ready keep their phase, and planned / executing / executed are mid-build and are
    // deliberately NOT demoted.
    // SHIPPED-STORY EXCEPTION (backlog.fix.arch-verdict-keeps-shipped-story-arch-approved). A story whose
    // implementation commit is reachable from the integration branch has shipped; retracting it to ready
    // asserts it is unapproved, unbuilt work and takes it off rks_phase_repair's off-rail ladder. The probe
    // is findStoryCommitEvidence, the two forms rks_phase_repair accepts: a `Story: <id>` trailer line first,
    // then a commit whose subject is exactly `feat(exec): <id>` (pre-0.66 exec commits). not_shipped is
    // reported only after both forms were checked, and formsChecked names them.
    // Probed ONLY on the retraction path, so every other path runs no git. When shipped, the needs-revision
    // verdict is still recorded (arch_verdict needs-revision keeps the guardrails-off story gate closed) and
    // only the phase write is withheld. The branch comes from .rks/project.json at this handler's own
    // projectRoot, the root the probe runs in. A probe that cannot run is reported as unreadable, logged to
    // stderr (R9), and the retraction proceeds as before: withholding it on a failure would keep
    // arch-approved on no evidence.
    let shippedCheck = null;
    if (finalVerdict !== "approved" && before.phase === "arch-approved") {
      let integrationBranch = null;
      try {
        const projectJsonPath = path.join(projectRoot, ".rks", "project.json");
        const projectJson = fs.existsSync(projectJsonPath) ? JSON.parse(fs.readFileSync(projectJsonPath, "utf8")) : null;
        integrationBranch = getBranchConfig(null, projectJson).integration;
        const found = findStoryCommitEvidence(projectRoot, input.storyId, integrationBranch);
        if (!found) {
          shippedCheck = { status: "not_shipped", branch: integrationBranch, formsChecked: ["trailer", "legacy_exec_subject"] };
        } else if (found.form === "trailer") {
          shippedCheck = { status: "shipped", form: "trailer", commit: found.commit, branch: integrationBranch, trailer: found.trailer };
        } else {
          shippedCheck = { status: "shipped", form: found.form, commit: found.commit, branch: integrationBranch, subject: found.subject };
        }
      } catch (err) {
        shippedCheck = { status: "unreadable", branch: integrationBranch, detail: err?.message || String(err) };
        console.error(`[rks_arch_verdict] shipped-story probe unreadable for ${input.storyId} on ${integrationBranch ?? "<unresolved>"}: ${shippedCheck.detail}; phase retracts to ready`);
      }
    }
    const retractsPhase = finalVerdict !== "approved" && before.phase === "arch-approved" && shippedCheck?.status !== "shipped";
    if (retractsPhase) nextFm.phase = "ready";
    // The phase the note must hold after the write, under EITHER verdict. The read-back
    // below compares against this, not against the verdict-scoped intent.
    const expectedPhase = nextFm.phase;

    // ONE write or none. The six sequential updateField calls this replaces could
    // fail mid-sequence and leave the note holding a state the monotone ledger
    // forbids — ledger written, verdict not — with no rollback. writeNoteRaw swaps
    // atomically, so a throw here leaves the note byte-identical.
    //
    // BYTE-STABLE BODY. formatWithFrontmatter strips authored leading whitespace
    // (shared/frontmatter.mjs `replace(/^\s+/, "")`), so routing the body through it
    // emits bytes that are not the bytes digested a few lines above — making the
    // recorded arch_subject a digest of a document that no longer exists on disk, and
    // rebasing the NEXT call even when ARCH wrote no guidance at all. Observed: a body
    // authored with two leading newlines came back with one. So the frontmatter is
    // re-serialised and the body is rejoined VERBATIM from the raw text read above.
    // Only when the note carries no frontmatter at all is there no raw body to
    // preserve, and the format path is the correct fallback.
    //
    // backlog.fix.dendron-update-field-rewrites-untouched-frontmatter — and the frontmatter is
    // SPLICED, not re-serialised: only updated / arch_* / phase (when approved, or when a
    // needs-revision verdict retracts arch-approved) / id (when absent) are rewritten, so an untouched unquoted date is never shifted or re-quoted.
    const split = splitNoteFrontmatter(rawNote);
    const _archUpdates = Object.fromEntries(
      Object.keys(nextFm)
        .filter((k) => k === "updated" || k.startsWith("arch_") || (k === "phase" && (finalVerdict === "approved" || retractsPhase)) || (k === "id" && !before.id))
        .map((k) => [k, nextFm[k]]),
    );
    const nextRaw =
      split.frontmatter === null
        ? formatWithFrontmatter(nextFm, parsed?.content || "")
        : spliceNoteFrontmatter(rawNote, _archUpdates);
    try {
      writeNoteRaw(notePath, nextRaw, skipCommit ? {} : { skipEmbed: true });
    } catch (err) {
      return { content: [{ type: "text", text: JSON.stringify({
        ok: false,
        error: "write_failed",
        detail: err?.message || String(err),
        storyId: input.storyId,
      }, null, 2) }] };
    }

    // Evidence-bound reporting: every value below is READ BACK off the note
    // after writing, never echoed from what we intended to write. See
    // notes/design.evidence-bound-reporting-invariant.md.
    const after = parseFrontmatter(readNoteRaw(notePath))?.data || {};
    const asArray = (v) => (Array.isArray(v) ? v.map(String) : []);
    const observed = {
      arch_verdict: after.arch_verdict,
      arch_round: String(after.arch_round ?? ""),
      arch_findings_count: String(after.arch_findings_count ?? ""),
      arch_ledger: asArray(after.arch_ledger),
      arch_deferred: asArray(after.arch_deferred),
      arch_total_rounds: String(after.arch_total_rounds ?? ""),
      arch_round_findings: asArray(after.arch_round_findings),
      arch_finding_relations: asArray(after.arch_finding_relations),
      arch_guard_review: asArray(after.arch_guard_review),
      arch_subject: after.arch_subject,
      arch_subject_version: after.arch_subject_version === undefined || after.arch_subject_version === null
        ? after.arch_subject_version
        : String(after.arch_subject_version),
      phase: after.phase,
    };
    const mismatches = [];
    // Compared against the FINAL gated verdict and the combined count, i.e. what was
    // written — comparing against computed.verdict would flag every gate refusal.
    if (observed.arch_verdict !== finalVerdict) mismatches.push("arch_verdict");
    if (observed.arch_round !== String(computed.round)) mismatches.push("arch_round");
    if (observed.arch_findings_count !== String(findingsCount)) mismatches.push("arch_findings_count");
    if (JSON.stringify(observed.arch_ledger) !== JSON.stringify(computed.ledger.map(String))) mismatches.push("arch_ledger");
    if (JSON.stringify(observed.arch_deferred) !== JSON.stringify(computed.deferred.map(String))) mismatches.push("arch_deferred");
    // The advisory fields are read back and compared like every other written field. A
    // field exempted from this list is silently accepted at whatever value landed on
    // disk, which is the failure mode this whole read-back block exists to prevent.
    if (observed.arch_total_rounds !== String(computed.totalRounds)) mismatches.push("arch_total_rounds");
    if (JSON.stringify(observed.arch_round_findings) !== JSON.stringify(computed.roundFindings.map(String))) mismatches.push("arch_round_findings");
    if (JSON.stringify(observed.arch_finding_relations) !== JSON.stringify(findingRelations)) mismatches.push("arch_finding_relations");
    if (JSON.stringify(observed.arch_guard_review) !== JSON.stringify(guardReviewStored)) mismatches.push("arch_guard_review");
    // Phase is verified under BOTH verdicts. Scoping this check to `approved` made a stale
    // arch-approved on a needs-revision verdict structurally invisible to the verifier.
    if (observed.phase !== expectedPhase) mismatches.push("phase");
    // The recorded digest and its version are read back too: compared against the exact value
    // written, and the version only when one was written (computed.subjectVersion non-null).
    const writtenSubjectVersion = computed.subjectVersion !== null && computed.subjectVersion !== undefined
      ? String(computed.subjectVersion)
      : null;
    if (observed.arch_subject !== (computed.subject ?? currentSubject)) mismatches.push("arch_subject");
    if (writtenSubjectVersion !== null && observed.arch_subject_version !== writtenSubjectVersion) mismatches.push("arch_subject_version");

    if (mismatches.length > 0) {
      return { content: [{ type: "text", text: JSON.stringify({
        ok: false,
        error: "read_back_mismatch",
        mismatches,
        observed,
        storyId: input.storyId,
      }, null, 2) }] };
    }

    // path and id satisfy commitDendronWriteResult's documented innerResult
    // contract (server.mjs:504). They are inputs to the commit, not status
    // claims, so they carry no evidence-bound reporting hazard; every status
    // field below is still sourced from observed.*.
    const inner = {
      ok: true,
      path: path.relative(notesDir, notePath),
      id: noteId,
      storyId: input.storyId,
      verdict: observed.arch_verdict,
      round: computed.round,
      capped: computed.capped,
      rebased: computed.rebased,
      maxRounds: ARCH_MAX_ROUNDS,
      // Surfaced beside maxRounds precisely because this is where the wrong inference is
      // made: `round: 1, maxRounds: 3` reads as "one review so far" when the story may
      // have had several. totalRounds is the number that answers that question.
      totalRounds: Number(observed.arch_total_rounds),
      roundFindings: observed.arch_round_findings.map(Number),
      blocking: observed.arch_ledger,
      deferred: observed.arch_deferred,
      relations: observed.arch_finding_relations,
      phase: observed.phase,
      findingsCount: Number(observed.arch_findings_count),
      // From the read-back, never from the intended value. A numeric-looking version reports as
      // a number (2); anything else as observed, or null when absent.
      subjectVersion: observed.arch_subject_version === undefined || observed.arch_subject_version === null
        ? null
        : (Number.isFinite(Number(observed.arch_subject_version)) && observed.arch_subject_version.trim() !== ""
          ? Number(observed.arch_subject_version)
          : observed.arch_subject_version),
      // Plan-ready create-gate issues: recomputed from the note, never ledgered, always
      // blocking, cleared only by amending the story. [] when the gate passes.
      gateIssues,
      // Present only when the retraction path ran the shipped-story probe: the probe's own observation
      // (shipped with the form and commit, not_shipped with formsChecked, or unreadable with the error).
      // phase above is read back.
      ...(shippedCheck ? { shippedCheck } : {}),
    };
    const wrapped = await commitDendronWriteResult({ tool: ARCH_VERDICT_TOOL, innerResult: inner, skipCommit });
    return { content: [{ type: "text", text: JSON.stringify(wrapped, null, 2) }] };
  });

  // --- Test-block check (backlog.feat.qa-test-block-static-analysis-check) ---
  // Read-only: runs the plan_ready part of ARCH's gate on one note through readPlanReadyGate and
  // returns it. No write call of any kind, no transition entry, and it clears nothing: no gate
  // consults it. A missing or unreadable note, or a check that throws, is ok: false with a
  // reason, never ok: true with an empty list.
  registerHandler("rks_test_block_check", async (cleanArgs, ctx) => {
    const input = testBlockCheckSchema.parse(cleanArgs);
    const reply = (body) => ({ content: [{ type: "text", text: JSON.stringify(body, null, 2) }] });
    let gate;
    try {
      const { notesDir, projectRoot } = getDendronContext();
      assertNotesDir(notesDir);
      const notePath = notePathFromFilename(notesDir, input.storyId);
      if (!fs.existsSync(notePath)) {
        return reply({ ok: false, storyId: input.storyId, reason: "note_not_found", gateIssues: null, issues: null });
      }
      gate = readPlanReadyGate({ projectRoot, notePath });
    } catch (err) {
      return reply({ ok: false, storyId: input.storyId, reason: `check_failed: ${err?.message || String(err)}`, gateIssues: null, issues: null });
    }
    return reply({ ok: true, storyId: input.storyId, gateIssues: gate.gateIssues, issues: gate.issues });
  });

  // --- Governor session tools ---
  registerHandler(GOVERNOR_INIT_TOOL, async (cleanArgs, ctx) => {
    const input = governorInitSchema.parse(cleanArgs);
    const context = await loadContext(input.projectId);
    const projectRoot = context.record.root;

    // Set project root for governor session persistence
    setProjectRoot(projectRoot);

    // Detect orphaned guardrails (hooks.bak with no off-rail owner). Fail closed on the
    // off-rail record; the outcome (kept + reason, or restored + provenance) is reported
    // on the init response as orphanGuardrails.
    const orphanGuardrails = detectOrphanedGuardrails({ outcome: true, projectId: input.projectId, caller: "rks_governor_init" });

    // backlog.feat.project-lease-actor-attribution §6: client attribution from the MCP client info.
    const result = handleGovernorInit(input, { clientName: ctx.clientName ?? null });

    // A lease refusal created no session: nothing to reconcile, and it is never ok-shaped (AC15).
    if (result && result.ok === false && (result.reason === "project_leased" || result.reason === "lease_contended")) {
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }], isError: true };
    }

    // Reconcile .rks/active-scope.json. That file is current-flow state, owned by
    // packages/mcp-rks/src/server/guardrails-audit.mjs (SCOPE_FILE), and is the
    // live write scope of an off-rail build. Decided only now — after orphan
    // detection and after init, so the init mode is known — and removed only
    // when genuinely orphaned. The outcome is reported in the response.
    const scopeReconcile = reconcileActiveScopeOnInit({ projectRoot, initResult: result });
    if (result && typeof result === "object") {
      result.scopeFileRemoved = scopeReconcile.removed;
      result.scopeFileReconcile = { removed: scopeReconcile.removed, reason: scopeReconcile.reason };
      result.orphanGuardrails = orphanGuardrails;
      // Credential state and per-flow capability admission (fails closed to refuse). With no API
      // key and RKS_SUBSCRIPTION_CREDENTIAL on, this probes through the shared claude -p probe
      // cache and writes .rks/state/llm-backend.json, which the hooks read for their posture.
      const initCredential = await resolveInitCredential({ projectRoot });
      result.credential = initCredential.credential;
      result.capabilities = initCredential.capabilities;
      // backlog.fix.remote-lane-init-capabilities-overstate-admission: the remote lane admits no
      // tool any listed flow needs, so every flow is reported blocked by the lane (same flow keys),
      // and the server owner's credential state is not disclosed to a remote principal. The lane is
      // the enforcement lane (envLane), never the init input `via`.
      if (envLane() === "remote") {
        result.credential = "not_applicable";
        result.capabilities = Object.fromEntries(
          Object.keys(initCredential.capabilities || {}).map((flow) => [flow, { blocked: "remote_lane" }]),
        );
      }
      // backlog.feat.token-gate-bypass-visible AC5: whether this process enforces the protected-tool
      // token gate, from the same env observation the gate uses.
      const gate = tokenGateBypass(process.env);
      result.tokenGate = gate.active ? { enforced: false, bypassVars: gate.vars } : { enforced: true };
    }

    // Branch validation for story flows: ensure we're on base branch
    // before refine/research waste cycles on the wrong branch.
    if (result.ok && input.problemId) {
      const baseBranch = context.projectJson?.baseBranch || "staging";
      const currentBranch = getCurrentBranch(projectRoot, { throwOnError: false });
      if (currentBranch && currentBranch !== baseBranch && !currentBranch.startsWith("rks/")) {
        try {
          const checkout = await runGitCheckout({ projectRoot, branch: baseBranch });
          if (checkout.ok) {
            result.branchCorrected = { from: currentBranch, to: baseBranch };
            result.message += ` (auto-checkout: ${currentBranch} → ${baseBranch})`;
            getTelemetryCollector().emit('governor.branch.corrected', input.projectId, {
              from: currentBranch,
              to: baseBranch,
              problemId: input.problemId,
            });
          }
        } catch { /* checkout failed — plan preflight will catch it */ }
      }
      result.branch = currentBranch === baseBranch ? baseBranch
        : (result.branchCorrected?.to || currentBranch);
      result.baseBranch = baseBranch;
    }

    // Emit session creation telemetry
    if (result.ok && result.message?.includes('initialized')) {
      try {
        getTelemetryCollector().emit('governor.session.created', input.projectId, {
          flowType: result.flowType,
          problemId: input.problemId || null,
        });
      } catch { /* telemetry is best-effort */ }
    }
    return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
  });

  // backlog.feat.governor-session-end: a Governor ends its OWN session as its last call. The only
  // ctx read in this module (D17): the caller's token, which server.mjs strips from cleanArgs.
  registerHandler(GOVERNOR_END_TOOL, async (cleanArgs, ctx) => {
    const input = governorEndSchema.parse(cleanArgs);
    const context = await loadContext(input.projectId);
    // Set project root so validateToken can rehydrate a session persisted on disk.
    setProjectRoot(context.record.root);
    const result = await handleGovernorEnd(input, ctx.governorToken);
    // D19: emitted only for an observed end; best-effort, mirroring governor.session.created.
    if (result.ended === true) {
      try {
        getTelemetryCollector().emit('governor.session.ended', input.projectId, {
          flowType: result.flowType,
          state: result.state,
        });
      } catch { /* telemetry is best-effort */ }
    }
    return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
  });
}
