/**
 * backlog.fix.planner-llm-call-progress-and-timeout-evidence.heartbeat-and-timeout-state
 * End to end through runPlanTool: a reviewer-mode supplement call that hangs. The real runLlmPlanner
 * runs against a mocked backend whose complete() reports a spawned-child observation and then never
 * settles until the planner's race timer (DEFAULT_LLM_TIMEOUT_MS mocked to 50 ms) aborts it. The
 * observed state must cross processLlmResult, the supplement merge, buildLlmTimeoutFailure, the
 * worker-log line and plan.failed, and survive buildMarkerUpdate, which the plan worker applies to
 * runPlanTool's result. Real timers; no network, no LLM, no subprocess, no Linux-only facility.
 * Its own file because vi.mock of clients.mjs and backend.mjs is file-wide, and runLlmPlanner is
 * NOT mocked here (planner-llm-timeout-server.test.mjs mocks it).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const h = vi.hoisted(() => ({ root: null, targetCtx: null, emit: vi.fn(), complete: vi.fn(), planReady: vi.fn() }));

// backlog.fix.plan-exec-checks-no-env-bypass: readiness is met by this mock, never by RKS_SKIP_READINESS.
vi.mock("../../packages/mcp-rks/src/server/plan-ready.mjs", async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, runPlanReadyTool: (...args) => h.planReady(...args) };
});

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

vi.mock("../../packages/mcp-rks/src/llm/reviewer.mjs", async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, isImplementationReady: vi.fn(), runReviewerMode: vi.fn() };
});

// Replaces @routekit/rag/tools with stubs of runRagEmbed, getLastEmbedTime and ensureRagIndex.
// It does not keep importing server/planner.mjs from loading @xenova/transformers, onnxruntime-node
// or @lancedb/lancedb; the unit-tier guard (tests/_helpers/unit-heavy-module-guard.mjs) replaces
// @xenova/transformers and @lancedb/lancedb with throwing stubs.
vi.mock("@routekit/rag/tools", () => ({
  runRagEmbed: vi.fn().mockResolvedValue({ ok: true, addedEmbeddings: 0, removedCount: 0 }),
  getLastEmbedTime: vi.fn().mockResolvedValue(0),
  ensureRagIndex: vi.fn().mockResolvedValue({ ok: true }),
}));

// The real collector, not the suite-wide stub from tests/setup.mjs: this file escapes both globally
// mocked telemetry specifiers (UN-SHADOWED for tests/unit/telemetry-global-mock-triage.test.mjs)
// and records emits by spying on the real collector's emit in beforeEach. The spy replaces emit,
// so nothing is buffered or flushed.
vi.unmock("@routekit/telemetry");
vi.unmock("@routekit/telemetry/collector");

vi.mock("../../packages/mcp-rks/src/server/project.mjs", async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, loadContext: async () => ({ record: { root: h.root }, projectJson: {} }) };
});

vi.mock("../../packages/mcp-rks/src/server/planner-prompts.mjs", async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, readCodemap: () => ({ path: "codemap.fixture.json" }), readAnalysis: () => null };
});

vi.mock("../../packages/mcp-rks/src/server/planner-context.mjs", async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, gatherTargetContext: async () => h.targetCtx };
});

import { isImplementationReady, runReviewerMode } from "../../packages/mcp-rks/src/llm/reviewer.mjs";
import { runPlanTool } from "../../packages/mcp-rks/src/server/planner.mjs";
import { buildMarkerUpdate } from "../../packages/mcp-rks/src/server/plan-marker.mjs";
import { getTelemetryCollector } from "@routekit/telemetry";

const CREATE_TARGET = "src/new-module.mjs";
const EDIT_TARGET = "src/a.mjs";
const NOW = 1_800_000_000_000;
const OBSERVED = { childSpawned: true, stdoutBytes: 42, stderrBytes: 7, lastEventType: "system", stderrTail: "warming up" };
const ENV_KEYS = ["RKS_SKIP_PREFLIGHT", "RKS_SKIP_READINESS", "RKS_SKIP_PHASE_CHECK", "RKS_SKIP_LLM", "RKS_SKIP_REVIEWER_MODE", "RKS_PLANNER_MODE", "RKS_LLM_HEARTBEAT_MS"];
const savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
let errSpy;
let emitSpy;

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

const reviewerNoEdits = () => ({
  status: "no_explicit_edits",
  actions: [],
  error: "Story has no extractable SEARCH/REPLACE blocks",
  validation: { editsExtracted: 0 },
  meta: { elapsedMs: 5 },
});

/** The target context runPlanTool would have gathered; edit targets carry liveContent (existing files). */
function targetCtx({ createFiles = [], editTargets = [] } = {}) {
  return {
    problemNote: { content: "", path: null },
    planningText: "## Problem\n\nFixture story.\n",
    planningSource: "fixture",
    planSummary: "Fixture story",
    ragContext: { notes: [], code: [], kg: [] },
    pkgScripts: {},
    frontmatterTargets: [...createFiles, ...editTargets],
    frontmatterCreateFiles: createFiles,
    editableTargetPaths: editTargets,
    resolvedTargets: [],
    enhancedEditableTargets: editTargets.map((p) => ({
      path: p, summary: "existing", content: "export const a = 1;\n", liveContent: "export const a = 1;\n",
    })),
    automatedSteps: [],
    storyMeta: {},
    targetFilesFormat: "object",
  };
}

const plan = () => runPlanTool({ projectId: "fixture-project", problemId: "backlog.fixture.supplement-hang", autoEmbed: false }, { checkRepoState: false });

const logLines = () => errSpy.mock.calls.map((c) => c.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" "));

beforeEach(() => {
  vi.clearAllMocks();
  for (const k of ENV_KEYS) delete process.env[k];
  h.planReady.mockResolvedValue({ ready: true, issues: [], warnings: [] });
  h.root = fs.mkdtempSync(path.join(os.tmpdir(), "rks-supplement-hang-"));
  fs.mkdirSync(path.join(h.root, "src"), { recursive: true });
  // runPlanTool runs the real guard check on notes/<problemId>.md before planning
  // (backlog.fix.planner-tests-fixture-story-note-for-guard-check). h.root is a child project.
  fs.mkdirSync(path.join(h.root, "notes"), { recursive: true });
  fs.writeFileSync(path.join(h.root, "notes", "backlog.fixture.supplement-hang.md"), `---\nid: "backlog.fixture.supplement-hang"\ntitle: "Supplement hang fixture story"\nphase: "arch-approved"\ntargetFiles:\n  - path: "${EDIT_TARGET}"\n    op: "edit"\n---\n\n## Problem\n\nFixture story.\n`);
  fs.writeFileSync(path.join(h.root, EDIT_TARGET), "export const a = 1;\n");
  h.targetCtx = null;
  isImplementationReady.mockReturnValue(true);
  runReviewerMode.mockResolvedValue(reviewerNoEdits());
  h.complete.mockImplementation((args) => {
    args.onObservation({ ...OBSERVED, lastOutputAt: Date.now() });
    return hangUntilAborted(args);
  });
  errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  emitSpy = vi.spyOn(getTelemetryCollector(), "emit").mockImplementation((...args) => h.emit(...args));
});

afterEach(() => {
  errSpy.mockRestore();
  emitSpy.mockRestore();
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  try { fs.rmSync(h.root, { recursive: true, force: true }); } catch { /* ignore */ }
});

/** The llm_timeout failure runPlanTool returned carries the observed state into every sink the user reads. */
function expectObservedStateDelivered(result) {
  expect(runReviewerMode).toHaveBeenCalledTimes(1);
  expect(h.complete).toHaveBeenCalledTimes(1);
  expect(result).toMatchObject({ ok: false, reason: "llm_timeout", ...OBSERVED, stderrTail: expect.stringContaining("warming up") });
  expect(typeof result.elapsedMs).toBe("number");
  expect(result.elapsedMs).toBeGreaterThan(0);
  expect(typeof result.msSinceLastOutput).toBe("number");

  // What the plan worker writes to the marker that rks_plan_review reads.
  const update = buildMarkerUpdate(result, { now: NOW });
  expect(update).toMatchObject({
    done: true, ok: false, reason: "llm_timeout",
    childSpawned: true, stdoutBytes: 42, stderrBytes: 7, lastEventType: "system", elapsedMs: result.elapsedMs,
  });
  expect(update.stderrTail).toContain("warming up");

  // The plan.failed event carries the same values as the result.
  const failed = h.emit.mock.calls.filter((c) => c[0] === "plan.failed");
  expect(failed).toHaveLength(1);
  expect(failed[0][2]).toMatchObject({
    reason: "llm_timeout", childSpawned: true, stdoutBytes: 42, lastEventType: "system", elapsedMs: result.elapsedMs,
  });

  // The worker-log line carries them too.
  const line = logLines().find((l) => l.includes("[rks.plan] LLM timeout:"));
  expect(line).toBeDefined();
  expect(line).toContain('"stdoutBytes":42');
  expect(line).toContain('"lastEventType":"system"');
  expect(line).toContain('"childSpawned":true');
}

describe("runPlanTool runs the real guard check (supplement fixture)", () => {
  it("a story whose note is absent is refused with guard_check_failed and the backend is never called", async () => {
    // backlog.fix.planner-tests-fixture-story-note-for-guard-check: the guard is not loosened. With the fixture
    // note removed, the real checkGuardClearance throws ENOENT and runPlanTool refuses before any LLM call.
    fs.rmSync(path.join(h.root, "notes", "backlog.fixture.supplement-hang.md"));
    h.targetCtx = targetCtx({ editTargets: [EDIT_TARGET] });
    const result = await plan();
    expect(result.ok).toBe(false);
    expect(result.status).toBe("guard_refused");
    expect(result.issues).toHaveLength(1);
    expect(result.issues[0].check).toBe("guard_check_failed");
    expect(result.issues[0].blocking).toBe(true);
    expect(runReviewerMode).not.toHaveBeenCalled();
    expect(h.complete).not.toHaveBeenCalled();
  });
});

describe("a hanging reviewer-mode supplement call reaches rks_plan_review with its observed state", () => {
  it("a hanging edit-target supplement ends in an llm_timeout failure whose observed state reaches the log, plan.failed and the marker", async () => {
    h.targetCtx = targetCtx({ editTargets: [EDIT_TARGET] });
    const result = await plan();
    expect(logLines().some((l) => l.includes("uncovered edit target"))).toBe(true);
    expectObservedStateDelivered(result);
  }, 15_000);

  it("a hanging create supplement ends in an llm_timeout failure whose observed state reaches the log, plan.failed and the marker", async () => {
    h.targetCtx = targetCtx({ createFiles: [CREATE_TARGET] });
    const result = await plan();
    expect(logLines().some((l) => l.includes("uncovered create path"))).toBe(true);
    expectObservedStateDelivered(result);
  }, 15_000);
});
