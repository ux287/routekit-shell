// backlog.fix.exec-qa-agent-unrendered-prompt-empty-artifacts: what rks_exec actually sends to the QA
// agent. The prompt is captured at the LLM backend boundary, and the stub answers with verdict block
// unless a test sets h.completion, so by default exec stops at the QA review before any branch or apply.
// backlog.fix.exec-qa-agent-empty-inputs: what exec then reports about that review.
// backlog.fix.exec-stops-when-qa-review-crashes: exec stops when that review gave no verdict. Real git
// in temp projects; every spawn carries a timeout. No LLM and no network.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execSync } from "node:child_process";
import { ensureTelemetryStorage, getTelemetryCollector } from "@routekit/telemetry";
import { TEMP_BASE } from "../helpers/tmp.mjs";

// completion: null for the default block verdict, else a function returning what the backend returns.
const h = vi.hoisted(() => ({ prompts: [], llmPlan: null, completion: null, planReadyForced: false }));

vi.mock("../../packages/mcp-rks/src/llm/backend.mjs", async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    resolveBackend: (opts = {}) => {
      if (opts.caller !== "qa-agent") return actual.resolveBackend(opts);
      return {
        id: "claude-cli",
        complete: async ({ prompt }) => {
          h.prompts.push(prompt);
          if (h.completion) return h.completion();
          const reply = { verdict: "block", exploitableGaps: ["stub gap"], missingTestCases: [], reasoning: "stub" };
          return { content: JSON.stringify(reply), usage: null, usageEmitted: true };
        },
      };
    },
  };
});

// Only the test that lets exec finish gets this far: no hook directory moves and nothing is embedded.
vi.mock("../../packages/mcp-rks/src/server/guardrails-audit.mjs", async (importOriginal) => ({
  ...(await importOriginal()),
  guardrailsOff: vi.fn(async () => ({ ok: true })),
  guardrailsOn: vi.fn(async () => ({ ok: true })),
}));
vi.mock("@routekit/rag", async (importOriginal) => ({
  ...(await importOriginal()),
  embedScopedFiles: vi.fn(async () => ({ ok: true, filesEmbedded: 0 })),
}));

// backlog.fix.plan-exec-checks-no-env-bypass: pass-through unless a test sets h.planReadyForced, which
// stands in for a story that passes readiness, so no test needs RKS_SKIP_READINESS.
vi.mock("../../packages/mcp-rks/src/server/plan-ready.mjs", async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    runPlanReadyTool: async (args) => (h.planReadyForced ? { ready: true, issues: [], warnings: [] } : actual.runPlanReadyTool(args)),
  };
});

// Pass-through unless a test sets h.llmPlan.
vi.mock("../../packages/mcp-rks/src/llm/planner.mjs", async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, runLlmPlanner: async (args) => h.llmPlan ?? actual.runLlmPlanner(args) };
});

import { runAnalyzeTool, runPlanTool } from "../../packages/mcp-rks/src/server/planner.mjs";
import { runExecTool } from "../../packages/mcp-rks/src/server/exec.mjs";
import { chainStateTools } from "../../packages/mcp-rks/src/shared/admission-table.mjs";
import { transitionOnResult } from "../../packages/mcp-rks/src/shared/governor-state.mjs";

const SRC_REL = "src/example.js";
const TEST_REL = "tests/unit/example.test.js";
const SRC_EDIT = { search: 'export const value = "before";', replace: 'export const value = "after"; // IMPL_EDIT_TEXT' };
// A block comment, not a line comment: the seeded test is one line, so a line comment would swallow its closing brace and paren.
const TEST_EDIT = { search: 'expect(value).toBe("before");', replace: 'expect(value).toBe("after"); /* TEST_EDIT_TEXT */' };
const EDIT_STEPS = [
  { action: "search_replace", path: TEST_REL, title: "edit the test", edits: [TEST_EDIT] },
  { action: "search_replace", path: SRC_REL, title: "edit the source", edits: [SRC_EDIT] },
];
const ENV_KEYS = ["RKS_REGISTRY_PATH", "RKS_SKIP_LLM", "RKS_SKIP_QA_REVIEW", "RKS_SKIP_READINESS", "RKS_SKIP_REVIEWER_MODE"];

let savedEnv;
let registryDir;
const cleanup = [];

function git(cwd, args) {
  return execSync(`git ${args}`, { cwd, stdio: "pipe", timeout: 30000 }).toString();
}

// The markers are assembled so this file does not itself contain an edit block.
function editBlock(rel, edit) {
  return [`### ${rel}`, "@@" + "SEARCH", edit.search, "@@" + "REPLACE", edit.replace, "@@" + "END", ""].join("\n");
}

function storyNote({ storyId, phase, storyType, withBlocks }) {
  return [
    "---",
    `id: "${storyId}"`,
    'title: "QA review inputs fixture"',
    'desc: "fixture"',
    `phase: "${phase}"`,
    "testExempt: true",
    ...(storyType ? [`storyType: "${storyType}"`] : []),
    "targetFiles:",
    ...[TEST_REL, SRC_REL].flatMap((p) => [`  - path: "${p}"`, '    op: "edit"', '    desc: "flip the value"']),
    "---",
    "",
    "## Problem",
    "",
    "Fixture story.",
    "",
    "## Acceptance Criteria",
    "",
    "- [ ] value flipped from before to after",
    "",
    ...(withBlocks ? [editBlock(TEST_REL, TEST_EDIT), editBlock(SRC_REL, SRC_EDIT)] : []),
  ].join("\n");
}

function setupProject({ storyId, phase, storyType = null, withBlocks = false }) {
  const stamp = `${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const projectId = `exec-qa-inputs-${stamp}`;
  const projectRoot = path.join(TEMP_BASE, projectId);
  cleanup.push(projectRoot);
  for (const dir of ["routekit", "notes", "src", "tests/unit"]) fs.mkdirSync(path.join(projectRoot, dir), { recursive: true });
  fs.writeFileSync(path.join(projectRoot, "routekit", "project.json"), JSON.stringify({ id: projectId, baseBranch: "staging", kgFile: "routekit/kg.yaml" }, null, 2));
  fs.writeFileSync(path.join(projectRoot, "routekit", "kg.yaml"), "code_roots: [src]\n");
  fs.writeFileSync(path.join(projectRoot, SRC_REL), `${SRC_EDIT.search}\n`);
  fs.writeFileSync(path.join(projectRoot, TEST_REL), [
    'import { it, expect } from "vitest";',
    'import { value } from "../../src/example.js";',
    `it("has the value", () => { ${TEST_EDIT.search} });`,
    "",
  ].join("\n"));
  fs.writeFileSync(path.join(projectRoot, "notes", `${storyId}.md`), storyNote({ storyId, phase, storyType, withBlocks }));
  fs.writeFileSync(path.join(projectRoot, ".gitignore"), ".rks/\n");
  git(projectRoot, "init -q");
  git(projectRoot, "config user.email test@example.com");
  git(projectRoot, "config user.name 'Test User'");
  git(projectRoot, "checkout -q -b staging");
  git(projectRoot, "add -A");
  git(projectRoot, "commit -q -m chore:baseline");
  fs.writeFileSync(process.env.RKS_REGISTRY_PATH, JSON.stringify({ id: projectId, root: projectRoot }) + "\n");
  return { projectId, projectRoot, storyId };
}

/** Runs exec, requires it to stop at the stubbed QA verdict, and returns the one captured prompt. */
async function execAndCapture({ projectId, label }) {
  const result = await runExecTool({ projectId, label, skipTests: true });
  expect(result.status).toBe("qa_blocked");
  expect(h.prompts).toHaveLength(1);
  return h.prompts[0];
}

/** A temp project holding a hand-written plan.json with these steps. */
function projectWithPlan(steps) {
  const storyId = "backlog.fix.qa-inputs-fixture";
  const { projectId, projectRoot } = setupProject({ storyId, phase: "executing" });
  const label = "qa-inputs";
  const runDir = path.join(projectRoot, ".rks", "runs", `2026-11-01T00-00-00-000Z_${label}`);
  fs.mkdirSync(runDir, { recursive: true });
  fs.writeFileSync(path.join(runDir, "plan.json"), JSON.stringify({ slug: label, status: "executable", problemId: storyId, steps }, null, 2));
  return { projectId, projectRoot, label };
}

/** Exec over a hand-written plan.json. */
async function promptForSteps(steps) {
  return execAndCapture(projectWithPlan(steps));
}

/** The exec result over a hand-written plan.json. */
async function execSteps(steps, { dryRun = false } = {}) {
  const { projectId, label } = projectWithPlan(steps);
  return runExecTool({ projectId, label, skipTests: true, dryRun });
}

/** The real rks_plan followed by the real rks_exec. */
async function promptForPlannedStory(options) {
  const { projectId, projectRoot, storyId } = setupProject({ phase: "arch-approved", ...options });
  const analyze = await runAnalyzeTool({ projectId });
  expect(analyze.ok).toBe(true);
  const plan = await runPlanTool({ projectId, problemId: storyId, autoEmbed: false });
  expect(plan.ok).toBe(true);
  expect(plan.executable).toBe(true);
  git(projectRoot, "add -A");
  git(projectRoot, "commit -q --allow-empty -m chore:plan");
  return execAndCapture({ projectId, label: plan.slug });
}

function sections(prompt) {
  const testsAt = prompt.indexOf("PLANNED TESTS:");
  const implAt = prompt.indexOf("IMPLEMENTATION BEING TESTED:");
  const endAt = prompt.indexOf("RESPOND WITH JSON:");
  expect(testsAt).toBeGreaterThan(-1);
  expect(implAt).toBeGreaterThan(testsAt);
  expect(endAt).toBeGreaterThan(implAt);
  return { tests: prompt.slice(testsAt, implAt), impl: prompt.slice(implAt, endAt) };
}

beforeEach(() => {
  savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  for (const k of ENV_KEYS) delete process.env[k];
  registryDir = fs.mkdtempSync(path.join(TEMP_BASE, "exec-qa-inputs-registry-"));
  process.env.RKS_REGISTRY_PATH = path.join(registryDir, "index.jsonl");
  h.prompts.length = 0;
  h.llmPlan = null;
  h.completion = null;
  h.planReadyForced = false;
});

afterEach(() => {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  for (const p of [registryDir, ...cleanup.splice(0)]) fs.rmSync(p, { recursive: true, force: true });
});

describe("exec QA review inputs: planned artifacts", () => {
  it("search_replace test step sends its replacement text as the planned tests", async () => {
    const prompt = await promptForSteps([EDIT_STEPS[0]]);
    expect(sections(prompt).tests).toContain(TEST_EDIT.replace);
    expect(prompt).not.toContain("No test code provided");
  }, 60000);

  it("search_replace source step sends its replacement text as the implementation", async () => {
    const prompt = await promptForSteps(EDIT_STEPS);
    const { tests, impl } = sections(prompt);
    expect(impl).toContain(SRC_EDIT.replace);
    expect(tests).not.toContain(SRC_EDIT.replace);
    expect(prompt).not.toContain("No implementation code provided");
  }, 60000);

  it("a deletion-only edit is shown as a deletion, not as missing test code", async () => {
    const prompt = await promptForSteps([{ ...EDIT_STEPS[0], edits: [{ search: TEST_EDIT.search, replace: "" }] }]);
    expect(sections(prompt).tests).toContain(`[deleted text]\n${TEST_EDIT.search}`);
    expect(prompt).not.toContain("No test code provided");
  }, 60000);

  it("a mixed plan sends every edit and every created file body", async () => {
    const secondEdit = { search: "it(", replace: "it( /* SECOND_TEST_EDIT */" };
    const prompt = await promptForSteps([
      { ...EDIT_STEPS[0], edits: [TEST_EDIT, secondEdit] },
      { action: "create_file", path: "tests/unit/created.test.js", title: "create a test", content: "// CREATED_TEST_BODY\n" },
      EDIT_STEPS[1],
      { action: "create_file", path: "src/created.js", title: "create a source", content: "// CREATED_IMPL_BODY\n" },
    ]);
    const { tests, impl } = sections(prompt);
    for (const text of [TEST_EDIT.replace, secondEdit.replace, "CREATED_TEST_BODY"]) expect(tests).toContain(text);
    for (const text of [SRC_EDIT.replace, "CREATED_IMPL_BODY"]) expect(impl).toContain(text);
  }, 60000);
});

describe("exec QA review inputs: TDD classification", () => {
  it("a block-copy plan for a fix story reaches the QA agent classified strong", async () => {
    process.env.RKS_SKIP_LLM = "1";
    const prompt = await promptForPlannedStory({ storyId: "backlog.fix.qa-inputs-planned", withBlocks: true });
    expect(prompt).toContain("STORY CLASSIFICATION: strong");
  }, 60000);

  it("an explicit storyType decides the classification over the story id", async () => {
    process.env.RKS_SKIP_LLM = "1";
    const prompt = await promptForPlannedStory({ storyId: "backlog.fix.qa-inputs-ui", storyType: "ui", withBlocks: true });
    expect(prompt).toContain("STORY CLASSIFICATION: poor");
  }, 60000);

  it("an LLM-authored plan for a fix story reaches the QA agent classified strong", async () => {
    h.planReadyForced = true;
    h.llmPlan = { status: "executable", prompt: "p", raw: "{}", planSummary: "s", actions: EDIT_STEPS, hasExecutableWithContent: true };
    const prompt = await promptForPlannedStory({ storyId: "backlog.fix.qa-inputs-llm" });
    expect(prompt).toContain("STORY CLASSIFICATION: strong");
  }, 60000);
});

const OLD_HINT = "Address the gaps and re-run rks_plan";
const GAPS_MESSAGE = "QA Agent found exploitable gaps in planned tests";
const EMPTY_TEST_STEP = { ...EDIT_STEPS[0], edits: [] };
const EMPTY_SRC_STEP = { ...EDIT_STEPS[1], edits: [] };
const COMMAND_STEP = { action: "run_command", command: "npm run build:fixture", title: "build" };

let logs;
/** Registers the log and telemetry capture for one describe block. */
function captureOutput() {
  beforeEach(() => {
    logs = ["warn", "error", "log"].map((level) => vi.spyOn(console, level).mockImplementation(() => {}));
    ensureTelemetryStorage().emit.mockClear();
  });
  afterEach(() => logs.forEach((spy) => spy.mockRestore()));
}

const replyWith = (reply) => {
  h.completion = () => ({ content: typeof reply === "string" ? reply : JSON.stringify(reply), usage: null, usageEmitted: true });
};
const notReviewedLines = () =>
  logs.flatMap((spy) => spy.mock.calls).map((args) => args.join(" ")).filter((line) => line.includes("planned tests were not reviewed"));
/** The QA agent's own events. It emits through getTelemetryCollector, a different mock from exec's. */
const qaAgentEvents = () => getTelemetryCollector().emit.mock.calls.filter((c) => c[0].startsWith("qa_agent.")).map(([type, , payload]) => ({ type, payload }));
const pausedEvents = () => ensureTelemetryStorage().emit.mock.calls.filter((c) => c[0] === "exec.paused");
const failedEvents = () => ensureTelemetryStorage().emit.mock.calls.filter((c) => c[0] === "exec.failed").map((c) => c[2]);

describe("exec QA review outcome: block basis", () => {
  captureOutput();

  it("a block on planned test and implementation text has basis judgement", async () => {
    const result = await execSteps(EDIT_STEPS);
    expect(result).toMatchObject({ ok: false, status: "qa_blocked", blockBasis: "judgement", message: GAPS_MESSAGE, hint: OLD_HINT });
    expect(result.qaReview).toEqual({ performed: true, verdict: "block" });
  }, 60000);

  it("a block with no test text has basis missing_input and says so", async () => {
    const result = await execSteps([EMPTY_TEST_STEP, EDIT_STEPS[1]]);
    expect(result).toMatchObject({ ok: false, status: "qa_blocked", blockBasis: "missing_input" });
    expect(result.message).toContain("no test text");
    expect(result.message).not.toContain("implementation");
    expect(result.message).not.toBe(GAPS_MESSAGE);
    expect(result.hint).not.toBe(OLD_HINT);
  }, 60000);

  it("a block with planned implementation steps but no implementation text has basis missing_input and says so", async () => {
    const result = await execSteps([EDIT_STEPS[0], EMPTY_SRC_STEP]);
    expect(result).toMatchObject({ ok: false, status: "qa_blocked", blockBasis: "missing_input" });
    expect(result.message).toContain("no implementation text");
    expect(result.message).not.toContain("test");
    expect(result.hint).not.toBe(OLD_HINT);
  }, 60000);

  it("a block with neither test nor implementation text names both as missing", async () => {
    const result = await execSteps([EMPTY_TEST_STEP, EMPTY_SRC_STEP]);
    expect(result).toMatchObject({ ok: false, status: "qa_blocked", blockBasis: "missing_input" });
    expect(result.message).toContain("no test or implementation text");
  }, 60000);

  it("the exec.failed event carries the same basis as the result", async () => {
    const cases = [[EDIT_STEPS, "judgement"], [[EMPTY_TEST_STEP, EDIT_STEPS[1]], "missing_input"]];
    for (const [steps, basis] of cases) {
      ensureTelemetryStorage().emit.mockClear();
      const result = await execSteps(steps);
      expect(result.blockBasis).toBe(basis);
      expect(failedEvents()).toHaveLength(1);
      expect(failedEvents()[0]).toMatchObject({ reason: "qa_blocked", blockBasis: basis });
    }
  }, 60000);

  it("a test-only plan is described as one and its block has basis judgement", async () => {
    const result = await execSteps([EDIT_STEPS[0]]);
    expect(sections(h.prompts[0]).impl).toContain("This plan changes only tests");
    expect(h.prompts[0]).not.toContain("No implementation code provided");
    expect(result).toMatchObject({ status: "qa_blocked", blockBasis: "judgement" });
  }, 60000);

  it("a plan of tests and commands names the commands and its block has basis judgement", async () => {
    // A command that also carries a path is still a command, not an implementation step with no text.
    const result = await execSteps([EDIT_STEPS[0], COMMAND_STEP, { ...COMMAND_STEP, command: "npm run second:fixture", path: SRC_REL }]);
    const { impl } = sections(h.prompts[0]);
    expect(impl).toContain("No implementation file step is planned");
    expect(impl).toContain("npm run build:fixture");
    expect(impl).toContain("npm run second:fixture");
    expect(h.prompts[0]).not.toContain("changes only tests");
    expect(result).toMatchObject({ status: "qa_blocked", blockBasis: "judgement" });
  }, 60000);
});

const throwing = () => { throw new Error("model call exploded"); };
const refusing = () => ({ ok: false, reason: "subscription_unavailable", message: "not logged in" });
const UNREADABLE = "I could not decide about these tests.";
const textReply = (content) => () => ({ content, usage: null, usageEmitted: true });
/** One case per stopping reason: what the model call does, and the qaReview reason exec reports. */
const STOPS = [
  [throwing, "agent_error"],
  [refusing, "subscription_unavailable"],
  [textReply(""), "no_verdict"],
  [textReply(UNREADABLE), "unparseable_reply"],
];
const notPerformed = (reason) => ({ performed: false, verdict: null, reason });

describe("exec QA review outcome: qaReview", () => {
  captureOutput();

  it("a throwing QA agent stops exec before any branch or planned file change", async () => {
    h.completion = throwing;
    const { projectId, projectRoot, label } = projectWithPlan(EDIT_STEPS);
    const state = () => ({
      branches: git(projectRoot, "branch --format='%(refname:short)'"),
      current: git(projectRoot, "rev-parse --abbrev-ref HEAD"),
      files: [SRC_REL, TEST_REL].map((rel) => fs.readFileSync(path.join(projectRoot, rel), "utf8")),
    });
    const before = state();
    const result = await runExecTool({ projectId, label, skipTests: true });
    expect(result).toMatchObject({ ok: false, status: "qa_review_failed" });
    expect(result.qaReview).toEqual(notPerformed("agent_error"));
    expect(before.current.trim()).toBe("staging");
    expect(state()).toEqual(before);
    expect(notReviewedLines()).toHaveLength(1);
  }, 60000);

  it("a refused subscription call stops exec with reason subscription_unavailable", async () => {
    h.completion = refusing;
    const result = await execSteps(EDIT_STEPS);
    expect(result).toMatchObject({ ok: false, status: "qa_review_failed" });
    expect(result.qaReview).toEqual(notPerformed("subscription_unavailable"));
    expect(notReviewedLines()).toHaveLength(1);
  }, 60000);

  it("an empty or whitespace-only reply stops exec with reason no_verdict", async () => {
    for (const reply of ["", " \n\t "]) {
      logs.forEach((spy) => spy.mockClear());
      replyWith(reply);
      const result = await execSteps(EDIT_STEPS);
      expect(result).toMatchObject({ ok: false, status: "qa_review_failed" });
      expect(result.qaReview).toEqual(notPerformed("no_verdict"));
      expect(notReviewedLines()).toHaveLength(1);
    }
  }, 60000);

  it("a reply without a recognised verdict stops exec with reason no_verdict", async () => {
    for (const reply of ['{"reasoning":"no verdict"}', '{"verdict":"maybe"}', "null", '[{"verdict":"block"}]']) {
      replyWith(reply);
      const result = await execSteps(EDIT_STEPS);
      expect(result.status, reply).toBe("qa_review_failed");
      expect(result.qaReview, reply).toEqual(notPerformed("no_verdict"));
    }
  }, 60000);

  it("a reply with no readable JSON stops exec with reason unparseable_reply and is still logged", async () => {
    replyWith(UNREADABLE);
    const result = await execSteps(EDIT_STEPS);
    expect(result).toMatchObject({ ok: false, status: "qa_review_failed" });
    expect(result.qaReview).toEqual(notPerformed("unparseable_reply"));
    const lines = logs.flatMap((spy) => spy.mock.calls).map((args) => args.join(" "));
    expect(lines.filter((line) => line.includes(UNREADABLE))).toHaveLength(1);
  }, 60000);

  it("the message says the planned tests were not reviewed and gives the reason", async () => {
    const cases = [
      [throwing, /model call exploded/],
      [refusing, /not logged in/],
      [textReply(" "), /reply was empty/],
      [textReply('{"verdict":"maybe"}'), /reply had no recognised verdict/],
      [textReply(UNREADABLE), /reply could not be read/],
    ];
    for (const [completion, reason] of cases) {
      h.completion = completion;
      const { message } = await execSteps(EDIT_STEPS, { dryRun: true });
      expect(message).toContain("planned tests were not reviewed");
      expect(message).toMatch(reason);
      expect(message).not.toMatch(/\bgaps?\b/i);
      expect(cases.filter(([, other]) => other.test(message))).toHaveLength(1);
    }
  }, 60000);

  it("the exec.failed event of a stopped review carries the same reason as the result", async () => {
    for (const [completion] of STOPS) {
      ensureTelemetryStorage().emit.mockClear();
      h.completion = completion;
      const { status } = await execSteps(EDIT_STEPS);
      expect(status).toBe("qa_review_failed");
      expect(failedEvents().map((event) => event.reason)).toEqual([status]);
      expect(pausedEvents()).toHaveLength(0);
    }
  }, 60000);

  it("a dry run stops in the same way when the review gave no verdict", async () => {
    for (const [completion, reason] of STOPS) {
      h.completion = completion;
      const result = await execSteps(EDIT_STEPS, { dryRun: true });
      expect(result, reason).toMatchObject({ ok: false, status: "qa_review_failed", qaReview: notPerformed(reason) });
    }
  }, 60000);

  it("the hint names a next step admitted from the state the stop leaves", async () => {
    // rks_exec does not move the chain on a dry run, so that stop leaves the session in planned.
    const leaves = [[false, transitionOnResult("story", "executing", "exec.failed")], [true, "planned"]];
    for (const [dryRun, state] of leaves) {
      expect(chainStateTools("story", state), state).toContain("rks_refine");
      for (const [completion] of STOPS) {
        h.completion = completion;
        const { status, hint } = await execSteps(EDIT_STEPS, { dryRun });
        expect(status).toBe("qa_review_failed");
        expect(hint.match(/\brks_\w+/g)).toEqual(["rks_refine", "rks_plan", "rks_exec"]);
        expect(hint.slice(0, hint.indexOf("rks_refine"))).toMatch(/\bfix\b.*\bcause\b/i);
        expect(hint).not.toMatch(/\bgaps?\b/i);
      }
    }
  }, 60000);

  it("a block verdict inside a code fence blocks exec", async () => {
    replyWith("```json\n" + JSON.stringify({ verdict: "block", exploitableGaps: ["fenced gap"] }, null, 2) + "\n```");
    const result = await execSteps(EDIT_STEPS);
    expect(result.status).toBe("qa_blocked");
    expect(result.exploitableGaps).toEqual(["fenced gap"]);
    expect(result.qaReview).toEqual({ performed: true, verdict: "block" });
  }, 60000);

  // backlog.fix.exec-qa-review-no-env-bypass: exec no longer reads a skip variable. Its no-effect and
  // project .env tests are in the "exec QA review: RKS_SKIP_QA_REVIEW has no effect" describe below.

  it("pass and warn verdicts are reported as performed with their verdict", async () => {
    const replies = [
      { verdict: "pass" },
      { verdict: "warn", reasoning: "thin" },
      { verdict: "pass", ok: false, reason: "subscription_unavailable", notPerformedReason: "agent_error" },
    ];
    for (const reply of replies) {
      replyWith(reply);
      const result = await execSteps(EDIT_STEPS, { dryRun: true });
      expect(result.status).toBe("dry_run");
      expect(result.qaReview).toEqual({ performed: true, verdict: reply.verdict });
      replyWith("```json\n" + JSON.stringify(reply) + "\n```");
      const fenced = await execSteps(EDIT_STEPS, { dryRun: true });
      expect(fenced).toMatchObject({ status: "dry_run", qaReview: { performed: true, verdict: reply.verdict } });
    }
    expect(notReviewedLines()).toHaveLength(0);
  }, 60000);

  it("the qa_agent.review event says the same as qaReview for each reply", async () => {
    const verdicts = ["pass", "warn", "block"].map((verdict) => JSON.stringify({ verdict }));
    for (const reply of ["", UNREADABLE, '{"verdict":"maybe"}', ...verdicts]) {
      getTelemetryCollector().emit.mockClear();
      replyWith(reply);
      const { qaReview } = await execSteps(EDIT_STEPS, { dryRun: true });
      const events = qaAgentEvents();
      expect(events.map((e) => e.type), reply).toEqual(["qa_agent.review"]);
      const { performed, verdict, reason } = events[0].payload;
      expect({ performed, verdict, ...("reason" in events[0].payload ? { reason } : {}) }, reply).toStrictEqual(qaReview);
    }
  }, 60000);

  it("a crashed or refused call emits only qa_agent.error", async () => {
    for (const completion of [throwing, refusing]) {
      getTelemetryCollector().emit.mockClear();
      h.completion = completion;
      await execSteps(EDIT_STEPS, { dryRun: true });
      expect(qaAgentEvents().map((e) => e.type)).toEqual(["qa_agent.error"]);
    }
  }, 60000);

  it("a non-dry-run exec result carries qaReview", async () => {
    replyWith({ verdict: "pass" });
    const { projectId, projectRoot, label } = projectWithPlan(EDIT_STEPS);
    const before = git(projectRoot, "rev-parse HEAD");
    const result = await runExecTool({ projectId, label, skipTests: true });
    expect(result.ok, `exec refused: ${JSON.stringify({ status: result.status, reason: result.reason, error: result.error, message: result.message, hint: result.hint, guardWritesNotCleared: result.guardWritesNotCleared, unexpectedFiles: result.unexpectedFiles, protectedPaths: result.protectedPaths })}`).toBe(true);
    expect(git(projectRoot, "log --all --format=%H -1")).not.toBe(before);
    expect(result.qaReview).toEqual({ performed: true, verdict: "pass" });
  }, 60000);

  it("a quality_failed result carries qaReview", async () => {
    replyWith({ verdict: "pass" });
    const staleEdit = { search: "text that is not in the file", replace: "anything" };
    const result = await execSteps([EDIT_STEPS[0], { ...EDIT_STEPS[1], edits: [staleEdit] }]);
    expect(result).toMatchObject({ ok: false, status: "quality_failed" });
    expect(result.qaReview).toEqual({ performed: true, verdict: "pass" });
  }, 60000);

  it("a plan with no test steps has no qaReview field", async () => {
    const result = await execSteps([EDIT_STEPS[1]], { dryRun: true });
    expect(result.status).toBe("dry_run");
    expect(h.prompts).toHaveLength(0);
    expect(result).not.toHaveProperty("qaReview");
  }, 60000);
});

describe("exec QA review: RKS_SKIP_QA_REVIEW has no effect", () => {
  // backlog.fix.exec-qa-review-no-env-bypass. HOME, USERPROFILE and XDG_CONFIG_HOME point at a temp
  // directory under os.tmpdir() for exec and for every git spawn (execSync inherits process.env). The
  // .env tests write .env only inside the temp project root, and the file-level afterEach restores
  // RKS_SKIP_QA_REVIEW through ENV_KEYS. Each test registers a fresh projectId and the project-context
  // cache is keyed by projectId, so loadContext misses the cache, loads that .env, and no other test
  // reuses the entry.
  captureOutput();
  const HOME_KEYS = ["HOME", "USERPROFILE", "XDG_CONFIG_HOME"];
  let savedHome;
  let tempHome;

  beforeEach(() => {
    savedHome = Object.fromEntries(HOME_KEYS.map((k) => [k, process.env[k]]));
    tempHome = fs.mkdtempSync(path.join(os.tmpdir(), "exec-qa-env-home-"));
    for (const k of HOME_KEYS) process.env[k] = tempHome;
  });

  afterEach(() => {
    for (const k of HOME_KEYS) {
      if (savedHome[k] === undefined) delete process.env[k];
      else process.env[k] = savedHome[k];
    }
    fs.rmSync(tempHome, { recursive: true, force: true });
  });

  const projectState = (projectRoot) => ({
    branches: git(projectRoot, "branch --format='%(refname:short)'"),
    current: git(projectRoot, "rev-parse --abbrev-ref HEAD"),
    files: [SRC_REL, TEST_REL].map((rel) => fs.readFileSync(path.join(projectRoot, rel), "utf8")),
  });
  const writeProjectEnv = (projectRoot) => fs.writeFileSync(path.join(projectRoot, ".env"), "RKS_SKIP_QA_REVIEW=1\n");

  it("with RKS_SKIP_QA_REVIEW set, exec calls the reviewer and a block verdict stops it with qa_blocked", async () => {
    process.env.RKS_SKIP_QA_REVIEW = "1";
    const { projectId, projectRoot, label } = projectWithPlan(EDIT_STEPS);
    const before = projectState(projectRoot);
    const result = await runExecTool({ projectId, label, skipTests: true });
    expect(result).toMatchObject({ ok: false, status: "qa_blocked" });
    expect(h.prompts).toHaveLength(1);
    expect(result.qaReview).toEqual({ performed: true, verdict: "block" });
    expect(JSON.stringify(result)).not.toContain("skipped_by_env");
    expect(notReviewedLines()).toHaveLength(0);
    expect(projectState(projectRoot)).toEqual(before);
  }, 60000);

  it("with RKS_SKIP_QA_REVIEW set, a reviewer that cannot run stops exec with qa_review_failed and changes no file or branch", async () => {
    process.env.RKS_SKIP_QA_REVIEW = "1";
    h.completion = throwing;
    const { projectId, projectRoot, label } = projectWithPlan(EDIT_STEPS);
    const before = projectState(projectRoot);
    const result = await runExecTool({ projectId, label, skipTests: true });
    expect(result).toMatchObject({ ok: false, status: "qa_review_failed" });
    expect(result.qaReview).toEqual(notPerformed("agent_error"));
    expect(h.prompts).toHaveLength(1);
    expect(before.current.trim()).toBe("staging");
    expect(projectState(projectRoot)).toEqual(before);
  }, 60000);

  it("a project .env setting RKS_SKIP_QA_REVIEW=1 is loaded through loadContext and a passing reviewer is still performed", async () => {
    replyWith({ verdict: "pass" });
    const { projectId, projectRoot, label } = projectWithPlan(EDIT_STEPS);
    writeProjectEnv(projectRoot);
    expect(process.env.RKS_SKIP_QA_REVIEW).toBeUndefined();
    const result = await runExecTool({ projectId, label, skipTests: true, dryRun: true });
    // Positive control: the temp project's .env reached process.env through loadContext.
    expect(process.env.RKS_SKIP_QA_REVIEW).toBe("1");
    expect(result.status).toBe("dry_run");
    expect(h.prompts).toHaveLength(1);
    expect(result.qaReview).toEqual({ performed: true, verdict: "pass" });
    expect(JSON.stringify(result)).not.toContain("skipped_by_env");
  }, 60000);

  it("a project .env setting RKS_SKIP_QA_REVIEW=1 does not get a blocking verdict past the review", async () => {
    const { projectId, projectRoot, label } = projectWithPlan(EDIT_STEPS);
    writeProjectEnv(projectRoot);
    expect(process.env.RKS_SKIP_QA_REVIEW).toBeUndefined();
    const before = projectState(projectRoot);
    const result = await runExecTool({ projectId, label, skipTests: true });
    expect(process.env.RKS_SKIP_QA_REVIEW).toBe("1");
    expect(result).toMatchObject({ ok: false, status: "qa_blocked" });
    expect(h.prompts).toHaveLength(1);
    expect(result.qaReview).toEqual({ performed: true, verdict: "block" });
    expect(JSON.stringify(result)).not.toContain("skipped_by_env");
    expect(projectState(projectRoot)).toEqual(before);
  }, 60000);
});

describe("exec QA review outcome: review text", () => {
  it("tsx, jsx and cjs test files count as tests", async () => {
    const files = ["a.test.tsx", "b.test.jsx", "c.test.cjs", "d.spec.tsx"];
    for (const file of files) {
      h.prompts.length = 0;
      const body = `// BODY_OF_${file}`;
      const prompt = await promptForSteps([
        { action: "create_file", path: `tests/unit/${file}`, title: "create a test", content: `${body}\n` },
        EDIT_STEPS[1],
      ]);
      const { tests, impl } = sections(prompt);
      expect(tests, file).toContain(body);
      expect(impl, file).not.toContain(body);
    }
  }, 60000);

  it("an edit with neither search nor replace adds no text", async () => {
    const deletion = { search: "SEARCH_ONLY_TEXT" };
    const prompt = await promptForSteps([
      { ...EDIT_STEPS[0], edits: [{}, deletion] },
      { ...EDIT_STEPS[1], edits: [{ search: "", replace: "" }] },
    ]);
    expect(prompt.split("[deleted text]")).toHaveLength(2);
    expect(prompt).toContain("[deleted text]\nSEARCH_ONLY_TEXT");
    expect(prompt).not.toContain(`File: ${SRC_REL}`);
  }, 60000);
});
