/**
 * S6 git family: real-git, real-session evidence for the handlers moved into
 * packages/mcp-rks/src/server/handlers/git.mjs (backlog.feat.server-mjs-git-handler-family,
 * GI-TR1..GI-TR4). Moved write bodies run through createServer() over InMemoryTransport ONLY
 * against an os.tmpdir() git fixture that has no remote (asserted) and does not lie under the
 * repository, and the real repository is snapshotted before and after (S0 pattern) so a body
 * that escaped the fixture fails here. Every spawn carries an explicit timeout.
 * Argument projection and spy-level token pass-through: tests/unit/server-handler-git.test.mjs.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

vi.mock("@routekit/rag/tools", () => ({
  runRagEmbed: vi.fn().mockResolvedValue({ ok: true, addedEmbeddings: 0, removedCount: 0 }),
}));

import { createSession, endSession, getSession, flushPendingStashPops } from "../../packages/mcp-rks/src/shared/governor-token.mjs";
import { isTerminal, transitionOnResult } from "../../packages/mcp-rks/src/shared/governor-state.mjs";

const GIT_TIMEOUT_MS = 15_000;
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const PROJECT_ID = "s6-git-handler-fixture";
const BRANCH = "feature/s6-git-handler";
const TRACKED = "a.txt";
const DIRTY = "a (s6 uncommitted work)\n";

function git(dir, args) {
  const r = spawnSync("git", args, { cwd: dir, encoding: "utf8", timeout: GIT_TIMEOUT_MS });
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
  return r.stdout;
}
const repoSnapshot = () => ({
  head: git(REPO_ROOT, ["rev-parse", "HEAD"]).trim(),
  branch: git(REPO_ROOT, ["rev-parse", "--abbrev-ref", "HEAD"]).trim(),
  porcelain: git(REPO_ROOT, ["status", "--porcelain"]),
  stashes: git(REPO_ROOT, ["stash", "list"]),
});
const isUnder = (child, parent) => {
  const rel = path.relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
};
const readTracked = () => fs.readFileSync(path.join(fix, TRACKED), "utf8");

let fix;
let before;
const saved = {};

beforeAll(() => {
  before = repoSnapshot();
  fix = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "rks-s6-git-int-")));
  fs.mkdirSync(path.join(fix, ".rks"), { recursive: true });
  fs.writeFileSync(path.join(fix, ".rks", "project.json"), JSON.stringify({ id: PROJECT_ID, root: fix, kgFile: ".rks/kg.yaml" }));
  fs.writeFileSync(path.join(fix, ".rks", "kg.yaml"), "{}\n");
  git(fix, ["init", "-b", BRANCH]);
  git(fix, ["config", "user.email", "s6@example.com"]);
  git(fix, ["config", "user.name", "S6"]);
  fs.writeFileSync(path.join(fix, TRACKED), "a v1\n");
  git(fix, ["add", TRACKED]);
  git(fix, ["commit", "-m", "init"]);
  saved.root = process.env.ROUTEKIT_PROJECT_ROOT;
  saved.id = process.env.ROUTEKIT_PROJECT_ID;
  process.env.ROUTEKIT_PROJECT_ROOT = fix;
  process.env.ROUTEKIT_PROJECT_ID = PROJECT_ID;
});

afterAll(() => {
  if (saved.root === undefined) delete process.env.ROUTEKIT_PROJECT_ROOT;
  else process.env.ROUTEKIT_PROJECT_ROOT = saved.root;
  if (saved.id === undefined) delete process.env.ROUTEKIT_PROJECT_ID;
  else process.env.ROUTEKIT_PROJECT_ID = saved.id;
  if (fix) fs.rmSync(fix, { recursive: true, force: true });
});

// backlog.fix.test-suite-takes-real-governor-tokens: a tokened call runs with the token gate armed
// (NODE_ENV=production, RKS_TEST_MODE and RKS_SKIP_PREFLIGHT cleared) under a temp HOME (HOME,
// USERPROFILE and XDG_CONFIG_HOME); the env is restored and the temp HOME removed after it.
const ARMED_GATE_KEYS = ["NODE_ENV", "RKS_TEST_MODE", "RKS_SKIP_PREFLIGHT", "HOME", "USERPROFILE", "XDG_CONFIG_HOME", "RKS_REGISTRY_PATH"];
async function withArmedGate(fn) {
  const prev = Object.fromEntries(ARMED_GATE_KEYS.map((k) => [k, process.env[k]]));
  const gateHome = fs.mkdtempSync(path.join(os.tmpdir(), "armed-gate-home-"));
  process.env.NODE_ENV = "production";
  delete process.env.RKS_TEST_MODE;
  delete process.env.RKS_SKIP_PREFLIGHT;
  process.env.HOME = gateHome;
  process.env.USERPROFILE = gateHome;
  process.env.XDG_CONFIG_HOME = path.join(gateHome, ".config");
  // A temp project registry (the VITEST-only RKS_REGISTRY_PATH seam), never the live projects/index.jsonl.
  process.env.RKS_REGISTRY_PATH = path.join(gateHome, "registry.jsonl");
  try {
    return await fn();
  } finally {
    for (const k of ARMED_GATE_KEYS) {
      if (prev[k] === undefined) delete process.env[k];
      else process.env[k] = prev[k];
    }
    fs.rmSync(gateHome, { recursive: true, force: true });
  }
}

async function callTool(name, args) {
  const { createServer } = await import("../../packages/mcp-rks/src/server.mjs");
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
  const server = createServer();
  const client = new Client({ name: "s6-git", version: "0.0.0" }, { capabilities: {} });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(st), client.connect(ct)]);
  try {
    const r = await withArmedGate(() => client.callTool({ name, arguments: args }));
    const text = r.content?.[0]?.text ?? "";
    try {
      return JSON.parse(text);
    } catch {
      return { ok: false, raw: text };
    }
  } finally {
    await client.close().catch(() => {});
  }
}

describe("S6 moved git handlers against a remote-less temp fixture", { timeout: 30_000 }, () => {
  it("GI-TR1 the fixture has no remote and does not lie under the repository", () => {
    expect(git(fix, ["remote"]).trim()).toBe("");
    expect(isUnder(fix, REPO_ROOT)).toBe(false);
  });

  it("GI-TR2 ship token: rks_git_commit commits in the fixture (committed); rks_git_push with no remote is ok:false (failed)", async () => {
    const { token } = createSession({ projectId: PROJECT_ID, flowType: "ship" });
    try {
      const headBefore = git(fix, ["rev-parse", "HEAD"]).trim();
      fs.writeFileSync(path.join(fix, TRACKED), "a v2 (s6 commit)\n");
      const commit = await callTool("rks_git_commit", { projectId: PROJECT_ID, message: "s6 moved-body commit", files: [TRACKED], _governorToken: token });
      expect(commit.ok, JSON.stringify(commit)).toBe(true);
      expect(git(fix, ["rev-parse", "HEAD"]).trim()).not.toBe(headBefore);
      expect(git(fix, ["log", "-1", "--format=%s"])).toContain("s6 moved-body commit");
      expect(getSession(token)?.state).toBe("committed");

      const push = await callTool("rks_git_push", { projectId: PROJECT_ID, _governorToken: token });
      expect(push.ok, JSON.stringify(push)).toBe(false);
      expect(push.remote).toBe("origin");
      expect(push.branch).toBe(BRANCH);
      // git_push.error moves committed -> failed; failed is terminal for the ship flow, so
      // advanceStateOnResult ends the session (governor-token.mjs isTerminal -> endSession).
      expect(transitionOnResult("ship", "committed", "git_push.error")).toBe("failed");
      expect(isTerminal("ship", "failed")).toBe(true);
      expect(getSession(token)).toBeNull();
      expect(git(fix, ["remote"]).trim()).toBe("");
    } finally {
      endSession(token);
    }
  });

  it("GI-TR3 ops token: rks_stash save arms pendingStash and stashes; pop restores and clears; endSession then pops nothing", async () => {
    const { token } = createSession({ projectId: PROJECT_ID, flowType: "ops", problemId: "s6-stash" });
    const committed = readTracked();
    try {
      fs.writeFileSync(path.join(fix, TRACKED), DIRTY);
      const save = await callTool("rks_stash", { projectId: PROJECT_ID, action: "save", message: "s6", _governorToken: token });
      expect(save.ok, JSON.stringify(save)).toBe(true);
      expect(getSession(token)?.pendingStash).toBe(true);
      expect(readTracked()).toBe(committed);
      expect(git(fix, ["stash", "list"]).trim()).not.toBe("");

      const pop = await callTool("rks_stash", { projectId: PROJECT_ID, action: "pop", _governorToken: token });
      expect(pop.ok, JSON.stringify(pop)).toBe(true);
      expect(getSession(token)?.pendingStash).toBeFalsy();
      expect(readTracked()).toBe(DIRTY);
      expect(git(fix, ["stash", "list"]).trim()).toBe("");
    } finally {
      endSession(token);
      await flushPendingStashPops();
    }
    // The arm was cleared by pop: endSession had nothing to pop, so the work is exactly as left.
    expect(git(fix, ["stash", "list"]).trim()).toBe("");
    expect(readTracked()).toBe(DIRTY);
  });

  // ── backlog.fix.stash-created-detected-by-ref-movement ──
  // Each test starts from a clean tracked tree with the files below. The stash list is never wiped
  // (exec-unscoped-commit-landmine TR12/TR24 bans that everywhere): each test captures the list it
  // starts with as `base` and asserts relative to it.
  const FILES = ["b.txt", "c.txt", "d.txt"];
  const resetFixture = () => {
    git(fix, ["checkout", "--", "."]);
    let added = false;
    for (const f of FILES) {
      if (!fs.existsSync(path.join(fix, f))) {
        fs.writeFileSync(path.join(fix, f), `${f} v1\n`);
        git(fix, ["add", f]);
        added = true;
      }
    }
    if (added) git(fix, ["commit", "-m", "extra tracked files"]);
    expect(git(fix, ["status", "--porcelain", "--untracked-files=no"]).trim()).toBe("");
  };
  const stashShas = () => git(fix, ["stash", "list", "--format=%H"]).split("\n").map((l) => l.trim()).filter(Boolean);
  const stashRef = () => git(fix, ["rev-parse", "refs/stash"]).trim();
  // A stash made with git directly, changing only `file`.
  // Every direct stash gets unique content: two identical stashes made within one second would be
  // the same commit, and git records no new reflog entry for it.
  let directSeq = 0;
  const pushDirect = (file, text) => {
    directSeq += 1;
    fs.writeFileSync(path.join(fix, file), `${text}#${directSeq}\n`);
    git(fix, ["stash", "push", "-m", `direct ${file} #${directSeq}`]);
    return stashRef();
  };
  const readFile = (f) => fs.readFileSync(path.join(fix, f), "utf8");

  it("GI-TR5 rks_stash save on a dirty fixture reports stashCreated true and the refs/stash SHA and arms pendingStash", async () => {
    resetFixture();
    const base = stashShas();
    let sessionSha;
    const { token } = createSession({ projectId: PROJECT_ID, flowType: "ops", problemId: "s6-stash-tr5" });
    try {
      fs.writeFileSync(path.join(fix, TRACKED), DIRTY);
      const save = await callTool("rks_stash", { projectId: PROJECT_ID, action: "save", message: "tr5", _governorToken: token });
      expect(save.ok, JSON.stringify(save)).toBe(true);
      expect(save.stashCreated).toBe(true);
      expect(save.stashSha).toBe(stashRef());
      sessionSha = save.stashSha;
      expect(getSession(token)?.pendingStash).toBe(true);
    } finally {
      endSession(token);
      await flushPendingStashPops();
    }
    // The session-end auto-pop restored the change.
    expect(readTracked()).toBe(DIRTY);
    expect(stashShas()).toEqual(base);
    expect(stashShas()).not.toContain(sessionSha);
    git(fix, ["checkout", "--", "."]);
  });

  it("GI-TR6 rks_stash save on a clean fixture reports stashCreated false and stashSha null and arms nothing", async () => {
    resetFixture();
    // An existing stash, so refs/stash exists before the save and must simply not move.
    pushDirect("b.txt", "b older\n");
    const listBefore = git(fix, ["stash", "list"]);
    const { token } = createSession({ projectId: PROJECT_ID, flowType: "ops", problemId: "s6-stash-tr6" });
    try {
      const save = await callTool("rks_stash", { projectId: PROJECT_ID, action: "save", message: "tr6", _governorToken: token });
      expect(save.ok, JSON.stringify(save)).toBe(true);
      expect(save.stashCreated).toBe(false);
      expect(save.stashSha).toBeNull();
      expect(getSession(token)?.pendingStash).toBeFalsy();
      expect(git(fix, ["stash", "list"])).toBe(listBefore);
    } finally {
      endSession(token);
      await flushPendingStashPops();
    }
    expect(git(fix, ["stash", "list"])).toBe(listBefore);
  });

  it("GI-TR7 session-end auto-pop pops the session's recorded stash and leaves an older and a newer stash in the list", async () => {
    resetFixture();
    const base = stashShas();
    const older = pushDirect("b.txt", "b older\n");
    const { token } = createSession({ projectId: PROJECT_ID, flowType: "ops", problemId: "s6-stash-tr7" });
    let sessionSha;
    try {
      fs.writeFileSync(path.join(fix, TRACKED), DIRTY);
      const save = await callTool("rks_stash", { projectId: PROJECT_ID, action: "save", message: "tr7", _governorToken: token });
      expect(save.stashCreated, JSON.stringify(save)).toBe(true);
      sessionSha = save.stashSha;
      expect(getSession(token)?.pendingStash).toBe(true);
    } catch (e) {
      endSession(token);
      await flushPendingStashPops();
      throw e;
    }
    const newer = pushDirect("c.txt", "c newer\n");
    expect(stashShas()).toEqual([newer, sessionSha, older, ...base]);
    endSession(token);
    const outcomes = await flushPendingStashPops();
    expect(outcomes.find((o) => o?.token === token)?.ok).toBe(true);
    expect(readTracked()).toBe(DIRTY);
    expect(readFile("b.txt")).toBe("b.txt v1\n");
    expect(readFile("c.txt")).toBe("c.txt v1\n");
    expect(stashShas()).toEqual([newer, older, ...base]);
    expect(stashShas()).not.toContain(sessionSha);
    git(fix, ["checkout", "--", "."]);
  });

  it("GI-TR8 session-end auto-pop pops nothing and reports not found when the recorded stash was dropped", async () => {
    resetFixture();
    const base = stashShas();
    const older = pushDirect("b.txt", "b older\n");
    const { token } = createSession({ projectId: PROJECT_ID, flowType: "ops", problemId: "s6-stash-tr8" });
    let sessionSha;
    try {
      fs.writeFileSync(path.join(fix, TRACKED), DIRTY);
      const save = await callTool("rks_stash", { projectId: PROJECT_ID, action: "save", message: "tr8", _governorToken: token });
      expect(save.stashCreated, JSON.stringify(save)).toBe(true);
      sessionSha = save.stashSha;
    } catch (e) {
      endSession(token);
      await flushPendingStashPops();
      throw e;
    }
    git(fix, ["stash", "drop", "stash@{0}"]);
    expect(stashShas()).toEqual([older, ...base]);
    const porcelainBefore = git(fix, ["status", "--porcelain"]);

    const { runGitStash } = await import("../../packages/mcp-rks/src/server/git-tools.mjs");
    const direct = await runGitStash({ projectRoot: fix, action: "pop", stashSha: sessionSha });
    expect(direct.ok).toBe(false);
    expect(direct.error).toContain("not found");

    endSession(token);
    const outcomes = await flushPendingStashPops();
    const mine = outcomes.find((o) => o?.token === token);
    expect(mine?.ok).toBe(false);
    expect(mine?.error).toContain("not found");
    // Nothing was popped: the older stash is still listed and the working tree is unchanged.
    expect(stashShas()).toEqual([older, ...base]);
    expect(git(fix, ["status", "--porcelain"])).toBe(porcelainBefore);
    expect(readFile("b.txt")).toBe("b.txt v1\n");
  });

  it("GI-TR9 runGitStash pop by stashSha pops that entry at its current index; pop without stashSha pops stash@{0}", async () => {
    resetFixture();
    const { runGitStash } = await import("../../packages/mcp-rks/src/server/git-tools.mjs");
    const base = stashShas();
    const s1 = pushDirect("b.txt", "b one\n");
    const s2 = pushDirect("c.txt", "c two\n");
    const s3 = pushDirect("d.txt", "d three\n");
    expect(stashShas()).toEqual([s3, s2, s1, ...base]);

    const byShaRes = await runGitStash({ projectRoot: fix, action: "pop", stashSha: s2 });
    expect(byShaRes).toMatchObject({ ok: true, action: "pop", stashIndex: 1, stashSha: s2 });
    expect(readFile("c.txt")).toMatch(/^c two\n#\d+\n$/);
    expect(stashShas()).toEqual([s3, s1, ...base]);

    git(fix, ["checkout", "--", "."]);
    const topRes = await runGitStash({ projectRoot: fix, action: "pop" });
    expect(topRes).toMatchObject({ ok: true, action: "pop", stashIndex: 0 });
    expect(readFile("d.txt")).toMatch(/^d three\n#\d+\n$/);
    expect(stashShas()).toEqual([s1, ...base]);
    git(fix, ["checkout", "--", "."]);
  });

  // ── backlog.fix.stash-pop-by-sha-real-conflict-integration-test ──
  it("GI-TR12 runGitStash pop by a listed stashSha into a real merge conflict returns ok false, keeps the entry and leaves the file unmerged", async () => {
    // Every fixture git call below goes through git(), which passes timeout: GIT_TIMEOUT_MS to spawnSync.
    resetFixture();
    const { runGitStash } = await import("../../packages/mcp-rks/src/server/git-tools.mjs");
    const base = stashShas();
    const headBefore = git(fix, ["rev-parse", "HEAD"]).trim();
    const target = pushDirect("b.txt", "b stashed\n");
    expect(stashShas()).toEqual([target, ...base]);
    try {
      // A committed change to the same line the stash changed, so applying the stash conflicts.
      fs.writeFileSync(path.join(fix, "b.txt"), "b committed conflicting\n");
      git(fix, ["add", "b.txt"]);
      git(fix, ["commit", "-m", "conflicting b.txt"]);
      expect(git(fix, ["status", "--porcelain", "--untracked-files=no"]).trim()).toBe("");

      const res = await runGitStash({ projectRoot: fix, action: "pop", stashSha: target });
      expect(res.ok, JSON.stringify(res)).toBe(false);
      expect(res.reason).not.toBe("stash_not_found");
      expect(stashShas()).toContain(target);
      expect(stashShas()).toEqual([target, ...base]);
      const unmerged = git(fix, ["diff", "--name-only", "--diff-filter=U"]).split("\n").map((l) => l.trim()).filter(Boolean);
      expect(unmerged).toEqual(["b.txt"]);
      expect(git(fix, ["status", "--porcelain", "--untracked-files=no"])).toContain("UU b.txt");
    } finally {
      // resetFixture's `checkout -- .` refuses unmerged paths: reset to the pre-test HEAD, which clears
      // the unmerged index and the conflicting commit, then drop the recorded stash by its current index.
      git(fix, ["reset", "--hard", headBefore]);
      const idx = stashShas().indexOf(target);
      if (idx !== -1) git(fix, ["stash", "drop", `stash@{${idx}}`]);
    }
    expect(stashShas()).toEqual(base);
    expect(git(fix, ["status", "--porcelain", "--untracked-files=no"]).trim()).toBe("");
    expect(readFile("b.txt")).toBe("b.txt v1\n");
  });

  // ── backlog.fix.stash-pop-not-found-machine-code ──
  it("GI-TR10 runGitStash pop by a stashSha absent from the stash list returns reason stash_not_found and pops nothing", async () => {
    resetFixture();
    const { runGitStash } = await import("../../packages/mcp-rks/src/server/git-tools.mjs");
    const base = stashShas();
    const older = pushDirect("b.txt", "b older\n");
    const gone = pushDirect("c.txt", "c gone\n");
    git(fix, ["stash", "drop", "stash@{0}"]);
    expect(stashShas()).toEqual([older, ...base]);
    const porcelainBefore = git(fix, ["status", "--porcelain"]);

    const res = await runGitStash({ projectRoot: fix, action: "pop", stashSha: gone });
    expect(res).toMatchObject({ ok: false, action: "pop", reason: "stash_not_found", stashSha: gone });
    expect(res.error).toBe(`Recorded stash ${gone} not found in the stash list; nothing was popped`);
    expect(stashShas()).toEqual([older, ...base]);
    expect(git(fix, ["status", "--porcelain"])).toBe(porcelainBefore);
    expect(readFile("b.txt")).toBe("b.txt v1\n");
    expect(readFile("c.txt")).toBe("c.txt v1\n");
  });

  it("GI-TR11 runGitStash pop by a listed stashSha that git refuses returns ok false without reason stash_not_found and keeps the entry", async () => {
    resetFixture();
    const { runGitStash } = await import("../../packages/mcp-rks/src/server/git-tools.mjs");
    const base = stashShas();
    const target = pushDirect("b.txt", "b stashed\n");
    fs.writeFileSync(path.join(fix, "b.txt"), "b local uncommitted\n");

    const res = await runGitStash({ projectRoot: fix, action: "pop", stashSha: target });
    expect(res.ok).toBe(false);
    expect(res.reason).not.toBe("stash_not_found");
    expect(stashShas()).toEqual([target, ...base]);
    expect(readFile("b.txt")).toBe("b local uncommitted\n");

    git(fix, ["checkout", "--", "."]);
    git(fix, ["stash", "drop", "stash@{0}"]);
    expect(stashShas()).toEqual(base);
  });

  it("GI-TR4 the real repository's HEAD, branch, status and stash list are unchanged by this file", () => {
    expect(repoSnapshot()).toEqual(before);
  });
});
