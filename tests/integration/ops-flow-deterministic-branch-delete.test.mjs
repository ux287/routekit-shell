/**
 * backlog.feat.ops-flow-deterministic-branch-delete (mock/integration tier).
 * A real git fixture repository: a tokened ops-session rks_branch_delete reaches runBranchDelete,
 * which spawns git with no LLM. loadContext and runAgent are mocked; git itself is real, except in
 * the one case that simulates a git branch delete that exits zero and changes nothing. Every
 * spawnSync carries a timeout.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

const h = vi.hoisted(() => {
  const state = { noopDelete: false };
  const wrap = async (importOriginal) => {
    const actual = await importOriginal();
    const spawnSync = (cmd, args, opts) => {
      const isDelete = cmd === "git" && Array.isArray(args) && args[0] === "branch"
        && args.some((a) => a === "-d" || a === "-D" || a === "--delete");
      if (state.noopDelete && isDelete) {
        return { pid: 0, output: [null, "", "simulated no-op delete"], stdout: "", stderr: "simulated no-op delete", status: 0, signal: null };
      }
      return actual.spawnSync(cmd, args, opts);
    };
    return { ...actual, spawnSync, default: { ...(actual.default ?? actual), spawnSync } };
  };
  return { state, wrap };
});
vi.mock("child_process", (importOriginal) => h.wrap(importOriginal));
vi.mock("node:child_process", (importOriginal) => h.wrap(importOriginal));

const ctxHolder = { current: null };
const loadContextMock = vi.fn(async () => ctxHolder.current);
vi.mock("../../packages/mcp-rks/src/server/project.mjs", async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, loadContext: loadContextMock };
});

const runAgentMock = vi.fn(async () => ({ ok: false, mocked: true }));
vi.mock("../../packages/mcp-rks/src/agents/runner.mjs", async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, runAgent: runAgentMock };
});

const { spawnSync } = await import("node:child_process");
const { createServer, TOOL_ARG_SCHEMAS } = await import("../../packages/mcp-rks/src/server.mjs");
const { createSession, resetToken } = await import("../../packages/mcp-rks/src/shared/governor-token.mjs");

const SPAWN_TIMEOUT_MS = 15_000;
const git = (cwd, args) => spawnSync("git", args, { cwd, encoding: "utf8", timeout: SPAWN_TIMEOUT_MS });
const TOOL = "rks_branch_delete";
const PROJECT_ID = "ops-flow-branch-delete-git-fixture";
const KEY_VARS = ["ANTHROPIC_API_KEY", "OPENAI_API_KEY"];
const ROOT_VARS = ["ROUTEKIT_PROJECT_ROOT", "RKS_PROJECT_ROOT", "RKS_VIA", "RKS_VIA_DEFAULT"];
const ENV_KEYS = [...KEY_VARS, ...ROOT_VARS];
let root;
let savedEnv;

const listed = (b) => git(root, ["branch", "--list", b]).stdout.trim() !== "";
const refs = () => git(root, ["for-each-ref", "--format=%(refname) %(objectname)"]).stdout;
const tip = (ref) => git(root, ["rev-parse", ref]).stdout.trim();
const opsToken = () => createSession({ projectId: PROJECT_ID, flowType: "ops" }).token;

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

async function callDelete(token, args) {
  const server = createServer();
  const client = new Client({ name: "test", version: "0.0.0" }, { capabilities: {} });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(st), client.connect(ct)]);
  let text;
  try {
    const r = await withArmedGate(() => client.callTool({ name: TOOL, arguments: { projectId: PROJECT_ID, _governorToken: token, ...args } }));
    text = r?.content?.[0]?.text ?? "{}";
  } finally {
    await client.close();
  }
  return JSON.parse(text);
}

beforeEach(() => {
  vi.clearAllMocks();
  resetToken();
  h.state.noopDelete = false;
  savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  for (const k of ENV_KEYS) delete process.env[k];
  root = fs.mkdtempSync(path.join(os.tmpdir(), "rks-ops-branch-delete-git-"));
  process.env.ROUTEKIT_PROJECT_ROOT = root;
  expect(git(root, ["init", "-q", "-b", "staging"]).status).toBe(0);
  expect(git(root, ["config", "user.email", "fixture@example.invalid"]).status).toBe(0);
  expect(git(root, ["config", "user.name", "Fixture"]).status).toBe(0);
  expect(git(root, ["config", "commit.gpgsign", "false"]).status).toBe(0);
  expect(git(root, ["config", "tag.gpgsign", "false"]).status).toBe(0);
  fs.writeFileSync(path.join(root, "README.md"), "fixture\n");
  fs.mkdirSync(path.join(root, ".rks"), { recursive: true });
  fs.writeFileSync(path.join(root, ".rks", "project.json"), JSON.stringify({ id: PROJECT_ID }));
  // The server persists session and lease state under <root>/.rks during the tokened call.
  fs.writeFileSync(path.join(root, ".gitignore"), ".rks/*\n!.rks/project.json\n.routekit/\n");
  expect(git(root, ["add", "README.md", ".gitignore", ".rks/project.json"]).status).toBe(0);
  expect(git(root, ["commit", "-q", "-m", "init"]).status).toBe(0);
  expect(git(root, ["branch", "merged"]).status).toBe(0);
  expect(git(root, ["branch", "main"]).status).toBe(0);
  expect(git(root, ["tag", "v0.0.1"]).status).toBe(0);
  expect(git(root, ["update-ref", "refs/remotes/origin/staging", "HEAD"]).status).toBe(0);
  expect(git(root, ["checkout", "-q", "-b", "unmerged"]).status).toBe(0);
  fs.writeFileSync(path.join(root, "extra.txt"), "unmerged work\n");
  expect(git(root, ["add", "extra.txt"]).status).toBe(0);
  expect(git(root, ["commit", "-q", "-m", "unmerged work"]).status).toBe(0);
  expect(git(root, ["checkout", "-q", "staging"]).status).toBe(0);
  ctxHolder.current = { record: { id: PROJECT_ID, root }, projectJson: { id: PROJECT_ID } };
});

afterEach(() => {
  h.state.noopDelete = false;
  resetToken();
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* best-effort */ }
});

describe("rks_branch_delete on a real fixture repository", () => {
  it("deletes a fully merged local branch with no API key and no agent call", async () => {
    for (const k of KEY_VARS) expect(process.env[k]).toBeUndefined();
    const sha = tip("merged");
    const res = await callDelete(opsToken(), { branch: "merged" });
    expect(res).toMatchObject({ ok: true, deleted: true, branch: "merged", tipSha: sha, forced: false });
    expect(listed("merged")).toBe(false);
    expect(runAgentMock).not.toHaveBeenCalled();
  });

  it("refuses an unmerged branch without force with unmerged_commits, the tip SHA and the count", async () => {
    const sha = tip("unmerged");
    const before = refs();
    const res = await callDelete(opsToken(), { branch: "unmerged" });
    expect(res).toMatchObject({ ok: false, reason: "unmerged_commits", branch: "unmerged", tipSha: sha, unmergedCount: 1 });
    expect(listed("unmerged")).toBe(true);
    expect(refs()).toBe(before);
  });

  it("deletes an unmerged branch with force and a reason and reports forced, the tip SHA and the reason", async () => {
    const sha = tip("unmerged");
    const res = await callDelete(opsToken(), { branch: "unmerged", force: true, reason: "work rebuilt on staging" });
    expect(res).toMatchObject({ ok: true, deleted: true, branch: "unmerged", tipSha: sha, forced: true, forceReason: "work rebuilt on staging" });
    expect(listed("unmerged")).toBe(false);
    expect(runAgentMock).not.toHaveBeenCalled();
  });

  it("refuses force without a non-empty reason with reason_required and keeps the branch", async () => {
    const token = opsToken();
    const before = refs();
    for (const extra of [{}, { reason: "" }, { reason: "   " }]) {
      const res = await callDelete(token, { branch: "unmerged", force: true, ...extra });
      expect(res, JSON.stringify(extra)).toMatchObject({ ok: false, reason: "reason_required" });
    }
    expect(listed("unmerged")).toBe(true);
    expect(refs()).toBe(before);
  });

  it("refuses the current branch with current_branch and changes no ref", async () => {
    expect(git(root, ["checkout", "-q", "merged"]).status).toBe(0);
    const before = refs();
    const res = await callDelete(opsToken(), { branch: "merged" });
    expect(res).toMatchObject({ ok: false, reason: "current_branch", branch: "merged" });
    expect(listed("merged")).toBe(true);
    expect(refs()).toBe(before);
  });

  it("refuses the base and production branches with protected_branch and changes no ref", async () => {
    expect(git(root, ["checkout", "-q", "-b", "work"]).status).toBe(0);
    const token = opsToken();
    const before = refs();
    for (const branch of ["staging", "main"]) {
      const res = await callDelete(token, { branch });
      expect(res, branch).toMatchObject({ ok: false, reason: "protected_branch", branch });
      expect(listed(branch), branch).toBe(true);
    }
    expect(refs()).toBe(before);
  });

  it("refuses a commit SHA, a tag, a remote ref and a missing branch with not_local_branch", async () => {
    const token = opsToken();
    const before = refs();
    for (const branch of [tip("HEAD"), "v0.0.1", "origin/staging", "no-such-branch"]) {
      const res = await callDelete(token, { branch });
      expect(res, branch).toMatchObject({ ok: false, reason: "not_local_branch" });
    }
    expect(refs()).toBe(before);
  });

  it("refuses a branch protected only by assertNotProtectedBranch (master alias) with protected_branch", async () => {
    expect(git(root, ["branch", "master"]).status).toBe(0);
    const before = refs();
    const res = await callDelete(opsToken(), { branch: "master" });
    expect(res).toMatchObject({ ok: false, reason: "protected_branch", branch: "master" });
    expect(listed("master")).toBe(true);
    expect(refs()).toBe(before);
  });

  it("refuses with base_branch_missing when the base branch has no local ref and changes no ref", async () => {
    ctxHolder.current = { record: { id: PROJECT_ID, root }, projectJson: { id: PROJECT_ID, baseBranch: "no-such-base" } };
    const before = refs();
    const res = await callDelete(opsToken(), { branch: "merged" });
    expect(res).toMatchObject({ ok: false, reason: "base_branch_missing", branch: "merged", baseBranch: "no-such-base" });
    expect(listed("merged")).toBe(true);
    expect(refs()).toBe(before);
  });

  it("reports ok false with git stderr when git exits zero but the branch is still listed", async () => {
    h.state.noopDelete = true;
    const res = await callDelete(opsToken(), { branch: "merged" });
    h.state.noopDelete = false;
    expect(res.ok).toBe(false);
    expect(res.deleted).not.toBe(true);
    expect(String(res.stderr ?? "")).toContain("simulated no-op delete");
    expect(listed("merged")).toBe(true);
  });
});

describe("rks_branch_delete registration", () => {
  it("TOOL_ARG_SCHEMAS carries the schema and the server advertises the tool", async () => {
    const schema = TOOL_ARG_SCHEMAS[TOOL];
    expect(schema).toBeDefined();
    expect(schema.parse({ projectId: PROJECT_ID, branch: "x" }).force).toBe(false);
    expect(schema.parse({ projectId: PROJECT_ID, branch: "x", force: true, reason: "r" })).toMatchObject({ force: true, reason: "r" });
    expect(() => schema.parse({ projectId: PROJECT_ID })).toThrow();
    const server = createServer();
    const client = new Client({ name: "test", version: "0.0.0" }, { capabilities: {} });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(st), client.connect(ct)]);
    try {
      const { tools } = await client.listTools();
      expect(tools.map((t) => t.name)).toContain(TOOL);
    } finally {
      await client.close();
    }
  });
});
