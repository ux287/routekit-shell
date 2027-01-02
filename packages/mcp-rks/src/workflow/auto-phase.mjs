/**
 * Auto-Phase Module
 * Automatic phase transitions after successful operations.
 * Uses state-machine.mjs for validation and dendron.mjs for updates.
 *
 * Story 1 (backlog.feat.phase-machine-foundation): with PHASE_MACHINE in place
 * and OPERATION_TRANSITIONS.<op>.from as an array (multi-source), advancePhase
 * delegates from-phase validation entirely to validateTransition(story, expected.to).
 * It does NOT read expected.from directly or duplicate the from-phase check —
 * validateTransition is the single source of truth for transition validation.
 * The integrity test suite pins this delegation by source-grep + mock-throw.
 */
import { validateTransition } from "./state-machine.mjs";
import { resolveNotesDir, updateField, parseFrontmatter } from "../dendron.mjs";
import { ensureTelemetryStorage } from "@routekit/telemetry";
import { OPERATION_TRANSITIONS, PHASE_MACHINE, SHIPPED_REPAIR_FROM_PHASES } from "./phases.mjs";
import fs from "fs";
import path from "path";
// execFileSync, not execSync: the story id reaches git as an argv element, never through a
// shell, so a dot or a shell metacharacter in a note name cannot be interpreted.
import { execFileSync } from "node:child_process";
import { phaseApprovalFor } from "../shared/phase-repair-approval.mjs";

/**
 * Resolve a v1 legacy operation name to its v2 equivalent.
 *
 * Behavior contract:
 *   - If `operationName` is a recognized v2 op (key in OPERATION_TRANSITIONS),
 *     return it unchanged.
 *   - Else if `operationName` is in PHASE_MACHINE.legacyAcceptedOperations,
 *     return the v2 mapping.
 *   - Else return null.
 *
 * R1.3e wired this helper into `advancePhase` so any caller passing a v1 op
 * name flows through legacyAcceptedOperations. Today's legacy map values
 * (plan, exec, ship, cycle_complete) are all also OPERATION_TRANSITIONS keys
 * — pass-through is a no-op. The mapping becomes load-bearing in R1.4 when
 * the v1 transition rows are retired from PHASE_MACHINE.transitions.
 */
export function resolveOperation(operationName) {
  if (OPERATION_TRANSITIONS[operationName]) return operationName;
  const legacyMap = PHASE_MACHINE.legacyAcceptedOperations || {};
  if (legacyMap[operationName]) return legacyMap[operationName];
  return null;
}

/**
 * Advance story phase after a successful operation.
 *
 * @param {string} projectRoot - Absolute path to project root
 * @param {string} problemId - Story/problem identifier
 * @param {string} operation - Operation type: 'plan' | 'exec' | 'ship'
 * @param {string} projectId - Project identifier for telemetry
 * @returns {Promise<{ok: boolean, from?: string, to?: string, error?: string}>}
 */
export async function advancePhase(projectRoot, problemId, operation, projectId = "unknown") {
  const collector = ensureTelemetryStorage(projectRoot);
  // R1.3e: route the caller-supplied op name through resolveOperation so v1 legacy
  // names get translated to their v2 equivalents via PHASE_MACHINE.legacyAcceptedOperations.
  // Today's legacy names are all also OPERATION_TRANSITIONS keys, so this is a no-op
  // pass-through until R1.4 retires the v1 rows.
  const resolvedOperation = resolveOperation(operation);
  if (!resolvedOperation) {
    return { ok: false, error: `Unknown operation: ${operation}` };
  }
  const expected = OPERATION_TRANSITIONS[resolvedOperation];

  try {
    // Load current story phase
    const notesDir = resolveNotesDir(projectRoot);
    const storyPath = path.join(notesDir, `${problemId}.md`);

    if (!fs.existsSync(storyPath)) {
      // Story might have been moved (e.g., to z_implemented)
      // This is OK for ship operations
      if (operation === "ship") {
        return { ok: true, from: "executed", to: "integrated", note: "Story already moved" };
      }
      return { ok: false, error: `Story not found: ${problemId}` };
    }

    const content = fs.readFileSync(storyPath, "utf8");
    const { data: frontmatter } = parseFrontmatter(content);
    const currentPhase = frontmatter.phase || "draft";

    // Validate transition
    const validation = await validateTransition(
      { phase: currentPhase, ...frontmatter },
      expected.to
    );

    if (!validation.valid) {
      collector.emit("auto_phase.invalid", projectId, {
        problemId,
        operation,
        from: currentPhase,
        to: expected.to,
        error: validation.error
      });
      return {
        ok: false,
        from: currentPhase,
        to: expected.to,
        error: validation.error || `Cannot transition ${currentPhase}→${expected.to}`
      };
    }

    // Update phase
    updateField(notesDir, problemId, "phase", expected.to);

    collector.emit("auto_phase.transition", projectId, {
      problemId,
      operation,
      from: currentPhase,
      to: expected.to
    });

    return { ok: true, from: currentPhase, to: expected.to };
  } catch (error) {
    collector.emit("auto_phase.error", projectId, {
      problemId,
      operation,
      error: error.message
    });
    return { ok: false, error: error.message };
  }
}

/**
 * Reconcile a story stuck at 'executing' up to 'executed' before an on-rail ship.
 *
 * Root cause this addresses: rks_exec is supposed to fire exec_end (executing →
 * executed), but when it doesn't complete the story reaches ship still at 'executing'.
 * The ship path then attempts the single executed → integrated hop, which
 * validateTransition rejects as "Invalid transition: executing → integrated" — the
 * merge succeeds but the phase stays stuck and rks_release never sees the story as
 * releasable (releasedStories: []).
 *
 * This is a CONDITIONAL PRE-STEP: it fires ONLY when the story is at 'executing',
 * delegating the legitimate executing → executed hop to advancePhase('exec_end').
 * A story already at 'executed' (the normal happy path) is a no-op — the caller's
 * subsequent advancePhase(...,'ship') then does the single executed → integrated hop
 * exactly as before. It NEVER reads a transition's .from/expected.from — it delegates
 * entirely to advancePhase, walking only the existing legitimate gateless hops.
 *
 * Exported so the off-rail phase-reconciliation path (guardrails-audit cycle_complete)
 * can reuse the same walk.
 *
 * @returns {Promise<{ok:boolean, reconciled:boolean, from?:string, to?:string, error?:string}>}
 */
export async function reconcileExecutingBeforeShip(projectRoot, problemId, projectId = "unknown") {
  try {
    const notesDir = resolveNotesDir(projectRoot);
    const storyPath = path.join(notesDir, `${problemId}.md`);
    if (!fs.existsSync(storyPath)) {
      // Story already moved (e.g. to z_implemented) — nothing to reconcile; let ship handle it.
      return { ok: true, reconciled: false };
    }
    const content = fs.readFileSync(storyPath, "utf8");
    const { data: frontmatter } = parseFrontmatter(content);
    const currentPhase = frontmatter.phase || "draft";
    if (currentPhase !== "executing") {
      // Happy path (already 'executed') or any other phase — no pre-step needed.
      return { ok: true, reconciled: false, from: currentPhase };
    }
    // Delegate the executing → executed hop to advancePhase('exec_end').
    const result = await advancePhase(projectRoot, problemId, "exec_end", projectId);
    return { ...result, reconciled: result.ok };
  } catch (error) {
    return { ok: false, reconciled: false, error: error.message };
  }
}

// The sanctioned OFF-RAIL phase ladder (mirrors the guardrails_off / guardrails_on ops in
// phases.mjs): arch-approved --guardrails_off--> executing --guardrails_on.commit--> executed
// --guardrails_on.merge--> integrated. Each `op` is a real OPERATION_TRANSITIONS key whose
// `.to` is the next phase; reconcileToIntegrated delegates each hop to advancePhase.
const OFF_RAIL_LADDER = [
  { from: "arch-approved", op: "guardrails_off" }, // -> executing
  { from: "executing", op: "guardrails_on.commit" }, // -> executed
  { from: "executed", op: "guardrails_on.merge" }, // -> integrated
];

/**
 * Walk an OFF-RAIL story from its CURRENT phase up to 'integrated' along the off-rail ladder,
 * delegating each hop to advancePhase. The off-rail flow never runs rks_exec, so guardrails_on's
 * cycle_complete is the only place these phases advance — without this, off-rail-shipped stories
 * stay stuck at 'arch-approved' and rks_release reports releasedStories:[] forever.
 *
 * Phase-indexed (walks only the remaining hops from the story's current phase) and
 * delegation-only (never writes phase raw, never reads a transition's `.from` — the
 * phase-machine-integrity pin). Best-effort / fail-safe: already-integrated is a no-op, a
 * phase with no ladder step stops cleanly, and it NEVER throws — a phase-advance failure must
 * not undo a merge+push that already succeeded.
 *
 * @returns {Promise<{ok:boolean, advanced:boolean, from?:string, to?:string, error?:string}>}
 */
export async function reconcileToIntegrated(projectRoot, problemId, projectId = "unknown") {
  try {
    const notesDir = resolveNotesDir(projectRoot);
    const storyPath = path.join(notesDir, `${problemId}.md`);
    if (!fs.existsSync(storyPath)) return { ok: true, advanced: false };
    let advanced = false;
    // Bounded by the ladder length — one hop per iteration; re-read the phase each time.
    for (let i = 0; i <= OFF_RAIL_LADDER.length; i++) {
      const { data } = parseFrontmatter(fs.readFileSync(storyPath, "utf8"));
      const phase = data.phase || "draft";
      if (phase === "integrated") return { ok: true, advanced, to: "integrated" };
      const step = OFF_RAIL_LADDER.find((s) => s.from === phase);
      if (!step) return { ok: true, advanced, from: phase, note: "no off-rail ladder step from this phase" };
      const r = await advancePhase(projectRoot, problemId, step.op, projectId);
      if (!r.ok) return { ok: false, advanced, from: phase, error: r.error };
      advanced = true;
    }
    return { ok: false, advanced, error: "off-rail ladder did not converge on integrated" };
  } catch (error) {
    return { ok: false, advanced: false, error: error.message };
  }
}

/**
 * Is a commit carrying THIS story's trailer reachable from `ref`?
 *
 * backlog.fix.phase-advance-suppression-terminal-and-remedy-inoperative. This is the evidence
 * the repair rests on, and it is deliberately NOT a copy of the probe at `review.mjs`, which
 * this story's QA measured as unsafe to reuse for an ADMISSION decision, for two reasons:
 *
 *  1. `--fixed-strings` appears nowhere in `packages/mcp-rks/src`, so that probe's `--grep` is
 *     an unanchored REGEX. Dots are wildcards, and — worse — a story id that is a strict prefix
 *     of a longer id matches the longer id's trailer as a substring. `foo.bar` would be admitted
 *     by `foo.bar.baz`'s commit. Fixed-strings alone does not fix that, so the candidate set is
 *     re-verified line-exactly below.
 *  2. `isDiffPartialForStory` returns `true` from its catch. That is fail-SAFE for the question
 *     "is this diff partial" and fail-OPEN for "may this story advance". This THROWS on any git
 *     failure, and the caller refuses with `evidence_unreadable` rather than reading it as absence.
 *
 * @returns {{sha: string}|null} The first matching commit, or null for no evidence.
 * @throws {Error} If git itself fails. The caller must NOT treat a throw as "no evidence".
 */
function findStoryTrailerCommit(projectRoot, problemId, ref) {
  const trailer = `Story: ${problemId}`;
  // NO CANDIDATE CAP. `-n 50` bounded the MATCHES, not the history walked, and the
  // fixed-string grep matches a longer id too — `Story: foo` is a substring of
  // `Story: foo.child`. Fifty newer sibling-id commits therefore hid the real one, and the
  // caller reported no_merged_commit_for_story: a false absence, on an ADMISSION decision.
  // Every candidate reachable from `ref` is line-exact checked before absence is reported.
  //
  // ONE git call, not one per candidate. The body travels with the hash, so an unbounded
  // candidate set costs one process rather than N. The separators are the ASCII unit and
  // record separators, which cannot occur in a commit message read back by git.
  const raw = execFileSync(
    "git",
    ["log", "--format=%H%x1f%B%x1e", "--fixed-strings", `--grep=${trailer}`, ref],
    { cwd: projectRoot, encoding: "utf8", timeout: 20_000, maxBuffer: 32 * 1024 * 1024 },
  );

  for (const record of raw.split("\x1e")) {
    const sep = record.indexOf("\x1f");
    if (sep === -1) continue;
    const sha = record.slice(0, sep).trim();
    const body = record.slice(sep + 1);
    // Line-EXACT. A substring test is what admits the longer sibling id.
    if (sha && body.split("\n").some((line) => line.trim() === trailer)) return { sha };
  }
  return null;
}

/**
 * Is a commit whose SUBJECT LINE is exactly `feat(exec): <problemId>` reachable from `ref`?
 *
 * backlog.feat.phase-repair-legacy-exec-subject-evidence. Exec commits written before
 * backlog.fix.exec-commit-missing-story-trailer (v0.66.0) carry no `Story:` trailer; their
 * message is `feat(exec): <problemId>` plus Co-Authored-By. This is the second, legacy evidence
 * form, consulted only when findStoryTrailerCommit finds nothing.
 *
 * Same discipline as the trailer search: ONE `git log` with `--fixed-strings`, an explicit
 * timeout and NO candidate cap (a fixed-string grep for `feat(exec): foo` also matches
 * `feat(exec): foo.child`, so a cap could hide the real commit behind newer siblings). Each
 * candidate is re-verified: only the FIRST line of the raw message, trimmed, compared with `===`.
 * A body line equal to the subject is NOT evidence, and neither is a subject with any prefix or
 * suffix text, nor one naming a longer id.
 *
 * @returns {{sha: string}|null} The first matching commit, or null for no evidence.
 * @throws {Error} If git itself fails. The caller must NOT treat a throw as "no evidence".
 */
function findLegacyExecSubjectCommit(projectRoot, problemId, ref) {
  const subject = `feat(exec): ${problemId}`;
  const raw = execFileSync(
    "git",
    ["log", "--format=%H%x1f%B%x1e", "--fixed-strings", `--grep=${subject}`, ref],
    { cwd: projectRoot, encoding: "utf8", timeout: 20_000, maxBuffer: 32 * 1024 * 1024 },
  );

  for (const record of raw.split("\x1e")) {
    const sep = record.indexOf("\x1f");
    if (sep === -1) continue;
    const sha = record.slice(0, sep).trim();
    // %B begins right after the unit separator (the newline git emits between records sits
    // before the sha, which is trimmed), so the first line of this slice is the subject.
    const firstLine = record.slice(sep + 1).split("\n")[0];
    // Subject-line EXACT. The body is never consulted.
    if (sha && firstLine.trim() === subject) return { sha };
  }
  return null;
}

/**
 * Evidence that THIS story's implementation is reachable from `ref`: a commit carrying the
 * `Story: <id>` trailer line first, then (pre-0.66 exec commits) a commit whose subject is exactly
 * `feat(exec): <id>`.
 *
 * backlog.fix.story-ship-unreachable-from-fresh-session. The same two probes, in the same
 * preference order, that repairPhaseToIntegrated rests on, exported so rks_story_ship can bind its
 * already-on-the-working-branch advance to them without a second copy of the git search.
 *
 * @returns {{form: string, commit: string, ref: string, trailer?: string, subject?: string}|null}
 * @throws {Error} If git itself fails. The caller must NOT treat a throw as "no evidence".
 */
export function findStoryCommitEvidence(projectRoot, problemId, ref) {
  const trailerCommit = findStoryTrailerCommit(projectRoot, problemId, ref);
  if (trailerCommit) {
    return { form: "trailer", commit: trailerCommit.sha, ref, trailer: `Story: ${problemId}` };
  }
  const legacyCommit = findLegacyExecSubjectCommit(projectRoot, problemId, ref);
  if (legacyCommit) {
    return { form: "legacy_exec_subject", commit: legacyCommit.sha, ref, subject: `feat(exec): ${problemId}` };
  }
  return null;
}

/**
 * Whether `ref` is an ancestor of (or equal to) HEAD: `git merge-base --is-ancestor <ref> HEAD`.
 *
 * backlog.fix.story-ship-unreachable-from-fresh-session. rks_story_ship finds the story commit on
 * the DELIVERED ref but commits the phase write on the local HEAD and pushes it from there; that
 * write can only be delivered when HEAD already contains `ref`. Exit 0 -> true, exit 1 -> false.
 *
 * @returns {boolean}
 * @throws {Error} For any other outcome (unknown ref, timeout, git missing). Never reported as false.
 */
export function isRefAncestorOfHead(projectRoot, ref) {
  try {
    execFileSync("git", ["merge-base", "--is-ancestor", ref, "HEAD"], {
      cwd: projectRoot, encoding: "utf8", timeout: 20_000, stdio: ["ignore", "pipe", "pipe"],
    });
    return true;
  } catch (err) {
    if (err && err.status === 1) return false;
    throw err;
  }
}

/**
 * The content of `relPath` (relative to projectRoot) as committed on `ref`, or null when `ref`
 * has no such path. Read-only: `git ls-tree` to test presence, then `git show`.
 *
 * backlog.fix.story-ship-unreachable-from-fresh-session. Lets rks_story_ship report a story as
 * already integrated only when the DELIVERED ref says so, not merely the local worktree.
 *
 * @returns {string|null}
 * @throws {Error} If git itself fails (unknown ref, timeout). Never reported as absence.
 */
export function readFileAtRef(projectRoot, ref, relPath) {
  const listed = execFileSync("git", ["ls-tree", "--name-only", ref, relPath], {
    cwd: projectRoot, encoding: "utf8", timeout: 20_000, stdio: ["ignore", "pipe", "pipe"],
  }).trim();
  if (!listed) return null;
  return execFileSync("git", ["show", `${ref}:./${relPath}`], {
    cwd: projectRoot, encoding: "utf8", timeout: 20_000, maxBuffer: 32 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"],
  });
}

/**
 * The truncated-review record (backlog.fix.phase-repair-records-unreviewed-remainder).
 *
 * When an off-rail ship's review diff was truncated, guardrailsOn writes one flat JSON record
 * per story at `<projectRoot>/.rks/state/truncated-review/<storyId>.json` naming what no review
 * call saw. rks_phase_repair copies it onto the story so an operator-accepted advance stays
 * distinguishable from a reviewed one. `.rks/state/` is gitignored, so the record is local to
 * the clone that ran the ship; a repair elsewhere finds none and says so.
 *
 * The helpers live here, not in guardrails-audit.mjs, because both that module and the
 * rks_phase_repair handler already import this one. Filesystem only: no git, no network.
 */
export const TRUNCATED_REVIEW_STATE_DIR = path.join(".rks", "state", "truncated-review");

/** Marker status values. Neither of the two non-record values asserts the change was reviewed. */
export const REVIEW_RECORD_TRUNCATED = "truncated_review";
/**
 * backlog.feat.suppression-review-record-all-reasons: the status of a record written for every
 * OTHER suppressing reason (ac_not_covered, ac_coverage_uncertain, ac_coverage_not_assessed,
 * block_severity_finding). Stored in the record's own `status` field; a truncated record has no
 * stored status and reads back as REVIEW_RECORD_TRUNCATED. Same file, same path per story.
 */
export const REVIEW_RECORD_SUPPRESSED = "suppressed_review";
/** The three per-criterion dispositions rks_phase_repair accepts for an uncovered criterion. */
export const REVIEW_DISPOSITION_KINDS = Object.freeze(["covered_elsewhere", "deferred", "accepted_gap"]);
export const REVIEW_RECORD_NONE = "no_review_record";
export const REVIEW_RECORD_UNREADABLE = "review_record_unreadable";

const SAFE_STORY_ID = /^[A-Za-z0-9._-]+$/;

/** Absolute record path, or null for an id that could escape the state directory. */
export function truncatedReviewRecordPath(projectRoot, storyId) {
  const id = String(storyId ?? "");
  if (!SAFE_STORY_ID.test(id) || id === "." || id === "..") return null;
  return path.join(projectRoot, TRUNCATED_REVIEW_STATE_DIR, `${id}.json`);
}

/**
 * Read a story's record. Returns `{ ...record, status: REVIEW_RECORD_TRUNCATED, recordFile }`
 * (recordFile relative to projectRoot, so the rks_phase_repair handler can delete it), or an
 * explicit marker: REVIEW_RECORD_NONE when no file exists, REVIEW_RECORD_UNREADABLE (with the
 * error) when one exists but is not a record for this story. Never throws.
 */
export function readTruncatedReviewRecord(projectRoot, storyId) {
  const p = truncatedReviewRecordPath(projectRoot, storyId);
  const none = {
    status: REVIEW_RECORD_NONE,
    detail:
      "No truncated-review record exists for this story in this clone, so whether every file " +
      "of the shipped change was reviewed is unknown. This is not a claim that it was reviewed.",
  };
  if (!p || !fs.existsSync(p)) return none;
  try {
    const rec = JSON.parse(fs.readFileSync(p, "utf8"));
    if (!rec || typeof rec !== "object" || Array.isArray(rec) || rec.storyId !== storyId) {
      throw new Error("the file does not hold a truncated-review record for this story");
    }
    // A record with no stored status is a truncated record (its shape predates the field); any
    // other record carries its own status (REVIEW_RECORD_SUPPRESSED).
    const stored = typeof rec.status === "string" && rec.status.length > 0 ? rec.status : REVIEW_RECORD_TRUNCATED;
    if (stored !== REVIEW_RECORD_TRUNCATED && stored !== REVIEW_RECORD_SUPPRESSED) {
      throw new Error(`the record's stored status '${stored}' is not a recognised review record status`);
    }
    const status = stored;
    return { ...rec, status, recordFile: path.relative(projectRoot, p) };
  } catch (err) {
    return {
      status: REVIEW_RECORD_UNREADABLE,
      error: err?.message || String(err),
      recordFile: path.relative(projectRoot, p),
      detail: "A truncated-review record file exists but could not be read; whether the change was fully reviewed is unknown.",
    };
  }
}

/** Remove a story's record. `{ deleted: boolean, error? }`; never throws. */
export function deleteTruncatedReviewRecord(projectRoot, storyId) {
  const p = truncatedReviewRecordPath(projectRoot, storyId);
  if (!p || !fs.existsSync(p)) return { deleted: false };
  try {
    fs.rmSync(p, { force: true });
    return { deleted: !fs.existsSync(p) };
  } catch (err) {
    return { deleted: false, error: err?.message || String(err) };
  }
}

/**
 * Advance a story to `integrated` AFTER a suppressed ship, on the evidence of a merged commit.
 *
 * WHY THIS EXISTS. `resolvePhaseAdvanceSuppression` can refuse to advance a phase while the
 * off-rail ship has already committed, merged and pushed. Before this, that state was terminal:
 * `reconcileToIntegrated`'s single call site is the arm the suppression skips, `guardrails-audit`
 * never calls `advancePhase`, and the story agent's `advance_phase` admits only plan/exec/ship —
 * `ship` legal only from `executed`. A story whose code was on `main` kept a phase saying it was
 * never built, with no sanctioned way forward.
 *
 * WHAT IT MAY NOT DO. Advancing a story whose code did NOT merge is worse than a stale phase, so
 * every exit below is a REFUSAL unless positive evidence is in hand:
 *   - neither a `Story: <id>` trailer commit nor a commit whose subject is exactly
 *     `feat(exec): <id>` reachable from the integration branch → refuse, naming both forms
 *   - the git probe itself failed                              → refuse. NOT "no evidence" —
 *                                                                 an unreadable repository is not
 *                                                                 proof a story did not ship
 *   - the phase has no off-rail ladder entry                   → refuse, NAMING the phase, rather
 *                                                                 than the silent clean stop
 *                                                                 reconcileToIntegrated makes
 *   - already integrated                                       → explicit no-op, NOT a repair
 *
 * It asserts nothing false. `phases.mjs` declares a second sanctioned ladder out of `arch-approved`
 * — guardrails_off → guardrails_on.commit → guardrails_on.merge — and for a story that genuinely
 * went off-rail all three DID happen; the merged commit (its `Story: <id>` trailer, or for a
 * pre-0.66 exec commit its exact `feat(exec): <id>` subject) is what makes them true. It adds no
 * transition, and deliberately does not reinstate the manual `reset_to_integrated` edge that
 * `phases.mjs` records as having existed and been removed.
 *
 * @returns {Promise<{ok:boolean, repaired:boolean, reason?:string, from?:string, to?:string, evidence?:object, error?:string}>}
 */
export async function repairPhaseToIntegrated(
  projectRoot,
  problemId,
  projectId = "unknown",
  { integrationBranch = "staging", dispositions } = {},
) {
  const notesDir = resolveNotesDir(projectRoot);
  const storyPath = path.join(notesDir, `${problemId}.md`);
  if (!fs.existsSync(storyPath)) {
    return { ok: false, repaired: false, reason: "story_not_found", error: `No note at ${problemId}` };
  }

  const { data } = parseFrontmatter(fs.readFileSync(storyPath, "utf8"));
  const phase = data.phase || "draft";

  if (phase === "integrated" || phase === "released") {
    // Reported as what it is. Calling this a successful repair would be the same class of
    // false status the story exists to remove.
    return { ok: true, repaired: false, reason: "already_advanced", from: phase };
  }

  // backlog.fix.phase-repair-archives-shipped-story-reset-to-ready: a story that shipped (its Story: trailer commit
  // is reachable from the integration branch) and was later returned to ready has no off-rail ladder entry, so it
  // was refused below with no route forward. It now takes the declared shipped_story_repair recovery edge, on the
  // TRAILER form only (the legacy exec subject does not admit this route) and through the same review-record gate.
  if (SHIPPED_REPAIR_FROM_PHASES.includes(phase)) {
    return repairShippedStoryFromRecoveryPhase(projectRoot, problemId, projectId, phase, {
      integrationBranch,
      dispositions,
      notesDir,
    });
  }

  if (!OFF_RAIL_LADDER.some((s) => s.from === phase)) {
    return {
      ok: false,
      repaired: false,
      reason: "phase_not_on_off_rail_ladder",
      from: phase,
      error:
        `Story is at '${phase}', which has no off-rail ladder entry. The ladder admits ` +
        `${OFF_RAIL_LADDER.map((s) => s.from).join(", ")}. This is a refusal rather than a silent stop.`,
    };
  }

  // Trailer first, unchanged. The legacy exec subject is consulted ONLY when no trailer commit
  // is reachable, so a trailer commit is always the preferred evidence when both exist.
  let evidence;
  let form;
  try {
    evidence = findStoryTrailerCommit(projectRoot, problemId, integrationBranch);
    form = "trailer";
    if (!evidence) {
      evidence = findLegacyExecSubjectCommit(projectRoot, problemId, integrationBranch);
      form = "legacy_exec_subject";
    }
  } catch (error) {
    return {
      ok: false,
      repaired: false,
      reason: "evidence_unreadable",
      from: phase,
      error: `Could not read git history on '${integrationBranch}': ${error.message}`,
    };
  }

  if (!evidence) {
    return {
      ok: false,
      repaired: false,
      reason: "no_merged_commit_for_story",
      from: phase,
      error:
        `No commit carrying the trailer 'Story: ${problemId}', and no commit whose subject line ` +
        `is exactly 'feat(exec): ${problemId}', is reachable from '${integrationBranch}'. The ` +
        `phase is not advanced, because there is no evidence the implementation merged.`,
    };
  }

  const evidenceOut =
    form === "trailer"
      ? { form, commit: evidence.sha, branch: integrationBranch, trailer: `Story: ${problemId}` }
      : { form, commit: evidence.sha, branch: integrationBranch, subject: `feat(exec): ${problemId}` };
  // backlog.fix.phase-repair-records-unreviewed-remainder: the persisted review record, or an
  // explicit marker. Read from .rks/state with a plain filesystem read, so this function stays
  // git-free beyond the evidence probe above. Refusals above carry no key.
  const reviewRecord = readTruncatedReviewRecord(projectRoot, problemId);

  // backlog.feat.suppression-review-record-all-reasons: respond by what the record holds, BEFORE
  // the phase write. A truncated record, or one whose reviewer could not judge, needs nothing.
  // An enforcement-file change needs a verified security-key signature over the bytes of those files at this
  // evidence commit (phaseApprovalFor); an uncovered criterion needs a disposition. Either refusal writes nothing.
  const gate = checkSuppressedRecordGate(reviewRecord, {
    dispositions,
    phaseApproval: phaseApprovalFor(projectRoot, problemId, reviewRecord, evidence.sha),
    evidenceCommit: evidence.sha,
    notesDir,
  });
  if (!gate.ok) {
    return { ok: false, repaired: false, ...gate.refusal, from: phase, evidence: evidenceOut, reviewRecord };
  }

  const result = await reconcileToIntegrated(projectRoot, problemId, projectId);
  return {
    ...result,
    repaired: result.ok === true && result.advanced === true,
    from: phase,
    evidence: evidenceOut,
    reviewRecord,
    ...(gate.dispositions ? { dispositions: gate.dispositions } : {}),
    ...(gate.enforcementApproval ? { enforcementApproval: gate.enforcementApproval } : {}),
  };
}

/**
 * backlog.fix.phase-repair-archives-shipped-story-reset-to-ready
 * Advance a story at a SHIPPED_REPAIR_FROM_PHASES phase (ready) to integrated through the declared
 * shipped_story_repair recovery edge. Admits ONLY a line-exact `Story: <id>` trailer commit reachable from the
 * integration branch (findStoryTrailerCommit); the legacy `feat(exec): <id>` subject is not consulted. A git
 * failure refuses (evidence_unreadable), never reads as absence. The review-record gate runs exactly as on the
 * off-rail ladder path. advancePhase is not used, because the edge is deliberately outside TRANSITION_GRAPH; the
 * phase is written with updateField and the reported phase is read back from the note, never echoed.
 */
async function repairShippedStoryFromRecoveryPhase(projectRoot, problemId, projectId, phase, { integrationBranch, dispositions, notesDir }) {
  let evidence;
  try {
    evidence = findStoryTrailerCommit(projectRoot, problemId, integrationBranch);
  } catch (error) {
    return {
      ok: false,
      repaired: false,
      reason: "evidence_unreadable",
      from: phase,
      error: `Could not read git history on '${integrationBranch}': ${error.message}`,
    };
  }
  if (!evidence) {
    return {
      ok: false,
      repaired: false,
      reason: "no_merged_commit_for_story",
      from: phase,
      error:
        `Story is at '${phase}'. From this phase only a commit carrying the trailer 'Story: ${problemId}' ` +
        `reachable from '${integrationBranch}' admits a repair, and none is. The phase is not advanced.`,
    };
  }
  const evidenceOut = { form: "trailer", commit: evidence.sha, branch: integrationBranch, trailer: `Story: ${problemId}` };
  const reviewRecord = readTruncatedReviewRecord(projectRoot, problemId);
  const gate = checkSuppressedRecordGate(reviewRecord, {
    dispositions,
    phaseApproval: phaseApprovalFor(projectRoot, problemId, reviewRecord, evidence.sha),
    evidenceCommit: evidence.sha,
    notesDir,
  });
  if (!gate.ok) {
    return { ok: false, repaired: false, ...gate.refusal, from: phase, evidence: evidenceOut, reviewRecord };
  }
  const edge = (PHASE_MACHINE.recoveryEdges || []).find((e) => e.name === "shipped_story_repair");
  if (!edge || !edge.from.includes(phase)) {
    return { ok: false, repaired: false, reason: "recovery_edge_missing", from: phase, evidence: evidenceOut, reviewRecord, error: "The shipped_story_repair recovery edge does not admit this phase." };
  }
  try {
    updateField(notesDir, problemId, "phase", edge.to);
  } catch (error) {
    return { ok: false, repaired: false, reason: "phase_write_failed", from: phase, evidence: evidenceOut, reviewRecord, error: error?.message || String(error) };
  }
  const observedPhase = parseFrontmatter(fs.readFileSync(path.join(notesDir, `${problemId}.md`), "utf8")).data.phase;
  if (observedPhase !== edge.to) {
    return { ok: false, repaired: false, reason: "phase_write_not_observed", from: phase, observedPhase: observedPhase ?? null, evidence: evidenceOut, reviewRecord };
  }
  try {
    ensureTelemetryStorage(projectRoot).emit("auto_phase.transition", projectId, { problemId, operation: edge.name, from: phase, to: observedPhase });
  } catch { /* telemetry is never load-bearing */ }
  return {
    ok: true,
    advanced: true,
    repaired: true,
    from: phase,
    to: observedPhase,
    route: edge.name,
    evidence: evidenceOut,
    reviewRecord,
    ...(gate.dispositions ? { dispositions: gate.dispositions } : {}),
    ...(gate.enforcementApproval ? { enforcementApproval: gate.enforcementApproval } : {}),
  };
}

const nonEmptyLine = (v) => typeof v === "string" && v.trim().length > 0 && !/[\r\n]/.test(v.trim());
const strArray = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === "string") : []);

/**
 * The per-reason repair gate (backlog.feat.suppression-review-record-all-reasons, user decision
 * 2026-12-01). Pure: reads the notes directory only to confirm a deferred storyId's note exists.
 * Returns `{ ok: true, dispositions?, enforcementApproval? }` or `{ ok: false, refusal }`.
 *
 * - An unreadable record (invalid JSON, another story's record, or an unrecognised stored
 *   status): refuses with reason review_record_unreadable naming the record file.
 * - No record, a truncated record, or any record with an empty notCovered and no enforcement
 *   files: passes with nothing required.
 * - Enforcement files listed: requires `phaseApproval` (computed by the caller with phaseApprovalFor) of status
 *   `verified`, with a fingerprint and every enforcement file covered: a security-key signature the user made with
 *   `routekit phase approve`, over the bytes of those files at the evidence commit. Status `unverifiable` refuses
 *   with phase_approval_unverifiable; anything else refuses with enforcement_approval_required. No tool argument
 *   is read (backlog.feat.phase-repair-enforcement-approval-signed).
 * - notCovered non-empty: requires exactly one valid disposition per uncovered criterion,
 *   matched by exact criterion text.
 */
export function checkSuppressedRecordGate(reviewRecord, { dispositions, phaseApproval, evidenceCommit, notesDir } = {}) {
  if (reviewRecord && reviewRecord.status === REVIEW_RECORD_UNREADABLE) {
    return {
      ok: false,
      refusal: {
        reason: "review_record_unreadable",
        error:
          "A review record exists for this story but cannot be trusted, so whether an enforcement approval or dispositions " +
          "are required is unknown. The repair advances only after the operator fixes or removes the record file.",
        recordFile: typeof reviewRecord.recordFile === "string" ? reviewRecord.recordFile : null,
        recordError: typeof reviewRecord.error === "string" ? reviewRecord.error : null,
      },
    };
  }
  if (!reviewRecord || reviewRecord.status !== REVIEW_RECORD_SUPPRESSED) return { ok: true };
  const out = { ok: true };

  const enforcementFiles = strArray(reviewRecord.enforcementFiles);
  if (enforcementFiles.length > 0) {
    // backlog.feat.phase-repair-enforcement-approval-signed: only a verified security-key signature over the bytes of
    // every enforcement file at the evidence commit releases this hold. No tool argument is read here.
    const v = phaseApproval && typeof phaseApproval === "object" ? phaseApproval : null;
    const signed = new Set(v && v.status === "verified" && Array.isArray(v.files) ? v.files.map((f) => f?.path) : []);
    const verified =
      v !== null &&
      v.status === "verified" &&
      typeof v.fingerprint === "string" &&
      v.fingerprint !== "" &&
      enforcementFiles.every((f) => signed.has(f));
    if (!verified) {
      const unverifiable = v !== null && v.status === "unverifiable";
      return {
        ok: false,
        refusal: {
          reason: unverifiable ? "phase_approval_unverifiable" : "enforcement_approval_required",
          error:
            "This story's ship review honoured an enforcement_modification finding, so the advance stays a block until the user " +
            "signs the enforcement change with their enrolled security key. Show the user the enforcement files and their diff " +
            "(enforcementDiff); the user approves by running the approveCommand this refusal returns, in their own terminal: " +
            "'routekit phase approve <storyId> <every enforcement file> --at=<evidence commit>', which signs the exact bytes of " +
            "those files at the evidence commit. No tool argument and no chat approval releases this hold.",
          enforcementFiles,
          evidenceCommit,
          approveCommand: typeof v?.approveCommand === "string" ? v.approveCommand : null,
          approvalProblems: [typeof v?.message === "string" && v.message !== "" ? v.message : "no signed phase approval was verified for these files"],
          ...(unverifiable ? { anchorReason: typeof v.reason === "string" ? v.reason : null } : {}),
          ...(Array.isArray(v?.mismatched) ? { mismatched: v.mismatched } : {}),
        },
      };
    }
    out.enforcementApproval = { files: [...enforcementFiles], commit: evidenceCommit, approvedBy: v.fingerprint, signature: "verified" };
  }

  const notCovered = strArray(reviewRecord.notCovered);
  if (notCovered.length > 0) {
    const given = Array.isArray(dispositions) ? dispositions : [];
    const invalid = [];
    const byCriterion = new Map();
    for (const d of given) {
      const criterion = typeof d?.criterion === "string" ? d.criterion : "";
      const kind = d?.kind;
      const reference = typeof d?.reference === "string" ? d.reference.trim() : "";
      if (!notCovered.includes(criterion)) {
        invalid.push({ criterion, kind: kind ?? null, problem: "criterion_not_in_record" });
        continue;
      }
      if (byCriterion.has(criterion)) {
        invalid.push({ criterion, kind: kind ?? null, problem: "duplicate_disposition" });
        continue;
      }
      let problem = null;
      if (!REVIEW_DISPOSITION_KINDS.includes(kind)) problem = "unknown_kind";
      else if (kind === "covered_elsewhere" && !nonEmptyLine(reference)) problem = "covered_elsewhere_needs_citation";
      else if (kind === "accepted_gap" && !nonEmptyLine(reference)) problem = "accepted_gap_needs_reason";
      else if (kind === "deferred") {
        const safe = /^[A-Za-z0-9._-]+$/.test(reference) && reference !== "." && reference !== "..";
        if (!safe || !notesDir || !fs.existsSync(path.join(notesDir, `${reference}.md`))) problem = "deferred_story_note_not_found";
      }
      if (problem) invalid.push({ criterion, kind: kind ?? null, problem });
      else byCriterion.set(criterion, { kind, criterion, reference });
    }
    const missing = notCovered.filter((c) => !byCriterion.has(c) && !invalid.some((i) => i.criterion === c));
    if (missing.length > 0 || invalid.length > 0) {
      return {
        ok: false,
        refusal: {
          reason: "dispositions_required",
          error:
            "The ship review reported acceptance criteria as not covered. A repair advances only with one disposition per " +
            "uncovered criterion, matched by exact text: covered_elsewhere (cite the test or commit), deferred (name the " +
            "follow-up storyId) or accepted_gap (a one-line reason).",
          uncoveredCriteria: [...notCovered],
          reviewerReasoning: Array.isArray(reviewRecord.reviewerReasoning) ? reviewRecord.reviewerReasoning : [],
          acceptedDispositions: [...REVIEW_DISPOSITION_KINDS],
          missingDispositions: missing,
          invalidDispositions: invalid,
        },
      };
    }
    out.dispositions = notCovered.map((c) => byCriterion.get(c));
  }
  return out;
}

/**
 * Get the expected phase transition for an operation.
 * Useful for validation and display purposes.
 */
export function getExpectedTransition(operation) {
  return OPERATION_TRANSITIONS[operation] || null;
}
