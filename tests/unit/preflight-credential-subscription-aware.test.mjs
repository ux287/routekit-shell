/**
 * Witness for backlog.fix.preflight-credential-check-subscription-aware.
 * The rks_preflight api_key check must report the credential rks_governor_init resolves
 * (resolveInitCredential), not ANTHROPIC_API_KEY alone.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const h = vi.hoisted(() => ({
  resolveInitCredential: vi.fn(),
  loadContext: vi.fn(),
  checkGitReadiness: vi.fn(),
  checkSecretScanPosture: vi.fn(),
}));
// Every way to start a process. Each throws when called, and the last test asserts none was called.
const p = vi.hoisted(() => Object.fromEntries(
  ["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"].map((k) => [k, vi.fn()]),
));

vi.mock("child_process", async (io) => ({ ...(await io()), ...p }));
vi.mock("node:child_process", async (io) => ({ ...(await io()), ...p }));
vi.mock("../../packages/mcp-rks/src/llm/claude-cli/subscription-status.mjs", async (io) => ({ ...(await io()), resolveInitCredential: h.resolveInitCredential }));
vi.mock("../../packages/mcp-rks/src/server/project.mjs", async (io) => ({ ...(await io()), loadContext: h.loadContext }));
vi.mock("../../packages/mcp-rks/src/server/preflight.mjs", async (io) => ({ ...(await io()), checkGitReadiness: h.checkGitReadiness, checkSecretScanPosture: h.checkSecretScanPosture }));

import { createHandlerRegistry } from "../../packages/mcp-rks/src/server/handlers/registry.mjs";
import { registerPlannerHandlers } from "../../packages/mcp-rks/src/server/handlers/planner.mjs";
import { admitFlows, subscriptionFixHint } from "../../packages/mcp-rks/src/llm/claude-cli/subscription-status.mjs";

// Stand-in values only. Named constants keep fixture values out of key-assignment patterns.
const FAKE_KEY = "test-key";
const BLANK_VALUE = "   ";
const ENV_KEYS = ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "RKS_SUBSCRIPTION_CREDENTIAL", "ROUTEKIT_LLM_MODEL", "HOME"];
const saved = {};
let root;

beforeEach(() => {
  for (const k of ENV_KEYS) { saved[k] = process.env[k]; delete process.env[k]; }
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "rks-preflight-cred-")));
  fs.mkdirSync(path.join(root, "notes"));
  fs.mkdirSync(path.join(root, "home"));
  // A RAG folder by default, so payload.ok turns on the api_key check alone.
  fs.mkdirSync(path.join(root, ".rks", "rag"), { recursive: true });
  process.env.HOME = path.join(root, "home");
  process.env.ROUTEKIT_LLM_MODEL = "test-model";
  for (const fn of Object.values(h)) fn.mockReset();
  for (const [name, fn] of Object.entries(p)) {
    fn.mockReset();
    fn.mockImplementation(() => { throw new Error(`process started: ${name}`); });
  }
  h.loadContext.mockImplementation(async (id) => ({ record: { id, root }, projectJson: {} }));
  h.checkGitReadiness.mockImplementation(() => [{ name: "git_probe", passed: true, hint: null }]);
  h.checkSecretScanPosture.mockImplementation(() => ({ name: "secret_scan", passed: true, detail: "", hint: null }));
});
afterEach(() => {
  for (const k of ENV_KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  fs.rmSync(root, { recursive: true, force: true });
});

const ALL_CLI = { "llm-planner": "claude-cli", reviewer: "claude-cli", "qa-agent": "claude-cli", "external-research": "claude-cli" };
// A full resolveInitCredential subscription result. The real admitFlows builds the capabilities map.
function sub({ ready = true, reason = null, researchBackend = "claude-cli", backends = {}, statusFile = { ok: true, path: "x" } } = {}) {
  return {
    credential: "subscription",
    capabilities: admitFlows({ credential: "subscription", researchBackend, agentBackends: { ...ALL_CLI, ...backends }, probe: { ready } }),
    subscription: { ready, reason, researchBackend },
    statusFile,
  };
}
const api = () => ({ credential: "api", capabilities: admitFlows({ credential: "api" }) });
const none = (extra = {}) => ({ credential: "none", capabilities: admitFlows({ credential: "none" }), ...extra });
const removeRag = () => fs.rmSync(path.join(root, ".rks"), { recursive: true, force: true });
// Pass a value to resolve with, or an Error to reject with.
async function run(result) {
  if (result instanceof Error) h.resolveInitCredential.mockRejectedValue(result);
  else h.resolveInitCredential.mockResolvedValue(result);
  const registry = createHandlerRegistry();
  registerPlannerHandlers(registry, {}, {});
  const args = { projectId: "preflight-cred-unit" };
  const res = await registry.lookupHandler("rks_preflight")(args, { tool: "rks_preflight", args });
  const payload = JSON.parse(res.content[0].text);
  return { payload, check: payload.checks.find((c) => c.name === "api_key") };
}
const backendHint = (agents) => `Set backend: claude-cli in .rks/agents.yaml for: ${agents}. Check that no backend environment variable overrides it.`;
const RESEARCH_FLOWS = ["research", "po", "qa", "arch", "build-offrail", "build-onrail"];
const NOT_READY_BLOCKED = [...RESEARCH_FLOWS.map((flow) => ({ flow, blockedBy: "research" })), { flow: "external-research", blockedBy: "external-research" }];
const READY = { name: "api_key", passed: true, credential: "subscription", ready: true, reason: null, blockedFlows: [], detail: "Claude subscription ready", hint: null };
const MODEL_NOTE = "On-rail Build also needs ROUTEKIT_LLM_MODEL.";
const STATUS_NOTE = "Hooks may still report keyless: .rks/state/llm-backend.json could not be written (EACCES).";
const RAG_HINT = "RAG retrieval works without a key (local embedder + LanceDB). Answer synthesis and governed workflows require ANTHROPIC_API_KEY.";
const SET_KEY = "Set ANTHROPIC_API_KEY in .env";
const UNRECOGNIZED = "Credential state not recognized. Restart the MCP server and run rks_preflight again.";
const failure = (msg) => ({
  name: "api_key", passed: false, credential: "none", detail: "Credential could not be checked", error: msg,
  hint: `Credential resolution failed: ${msg}. Fix the error, then run rks_preflight again.`,
});

describe("rks_preflight api_key check is subscription-aware", () => {
  // backlog.fix.child-prompt-drift-check-preflight-and-doctor: the aggregate over checkGitReadiness rows.
  it("a not-applicable prompt_drift row is neutral and payload.ok stays true", async () => {
    process.env.ANTHROPIC_API_KEY = FAKE_KEY;
    const naRow = { name: "prompt_drift", passed: null, notApplicable: true, detail: "not applicable", hint: "shell" };
    h.checkGitReadiness.mockImplementation(() => [{ name: "git_probe", passed: true, hint: null }, naRow]);
    const { payload, check } = await run(api());
    expect(check.passed).toBe(true);
    expect(payload.checks).toContainEqual(naRow);
    expect(payload.ok).toBe(true);
  });

  it("a failing advisory test_runner row is reported and payload.ok stays true", async () => {
    process.env.ANTHROPIC_API_KEY = FAKE_KEY;
    const { payload, check } = await run(api());
    expect(check.passed).toBe(true);
    const row = payload.checks.find((c) => c.name === "test_runner");
    expect(row).toMatchObject({ passed: false, advisory: true });
    expect(row.testRunner.folders.find((f) => f.folder === ".").outcome).toBe("none");
    expect(payload.ok).toBe(true);
  });

  it("a failing prompt_drift row makes payload.ok false and is reported in checks", async () => {
    process.env.ANTHROPIC_API_KEY = FAKE_KEY;
    const driftRow = {
      name: "prompt_drift", passed: false, drifted: ["agent-research.md"], missing: [],
      detail: "drifted: agent-research.md", hint: "Run routekit project sync.",
    };
    h.checkGitReadiness.mockImplementation(() => [{ name: "git_probe", passed: true, hint: null }, driftRow]);
    const { payload, check } = await run(api());
    expect(check.passed).toBe(true);
    expect(payload.checks).toContainEqual(driftRow);
    expect(payload.ok).toBe(false);
  });

  it("row 1 ANTHROPIC_API_KEY set passes as api", async () => {
    process.env.ANTHROPIC_API_KEY = FAKE_KEY;
    const { payload, check } = await run(api());
    expect(check).toEqual({ name: "api_key", passed: true, credential: "api", detail: null, hint: null });
    expect(payload.ok).toBe(true);
  });

  it("row 2 OPENAI_API_KEY only fails as api and never says keyless", async () => {
    process.env.OPENAI_API_KEY = FAKE_KEY;
    const { payload, check } = await run(api());
    expect(check).toEqual({ name: "api_key", passed: false, credential: "api", detail: "OPENAI_API_KEY is set, but this check needs ANTHROPIC_API_KEY", hint: SET_KEY });
    expect(`${check.detail} ${check.hint}`).not.toMatch(/keyless/i);
    expect(payload.ok).toBe(false);
  });

  it("a blank ANTHROPIC_API_KEY falls through to the resolved state", async () => {
    process.env.ANTHROPIC_API_KEY = BLANK_VALUE;
    removeRag();
    const ready = await run(sub());
    expect(ready.check).toEqual(READY);
    const off = await run(none());
    expect(off.check).toEqual({ name: "api_key", passed: false, credential: "none", detail: null, hint: SET_KEY });
    process.env.OPENAI_API_KEY = FAKE_KEY;
    const openai = await run(api());
    expect(openai.check.passed).toBe(false);
  });

  it("row 3 no project record and no key fails with the attach hint", async () => {
    h.loadContext.mockRejectedValue(new Error("Project not found"));
    const { payload, check } = await run(none());
    expect(check).toEqual({ name: "api_key", passed: false, credential: "none", detail: null, hint: "Run rks_init first. The subscription opt-in can be checked only for an attached project." });
    expect(payload.checks[0]).toEqual({ name: "project_attached", passed: false, hint: "Run rks_init first" });
    expect(payload.ok).toBe(false);
    expect(h.resolveInitCredential.mock.calls).toStrictEqual([[{ projectRoot: null }]]);
  });

  it("no project record with ANTHROPIC_API_KEY set still passes the check", async () => {
    process.env.ANTHROPIC_API_KEY = FAKE_KEY;
    h.loadContext.mockRejectedValue(new Error("Project not found"));
    const { payload, check } = await run(api());
    expect(check).toEqual({ name: "api_key", passed: true, credential: "api", detail: null, hint: null });
    expect(payload.ok).toBe(false);
  });

  it("row 4 opt-in off without a RAG folder keeps today's result", async () => {
    removeRag();
    const { payload, check } = await run(none());
    expect(check).toEqual({ name: "api_key", passed: false, credential: "none", detail: null, hint: SET_KEY });
    expect(payload.ok).toBe(false);
  });

  it("row 4 opt-in off with a RAG folder keeps today's keyless result", async () => {
    const { payload, check } = await run(none());
    expect(check).toEqual({ name: "api_key", passed: false, credential: "none", detail: "RAG retrieval available (keyless)", hint: RAG_HINT });
    expect(payload.ok).toBe(false);
  });

  it("row 5 known not-ready reasons fail with the fix for each reason", async () => {
    const seen = [];
    for (const reason of ["binary_not_found", "version_too_old", "not_subscription_auth"]) {
      seen.push((await run(sub({ ready: false, reason }))).check);
    }
    const want = (reason) => ({
      name: "api_key", passed: false, credential: "subscription", ready: false, reason, blockedFlows: NOT_READY_BLOCKED,
      detail: `Claude subscription not ready (${reason})`, hint: subscriptionFixHint({ probeReason: reason }),
    });
    expect(seen).toEqual([want("binary_not_found"), want("version_too_old"), want("not_subscription_auth")]);
    expect(new Set(seen.map((c) => c.hint)).size).toBe(3);
  });

  it("row 6 unconfirmed login reasons fail as could not be confirmed", async () => {
    const reasons = ["auth_status_failed", "probe_error", "version_failed", "version_unparseable", "auth_status_unparseable"];
    const seen = [];
    for (const reason of reasons) seen.push((await run(sub({ ready: false, reason }))).check);
    expect(seen).toEqual(reasons.map((reason) => ({
      name: "api_key", passed: false, credential: "subscription", ready: false, reason, blockedFlows: NOT_READY_BLOCKED,
      detail: `Claude subscription could not be confirmed (${reason})`, hint: subscriptionFixHint({ probeReason: reason }),
    })));
    expect(seen).toHaveLength(5);
  });

  it("row 6 no reason or no subscription object reads unknown", async () => {
    const want = {
      passed: false, credential: "subscription", ready: false,
      detail: "Claude subscription could not be confirmed (unknown)", hint: subscriptionFixHint({ probeReason: null }),
    };
    const noReason = await run(sub({ ready: false, reason: null }));
    expect(noReason.check).toMatchObject(want);
    expect(noReason.check.reason).toBeNull();
    expect(noReason.payload.ok).toBe(false);
    const missing = sub();
    delete missing.subscription;
    const gone = await run(missing);
    expect(gone.check).toMatchObject(want);
    expect(gone.check.reason).toBeNull();
    expect(gone.payload.ok).toBe(false);
  });

  it("rows 5 and 6 with a missing capabilities map report blockedFlows null", async () => {
    const noMap = (reason) => {
      const result = sub({ ready: false, reason });
      delete result.capabilities;
      return result;
    };
    const want = (reason, detail) => ({
      name: "api_key", passed: false, credential: "subscription", ready: false, reason, blockedFlows: null,
      detail, hint: subscriptionFixHint({ probeReason: reason }),
    });
    const row5 = await run(noMap("version_too_old"));
    expect(row5.check).toEqual(want("version_too_old", "Claude subscription not ready (version_too_old)"));
    const row6 = await run(noMap("probe_error"));
    expect(row6.check).toEqual(want("probe_error", "Claude subscription could not be confirmed (probe_error)"));
  });

  it("row 7 research not on claude-cli fails and names research", async () => {
    const { payload, check } = await run(sub({ researchBackend: "anthropic" }));
    expect(check).toEqual({
      ...READY, passed: false, blockedFlows: RESEARCH_FLOWS.map((flow) => ({ flow, blockedBy: "research" })),
      detail: "Claude subscription ready, but blocked: research, po, qa, arch, build-offrail, build-onrail", hint: backendHint("research"),
    });
    expect(payload.ok).toBe(false);
  });

  it("row 7 llm-planner not on claude-cli fails and names llm-planner", async () => {
    const { payload, check } = await run(sub({ backends: { "llm-planner": "anthropic" } }));
    expect(check).toEqual({
      ...READY, passed: false, blockedFlows: [{ flow: "build-onrail", blockedBy: "llm-planner" }],
      detail: "Claude subscription ready, but blocked: build-onrail", hint: backendHint("llm-planner"),
    });
    expect(payload.ok).toBe(false);
  });

  it("row 7 reviewer not on claude-cli fails and names reviewer", async () => {
    const { payload, check } = await run(sub({ backends: { reviewer: "anthropic" } }));
    expect(check).toEqual({
      ...READY, passed: false, blockedFlows: [{ flow: "build-onrail", blockedBy: "reviewer" }],
      detail: "Claude subscription ready, but blocked: build-onrail", hint: backendHint("reviewer"),
    });
    expect(payload.ok).toBe(false);
  });

  it("row 7 qa-agent not on claude-cli fails and names qa-agent", async () => {
    const { payload, check } = await run(sub({ backends: { "qa-agent": "anthropic" } }));
    expect(check).toEqual({
      ...READY, passed: false, blockedFlows: [{ flow: "build-onrail", blockedBy: "qa-agent" }],
      detail: "Claude subscription ready, but blocked: build-onrail", hint: backendHint("qa-agent"),
    });
    expect(payload.ok).toBe(false);
  });

  it("row 7 two blockers are each named once and adds no model or status note", async () => {
    delete process.env.ROUTEKIT_LLM_MODEL;
    const { check } = await run(sub({ researchBackend: "anthropic", backends: { "external-research": "anthropic" }, statusFile: { ok: false, error: "EACCES" } }));
    expect(check.passed).toBe(false);
    expect(check.blockedFlows).toEqual(NOT_READY_BLOCKED);
    expect(check.detail).toBe("Claude subscription ready, but blocked: research, po, qa, arch, build-offrail, build-onrail, external-research");
    expect(check.hint).toBe(backendHint("research, external-research"));
  });

  it("row 7 an unknown blocker reads Blocked by", async () => {
    const one = sub();
    one.capabilities.ship = { blocked: "unmapped_flow" };
    const { check } = await run(one);
    expect(check).toEqual({
      ...READY, passed: false, blockedFlows: [{ flow: "ship", blockedBy: "unmapped_flow" }],
      detail: "Claude subscription ready, but blocked: ship", hint: "Blocked by: unmapped_flow",
    });
    const two = sub({ backends: { reviewer: "anthropic" } });
    two.capabilities.ship = { blocked: "unmapped_flow" };
    const mixed = await run(two);
    expect(mixed.check.passed).toBe(false);
    expect(mixed.check.detail).toBe("Claude subscription ready, but blocked: build-onrail, ship");
    expect(mixed.check.hint).toBe(`${backendHint("reviewer")} Blocked by: unmapped_flow`);
  });

  it("row 7 a missing capabilities map fails as capabilities unknown", async () => {
    const want = {
      ...READY, passed: false, blockedFlows: null,
      detail: "Claude subscription ready, but blocked: capabilities unknown", hint: "Flow admission could not be checked. Run rks_preflight again.",
    };
    const absent = sub();
    delete absent.capabilities;
    const { payload, check } = await run(absent);
    expect(check).toEqual(want);
    expect(payload.ok).toBe(false);
    const empty = await run({ ...sub(), capabilities: {} });
    expect(empty.check).toEqual(want);
    const notObject = await run({ ...sub(), capabilities: "admitted" });
    expect(notObject.check).toEqual(want);
  });

  it("row 8 only external-research blocked passes and says so", async () => {
    const { payload, check } = await run(sub({ backends: { "external-research": "anthropic" } }));
    expect(check).toEqual({
      ...READY, blockedFlows: [{ flow: "external-research", blockedBy: "external-research" }],
      detail: "Claude subscription ready; optional external-research is blocked", hint: backendHint("external-research"),
    });
    expect(payload.ok).toBe(true);
  });

  it("row 9 nothing blocked passes with a null hint", async () => {
    const { payload, check } = await run(sub());
    expect(check).toEqual(READY);
    expect(payload.ok).toBe(true);
  });

  it("rows 8 and 9 add the model note when ROUTEKIT_LLM_MODEL is unset", async () => {
    delete process.env.ROUTEKIT_LLM_MODEL;
    const row9 = await run(sub());
    expect(row9.check).toEqual({ ...READY, hint: MODEL_NOTE });
    const row8 = await run(sub({ backends: { "external-research": "anthropic" } }));
    expect(row8.check.passed).toBe(true);
    expect(row8.check.hint).toBe(`${backendHint("external-research")} ${MODEL_NOTE}`);
  });

  it("rows 8 and 9 add the status file note when it could not be written", async () => {
    const statusFile = { ok: false, path: "x", error: "EACCES" };
    const row9 = await run(sub({ statusFile }));
    expect(row9.check).toEqual({ ...READY, hint: STATUS_NOTE });
    delete process.env.ROUTEKIT_LLM_MODEL;
    const row8 = await run(sub({ statusFile, backends: { "external-research": "anthropic" } }));
    expect(row8.check.passed).toBe(true);
    expect(row8.check.hint).toBe(`${backendHint("external-research")} ${MODEL_NOTE} ${STATUS_NOTE}`);
  });

  it("row 10 an unrecognized credential value fails and keeps the value", async () => {
    const { payload, check } = await run({ credential: "mystery", capabilities: {} });
    expect(check).toEqual({ name: "api_key", passed: false, credential: "mystery", detail: "Unrecognized credential state", hint: UNRECOGNIZED });
    expect(payload.ok).toBe(false);
  });

  it("row 10 a null resolution fails as an unknown credential", async () => {
    const { payload, check } = await run(null);
    expect(check).toEqual({ name: "api_key", passed: false, credential: "unknown", detail: "Unrecognized credential state", hint: UNRECOGNIZED });
    expect(payload.ok).toBe(false);
  });

  it("row 10 a resolution without a credential field fails as an unknown credential", async () => {
    const { check } = await run({ capabilities: {} });
    expect(check).toEqual({ name: "api_key", passed: false, credential: "unknown", detail: "Unrecognized credential state", hint: UNRECOGNIZED });
  });

  it("row 10 a missing credential keeps the credential key in the JSON payload", async () => {
    for (const result of [null, { capabilities: {} }]) {
      const { check } = await run(result);
      expect(Object.hasOwn(check, "credential")).toBe(true);
      expect(check.credential).toBe("unknown");
    }
  });

  it("row 10 a missing credential never yields the row 4 keyless result", async () => {
    for (const result of [null, { capabilities: {} }]) {
      const { check } = await run(result);
      expect(check.credential).not.toBe("none");
      expect(check.detail).toBe("Unrecognized credential state");
    }
  });

  it("row 11 a rejection or a synchronous throw fails without throwing", async () => {
    const rejected = await run(new Error("boom"));
    expect(rejected.check).toEqual(failure("boom"));
    expect(rejected.payload.ok).toBe(false);
    const registry = createHandlerRegistry();
    registerPlannerHandlers(registry, {}, {});
    h.resolveInitCredential.mockReset();
    h.resolveInitCredential.mockImplementation(() => { throw new Error("sync boom"); });
    const args = { projectId: "preflight-cred-unit" };
    const res = await registry.lookupHandler("rks_preflight")(args, { tool: "rks_preflight", args });
    expect(JSON.parse(res.content[0].text).checks[3]).toEqual(failure("sync boom"));
  });

  it("row 11 a result carrying an error fails with that error", async () => {
    const { payload, check } = await run(none({ error: "probe exploded" }));
    expect(check).toEqual(failure("probe exploded"));
    expect(check.hint).not.toMatch(/ANTHROPIC_API_KEY|keyless/i);
    expect(payload.ok).toBe(false);
  });

  it("row 11 is checked before row 1 and before row 3", async () => {
    h.loadContext.mockRejectedValue(new Error("Project not found"));
    const noRecord = await run(new Error("boom"));
    expect(noRecord.check).toEqual(failure("boom"));
    process.env.ANTHROPIC_API_KEY = FAKE_KEY;
    const keyed = await run(new Error("boom"));
    expect(keyed.check).toEqual(failure("boom"));
  });

  it("rows 5 to 7 never say keyless in detail or hint", async () => {
    const noCaps = sub();
    delete noCaps.capabilities;
    const noSub = sub();
    delete noSub.subscription;
    const states = [
      sub({ ready: false, reason: "binary_not_found" }), sub({ ready: false, reason: "probe_error" }), noSub, noCaps,
      sub({ researchBackend: "anthropic" }), sub({ backends: { reviewer: "anthropic" } }),
    ];
    const texts = [];
    for (const state of states) {
      const { check } = await run(state);
      texts.push(`${check.detail} ${check.hint}`);
    }
    expect(texts).toHaveLength(6);
    expect(texts.filter((t) => /keyless/i.test(t))).toEqual([]);
  });

  it("credential agrees with resolveInitCredential and the call is made once with the record root and no env", async () => {
    const got = [];
    for (const state of [api(), sub(), sub({ ready: false, reason: "probe_error" }), none(), { credential: "mystery", capabilities: {} }]) {
      got.push((await run(state)).check.credential);
    }
    expect(got).toEqual(["api", "subscription", "subscription", "none", "mystery"]);
    h.resolveInitCredential.mockReset();
    await run(sub());
    expect(h.resolveInitCredential.mock.calls).toStrictEqual([[{ projectRoot: root }]]);
  });

  it("the other checks keep their names and order with a project record", async () => {
    const { payload } = await run(sub());
    expect(payload.checks.map((c) => c.name)).toEqual(["project_attached", "notes_directory", "rag_initialized", "api_key", "git_probe", "secret_scan", "test_runner"]);
    expect(payload.checks[0]).toEqual({ name: "project_attached", passed: true, hint: null });
  });

  it("without a project record api_key is followed by one failed github_remote", async () => {
    h.loadContext.mockRejectedValue(new Error("Project not found"));
    const { payload } = await run(none());
    expect(payload.checks.map((c) => c.name)).toEqual(["project_attached", "notes_directory", "rag_initialized", "api_key", "github_remote"]);
    expect(payload.checks[4].passed).toBe(false);
    expect(h.checkGitReadiness).not.toHaveBeenCalled();
    expect(h.checkSecretScanPosture).not.toHaveBeenCalled();
  });

  it("starts no process and writes nothing to the project or home folder", async () => {
    const { payload } = await run(sub());
    // backlog.feat.detect-project-test-runner: positive control. The REAL test_runner row ran (a fresh
    // detection, not a stub) with write false, so the assertions below cover it.
    const row = payload.checks.find((c) => c.name === "test_runner");
    expect(row).toMatchObject({ advisory: true, stored: { written: false, reason: "not_requested" } });
    expect(row.testRunner.folders.length).toBeGreaterThan(0);
    await run(new Error("boom"));
    expect(Object.entries(p).filter(([, fn]) => fn.mock.calls.length > 0).map(([name]) => name)).toEqual([]);
    expect(h.resolveInitCredential).toHaveBeenCalledTimes(2);
    expect(fs.readdirSync(path.join(root, ".rks"))).toEqual(["rag"]);
    expect(fs.readdirSync(path.join(root, "home"))).toEqual([]);
  });
});
