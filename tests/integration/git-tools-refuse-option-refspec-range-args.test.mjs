/**
 * backlog.feat.git-tools-refuse-option-refspec-range-args
 *
 * rks_git_push accepts only one existing local branch and pushes it by the explicit refspec
 * refs/heads/<b>:refs/heads/<b>; rks_cherry_pick, rks_revert, rks_reset and rks_tag accept only a
 * single commit, tag name or pattern, never an option or a range. Every repository here is a temp
 * dir under os.tmpdir() whose origin is a local bare repository: no test reaches a real remote or
 * runs git in this repository. Every spawn carries a timeout.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const state = vi.hoisted(() => ({ root: null }));

// The MCP handlers resolve the project root through loadContext; point it at the temp repo.
vi.mock("../../packages/mcp-rks/src/server/project.mjs", async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, loadContext: async () => ({ record: { root: state.root }, projectJson: {} }) };
});

// Pass-through spy on the runGit that tools/git-push.mjs uses, so the push argv is observed.
vi.mock("../../packages/mcp-rks/src/utils/git.mjs", async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, runGit: vi.fn((root, args) => actual.runGit(root, args)) };
});

const { runGitPush } = await import("../../packages/mcp-rks/src/tools/git-push.mjs");
const { refuseNonLocalBranch, refuseNonLocalBranchArgument, resolveSingleCommit, runGitCherryPick, runGitRevert, runGitReset, runGitTag } = await import("../../packages/mcp-rks/src/server/git/git-core.mjs");
const { runGit: runGitSpy } = await import("../../packages/mcp-rks/src/utils/git.mjs");
const { registerGitHandlers } = await import("../../packages/mcp-rks/src/server/handlers/git.mjs");
const { createGitAgent } = await import("../../packages/mcp-rks/src/agents/git.mjs");

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../packages/mcp-rks/src");
const GIT_TIMEOUT_MS = 15_000;
const PROV_LINE = "Rks-Provenance: v1 session=none tool=rks_git_commit client=c via=mcp actor=a run=none";
const ENV_KEYS = ["RKS_VIA", "RKS_VIA_DEFAULT", "RKS_ACTOR", "RKS_DISPATCH_RUN_ID", "GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL", "GIT_CONFIG_GLOBAL", "GIT_CONFIG_NOSYSTEM"];
const saved = {};
const dirs = [];

function git(cwd, args, { allowFail = false } = {}) {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", timeout: GIT_TIMEOUT_MS });
  if (r.error) throw r.error;
  if (!allowFail && r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
  return r;
}
const out = (cwd, args) => git(cwd, args).stdout.trim();
const head = (cwd) => out(cwd, ["rev-parse", "HEAD"]);
const commitCount = (cwd) => Number(out(cwd, ["rev-list", "--count", "HEAD"]));
const porcelain = (cwd) => out(cwd, ["status", "--porcelain"]);
const tags = (cwd) => out(cwd, ["tag", "-l"]).split("\n").filter(Boolean);
const lastBody = (cwd) => git(cwd, ["log", "-1", "--format=%B"]).stdout;
const provLines = (text) => String(text).split("\n").filter((l) => l.startsWith("Rks-Provenance: v1 "));
const remoteRefs = (bare) => out(bare, ["for-each-ref", "--format=%(refname) %(objectname)"]);
const pushCalls = () => runGitSpy.mock.calls.filter(([, args]) => Array.isArray(args) && args[0] === "push");
const gitFile = (cwd, name) => fs.existsSync(path.join(cwd, ".git", name));

function tmp(prefix) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  dirs.push(d);
  return d;
}

function commitFile(cwd, file, content, message, extra = []) {
  fs.writeFileSync(path.join(cwd, file), content);
  git(cwd, ["add", file]);
  git(cwd, ["commit", "-q", "-m", message, ...extra]);
  return head(cwd);
}

// A work repo on main (c1, c2, c3) whose origin is a local bare repository holding main.
function makeRepo() {
  const base = tmp("rks-refuse-args-");
  const bare = path.join(base, "origin.git");
  const work = path.join(base, "work");
  git(base, ["init", "-q", "--bare", "--initial-branch", "main", bare]);
  git(base, ["init", "-q", "--initial-branch", "main", work]);
  git(work, ["remote", "add", "origin", bare]);
  const c1 = commitFile(work, "a.txt", "base\n", "c1");
  const c2 = commitFile(work, "a.txt", "two\n", "c2");
  const c3 = commitFile(work, "b.txt", "three\n", "c3");
  git(work, ["push", "-q", "origin", "refs/heads/main:refs/heads/main"]);
  return { base, bare, work, c1, c2, c3 };
}

// One commit on a side branch; the work tree is left on main.
function withSide(r, file, content, message, extra = []) {
  git(r.work, ["checkout", "-q", "-b", "side"]);
  const side = commitFile(r.work, file, content, message, extra);
  git(r.work, ["checkout", "-q", "main"]);
  return side;
}

const SCHEMA_KEYS = ["stashSchema", "restoreSchema", "resetSchema", "revertSchema", "tagSchema", "cherryPickSchema", "gitBranchSchema", "checkoutSchema", "branchDeleteSchema", "branchRepairSchema", "gitCommitSchema", "gitPushSchema"];
function registeredHandlers() {
  const map = new Map();
  const passthrough = { parse: (x) => x };
  registerGitHandlers({ registerHandler: (name, fn) => map.set(name, fn) }, Object.fromEntries(SCHEMA_KEYS.map((k) => [k, passthrough])));
  return map;
}
async function callHandler(map, name, args) {
  const res = await map.get(name)({ projectId: "refuse-args-fixture", ...args }, {});
  return JSON.parse(res.content[0].text);
}

beforeAll(() => {
  for (const k of ENV_KEYS) saved[k] = process.env[k];
  for (const k of ENV_KEYS.slice(0, 8)) delete process.env[k];
  const cfg = path.join(tmp("rks-refuse-args-cfg-"), "gitconfig");
  fs.writeFileSync(cfg, "[user]\n\tname = Refuse Args Test\n\temail = refuse-args@test.invalid\n[commit]\n\tgpgsign = false\n[tag]\n\tgpgsign = false\n");
  process.env.GIT_CONFIG_GLOBAL = cfg;
  process.env.GIT_CONFIG_NOSYSTEM = "1";
});

afterAll(() => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
});

describe("rks_git_push accepts only one existing local branch (AC1-AC3)", { timeout: 60_000 }, () => {
  it("AC1 refuses refspec, option and detached-HEAD values with not_a_local_branch before any git push, and no origin ref changes", () => {
    const r = makeRepo();
    git(r.work, ["checkout", "-q", "-b", "feature/x"]);
    commitFile(r.work, "c.txt", "feature\n", "feature work");
    git(r.work, ["tag", "t-local"]);
    const before = remoteRefs(r.bare);
    runGitSpy.mockClear();
    const values = ["HEAD:main", "+HEAD:main", "feature/x:main", ":main", "refs/heads/main", "--all", "--mirror", "--tags", "--force", "+feature/x"];
    const results = values.map((branch) => runGitPush(r.work, { branch }));
    git(r.work, ["checkout", "-q", "--detach"]);
    results.push(runGitPush(r.work));
    const expected = [...values, "HEAD"];
    expect(results.map((x) => [x.ok, x.reason, x.argument])).toEqual(expected.map(() => [false, "not_a_local_branch", "branch"]));
    expect(results.map((x) => x.value)).toEqual(expected);
    expect(results.map((x) => [String(x.error).includes("rks_git_push"), String(x.error).includes("branch"), String(x.error).includes("rks_checkout")])).toEqual(expected.map(() => [true, true, false]));
    expect(pushCalls()).toEqual([]);
    expect(remoteRefs(r.bare)).toBe(before);
  });

  it("AC1 refuseNonLocalBranchArgument returns null for an existing local branch and a refusal naming its tool and argument otherwise, and refuseNonLocalBranch keeps its rks_checkout text", () => {
    const r = makeRepo();
    git(r.work, ["branch", "feature/x"]);
    expect(refuseNonLocalBranchArgument(r.work, "feature/x")).toBeNull();
    expect(refuseNonLocalBranchArgument(r.work, "main", { tool: "git_merge", argument: "targetBranch" })).toBeNull();
    const values = ["HEAD:main", "+feature/x", "--all", "no-such-branch", "refs/heads/main"];
    const got = values.map((v) => refuseNonLocalBranchArgument(r.work, v, { tool: "git_merge", argument: "targetBranch" }));
    expect(got.map((x) => [x.ok, x.reason, x.argument, x.value])).toEqual(values.map((v) => [false, "not_a_local_branch", "targetBranch", v]));
    expect(got.map((x) => [x.error.includes("git_merge"), x.error.includes("targetBranch"), x.error.includes("rks_checkout"), typeof x.hint === "string" && x.hint.length > 0])).toEqual(values.map(() => [true, true, false, true]));
    expect(refuseNonLocalBranch(r.work, "--all").error).toContain("rks_checkout accepts only a local branch name");
  });

  it("AC2 pushes an existing feature branch by the explicit refspec refs/heads/<b>:refs/heads/<b> and returns ok, branch and remote", () => {
    const r = makeRepo();
    git(r.work, ["checkout", "-q", "-b", "feature/x"]);
    const tip = commitFile(r.work, "c.txt", "feature\n", "feature work");
    git(r.work, ["tag", "feature/x", r.c3]);
    git(r.work, ["config", "remote.origin.push", "refs/heads/*:refs/heads/hijacked/*"]);
    runGitSpy.mockClear();
    const res = runGitPush(r.work, { branch: "feature/x" });
    expect(res).toMatchObject({ ok: true, branch: "feature/x", remote: "origin" });
    expect(runGitSpy).toHaveBeenCalledWith(r.work, ["push", "origin", "refs/heads/feature/x:refs/heads/feature/x"]);
    expect(out(r.bare, ["rev-parse", "refs/heads/feature/x"])).toBe(tip);
    expect(git(r.bare, ["show-ref", "--verify", "--quiet", "refs/heads/hijacked/feature/x"], { allowFail: true }).status).not.toBe(0);
    expect(tip).not.toBe(r.c3);
    expect(git(r.bare, ["show-ref", "--verify", "--quiet", "refs/tags/feature/x"], { allowFail: true }).status).not.toBe(0);
  });

  it("AC3 still refuses pushing the local branch main through assertNotProtectedBranch and leaves origin unchanged", () => {
    const r = makeRepo();
    commitFile(r.work, "d.txt", "local only\n", "local main work");
    const before = remoteRefs(r.bare);
    runGitSpy.mockClear();
    expect(() => runGitPush(r.work, { branch: "main" })).toThrow(/protected branch 'main'/);
    expect(pushCalls()).toEqual([]);
    expect(remoteRefs(r.bare)).toBe(before);
  });
});

describe("resolveSingleCommit (AC4)", { timeout: 60_000 }, () => {
  it("AC4 refuses non-strings, blanks, whitespace, control characters, option and range shapes and unresolvable names without throwing", () => {
    const r = makeRepo();
    const values = [undefined, null, 42, "", "   ", "HEAD ~1", "HEAD\t", "HEAD\u0007", "-n", "--all", "^HEAD", `${r.c1}..${r.c2}`, `${r.c1}...${r.c2}`, "HEAD^!", "HEAD^@", "HEAD^-", "no-such-ref"];
    const results = values.map((v) => resolveSingleCommit(r.work, v));
    expect(results.map((x) => [x.ok, x.reason, x.argument])).toEqual(values.map(() => [false, "not_a_single_commit", "commit"]));
    expect(results.map((x) => x.value)).toEqual(values);
    const empty = tmp("rks-refuse-args-unborn-");
    git(empty, ["init", "-q"]);
    expect(resolveSingleCommit(empty, "HEAD", "target")).toMatchObject({ ok: false, reason: "not_a_single_commit", argument: "target", value: "HEAD" });
  });

  it("AC4 resolves HEAD, HEAD~1, a short SHA and a full SHA to the full SHA and echoes the argument name", () => {
    const r = makeRepo();
    const got = ["HEAD", "HEAD~1", r.c1.slice(0, 7), r.c1].map((v) => resolveSingleCommit(r.work, v, "target"));
    expect(got).toEqual([{ ok: true, sha: r.c3 }, { ok: true, sha: r.c2 }, { ok: true, sha: r.c1 }, { ok: true, sha: r.c1 }]);
    expect(resolveSingleCommit(r.work, "-x", "target").argument).toBe("target");
  });
});

describe("rks_cherry_pick takes one commit (AC5, AC11)", { timeout: 60_000 }, () => {
  it("AC5 refuses ranges, options and unknown names with not_a_single_commit and makes no commit and no index change", async () => {
    const r = makeRepo();
    const side = withSide(r, "s.txt", "side\n", "feat: side");
    const before = head(r.work);
    const count = commitCount(r.work);
    const values = [`${r.c3}..${side}`, `${r.c3}...${side}`, `${side}^!`, "-n", "--continue", "no-such-ref"];
    const results = [];
    for (const commit of values) results.push(await runGitCherryPick({ projectRoot: r.work, commit }));
    expect(results.map((x) => [x.ok, x.reason, x.value])).toEqual(values.map((v) => [false, "not_a_single_commit", v]));
    expect(head(r.work)).toBe(before);
    expect(commitCount(r.work)).toBe(count);
    expect(porcelain(r.work)).toBe("");
  });

  it("AC5 picks a single commit by its resolved SHA and stamps exactly one Rks-Provenance line", async () => {
    const r = makeRepo();
    const side = withSide(r, "s.txt", "side\n", "feat: side");
    const short = side.slice(0, 7);
    const res = await runGitCherryPick({ projectRoot: r.work, commit: short });
    expect(res.ok, JSON.stringify(res)).toBe(true);
    expect(res.sourceCommit).toBe(short);
    expect(res.resolvedCommit).toBe(side);
    expect(out(r.work, ["log", "-1", "--format=%s"])).toBe("feat: side");
    expect(provLines(lastBody(r.work))).toHaveLength(1);
  });

  it("AC5 adds no second Rks-Provenance line when the source commit already carries one", async () => {
    const r = makeRepo();
    const stamped = withSide(r, "s.txt", "side\n", "feat: stamped", ["-m", PROV_LINE]);
    const res = await runGitCherryPick({ projectRoot: r.work, commit: stamped });
    expect(res.ok, JSON.stringify(res)).toBe(true);
    expect(provLines(lastBody(r.work))).toEqual([PROV_LINE]);
  });

  it("AC11 abort with no commit, or with a commit the helper would refuse, returns action abort and restores HEAD with no commit created", async () => {
    const outcomes = [];
    for (const extra of [{}, { commit: "A..B" }, { commit: "--continue" }]) {
      const r = makeRepo();
      const side = withSide(r, "a.txt", "side\n", "side change");
      const before = commitFile(r.work, "a.txt", "main\n", "main change");
      const count = commitCount(r.work);
      await runGitCherryPick({ projectRoot: r.work, commit: side });
      const inProgress = gitFile(r.work, "CHERRY_PICK_HEAD");
      const res = await runGitCherryPick({ projectRoot: r.work, abort: true, ...extra });
      outcomes.push([inProgress, res.ok, res.action, res.reason, head(r.work) === before, commitCount(r.work) === count, porcelain(r.work), gitFile(r.work, "CHERRY_PICK_HEAD")]);
    }
    expect(outcomes).toEqual([0, 1, 2].map(() => [true, true, "abort", undefined, true, true, "", false]));
  });

  it("AC11 runGitCherryPick source keeps the abort branch above resolveSingleCommit, and resolveSingleCommit above the cherry-pick args line", () => {
    const src = fs.readFileSync(path.join(SRC, "server/git/git-core.mjs"), "utf8");
    const start = src.indexOf("export async function runGitCherryPick(");
    const end = src.indexOf("\nexport ", start + 1);
    const body = src.slice(start, end === -1 ? undefined : end);
    const abortAt = body.indexOf("if (abort) {");
    const resolveAt = body.indexOf("resolveSingleCommit(");
    const argsAt = body.indexOf("const args = ['cherry-pick'];");
    expect(start).toBeGreaterThan(-1);
    expect(abortAt).toBeGreaterThan(-1);
    expect(resolveAt).toBeGreaterThan(abortAt);
    expect(argsAt).toBeGreaterThan(resolveAt);
  });
});

describe("rks_revert takes one commit (AC6)", { timeout: 60_000 }, () => {
  it("AC6 refuses ranges, options and unknown names with not_a_single_commit before any git write", async () => {
    const r = makeRepo();
    const before = head(r.work);
    const count = commitCount(r.work);
    const values = [`${r.c1}..${r.c3}`, `${r.c1}...${r.c3}`, `${r.c3}^!`, "-n", "--continue", "no-such-ref"];
    const results = [];
    for (const commit of values) results.push(await runGitRevert({ projectRoot: r.work, commit }));
    expect(results.map((x) => [x.ok, x.reason, x.value])).toEqual(values.map((v) => [false, "not_a_single_commit", v]));
    expect(head(r.work)).toBe(before);
    expect(commitCount(r.work)).toBe(count);
    expect(porcelain(r.work)).toBe("");
    expect(gitFile(r.work, "REVERT_HEAD")).toBe(false);
  });

  it("AC6 reverts a single commit by its resolved SHA", async () => {
    const r = makeRepo();
    const short = r.c3.slice(0, 7);
    const res = await runGitRevert({ projectRoot: r.work, commit: short });
    expect(res.ok, JSON.stringify(res)).toBe(true);
    expect(res.originalCommit).toBe(short);
    expect(res.resolvedCommit).toBe(r.c3);
    expect(fs.existsSync(path.join(r.work, "b.txt"))).toBe(false);
    expect(out(r.work, ["log", "-1", "--format=%s"])).toBe('Revert "c3"');
  });
});

describe("rks_reset target takes one commit (AC7)", { timeout: 60_000 }, () => {
  it("AC7 refuses target --hard under mode mixed and other refused targets, leaving HEAD and the working tree unchanged", async () => {
    const r = makeRepo();
    fs.writeFileSync(path.join(r.work, "a.txt"), "uncommitted\n");
    const before = head(r.work);
    const values = ["--hard", `${r.c1}..${r.c3}`, "-q", "no-such-ref"];
    const results = [];
    for (const target of values) results.push(await runGitReset({ projectRoot: r.work, mode: "mixed", target }));
    expect(results.map((x) => [x.ok, x.reason, x.argument, x.value])).toEqual(values.map((v) => [false, "not_a_single_commit", "target", v]));
    expect(head(r.work)).toBe(before);
    expect(fs.readFileSync(path.join(r.work, "a.txt"), "utf8")).toBe("uncommitted\n");
  });

  it("AC7 still refuses mode hard without confirm and still resets to HEAD~1", async () => {
    const r = makeRepo();
    const noConfirm = await runGitReset({ projectRoot: r.work, mode: "hard", target: "HEAD~1" });
    expect(noConfirm.ok).toBe(false);
    expect(noConfirm.error).toMatch(/confirm/);
    expect(head(r.work)).toBe(r.c3);
    const res = await runGitReset({ projectRoot: r.work, mode: "soft", target: "HEAD~1" });
    expect(res.ok, JSON.stringify(res)).toBe(true);
    expect(res.target).toBe("HEAD~1");
    expect(head(r.work)).toBe(r.c2);
  });
});

describe("rks_tag names, commits and patterns (AC8)", { timeout: 60_000 }, () => {
  it("AC8 create refuses an option-shaped or invalid name and a refused commit, and v1.0.0 survives name -d with commit v1.0.0", async () => {
    const r = makeRepo();
    git(r.work, ["tag", "v1.0.0"]);
    const cases = [
      [{ name: "-d", commit: "v1.0.0" }, "not_a_tag_name"],
      [{ name: "--delete" }, "not_a_tag_name"],
      [{ name: "bad..name" }, "not_a_tag_name"],
      [{ name: "has:colon" }, "not_a_tag_name"],
      [{ name: "ok-tag", commit: `${r.c1}..${r.c3}` }, "not_a_single_commit"],
      [{ name: "ok-tag", commit: "--all" }, "not_a_single_commit"],
    ];
    const results = [];
    for (const [args] of cases) results.push(await runGitTag({ projectRoot: r.work, action: "create", productionBranch: "main", ...args }));
    expect(results.map((x) => [x.ok, x.reason])).toEqual(cases.map(([, reason]) => [false, reason]));
    expect(tags(r.work)).toEqual(["v1.0.0"]);
  });

  it("AC8 delete refuses an option-shaped, invalid or missing name and list refuses an option-shaped pattern", async () => {
    const r = makeRepo();
    git(r.work, ["tag", "v1.0.0"]);
    const names = ["-d", "--list", "bad..name", "no-such-tag"];
    const del = [];
    for (const name of names) del.push(await runGitTag({ projectRoot: r.work, action: "delete", name }));
    const list = await runGitTag({ projectRoot: r.work, action: "list", pattern: "--contains" });
    expect(del.map((x) => [x.ok, x.reason, x.argument])).toEqual(names.map(() => [false, "not_a_tag_name", "name"]));
    expect([list.ok, list.reason, list.argument]).toEqual([false, "not_a_tag_pattern", "pattern"]);
    expect(tags(r.work)).toEqual(["v1.0.0"]);
    const okDelete = await runGitTag({ projectRoot: r.work, action: "delete", name: "v1.0.0" });
    expect(okDelete.ok, JSON.stringify(okDelete)).toBe(true);
    expect(tags(r.work)).toEqual([]);
  });

  it("AC8 the version-tag branch guard still refuses v2.0.0 off the production branch", async () => {
    const r = makeRepo();
    git(r.work, ["checkout", "-q", "-b", "staging"]);
    const res = await runGitTag({ projectRoot: r.work, action: "create", name: "v2.0.0", productionBranch: "main" });
    expect(res.ok).toBe(false);
    expect(res.error).toContain("main");
    expect(res.error).toContain("staging");
    expect(tags(r.work)).toEqual([]);
  });

  it("AC8 create refuses a name an existing local branch has, version-shaped or not, and still creates a name no branch has", async () => {
    const r = makeRepo();
    const names = ["feature/x", "staging", "v9.9.9"];
    for (const b of names) git(r.work, ["branch", b]);
    const results = [];
    for (const name of names) results.push(await runGitTag({ projectRoot: r.work, action: "create", name, productionBranch: "main" }));
    expect(results.map((x) => [x.ok, x.reason, x.argument, x.value])).toEqual(names.map((n) => [false, "not_a_tag_name", "name", n]));
    expect(names.map((n) => git(r.work, ["show-ref", "--verify", "--quiet", "refs/tags/" + n], { allowFail: true }).status === 0)).toEqual([false, false, false]);
    const created = await runGitTag({ projectRoot: r.work, action: "create", name: "build-123", productionBranch: "main" });
    expect(created.ok, JSON.stringify(created)).toBe(true);
    expect(tags(r.work)).toEqual(["build-123"]);
  });
});

describe("both entry points refuse (AC9)", { timeout: 60_000 }, () => {
  it("AC9 the MCP handlers rks_reset, rks_cherry_pick, rks_revert, rks_tag and rks_git_push return the refusals", async () => {
    const r = makeRepo();
    state.root = r.work;
    const map = registeredHandlers();
    const before = head(r.work);
    const got = [
      await callHandler(map, "rks_reset", { mode: "mixed", target: "--hard" }),
      await callHandler(map, "rks_cherry_pick", { commit: `${r.c1}..${r.c3}` }),
      await callHandler(map, "rks_revert", { commit: "-n" }),
      await callHandler(map, "rks_tag", { action: "create", name: "-d", commit: "HEAD" }),
      await callHandler(map, "rks_git_push", { branch: "HEAD:main" }),
    ];
    expect(got.map((x) => [x.ok, x.reason])).toEqual([
      [false, "not_a_single_commit"],
      [false, "not_a_single_commit"],
      [false, "not_a_single_commit"],
      [false, "not_a_tag_name"],
      [false, "not_a_local_branch"],
    ]);
    expect(head(r.work)).toBe(before);
  });

  it("AC9 the git agent tools git_reset, git_cherry_pick and git_tag return the refusals", async () => {
    const r = makeRepo();
    const agent = createGitAgent({ projectId: "refuse-args-fixture", request: "r", projectRoot: r.work });
    const tool = (name) => agent.tools.find((t) => t.name === name);
    const before = head(r.work);
    const got = [
      await tool("git_reset").execute({ mode: "mixed", target: "--hard" }),
      await tool("git_cherry_pick").execute({ commit: `${r.c1}..${r.c3}` }),
      await tool("git_tag").execute({ action: "delete", name: "-d" }),
    ];
    expect(got.map((x) => [x.ok, x.reason])).toEqual([
      [false, "not_a_single_commit"],
      [false, "not_a_single_commit"],
      [false, "not_a_tag_name"],
    ]);
    expect(head(r.work)).toBe(before);
  });
});

describe("refusal and success shapes (AC10)", { timeout: 60_000 }, () => {
  it("AC10 every refusal carries ok, reason, argument, value, error and hint, and error names the argument", async () => {
    const r = makeRepo();
    const refusals = [
      runGitPush(r.work, { branch: "--all" }),
      resolveSingleCommit(r.work, "A..B", "commit"),
      await runGitCherryPick({ projectRoot: r.work, commit: "-n" }),
      await runGitRevert({ projectRoot: r.work, commit: "A..B" }),
      await runGitReset({ projectRoot: r.work, mode: "mixed", target: "--hard" }),
      await runGitTag({ projectRoot: r.work, action: "create", name: "-d" }),
      await runGitTag({ projectRoot: r.work, action: "create", name: "ok-tag", message: 42 }),
      await runGitTag({ projectRoot: r.work, action: "list", pattern: "--contains" }),
      await runGitTag({ projectRoot: r.work, action: "create", name: "main" }),
    ];
    const shape = refusals.map((x) => ({
      ok: x.ok,
      keys: ["reason", "argument", "value", "error", "hint"].every((k) => k in x),
      errorNamesArgument: typeof x.error === "string" && x.error.includes(String(x.argument)),
      hint: typeof x.hint === "string" && x.hint.length > 0,
    }));
    expect(shape).toEqual(refusals.map(() => ({ ok: false, keys: true, errorNamesArgument: true, hint: true })));
    expect(refusals.map((x) => x.argument)).toEqual(["branch", "commit", "commit", "commit", "target", "name", "message", "pattern", "name"]);
    expect(refusals.map((x) => x.reason)).toEqual(["not_a_local_branch", "not_a_single_commit", "not_a_single_commit", "not_a_single_commit", "not_a_single_commit", "not_a_tag_name", "not_a_tag_name", "not_a_tag_pattern", "not_a_tag_name"]);
  });

  it("AC10 success results keep the caller string and add resolvedCommit", async () => {
    const r = makeRepo();
    const side = withSide(r, "s.txt", "side\n", "feat: side");
    const pick = await runGitCherryPick({ projectRoot: r.work, commit: "side", noCommit: true });
    git(r.work, ["reset", "-q", "--hard", "HEAD"]);
    const revert = await runGitRevert({ projectRoot: r.work, commit: "HEAD", noCommit: true });
    git(r.work, ["reset", "-q", "--hard", "HEAD"]);
    const reset = await runGitReset({ projectRoot: r.work, mode: "soft", target: "HEAD~1" });
    expect([pick.ok, pick.sourceCommit, pick.resolvedCommit]).toEqual([true, "side", side]);
    expect([revert.ok, revert.originalCommit, revert.resolvedCommit]).toEqual([true, "HEAD", r.c3]);
    expect([reset.ok, reset.target, reset.resolvedCommit]).toEqual([true, "HEAD~1", r.c2]);
  });
});

describe("modes that take no caller argument (AC12)", { timeout: 60_000 }, () => {
  it("AC12 reset with no target resets to HEAD in soft, mixed and hard modes and returns target HEAD", async () => {
    const r = makeRepo();
    fs.writeFileSync(path.join(r.work, "a.txt"), "dirty\n");
    git(r.work, ["add", "a.txt"]);
    const soft = await runGitReset({ projectRoot: r.work, mode: "soft" });
    const afterSoft = porcelain(r.work);
    const mixed = await runGitReset({ projectRoot: r.work, mode: "mixed" });
    const afterMixed = porcelain(r.work);
    const hard = await runGitReset({ projectRoot: r.work, mode: "hard", confirm: true });
    expect([soft, mixed, hard].map((x) => [x.ok, x.target])).toEqual([0, 1, 2].map(() => [true, "HEAD"]));
    expect(afterSoft).toBe("M  a.txt");
    expect(afterMixed).toBe("M a.txt");
    expect(porcelain(r.work)).toBe("");
    expect(head(r.work)).toBe(r.c3);
  });

  it("AC12 reset with target empty string or null is refused with not_a_single_commit", async () => {
    const r = makeRepo();
    fs.writeFileSync(path.join(r.work, "a.txt"), "dirty\n");
    const got = [
      await runGitReset({ projectRoot: r.work, mode: "hard", confirm: true, target: "" }),
      await runGitReset({ projectRoot: r.work, mode: "hard", confirm: true, target: null }),
    ];
    expect(got.map((x) => [x.ok, x.reason])).toEqual([[false, "not_a_single_commit"], [false, "not_a_single_commit"]]);
    expect(fs.readFileSync(path.join(r.work, "a.txt"), "utf8")).toBe("dirty\n");
  });

  it("AC12 revert with no commit is refused with not_a_single_commit and runs no git write", async () => {
    const r = makeRepo();
    const res = await runGitRevert({ projectRoot: r.work });
    expect([res.ok, res.reason, res.argument]).toEqual([false, "not_a_single_commit", "commit"]);
    expect(head(r.work)).toBe(r.c3);
    expect(porcelain(r.work)).toBe("");
  });

  it("AC12 tag list with no pattern lists tags and a non-string pattern is refused with not_a_tag_pattern", async () => {
    const r = makeRepo();
    git(r.work, ["tag", "v1.0.0"]);
    git(r.work, ["tag", "build-1"]);
    const all = await runGitTag({ projectRoot: r.work, action: "list" });
    const bad = await runGitTag({ projectRoot: r.work, action: "list", pattern: 42 });
    expect(all.ok).toBe(true);
    expect([...all.tags].sort()).toEqual(["build-1", "v1.0.0"]);
    expect([bad.ok, bad.reason]).toEqual([false, "not_a_tag_pattern"]);
  });

  it("AC12 tag create with no commit tags HEAD", async () => {
    const r = makeRepo();
    const res = await runGitTag({ projectRoot: r.work, action: "create", name: "build-1", productionBranch: "main" });
    expect(res.ok, JSON.stringify(res)).toBe(true);
    expect(out(r.work, ["rev-parse", "build-1^{commit}"])).toBe(r.c3);
  });

  it("AC12 tag create with message -d makes an annotated tag whose message is -d, v1.0.0 survives, and a non-string message is refused", async () => {
    const r = makeRepo();
    git(r.work, ["tag", "v1.0.0"]);
    const res = await runGitTag({ projectRoot: r.work, action: "create", name: "note-tag", message: "-d", productionBranch: "main" });
    const bad = await runGitTag({ projectRoot: r.work, action: "create", name: "other-tag", message: 42, productionBranch: "main" });
    expect([res.ok, res.annotated]).toEqual([true, true]);
    expect(out(r.work, ["cat-file", "-t", "note-tag"])).toBe("tag");
    expect(out(r.work, ["tag", "-l", "--format=%(contents)", "note-tag"])).toBe("-d");
    expect([bad.ok, bad.reason, bad.argument]).toEqual([false, "not_a_tag_name", "message"]);
    expect(tags(r.work).sort()).toEqual(["note-tag", "v1.0.0"]);
  });
});
