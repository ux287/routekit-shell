/**
 * LLM timeout default resolution, the timeout fix hint, and relay of a planner timeout to rks_plan_review.
 * Story: backlog.fix.planner-llm-timeout-terminal-and-diagnosable
 *
 * Pure functions and source reads only: no mocks, no network, no LLM, no subprocess.
 */
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveLlmTimeoutMs, DEFAULT_LLM_TIMEOUT_MS } from "../../packages/mcp-rks/src/llm/clients.mjs";
import { subscriptionFixHint } from "../../packages/mcp-rks/src/llm/claude-cli/subscription-status.mjs";
import { processLlmResult } from "../../packages/mcp-rks/src/server/planner-llm.mjs";
import { buildMarkerUpdate } from "../../packages/mcp-rks/src/server/plan-marker.mjs";
import { classifyMarkerFailure, buildPlanReviewFailureResponse } from "../../packages/mcp-rks/src/server/failure-classification.mjs";

const REPO_ROOT = path.resolve(fileURLToPath(new URL("../..", import.meta.url)));
const read = (rel) => fs.readFileSync(path.join(REPO_ROOT, rel), "utf8");
const TIMEOUT_MESSAGE =
  "LLM request timed out after 900000ms (RKS_LLM_TIMEOUT_MS; planner prompt 157200 chars). " +
  "Raise RKS_LLM_TIMEOUT_MS in the rks MCP server env and restart the MCP server, or reduce the story's size.";

describe("resolveLlmTimeoutMs", () => {
  it("returns Number(raw) for a finite positive value", () => {
    expect(resolveLlmTimeoutMs("900000")).toBe(900000);
    expect(resolveLlmTimeoutMs("1200")).toBe(1200);
  });

  it("falls back to 900000 for unset, empty, zero, negative and non-numeric values", () => {
    expect(resolveLlmTimeoutMs(undefined)).toBe(900000);
    expect(resolveLlmTimeoutMs("")).toBe(900000);
    expect(resolveLlmTimeoutMs("0")).toBe(900000);
    expect(resolveLlmTimeoutMs("-5")).toBe(900000);
    expect(resolveLlmTimeoutMs("abc")).toBe(900000);
  });

  it("DEFAULT_LLM_TIMEOUT_MS equals resolveLlmTimeoutMs(process.env.RKS_LLM_TIMEOUT_MS)", () => {
    expect(DEFAULT_LLM_TIMEOUT_MS).toBe(resolveLlmTimeoutMs(process.env.RKS_LLM_TIMEOUT_MS));
  });

  it("clients.mjs no longer carries the stale 5-minute comment", () => {
    expect(read("packages/mcp-rks/src/llm/clients.mjs")).not.toContain("(5 minutes)");
  });
});

describe("subscriptionFixHint for a timeout", () => {
  it("the timeout cause hint names RKS_LLM_TIMEOUT_MS", () => {
    expect(subscriptionFixHint({ cause: "timeout" })).toContain("RKS_LLM_TIMEOUT_MS");
  });

  it("hints for other causes are unchanged", () => {
    expect(subscriptionFixHint({ cause: "rate_limit" })).toBe("wait for the subscription rate limit to reset, then retry");
    expect(subscriptionFixHint({ cause: "busy" })).toBe("retry when the running claude -p calls finish");
    expect(subscriptionFixHint({ cause: "auth" })).toBe("run `claude /login` with a claude.ai subscription account");
    expect(subscriptionFixHint({ cause: "agent_not_supported" })).toBe("retry, or check `claude auth status`");
  });
});

describe("a planner timeout error reaches rks_plan_review", () => {
  it("processLlmResult carries the timeout error into debug.error", () => {
    const processed = processLlmResult({ status: "error", reason: "llm_timeout", error: TIMEOUT_MESSAGE, actions: [], timeoutMs: 900000, promptLength: 157200 });
    expect(processed.status).toBe("error");
    expect(processed.debug.error).toBe(TIMEOUT_MESSAGE);
  });

  it("a worker-finished failure marker relays the timeout message in the plan_review response", () => {
    const marker = buildMarkerUpdate(
      { ok: false, status: "refinement_required", reason: "note_only", llmStatus: "error", llmError: TIMEOUT_MESSAGE },
      { now: 1 },
    );
    expect(marker.llmError).toBe(TIMEOUT_MESSAGE);
    const response = buildPlanReviewFailureResponse(marker, 5, classifyMarkerFailure(marker));
    expect(response.llmError).toBe(TIMEOUT_MESSAGE);
    expect(JSON.stringify(response)).toContain("RKS_LLM_TIMEOUT_MS");
  });
});

describe("operator message for a planner timeout", () => {
  it("classifyMarkerFailure relays the llmError for reason llm_timeout and does not advise anchors", () => {
    const marker = { status: "refinement_required", reason: "llm_timeout", llmStatus: "error", llmError: TIMEOUT_MESSAGE };
    const classified = classifyMarkerFailure(marker);
    expect(classified.failureClass).toBe("output_invalid");
    expect(classified.message).toContain(TIMEOUT_MESSAGE);
    expect(classified.message).not.toContain("@@SEARCH");
  });

  it("messages for note_only, coverage_gap, dropped_work and an unknown reason are unchanged", () => {
    const msg = (fields) => classifyMarkerFailure({ status: "refinement_required", ...fields }).message;
    expect(msg({ reason: "note_only" })).toBe(
      "The generated plan had no executable steps — refine the story (add @@SEARCH/@@REPLACE blocks or clearer targets) and re-plan.",
    );
    expect(msg({ reason: "coverage_gap", uncoveredTargets: ["src/a.mjs"] })).toBe(
      "The plan had executable steps, but 1 target file(s) got none: src/a.mjs. Add an @@SEARCH/@@REPLACE anchor or an authorable block for each, then re-plan.",
    );
    expect(msg({ reason: "dropped_work", droppedSteps: [{ label: "step a", reason: "invalid" }] })).toBe(
      "Generated steps were dropped from the plan and would not run: step a (invalid). Refine the story so those steps apply cleanly, then re-plan.",
    );
    expect(msg({ reason: "mystery" })).toBe(
      "The generated plan was rejected (reason: mystery). Refine the story (clearer targets or @@SEARCH/@@REPLACE blocks) and re-plan; see the worker log (workerLogPath) for details.",
    );
  });
});

describe("fetch-raw timeout comment", () => {
  it("the DEFAULT_FETCH_TIMEOUT_MS comment no longer states 300000", () => {
    const line = read("packages/mcp-rks/src/agents/fetch-raw.mjs")
      .split("\n")
      .find((l) => l.includes("export const DEFAULT_FETCH_TIMEOUT_MS"));
    expect(line).toBeDefined();
    expect(line).not.toContain("300000");
  });
});
