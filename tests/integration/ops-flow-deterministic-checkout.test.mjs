/**
 * Witness for backlog.feat.ops-flow-deterministic-checkout AC3 (mock/integration tier).
 * A real git fixture repository: a tokened ops-session rks_checkout reaches runGitCheckout,
 * switches HEAD to an existing branch, and makes no agent call with no API key set.
 * loadContext and runAgent are mocked; git itself is real. Every spawnSync carries a timeout.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawnSync } from "node:child_process";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

const SPAWN_TIMEOUT_MS = 15_000;
const git = (cwd, args) => spawnSync("git", args, { cwd, encoding: "utf8", timeout: SPAWN_TIMEOUT_MS });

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

const { createServer } = await import("../../packages/mcp-rks/src/server.mjs");
const { createSession, resetToken } = await import("../../packages/mcp-rks/src/shared/governor-token.mjs");

const PROJECT_ID = "ops-flow-checkout-git-fixture";
const KEY_VARS = ["ANTHROPIC_API_KEY", "OPENAI_API_KEY"];
// The lane gate reads the boot root from the environment, never from the mocked loadContext. The
// fixture root carries .rks/project.json (no lanes key), so the lane is full both before and after
// backlog.feat.mcp-boot-root-validity.non-project-root-fails-closed, whatever root the runner inherits.
const ROOT_VARS = ["ROUTEKIT_PROJECT_ROOT", "RKS_PROJECT_ROOT", "RKS_VIA", "RKS_VIA_DEFAULT"];
const ENV_KEYS = [...KEY_VARS, ...ROOT_VARS];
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
let root;
let savedEnv;

beforeEach(() => {
  vi.clearAllMocks();
  resetToken();
  savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  for (const k of ENV_KEYS) delete process.env[k];
  root = fs.mkdtempSync(path.join(os.tmpdir(), "rks-ops-checkout-git-"));
  process.env.ROUTEKIT_PROJECT_ROOT = root;
  expect(git(root, ["init", "-q", "-b", "staging"]).status).toBe(0);
  expect(git(root, ["config", "user.email", "fixture@example.invalid"]).status).toBe(0);
  expect(git(root, ["config", "user.name", "Fixture"]).status).toBe(0);
  expect(git(root, ["config", "commit.gpgsign", "false"]).status).toBe(0);
  fs.writeFileSync(path.join(root, "README.md"), "fixture\n");
  fs.mkdirSync(path.join(root, ".rks"), { recursive: true });
  fs.writeFileSync(path.join(root, ".rks", "project.json"), JSON.stringify({ id: PROJECT_ID }));
  // The server persists session and lease state under <root>/.rks during the tokened call;
  // ignore it so runGitCheckout's git status --porcelain check sees a clean worktree.
  fs.writeFileSync(path.join(root, ".gitignore"), ".rks/*\n!.rks/project.json\n.routekit/\n");
  expect(git(root, ["add", "README.md", ".gitignore", ".rks/project.json"]).status).toBe(0);
  expect(git(root, ["commit", "-q", "-m", "init"]).status).toBe(0);
  expect(git(root, ["branch", "feature-x"]).status).toBe(0);
  ctxHolder.current = { record: { id: PROJECT_ID, root }, projectJson: { id: PROJECT_ID } };
});

afterEach(() => {
  resetToken();
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* best-effort */ }
});

describe("rks_checkout in an ops session on a real fixture repository", () => {
  it("switches HEAD to an existing branch with no API key and no agent call", async () => {
    for (const k of KEY_VARS) expect(process.env[k]).toBeUndefined();
    expect(git(root, ["rev-parse", "--abbrev-ref", "HEAD"]).stdout.trim()).toBe("staging");
    expect(git(root, ["status", "--porcelain"]).stdout).toBe("");
    const { token } = createSession({ projectId: PROJECT_ID, flowType: "ops" });
    const server = createServer();
    const client = new Client({ name: "test", version: "0.0.0" }, { capabilities: {} });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(st), client.connect(ct)]);
    let text;
    try {
      const r = await withArmedGate(() => client.callTool({ name: "rks_checkout", arguments: { projectId: PROJECT_ID, branch: "feature-x", _governorToken: token } }));
      text = r?.content?.[0]?.text ?? "{}";
    } finally {
      await client.close();
    }
    const res = JSON.parse(text);
    expect(res).toMatchObject({ ok: true, currentBranch: "feature-x" });
    expect(git(root, ["rev-parse", "--abbrev-ref", "HEAD"]).stdout.trim()).toBe("feature-x");
    expect(runAgentMock).not.toHaveBeenCalled();
  });

  it("refuses a commit sha with not_a_local_branch and leaves HEAD on its branch", async () => {
    const sha = git(root, ["rev-parse", "HEAD"]).stdout.trim();
    expect(git(root, ["symbolic-ref", "-q", "HEAD"]).stdout.trim()).toBe("refs/heads/staging");
    const { token } = createSession({ projectId: PROJECT_ID, flowType: "ops" });
    const server = createServer();
    const client = new Client({ name: "test", version: "0.0.0" }, { capabilities: {} });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(st), client.connect(ct)]);
    let text;
    try {
      const r = await withArmedGate(() => client.callTool({ name: "rks_checkout", arguments: { projectId: PROJECT_ID, branch: sha, _governorToken: token } }));
      text = r?.content?.[0]?.text ?? "{}";
    } finally {
      await client.close();
    }
    const res = JSON.parse(text);
    expect(res).toMatchObject({ ok: false, reason: "not_a_local_branch", branch: sha });
    expect(git(root, ["symbolic-ref", "-q", "HEAD"]).stdout.trim()).toBe("refs/heads/staging");
    expect(git(root, ["rev-parse", "HEAD"]).stdout.trim()).toBe(sha);
    expect(runAgentMock).not.toHaveBeenCalled();
  });
});
