// backlog.fix.failed-git-status-reads-as-clean-tree: a failed `git status` stops planning and every
// ship tool before it changes anything. No real subprocess runs: spawnSync is mocked and routed by
// argument list. The answers under test are the exact `git status --porcelain` and the same command
// for the story's own note.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const m = vi.hoisted(() => ({
  root: null,
  branch: "rks/feature",
  status: null,
  noteStatus: null,
  lateStatus: null,
  cycleChecked: false,
  record: {},
  ahead: "2\n",
  staged: 0,
  spawn: vi.fn(() => ({ status: 0, signal: null, stdout: "", stderr: "" })),
  runReview: vi.fn(),
  runAgent: vi.fn(),
  runLlmPlanner: vi.fn(),
}));

const mockSpawn = vi.hoisted(() => async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, default: { ...actual, spawnSync: m.spawn }, spawnSync: m.spawn };
});
// lifecycle.mjs imports the node: specifier, every other module the bare one.
vi.mock("child_process", mockSpawn);
vi.mock("node:child_process", mockSpawn);
vi.mock("../../packages/mcp-rks/src/server/project.mjs", async (importOriginal) => ({
  ...(await importOriginal()),
  loadContext: async () => ({ record: { id: "demo", root: m.root, ...m.record }, projectJson: { baseBranch: "staging" } }),
}));
vi.mock("../../packages/mcp-rks/src/server/review.mjs", () => ({
  runReview: m.runReview,
  loadReviewPolicy: () => ({ enabled: true }),
  redactReview: (review) => review,
}));
vi.mock("../../packages/mcp-rks/src/agents/runner.mjs", async (importOriginal) => ({
  ...(await importOriginal()),
  runAgent: m.runAgent,
}));
vi.mock("../../packages/mcp-rks/src/llm/planner.mjs", async (importOriginal) => ({
  ...(await importOriginal()),
  runLlmPlanner: m.runLlmPlanner,
}));
vi.mock("../../packages/mcp-rks/src/server/planner-prompts.mjs", async (importOriginal) => ({
  ...(await importOriginal()),
  readCodemap: () => ({ path: "codemap.fixture.json" }),
  readAnalysis: () => null,
}));
// Replaces @routekit/rag/tools with stubs of runRagEmbed, getLastEmbedTime and ensureRagIndex.
// It does not keep @xenova/transformers, onnxruntime-node or @lancedb/lancedb from loading; the
// unit-tier guard (tests/_helpers/unit-heavy-module-guard.mjs) replaces @xenova/transformers and
// @lancedb/lancedb with throwing stubs.
vi.mock("@routekit/rag/tools", () => ({
  runRagEmbed: vi.fn().mockResolvedValue({ ok: true, addedEmbeddings: 0, removedCount: 0 }),
  getLastEmbedTime: vi.fn().mockResolvedValue(0),
  ensureRagIndex: vi.fn().mockResolvedValue({ ok: true }),
}));

import { getUncommittedFiles } from "../../packages/mcp-rks/src/utils/git.mjs";
import { runShip } from "../../packages/mcp-rks/src/server/git/git-ship.mjs";
import { runGitPR } from "../../packages/mcp-rks/src/server/git/git-workflow.mjs";
import { runPromote } from "../../packages/mcp-rks/src/server/git/git-release.mjs";
import { createShipAgent } from "../../packages/mcp-rks/src/agents/ship.mjs";
import { createLifecycleAgent } from "../../packages/mcp-rks/src/agents/lifecycle.mjs";
import { runStoryShipTool, readResidualTree, findOwnStoryNoteUncommitted } from "../../packages/mcp-rks/src/server/story-ship.mjs";
import { runPlanTool } from "../../packages/mcp-rks/src/server/planner.mjs";

const STORY = "backlog.demo.story";
const NOTE = `notes/${STORY}.md`;
const SHA = "a".repeat(40);
// backlog.fix.named-path-commits-verify-what-landed: the HEAD a routed commit moves to while m.landed is set.
const SHA2 = "b".repeat(40);
const ok = (stdout = "") => ({ status: 0, signal: null, stdout, stderr: "" });
const spawnError = (code, rest) => ({ signal: null, stderr: "", ...rest, error: Object.assign(new Error(`spawnSync git ${code}`), { code }) });

// [name, answer of `git status --porcelain`, the cause the error must carry]
const FAULTS = [
  ["exit 128", { status: 128, signal: null, stdout: "", stderr: "fatal: injected index failure\n" }, "injected index failure"],
  ["killed", { status: null, signal: "SIGKILL", stdout: "", stderr: "" }, "SIGKILL"],
  ["not started", spawnError("ENOENT", { status: null, stdout: null, stderr: null }), "ENOENT"],
  ["output too large", spawnError("ENOBUFS", { status: null, signal: "SIGTERM", stdout: "?? bulk/\n" }), "ENOBUFS"],
  ["output too large, exit 0", spawnError("ENOBUFS", { status: 0, stdout: " M big.txt\n" }), "ENOBUFS"],
];
// getUncommittedFiles bounds its spawn, so its callers can also see a timeout.
const TIMEOUT_FAULT = ["timed out", spawnError("ETIMEDOUT", { status: null, signal: "SIGTERM", stdout: "" }), "timed out"];
// The own-note read is bounded too. Its wording is free, so the raw Node code also counts.
const NOTE_TIMEOUT_FAULT = ["timed out", TIMEOUT_FAULT[1], /timed out|ETIMEDOUT/];

function answer(cmd, args = []) {
  const line = args.join(" ");
  if (cmd === "gh") return ok("https://example.invalid/pull/1\n");
  if (cmd !== "git") return ok();
  // In rks_story_ship only runCycleComplete uses this form. lateStatus applies after it.
  if (line === "status --porcelain -z") m.cycleChecked = true;
  if (line === "status --porcelain") return (m.cycleChecked && m.lateStatus) || m.status;
  if (args[0] === "status" && args.at(-1) === NOTE) return m.noteStatus;
  if (args[0] === "checkout") m.branch = args.at(-1);
  if (line === "rev-parse --show-toplevel") return ok(`${m.root}\n`);
  if (line === "branch --show-current" || line === "rev-parse --abbrev-ref HEAD") return ok(`${m.branch}\n`);
  if (args[0] === "commit" && m.landed) m.landed.commits.push(args.slice(args.indexOf("--") + 1));
  if (line === "rev-parse HEAD") return ok(`${m.landed?.commits.length ? SHA2 : SHA}\n`);
  if (m.landed && line === `rev-parse ${SHA2}^`) return ok(`${SHA}\n`);
  if (m.landed && args[0] === "diff" && args.includes("--name-only") && args.at(-1) === SHA2) return ok(`${(m.landed.commits.at(-1) || []).join("\0")}\0`);
  if (args[0] === "ls-remote") return ok(`${SHA}\trefs/heads/staging\n`);
  if (args[0] === "rev-list") return ok(args.includes("--left-right") ? "0\t0\n" : m.ahead);
  if (line === "diff --cached --quiet") return { ...ok(), status: m.staged };
  // prepare_and_push scopes its anything-to-commit check to the declared files.
  if (line === "diff --cached --quiet -- src/app.js") return { ...ok(), status: m.staged };
  return ok();
}

const GIT_WRITES = new Set(["add", "commit", "push", "merge", "checkout", "switch", "reset"]);
const writes = () => m.spawn.mock.calls
  .filter(([cmd, args = []]) => (cmd === "git" && GIT_WRITES.has(args[0])) || (cmd === "gh" && args[0] === "pr" && ["create", "merge"].includes(args[1])))
  .map(([cmd, args]) => `${cmd} ${args.join(" ")}`);

/** Runs the operation; a throw and an `ok: false` result both count as refused. */
async function outcome(operation) {
  m.spawn.mockClear();
  try {
    const result = await operation();
    return { refused: result?.ok === false, text: JSON.stringify(result ?? null) };
  } catch (err) {
    return { refused: true, text: String(err?.message || err) };
  }
}

const gives = (text, cause) => (cause instanceof RegExp ? cause.test(text) : text.includes(cause));

/** One row per fault: [name, refused, names the command, gives the cause, writes made]. `read` is the
 * answer that fails: m.status, or m.noteStatus for the story's own note. */
async function underEachFault(faults, command, operation, read = "status") {
  const rows = [];
  for (const [name, status, cause] of faults) {
    m[read] = status;
    const { refused, text } = await outcome(operation);
    rows.push([name, refused, text.includes(command), gives(text, cause), writes()]);
  }
  return rows;
}
const stopped = (faults) => faults.map(([name]) => [name, true, true, true, []]);

const ship = () => runShip({ projectRoot: m.root, projectId: "demo", message: "demo change", stageAll: true });
const openPr = () => runGitPR({ projectRoot: m.root, projectId: "demo", title: "demo", reason: "infrastructure" });
const tool = (agent, name) => agent.tools.find((t) => t.name === name);
const prepareAndPush = (input = {}) => tool(createShipAgent({ projectId: "demo", projectRoot: m.root, storyId: STORY }), "prepare_and_push").execute(input);
const shipChanges = () => tool(createLifecycleAgent({ projectId: "demo", projectRoot: m.root, storyId: STORY, mode: "full" }), "ship_changes").execute({});
const plan = () => runPlanTool({ projectId: "demo", task: "demo task text", autoEmbed: false });
const storyShip = () => runStoryShipTool({ projectId: "demo", problemId: STORY });
// The arguments sync_staging uses.
const promote = () => runPromote({ projectRoot: m.root, projectId: "demo", from: "main", to: "staging", push: true });
const syncStaging = () => tool(createShipAgent({ projectId: "demo", projectRoot: m.root, storyId: STORY }), "sync_staging").execute({});

/** A whole rks_story_ship from a feature branch, with the optional promotion step switched on. The
 * story is already archived, so the mark step is a skip and every other step can succeed. */
function shipWithPromotion() {
  Object.assign(m, {
    branch: "rks/feature",
    cycleChecked: false,
    record: { branches: { working: "staging", integration: "integration" }, workflow: { autoMergeIntegration: true } },
  });
  fs.writeFileSync(path.join(m.root, "notes", `${STORY.replace("backlog.", "backlog.z_implemented.")}.md`), "---\nphase: \"integrated\"\n---\n\nbody\n");
  m.spawn.mockClear();
  return storyShip();
}

let errSpy;
let warnSpy;
const savedPreflight = process.env.RKS_SKIP_PREFLIGHT;

beforeEach(() => {
  m.root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "failed-git-status-")));
  fs.mkdirSync(path.join(m.root, ".git"));
  fs.mkdirSync(path.join(m.root, "notes"));
  fs.mkdirSync(path.join(m.root, ".rks", "lifecycle"), { recursive: true });
  fs.writeFileSync(path.join(m.root, ".rks", "project.json"), JSON.stringify({ id: "demo", baseBranch: "staging" }));
  // ship_changes refuses earlier unless the exec phase is recorded as complete.
  fs.writeFileSync(
    path.join(m.root, ".rks", "lifecycle", `${STORY.replace(/\./g, "-")}.json`),
    JSON.stringify({ completedPhases: ["exec"], currentPhase: "ship", lastUpdated: "2026-12-13T00:00:00.000Z", artifacts: {} }),
  );
  Object.assign(m, { branch: "rks/feature", status: ok(), noteStatus: ok(), lateStatus: null, cycleChecked: false, record: {}, ahead: "2\n", staged: 0, landed: null });
  m.spawn.mockReset();
  m.spawn.mockImplementation(answer);
  m.runAgent.mockReset();
  m.runAgent.mockResolvedValue({ ok: true, data: {} });
  m.runReview.mockReset();
  m.runReview.mockResolvedValue({ ok: true, verdict: "pass", summary: "fixture review", findings: [] });
  m.runLlmPlanner.mockReset();
  delete process.env.RKS_SKIP_PREFLIGHT;
  errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  errSpy.mockRestore();
  warnSpy.mockRestore();
  if (savedPreflight === undefined) delete process.env.RKS_SKIP_PREFLIGHT;
  else process.env.RKS_SKIP_PREFLIGHT = savedPreflight;
  fs.rmSync(m.root, { recursive: true, force: true });
});

describe("a failed git status stops planning and shipping", () => {
  it("rks_plan stops at its uncommitted-changes check", async () => {
    m.branch = "staging";
    const faults = [...FAULTS, TIMEOUT_FAULT];
    const rows = await underEachFault(faults, "status", plan);
    expect(rows).toEqual(stopped(faults));
    expect(m.runLlmPlanner).not.toHaveBeenCalled();
  });

  it("rks_story_ship stops at its first check", async () => {
    const faults = [...FAULTS, TIMEOUT_FAULT];
    const rows = await underEachFault(faults, "status", storyShip);
    expect(rows).toEqual(stopped(faults));
  });

  it("rks_story_ship stops before review when only the read of its own note fails", async () => {
    const faults = [...FAULTS, NOTE_TIMEOUT_FAULT];
    const rows = await underEachFault(faults, "git status", storyShip, "noteStatus");
    expect(rows).toEqual(stopped(faults));
    expect(m.runReview).not.toHaveBeenCalled();
  });

  it("runShip refuses and does not say there is nothing to ship", async () => {
    const onFeature = await underEachFault(FAULTS, "git status", ship);
    expect(onFeature).toEqual(stopped(FAULTS));
    m.branch = "staging";
    const onStaging = await underEachFault(FAULTS, "git status", ship);
    expect(onStaging).toEqual(stopped(FAULTS));
    m.status = FAULTS[0][1];
    const { text } = await outcome(ship);
    expect(text).not.toContain("No changes to ship");
  });

  it("runGitPR refuses before it pushes or creates a PR", async () => {
    const rows = await underEachFault(FAULTS, "git status", openPr);
    expect(rows).toEqual(stopped(FAULTS));
  });

  it("prepare_and_push refuses, also with commits ahead", async () => {
    m.staged = 1;
    const ahead = await underEachFault(FAULTS, "git status", prepareAndPush);
    expect(ahead).toEqual(stopped(FAULTS));
    m.ahead = "0\n";
    const level = await underEachFault(FAULTS, "git status", prepareAndPush);
    expect(level).toEqual(stopped(FAULTS));
  });

  it("ship_changes refuses, also with commits ahead, and starts no ship agent", async () => {
    const ahead = await underEachFault(FAULTS, "git status", shipChanges);
    expect(ahead).toEqual(stopped(FAULTS));
    m.ahead = "0\n";
    const level = await underEachFault(FAULTS, "git status", shipChanges);
    expect(level).toEqual(stopped(FAULTS));
    expect(m.runAgent).not.toHaveBeenCalled();
  });
});

describe("a failed git status stops a promotion", () => {
  it("runPromote returns a refusal and moves no branch", async () => {
    m.branch = "staging";
    const rows = await underEachFault(FAULTS, "git status", promote);
    expect(rows).toEqual(stopped(FAULTS));
    // A returned refusal with a string error, not a rejection.
    const result = await promote();
    expect(result.ok).toBe(false);
    expect(result.error).toContain("git status");
  });

  it("sync_staging returns the refusal and reports no sync", async () => {
    m.branch = "staging";
    const rows = [];
    for (const [name, status, cause] of FAULTS) {
      m.status = status;
      m.spawn.mockClear();
      const result = await syncStaging();
      const error = String(result.error);
      // sync_staging always ends with a checkout of the branch it is already on.
      const moves = writes().filter((write) => write !== "git checkout staging");
      rows.push([name, error.includes("git status"), error.includes(cause), "synced" in result, moves]);
    }
    expect(rows).toEqual(FAULTS.map(([name]) => [name, true, true, false, []]));
  });

  it("rks_story_ship lists the promote step as skipped with the cause and keeps its outcome", async () => {
    const rows = [];
    for (const [name, status, cause] of FAULTS) {
      m.lateStatus = status;
      const result = await shipWithPromotion();
      const step = result.steps.find((s) => s.step === "promote");
      const reason = String(step?.reason);
      // The delivery's own merge of the feature branch is expected; a promotion would add more.
      const moves = writes().filter((write) => !write.startsWith("git merge rks/feature "));
      rows.push([name, result.ok, result.clean, step?.skipped, reason.includes("git status"), reason.includes(cause), moves]);
    }
    expect(rows).toEqual(FAULTS.map(([name]) => [name, true, null, true, true, true, ["git checkout staging"]]));
  });
});

describe("the read after a finished ship", () => {
  it("reports clean: null with the cause when git status fails", () => {
    m.status = FAULTS[0][1];
    const tree = readResidualTree(() => getUncommittedFiles(m.root, { filterRks: true }));
    expect(tree.clean).toBeNull();
    expect(tree.treeClause).toContain("injected index failure");
  });
});

describe("a successful git status behaves as before", () => {
  it("rks_plan still blocks on an uncommitted file and names it", async () => {
    m.branch = "staging";
    m.status = ok(" M src/app.js\n");
    const result = await plan();
    expect(result.ok).toBe(false);
    expect(result.dirtyFiles).toEqual(["src/app.js"]);
  });

  it("runShip and runGitPR give their usual refusals", async () => {
    m.ahead = "0\n";
    const nothing = await ship();
    expect(nothing.ok).toBe(false);
    expect(nothing.error).toBe("No changes to ship");
    m.status = ok(" M src/app.js\n");
    const dirty = await openPr();
    expect(dirty.ok).toBe(false);
    expect(dirty.error).toBe("Uncommitted changes - commit first");
  });

  it("prepare_and_push and ship_changes refuse an empty ship and go on with a real one", async () => {
    m.ahead = "0\n";
    const emptyPush = await prepareAndPush();
    expect(emptyPush.error).toContain("zero files changed");
    const emptyShip = await shipChanges();
    expect(emptyShip.error).toContain("zero files changed");
    expect(m.runAgent).not.toHaveBeenCalled();
    m.status = ok(" M src/app.js\n");
    m.staged = 1;
    m.landed = { commits: [] };
    const pushed = await prepareAndPush({ files: ["src/app.js"] });
    expect(pushed.committed).toBe(true);
    expect(m.landed.commits).toEqual([["src/app.js"]]);
    await shipChanges();
    expect(m.runAgent).toHaveBeenCalledTimes(1);
  });

  it("the own-note check returns null for a clean, missing or untracked note and reports a changed one", () => {
    const check = () => findOwnStoryNoteUncommitted(m.root, STORY);
    // git prints nothing for a clean note and for one that does not exist.
    expect(check()).toBeNull();
    m.noteStatus = ok(`?? ${NOTE}\n`);
    expect(check()).toBeNull();
    m.noteStatus = ok(` M ${NOTE}\n`);
    expect(check()).toEqual({ path: NOTE, status: " M" });
  });

  it("runPromote refuses a dirty tree and promotes a clean one, also from sync_staging and rks_story_ship", async () => {
    m.branch = "staging";
    m.status = ok(" M src/app.js\n");
    const dirty = await promote();
    expect(dirty.ok).toBe(false);
    expect(dirty.error).toBe("Uncommitted changes - commit or stash first");
    m.status = ok();
    const clean = await promote();
    expect(clean.ok).toBe(true);
    expect(clean.pushed).toBe(true);
    m.branch = "staging";
    const synced = await syncStaging();
    expect(synced.synced).toBe(true);
    const shipped = await shipWithPromotion();
    expect(shipped.ok).toBe(true);
    expect(shipped.clean).toBe(true);
    expect(shipped.steps).toContainEqual({ step: "promote", ok: true, from: "staging", to: "integration" });
  });
});

describe("RKS_SKIP_PREFLIGHT no longer skips the planner repository checks (backlog.fix.preflight-no-env-bypass)", () => {
  const plannerOutcome = () => ({
    prompt: "fixture planner prompt",
    raw: null,
    planSummary: null,
    actions: [],
    status: "error",
    error: "fixture planner stop",
    hasExecutableWithContent: false,
  });

  beforeEach(() => {
    vi.stubEnv("HOME", m.root);
    vi.stubEnv("USERPROFILE", m.root);
    vi.stubEnv("XDG_CONFIG_HOME", path.join(m.root, ".config"));
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("runPlanTool without a second argument refuses a wrong branch with RKS_SKIP_PREFLIGHT=1", async () => {
    process.env.RKS_SKIP_PREFLIGHT = "1";
    m.branch = "rks/feature";
    const result = await plan();
    expect(result.ok).toBe(false);
    expect(result.error).toBe("Plan from base branch 'staging', not 'rks/feature'");
    expect(m.runLlmPlanner).not.toHaveBeenCalled();
  });

  it("runPlanTool without a second argument refuses an uncommitted non-note file with RKS_SKIP_PREFLIGHT=1", async () => {
    process.env.RKS_SKIP_PREFLIGHT = "1";
    m.branch = "staging";
    m.status = ok(" M src/app.js\n");
    const result = await plan();
    expect(result.ok).toBe(false);
    expect(result.dirtyFiles).toEqual(["src/app.js"]);
    expect(m.runLlmPlanner).not.toHaveBeenCalled();
  });

  it("runPlanTool with { checkRepoState: false } does not refuse a wrong branch or an uncommitted file", async () => {
    m.runLlmPlanner.mockResolvedValue(plannerOutcome());
    m.branch = "rks/feature";
    m.status = ok(" M src/app.js\n");
    // Positive control: the same tree is refused when the option is not passed.
    const refused = await outcome(plan);
    expect(refused.text).toContain("Plan from base branch 'staging', not 'rks/feature'");
    const skipped = await outcome(() => runPlanTool({ projectId: "demo", task: "demo task text", autoEmbed: false }, { checkRepoState: false }));
    expect(skipped.text).not.toContain("Plan from base branch");
    expect(skipped.text).not.toContain("uncommitted non-note file");
  });

  it("a checkRepoState field in the rks_plan input does not switch the checks off", async () => {
    m.branch = "rks/feature";
    const result = await runPlanTool({ projectId: "demo", task: "demo task text", autoEmbed: false, checkRepoState: false });
    expect(result.ok).toBe(false);
    expect(result.error).toBe("Plan from base branch 'staging', not 'rks/feature'");
    expect(m.runLlmPlanner).not.toHaveBeenCalled();
  });
});
