/**
 * Plan-worker completion marker.
 *
 * EXTRACTED ON PURPOSE. `bin/plan-worker.mjs` cannot be imported by a test — it runs
 * argv-driven code at module top level and calls process.exit(). The only prior coverage
 * was a hand-written SIMULATION in a spec file that no vitest tier collects, and that
 * simulation had already drifted from the code it claimed to mirror (its own header cited
 * "plan-worker.mjs lines 105-118" for code that had moved to :122-137). A re-implementation
 * that drifts silently is worse than no test: it stays green while the real path breaks.
 *
 * The worker now calls THIS, and the test imports THIS.
 */

import fs from "node:fs";

/**
 * Build the pending-plan marker the server writes at launch. Pure (no fs) so a test can
 * import it. `workerLogPath` is persisted (null when absent) so rks_plan_review can relay
 * it on a worker failure — the worker's update spreads the on-disk marker and never re-adds it.
 */
export function buildPendingPlanMarker({ planKey, projectId, problemId, startedAt, pid, workerLogPath = null, runId = null, sessionRef = null } = {}) {
  return { planKey, projectId, problemId, startedAt, pid: pid || process.pid, workerLogPath: workerLogPath ?? null, runId: runId ?? null, sessionRef: sessionRef ?? null };
}

// ── Owning session (backlog.fix.governor-end-cancels-session-plan-worker) ─────────────
// `sessionRef` is sessionRefFromToken(token) of the Governor session that ran rks_plan: a
// one-way digest, never the token itself, so the marker cannot be used to act as that session.
// rks_governor_end uses it to find, stop and record the ending session's own in-flight run.

/** Failure class stamped on a run ended by rks_governor_end. */
export const SESSION_ENDED_FAILURE_CLASS = "session_ended";

/**
 * Pure: true only when `marker` is an object whose sessionRef is a non-empty string equal to
 * `sessionRef`. A marker with no recorded session (legacy, or written outside a session) is
 * owned by no session.
 */
export function isPendingPlanMarkerOwnedBySession(marker, sessionRef) {
  if (!marker || typeof marker !== "object") return false;
  if (typeof sessionRef !== "string" || sessionRef.length === 0) return false;
  if (typeof marker.sessionRef !== "string" || marker.sessionRef.length === 0) return false;
  return marker.sessionRef === sessionRef;
}

/**
 * Pure: the marker update rks_governor_end writes (through writeOwnedPendingPlanMarkerUpdate)
 * for a run whose Governor session ended. `terminated` is the observation that the worker was
 * gone afterwards, not an assumption: null when goneAfter is null (the worker pid was not trusted,
 * so never observed), and false means "not observed gone", not "observed running".
 */
export function buildSessionEndedMarkerUpdate({ pid = null, foundAlive = false, goneAfter = false, signalsSent = [], now = Date.now() } = {}) {
  return {
    done: true,
    ok: false,
    failureClass: SESSION_ENDED_FAILURE_CLASS,
    error: "The Governor session that started this plan run ended (rks_governor_end) before the run finished.",
    pid,
    terminated: goneAfter === null ? null : goneAfter === true,
    workerFoundAlive: foundAlive === true,
    signalsSent: Array.isArray(signalsSent) ? [...signalsSent] : [],
    completedAt: now,
  };
}

// ── Run ownership (backlog.fix.plan-worker-run-isolation) ─────────────
// There is one pending-plan marker per project. `runId` is minted per rks_plan call, so two
// runs of the same story (same planKey) are distinguishable. Every writer of a done record
// goes through writeOwnedPendingPlanMarkerUpdate, which writes only to its own run's marker and
// stamps `resultRunId`; rks_plan_review consumes a done result only when isOwnedDoneResult.

/** Pure: true only when `marker` is an object whose runId is a non-empty string equal to `runId`. */
export function isPendingPlanMarkerOwnedBy(marker, runId) {
  if (!marker || typeof marker !== "object") return false;
  if (typeof marker.runId !== "string" || marker.runId.length === 0) return false;
  return marker.runId === runId;
}

/**
 * Pure: apply `updates` to `marker` only when `runId` owns it.
 * @returns {{ owned: boolean, markerRunId: string|null, next: object|null }}
 */
export function applyOwnedMarkerUpdate(marker, runId, updates) {
  const owned = isPendingPlanMarkerOwnedBy(marker, runId);
  const markerRunId = marker && typeof marker === "object" && typeof marker.runId === "string" ? marker.runId : null;
  return { owned, markerRunId, next: owned ? { ...marker, ...updates, resultRunId: runId } : null };
}

/**
 * Read the marker file, apply the update only when `runId` owns it, and write only then.
 * Never creates a marker. Returns the observed outcome:
 *   written    — the marker was this run's; the update (stamped resultRunId) was written
 *   superseded — the marker belongs to another run (or carries no run identity); file untouched
 *   no_marker  — there is no marker file; nothing written
 * @returns {{ outcome: 'written'|'superseded'|'no_marker', runId: string|null, markerRunId: string|null }}
 */
export function writeOwnedPendingPlanMarkerUpdate(markerPath, runId, updates, { readFileSync, writeFileSync } = fs) {
  let raw;
  try {
    raw = readFileSync(markerPath, "utf8");
  } catch (err) {
    if (err?.code === "ENOENT") return { outcome: "no_marker", runId: runId ?? null, markerRunId: null };
    throw err;
  }
  const marker = JSON.parse(raw);
  const { owned, markerRunId, next } = applyOwnedMarkerUpdate(marker, runId, updates);
  if (!owned) return { outcome: "superseded", runId: runId ?? null, markerRunId };
  writeFileSync(markerPath, JSON.stringify(next, null, 2));
  return { outcome: "written", runId, markerRunId };
}

// ── In-flight progress (backlog.fix.planner-llm-call-progress-and-timeout-evidence.heartbeat-and-timeout-state)
// The plan worker installs a progress sink that, once per planner LLM heartbeat beat, writes
// `progress: { stdoutBytes, lastOutputAt, at }` to its own run's marker. A progress write carries
// no `done`, so it is never mistaken for a result.

/**
 * A progress sink bound to one marker and run. Each call writes the beat's progress through
 * writeOwnedPendingPlanMarkerUpdate and returns its observed { outcome } (written, superseded or
 * no_marker); it never throws (a failed read or write returns outcome 'error').
 */
export function createMarkerProgressSink({ markerPath, runId } = {}, fsImpl = fs) {
  return (progress = {}) => {
    try {
      const update = {
        progress: {
          stdoutBytes: Number.isFinite(progress?.stdoutBytes) ? progress.stdoutBytes : 0,
          lastOutputAt: Number.isFinite(progress?.lastOutputAt) ? progress.lastOutputAt : null,
          at: Number.isFinite(progress?.at) ? progress.at : Date.now(),
        },
      };
      const { outcome } = writeOwnedPendingPlanMarkerUpdate(markerPath, runId, update, fsImpl);
      return { outcome };
    } catch (err) {
      return { outcome: "error", error: err?.message || String(err) };
    }
  };
}

/**
 * Pure: the latest progress observation on a marker, for rks_plan_review's planning response.
 * `now` is a number or a clock function. With no progress, nulls and a progressNote.
 */
export function buildPlanningProgress(marker, { now = Date.now } = {}) {
  const at = typeof now === "function" ? now() : now;
  const progress = marker && typeof marker === "object" ? marker.progress : null;
  if (!progress || typeof progress !== "object") {
    return { msSinceLastOutput: null, stdoutBytes: null, progressNote: "no progress observation available" };
  }
  const stdoutBytes = Number.isFinite(progress.stdoutBytes) ? progress.stdoutBytes : null;
  if (!Number.isFinite(progress.lastOutputAt)) {
    return {
      msSinceLastOutput: null,
      stdoutBytes,
      progressNote: "the claude child has produced no output yet",
      ...(Number.isFinite(progress.at) ? { progressAt: progress.at } : {}),
    };
  }
  return {
    msSinceLastOutput: Number.isFinite(at) ? Math.max(0, at - progress.lastOutputAt) : null,
    stdoutBytes,
    ...(Number.isFinite(progress.at) ? { progressAt: progress.at } : {}),
  };
}

/** Pure: a done result written through the ownership-checked helper for the marker's own run. */
export function isOwnedDoneResult(marker) {
  if (!marker || typeof marker !== "object" || marker.done !== true) return false;
  if (typeof marker.runId !== "string" || marker.runId.length === 0) return false;
  return marker.resultRunId === marker.runId;
}

/**
 * PID-reuse ceiling for a pending-plan marker. Past this age a recorded worker pid is no
 * longer trusted to be the plan worker, so rks_plan_review never reports "planning" for it.
 */
export const PENDING_PLAN_LIVE_CEILING_MS = 60 * 60 * 1000;

/**
 * Read-time expiry. Pure: clock injected. Only a legacy not-done marker with no pid expires
 * by age; done and pid-bearing markers are kept for rks_plan_review to judge.
 * @returns {'keep'|'expire'}
 */
export function decidePendingPlanMarker(marker, { now, maxAgeMs }) {
  if (marker?.done === true) return "keep";
  if (marker?.pid) return "keep";
  return now - marker.startedAt > maxAgeMs ? "expire" : "keep";
}

/** SSOT for the PID-reuse ceiling: true when a pid-bearing marker is at or past the ceiling. Pure. */
export function isPastLiveCeiling(marker, { now, liveCeilingMs }) {
  return Boolean(marker?.pid) && now - marker.startedAt >= liveCeilingMs;
}

/**
 * Worker liveness with the PID-reuse ceiling. Pure: clock and probe injected. The probe is not
 * called when there is no pid or the marker is at or past the ceiling.
 */
export function isPendingPlanWorkerLive(marker, { now, isAlive, liveCeilingMs }) {
  if (!marker?.pid) return false;
  if (isPastLiveCeiling(marker, { now, liveCeilingMs })) return false;
  return isAlive(marker.pid) === true;
}

/** Story attribution: a review naming a problemId only consumes that story's marker. */
export function pendingPlanMarkerAppliesTo(marker, { projectId, problemId } = {}) {
  if (!marker || marker.projectId !== projectId) return false;
  if (typeof problemId === "string" && problemId.length > 0) return marker.problemId === problemId;
  return true;
}

/** Fields copied from a structured failure so plan_review can relay them to the Governor. */
const FAILURE_FIELDS = [
  "error",
  "errors",
  "issues",
  "warnings",
  "hint",
  "workflow",
  "status",
  "reason",
  "suggestions",
  // What the planner observed when it gave up. Without these, plan_review could say THAT a
  // plan failed but never WHICH target was uncovered or which steps were dropped — the only
  // record was the worker log. `message` is deliberately absent: it would collide with
  // plan_review's own message, which is rebuilt from these fields.
  "uncoveredTargets",
  "droppedSteps",
  "rejectionReasons",
  "noteSteps",
  "uncoveredCreateTargets",
  "refinable",
  // A class the planner stamped is authoritative (classifyMarkerFailure returns it
  // verbatim); dropping it here made plan_review re-derive, e.g. structural → output_invalid.
  "failureClass",
  // The authoring cause (backlog.fix.reviewer-anchor-only-targets-get-no-llm-pass): the LLM
  // stage's status and error, under distinct top-level keys — `error` is not reused.
  "llmStatus",
  "llmError",
  // The claude child's observed state when the planner race timer fired, or the no-spawn path
  // (backlog.fix.planner-llm-call-progress-and-timeout-evidence.heartbeat-and-timeout-state).
  "childSpawned",
  "stdoutBytes",
  "stderrBytes",
  "msSinceLastOutput",
  "lastEventType",
  "stderrTail",
  "elapsedMs",
  "noSpawnPath",
];

/**
 * Build the marker update the worker writes when a plan run finishes.
 *
 * @param {object} res result from runPlanTool
 * @param {{now?: number}} [opts]
 * @returns {object} marker update
 */
export function buildMarkerUpdate(res, opts = {}) {
  const markerUpdate = {
    done: true,
    ok: res?.ok !== false,
    completedAt: opts.now ?? Date.now(),
  };

  if (res?.ok === false) {
    for (const field of FAILURE_FIELDS) {
      if (res[field] !== undefined && res[field] !== null) markerUpdate[field] = res[field];
    }
  }

  // Carried on BOTH the success and failure paths. The parent's durability net keys on
  // it to decide whether it still has to land `arch-approved → executing` itself, so it
  // must survive even when the plan itself succeeded.
  if (res?.phaseWrite) markerUpdate.phaseWrite = res.phaseWrite;
  if (res?.problemId) markerUpdate.problemId = res.problemId;

  return markerUpdate;
}
