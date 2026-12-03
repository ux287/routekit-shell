/**
 * Planner LLM timeout at the server layer: the llm_timeout reason survives planner-llm.mjs, runPlanTool
 * treats it as terminal (no note-only retry, no structural misclassification), and the server hints
 * name RKS_LLM_TIMEOUT_MS.
 * Story: backlog.fix.planner-llm-timeout-terminal-and-diagnosable
 *
 * No network, no LLM, no subprocess. runLlmPlanner and the reviewer are vi.fn mocks (importOriginal
 * spreads). The RAG tools chain, the telemetry collector, loadContext, readCodemap/readAnalysis and
 * gatherTargetContext are stubbed, so runPlanTool runs against a temp directory up to its handling of
 * the LLM result. RKS_SKIP_PREFLIGHT, RKS_SKIP_READINESS and RKS_SKIP_PHASE_CHECK keep it off git,
 * plan_ready and the notes directory.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const h = vi.hoisted(() => ({ root: null, targetCtx: null, emit: vi.fn() }));

vi.mock("../../packages/mcp-rks/src/llm/planner.mjs", async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, runLlmPlanner: vi.fn() };
});

vi.mock("../../packages/mcp-rks/src/llm/reviewer.mjs", async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, isImplementationReady: vi.fn(), runReviewerMode: vi.fn() };
});

// Keep importing server/planner.mjs from loading transformers/onnx (see planner-note-step-degeneracy.test.mjs).
vi.mock("@routekit/rag/tools", () => ({
  runRagEmbed: vi.fn().mockResolvedValue({ ok: true, addedEmbeddings: 0, removedCount: 0 }),
  getLastEmbedTime: vi.fn().mockResolvedValue(0),
  ensureRagIndex: vi.fn().mockResolvedValue({ ok: true }),
}));

vi.mock("@routekit/telemetry", async (importOriginal) => {
  const actual = await importOriginal();
  const collector = {
    emit: (...args) => h.emit(...args),
    startCorrelation: () => "corr-fixture",
    endCorrelation: () => {},
    startTimer: () => ({ complete: () => {} }),
  };
  return { ...actual, getTelemetryCollector: () => collector };
});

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

import { runLlmPlanner } from "../../packages/mcp-rks/src/llm/planner.mjs";
import { isImplementationReady, runReviewerMode } from "../../packages/mcp-rks/src/llm/reviewer.mjs";
import {
  processLlmResult,
  orchestrateLlmPlanning,
  supplementUncoveredEditTargets,
} from "../../packages/mcp-rks/src/server/planner-llm.mjs";
import {
  runPlanTool,
  buildLlmTimeoutFailure,
  evaluatePlanGuard,
  buildNoExecutableDescription,
  composePlanSteps,
} from "../../packages/mcp-rks/src/server/planner.mjs";

const TIMEOUT_ERROR =
  "LLM request timed out after 900000ms (RKS_LLM_TIMEOUT_MS; planner prompt 157200 chars). " +
  "Raise RKS_LLM_TIMEOUT_MS in the rks MCP server env and restart the MCP server, or reduce the story size.";
// The pre-change race message: contains "timed out" but not the env var, so the hint text is what is tested.
const LEGACY_TIMEOUT = "LLM request timed out after 50ms";
const CREATE_TARGET = "src/new-module.mjs";
const EDIT_TARGET = "src/a.mjs";
const ENV_KEYS = ["RKS_SKIP_PREFLIGHT", "RKS_SKIP_READINESS", "RKS_SKIP_PHASE_CHECK", "RKS_SKIP_LLM", "RKS_SKIP_REVIEWER_MODE", "RKS_PLANNER_MODE"];
const savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
let errSpy;

const timeoutOutcome = () => ({
  prompt: "fixture planner prompt",
  raw: null,
  planSummary: null,
  actions: [],
  status: "error",
  reason: "llm_timeout",
  error: TIMEOUT_ERROR,
  timeoutMs: 900000,
  promptLength: 157200,
  hasExecutableWithContent: false,
});
const parseFailedOutcome = () => ({
  prompt: "fixture planner prompt",
  raw: "not json",
  planSummary: null,
  actions: [],
  status: "error",
  error: "parse failed",
  hasExecutableWithContent: false,
});
const reviewerNoEdits = () => ({
  status: "no_explicit_edits",
  actions: [],
  error: "Story has no extractable SEARCH/REPLACE blocks",
  validation: { editsExtracted: 0 },
  meta: { elapsedMs: 5 },
});

/** The target context runPlanTool would have gathered for a story with these targets. */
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
    enhancedEditableTargets: editTargets.map((p) => ({ path: p, summary: "existing", content: "export const a = 1;\n" })),
    automatedSteps: [],
    storyMeta: {},
    targetFilesFormat: "object",
  };
}

const plan = () => runPlanTool({ projectId: "fixture-project", problemId: "backlog.fixture.timeout-story", autoEmbed: false });

const orchestrate = (overrides = {}) => orchestrateLlmPlanning({
  planningText: "Fixture story",
  planningSource: "fixture",
  requirementSummary: "summary",
  enhancedEditableTargets: [{ path: EDIT_TARGET, ragSnippets: ["code"] }],
  contextualRefs: [],
  frontmatterTargets: [EDIT_TARGET],
  plannerMode: "full",
  runFolder: h.root,
  projectRoot: h.root,
  slug: "fixture",
  projectId: "fixture-project",
  ...overrides,
});

beforeEach(() => {
  vi.clearAllMocks();
  for (const k of ENV_KEYS) delete process.env[k];
  process.env.RKS_SKIP_PREFLIGHT = "1";
  process.env.RKS_SKIP_READINESS = "1";
  process.env.RKS_SKIP_PHASE_CHECK = "1";
  h.root = fs.mkdtempSync(path.join(os.tmpdir(), "rks-planner-timeout-server-"));
  fs.mkdirSync(path.join(h.root, "src"), { recursive: true });
  fs.writeFileSync(path.join(h.root, EDIT_TARGET), "export const a = 1;\n");
  h.targetCtx = null;
  isImplementationReady.mockReturnValue(false);
  errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  errSpy.mockRestore();
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  try { fs.rmSync(h.root, { recursive: true, force: true }); } catch { /* ignore */ }
});

describe("llm_timeout crosses planner-llm.mjs into the server", () => {
  it("processLlmResult carries reason, timeoutMs and promptLength into debug", () => {
    const { status, debug } = processLlmResult(timeoutOutcome());
    expect(status).toBe("error");
    expect(debug.reason).toBe("llm_timeout");
    expect(debug.timeoutMs).toBe(900000);
    expect(debug.promptLength).toBe(157200);
    expect(debug.error).toBe(TIMEOUT_ERROR);
  });

  it("processLlmResult debug keeps exactly promptPreview, rawPreview and error without those fields", () => {
    const { debug } = processLlmResult(parseFailedOutcome());
    expect(Object.keys(debug).sort()).toEqual(["error", "promptPreview", "rawPreview"]);
    expect(debug.error).toBe("parse failed");
  });

  it("orchestrateLlmPlanning in non-reviewer mode returns llmDebug.reason llm_timeout", async () => {
    runLlmPlanner.mockResolvedValue(timeoutOutcome());
    const result = await orchestrate();
    expect(runLlmPlanner).toHaveBeenCalledTimes(1);
    expect(result.llmStatus).toBe("error");
    expect(result.llmDebug.reason).toBe("llm_timeout");
    expect(result.llmDebug.error).toBe(TIMEOUT_ERROR);
  });
});

describe("reviewer-mode supplements stop on llm_timeout", () => {
  it("a timed-out create supplement is stamped onto the result and the edit supplement is skipped", async () => {
    isImplementationReady.mockReturnValue(true);
    runReviewerMode.mockResolvedValue(reviewerNoEdits());
    runLlmPlanner.mockResolvedValue(timeoutOutcome());
    const result = await orchestrate({
      enhancedEditableTargets: [{ path: EDIT_TARGET, liveContent: "x" }],
      frontmatterTargets: [CREATE_TARGET, EDIT_TARGET],
      uncoveredCreatePaths: [CREATE_TARGET],
    });
    // Without the stop, the edit-target supplement would make a second full-size call.
    expect(runLlmPlanner).toHaveBeenCalledTimes(1);
    expect(runLlmPlanner.mock.calls[0][0].uncoveredCreatePaths).toEqual([CREATE_TARGET]);
    expect(result.llmStatus).toBe("error");
    expect(result.llmDebug.reason).toBe("llm_timeout");
    expect(result.llmDebug.error).toBe(TIMEOUT_ERROR);
  });

  it("supplementUncoveredEditTargets carries a timed-out supplement reason, timeoutMs and promptLength", async () => {
    runLlmPlanner.mockResolvedValue(timeoutOutcome());
    const result = await supplementUncoveredEditTargets({
      llmResult: reviewerNoEdits(),
      enhancedRequirements: "summary",
      planningText: "Fixture story",
      planningSource: "fixture",
      enhancedEditableTargets: [{ path: EDIT_TARGET, liveContent: "x" }],
      contextualRefs: [],
      plannerMode: "full",
      slug: "fixture",
      projectId: "fixture-project",
    });
    expect(runLlmPlanner).toHaveBeenCalledTimes(1);
    expect(result.status).toBe("error");
    expect(result.error).toBe(TIMEOUT_ERROR);
    expect(result.reason).toBe("llm_timeout");
    expect(result.timeoutMs).toBe(900000);
    expect(result.promptLength).toBe(157200);
  });
});

describe("reviewer-mode create supplement merges stop on llm_timeout", () => {
  const coverage = () => [{ index: 0, testFile: "tests/unit/fixture.test.mjs", path: "fixture > covers" }];
  const createAction = () => ({ action: "create_file", path: CREATE_TARGET, title: "Create module", content: "export const b = 2;\n" });
  const supplementArgs = () => ({
    enhancedEditableTargets: [],
    frontmatterTargets: [CREATE_TARGET],
    uncoveredCreatePaths: [CREATE_TARGET],
  });

  beforeEach(() => {
    isImplementationReady.mockReturnValue(true);
    runReviewerMode.mockResolvedValue(reviewerNoEdits());
  });

  it("a timed-out create supplement carrying a create_file action merges none of it and stays llm_timeout", async () => {
    runLlmPlanner.mockResolvedValue({ ...timeoutOutcome(), actions: [createAction()] });
    const result = await orchestrate(supplementArgs());
    expect(runLlmPlanner).toHaveBeenCalledTimes(1);
    expect((result.llmActions || []).filter((a) => a.action === "create_file")).toEqual([]);
    expect(result.llmStatus).toBe("error");
    expect(result.llmDebug.reason).toBe("llm_timeout");
  });

  it("a timed-out create supplement carrying requirementCoverage does not merge it", async () => {
    runLlmPlanner.mockResolvedValue({ ...timeoutOutcome(), requirementCoverage: coverage() });
    const result = await orchestrate(supplementArgs());
    expect(runLlmPlanner).toHaveBeenCalledTimes(1);
    expect(result).not.toHaveProperty("requirementCoverage");
    expect(result.llmDebug.reason).toBe("llm_timeout");
  });

  it("a non-timed-out create supplement still merges its create_file action and requirementCoverage", async () => {
    runLlmPlanner.mockResolvedValue({
      prompt: "fixture planner prompt",
      raw: "{}",
      planSummary: null,
      actions: [createAction()],
      status: "executable",
      error: null,
      hasExecutableWithContent: true,
      requirementCoverage: coverage(),
    });
    const result = await orchestrate(supplementArgs());
    expect(runLlmPlanner).toHaveBeenCalledTimes(1);
    expect((result.llmActions || []).map((a) => a.path)).toContain(CREATE_TARGET);
    expect(result.requirementCoverage).toEqual(coverage());
  });
});

describe("buildLlmTimeoutFailure", () => {
  it("returns null unless llmDebug.reason is llm_timeout", () => {
    expect(buildLlmTimeoutFailure({ llmStatus: "error", llmDebug: null })).toBeNull();
    expect(buildLlmTimeoutFailure({ llmStatus: "error", llmDebug: { error: "parse failed" } })).toBeNull();
    expect(buildLlmTimeoutFailure({ llmStatus: "error", llmDebug: { reason: "subscription_unavailable", error: "refused" } })).toBeNull();
  });

  it("returns a terminal refinement_required payload naming RKS_LLM_TIMEOUT_MS for llm_timeout", () => {
    const failure = buildLlmTimeoutFailure({ llmStatus: "error", llmDebug: { reason: "llm_timeout", error: TIMEOUT_ERROR } });
    expect(failure).toMatchObject({
      ok: false,
      status: "refinement_required",
      reason: "llm_timeout",
      error: TIMEOUT_ERROR,
      llmError: TIMEOUT_ERROR,
      llmStatus: "error",
    });
    expect(failure.hint).toContain("RKS_LLM_TIMEOUT_MS");
    expect(failure).not.toHaveProperty("failureClass");
    expect(failure).not.toHaveProperty("uncoveredCreateTargets");
  });
});

describe("runPlanTool treats an llm_timeout as terminal", () => {
  it("a timed-out plan with an uncovered op:create target makes one planner call and is not structural", async () => {
    h.targetCtx = targetCtx({ createFiles: [CREATE_TARGET] });
    runLlmPlanner.mockResolvedValue(timeoutOutcome());
    const result = await plan();
    expect(runLlmPlanner).toHaveBeenCalledTimes(1);
    expect(result.ok).toBe(false);
    expect(result.status).toBe("refinement_required");
    expect(result.reason).toBe("llm_timeout");
    expect(result.failureClass).not.toBe("structural");
    expect(result).not.toHaveProperty("uncoveredCreateTargets");
    expect(result.llmError).toBe(TIMEOUT_ERROR);
  });

  it("a timed-out plan for an edit-only story makes one planner call and no note-only retry", async () => {
    h.targetCtx = targetCtx({ editTargets: [EDIT_TARGET] });
    runLlmPlanner.mockResolvedValue(timeoutOutcome());
    const result = await plan();
    expect(runLlmPlanner).toHaveBeenCalledTimes(1);
    expect(result.status).toBe("refinement_required");
    expect(result.reason).toBe("llm_timeout");
  });

  it("a timed-out plan emits plan.failed with reason llm_timeout and no plan.retry event", async () => {
    h.targetCtx = targetCtx({ editTargets: [EDIT_TARGET] });
    runLlmPlanner.mockResolvedValue(timeoutOutcome());
    await plan();
    const names = h.emit.mock.calls.map((c) => c[0]);
    expect(names).not.toContain("plan.retry");
    expect(names).not.toContain("plan.retry.exhausted");
    const failed = h.emit.mock.calls.filter((c) => c[0] === "plan.failed");
    expect(failed).toHaveLength(1);
    expect(failed[0][2].reason).toBe("llm_timeout");
  });

  it("a non-timeout zero-action plan with an uncovered op:create target still fails structural", async () => {
    h.targetCtx = targetCtx({ createFiles: [CREATE_TARGET] });
    runLlmPlanner.mockResolvedValue(parseFailedOutcome());
    const result = await plan();
    expect(runLlmPlanner).toHaveBeenCalledTimes(1);
    expect(result.failureClass).toBe("structural");
    expect(result.uncoveredCreateTargets).toEqual([CREATE_TARGET]);
    expect(result.reason).toBe("has_note_steps");
  });

  it("evaluatePlanGuard still fires note_only for a zero-action plan, so a non-timeout failure keeps its retry", () => {
    const verdict = evaluatePlanGuard({ combinedSteps: [], enhancedEditableTargets: [{ path: EDIT_TARGET }], droppedSteps: [] });
    expect(verdict.fire).toBe(true);
    expect(verdict.reason).toBe("note_only");
  });
});

describe("server timeout hints name RKS_LLM_TIMEOUT_MS", () => {
  it("buildNoExecutableDescription names RKS_LLM_TIMEOUT_MS for a timed-out call", () => {
    const text = buildNoExecutableDescription({ llmActions: null, llmDebug: { error: LEGACY_TIMEOUT } });
    expect(text).toContain("RKS_LLM_TIMEOUT_MS");
    expect(text.split("RKS_LLM_TIMEOUT_MS").join("")).not.toContain("RKS_LLM_TIMEOUT");
  });

  it("composePlanSteps adds a Request timed out note naming RKS_LLM_TIMEOUT_MS", () => {
    const steps = composePlanSteps({ llmActions: null, llmDebug: { error: LEGACY_TIMEOUT }, storyMode: true });
    const note = steps.find((s) => s.title === "Request timed out");
    expect(note).toBeDefined();
    expect(note.description).toContain("RKS_LLM_TIMEOUT_MS");
    expect(note.description.split("RKS_LLM_TIMEOUT_MS").join("")).not.toContain("RKS_LLM_TIMEOUT");
  });
});
