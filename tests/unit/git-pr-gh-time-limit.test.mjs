// backlog.fix.git-pr-gh-calls-time-limit
// child_process is mocked: no real git, gh or network process is started. The one real child is a
// local node process with an explicit timeout that also ends itself.
import { describe, it, expect, vi, beforeEach } from "vitest";

const state = vi.hoisted(() => ({ calls: [], gh: {} }));

vi.mock("child_process", async (importOriginal) => ({
  ...(await importOriginal()),
  spawnSync: (cmd, args = [], opts = {}) => {
    state.calls.push({ cmd, args, opts });
    const ok = (stdout = "") => ({ status: 0, stdout, stderr: "", signal: null });
    if (cmd === "gh") return state.gh[args[1]] ?? { status: 1, stdout: "", stderr: "unexpected gh call", signal: null };
    if (args[0] === "rev-parse") return ok("rks/x\n");
    if (args[0] === "rev-list") return ok("1\n");
    if (args[0] === "ls-remote") return ok("abc\trefs/heads/staging\n");
    if (args[0] === "remote") return ok("https://github.com/t/t.git\n");
    return ok();
  },
}));
vi.mock("../../packages/mcp-rks/src/server/git/git-utils.mjs", async (importOriginal) => ({
  ...(await importOriginal()),
  getCurrentBranch: () => "feature/test",
  isGuardrailsOffSession: () => true,
  updateBacklogStatus: () => ({ updated: false }),
}));

import { ensureTelemetryStorage } from "@routekit/telemetry";
import { runGitPR } from "../../packages/mcp-rks/src/server/git/git-workflow.mjs";
import { runShip } from "../../packages/mcp-rks/src/server/git/git-ship.mjs";
import { createShipAgent } from "../../packages/mcp-rks/src/agents/ship.mjs";
import { ghSpawnOptions, GH_SPAWN_TIMEOUT_MS } from "../../packages/mcp-rks/src/server/gh-tools.mjs";
import { makeTempDir } from "../helpers/tmp.mjs";
import fs from "node:fs";
import path from "node:path";

const STORY = "backlog.fix.example";
const URL = "https://github.com/t/t/pull/7";
const ok = (stdout = "") => ({ status: 0, stdout, stderr: "", signal: null });
const failed = (stderr) => ({ status: 1, stdout: "", stderr, signal: null });
const etimedout = () => Object.assign(new Error("spawnSync gh ETIMEDOUT"), { code: "ETIMEDOUT" });
const timedOut = () => ({ status: null, stdout: "", stderr: "", signal: "SIGKILL", error: etimedout() });
const timedOutShapes = () => [timedOut(), { status: 0, stdout: `${URL}\n`, stderr: "", signal: null, error: etimedout() }, { status: null, stdout: "", stderr: "", signal: "SIGTERM" }];
const missing = () => ({ status: null, stdout: null, stderr: null, signal: null, error: Object.assign(new Error("spawnSync gh ENOENT"), { code: "ENOENT" }) });
const ghCalls = (sub) => state.calls.filter((c) => c.cmd === "gh" && c.args[1] === sub);
const gitSubs = () => state.calls.filter((c) => c.cmd === "git").map((c) => c.args[0]);
const created = () => ensureTelemetryStorage().emit.mock.calls.filter((c) => c[0] === "pr.created");

let root;
beforeEach(() => {
  state.calls.length = 0;
  state.gh = { create: ok(`${URL}\n`), merge: ok() };
  ensureTelemetryStorage().emit.mockClear();
  root = makeTempDir("git-pr-time-limit");
  // backlog.fix.ship-refuses-story-changed-since-arch (AC9): runGitPR (directly and through runShip)
  // refuses a linked story with no note, fail closed. The archived counterpart, with no ARCH approval,
  // passes the check; the mocked updateBacklogStatus keeps every later step as before.
  fs.mkdirSync(path.join(root, "notes"), { recursive: true });
  fs.writeFileSync(path.join(root, "notes", "backlog.z_implemented.fix.example.md"), '---\nid: "backlog.z_implemented.fix.example"\n---\n\nbody\n');
});

const open = (opts = {}) => runGitPR({ projectRoot: root, targetBranch: "staging", title: "t", problemId: STORY, ...opts });
const ship = () => runShip({ projectRoot: root, message: "m", problemId: STORY });
const agentTool = (name) => createShipAgent({ projectId: "t", projectRoot: root, storyId: STORY }).tools.find((t) => t.name === name);

describe("runGitPR gh time limit", () => {
  it("passes the time limit, hard kill and no-prompt settings to both calls", async () => {
    await open({ autoMerge: true });
    const calls = [...ghCalls("create"), ...ghCalls("merge")];
    expect(calls).toHaveLength(2);
    for (const { opts } of calls) {
      expect(opts).toMatchObject({ cwd: root, encoding: "utf8", timeout: GH_SPAWN_TIMEOUT_MS, killSignal: "SIGKILL" });
      expect(opts.env).toMatchObject({ PATH: process.env.PATH, GH_PROMPT_DISABLED: "1", GIT_TERMINAL_PROMPT: "0" });
    }
  });

  it("stops a child that ignores the normal stop signal", async () => {
    const { spawnSync: realSpawn } = await vi.importActual("child_process");
    const script = "process.on('SIGTERM', () => {}); setTimeout(() => process.exit(7), 10000);";
    const r = realSpawn(process.execPath, ["-e", script], { ...ghSpawnOptions(root), timeout: 2_000 });
    expect(r.error?.code).toBe("ETIMEDOUT");
    expect(r.signal).toBe("SIGKILL");
    expect(r.status).toBeNull();
  }, 20_000);

  it("a timed-out create is unknown, with one create, no merge and how to check", async () => {
    const shapes = timedOutShapes();
    expect(shapes).toHaveLength(3);
    for (const shape of shapes) {
      state.calls.length = 0;
      state.gh.create = shape;
      const r = await open({ autoMerge: true });
      expect(r).toMatchObject({ ok: false, outcome: "unknown", timeout_at: "gh_pr_create", timeoutMs: GH_SPAWN_TIMEOUT_MS, sourceBranch: "feature/test", targetBranch: "staging" });
      expect(r.url).toBeUndefined();
      expect(r.error).toMatch(/timed out/i);
      expect(r.error).toMatch(/unknown/i);
      expect(r.error).not.toMatch(/fail/i);
      expect(r.hint).toContain("gh pr list --head feature/test --base staging --state all");
      expect(ghCalls("create")).toHaveLength(1);
      expect(ghCalls("merge")).toHaveLength(0);
    }
  });

  it("does not send pr.created after a timed-out create", async () => {
    await open();
    expect(created()).toHaveLength(1);
    ensureTelemetryStorage().emit.mockClear();
    state.gh.create = timedOut();
    await open();
    expect(created()).toHaveLength(0);
  });

  it("a timed-out merge keeps the PR link, is unknown and says how to check", async () => {
    const shapes = timedOutShapes();
    expect(shapes).toHaveLength(3);
    for (const shape of shapes) {
      state.calls.length = 0;
      ensureTelemetryStorage().emit.mockClear();
      state.gh.merge = shape;
      const r = await open({ autoMerge: true });
      expect(r).toMatchObject({ ok: true, url: URL, autoMerge: false, autoMergeOutcome: "unknown" });
      expect(r.autoMergeError).toMatch(/timed out/i);
      expect(r.autoMergeError).toMatch(/unknown/i);
      expect(r.autoMergeHint).toContain(`gh pr view ${URL} --json state,autoMergeRequest`);
      expect(ghCalls("merge")).toHaveLength(1);
      expect(created()).toHaveLength(1);
      expect(Object.keys(created()[0][2]).sort()).toEqual(["autoMerge", "autoMergeError", "mode", "problemId", "reason", "sourceBranch", "targetBranch", "url"]);
    }
  });

  it("a missing gh gives a readable error for both calls", async () => {
    state.gh.create = missing();
    const noCreate = await open();
    expect(noCreate.ok).toBe(false);
    expect(noCreate.error).toBe("PR creation failed: spawnSync gh ENOENT");
    expect(noCreate.outcome).toBeUndefined();
    state.gh = { create: ok(`${URL}\n`), merge: missing() };
    const noMerge = await open({ autoMerge: true });
    expect(noMerge).toMatchObject({ ok: true, autoMerge: false, autoMergeError: "spawnSync gh ENOENT" });
    expect(noMerge.autoMergeOutcome).toBeUndefined();
  });

  it("ordinary success and failure results are unchanged", async () => {
    const base = { ok: true, url: URL, sourceBranch: "feature/test", targetBranch: "staging", squash: true, problemId: STORY, backlogUpdated: false, metadata: { timestamp: expect.any(String) } };
    expect(await open({ autoMerge: true })).toStrictEqual({ ...base, autoMerge: true });
    state.gh.merge = failed("merge refused");
    expect(await open({ autoMerge: true })).toStrictEqual({ ...base, autoMerge: false, autoMergeError: "merge refused" });
    state.gh.create = failed("create refused");
    expect(await open()).toStrictEqual({ ok: false, error: "PR creation failed: create refused" });
  });
});

describe("callers keep an unknown outcome unknown", () => {
  it("runShip reports a timed-out create as unknown and stops", async () => {
    state.gh.create = timedOut();
    const r = await ship();
    expect(r).toMatchObject({ ok: false, outcome: "unknown", timeout_at: "gh_pr_create" });
    expect(r.error).not.toMatch(/fail/i);
    expect(r.hint).toContain("gh pr list --head");
    expect(ghCalls("create")).toHaveLength(1);
    expect(ghCalls("merge")).toHaveLength(0);
    const event = ensureTelemetryStorage().emit.mock.calls.find((c) => c[0] === "ship.failed");
    expect(event[2]).toMatchObject({ step: "pr", outcome: "unknown" });
    state.gh.create = failed("create refused");
    expect((await ship()).error).toMatch(/^PR creation failed/);
  });

  it("runShip reports a timed-out merge as unknown, with the PR link and how to check", async () => {
    state.gh.view = ok(JSON.stringify({ number: 7, commits: [], statusCheckRollup: [] }));
    state.gh.merge = timedOut();
    const r = await ship();
    expect(r).toMatchObject({ ok: false, mergeOutcome: "unknown", timeout_at: "gh_pr_merge", prUrl: URL });
    expect(r.error).not.toMatch(/fail/i);
    expect(r.hint).toContain("gh pr view 7 --json state,mergeCommit");
    expect(ghCalls("merge")).toHaveLength(1);
    expect(gitSubs()).not.toContain("checkout");
    expect(gitSubs()).not.toContain("reset");
    const event = ensureTelemetryStorage().emit.mock.calls.find((c) => c[0] === "ship.failed");
    expect(event[2]).toMatchObject({ step: "merge", mergeOutcome: "unknown" });
    state.gh.merge = failed("merge refused");
    expect((await ship()).error).toBe("Merge failed: merge refused");
  });

  it("create_pr does not create when the existing-PR lookup times out", async () => {
    state.gh.view = timedOut();
    const r = await agentTool("create_pr").execute({});
    expect(r.timeout_at).toBe("gh_pr_view");
    expect(r.error).toMatch(/timed out/i);
    expect(r.created).toBeUndefined();
    expect(ghCalls("create")).toHaveLength(0);
    expect(ghCalls("view")).toHaveLength(1);
    expect(ghCalls("view")[0].opts).toMatchObject({ timeout: GH_SPAWN_TIMEOUT_MS, killSignal: "SIGKILL" });
    expect(ghCalls("view")[0].opts.env).toMatchObject({ GH_PROMPT_DISABLED: "1", GIT_TERMINAL_PROMPT: "0" });
  });

  it("create_pr passes on an unknown create", async () => {
    state.gh.view = failed("no pull requests found");
    state.gh.create = timedOut();
    const r = await agentTool("create_pr").execute({});
    expect(r).toMatchObject({ outcome: "unknown", timeout_at: "gh_pr_create" });
    expect(r.error).not.toMatch(/fail/i);
    expect(r.hint).toContain("gh pr list --head");
    expect(r.created).toBeUndefined();
    expect(ghCalls("create")).toHaveLength(1);
  });

  it("check_pr reports a timeout, not a missing PR", async () => {
    state.gh.view = timedOut();
    const r = await agentTool("check_pr").execute({});
    expect(r.timeout_at).toBe("gh_pr_view");
    expect(r.error).toMatch(/timed out/i);
    expect(r.error).not.toMatch(/No PR found/);
    expect(ghCalls("view")).toHaveLength(1);
    expect(ghCalls("view")[0].opts).toMatchObject({ timeout: GH_SPAWN_TIMEOUT_MS, killSignal: "SIGKILL" });
    expect(ghCalls("view")[0].opts.env).toMatchObject({ GH_PROMPT_DISABLED: "1", GIT_TERMINAL_PROMPT: "0" });
    state.gh.view = failed("no pull requests found");
    expect(await agentTool("check_pr").execute({})).toEqual({ error: "No PR found for current branch" });
  });

  it("merge_pr passes on an unknown merge and how to check", async () => {
    const green = [{ __typename: "CheckRun", name: "ci", status: "COMPLETED", conclusion: "SUCCESS" }];
    state.gh.view = ok(JSON.stringify({ number: 7, state: "OPEN", mergeable: "MERGEABLE", commits: [], statusCheckRollup: green }));
    state.gh.merge = timedOut();
    const r = await agentTool("merge_pr").execute({ prNumber: 7 });
    expect(r).toMatchObject({ mergeOutcome: "unknown", timeout_at: "gh_pr_merge" });
    expect(r.hint).toContain("gh pr view 7 --json state,mergeCommit");
    expect(r.merged).toBeUndefined();
    expect(ghCalls("merge")).toHaveLength(1);
  });
});
