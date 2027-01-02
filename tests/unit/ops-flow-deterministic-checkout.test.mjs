/**
 * Witness for backlog.feat.ops-flow-deterministic-checkout (mocked, no real subprocess).
 * AC1 / AC2: ops init and executing admit a tokened rks_checkout with no state transition.
 * AC4: OPS_FLOW_TOOLS has rks_checkout. AC5: open, story, qa and ship are unchanged.
 * child_process, runGitCheckout, loadContext and runAgent are mocked; the handler is
 * exercised through createServer() + InMemoryTransport, the pattern of
 * tests/unit/sync-staging-push-only-governance.test.mjs.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

vi.mock("child_process", async (importOriginal) => {
  const actual = await importOriginal();
  const benign = () => ({ stdout: "", stderr: "", status: 0 });
  return { ...actual, spawnSync: vi.fn(benign), execSync: vi.fn(() => ""), execFileSync: vi.fn(() => "") };
});

const runGitCheckoutMock = vi.fn(async ({ branch }) => ({ ok: true, previousBranch: "staging", currentBranch: branch, mocked: true }));
vi.mock("../../packages/mcp-rks/src/server/git-tools.mjs", async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, runGitCheckout: runGitCheckoutMock };
});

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
const { checkStateAllowed, getStates } = await import("../../packages/mcp-rks/src/shared/governor-state.mjs");
const {
  OPS_FLOW_TOOLS,
  STORY_FLOW_TOOLS,
  OPEN_FLOW_TOOLS,
  createSession,
  getSession,
  resetToken,
} = await import("../../packages/mcp-rks/src/shared/governor-token.mjs");

const PROJECT_ID = "ops-flow-checkout-fixture";
// The lane gate (server.mjs, loadBootLanePolicy) reads the boot root from the environment, never
// from the mocked loadContext. Pin it to a fixture root that carries .rks/project.json (no lanes
// key) so the lane is full both before and after
// backlog.feat.mcp-boot-root-validity.non-project-root-fails-closed, whatever root the runner inherits.
const ENV_KEYS = ["ROUTEKIT_PROJECT_ROOT", "RKS_PROJECT_ROOT", "RKS_VIA", "RKS_VIA_DEFAULT"];
let root;
let savedEnv;

beforeEach(() => {
  vi.clearAllMocks();
  resetToken();
  savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  for (const k of ENV_KEYS) delete process.env[k];
  root = fs.mkdtempSync(path.join(os.tmpdir(), "rks-ops-flow-checkout-unit-"));
  fs.mkdirSync(path.join(root, ".rks"), { recursive: true });
  fs.writeFileSync(path.join(root, ".rks", "project.json"), JSON.stringify({ id: PROJECT_ID }));
  process.env.ROUTEKIT_PROJECT_ROOT = root;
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

async function callCheckout(args) {
  const server = createServer();
  const client = new Client({ name: "test", version: "0.0.0" }, { capabilities: {} });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(st), client.connect(ct)]);
  try {
    const r = await withArmedGate(() => client.callTool({ name: "rks_checkout", arguments: args }));
    return r?.content?.[0]?.text ?? "";
  } finally {
    await client.close();
  }
}

describe("ops flow admits rks_checkout", () => {
  it("ops init allows rks_checkout", () => {
    expect(checkStateAllowed("ops", "init", "rks_checkout").allowed).toBe(true);
  });

  it("ops executing allows rks_checkout", () => {
    expect(checkStateAllowed("ops", "executing", "rks_checkout").allowed).toBe(true);
  });

  it("no ops transitions map names rks_checkout", () => {
    const states = Object.entries(getStates("ops"));
    expect(states.length).toBeGreaterThan(0);
    const offenders = states
      .filter(([, def]) => Object.keys(def.transitions || {}).includes("rks_checkout"))
      .map(([name]) => name);
    expect(offenders).toEqual([]);
  });

  it("OPS_FLOW_TOOLS has rks_checkout", () => {
    expect(OPS_FLOW_TOOLS.has("rks_checkout")).toBe(true);
  });
});

describe("tokened rks_checkout through the server", () => {
  it("ops session at init is admitted and stays init", async () => {
    const { token } = createSession({ projectId: PROJECT_ID, flowType: "ops" });
    expect(getSession(token).state).toBe("init");
    const text = await callCheckout({ projectId: PROJECT_ID, branch: "staging", _governorToken: token });
    expect(text).not.toContain("chain_violation");
    expect(runGitCheckoutMock).toHaveBeenCalledTimes(1);
    expect(runGitCheckoutMock.mock.calls[0][0]).toMatchObject({ projectRoot: root, branch: "staging" });
    expect(runAgentMock).not.toHaveBeenCalled();
    expect(getSession(token).state).toBe("init");
  });

  it("ops session at executing is admitted and stays executing", async () => {
    const { token } = createSession({ projectId: PROJECT_ID, flowType: "ops", initialState: "executing" });
    expect(getSession(token).state).toBe("executing");
    const text = await callCheckout({ projectId: PROJECT_ID, branch: "staging", _governorToken: token });
    expect(text).not.toContain("chain_violation");
    expect(runGitCheckoutMock).toHaveBeenCalledTimes(1);
    expect(runAgentMock).not.toHaveBeenCalled();
    expect(getSession(token).state).toBe("executing");
  });
});

describe("other flows unchanged", () => {
  it("open, story, qa and ship refuse rks_checkout in every state and their flow tool sets lack it", () => {
    const checked = [];
    const admitted = [];
    for (const flow of ["open", "story", "qa", "ship"]) {
      for (const state of Object.keys(getStates(flow))) {
        checked.push(`${flow}.${state}`);
        if (checkStateAllowed(flow, state, "rks_checkout").allowed) admitted.push(`${flow}.${state}`);
      }
    }
    expect(checked.length).toBeGreaterThan(0);
    expect(admitted).toEqual([]);
    expect(STORY_FLOW_TOOLS.has("rks_checkout")).toBe(false);
    expect(OPEN_FLOW_TOOLS.has("rks_checkout")).toBe(false);
  });
});
