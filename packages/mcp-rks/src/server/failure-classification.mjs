/**
 * Canonical failure classification for plan-worker markers and MCP tool outcomes.
 *
 * Extracted from server.mjs so the unit tier can drive these decisions without
 * importing a 4,700-LOC MCP server module. Both exports are pure functions.
 */

export const TOOL_COMPLETE = "mcp.tool.complete";
export const TOOL_FAILED = "mcp.tool.failed";

/**
 * Decide the audit outcome for a single tool invocation.
 *
 * A tool fails if it threw OR if it returned a payload whose ok field is false.
 * The second arm is the fix: server.mjs flipped its audit flag only inside the
 * catch, so a non-throwing ok:false payload was recorded as a completion and
 * the failure went uncounted.
 */
export function decideToolOutcome({ threw = false, result } = {}) {
  if (threw) return TOOL_FAILED;
  if (result && typeof result === "object" && result.ok === false) return TOOL_FAILED;
  return TOOL_COMPLETE;
}

/**
 * Pull the JSON payload back out of an MCP tool response envelope.
 *
 * Tool handlers return `{ content: [{ type: "text", text: JSON.stringify(result) }] }`,
 * so the `ok` flag `decideToolOutcome` needs is only reachable by re-parsing. Returns
 * null for anything that is not a parseable text envelope — a null result is NOT a
 * failure, it is an absence of evidence, and `decideToolOutcome` treats it as complete.
 */
export function toolPayloadFromResponse(response) {
  const text = response?.content?.[0]?.text;
  if (typeof text !== "string") return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/**
 * Map a plan-worker marker to its canonical failure class and operator message.
 *
 * A marker carrying a stamped failureClass is authoritative and is returned
 * verbatim; only an unstamped marker is re-derived, preserving the
 * output_invalid vs story_unplannable distinction.
 */
export function classifyMarkerFailure(marker = {}) {
  const failureClass =
    marker.failureClass ||
    (marker.status === "refinement_required"
      ? marker.reason === "create_file_complexity"
        ? "story_unplannable"
        : "output_invalid"
      : marker.status === "quality_failed"
        ? "output_invalid"
        : "worker_crashed");

  return { failureClass, message: messageFor(failureClass, marker) };
}

function messageFor(failureClass, marker) {
  if (failureClass === "structural") {
    const targets = Array.isArray(marker.uncoveredCreateTargets)
      ? marker.uncoveredCreateTargets.filter(Boolean)
      : [];
    const listed = targets.length ? targets.join(", ") : "the declared create target(s)";
    return `The planner produced no usable content for ${listed}. Hand-author the file or escalate to a stronger model; refinement will not help.`;
  }
  // These three are server.mjs's existing operator messages, moved across VERBATIM rather
  // than re-worded. The authorable block in the story sketched terser replacements; adopting
  // those would have silently dropped the actionable half of each message ("split it
  // (rks_refine)", "add @@SEARCH/@@REPLACE blocks"). No test pins them — `too complex to plan`
  // and `Plan worker failed` both return zero over `tests`, against a live positive control —
  // so the degradation would have shipped unnoticed. Deviation recorded in Refinement History.
  if (failureClass === "story_unplannable") {
    return "Story is too complex to plan as-is — split it (rks_refine) or reduce acceptance-criteria scope, then re-plan.";
  }
  if (failureClass === "output_invalid") {
    return outputInvalidMessage(marker);
  }
  // backlog.fix.governor-end-cancels-session-plan-worker: the run was stopped because the
  // Governor session that started it ended (rks_governor_end); nothing crashed.
  if (failureClass === "session_ended") {
    const pid = marker.pid ? ` (worker pid ${marker.pid})` : "";
    return `The plan run${pid} was stopped because the Governor session that started it ended (rks_governor_end) before it finished. Start a new Governor session and re-run rks_plan.`;
  }
  return "The plan worker crashed before producing a plan; see error. Re-run rks_plan.";
}

const WORKER_LOG_POINTER = "the detail was not carried on the result — see the worker log (workerLogPath)";

/**
 * output_invalid covers several planner verdicts; the message must describe the one that
 * actually happened. It used to be a fixed "no executable steps" string, which was false for
 * coverage_gap (the plan HAD steps; a target got none) and sent operators chasing the wrong cause.
 * A list the marker lacks is reported as unavailable, never invented.
 */
function outputInvalidMessage(marker = {}) {
  const list = (v) => (Array.isArray(v) ? v.filter(Boolean) : []);
  // The authoring cause (backlog.fix.reviewer-anchor-only-targets-get-no-llm-pass). When the
  // planner recorded why its authoring stage produced nothing, name that cause instead of
  // advising anchors the story may already have.
  const hasCause = typeof marker.llmError === "string" && marker.llmError.length > 0;
  const cause = hasCause
    ? `${marker.llmStatus ? `LLM status ${marker.llmStatus}: ` : ""}${marker.llmError}`
    : "";
  if (marker.reason === "llm_timeout") {
    // backlog.fix.planner-llm-timeout-terminal-and-diagnosable: the story is not at fault, so
    // never advise anchors; relay the planner's actionable timeout message.
    const detail = hasCause ? ` ${marker.llmError}` : ` Raise RKS_LLM_TIMEOUT_MS in the rks MCP server env and restart the MCP server, then re-plan; see the worker log (workerLogPath) for details.`;
    return `The planner's LLM call timed out before producing a plan.${detail}`;
  }
  if (marker.reason === "note_only") {
    if (hasCause) {
      return `The generated plan had no executable steps — the authoring stage reported: ${cause}. Address that cause, then re-plan.`;
    }
    return "The generated plan had no executable steps — refine the story (add @@SEARCH/@@REPLACE blocks or clearer targets) and re-plan.";
  }
  if (marker.reason === "coverage_gap") {
    const targets = list(marker.uncoveredTargets);
    const named = targets.length ? `: ${targets.join(", ")}` : ` (${WORKER_LOG_POINTER})`;
    if (hasCause) {
      return `The plan had executable steps, but ${targets.length || "some"} target file(s) got none${named}. The authoring stage reported: ${cause}. Address that cause, then re-plan.`;
    }
    return `The plan had executable steps, but ${targets.length || "some"} target file(s) got none${named}. Add an @@SEARCH/@@REPLACE anchor or an authorable block for each, then re-plan.`;
  }
  if (marker.reason === "dropped_work") {
    const steps = list(marker.droppedSteps).map((s) =>
      typeof s === "string" ? s : `${s.label || s.title || s.path || "<step>"}${s.reason ? ` (${s.reason})` : ""}`);
    const named = steps.length ? `: ${steps.join("; ")}` : ` (${WORKER_LOG_POINTER})`;
    return `Generated steps were dropped from the plan and would not run${named}. Refine the story so those steps apply cleanly, then re-plan.`;
  }
  const why = marker.reason ? ` (reason: ${marker.reason})` : "";
  return `The generated plan was rejected${why}. Refine the story (clearer targets or @@SEARCH/@@REPLACE blocks) and re-plan; see the worker log (workerLogPath) for details.`;
}

/**
 * The rks_plan_review response for a failed worker. Pure, so it is testable without the
 * handler. `classified` lets the caller pass the result of its own classifyMarkerFailure call.
 */
export function buildPlanReviewFailureResponse(marker = {}, elapsedSeconds, classified = classifyMarkerFailure(marker)) {
  const { failureClass, message } = classified;
  const response = {
    ok: false,
    status: marker.status || "failed",
    failureClass,
    elapsedSeconds,
    // Relayed or null — never a fabricated default that reads like a diagnosis.
    error: marker.error ?? null,
    message: `Plan worker failed (${failureClass}). ${message}`,
    workerLogPath: marker.workerLogPath ?? null,
  };
  for (const field of [
    "reason", "errors", "issues", "warnings", "hint", "workflow", "suggestions",
    "uncoveredTargets", "droppedSteps", "rejectionReasons", "noteSteps", "uncoveredCreateTargets", "refinable",
    "llmStatus", "llmError",
    // The planner LLM call's observed state (or no-spawn path), so the Governor can see why a
    // call hung (backlog.fix.plan-review-relays-llm-observed-state).
    "childSpawned", "stdoutBytes", "stderrBytes", "msSinceLastOutput", "lastEventType", "stderrTail", "elapsedMs", "noSpawnPath",
  ]) {
    if (marker[field] !== undefined && marker[field] !== null) response[field] = marker[field];
  }
  return response;
}
