import { describe, it, expect, beforeEach, afterEach, vi, beforeAll, afterAll } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { makeTempDir } from "../helpers/tmp.mjs";

// Mock only the ONNX/Xenova embedding step, NOT commitAndEmbed itself.
// Mocking commitAndEmbed skips the real `git commit` and breaks the four
// assertions on `committedFiles()` (which shells out to `git diff --name-only
// HEAD~1 HEAD`). Mocking one layer deeper at runRagEmbed leaves real git
// semantics intact and only short-circuits the embedding pipeline.
vi.mock('@routekit/rag/tools', () => ({
  runRagEmbed: vi.fn().mockResolvedValue({ ok: true, addedEmbeddings: 0, removedCount: 0 }),
}));

import { runGitCommit } from "../../packages/mcp-rks/src/server/git/git-workflow.mjs";
import { runShip } from "../../packages/mcp-rks/src/server/git/git-ship.mjs";
import { createGitAgent } from "../../packages/mcp-rks/src/agents/git.mjs";

// backlog.fix.bare-commit-refuses-guard-paths: runShip reads the story's guard clearance. A test may replace
// checkGuardClearance through guardClearanceMock.impl; otherwise the original runs. Every other export,
// classifyProject included, is the original.
const guardClearanceMock = vi.hoisted(() => ({ impl: null }));
vi.mock("../../packages/mcp-rks/src/shared/guard-review-store.mjs", async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    checkGuardClearance: (...args) => (guardClearanceMock.impl ? guardClearanceMock.impl(...args) : actual.checkGuardClearance(...args)),
  };
});

// Every git spawn in this file carries an explicit timeout so a wedged git
// process fails the test instead of hanging the run.
const GIT_TIMEOUT_MS = 15_000;

// backlog.fix.test-module-git-env-temp-home-sweep: the env is built from process.env at spawn time, so it
// carries the file's temp HOME.
const GIT_ENV = () => ({
  ...process.env,
  GIT_AUTHOR_NAME: "test", GIT_AUTHOR_EMAIL: "test@test.com",
  GIT_COMMITTER_NAME: "test", GIT_COMMITTER_EMAIL: "test@test.com",
});

// HOME (with XDG_CONFIG_HOME inside it, and GIT_CONFIG_GLOBAL unset) is a temp dir for every git spawn this
// file makes or causes; code under test and the env-less spawns inherit process.env. Set before any spawn,
// restored after the file (deleted when it was unset), and the temp dir removed.
let sweepSavedHome;
let sweepSavedEnv;
let sweepTempHome;
beforeAll(() => {
  sweepSavedHome = process.env.HOME;
  sweepSavedEnv = { XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL, USERPROFILE: process.env.USERPROFILE };
  sweepTempHome = fs.mkdtempSync(path.join(os.tmpdir(), "rks-git-env-home-"));
  process.env.HOME = sweepTempHome;
  process.env.XDG_CONFIG_HOME = path.join(sweepTempHome, ".config");
  process.env.USERPROFILE = sweepTempHome;
  delete process.env.GIT_CONFIG_GLOBAL;
});
afterAll(() => {
  if (sweepSavedHome === undefined) delete process.env.HOME; else process.env.HOME = sweepSavedHome;
  for (const [key, value] of Object.entries(sweepSavedEnv || {})) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  if (sweepTempHome) fs.rmSync(sweepTempHome, { recursive: true, force: true });
});

function initRepo(dir) {
  fs.mkdirSync(dir, { recursive: true });
  spawnSync("git", ["init", "-b", "feature/test"], { cwd: dir, timeout: GIT_TIMEOUT_MS });
  spawnSync("git", ["config", "user.email", "test@test.com"], { cwd: dir, timeout: GIT_TIMEOUT_MS });
  spawnSync("git", ["config", "user.name", "Test"], { cwd: dir, timeout: GIT_TIMEOUT_MS });
  fs.writeFileSync(path.join(dir, "init.txt"), "init");
  spawnSync("git", ["add", "."], { cwd: dir, timeout: GIT_TIMEOUT_MS });
  spawnSync("git", [
    "commit", "-m", "init",
    "--author", "Test <test@test.com>",
  ], {
    cwd: dir,
    timeout: GIT_TIMEOUT_MS,
    env: GIT_ENV(),
  });
}

function committedFiles(dir) {
  const result = spawnSync("git", ["diff", "--name-only", "HEAD~1", "HEAD"], { cwd: dir, encoding: "utf8", timeout: GIT_TIMEOUT_MS });
  return result.stdout.trim().split("\n").filter(Boolean);
}

// Run git in the temp repo, throwing on spawn error or non-zero exit.
function git(dir, args) {
  const result = spawnSync("git", args, { cwd: dir, encoding: "utf8", timeout: GIT_TIMEOUT_MS, env: GIT_ENV() });
  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
  }
  return result.stdout;
}

// Commit tracked files p, q, r and s on top of the init commit so tests can
// delete or modify them afterwards.
function commitTrackedFixtures(dir) {
  for (const name of ["p.txt", "q.txt", "r.txt", "s.txt"]) {
    fs.writeFileSync(path.join(dir, name), `${name} v1\n`);
  }
  git(dir, ["add", "p.txt", "q.txt", "r.txt", "s.txt"]);
  git(dir, ["commit", "-m", "fixtures"]);
}

// Remove a path from both the worktree and the index (the `git rm` case).
function stageDeletion(dir, file) {
  git(dir, ["rm", "-q", file]);
}

function nameStatusOfLastCommit(dir) {
  const out = git(dir, ["diff", "--name-status", "HEAD~1", "HEAD"]);
  const map = {};
  for (const line of out.split("\n").filter(Boolean)) {
    const [status, file] = line.split("\t");
    map[file] = status;
  }
  return map;
}

function porcelainStatus(dir) {
  return git(dir, ["status", "--porcelain"]).split("\n").filter(Boolean);
}

function headSha(dir) {
  return git(dir, ["rev-parse", "HEAD"]).trim();
}

// The x/y fixture of backlog.fix.git-commit-broad-add-fallback: a tracked file y committed and
// then modified, plus an untracked stray x that no caller named.
function setUpStrayFixture(dir) {
  fs.writeFileSync(path.join(dir, "y.txt"), "y v1\n");
  git(dir, ["add", "y.txt"]);
  git(dir, ["commit", "-m", "track y"]);
  fs.writeFileSync(path.join(dir, "y.txt"), "y v2 (modified)\n");
  fs.writeFileSync(path.join(dir, "x.txt"), "untracked stray\n");
}

function stagedNames(dir) {
  return git(dir, ["diff", "--cached", "--name-only"]).split("\n").filter(Boolean);
}

// Every path that appears in any commit reachable from HEAD.
function everCommittedPaths(dir) {
  return git(dir, ["log", "--format=", "--name-only"]).split("\n").filter(Boolean);
}

function branchList(dir) {
  return git(dir, ["branch", "--list"]);
}

describe("runGitCommit — scoped staging via files parameter", { timeout: 30_000 }, () => {
  let projectRoot;

  beforeEach(() => {
    projectRoot = makeTempDir("exec-commit-staging");
    initRepo(projectRoot);
  });

  afterEach(() => {
    try { fs.rmSync(projectRoot, { recursive: true, force: true }); } catch { /* best-effort */ }
  });

  it("stages only the specified files when files is a non-empty array", async () => {
    fs.writeFileSync(path.join(projectRoot, "story.mjs"), "// story");
    fs.writeFileSync(path.join(projectRoot, "other.mjs"), "// other — should not be staged");

    const result = await runGitCommit({
      projectRoot,
      message: "test",
      scope: "test",
      type: "feat",
      files: ["story.mjs"],
    });

    expect(result.ok).toBe(true);
    const files = committedFiles(projectRoot);
    expect(files).toContain("story.mjs");
    expect(files).not.toContain("other.mjs");
  });

  // backlog.fix.git-commit-broad-add-fallback: these two tests used to pin the `git add -A`
  // fallback for an absent / empty files list. They now assert the refusal, with an untracked
  // stray x and a modified tracked y present.
  it("refuses to commit (no git add -A fallback) when files is absent", async () => {
    setUpStrayFixture(projectRoot);
    const before = headSha(projectRoot);

    const result = await runGitCommit({
      projectRoot,
      message: "test",
      scope: "test",
      type: "feat",
      // files intentionally omitted
    });

    expect(result.ok).toBe(false);
    expect(headSha(projectRoot)).toBe(before);
    expect(stagedNames(projectRoot)).toEqual([]);
    expect(everCommittedPaths(projectRoot)).not.toContain("x.txt");
  });

  it("refuses to commit (no git add -A fallback) when files is an empty array", async () => {
    setUpStrayFixture(projectRoot);
    const before = headSha(projectRoot);

    const result = await runGitCommit({
      projectRoot,
      message: "test",
      scope: "test",
      type: "feat",
      files: [],
    });

    expect(result.ok).toBe(false);
    expect(headSha(projectRoot)).toBe(before);
    expect(stagedNames(projectRoot)).toEqual([]);
    const ever = everCommittedPaths(projectRoot);
    expect(ever).not.toContain("x.txt");
    // y was committed once by the fixture; no commit after that touches it.
    expect(git(projectRoot, ["log", "--format=%H", "--", "y.txt"]).trim().split("\n")).toHaveLength(1);
  });

  it("names the files argument and the remedy in the refusal for both the omitted and the empty case", async () => {
    setUpStrayFixture(projectRoot);
    for (const extra of [{}, { files: [] }]) {
      const result = await runGitCommit({ projectRoot, message: "test", scope: "test", type: "feat", ...extra });
      expect(result.ok).toBe(false);
      expect(result.error).toMatch(/\bfiles\b/);
      expect(result.error).toContain("explicit files list");
      expect(result.error).toContain("stageAll: true");
    }
  });

  it("stages and commits every change only with an explicit stageAll: true", async () => {
    setUpStrayFixture(projectRoot);

    const result = await runGitCommit({
      projectRoot, message: "all", scope: "test", type: "feat", stageAll: true,
    });

    expect(result.ok).toBe(true);
    const files = committedFiles(projectRoot);
    expect(files).toContain("x.txt");
    expect(files).toContain("y.txt");
  });

  it("never infers stageAll from files: omitted or empty files with stageAll absent or false is refused", async () => {
    setUpStrayFixture(projectRoot);
    const before = headSha(projectRoot);
    for (const extra of [{}, { files: [] }, { stageAll: false }, { files: [], stageAll: false }]) {
      const result = await runGitCommit({ projectRoot, message: "t", scope: "test", type: "feat", ...extra });
      expect(result.ok).toBe(false);
    }
    expect(headSha(projectRoot)).toBe(before);
    expect(stagedNames(projectRoot)).toEqual([]);
  });

  it("refuses an exec-shaped commit whose commitFiles is empty (zero-applied-files exec run)", async () => {
    setUpStrayFixture(projectRoot);
    const before = headSha(projectRoot);

    // Shaped exactly as exec.mjs calls it: scope exec, type feat, storyId set, files: commitFiles.
    const result = await runGitCommit({
      projectRoot,
      message: "backlog.fix.some-story",
      scope: "exec",
      type: "feat",
      files: [],
      storyId: "backlog.fix.some-story",
    });

    expect(result.ok).toBe(false);
    expect(headSha(projectRoot)).toBe(before);
    expect(stagedNames(projectRoot)).toEqual([]);
  });

  it("does not stage hook deletions when files contains only story source paths", async () => {
    // Simulate guardrails-off state: hooks were tracked in initial commit,
    // then moved to hooks.bak (git sees them as deleted).
    fs.mkdirSync(path.join(projectRoot, ".routekit", "hooks", "write"), { recursive: true });
    fs.writeFileSync(path.join(projectRoot, ".routekit", "hooks", "write", "enforce-branch-workflow.mjs"), "// hook");
    spawnSync("git", ["add", "."], { cwd: projectRoot, timeout: GIT_TIMEOUT_MS });
    spawnSync("git", ["commit", "--allow-empty-message", "-m", "add hooks"], {
      cwd: projectRoot,
      timeout: GIT_TIMEOUT_MS,
      env: GIT_ENV(),
    });

    // Move hook to .bak (simulates guardrails off)
    fs.mkdirSync(path.join(projectRoot, ".routekit", "hooks.bak", "write"), { recursive: true });
    fs.renameSync(
      path.join(projectRoot, ".routekit", "hooks", "write", "enforce-branch-workflow.mjs"),
      path.join(projectRoot, ".routekit", "hooks.bak", "write", "enforce-branch-workflow.mjs")
    );

    // Create the story file
    fs.mkdirSync(path.join(projectRoot, "src"), { recursive: true });
    fs.writeFileSync(path.join(projectRoot, "src", "story.mjs"), "// story implementation");

    const result = await runGitCommit({
      projectRoot,
      message: "exec-story",
      scope: "exec",
      type: "feat",
      files: ["src/story.mjs"],
    });

    expect(result.ok).toBe(true);
    const files = committedFiles(projectRoot);
    expect(files).toContain("src/story.mjs");
    expect(files).not.toContain(".routekit/hooks/write/enforce-branch-workflow.mjs");
  });

  // backlog.fix.git-commit-add-fails-on-staged-deletion
  it("commits a listed path whose deletion is already staged together with a modified path", async () => {
    commitTrackedFixtures(projectRoot);
    stageDeletion(projectRoot, "p.txt");
    fs.writeFileSync(path.join(projectRoot, "q.txt"), "q.txt v2\n");

    const result = await runGitCommit({
      projectRoot, message: "staged deletion", scope: "test", type: "fix",
      files: ["p.txt", "q.txt"],
    });

    expect(result.error).toBeUndefined();
    expect(result.ok).toBe(true);
    const status = nameStatusOfLastCommit(projectRoot);
    expect(status["p.txt"]).toBe("D");
    expect(status["q.txt"]).toBe("M");
  });

  it("stages and commits a listed path deleted from the worktree only", async () => {
    commitTrackedFixtures(projectRoot);
    fs.rmSync(path.join(projectRoot, "p.txt"));

    const result = await runGitCommit({
      projectRoot, message: "worktree deletion", scope: "test", type: "fix",
      files: ["p.txt"],
    });

    expect(result.ok).toBe(true);
    expect(nameStatusOfLastCommit(projectRoot)).toEqual({ "p.txt": "D" });
  });

  it("keeps an unlisted modified file out of the commit when a listed deletion is already staged", async () => {
    commitTrackedFixtures(projectRoot);
    stageDeletion(projectRoot, "p.txt");
    fs.writeFileSync(path.join(projectRoot, "q.txt"), "q.txt v2\n");
    fs.writeFileSync(path.join(projectRoot, "r.txt"), "r.txt v2 (unlisted)\n");

    const result = await runGitCommit({
      projectRoot, message: "scoped", scope: "test", type: "fix",
      files: ["p.txt", "q.txt"],
    });

    expect(result.ok).toBe(true);
    const status = nameStatusOfLastCommit(projectRoot);
    expect(Object.keys(status).sort()).toEqual(["p.txt", "q.txt"]);
    expect(status).not.toHaveProperty("r.txt");
    expect(porcelainStatus(projectRoot)).toContain(" M r.txt");
  });

  it("stages nothing repo-wide when every listed path is already a staged deletion (empty remainder)", async () => {
    commitTrackedFixtures(projectRoot);
    stageDeletion(projectRoot, "p.txt");
    fs.rmSync(path.join(projectRoot, "s.txt"));
    fs.writeFileSync(path.join(projectRoot, "u.txt"), "untracked stray\n");

    const result = await runGitCommit({
      projectRoot, message: "only staged deletion", scope: "test", type: "fix",
      files: ["p.txt"],
    });

    expect(result.ok).toBe(true);
    expect(nameStatusOfLastCommit(projectRoot)).toEqual({ "p.txt": "D" });
    const after = porcelainStatus(projectRoot);
    expect(after).toContain(" D s.txt");
    expect(after).toContain("?? u.txt");
  });

  it("fails naming a never-tracked path and leaves HEAD unchanged", async () => {
    commitTrackedFixtures(projectRoot);
    fs.writeFileSync(path.join(projectRoot, "q.txt"), "q.txt v2\n");
    const before = headSha(projectRoot);

    const result = await runGitCommit({
      projectRoot, message: "bogus", scope: "test", type: "fix",
      files: ["q.txt", "never-existed.txt"],
    });

    expect(result.ok).toBe(false);
    expect(result.error).toContain("never-existed.txt");
    expect(headSha(projectRoot)).toBe(before);
  });

  it("still fails naming a never-tracked path listed alongside an already-staged deletion", async () => {
    commitTrackedFixtures(projectRoot);
    stageDeletion(projectRoot, "p.txt");
    const before = headSha(projectRoot);

    const result = await runGitCommit({
      projectRoot, message: "bogus with deletion", scope: "test", type: "fix",
      files: ["p.txt", "never-existed.txt"],
    });

    expect(result.ok).toBe(false);
    expect(result.error).toContain("never-existed.txt");
    expect(headSha(projectRoot)).toBe(before);
  });
});

// backlog.fix.bare-commit-refuses-guard-paths: every runGitCommit route refuses a guard path outside the
// commit's declared scope. Fixtures are fresh temp repos under os.tmpdir(): routekit-classified by a
// packages/mcp-rks/package.json written inside them, child-classified by its absence.
const GUARD_REFUSAL = "guard_path_outside_commit_scope";
const GUARD_FIXTURE_PROJECT_JSON = JSON.stringify({ id: "test-project", kgFile: ".rks/kg.yaml" });

describe("bare commit guard scope (backlog.fix.bare-commit-refuses-guard-paths)", { timeout: 180_000 }, () => {
  const fixtures = [];
  const guardGitEnv = () => ({ ...GIT_ENV(), GIT_CONFIG_NOSYSTEM: "1" });
  function g(dir, args) {
    const r = spawnSync("git", args, { cwd: dir, encoding: "utf8", timeout: GIT_TIMEOUT_MS, env: guardGitEnv() });
    if (r.error) throw r.error;
    if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
    return r.stdout;
  }
  function put(dir, rel, body) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, body);
  }
  function makeGuardRepo(kind = "routekit") {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rks-bare-guard-"));
    fixtures.push(dir);
    g(dir, ["init", "-q", "-b", "feature/guard"]);
    g(dir, ["config", "user.email", "test@test.com"]);
    g(dir, ["config", "user.name", "Test"]);
    g(dir, ["config", "commit.gpgsign", "false"]);
    if (kind === "routekit") put(dir, "packages/mcp-rks/package.json", "{\"name\":\"fixture\"}\n");
    for (const f of ["a.txt", "b.txt", "p.txt", "notes.txt"]) put(dir, f, `${f} v1\n`);
    put(dir, "CLAUDE.md", "# fixture\n");
    put(dir, ".claude/settings.json", "{}\n");
    put(dir, ".rks/project.json", GUARD_FIXTURE_PROJECT_JSON);
    put(dir, ".rks/kg.yaml", "{}\n");
    put(dir, "src/a.mjs", "export const a = 1;\n");
    fs.appendFileSync(path.join(dir, ".git", "info", "exclude"), "\n.rks/telemetry/\n");
    g(dir, ["add", "-A"]);
    g(dir, ["commit", "-q", "-m", "init"]);
    g(dir, ["branch", "staging"]);
    return dir;
  }
  const head = (dir) => g(dir, ["rev-parse", "HEAD"]).trim();
  const indexSnapshot = (dir) => g(dir, ["ls-files", "--stage"]);
  const staged = (dir) => g(dir, ["diff", "--cached", "--name-only"]).split("\n").filter(Boolean);
  const headFiles = (dir) => g(dir, ["show", "--no-renames", "--name-only", "--format=", "HEAD"]).split("\n").filter(Boolean).sort();
  const allCommittedPaths = (dir) => g(dir, ["log", "--all", "--name-only", "--format="]).split("\n").filter(Boolean);
  const snap = (dir) => ({ head: head(dir), index: indexSnapshot(dir) });
  const commit = (dir, extra) => runGitCommit({ projectRoot: dir, message: "guard scope", scope: "test", type: "chore", ...extra });
  function expectRefusedUnchanged(res, dir, before) {
    expect(res.ok).toBe(false);
    expect(res.reason).toBe(GUARD_REFUSAL);
    expect(head(dir)).toBe(before.head);
    expect(indexSnapshot(dir)).toBe(before.index);
  }

  // The callers harness below, for rks_git_commit only (ship-flow session, token gate armed).
  const GUARD_ARMED_KEYS = ["NODE_ENV", "RKS_TEST_MODE", "RKS_SKIP_PREFLIGHT", "RKS_REGISTRY_PATH"];
  async function callCommitTool(dir, args) {
    fs.mkdirSync(path.join(dir, ".rks"), { recursive: true });
    fs.writeFileSync(path.join(dir, ".rks", "project.json"), GUARD_FIXTURE_PROJECT_JSON);
    fs.writeFileSync(path.join(dir, ".rks", "kg.yaml"), "{}\n");
    const prevRoot = process.env.ROUTEKIT_PROJECT_ROOT;
    const prevId = process.env.ROUTEKIT_PROJECT_ID;
    process.env.ROUTEKIT_PROJECT_ROOT = dir;
    process.env.ROUTEKIT_PROJECT_ID = "test-project";
    const { createServer } = await import("../../packages/mcp-rks/src/server.mjs");
    const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
    const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
    const server = createServer();
    const client = new Client({ name: "test", version: "0.0.0" }, { capabilities: {} });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(st), client.connect(ct)]);
    try {
      const { createSession, endSession } = await import("../../packages/mcp-rks/src/shared/governor-token.mjs");
      const { token } = createSession({ projectId: "test-project", flowType: "ship" });
      const prev = Object.fromEntries(GUARD_ARMED_KEYS.map((k) => [k, process.env[k]]));
      const registryDir = fs.mkdtempSync(path.join(os.tmpdir(), "bare-guard-registry-"));
      process.env.NODE_ENV = "production";
      delete process.env.RKS_TEST_MODE;
      delete process.env.RKS_SKIP_PREFLIGHT;
      process.env.RKS_REGISTRY_PATH = path.join(registryDir, "registry.jsonl");
      let r;
      try {
        r = await client.callTool({ name: "rks_git_commit", arguments: { projectId: "test-project", _governorToken: token, ...args } });
      } finally {
        for (const k of GUARD_ARMED_KEYS) {
          if (prev[k] === undefined) delete process.env[k];
          else process.env[k] = prev[k];
        }
        fs.rmSync(registryDir, { recursive: true, force: true });
        endSession(token);
      }
      return JSON.parse(r.content[0].text);
    } finally {
      await client.close().catch(() => {});
      if (prevRoot === undefined) { delete process.env.ROUTEKIT_PROJECT_ROOT; } else { process.env.ROUTEKIT_PROJECT_ROOT = prevRoot; }
      if (prevId === undefined) { delete process.env.ROUTEKIT_PROJECT_ID; } else { process.env.ROUTEKIT_PROJECT_ID = prevId; }
    }
  }

  afterEach(() => {
    guardClearanceMock.impl = null;
    while (fixtures.length) {
      try { fs.rmSync(fixtures.pop(), { recursive: true, force: true }); } catch { /* best-effort */ }
    }
  });

  it("rks_git_commit refuses a new .cursor/hooks.json (b9fe6473 replay) and commits a.txt", async () => {
    const dir = makeGuardRepo();
    put(dir, ".cursor/hooks.json", "{\"hooks\":{}}\n");
    const before = snap(dir);
    const res = await callCommitTool(dir, { message: "replay", files: [".cursor/hooks.json"] });
    expectRefusedUnchanged(res, dir, before);
    expect(res.guardPaths).toContain(".cursor/hooks.json");
    expect(res.generatedGuardPaths).toEqual([".cursor/hooks.json"]);
    expect(staged(dir)).toEqual([]);
    put(dir, "a.txt", "a v2\n");
    const ok = await callCommitTool(dir, { message: "a only", files: ["a.txt"] });
    expect(ok.ok).toBe(true);
    expect(headFiles(dir)).toEqual(["a.txt"]);
  });

  it("a mixed list with a guard path is refused whole and nothing is staged", async () => {
    const dir = makeGuardRepo();
    put(dir, "a.txt", "a v2\n");
    put(dir, "CLAUDE.md", "# changed\n");
    const before = snap(dir);
    const res = await commit(dir, { files: ["a.txt", "CLAUDE.md"] });
    expectRefusedUnchanged(res, dir, before);
    expect(res.guardPaths).toEqual(["CLAUDE.md"]);
    expect(staged(dir)).toEqual([]);
    put(dir, "b.txt", "b v2\n");
    const ok = await commit(dir, { files: ["a.txt", "b.txt"] });
    expect(ok.ok).toBe(true);
    expect(headFiles(dir)).toEqual(["a.txt", "b.txt"]);
  });

  it("a pre-staged guard path refuses structured mode and stays staged; verbatim mode commits only the named path", async () => {
    const dir = makeGuardRepo();
    put(dir, ".claude/settings.json", "{\"changed\":true}\n");
    g(dir, ["add", ".claude/settings.json"]);
    put(dir, "a.txt", "a v2\n");
    const before = snap(dir);
    const res = await commit(dir, { files: ["a.txt"] });
    expectRefusedUnchanged(res, dir, before);
    expect(res.guardPaths).toEqual([".claude/settings.json"]);
    expect(staged(dir)).toEqual([".claude/settings.json"]);
    const ok = await runGitCommit({ projectRoot: dir, rawMessage: "chore: a only\n", files: ["a.txt"] });
    expect(ok.ok).toBe(true);
    expect(ok.committedPaths).toEqual(["a.txt"]);
    expect(headFiles(dir)).toEqual(["a.txt"]);
    expect(staged(dir)).toEqual([".claude/settings.json"]);
  });

  it("stageAll is refused when any change, deletion or untracked path is a guard path", async () => {
    const cases = [
      [".rks/project.json", (dir) => put(dir, ".rks/project.json", "{\"id\":\"edited\"}\n")],
      [".claude/new.json", (dir) => put(dir, ".claude/new.json", "{}\n")],
      ["CLAUDE.md", (dir) => fs.rmSync(path.join(dir, "CLAUDE.md"))],
    ];
    for (const [name, setUp] of cases) {
      const dir = makeGuardRepo();
      setUp(dir);
      const before = snap(dir);
      const res = await commit(dir, { stageAll: true });
      expectRefusedUnchanged(res, dir, before);
      expect(res.guardPaths).toContain(name);
      expect(staged(dir)).toEqual([]);
    }
    const dir = makeGuardRepo();
    put(dir, "a.txt", "a v2\n");
    put(dir, "new.txt", "new\n");
    const ok = await commit(dir, { stageAll: true });
    expect(ok.ok).toBe(true);
    expect(headFiles(dir)).toEqual(["a.txt", "new.txt"]);
  });

  it("guard path spellings and directory, absolute, glob and magic pathspecs are refused; non-guard spellings commit", async () => {
    const changeClaudeMd = (dir) => put(dir, "CLAUDE.md", "# changed\n");
    const refusedCases = [
      ["./CLAUDE.md", changeClaudeMd],
      [".Claude/settings.json", (dir) => put(dir, ".Claude/settings.json", "{}\n")],
      ["packages/mcp-rks/src/../src/x.mjs", (dir) => put(dir, "packages/mcp-rks/src/x.mjs", "export {};\n")],
      [(dir) => path.join(dir, "CLAUDE.md"), changeClaudeMd],
      [".", changeClaudeMd],
      [".claude", (dir) => put(dir, ".claude/settings.json", "{\"changed\":true}\n")],
      ["CLAUDE.*", changeClaudeMd],
      [":/CLAUDE.md", changeClaudeMd],
    ];
    for (const [spec, setUp] of refusedCases) {
      const dir = makeGuardRepo();
      setUp(dir);
      const file = typeof spec === "function" ? spec(dir) : spec;
      const before = snap(dir);
      const res = await commit(dir, { files: [file] });
      expectRefusedUnchanged(res, dir, before);
      expect(staged(dir)).toEqual([]);
    }
    const okCases = [
      ["./a.txt", (dir) => put(dir, "a.txt", "a v2\n"), ["a.txt"]],
      [(dir) => path.join(dir, "a.txt"), (dir) => put(dir, "a.txt", "a v2\n"), ["a.txt"]],
      ["src", (dir) => { put(dir, "src/a.mjs", "export const a = 2;\n"); put(dir, "src/b.mjs", "export const b = 1;\n"); }, ["src/a.mjs", "src/b.mjs"]],
    ];
    for (const [spec, setUp, expected] of okCases) {
      const dir = makeGuardRepo();
      setUp(dir);
      const file = typeof spec === "function" ? spec(dir) : spec;
      const res = await commit(dir, { files: [file] });
      expect(res.ok).toBe(true);
      expect(headFiles(dir)).toEqual(expected);
    }
  });

  it("a staged rename into or out of a guard path is refused; a non-guard rename commits", async () => {
    {
      const dir = makeGuardRepo();
      g(dir, ["mv", "-f", "notes.txt", ".claude/settings.json"]);
      put(dir, "a.txt", "a v2\n");
      const before = snap(dir);
      const structured = await commit(dir, { files: ["a.txt"] });
      expectRefusedUnchanged(structured, dir, before);
      expect(structured.guardPaths).toContain(".claude/settings.json");
      const verbatim = await runGitCommit({ projectRoot: dir, rawMessage: "chore: rename\n", files: ["notes.txt", ".claude/settings.json"] });
      expectRefusedUnchanged(verbatim, dir, before);
      expect(verbatim.guardPaths).toContain(".claude/settings.json");
    }
    {
      const dir = makeGuardRepo();
      fs.mkdirSync(path.join(dir, "docs"), { recursive: true });
      g(dir, ["mv", "CLAUDE.md", "docs/claude.md"]);
      put(dir, "a.txt", "a v2\n");
      const before = snap(dir);
      const structured = await commit(dir, { files: ["a.txt"] });
      expectRefusedUnchanged(structured, dir, before);
      expect(structured.guardPaths).toContain("CLAUDE.md");
      const verbatim = await runGitCommit({ projectRoot: dir, rawMessage: "chore: rename\n", files: ["CLAUDE.md", "docs/claude.md"] });
      expectRefusedUnchanged(verbatim, dir, before);
      expect(verbatim.guardPaths).toContain("CLAUDE.md");
    }
    const dir = makeGuardRepo();
    g(dir, ["mv", "b.txt", "c.txt"]);
    put(dir, "a.txt", "a v2\n");
    const ok = await commit(dir, { files: ["a.txt"] });
    expect(ok.ok).toBe(true);
    expect(headFiles(dir)).toEqual(["a.txt", "b.txt", "c.txt"]);
  });

  it("a guard path staged or named as a deletion is refused; a non-guard deletion commits", async () => {
    {
      const dir = makeGuardRepo();
      g(dir, ["rm", "-q", "CLAUDE.md"]);
      put(dir, "a.txt", "a v2\n");
      const before = snap(dir);
      const res = await commit(dir, { files: ["a.txt"] });
      expectRefusedUnchanged(res, dir, before);
      expect(res.guardPaths).toContain("CLAUDE.md");
    }
    {
      const dir = makeGuardRepo();
      fs.rmSync(path.join(dir, "CLAUDE.md"));
      const before = snap(dir);
      const res = await commit(dir, { files: ["CLAUDE.md"] });
      expectRefusedUnchanged(res, dir, before);
      expect(g(dir, ["ls-files", "--", "CLAUDE.md"]).trim()).toBe("CLAUDE.md");
    }
    const dir = makeGuardRepo();
    g(dir, ["rm", "-q", "p.txt"]);
    const ok = await commit(dir, { files: ["p.txt"] });
    expect(ok.ok).toBe(true);
    expect(g(dir, ["show", "--name-status", "--format=", "HEAD"]).trim()).toBe("D\tp.txt");
  });

  it("a symlink at a guard path is refused; a symlink at a non-guard path commits", async () => {
    const dir = makeGuardRepo();
    fs.symlinkSync("../a.txt", path.join(dir, ".claude", "hooks.json"));
    const before = snap(dir);
    const res = await commit(dir, { files: [".claude/hooks.json"] });
    expectRefusedUnchanged(res, dir, before);
    expect(staged(dir)).toEqual([]);
    fs.mkdirSync(path.join(dir, "links"), { recursive: true });
    fs.symlinkSync("../a.txt", path.join(dir, "links", "a-link"));
    const ok = await commit(dir, { files: ["links/a-link"] });
    expect(ok.ok).toBe(true);
    expect(headFiles(dir)).toEqual(["links/a-link"]);
  });

  it("the git agent git_commit tool is refused the same way and ignores a supplied guardScope", async () => {
    const dir = makeGuardRepo();
    const agent = createGitAgent({ projectId: "test", request: "test", projectRoot: dir });
    const tool = agent.tools.find((t) => t.name === "git_commit");
    expect(tool).toBeDefined();
    put(dir, ".cursor/hooks.json", "{}\n");
    put(dir, "CLAUDE.md", "# changed\n");
    const before = snap(dir);
    const res = await tool.execute({ message: "agent", files: [".cursor/hooks.json"] });
    expectRefusedUnchanged(res, dir, before);
    const injected = await tool.execute({ message: "agent", files: ["CLAUDE.md"], guardScope: { origin: "build-ship", allowedPaths: ["CLAUDE.md"] } });
    expectRefusedUnchanged(injected, dir, before);
    put(dir, "a.txt", "a v2\n");
    const ok = await tool.execute({ message: "agent", files: ["a.txt"] });
    expect(ok.ok).toBe(true);
    expect(headFiles(dir)).toEqual(["a.txt"]);
  });

  it("a caller-supplied guardScope on rks_git_commit is ignored", async () => {
    const dir = makeGuardRepo();
    put(dir, "CLAUDE.md", "# changed\n");
    const scope = { origin: "build-ship", allowedPaths: ["CLAUDE.md"] };
    const before = snap(dir);
    const res = await callCommitTool(dir, { message: "inject", files: ["CLAUDE.md"], guardScope: scope });
    expectRefusedUnchanged(res, dir, before);
    const ok = await commit(dir, { files: ["CLAUDE.md"], guardScope: scope });
    expect(ok.ok).toBe(true);
    expect(headFiles(dir)).toEqual(["CLAUDE.md"]);
  });

  it("only build-exec and build-ship origins honor allowedPaths", async () => {
    const dir = makeGuardRepo();
    put(dir, "CLAUDE.md", "# changed\n");
    const before = snap(dir);
    for (const guardScope of [
      { origin: "bare", allowedPaths: ["CLAUDE.md"] },
      { origin: "some-other-origin", allowedPaths: ["CLAUDE.md"] },
      { origin: "build-exec", allowedPaths: "CLAUDE.md" },
      { origin: "build-exec" },
    ]) {
      expectRefusedUnchanged(await commit(dir, { files: ["CLAUDE.md"], guardScope }), dir, before);
    }
    const ok = await commit(dir, { files: ["CLAUDE.md"], guardScope: { origin: "build-exec", allowedPaths: ["CLAUDE.md"] } });
    expect(ok.ok).toBe(true);
    expect(headFiles(dir)).toEqual(["CLAUDE.md"]);
  });

  it("build-exec scope commits its declared plan archive and refuses any other guard path", async () => {
    const dir = makeGuardRepo();
    put(dir, "src/a.mjs", "export const a = 2;\n");
    put(dir, ".rks/plans/r1.json", "{}\n");
    put(dir, ".rks/plans/r2.json", "{}\n");
    put(dir, ".rks/project.json", "{\"id\":\"edited\"}\n");
    const scope = { origin: "build-exec", allowedPaths: [".rks/plans/r1.json"] };
    const before = snap(dir);
    const extra = await commit(dir, { files: ["src/a.mjs", ".rks/plans/r1.json", ".rks/project.json"], guardScope: scope });
    expectRefusedUnchanged(extra, dir, before);
    expect(extra.guardPaths).toEqual([".rks/project.json"]);
    const other = await commit(dir, { files: ["src/a.mjs", ".rks/plans/r2.json"], guardScope: scope });
    expectRefusedUnchanged(other, dir, before);
    expect(other.guardPaths).toEqual([".rks/plans/r2.json"]);
    const ok = await commit(dir, { files: ["src/a.mjs", ".rks/plans/r1.json"], guardScope: scope });
    expect(ok.ok).toBe(true);
    expect(headFiles(dir)).toEqual([".rks/plans/r1.json", "src/a.mjs"]);
  });

  it("child build-exec scope commits the declared plan archive; a bare commit of it is refused", async () => {
    const dir = makeGuardRepo("child");
    put(dir, "src/a.mjs", "export const a = 2;\n");
    put(dir, ".rks/plans/r1.json", "{}\n");
    const files = ["src/a.mjs", ".rks/plans/r1.json"];
    const before = snap(dir);
    const bare = await commit(dir, { files });
    expectRefusedUnchanged(bare, dir, before);
    expect(bare.guardPaths).toEqual([".rks/plans/r1.json"]);
    const ok = await commit(dir, { files, guardScope: { origin: "build-exec", allowedPaths: [".rks/plans/r1.json"] } });
    expect(ok.ok).toBe(true);
    expect(headFiles(dir)).toEqual([".rks/plans/r1.json", "src/a.mjs"]);
  });

  it("a generated guard file is refused in every declared scope", async () => {
    const dir = makeGuardRepo();
    put(dir, ".cursor/hooks.json", "{}\n");
    put(dir, ".cursor/rules/rks-shell-dispatcher.mdc", "rule\n");
    const before = snap(dir);
    for (const origin of ["build-exec", "build-ship"]) {
      for (const file of [".cursor/hooks.json", ".cursor/rules/rks-shell-dispatcher.mdc"]) {
        const res = await commit(dir, { files: [file], guardScope: { origin, allowedPaths: [file] } });
        expectRefusedUnchanged(res, dir, before);
        expect(res.generatedGuardPaths).toEqual([file]);
      }
    }
    put(dir, ".cursor/mcp.json", "{}\n");
    const ok = await commit(dir, { files: [".cursor/mcp.json"], guardScope: { origin: "build-exec", allowedPaths: [".cursor/mcp.json"] } });
    expect(ok.ok).toBe(true);
    expect(headFiles(dir)).toEqual([".cursor/mcp.json"]);
  });

  it("child refuses an rks-owned path and commits its own .cursor file", async () => {
    const dir = makeGuardRepo("child");
    put(dir, ".cursor/hooks.json", "{}\n");
    put(dir, ".cursor/own-tool.json", "{}\n");
    const before = snap(dir);
    expectRefusedUnchanged(await commit(dir, { files: [".cursor/hooks.json"] }), dir, before);
    const ok = await commit(dir, { files: [".cursor/own-tool.json"] });
    expect(ok.ok).toBe(true);
    expect(headFiles(dir)).toEqual([".cursor/own-tool.json"]);
  });

  it("an unreadable would-be-committed path set refuses fail closed", async () => {
    const dir = makeGuardRepo();
    put(dir, "a.txt", "a v2\n");
    const before = snap(dir);
    const indexPath = path.join(dir, ".git", "index");
    const goodIndex = fs.readFileSync(indexPath);
    fs.writeFileSync(indexPath, Buffer.from("not an index"));
    let res;
    try {
      res = await commit(dir, { files: ["a.txt"] });
    } finally {
      fs.writeFileSync(indexPath, goodIndex);
    }
    expect(res.ok).toBe(false);
    expect(res.reason).toBe(GUARD_REFUSAL);
    expect(res.error).toContain("cannot read the paths this commit would contain");
    expect(head(dir)).toBe(before.head);
    expect(indexSnapshot(dir)).toBe(before.index);
    const ok = await commit(dir, { files: ["a.txt"] });
    expect(ok.ok).toBe(true);
    expect(headFiles(dir)).toEqual(["a.txt"]);
  });

  it("the refusal names the governed routes and every refused path", async () => {
    const dir = makeGuardRepo();
    put(dir, "CLAUDE.md", "# changed\n");
    put(dir, ".rks/project.json", "{\"id\":\"edited\"}\n");
    const res = await commit(dir, { files: ["CLAUDE.md", ".rks/project.json"] });
    expect(res.ok).toBe(false);
    expect(res.reason).toBe(GUARD_REFUSAL);
    for (const text of ["rks_guardrails_on", "an off-rail story whose targetFiles list the path", "an approved Build story", "CLAUDE.md", ".rks/project.json"]) {
      expect(res.error).toContain(text);
    }
    put(dir, "a.txt", "a v2\n");
    const ok = await commit(dir, { files: ["a.txt"] });
    expect(ok.ok).toBe(true);
    expect(ok.reason).not.toBe(GUARD_REFUSAL);
    expect(JSON.stringify(ok)).not.toContain("rks_guardrails_on");
  });

  it("argument validation refusals are unchanged when a guard path is present", async () => {
    const dir = makeGuardRepo();
    put(dir, "CLAUDE.md", "# changed\n");
    const empty = await commit(dir, { files: [] });
    expect(empty.ok).toBe(false);
    expect(empty.error).toContain("the files argument is absent or empty");
    expect(empty.reason).toBeUndefined();
    const raw = await runGitCommit({ projectRoot: dir, rawMessage: "chore: x\n" });
    expect(raw.ok).toBe(false);
    expect(raw.error).toContain("rawMessage requires a non-empty files list");
    expect(raw.reason).toBeUndefined();
    const guarded = await commit(dir, { files: ["CLAUDE.md"] });
    expect(guarded.reason).toBe(GUARD_REFUSAL);
  });

  it("runShip commits guard files its story clearance lists and refuses unlisted ones", async () => {
    guardClearanceMock.impl = () => ({ clear: true, reason: "user_approved", projectKind: "routekit", files: ["packages/mcp-rks/src/x.mjs"] });
    {
      const dir = makeGuardRepo();
      put(dir, "packages/mcp-rks/src/x.mjs", "export const x = 1;\n");
      put(dir, "CLAUDE.md", "# changed\n");
      const before = snap(dir);
      const branchesBefore = g(dir, ["branch", "--list"]);
      const res = await runShip({ projectRoot: dir, message: "ship cleared", scope: "test", type: "feat", files: ["packages/mcp-rks/src/x.mjs", "CLAUDE.md"], problemId: "backlog.fix.fixture-story" });
      expectRefusedUnchanged(res, dir, before);
      expect(res.guardPaths).toEqual(["CLAUDE.md"]);
      expect(g(dir, ["branch", "--list"])).toBe(branchesBefore);
    }
    const dir = makeGuardRepo();
    g(dir, ["checkout", "-q", "-b", "rks/guard-ship"]);
    put(dir, "packages/mcp-rks/src/x.mjs", "export const x = 1;\n");
    const before = head(dir);
    // The later push step fails without an origin remote, so the commit is observed, not ok.
    const res = await runShip({ projectRoot: dir, message: "ship cleared", scope: "test", type: "feat", files: ["packages/mcp-rks/src/x.mjs"], problemId: "backlog.fix.fixture-story" });
    expect(res.reason).not.toBe(GUARD_REFUSAL);
    expect(head(dir)).not.toBe(before);
    expect(allCommittedPaths(dir)).toContain("packages/mcp-rks/src/x.mjs");
  });

  it("runShip refuses an uncleared guard path before any branch work", async () => {
    const cases = [
      { problemId: undefined, impl: null },
      { problemId: "backlog.fix.fixture-story", impl: () => ({ clear: false, reason: "guard_review_missing", projectKind: "routekit", files: ["packages/mcp-rks/src/x.mjs"] }) },
      { problemId: "backlog.fix.fixture-story", impl: () => { throw new Error("story note missing"); } },
    ];
    for (const { problemId, impl } of cases) {
      guardClearanceMock.impl = impl;
      const dir = makeGuardRepo();
      put(dir, "packages/mcp-rks/src/x.mjs", "export const x = 1;\n");
      const before = snap(dir);
      const branchBefore = g(dir, ["rev-parse", "--abbrev-ref", "HEAD"]).trim();
      const branchesBefore = g(dir, ["branch", "--list"]);
      const res = await runShip({ projectRoot: dir, message: "ship uncleared", scope: "test", type: "feat", files: ["packages/mcp-rks/src/x.mjs"], ...(problemId ? { problemId } : {}) });
      expectRefusedUnchanged(res, dir, before);
      expect(g(dir, ["rev-parse", "--abbrev-ref", "HEAD"]).trim()).toBe(branchBefore);
      expect(g(dir, ["branch", "--list"])).toBe(branchesBefore);
    }
    guardClearanceMock.impl = () => ({ clear: true, reason: "user_approved", projectKind: "routekit", files: ["packages/mcp-rks/src/x.mjs"] });
    const dir = makeGuardRepo();
    g(dir, ["checkout", "-q", "-b", "rks/guard-ship"]);
    put(dir, "packages/mcp-rks/src/x.mjs", "export const x = 1;\n");
    await runShip({ projectRoot: dir, message: "ship cleared", scope: "test", type: "feat", files: ["packages/mcp-rks/src/x.mjs"], problemId: "backlog.fix.fixture-story" });
    expect(allCommittedPaths(dir)).toContain("packages/mcp-rks/src/x.mjs");
  });

  it("runShip with no guard path in the commit is not refused on clearance", async () => {
    for (const impl of [
      () => { throw new Error("story note missing"); },
      () => ({ clear: false, reason: "guard_review_missing", projectKind: "routekit", files: [] }),
    ]) {
      guardClearanceMock.impl = impl;
      const dir = makeGuardRepo();
      g(dir, ["checkout", "-q", "-b", "rks/guard-ship"]);
      put(dir, "a.txt", "a v2\n");
      const before = head(dir);
      const res = await runShip({ projectRoot: dir, message: "ship a", scope: "test", type: "feat", files: ["a.txt"], problemId: "backlog.fix.no-such-story" });
      expect(res.reason).not.toBe(GUARD_REFUSAL);
      expect(head(dir)).not.toBe(before);
      expect(headFiles(dir)).toEqual(["a.txt"]);
    }
    guardClearanceMock.impl = () => ({ clear: false, reason: "guard_review_missing", projectKind: "routekit", files: [] });
    const dir = makeGuardRepo();
    g(dir, ["checkout", "-q", "-b", "rks/guard-ship"]);
    put(dir, "packages/mcp-rks/src/x.mjs", "export const x = 1;\n");
    const before = snap(dir);
    const refused = await runShip({ projectRoot: dir, message: "ship x", scope: "test", type: "feat", files: ["packages/mcp-rks/src/x.mjs"], problemId: "backlog.fix.no-such-story" });
    expectRefusedUnchanged(refused, dir, before);
  });
});

// backlog.fix.git-commit-broad-add-fallback — the callers of runGitCommit. The rks_git_commit and
// rks_ship tool handlers opt in with stageAll only when files is OMITTED; files: [] is refused.
// runShip refuses before creating a branch; the git agent's git_commit never opts in.
describe("runGitCommit callers — explicit stageAll opt-in at the tool layer", { timeout: 60_000 }, () => {
  let projectRoot;

  beforeEach(() => {
    projectRoot = makeTempDir("exec-commit-staging-callers");
    initRepo(projectRoot);
    // backlog.fix.bare-commit-refuses-guard-paths: callTool writes untracked .rks/project.json and
    // .rks/kg.yaml. They are excluded here, so a files-omitted commit carries only x and y; without the
    // exclude it would carry those guard paths and be refused.
    fs.appendFileSync(path.join(projectRoot, ".git", "info", "exclude"), "\n.rks/\n");
  });

  afterEach(() => {
    try { fs.rmSync(projectRoot, { recursive: true, force: true }); } catch { /* best-effort */ }
  });

  // Same harness as callGitCommitTool in tests/integration/exec-commit-story-trailer.test.mjs:
  // createServer over an InMemoryTransport, with ROUTEKIT_PROJECT_ROOT/ROUTEKIT_PROJECT_ID set and
  // .rks/project.json + .rks/kg.yaml written so loadContext resolves the temp repo.
  // backlog.fix.test-suite-takes-real-governor-tokens: each call carries a real session issued in this
  // process by createSession (ship flow for rks_git_commit; story flow at executed for rks_ship) and runs
  // with the token gate armed (NODE_ENV=production, RKS_TEST_MODE and RKS_SKIP_PREFLIGHT cleared); the
  // env is restored and the session ended after it.
  // The file-level temp HOME stands; the call also reads a temp project registry (the VITEST-only
  // RKS_REGISTRY_PATH seam), never the live projects/index.jsonl, removed after it.
  const ARMED_GATE_KEYS = ["NODE_ENV", "RKS_TEST_MODE", "RKS_SKIP_PREFLIGHT", "RKS_REGISTRY_PATH"];
  async function withArmedGate(fn) {
    const prev = Object.fromEntries(ARMED_GATE_KEYS.map((k) => [k, process.env[k]]));
    const registryDir = fs.mkdtempSync(path.join(os.tmpdir(), "armed-gate-registry-"));
    process.env.NODE_ENV = "production";
    delete process.env.RKS_TEST_MODE;
    delete process.env.RKS_SKIP_PREFLIGHT;
    process.env.RKS_REGISTRY_PATH = path.join(registryDir, "registry.jsonl");
    try {
      return await fn();
    } finally {
      for (const k of ARMED_GATE_KEYS) {
        if (prev[k] === undefined) delete process.env[k];
        else process.env[k] = prev[k];
      }
      fs.rmSync(registryDir, { recursive: true, force: true });
    }
  }

  async function callTool(name, args) {
    fs.mkdirSync(path.join(projectRoot, ".rks"), { recursive: true });
    fs.writeFileSync(path.join(projectRoot, ".rks", "project.json"), JSON.stringify({ id: "test-project", kgFile: ".rks/kg.yaml" }));
    fs.writeFileSync(path.join(projectRoot, ".rks", "kg.yaml"), "{}\n");
    const prevRoot = process.env.ROUTEKIT_PROJECT_ROOT;
    const prevId = process.env.ROUTEKIT_PROJECT_ID;
    process.env.ROUTEKIT_PROJECT_ROOT = projectRoot;
    process.env.ROUTEKIT_PROJECT_ID = "test-project";
    const { createServer } = await import("../../packages/mcp-rks/src/server.mjs");
    const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
    const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
    const server = createServer();
    const client = new Client({ name: "test", version: "0.0.0" }, { capabilities: {} });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(st), client.connect(ct)]);
    try {
      const { createSession, getSession, endSession } = await import("../../packages/mcp-rks/src/shared/governor-token.mjs");
      const { token } =
        name === "rks_ship"
          ? createSession({ projectId: "test-project", problemId: "backlog.fix.exec-commit-staging-fixture", flowType: "story" })
          : createSession({ projectId: "test-project", flowType: "ship" });
      if (name === "rks_ship") getSession(token).state = "executed";
      let r;
      try {
        r = await withArmedGate(() =>
          client.callTool({ name, arguments: { projectId: "test-project", _governorToken: token, ...args } }),
        );
      } finally {
        endSession(token);
      }
      return JSON.parse(r.content[0].text);
    } finally {
      await client.close().catch(() => {});
      if (prevRoot === undefined) { delete process.env.ROUTEKIT_PROJECT_ROOT; } else { process.env.ROUTEKIT_PROJECT_ROOT = prevRoot; }
      if (prevId === undefined) { delete process.env.ROUTEKIT_PROJECT_ID; } else { process.env.ROUTEKIT_PROJECT_ID = prevId; }
    }
  }

  it("rks_git_commit handler with files omitted stages all changes and commits both x and y", async () => {
    setUpStrayFixture(projectRoot);

    const res = await callTool("rks_git_commit", { message: "omitted", scope: "test", type: "feat" });

    expect(res.ok).toBe(true);
    const files = committedFiles(projectRoot);
    expect(files).toContain("x.txt");
    expect(files).toContain("y.txt");
    expect(files.some((f) => f.startsWith(".rks/"))).toBe(false);
  });

  it("rks_git_commit handler with files [] is refused, HEAD unchanged, nothing staged", async () => {
    setUpStrayFixture(projectRoot);
    const before = headSha(projectRoot);

    const res = await callTool("rks_git_commit", { message: "empty", scope: "test", type: "feat", files: [] });

    expect(res.ok).toBe(false);
    expect(headSha(projectRoot)).toBe(before);
    expect(stagedNames(projectRoot)).toEqual([]);
  });

  it("rks_ship handler on an rks/ branch: files omitted commits x and y; files [] is refused", async () => {
    git(projectRoot, ["checkout", "-b", "rks/ship-test"]);
    setUpStrayFixture(projectRoot);
    const before = headSha(projectRoot);

    // files []: refused before anything is staged or committed.
    const refused = await callTool("rks_ship", { message: "ship empty", scope: "test", type: "feat", files: [] });
    expect(refused.ok).toBe(false);
    expect(headSha(projectRoot)).toBe(before);
    expect(stagedNames(projectRoot)).toEqual([]);

    // files omitted: the handler opts in. The later push step fails without an origin remote,
    // so assert on git log rather than on ok.
    await callTool("rks_ship", { message: "ship omitted", scope: "test", type: "feat" });
    expect(headSha(projectRoot)).not.toBe(before);
    const files = committedFiles(projectRoot);
    expect(files).toContain("x.txt");
    expect(files).toContain("y.txt");
    expect(files.some((f) => f.startsWith(".rks/"))).toBe(false);
  });

  it("runShip with files [] and no stageAll refuses before creating any branch", async () => {
    setUpStrayFixture(projectRoot);
    // initRepo leaves the repo on feature/test, so runShip's branch-creation path is live.
    expect(git(projectRoot, ["rev-parse", "--abbrev-ref", "HEAD"]).trim()).toBe("feature/test");
    const before = headSha(projectRoot);
    const branchesBefore = branchList(projectRoot);

    const res = await runShip({ projectRoot, message: "ship empty", scope: "test", type: "feat", files: [] });

    expect(res.ok).toBe(false);
    expect(res.error).toContain("stageAll: true");
    expect(headSha(projectRoot)).toBe(before);
    expect(branchList(projectRoot)).toBe(branchesBefore);
    expect(git(projectRoot, ["rev-parse", "--abbrev-ref", "HEAD"]).trim()).toBe("feature/test");
  });

  it("git agent git_commit tool with files omitted is refused and creates no commit", async () => {
    setUpStrayFixture(projectRoot);
    const before = headSha(projectRoot);
    const agent = createGitAgent({ projectId: "test", request: "test", projectRoot });
    const tool = agent.tools.find(t => t.name === "git_commit");
    expect(tool).toBeDefined();

    const res = await tool.execute({ message: "agent commit" });

    expect(res.ok).toBe(false);
    expect(headSha(projectRoot)).toBe(before);
    expect(stagedNames(projectRoot)).toEqual([]);
  });
});
