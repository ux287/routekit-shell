/**
 * Planner LLM timeout: the race aborts the backend call, the outcome is terminal and diagnosable.
 * Story: backlog.fix.planner-llm-timeout-terminal-and-diagnosable
 *
 * No network, no LLM, no subprocess: loadEnv and resolveBackend are stubbed, and
 * DEFAULT_LLM_TIMEOUT_MS is overridden to 50 ms and the race is driven with vi fake timers, so no test
 * waits on a real clock (backlog.fix.planner-timeout-timer-hygiene).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const h = vi.hoisted(() => ({ complete: vi.fn() }));

vi.mock("../../packages/mcp-rks/src/llm/clients.mjs", async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    DEFAULT_LLM_TIMEOUT_MS: 50,
    loadEnv: () => ({ provider: "anthropic", model: "claude-fixture", anthropicKey: "fixture-key", openaiKey: null }),
  };
});

vi.mock("../../packages/mcp-rks/src/llm/backend.mjs", async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, resolveBackend: () => ({ id: "anthropic", complete: (args) => h.complete(args) }) };
});

import { runLlmPlanner } from "../../packages/mcp-rks/src/llm/planner.mjs";

const TIMEOUT_MS = 50;
const REQUIREMENTS = ["## Problem", "", "Fixture.", "", "## Acceptance Criteria", "", "- [ ] x", ""].join("\n");
const savedSkip = process.env.RKS_SKIP_LLM;
const savedMode = process.env.RKS_PLANNER_MODE;
let root;

const replayFile = () => path.join(root, ".rks", "runs", "fixture", "llm-output.json");

/** A backend call that never settles on its own; it rejects only when its signal aborts. */
function hangUntilAborted(args) {
  return new Promise((_, reject) => {
    args.signal.addEventListener("abort", () => {
      const err = new Error("aborted by planner");
      err.name = "AbortError";
      reject(err);
    });
  });
}

/**
 * Run startPlan() under fake timers: advance the fake clock in TIMEOUT_MS steps (bounded) until the
 * plan settles, so a hanging backend loses the race with no real-time wait. advanceTimersByTimeAsync
 * also yields a real macrotask turn between steps.
 */
async function plan() {
  let settled = false;
  const pending = startPlan().finally(() => { settled = true; });
  for (let step = 0; step < 10 && !settled; step++) await vi.advanceTimersByTimeAsync(TIMEOUT_MS);
  return pending;
}

/** The raw planner call, with no clock movement. */
function startPlan() {
  return runLlmPlanner({
    requirements: REQUIREMENTS,
    fullRequirements: REQUIREMENTS,
    context: "",
    editableTargets: [{ path: "src/a.mjs", summary: "existing", content: "export const a = 1;\n" }],
    runFolder: path.join(root, ".rks", "runs", "fixture"),
    useReplay: false,
    llmContext: { projectId: "fixture", problemId: "backlog.test-story" },
  });
}

beforeEach(() => {
  delete process.env.RKS_SKIP_LLM;
  delete process.env.RKS_PLANNER_MODE;
  h.complete.mockReset();
  vi.useFakeTimers();
  root = fs.mkdtempSync(path.join(os.tmpdir(), "rks-planner-timeout-"));
  fs.mkdirSync(path.join(root, "src"), { recursive: true });
  fs.writeFileSync(path.join(root, "src", "a.mjs"), "export const a = 1;\n");
  fs.mkdirSync(path.join(root, ".rks", "runs", "fixture"), { recursive: true });
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  if (savedSkip === undefined) delete process.env.RKS_SKIP_LLM;
  else process.env.RKS_SKIP_LLM = savedSkip;
  if (savedMode === undefined) delete process.env.RKS_PLANNER_MODE;
  else process.env.RKS_PLANNER_MODE = savedMode;
  try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ }
});

describe("planner LLM timeout — abort and terminal outcome", () => {
  it("aborts the backend signal when the race times out, before runLlmPlanner returns", async () => {
    h.complete.mockImplementation(hangUntilAborted);
    await plan();
    const signal = h.complete.mock.calls[0][0].signal;
    expect(signal).toBeInstanceOf(AbortSignal);
    expect(signal.aborted).toBe(true);
  });

  it("a late rejection of the abandoned backend promise is not unhandled", async () => {
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    try {
      h.complete.mockImplementation(hangUntilAborted);
      await plan();
      // Flush on the fake clock: advanceTimersByTimeAsync yields a real macrotask turn, so a late
      // rejection of the abandoned backend promise would surface as unhandledRejection here.
      await vi.advanceTimersByTimeAsync(TIMEOUT_MS);
      expect(h.complete.mock.calls[0][0].signal.aborted).toBe(true);
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off("unhandledRejection", unhandled);
    }
  });

  it("the timeout outcome carries status error, reason llm_timeout, timeoutMs and promptLength", async () => {
    h.complete.mockImplementation(hangUntilAborted);
    const result = await plan();
    expect(result.status).toBe("error");
    expect(result.reason).toBe("llm_timeout");
    expect(result.actions).toEqual([]);
    expect(result.timeoutMs).toBe(TIMEOUT_MS);
    expect(typeof result.promptLength).toBe("number");
    expect(result.promptLength).toBe(h.complete.mock.calls[0][0].prompt.length);
  });

  it("the timeout error names RKS_LLM_TIMEOUT_MS, the limit in ms and the prompt length in chars", async () => {
    h.complete.mockImplementation(hangUntilAborted);
    const result = await plan();
    const promptLength = h.complete.mock.calls[0][0].prompt.length;
    expect(result.error).toContain("RKS_LLM_TIMEOUT_MS");
    expect(result.error).toContain(`${TIMEOUT_MS}ms`);
    expect(result.error).toContain(String(promptLength));
    // server/planner.mjs keys its existing timeout hint and refinement suggestion on this substring.
    expect(result.error).toContain("timed out");
  });
});

describe("planner LLM timeout — no repair or refinement retry", () => {
  it("a timed-out first call makes exactly one backend.complete call and returns reason llm_timeout", async () => {
    h.complete.mockImplementation(hangUntilAborted);
    const result = await plan();
    expect(h.complete).toHaveBeenCalledTimes(1);
    expect(result.reason).toBe("llm_timeout");
  });

  it("a non-timeout parse failure still triggers exactly one repair call", async () => {
    h.complete.mockResolvedValue({ content: "this is not json", usage: null });
    const result = await plan();
    expect(h.complete).toHaveBeenCalledTimes(2);
    expect(result.reason).not.toBe("llm_timeout");
  });

  it("a repair call that times out returns its own llm_timeout outcome after two backend calls", async () => {
    h.complete
      .mockResolvedValueOnce({ content: "this is not json", usage: null })
      .mockImplementationOnce(hangUntilAborted);
    const result = await plan();
    expect(h.complete).toHaveBeenCalledTimes(2);
    expect(result.reason).toBe("llm_timeout");
    expect(result.error).toContain("RKS_LLM_TIMEOUT_MS");
    expect(result.error).not.toBe("parse failed");
    expect(fs.existsSync(replayFile())).toBe(false);
  });

  it("a timed-out plan writes no llm-output.json replay file", async () => {
    h.complete.mockImplementation(hangUntilAborted);
    const result = await plan();
    expect(result.reason).toBe("llm_timeout");
    expect(fs.existsSync(replayFile())).toBe(false);
  });
});

describe("planner LLM timeout — race timer hygiene", () => {
  it("a rejecting backend leaves no pending race timer and returns status error with the rejection message", async () => {
    h.complete.mockRejectedValue(new Error("backend exploded"));
    const result = await startPlan();
    expect(h.complete).toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    expect(result.status).toBe("error");
    expect(result.error).toContain("backend exploded");
  });

  it("a resolving backend leaves no pending race timer", async () => {
    h.complete.mockResolvedValue({ content: "this is not json", usage: null });
    await startPlan();
    expect(h.complete).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("a timed-out call leaves no pending race timer", async () => {
    h.complete.mockImplementation(hangUntilAborted);
    const result = await plan();
    expect(result.reason).toBe("llm_timeout");
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("planner LLM timeout — multi-concern mode", () => {
  it("a timed-out first concern returns its llm_timeout outcome after one backend call and writes no replay file", async () => {
    process.env.RKS_PLANNER_MODE = "multi_concern";
    h.complete.mockImplementation(hangUntilAborted);
    const result = await plan();
    expect(h.complete).toHaveBeenCalledTimes(1);
    expect(result.status).toBe("error");
    expect(result.reason).toBe("llm_timeout");
    expect(result.error).toContain("RKS_LLM_TIMEOUT_MS");
    expect(fs.existsSync(replayFile())).toBe(false);
  });
});
