import crypto from "crypto";
import { createSession, getSession, endSession, isSessionTerminal, findOwnedSession, describeOtherSessions, CONCURRENT_ACTIVITY_WINDOW_MS, readStorySubject, getSessionProjectRoot, sweepDeadSessionRecords } from "../shared/governor-token.mjs";
import { acquireLease, releaseLease, verifyLease, resolveAttribution, MEMORY_DEGRADATION, PENDING_STASH_UNBLOCK } from "../shared/project-lease.mjs";

// backlog.fix.governor-end-blocked-holds-project-lease: the sentence a project_leased refusal adds
// when its holder is blocked on a pending stash rather than running.
const STASH_BLOCKED_HOLDER_NOTE = 'The holder is blocked on a pending stash, not running: it ends once its owner calls rks_stash with action "pop" and then rks_governor_end (otherwise after 30 minutes of idle time).';
import { laneReport } from "../shared/lane-policy.mjs";
import { PHASE_GATE_EXEC } from "../workflow/phases.mjs";
import { getStartState } from "../shared/governor-state.mjs";
import { isCurrentArchSubjectVersion } from "../workflow/arch-verdict.mjs";

// backlog.fix.lease-release-contended-result-discarded-by-callers: a release result is volunteered
// only when it reports contended: true (the rule handlers/governance.mjs applies). Module-local,
// NOT exported.
const contendedOnly = (r) => (r && r.contended === true ? { ...r } : null);

/**
 * MCP tool: rks_governor_init
 *
 * Initialize Governor session and obtain authentication token.
 * This is the bootstrap entry point — the first thing a Governor calls
 * when it starts a session.
 *
 * Phase 1 (state machine): accepts optional problemId to infer flowType.
 *   - problemId provided → flowType: 'story' (refine → plan → exec chain)
 *   - No problemId → flowType: 'open' (research → notes chain)
 *
 * Behavior (backlog.fix.governor-session-identity-process-global — CALLER-SCOPED):
 *   - The session under decision is the one the CALLER owns: same projectId, flowType and
 *     problemId. It is never "the last session created in this process".
 *   - A matching owned session resumes (or is replaced on reset: true / when terminal),
 *     including one recovered from disk after an MCP restart. EXCEPT a story-flow session at
 *     'planned' whose plan is stale against the story
 *     (see backlog.fix.governor-init-resumes-session-stale-against-story): it is ended and
 *     replaced, mode 'stale_reset' with a NEW token, or, when ending it would restore guardrails
 *     or pop a pending stash, refused with ok: false and reason 'stale_reset_blocked', returning
 *     the OLD token still live.
 *   - Anything else gets a NEW token and session. Another Governor's live session is never
 *     reused, reset or ended, and when one is live the response says so: concurrentSessions counts
 *     peers active within CONCURRENT_ACTIVITY_WINDOW_MS (or executing), and otherSessions lists
 *     every unended live peer with its flowType, state and idle age
 *     (backlog.fix.concurrent-sessions-counts-returned-governors).
 *
 * Project lease (backlog.feat.project-lease-actor-attribution): after every resume path has
 * returned and BEFORE createSession, the new session acquires the project lease
 * (shared/project-lease.mjs). An incompatible live holder refuses the init with
 * { ok: false, reason: "project_leased", holder, requested } and no token is minted. Every
 * successful new session echoes { actor, via, client, runId, lease: { mode, holderKey, store } }.
 */

/** Tool name as it appears in the MCP tool list */
export const TOOL_NAME = "rks_governor_init";

/** Tool description for MCP discovery */
export const TOOL_DESCRIPTION = "Initialize Governor session and obtain authentication token";

/** JSON Schema for tool input */
export const INPUT_SCHEMA = {
  type: "object",
  properties: {
    projectId: {
      type: "string",
      description: "Project identifier from registry",
    },
    problemId: {
      type: "string",
      description: "Backlog story ID — presence triggers 'story' flow, absence triggers 'open' flow",
    },
    flowType: {
      type: "string",
      enum: ["story", "open", "qa", "ship", "ops"],
      description: "Explicit flow type override. If omitted, inferred from problemId (present → 'story', absent → 'open').",
    },
    reset: {
      type: "boolean",
      description: "Force a fresh chain. Re-entering a live session that carries the SAME problemId RESUMES it at its current chain state by default, because discarding a chain silently costs a full refine → plan → exec run. Exception: a story-flow session at 'planned' whose plan is stale against the story (the story content changed since rks_plan was admitted, reason story_changed_since_plan, or its phase no longer admits rks_exec, reason chain_phase_mismatch) is not resumed. Init ends it and returns a NEW token with mode 'stale_reset'; or, when ending it would restore guardrails or pop a pending stash, init returns ok: false with reason 'stale_reset_blocked' and the OLD token still live, and passing reset: true is then the caller's decision. Pass reset: true to start the chain over instead; it ends the old session and returns a NEW token. Needed when re-running a step the current state does not admit — e.g. a QA re-run, whose chain begins at rks_agent_research, which qa_assessing does not allow.",
    },
    // backlog.feat.project-lease-actor-attribution §6 (kept in step with governorInitSchema in server.mjs).
    actor: {
      type: "string",
      description: "Who drives this session (self-reported attribution, not authentication). RKS_ACTOR in the server environment overrides it.",
    },
    via: {
      type: "string",
      enum: ["ide", "dispatch", "call", "mcp"],
      description: "The lane this session arrived through. A valid RKS_VIA in the server environment overrides it; defaults to 'mcp'.",
    },
    // backlog.fix.open-flow-research-session-backlog-create-gate (kept in step with governorInitSchema in server.mjs).
    role: {
      type: "string",
      enum: ["research"],
      description: "Optional open-flow session role (self-declared, not authentication). 'research' marks a Research Governor session: it is refused dendron_create_note for backlog.* filenames however far its chain advances. Open flow only: refused with a problemId or a non-open flowType. Echoed in the response.",
    },
  },
  required: ["projectId"],
};

/**
 * Handle the rks_governor_init tool call.
 * @param {{ projectId: string, problemId?: string, flowType?: string, reset?: boolean, actor?: string, via?: string, role?: 'research' }} input - Validated input
 * @param {{ clientName?: string|null }} [opts] - clientName: the MCP client name the handler read from
 *   ctx.clientName (backlog.feat.project-lease-actor-attribution §6).
 * @returns {{ ok: boolean, token: string, flowType: string, message: string }}
 */
export function handleGovernorInit(input, { clientName = null } = {}) {
  // 'new' unless a caller-forced reset replaced an owned session; see the re-entry contract.
  let newSessionMode = 'new';
  // Set only when a stale owned session was ended; carries the reason and evidence fields.
  let staleOutcome = null;
  // backlog.fix.lease-release-contended-result-discarded-by-callers: the owned session's release
  // result, volunteered as leaseRelease (contended only) on the ok and the refused return below.
  let ownedRelease = null;

  // Resolved flowType (explicit or inferred from problemId).
  const resolvedFlowType = input.flowType || (input.problemId ? 'story' : 'open');

  // backlog.fix.open-flow-research-session-backlog-create-gate: role applies to open flow only.
  // Refused before any resume, end or lease acquisition, so a refusal touches no session.
  if (input.role !== undefined && input.role !== null) {
    let roleRefusal = null;
    if (input.role !== 'research') {
      roleRefusal = `role '${input.role}' is not a recognised session role (allowed: research)`;
    } else if (input.problemId) {
      roleRefusal = `role '${input.role}' applies to open flow only and cannot be combined with a problemId (${input.problemId})`;
    } else if (resolvedFlowType !== 'open') {
      roleRefusal = `role '${input.role}' applies to open flow only and cannot be combined with flowType '${resolvedFlowType}'`;
    }
    if (roleRefusal) {
      return {
        ok: false,
        reason: 'role_not_admitted',
        role: input.role,
        flowType: resolvedFlowType,
        message: `Governor session NOT initialized: ${roleRefusal}. No session was created.`,
      };
    }
  }

  // RE-ENTRY CONTRACT. Resume requires a work-item identity: the caller's problemId must match
  // a session it owns (same projectId + flowType + problemId). A bare flowType is NOT such an
  // identity — problemId-less (open-flow) inits always get their own fresh session, because
  // sharing one would let one Governor's chain move another's.
  // Resume is NOT unconditional. A story-flow session at 'planned' is first checked against the
  // story: the subject digest recorded at rks_plan admission, then the phase against
  // PHASE_GATE_EXEC. Stale -> 'stale_reset' (the owned session is ended and a NEW token minted),
  // or ok: false with reason 'stale_reset_blocked' (the OLD token stays live) when ending it would
  // restore guardrails or pop a pending stash.
  const owned = findOwnedSession({
    projectId: input.projectId,
    flowType: resolvedFlowType,
    problemId: input.problemId,
  });

  if (owned) {
    const session = getSession(owned);
    // A fresh chain is minted when the caller asks for one (reset: true) or the owned session
    // has already reached a TERMINAL state for its flow — terminality is read through
    // isSessionTerminal so the per-flow terminal sets stay in governor-state.mjs.
    const forcedReset = input.reset === true;
    if (forcedReset || isSessionTerminal(owned)) {
      if (forcedReset) newSessionMode = 'reset';
      ownedRelease = endSession(owned); // the caller OWNS this session — never a stranger's
    } else if (session) {
      session.lastActivity = Date.now();
      const staleness = assessPlannedStaleness(session);
      if (staleness.staleReason) {
        // Ending the session restores guardrails / pops a pending stash. Those are worktree
        // side effects, so a stale session carrying either flag is refused, not ended.
        const blockedBy = [];
        if (session.guardrailsDisabled) blockedBy.push('guardrailsDisabled');
        if (session.pendingStash) blockedBy.push('pendingStash');
        if (blockedBy.length > 0) {
          return {
            ok: false,
            reason: 'stale_reset_blocked',
            staleReason: staleness.staleReason,
            blockedBy,
            ...staleness.evidence,
            token: owned,
            flowType: session.flowType,
            state: session.state,
            ...(blockedBy.includes('pendingStash') ? { unblock: [{ ...PENDING_STASH_UNBLOCK }] } : {}),
            message: `Governor session for ${session.problemId} is stale (${staleness.staleReason}) but was NOT ended: ending it would act on ${blockedBy.join(' and ')}. The old token is still live. To discard the stale chain and start over, call again with reset: true.${blockedBy.includes('pendingStash') ? ' To keep the stashed changes instead, call rks_stash with action "pop" first (it clears pendingStash); the next init then ends the stale session normally.' : ''}`,
          };
        }
        ownedRelease = endSession(owned); // the caller OWNS this session — never a stranger's
        newSessionMode = 'stale_reset';
        staleOutcome = staleness;
      } else {
        // Resume is the default because it is the non-destructive branch. A reset here would
        // return ok:true and only surface as chain_violation several calls later, after a full
        // refine → plan → exec run had already been thrown away.
        const { digest, phase } = staleness.check;
        if (digest.startsWith('skipped_') || phase.startsWith('skipped_')) {
          console.error(`[governor-init] resumed ${session.problemId} at '${session.state}' without a full staleness check: digest=${digest} phase=${phase}`);
        }
        // backlog.fix.project-lease-post-init-verification-and-conversion-window (D3): re-verify the
        // lease before resuming. A holder reclaimed while this session was idle is re-acquired when
        // nothing conflicting is live; otherwise the init is refused with the acquire's refusal and
        // the session is NOT resumed (its token is not returned). A held or never-held lease, or one
        // ended deliberately, resumes unchanged.
        const leaseCheck = verifyLease({ projectRoot: getSessionProjectRoot(), token: owned });
        if (!leaseCheck.ok) {
          const holder = leaseCheck.holder;
          return {
            ok: false,
            reason: leaseCheck.reason,
            holder,
            requested: leaseCheck.requested,
            ...(leaseCheck.store === 'memory' ? { lease: { ...MEMORY_DEGRADATION } } : {}),
            message: leaseCheck.reason === 'project_leased'
              ? `Governor session for ${session.problemId} was NOT resumed: its project lease was reclaimed while it was idle and project ${input.projectId} is now leased by another live Governor (${holder?.flowType ?? 'off-rail'} flow${holder?.problemId ? ` for ${holder.problemId}` : ''}, since ${holder?.since ?? 'unknown'}). ${holder?.pendingStash ? STASH_BLOCKED_HOLDER_NOTE : 'Wait for it to end and retry.'}`
              : `Governor session for ${session.problemId} was NOT resumed: re-acquiring its project lease is in progress in another process; retry.`,
          };
        }
        const others = reportOtherSessions(input.projectId, owned);
        return {
          ok: true,
          token: owned,
          flowType: session.flowType,
          mode: 'resumed',
          state: session.state,
          stalenessCheck: staleness.check,
          ...others.fields,
          lane: laneReport(),
          message: `Governor session resumed at '${session.state}' — re-entered the existing ${session.flowType} session for ${session.problemId} (token reused, chain state preserved). To start the chain over instead, call again with reset: true.${others.summary ? ` Other sessions: ${others.summary}.` : ''}`,
        };
      }
    }
  }

  // backlog.fix.governor-session-records-never-swept: best-effort sweep of provably dead session
  // records, on the new-session path only and before this init's own session exists (so it can
  // never sweep it). A throw is caught, logged and reported in its own shape, never as a success.
  let sessionSweep;
  try {
    sessionSweep = sweepDeadSessionRecords();
  } catch (e) {
    const message = (e && e.message) ? String(e.message) : String(e || 'unknown error');
    console.error(`[governor-init] session sweep failed (best-effort, init continues): ${message}`);
    sessionSweep = { ran: false, error: message || 'unknown error' };
  }

  // Counted BEFORE the new session exists, so it is always "other" live sessions.
  const others = reportOtherSessions(input.projectId);

  // backlog.fix.story-ship-unreachable-from-fresh-session: SEED. A story's phase (executed,
  // committed to the note) outlives the session that ran rks_exec, and only the chain state of
  // the same name admits rks_story_ship. Every resume path has returned above, so this is a NEW
  // session. Seed it from the phase observed on disk on THIS call, and only when all hold: the
  // resolved flow is story, the caller did not ask to start over (reset: true starts at init,
  // which keeps the refine/plan rebuild route open), no stale session was ended on this call (a
  // stale_reset tells the caller to start the chain from the beginning, so it starts at init), and
  // readStorySubject reads phase executed.
  // Any other phase, a missing or unparseable note (phase null), or any other flow starts at init.
  const observed = resolvedFlowType === 'story' && input.reset !== true && staleOutcome === null
    ? readStorySubject(input.problemId)
    : null;
  const seedRequested = observed !== null && observed.phase === 'executed';

  // backlog.feat.project-lease-actor-attribution: acquire the project lease BEFORE the session
  // exists. Every resume path has returned above, and a reset / stale_reset / terminal auto-reset
  // already ended (and so released) the caller's own session, so self-replacement is never refused.
  const attribution = resolveAttribution({ actor: input.actor, via: input.via, clientName });
  const newToken = crypto.randomUUID();
  const lease = acquireLease({
    projectRoot: getSessionProjectRoot(),
    projectId: input.projectId,
    flowType: resolvedFlowType,
    problemId: input.problemId ?? null,
    token: newToken,
    runId: attribution.runId,
    actor: attribution.actor,
    via: attribution.via,
    client: attribution.client,
  });
  const leaseEcho = lease.store === 'memory' ? { ...MEMORY_DEGRADATION } : null;
  const leaseRelease = contendedOnly(ownedRelease);
  if (!lease.ok) {
    const holder = lease.holder;
    return {
      ok: false,
      reason: lease.reason,
      holder,
      requested: lease.requested,
      ...(leaseEcho ? { lease: leaseEcho } : {}),
      ...(leaseRelease ? { leaseRelease } : {}),
      message: lease.reason === 'project_leased'
        ? `Project ${input.projectId} is leased by another live Governor (${holder?.flowType ?? 'off-rail'} flow${holder?.problemId ? ` for ${holder.problemId}` : ''}, via ${holder?.via ?? 'unknown'}${holder?.actor ? `, actor ${holder.actor}` : ''}, since ${holder?.since ?? 'unknown'}). No session was created. ${holder?.pendingStash ? STASH_BLOCKED_HOLDER_NOTE : 'Wait for it to end (rks_governor_end, rks_guardrails_on, or 30 minutes of idle time) and retry.'}`
        : `Project ${input.projectId} lease acquisition is in progress in another process. No session was created; retry.`,
    };
  }

  // Create new session with flowType inference (or explicit override). A throw here must not
  // leave the lease just acquired held by a session that never came to exist.
  let created;
  try {
    created = createSession({
      projectId: input.projectId,
      problemId: input.problemId,
      flowType: input.flowType,
      ...(seedRequested ? { initialState: 'executed' } : {}),
      token: newToken,
      actor: attribution.actor,
      via: attribution.via,
      client: attribution.client,
      runId: attribution.runId,
      lease: { mode: lease.mode, holderKey: lease.holderKey },
      role: input.role ?? null,
    });
  } catch (e) {
    const rollback = contendedOnly(releaseLease({ projectRoot: getSessionProjectRoot(), token: newToken, reason: 'session_end' }));
    if (rollback) {
      console.error(`[governor-init] contended lease release on createSession rollback (op session_end, holderKey ${rollback.holderKey}); rethrowing the original error`);
      if (e && typeof e === 'object') e.leaseRelease = rollback;
    }
    throw e;
  }
  const { token, flowType } = created;

  // Evidence-bound: the state is read back from the session, and seededFrom carries the phase
  // value readStorySubject returned on this call. Present only when the session really started
  // somewhere other than init.
  const startState = getStartState(flowType);
  const startedState = getSession(token)?.state ?? startState;
  const seededFrom = seedRequested && startedState !== startState
    ? { phase: observed.phase, chainState: startedState }
    : null;

  const baseMessage = others.summary
    ? `Governor session initialized (${flowType} flow) — ${others.summary}; each keeps its own token and chain`
    : `Governor session initialized (${flowType} flow)`;
  const seedMessage = seededFrom
    ? ` — started at chain state '${seededFrom.chainState}' because the story note reads phase '${seededFrom.phase}'; rks_story_ship is admissible from here. To start the chain at init instead, call again with reset: true.`
    : '';

  return {
    ok: true,
    token,
    flowType,
    mode: newSessionMode,
    state: startedState,
    ...(seededFrom ? { seededFrom } : {}),
    ...(staleOutcome ? { reason: staleOutcome.staleReason, ...staleOutcome.evidence } : {}),
    ...others.fields,
    actor: attribution.actor,
    via: attribution.via,
    client: attribution.client,
    runId: attribution.runId,
    // Echoed from the created session record, not from the input argument.
    role: getSession(token)?.role ?? created.session?.role ?? null,
    lease: { mode: lease.mode, holderKey: lease.holderKey, store: lease.store, ...(leaseEcho ? { degraded: leaseEcho.degraded } : {}) },
    sessionSweep,
    ...(leaseRelease ? { leaseRelease } : {}),
    // backlog.feat.server-lane-policy: the lane decision, from the boot-root policy and the
    // env-resolved lane (never input.via), so an unenforced project is visible as policy "absent".
    lane: laneReport(),
    message: (staleOutcome
      ? `${baseMessage} — the previous planned session for ${input.problemId} was stale (${staleOutcome.staleReason}) and was ended; this is a NEW token, start the chain from the beginning.`
      : baseMessage) + seedMessage,
  };
}

/**
 * backlog.fix.concurrent-sessions-counts-returned-governors
 *
 * The other-session report shared by the new-session and resume paths. concurrentSessions is the
 * number of peers active within the window (present only when > 0, as before); otherSessions lists
 * every unended live peer (no tokens) and concurrentActivityWindowMinutes names the window. The
 * summary sentence is built from those same values, so the message states the measure behind the
 * number and never calls an idle peer live without qualification. Empty list -> no fields, no summary.
 *
 * @param {string} projectId
 * @param {string|null} [excludeToken] - the caller's own (resumed) token, never counted
 * @returns {{ fields: object, summary: string|null }}
 */
function reportOtherSessions(projectId, excludeToken = null) {
  const otherSessions = describeOtherSessions(projectId, excludeToken);
  if (otherSessions.length === 0) return { fields: {}, summary: null };
  const concurrentActivityWindowMinutes = CONCURRENT_ACTIVITY_WINDOW_MS / 60000;
  const counted = otherSessions.filter((e) => e.counted).length;
  const idle = otherSessions.length - counted;
  const parts = [];
  if (counted > 0) parts.push(`${counted} other session(s) with activity in the last ${concurrentActivityWindowMinutes} minutes (or executing)`);
  if (idle > 0) {
    parts.push(`${counted > 0 ? `${idle} more` : `0 other session(s) with activity in the last ${concurrentActivityWindowMinutes} minutes; ${idle}`} unended session(s) idle longer than that (not counted; see otherSessions)`);
  }
  return {
    fields: {
      ...(counted > 0 ? { concurrentSessions: counted } : {}),
      otherSessions,
      concurrentActivityWindowMinutes,
    },
    summary: parts.join('; '),
  };
}

/**
 * backlog.fix.governor-init-resumes-session-stale-against-story
 *
 * Staleness of an owned session against its story. Checked ONLY for the story flow at
 * 'planned'; everything else is 'not_applicable'. The digest check runs first (and wins when
 * both fail); an unobservable value is skipped, never treated as stale, and never reported as
 * evidence with a placeholder.
 *
 * @returns {{ check: { digest: string, phase: string }, staleReason: string|null, evidence: object }}
 */
function assessPlannedStaleness(session) {
  if (session.flowType !== 'story' || session.state !== 'planned') {
    return { check: { digest: 'not_applicable', phase: 'not_applicable' }, staleReason: null, evidence: {} };
  }
  const { phase, digest, v1Digest, legacyDigest, preCarveOutDigest } = readStorySubject(session.problemId);
  const recorded = typeof session.planSubjectDigest === 'string' && session.planSubjectDigest !== ''
    ? session.planSubjectDigest
    : null;

  let staleReason = null;
  const check = { digest: 'passed', phase: 'passed' };

  if (recorded === null) check.digest = 'skipped_no_recorded_digest';
  else if (digest === null) check.digest = 'skipped_digest_unobservable';
  // A planSubjectDigest persisted before backlog.fix.arch-subject-digest-guidance-boundary-whitespace
  // equals the LEGACY digest of unchanged content, and one persisted before
  // backlog.fix.arch-subject-digest-excludes-refine-context-sections equals the PRE-CARVE-OUT
  // digest; a match on any of the three is not stale.
  //
  // FINGERPRINT VERSION (backlog.fix.arch-subject-digest-whitespace-robust). A planSubjectDigest
  // recorded with the current planSubjectVersion is compared against the current digest ONLY. An
  // unversioned one (persisted before the version existed) gets the previous acceptance exactly,
  // with the version-1 digest in place of the current one.
  else if (isCurrentArchSubjectVersion(session.planSubjectVersion)) {
    if (digest !== recorded) staleReason = 'story_changed_since_plan';
  } else if (v1Digest !== recorded && legacyDigest !== recorded && preCarveOutDigest !== recorded) staleReason = 'story_changed_since_plan';

  if (phase === null) check.phase = 'skipped_phase_unobservable';
  else if (phase !== PHASE_GATE_EXEC && staleReason === null) staleReason = 'chain_phase_mismatch';

  const evidence = {
    chainState: session.state,
    ...(recorded !== null ? { recordedDigest: recorded } : {}),
    ...(digest !== null ? { currentDigest: digest } : {}),
    ...(phase !== null ? { storyPhase: phase } : {}),
  };
  return { check, staleReason, evidence };
}
