/**
 * Reviewer-mode LLM supplements are scoped to the uncovered targets.
 * Story: backlog.fix.reviewer-supplement-prompt-scoped-to-uncovered-targets
 *
 * No network, no LLM, no subprocess. runLlmPlanner is a vi.fn spy whose default implementation
 * is the real runLlmPlanner (importOriginal); the planner backend (resolveBackend) and loadEnv are
 * stubbed, so the prompt the backend would receive is captured at its complete() seam. The
 * reviewer is stubbed; the real telemetry collector's emit is spied (records, never buffers).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const h = vi.hoisted(() => ({
  actualRunLlmPlanner: null,
  complete: vi.fn(),
  emit: vi.fn(),
  root: null,
}));

vi.mock("../../packages/mcp-rks/src/llm/planner.mjs", async (importOriginal) => {
  const actual = await importOriginal();
  h.actualRunLlmPlanner = actual.runLlmPlanner;
  return { ...actual, runLlmPlanner: vi.fn() };
});

vi.mock("../../packages/mcp-rks/src/llm/reviewer.mjs", async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, isImplementationReady: vi.fn(), runReviewerMode: vi.fn() };
});

vi.mock("../../packages/mcp-rks/src/llm/clients.mjs", async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    loadEnv: () => ({ provider: "anthropic", model: "claude-fixture", anthropicKey: "fixture-key", openaiKey: null }),
  };
});

vi.mock("../../packages/mcp-rks/src/llm/backend.mjs", async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, resolveBackend: () => ({ id: "anthropic", complete: (args) => h.complete(args) }) };
});

// The real collector, not the suite-wide stub from tests/setup.mjs: this file escapes both globally
// mocked telemetry specifiers (UN-SHADOWED for tests/unit/telemetry-global-mock-triage.test.mjs)
// and records emits by spying on the real collector's emit in beforeEach. The spy replaces emit
// (startTimer's own emits go through it too), so nothing is buffered or flushed.
vi.unmock("@routekit/telemetry");
vi.unmock("@routekit/telemetry/collector");

import { getTelemetryCollector } from "@routekit/telemetry";
import { runLlmPlanner, extractMustEditPaths } from "../../packages/mcp-rks/src/llm/planner.mjs";
import { isImplementationReady, runReviewerMode } from "../../packages/mcp-rks/src/llm/reviewer.mjs";
import {
  orchestrateLlmPlanning,
  invokeLlmPlanner,
  validatePromptReadiness,
  scopeSupplementInputs,
} from "../../packages/mcp-rks/src/server/planner-llm.mjs";

const FENCE = "`".repeat(3);
const ALPHA = "src/alpha.mjs";
const BETA = "src/beta.mjs";
const DELTA = "src/delta.mjs";
const GAMMA = "src/gamma.mjs";
const UNRELATED = "docs/unrelated.md";
const TEST_REQS = ["first fixture requirement", "second fixture requirement"];
const STORY_LEVEL = ["## Problem", "PROBLEM-MARKER", "## Solution", "SOLUTION-MARKER", "## Acceptance Criteria", "AC-MARKER"];
const ENV_KEYS = ["RKS_SKIP_LLM", "RKS_SKIP_REVIEWER_MODE", "RKS_PLANNER_MODE", "RKS_PLANNER_REFINEMENT"];
const savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
let errSpy;
let emitSpy;

const filler = (p, kind, lines) =>
  Array.from({ length: lines }, (_, i) => `const ${kind}_${i} = "${p} ${kind} line ${i} ${"x".repeat(60)}";`).join("\n");
// An executable op:edit section (SEARCH differs from REPLACE).
const execSection = (p, lines = 60) =>
  [`### ${p}`, "@@SEARCH", filler(p, "search", lines), "@@REPLACE", filler(p, "replace", lines), "@@END"].join("\n");
// An anchor-only op:edit section (SEARCH === REPLACE, so reviewer mode emits no step for it).
const anchorSection = (p) =>
  [`### ${p}`, "@@SEARCH", `export const anchor = "${p}";`, "@@REPLACE", `export const anchor = "${p}";`, "@@END"].join("\n");
// An op:create section holding a fenced block of file content.
const createSection = (p) => [`### ${p}`, `${FENCE}js`, `export const created = "${p}";`, FENCE].join("\n");

const storyText = (targets) =>
  [
    "---",
    'id: "backlog.fix.fixture-story"',
    "targetFiles:",
    ...targets.flatMap((t) => [`  - path: "${t.path}"`, `    op: "${t.op}"`]),
    "---",
    "",
    "## Problem", "", "PROBLEM-MARKER fixture problem statement.", "",
    "## Solution", "", "SOLUTION-MARKER fixture solution statement.", "",
    "## Acceptance Criteria", "", "- [ ] AC-MARKER fixture acceptance criterion.", "",
    "## Target Files", "",
    ...targets.map((t) => `- ${t.path} (${t.op})`),
    "",
    ...targets.flatMap((t) => [t.section, ""]),
  ].join("\n");

const editTarget = (p) => ({ path: p, summary: "existing", liveContent: `export const anchor = "${p}";\n` });
const newTarget = (p) => ({ path: p, summary: "(new file - to be created)" });
const ref = (p) => ({ path: p, content: `reference text for ${p}` });
const srAction = (p) => ({ action: "search_replace", path: p, title: `edit ${p}`, edits: [{ search: "x", replace: "y" }] });
const reviewerCovering = (paths) => ({
  status: "executable",
  actions: paths.map(srAction),
  validation: { editsExtracted: paths.length },
  meta: { elapsedMs: 1 },
});
const isCreateCall = (input) => Array.isArray(input?.uncoveredCreatePaths) && input.uncoveredCreatePaths.length > 0;
const plannerInputs = () => runLlmPlanner.mock.calls.map((c) => c[0]);

const orchestrate = ({ targets, enhancedEditableTargets, uncoveredCreatePaths = [], contextualRefs = [], testRequirements = null }) =>
  orchestrateLlmPlanning({
    planningText: storyText(targets),
    planningSource: "fixture",
    requirementSummary: null,
    enhancedEditableTargets,
    contextualRefs,
    frontmatterTargets: targets.map((t) => t.path),
    plannerMode: "full",
    runFolder: h.root,
    projectRoot: h.root,
    slug: "fixture",
    projectId: "fixture-project",
    uncoveredCreatePaths,
    testRequirements,
  });

// EDIT: ALPHA is covered by the reviewer; BETA and DELTA are anchor-only and uncovered.
const EDIT_TARGETS = [
  { path: ALPHA, op: "edit", section: execSection(ALPHA) },
  { path: BETA, op: "edit", section: anchorSection(BETA) },
  { path: DELTA, op: "edit", section: anchorSection(DELTA) },
];
const EDIT_EDITABLE = [editTarget(ALPHA), editTarget(BETA), editTarget(DELTA)];
const runEdit = () => {
  runReviewerMode.mockResolvedValue(reviewerCovering([ALPHA]));
  runLlmPlanner.mockResolvedValue({ status: "executable", actions: [srAction(BETA), srAction(DELTA)] });
  return orchestrate({
    targets: EDIT_TARGETS,
    enhancedEditableTargets: EDIT_EDITABLE,
    contextualRefs: [ref(ALPHA), ref(BETA), ref(DELTA)],
    testRequirements: TEST_REQS,
  });
};

// BOTH: ALPHA covered, BETA anchor-only and uncovered, GAMMA an uncovered op:create path.
const BOTH_TARGETS = [
  { path: ALPHA, op: "edit", section: execSection(ALPHA) },
  { path: BETA, op: "edit", section: anchorSection(BETA) },
  { path: GAMMA, op: "create", section: createSection(GAMMA) },
];
const BOTH_EDITABLE = [editTarget(ALPHA), editTarget(BETA), newTarget(GAMMA)];
const BOTH_REFS = [ref(ALPHA), ref(BETA), ref(GAMMA), ref(UNRELATED)];
const runBoth = () => {
  runReviewerMode.mockResolvedValue(reviewerCovering([ALPHA]));
  runLlmPlanner.mockImplementation(async (input) =>
    isCreateCall(input)
      ? { status: "executable", actions: [{ action: "create_file", path: GAMMA, title: "create gamma", content: "export const g = 1;\n" }] }
      : { status: "executable", actions: [srAction(BETA)] });
  return orchestrate({
    targets: BOTH_TARGETS,
    enhancedEditableTargets: BOTH_EDITABLE,
    uncoveredCreatePaths: [GAMMA],
    contextualRefs: BOTH_REFS,
    testRequirements: TEST_REQS,
  });
};

beforeEach(() => {
  vi.clearAllMocks();
  for (const k of ENV_KEYS) delete process.env[k];
  process.env.RKS_PLANNER_REFINEMENT = "off";
  h.root = fs.mkdtempSync(path.join(os.tmpdir(), "rks-supplement-scoping-"));
  isImplementationReady.mockReturnValue(true);
  runReviewerMode.mockReset();
  runLlmPlanner.mockReset();
  runLlmPlanner.mockImplementation((args) => h.actualRunLlmPlanner(args));
  h.complete.mockReset();
  h.complete.mockResolvedValue({ content: JSON.stringify({ planSummary: "fixture", steps: [] }), usage: null });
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

describe("reviewer-mode edit-target supplement is scoped to the uncovered edit targets", () => {
  it("AC1 edit supplement receives only the uncovered edit target sections", async () => {
    await runEdit();
    const editCalls = plannerInputs().filter((i) => !isCreateCall(i));
    expect(editCalls).toHaveLength(1);
    const texts = [editCalls[0].requirements, editCalls[0].fullRequirements];
    const uncovered = [BETA, DELTA];
    const covered = EDIT_TARGETS.map((t) => t.path).filter((p) => !uncovered.includes(p));
    expect(covered).toEqual([ALPHA]);
    // Every covered (non-uncovered) target heading is absent from both texts...
    for (const p of covered) {
      expect(texts.map((t) => t.includes(`### ${p}`))).toEqual([false, false]);
    }
    // ...and every uncovered target section is present, heading and body, in both.
    for (const t of EDIT_TARGETS.filter((e) => uncovered.includes(e.path))) {
      expect(texts.map((x) => x.includes(t.section))).toEqual([true, true]);
    }
    // No target heading other than the uncovered ones survives.
    const headings = (t) => t.split("\n").filter((l) => /^###\s/.test(l)).map((l) => l.slice(4).trim());
    expect(texts.map((t) => headings(t).sort())).toEqual([uncovered.slice().sort(), uncovered.slice().sort()]);
  });

  it("AC5 must-edit paths derived from the edit supplement input are exactly the uncovered edit paths", async () => {
    await runEdit();
    expect(runLlmPlanner).toHaveBeenCalledTimes(1);
    const [input] = plannerInputs();
    expect([...extractMustEditPaths(input.fullRequirements)].sort()).toEqual([BETA, DELTA].sort());
  });

  it("AC7 mcp.llm.start promptLength reports the scoped enhancedRequirements length", async () => {
    await runEdit();
    const [input] = plannerInputs();
    const starts = h.emit.mock.calls.filter((c) => c[0] === "mcp.llm.start").map((c) => c[2]);
    expect(starts).toHaveLength(1);
    expect(starts[0].promptLength).toBe(input.requirements.length);
    expect(starts[0].promptLength).toBeLessThan(storyText(EDIT_TARGETS).length);
  });
});

describe("reviewer-mode create-file supplement is scoped to the uncovered create paths", () => {
  it("AC2 create supplement receives only the uncovered create path sections and editable targets", async () => {
    await runBoth();
    const createCalls = plannerInputs().filter(isCreateCall);
    expect(createCalls).toHaveLength(1);
    const c = createCalls[0];
    const texts = [c.requirements, c.fullRequirements];
    expect(c.uncoveredCreatePaths).toEqual([GAMMA]);
    expect(texts.map((t) => t.includes(createSection(GAMMA)))).toEqual([true, true]);
    expect(texts.map((t) => t.includes(`### ${ALPHA}`) || t.includes(`### ${BETA}`))).toEqual([false, false]);
    expect(c.editableTargets.map((t) => t.path)).toEqual([GAMMA]);
  });
});

describe("both reviewer-mode supplements carry scoped references and the story-level text", () => {
  it("AC3 contextualRefs keep only entries matching a scoped path", async () => {
    await runBoth();
    expect(runLlmPlanner).toHaveBeenCalledTimes(2);
    const createCall = plannerInputs().find(isCreateCall);
    const editCall = plannerInputs().find((i) => !isCreateCall(i));
    expect(createCall.contextualRefs).toEqual([ref(GAMMA)]);
    expect(editCall.contextualRefs).toEqual([ref(BETA)]);
  });

  it("AC4 story-level sections and testRequirements reach both supplements unchanged", async () => {
    await runBoth();
    const inputs = plannerInputs();
    expect(inputs).toHaveLength(2);
    const texts = inputs.flatMap((i) => [i.requirements, i.fullRequirements]);
    expect(texts.map((t) => STORY_LEVEL.every((m) => t.includes(m)))).toEqual([true, true, true, true]);
    expect(inputs.map((i) => i.testRequirements)).toEqual([TEST_REQS, TEST_REQS]);
  });
});

describe("measured prompt-size bound for the edit-target supplement", () => {
  it("AC6 scoped supplement prompt is at most a quarter of the unscoped prompt and at most 30000 chars", async () => {
    const bigPaths = Array.from({ length: 10 }, (_, i) => `src/big-${String(i).padStart(2, "0")}.mjs`);
    const anchorPaths = ["src/anchor-a.mjs", "src/anchor-b.mjs"];
    const targets = [
      ...bigPaths.map((p) => ({ path: p, op: "edit", section: execSection(p) })),
      ...anchorPaths.map((p) => ({ path: p, op: "edit", section: anchorSection(p) })),
    ];
    const planningText = storyText(targets);
    // One set of original inputs drives both the scoped run and the unscoped baseline.
    const editable = [...bigPaths, ...anchorPaths].map(editTarget);
    const refs = [...bigPaths, ...anchorPaths].map(ref);
    const original = { targets, enhancedEditableTargets: editable, contextualRefs: refs };
    runReviewerMode.mockResolvedValue(reviewerCovering(bigPaths));

    await orchestrate(original);
    expect(h.complete).toHaveBeenCalled();
    const scopedPrompt = h.complete.mock.calls[0][0].prompt;

    // The unscoped enhancedRequirements and planningText, exactly as orchestrateLlmPlanning computes
    // them from the original inputs: its non-reviewer planner call forwards both unchanged
    // (requirements = enhancedRequirements, fullRequirements = planningText).
    h.complete.mockClear();
    runLlmPlanner.mockClear();
    isImplementationReady.mockReturnValue(false);
    await orchestrate(original);
    const [orchestratorInput] = plannerInputs();
    expect(orchestratorInput.fullRequirements).toBe(planningText);
    expect(targets.every((t) => orchestratorInput.requirements.includes(t.section))).toBe(true);

    // The supplement's planner call with the original unscoped inputs, exactly as the
    // pre-1af3fe66 supplement passed them: unscoped enhancedRequirements, planningText and
    // contextualRefs, the uncovered edit targets (computed by the supplement's own rule:
    // liveContent and not covered by a reviewer action), no run folder, no create paths.
    h.complete.mockClear();
    const reviewerPaths = reviewerCovering(bigPaths).actions.map((a) => a.path);
    const uncoveredEditTargets = editable.filter((t) => t.liveContent && !reviewerPaths.includes(t.path));
    expect(uncoveredEditTargets.map((t) => t.path)).toEqual(anchorPaths);
    await invokeLlmPlanner({
      enhancedRequirements: orchestratorInput.requirements,
      planningText: orchestratorInput.fullRequirements,
      planningSource: "fixture",
      enhancedEditableTargets: uncoveredEditTargets,
      contextualRefs: refs,
      plannerMode: "full",
      runFolder: null,
      slug: "fixture",
      projectId: "fixture-project",
      uncoveredCreatePaths: [],
    });
    expect(h.complete).toHaveBeenCalled();
    const unscopedPrompt = h.complete.mock.calls[0][0].prompt;

    console.log(`[AC6] scoped supplement prompt ${scopedPrompt.length} chars; unscoped ${unscopedPrompt.length} chars; ratio ${(scopedPrompt.length / unscopedPrompt.length).toFixed(3)}`);
    expect(targets.slice(0, 10).map((t) => t.section.length >= 8000)).toEqual(Array(10).fill(true));
    expect(scopedPrompt.length).toBeLessThanOrEqual(unscopedPrompt.length * 0.25);
    expect(scopedPrompt.length).toBeLessThanOrEqual(30000);
  });
});

describe("known-target heading classification in scopeSupplementInputs", () => {
  const section = (heading, marker) => [`### ${heading}`, `${marker} line one`, `${marker} line two`].join("\n");
  const story = (sections) =>
    ["## Problem", "PROBLEM-MARKER", "", "## Target Files", "", ...sections.flatMap((s) => [s, ""]), "## Notes", "NOTES-MARKER"].join("\n");
  const scope = ({ planningText, enhancedRequirements, editable = [], refs = [], keepPaths }) =>
    scopeSupplementInputs({
      planningText,
      enhancedRequirements: enhancedRequirements ?? planningText,
      contextualRefs: refs,
      enhancedEditableTargets: editable,
      keepPaths,
    });

  it("removes an extensionless known non-kept target section such as Makefile", () => {
    const makefile = section("Makefile", "MAKEFILE-BODY");
    const beta = section(BETA, "BETA-BODY");
    const planningText = story([makefile, beta]);
    const out = scope({
      planningText,
      enhancedRequirements: `${planningText}\n\nDIRECTIVE-MARKER`,
      editable: [editTarget("Makefile"), editTarget(BETA)],
      keepPaths: [BETA],
    });
    for (const t of [out.planningText, out.enhancedRequirements]) {
      expect(t).not.toContain("### Makefile");
      expect(t).not.toContain("MAKEFILE-BODY");
      expect(t).toContain(beta);
      expect(t).toContain("PROBLEM-MARKER");
      expect(t).toContain("NOTES-MARKER");
    }
    expect(out.enhancedRequirements).toContain("DIRECTIVE-MARKER");
  });

  it("keeps version-number headings that name no known target", () => {
    const v12 = section("v1.2", "V12-BODY");
    const v201 = section("2.0.1", "V201-BODY");
    const planningText = story([section(ALPHA, "ALPHA-BODY"), v12, v201, section(BETA, "BETA-BODY")]);
    const out = scope({ planningText, editable: [editTarget(ALPHA), editTarget(BETA)], keepPaths: [BETA] });
    for (const t of [out.planningText, out.enhancedRequirements]) {
      expect(t).toContain(v12);
      expect(t).toContain(v201);
      expect(t).not.toContain("ALPHA-BODY");
    }
  });

  it("keeps a path-shaped heading that is not a known target", () => {
    const other = section("docs/other.md", "OTHER-BODY");
    const planningText = story([section(ALPHA, "ALPHA-BODY"), other, section(BETA, "BETA-BODY")]);
    const out = scope({ planningText, editable: [editTarget(ALPHA), editTarget(BETA)], refs: [ref(ALPHA)], keepPaths: [BETA] });
    for (const t of [out.planningText, out.enhancedRequirements]) {
      expect(t).toContain(other);
      expect(t).not.toContain("ALPHA-BODY");
    }
  });

  it("returns planningText unchanged when no known paths exist", () => {
    const planningText = story([section(ALPHA, "ALPHA-BODY"), section("Makefile", "MAKEFILE-BODY"), section(BETA, "BETA-BODY")]);
    const out = scope({ planningText, editable: [], refs: [], keepPaths: [BETA] });
    expect(out.planningText).toBe(planningText);
    expect(out.enhancedRequirements).toBe(planningText);
  });

  it("treats frontmatter targetFiles paths as known targets", () => {
    const body = story([section(ALPHA, "ALPHA-BODY"), section(BETA, "BETA-BODY")]);
    const planningText = [
      "---",
      'id: "backlog.fix.fixture-story"',
      "targetFiles:",
      `  - path: "${ALPHA}"`,
      '    op: "edit"',
      `  - path: "${BETA}"`,
      '    op: "edit"',
      "---",
      "",
      body,
    ].join("\n");
    const out = scope({ planningText, editable: [editTarget(BETA)], refs: [], keepPaths: [BETA] });
    for (const t of [out.planningText, out.enhancedRequirements]) {
      expect(t).not.toContain(`### ${ALPHA}`);
      expect(t).not.toContain("ALPHA-BODY");
      expect(t).toContain(section(BETA, "BETA-BODY"));
    }
  });

  it("matches known paths on a path-segment boundary", () => {
    const pha = section("pha.mjs", "PHA-BODY");
    const planningText = story([pha, section("alpha.mjs", "SHORT-ALPHA-BODY"), section(BETA, "BETA-BODY")]);
    const out = scope({ planningText, editable: [editTarget(ALPHA), editTarget(BETA)], keepPaths: [BETA] });
    for (const t of [out.planningText, out.enhancedRequirements]) {
      expect(t).toContain(pha);
      expect(t).not.toContain("### alpha.mjs");
      expect(t).not.toContain("SHORT-ALPHA-BODY");
    }
  });

  it("scopes the requirementSummary branch by known targets", () => {
    const planningText = story([section(ALPHA, "ALPHA-BODY"), section(BETA, "BETA-BODY")]);
    const notes = section("Notes", "SUMMARY-NOTES-BODY");
    const beta = section(BETA, "SUMMARY-BETA-BODY");
    const enhancedRequirements = ["SUMMARY-MARKER", "", section(ALPHA, "SUMMARY-ALPHA-BODY"), "", beta, "", notes].join("\n");
    expect(enhancedRequirements.startsWith(planningText)).toBe(false);
    const out = scope({ planningText, enhancedRequirements, editable: [editTarget(ALPHA), editTarget(BETA)], keepPaths: [BETA] });
    expect(out.enhancedRequirements).not.toContain(`### ${ALPHA}`);
    expect(out.enhancedRequirements).not.toContain("SUMMARY-ALPHA-BODY");
    expect(out.enhancedRequirements).toContain(beta);
    expect(out.enhancedRequirements).toContain(notes);
    expect(out.enhancedRequirements).toContain("SUMMARY-MARKER");
  });

  it("narrows the CREATE TARGETS directive to kept paths", () => {
    const planningText = story([createSection(GAMMA), createSection(DELTA)]);
    const { enhancedRequirements } = validatePromptReadiness({
      totalSnippetChars: 0,
      hasSnippets: false,
      hasTargetFiles: true,
      frontmatterTargets: [GAMMA, DELTA],
      planningText,
      planningSource: "fixture",
      requirementSummary: null,
      slug: "fixture",
      projectId: "fixture-project",
      uncoveredCreatePaths: [GAMMA, DELTA],
    });
    expect(enhancedRequirements.startsWith(planningText)).toBe(true);
    expect(enhancedRequirements).toContain("CREATE TARGETS (op:create");
    const editable = [newTarget(GAMMA), newTarget(DELTA)];

    const kept = scope({ planningText, enhancedRequirements, editable, keepPaths: [GAMMA] }).enhancedRequirements;
    expect(kept).toContain("CREATE TARGETS (op:create");
    expect(kept.split("\n")).toContain(`- ${GAMMA}`);
    expect(kept.split("\n")).not.toContain(`- ${DELTA}`);

    const none = scope({ planningText, enhancedRequirements, editable, keepPaths: [ALPHA] }).enhancedRequirements;
    expect(none).not.toContain("CREATE TARGETS");
    expect(none.split("\n")).not.toContain(`- ${GAMMA}`);
    expect(none.split("\n")).not.toContain(`- ${DELTA}`);
  });
});

describe("unchanged paths", () => {
  it("AC8 no uncovered target means no supplement call and the reviewer result unchanged", async () => {
    runReviewerMode.mockResolvedValue(reviewerCovering([ALPHA]));
    const targets = [{ path: ALPHA, op: "edit", section: execSection(ALPHA) }];
    const result = await orchestrate({ targets, enhancedEditableTargets: [editTarget(ALPHA)] });
    expect(runLlmPlanner).not.toHaveBeenCalled();
    expect(result.llmStatus).toBe("executable");
    expect(result.llmActions).toHaveLength(1);
    expect(result.llmActions[0]).toMatchObject(srAction(ALPHA));
  });

  it("AC8 the non-reviewer planner call receives the unscoped inputs", async () => {
    isImplementationReady.mockReturnValue(false);
    runLlmPlanner.mockResolvedValue({ status: "executable", actions: [srAction(ALPHA)] });
    const refs = [ref(ALPHA), ref(BETA), ref(UNRELATED)];
    await orchestrate({ targets: EDIT_TARGETS, enhancedEditableTargets: EDIT_EDITABLE, contextualRefs: refs });
    expect(runLlmPlanner).toHaveBeenCalledTimes(1);
    const [input] = plannerInputs();
    expect(input.fullRequirements).toBe(storyText(EDIT_TARGETS));
    expect([ALPHA, BETA, DELTA].map((p) => input.requirements.includes(`### ${p}`))).toEqual([true, true, true]);
    expect(input.editableTargets).toEqual(EDIT_EDITABLE);
    expect(input.contextualRefs).toEqual(refs);
  });
});
