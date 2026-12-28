import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { validateToken, getSession, endSession, getSessionProjectRoot } from "../shared/governor-token.mjs";
import { PENDING_STASH_UNBLOCK } from "../shared/project-lease.mjs";
import { sessionRefFromToken } from "../shared/commit-provenance.mjs";
import {
  isPendingPlanMarkerOwnedBySession,
  buildSessionEndedMarkerUpdate,
  writeOwnedPendingPlanMarkerUpdate,
  isPastLiveCeiling,
  PENDING_PLAN_LIVE_CEILING_MS,
} from "../server/plan-marker.mjs";
import { TREE_TERMINATION_MAX_MS, PS_TIMEOUT_MS, listDescendantPids } from "../llm/claude-cli/transport.mjs";

/**
 * MCP tool: rks_governor_end
 *
 * Ends the CALLER'S OWN Governor session. A Governor calls it as the last MCP call of its chain,
 * on every return path. Contract: backlog.feat.governor-session-end (D8).
 *
 * Outcomes, in evaluation order:
 *   1. No token: { ok: false, reason: "token_required" }.
 *   2. Token not live (unknown, expired, already ended): { ok: true, ended: false, reason: "session_not_live" }.
 *   3. Session projectId differs from input: { ok: false, reason: "project_mismatch" }, untouched.
 *   4. guardrailsDisabled and/or pendingStash: { ok: false, reason: "end_blocked", blockedBy, flowType, state },
 *      plus unblock: [PENDING_STASH_UNBLOCK] only when blockedBy contains pendingStash,
 *      untouched, because endSession restores guardrails and pops a pending stash as side effects
 *      (mirrors stale_reset_blocked in governor-init.mjs).
 *   5. Otherwise endSession(token); `ended` is OBSERVED afterwards (getSession(token) === null, D20).
 *      An observed end returns { ok: true, ended: true, flowType, state, lease }, where lease is
 *      exactly what endSession returned (its single releaseLease result, or null when the session
 *      held no lease) — backlog.feat.project-lease-actor-attribution §4a Carrier.
 *
 * Plan-run cancellation (backlog.fix.governor-end-cancels-session-plan-worker), on outcome 5 only:
 * before endSession, the pending-plan marker (<root>/.rks/pending-plan.json) is read. When it is a
 * not-done run whose sessionRef equals sessionRefFromToken(token), the worker is stopped:
 *   (a) its descendants are recorded with listDescendantPids (a ps read, macOS and Linux alike);
 *   (b) SIGTERM goes to the worker pid only, so the worker's own handler ends its claude child;
 *   (c) the worker's liveness is polled on timers for up to PLAN_WORKER_TERM_WAIT_MS;
 *   (d) only if it is still alive, SIGKILL goes to the worker pid;
 *   (e) whether or not the worker outlived the wait, each recorded descendant that is still alive
 *       receives SIGKILL only when its start time (lstart, read again now) equals the one recorded
 *       before SIGTERM. Once the worker has exited its children are reparented and a recorded pid
 *       may have been reused, so a descendant whose start time differs or cannot be read is never
 *       signalled (backlog.fix.governor-end-reaps-surviving-plan-descendants);
 *   (f) when any SIGKILL was delivered, ONE bounded confirm poll (PLAN_WORKER_KILL_CONFIRM_MS, on the
 *       sleep seam) runs while the SIGKILLed worker or any SIGKILLed descendant is still signalable.
 * Individual pids only: never a process group, never a pid of 0 or below, never this process.
 * planRun.goneAfter is the observation of the worker pid only (null when the pid was not trusted,
 * so never observed). planRun.descendants is { recorded, killed, survivingAfter }: recorded is the
 * count of descendants recorded before SIGTERM; killed counts SIGKILLs delivered to descendants
 * (deliveries, not deaths); survivingAfter lists the recorded descendants still signalable
 * (running, or exited but not yet reaped by their parent) after the confirm bound. The marker's
 * terminated is null for an untrusted pid, true only when the worker was observed gone and no
 * recorded descendant was observed alive afterwards, and false otherwise ("not observed gone").
 * Then, AFTER the wait (so it is the run's final record), the session_ended record is written
 * through writeOwnedPendingPlanMarkerUpdate with the marker's runId, unless the worker wrote its
 * own done record with ok: true during the wait: that success is kept (markerUpdate: "kept_success"). Every response with
 * ended: true carries `planRun`: { owned: false } when the session owned no not-done run,
 * otherwise { owned: true, pid, foundAlive, signalsSent, goneAfter, markerUpdate }.
 * A run owned by another session, and every pre-end outcome (1-4), never touch a worker or marker.
 */

/**
 * The longest rks_governor_end waits for a SIGTERMed worker before SIGKILL: the worst case of the
 * worker's SIGTERM handler (TREE_TERMINATION_MAX_MS, its claude tree termination) plus a margin.
 */
export const PLAN_WORKER_TERM_WAIT_MS = TREE_TERMINATION_MAX_MS + 1_000;

/** Liveness poll interval during the wait. */
const PLAN_WORKER_POLL_MS = 100;
/** Bound on confirming the worker is gone after SIGKILL (the kernel acts at once; reaping may lag). */
const PLAN_WORKER_KILL_CONFIRM_MS = 2_000;

// Same probe as server.mjs isProcessAlive. A pid we may not signal (EPERM) belongs to another
// user, so it is not our worker: it reads as not alive and is never waited on.
function defaultIsAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** A pid this tool may signal: a positive integer that is not this process. */
function isSignalablePid(pid) {
  return Number.isInteger(pid) && pid > 0 && pid !== process.pid;
}

/**
 * Default start-time reader: one bounded process-table read, one line per process, the pid then
 * its start time (macOS, FreeBSD and procps). Separate -o arguments: POSIX lets a name=header
 * header run to the end of its option-argument. Throws where ps or lstart is unavailable (Windows,
 * BusyBox), which leaves every identity unknown, so no descendant is signalled.
 */
function defaultListProcessStarts() {
  return execFileSync("ps", ["-A", "-o", "pid=", "-o", "lstart="], {
    encoding: "utf8", timeout: PS_TIMEOUT_MS, stdio: ["ignore", "pipe", "ignore"],
  });
}

/**
 * Start time per requested pid from the reader's output; a pid with no line, or a reader that
 * throws, maps to null (identity unknown).
 */
function readStartTimes(listProcessStarts, pids) {
  const out = new Map(pids.map((p) => [p, null]));
  let table;
  try {
    table = String(listProcessStarts() ?? "");
  } catch {
    return out;
  }
  for (const line of table.split("\n")) {
    const m = line.trim().match(/^(\d+)\s+(\S.*)$/);
    if (!m) continue;
    const p = Number(m[1]);
    if (out.has(p)) out.set(p, m[2].trim());
  }
  return out;
}

function readPendingPlanMarkerFile(markerPath) {
  try {
    const marker = JSON.parse(fs.readFileSync(markerPath, "utf8"));
    return marker && typeof marker === "object" ? marker : null;
  } catch {
    return null;
  }
}

/**
 * Stop the ending session's own not-done plan run, if it has one. Never throws.
 * @returns {Promise<object>} the planRun report
 */
async function cancelOwnedPlanRun(session, token, seams = {}) {
  const {
    killImpl = (pid, sig) => process.kill(pid, sig),
    isAlive = defaultIsAlive,
    sleep = defaultSleep,
    listProcesses,
    listProcessStarts = defaultListProcessStarts,
    termWaitMs = PLAN_WORKER_TERM_WAIT_MS,
  } = seams;
  const root = getSessionProjectRoot();
  if (!root) return { owned: false };
  const markerPath = path.join(root, ".rks", "pending-plan.json");
  const marker = readPendingPlanMarkerFile(markerPath);
  if (!marker || marker.done === true) return { owned: false };
  if (marker.projectId !== session.projectId) return { owned: false };
  if (!isPendingPlanMarkerOwnedBySession(marker, sessionRefFromToken(token))) return { owned: false };

  const pid = marker.pid;
  const report = { owned: true, pid: pid ?? null, runId: marker.runId ?? null, foundAlive: false, signalsSent: [], goneAfter: false,
    descendants: { recorded: 0, killed: 0, survivingAfter: [] } };
  const send = (target, sig) => {
    if (!isSignalablePid(target)) return false;
    try {
      killImpl(target, sig);
      return true;
    } catch {
      return false;
    }
  };

  // A pid past the PID-reuse ceiling is no longer trusted to be the worker: record, never signal.
  const trusted = isSignalablePid(pid)
    && !isPastLiveCeiling(marker, { now: Date.now(), liveCeilingMs: PENDING_PLAN_LIVE_CEILING_MS });
  if (!trusted) {
    report.pidTrusted = false;
    report.goneAfter = null;
  } else if (!isAlive(pid)) {
    report.goneAfter = true;
  } else {
    report.foundAlive = true;
    // (a) Recorded BEFORE any signal: once the worker exits its children are reparented.
    // Each one's start time is recorded with it, so a reused pid is never mistaken for it later.
    const descendants = listDescendantPids(pid, listProcesses ? { listProcesses } : {}).filter(isSignalablePid);
    report.descendants.recorded = descendants.length;
    const startsBefore = descendants.length > 0 ? readStartTimes(listProcessStarts, descendants) : new Map();
    // (b) SIGTERM to the worker pid only.
    if (send(pid, "SIGTERM")) report.signalsSent.push("SIGTERM");
    // (c) Bounded wait on timers: the event loop keeps serving (and reaping) meanwhile.
    let waited = 0;
    while (waited < termWaitMs && isAlive(pid)) {
      const step = Math.min(PLAN_WORKER_POLL_MS, termWaitMs - waited);
      await sleep(step);
      waited += step;
    }
    // (d) SIGKILL the worker only if it outlived the wait.
    let workerKilled = false;
    if (isAlive(pid)) {
      workerKilled = send(pid, "SIGKILL");
      if (workerKilled) report.signalsSent.push("SIGKILL");
    }
    // (e) Each recorded descendant still alive, whether or not the worker exited, is SIGKILLed
    // only when its start time now equals the recorded one (identity confirmed).
    const killedDescendants = [];
    const aliveDescendants = descendants.filter((d) => isAlive(d));
    if (aliveDescendants.length > 0) {
      const startsNow = readStartTimes(listProcessStarts, aliveDescendants);
      for (const d of aliveDescendants) {
        const before = startsBefore.get(d) ?? null;
        const now = startsNow.get(d) ?? null;
        if (before === null || now === null || before !== now) continue;
        if (send(d, "SIGKILL")) killedDescendants.push(d);
      }
    }
    report.descendants.killed = killedDescendants.length;
    // (f) One bounded confirm poll on every pid that received a SIGKILL: kill(pid, 0) still
    // succeeds on a process being torn down or not yet reaped, so the outcome is observed later.
    if (workerKilled || killedDescendants.length > 0) {
      const stillDying = () => (workerKilled && isAlive(pid)) || killedDescendants.some((d) => isAlive(d));
      let confirmWaited = 0;
      while (confirmWaited < PLAN_WORKER_KILL_CONFIRM_MS && stillDying()) {
        await sleep(PLAN_WORKER_POLL_MS);
        confirmWaited += PLAN_WORKER_POLL_MS;
      }
    }
    report.descendants.survivingAfter = descendants.filter((d) => isAlive(d));
    report.goneAfter = !isAlive(pid);
  }

  // Written after the wait, so it is the run's final record; ownership-checked by runId.
  // Exception: a plan that SUCCEEDED during the wait (the worker wrote its own owned done record
  // with ok: true) is kept, never overwritten. A done record with ok: false is the interrupted
  // call's own failure and is replaced by session_ended.
  const after = readPendingPlanMarkerFile(markerPath);
  if (after && after.runId === marker.runId && after.done === true && after.ok === true) {
    report.markerUpdate = "kept_success";
    return report;
  }
  try {
    const written = writeOwnedPendingPlanMarkerUpdate(markerPath, marker.runId, buildSessionEndedMarkerUpdate({
      pid: pid ?? null,
      foundAlive: report.foundAlive,
      // null when the worker was never observed; true only with no recorded descendant alive after.
      goneAfter: report.goneAfter === null ? null : report.goneAfter === true && report.descendants.survivingAfter.length === 0,
      signalsSent: report.signalsSent,
    }));
    report.markerUpdate = written.outcome;
  } catch (err) {
    report.markerUpdate = "error";
    report.markerError = err?.message ?? String(err);
  }
  return report;
}

/** Tool name as it appears in the MCP tool list */
export const TOOL_NAME = "rks_governor_end";

/** Tool description for MCP discovery */
export const TOOL_DESCRIPTION = "End your own Governor session. Call it as the LAST MCP call of every Governor chain, on every return path. Idempotent: a token that is no longer live returns ok: true, ended: false. Refuses (end_blocked) while the session has guardrails disabled or a pending stash.";

/**
 * JSON Schema for tool input. The tool is UNPROTECTED (so a not-live token reaches the handler),
 * and server.mjs injects _governorToken only into protected schemas, so it is declared here (D16).
 */
export const INPUT_SCHEMA = {
  type: "object",
  properties: {
    projectId: {
      type: "string",
      description: "Project identifier from registry",
    },
    _governorToken: {
      type: "string",
      description: "Your own Governor session token, as returned by rks_governor_init",
    },
  },
  required: ["projectId"],
};

/**
 * @param {{ projectId: string }} input - Validated input
 * @param {string | undefined} token - ctx.governorToken
 * @param {{ killImpl?: Function, isAlive?: Function, sleep?: Function, listProcesses?: Function, listProcessStarts?: Function, termWaitMs?: number }} [seams]
 *   test seams for the plan-run cancellation; production passes none.
 */
export async function handleGovernorEnd(input, token, seams = {}) {
  if (!token || typeof token !== "string") {
    return { ok: false, reason: "token_required", message: "rks_governor_end needs your _governorToken." };
  }
  // validateToken rehydrates a session persisted on disk (MCP restart) before the lookup.
  const session = validateToken(token) ? getSession(token) : null;
  if (!session) {
    return { ok: true, ended: false, reason: "session_not_live", message: "No live session for this token; nothing to end." };
  }
  if (session.projectId !== input.projectId) {
    return { ok: false, reason: "project_mismatch", message: `Session belongs to ${session.projectId}, not ${input.projectId}. Nothing was ended.` };
  }
  const blockedBy = [];
  if (session.guardrailsDisabled) blockedBy.push("guardrailsDisabled");
  if (session.pendingStash) blockedBy.push("pendingStash");
  if (blockedBy.length > 0) {
    const stashBlocked = blockedBy.includes("pendingStash");
    const stashHint = stashBlocked
      ? ` To unblock the pending stash: call rks_stash with action "pop" (restores the stashed changes and clears pendingStash), then call rks_governor_end again; that end releases the project lease. A failed or conflicting pop leaves pendingStash set: resolve the conflict and pop again, or call rks_stash with action "drop" to discard the stash, then call rks_governor_end again.`
      : "";
    return { ok: false, reason: "end_blocked", blockedBy, flowType: session.flowType, state: session.state, ...(stashBlocked ? { unblock: [{ ...PENDING_STASH_UNBLOCK }] } : {}), message: `Session NOT ended: ending it would act on ${blockedBy.join(" and ")}.${stashHint}` };
  }
  const { flowType, state } = session;
  // backlog.fix.governor-end-cancels-session-plan-worker: stop this session's own in-flight plan
  // run while the session (and its lease) is still held. Never throws.
  let planRun;
  try {
    planRun = await cancelOwnedPlanRun(session, token, seams ?? {});
  } catch (err) {
    planRun = { owned: false, error: err?.message ?? String(err) };
  }
  // Carrier (backlog.feat.project-lease-actor-attribution §4a): endSession returns releaseLease's result, or null.
  const lease = endSession(token);
  // Observed, not assumed: the session must actually be gone (D20).
  if (getSession(token) !== null) {
    return { ok: false, ended: false, reason: "end_not_observed", flowType, state, planRun };
  }
  // Only ended: true carries lease; end_not_observed above and every pre-end outcome carry none (§4a).
  return { ok: true, ended: true, flowType, state, lease, planRun };
}
