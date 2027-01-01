/**
 * backlog.fix.offrail-session-token-survives-mcp-restart: the off-rail owner's governor token is
 * re-attached after an MCP server restart from server-held lease state, and a project_leased refusal no
 * longer shows a session holder's token.
 *
 * Unit tier. A restart is simulated IN-PROCESS: vi.resetModules plus fresh dynamic imports against the
 * same fs.mkdtempSync project root, so the in-memory session map is empty while the records on disk
 * survive. A peer mid-critical-section is a test-held node:sqlite BEGIN EXCLUSIVE on the lease dir's
 * kernel lock file. guardrailsOff / guardrailsOn / guardrailsAbort, loadContext and runAgent are mocked,
 * so the governance handlers and the server dispatch run against the REAL lease and session modules with
 * no worktree effect. No subprocess is spawned.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { getStartState } from "../../packages/mcp-rks/src/shared/governor-state.mjs";

const h = vi.hoisted(() => ({
  guardrailsOff: vi.fn(),
  guardrailsOn: vi.fn(),
  guardrailsAbort: vi.fn(),
  loadRoot: { value: null },
}));

vi.mock("../../packages/mcp-rks/src/server/guardrails-audit.mjs", async (io) => ({ ...(await io()), guardrailsOff: h.guardrailsOff, guardrailsOn: h.guardrailsOn, guardrailsAbort: h.guardrailsAbort }));
vi.mock("../../packages/mcp-rks/src/server/project.mjs", async (io) => ({
  ...(await io()),
  loadContext: async (projectId) => ({ record: { id: projectId, root: h.loadRoot.value }, projectJson: {} }),
}));
vi.mock("../../packages/mcp-rks/src/agents/runner.mjs", async (io) => ({
  ...(await io()),
  runAgent: vi.fn(async () => ({ ok: true, summary: "auto-routed agent answer" })),
}));

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const INIT_PATH = path.join(ROOT, "packages/mcp-rks/src/tools/governor-init.mjs");
const TOKEN_PATH = path.join(ROOT, "packages/mcp-rks/src/shared/governor-token.mjs");
const LEASE_PATH = path.join(ROOT, "packages/mcp-rks/src/shared/project-lease.mjs");
const GOV_PATH = path.join(ROOT, "packages/mcp-rks/src/server/handlers/governance.mjs");
const REGISTRY_PATH = path.join(ROOT, "packages/mcp-rks/src/server/handlers/registry.mjs");
const SERVER_PATH = path.join(ROOT, "packages/mcp-rks/src/server.mjs");
const ADMISSION_PATH = path.join(ROOT, "packages/mcp-rks/src/shared/admission-table.mjs");

const MAX_AGE_MS = 30 * 60 * 1000;
const REDACTED = /^session:sha256:[0-9a-f]{12}$/;
const ENV_KEYS = ["RKS_DISPATCH_RUN_ID", "RKS_ACTOR", "RKS_VIA", "RKS_VIA_DEFAULT"];

let dir, tok, init, lease, emitSpy;

// Fresh module instances against the same project root simulate an MCP server restart.
async function boot() {
  vi.resetModules();
  tok = await import(TOKEN_PATH);
  init = await import(INIT_PATH);
  lease = await import(LEASE_PATH);
  emitSpy = vi.spyOn(lease.leaseTelemetry, "emit");
  tok.setProjectRoot(dir);
}

const recordPath = (token) => path.join(dir, ".rks", "session", "governor", `${token}.json`);
const readRecordFile = (token) => JSON.parse(fs.readFileSync(recordPath(token), "utf8"));
const rewriteRecord = (token, patch) => fs.writeFileSync(recordPath(token), JSON.stringify({ ...readRecordFile(token), ...patch }, null, 2));
const leaseFiles = () => {
  const d = path.join(dir, ".rks", "session", "lease");
  if (!fs.existsSync(d)) return [];
  return fs.readdirSync(d).filter((n) => n.endsWith(".json") && !n.startsWith(".")).map((n) => path.join(d, n));
};
const leaseRecords = () => leaseFiles().map((p) => JSON.parse(fs.readFileSync(p, "utf8")));
const holderOf = (token) => leaseRecords().find((r) => r.holderKey === `session:${token}`);
const sessionsByHolder = () => Object.fromEntries(leaseRecords().map((r) => [r.holderKey, Object.keys(r.sessions || {}).sort()]));
const events = (name) => emitSpy.mock.calls.filter((c) => c[0] === name).map((c) => c[2]);
const offRailEvidence = () => fs.mkdirSync(path.join(dir, ".routekit", "hooks.bak"), { recursive: true });
const parse = (res) => JSON.parse(res.content[0].text);
const longAgo = () => Date.now() - MAX_AGE_MS - 60_000;
const redactedFor = (holderKey) => `session:sha256:${crypto.createHash("sha256").update(holderKey).digest("hex").slice(0, 12)}`;

function rewriteHolder(holderKey, patch) {
  let hits = 0;
  for (const p of leaseFiles()) {
    const rec = JSON.parse(fs.readFileSync(p, "utf8"));
    if (rec.holderKey !== holderKey) continue;
    fs.writeFileSync(p, JSON.stringify({ ...rec, ...patch }, null, 2));
    hits += 1;
  }
  expect(hits).toBe(1);
}

// An off-rail owner: a story session whose own lease holder convertToOffRail converted, which records
// the converting token as the holder's offRailToken, with the off-rail evidence (hooks.bak) present.
function offRailOwner(problemId = "backlog.feat.offrail-owner", projectId = "p") {
  const story = init.handleGovernorInit({ projectId, problemId });
  expect(story.ok).toBe(true);
  const conv = lease.convertToOffRail({ projectRoot: dir, projectId, token: story.token, problemId });
  expect(conv).toMatchObject({ ok: true, converted: true });
  offRailEvidence();
  return story.token;
}

async function governance() {
  const { createHandlerRegistry } = await import(REGISTRY_PATH);
  const { registerGovernanceHandlers } = await import(GOV_PATH);
  // backlog.fix.guardrails-off-refuses-stale-server-tools: this registry-only setup loads no server.mjs, so it records what
  // the server.mjs on disk declares, as server.mjs does when it loads, in the fresh module instance the handler uses.
  const freshness = await import(path.join(ROOT, "packages/mcp-rks/src/shared/server-tool-freshness.mjs"));
  freshness.recordLoadedToolNames(freshness.toolNamesFromServerSource(fs.readFileSync(freshness.SERVER_SOURCE_PATH, "utf8")));
  const r = createHandlerRegistry();
  const pass = z.object({}).passthrough();
  registerGovernanceHandlers(r, {
    guardrailsOffSchema: pass, guardrailsOnSchema: pass, guardrailsAbortSchema: pass, guardrailsStatusSchema: pass,
    phaseRepairSchema: pass, archVerdictSchema: pass, governorInitSchema: pass, governorEndSchema: pass,
  }, {
    getDendronContext: vi.fn(), assertNotesDir: vi.fn(), notePathFromFilename: vi.fn(), commitDendronWriteResult: vi.fn(),
    reconcileActiveScopeOnInit: vi.fn(() => ({ removed: false, reason: "offrail-reattach-test" })),
  });
  return (tool, args, ctx = {}) => r.lookupHandler(tool)(args, Object.freeze({ tool, args, activeToken: undefined, governorToken: undefined, clientName: null, ...ctx }));
}

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "offrail-reattach-"));
  h.loadRoot.value = dir;
  for (const k of ENV_KEYS) delete process.env[k];
  h.guardrailsOff.mockReset();
  h.guardrailsOn.mockReset();
  h.guardrailsAbort.mockReset();
  h.guardrailsOff.mockImplementation(async () => { offRailEvidence(); return { ok: true, sessionId: "off-1" }; });
  h.guardrailsOn.mockImplementation(async () => { fs.rmSync(path.join(dir, ".routekit", "hooks.bak"), { recursive: true, force: true }); return { ok: true }; });
  h.guardrailsAbort.mockImplementation(async () => { fs.rmSync(path.join(dir, ".routekit", "hooks.bak"), { recursive: true, force: true }); return { ok: true }; });
  await boot();
});

afterEach(() => {
  vi.useRealTimers();
  try { tok.resetToken(); } catch { /* ignore */ }
  try { tok.setProjectRoot(null); } catch { /* ignore */ }
  for (const k of ENV_KEYS) delete process.env[k];
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("off-rail owner re-attach after a simulated MCP restart", () => {
  it("AC1 - an idle owner record is kept, refreshed and accepted, and its token stays in the off-rail holder sessions", async () => {
    const token = offRailOwner();
    const old = longAgo();
    rewriteRecord(token, { lastActivity: old, createdAt: old });
    await boot();
    expect(tok.validateToken(token)).toBe(true);
    expect(fs.existsSync(recordPath(token))).toBe(true);
    expect(readRecordFile(token).lastActivity).toBeGreaterThan(old);
    expect(readRecordFile(token).reattachedFromLease).toBe(true);
    expect(tok.getSession(token).reattachedFromLease).toBe(true);
    const holder = holderOf(token);
    expect(holder.offRail).toBe(true);
    expect(Object.keys(holder.sessions)).toContain(token);
    expect(events("lease.released").filter((e) => e.holderKey === `session:${token}` && e.reason === "expired")).toEqual([]);
  });

  it("AC2 - with the record deleted and the token dropped from sessions, the owner token is rebuilt from the lease and held off-rail", async () => {
    const problemId = "backlog.feat.offrail-rebuilt";
    const token = offRailOwner(problemId);
    fs.rmSync(recordPath(token));
    rewriteHolder(`session:${token}`, { sessions: {} });
    await boot();
    expect(tok.validateToken(token)).toBe(true);
    const s = tok.getSession(token);
    expect(s).toMatchObject({ projectId: "p", problemId, flowType: "story", guardrailsDisabled: false, state: getStartState("story") });
    expect(s.problemId).toBe(holderOf(token).offRailProblemId);
    expect(s.reattachedFromLease).toBe(true);
    expect(fs.existsSync(recordPath(token))).toBe(true);
    expect(Object.keys(holderOf(token).sessions)).toContain(token);
    expect(lease.checkLease({ projectRoot: dir, token })).toMatchObject({ status: "held", offRail: true });
  });

  it("AC3 - unknown, dead, holderKey, redacted and prefix tokens are refused with nothing written, and the owner token is then accepted", async () => {
    const owner = offRailOwner();
    const dead = tok.createSession({ projectId: "p" }).token;
    const old = longAgo();
    rewriteRecord(dead, { lastActivity: old, createdAt: old });
    fs.rmSync(recordPath(owner));
    await boot();
    const holderKey = `session:${owner}`;
    const candidates = [crypto.randomUUID(), dead, holderKey, redactedFor(holderKey), owner.slice(0, -1)];
    const before = sessionsByHolder();
    const results = candidates.map((t) => ({ t, valid: tok.validateToken(t), record: fs.existsSync(recordPath(t)) }));
    expect(results).toEqual(candidates.map((t) => ({ t, valid: false, record: false })));
    expect(sessionsByHolder()).toEqual(before);
    // Positive control on the same holder: the owner token itself re-attaches.
    expect(tok.validateToken(owner)).toBe(true);
  });

  it("AC3 - an anonymous off-rail holder re-attaches no token", async () => {
    const dead = tok.createSession({ projectId: "p" }).token;
    const old = longAgo();
    rewriteRecord(dead, { lastActivity: old, createdAt: old });
    const conv = lease.convertToOffRail({ projectRoot: dir, projectId: "p", token: null, problemId: "backlog.feat.anon" });
    expect(conv).toMatchObject({ ok: true, created: true });
    offRailEvidence();
    expect(leaseRecords().find((r) => r.holderKey === conv.holderKey).offRailToken).toBeNull();
    await boot();
    const candidates = [crypto.randomUUID(), dead];
    const before = sessionsByHolder();
    const results = candidates.map((t) => ({ t, valid: tok.validateToken(t), record: fs.existsSync(recordPath(t)) }));
    expect(results).toEqual(candidates.map((t) => ({ t, valid: false, record: false })));
    expect(sessionsByHolder()).toEqual(before);
  });

  it("AC3 - an orphaned off-rail holder re-attaches nothing", async () => {
    const owner = offRailOwner();
    fs.rmSync(recordPath(owner));
    fs.rmSync(path.join(dir, ".routekit", "hooks.bak"), { recursive: true, force: true });
    fs.writeFileSync(path.join(dir, ".rks", "guardrails-state.json"), JSON.stringify({ active: true }));
    rewriteHolder(`session:${owner}`, { offRailConvertedAt: Date.now() - lease.OFFRAIL_CONVERSION_GRACE_MS - 60_000 });
    await boot();
    const before = sessionsByHolder();
    expect(tok.validateToken(owner)).toBe(false);
    expect(fs.existsSync(recordPath(owner))).toBe(false);
    expect(sessionsByHolder()).toEqual(before);
  });

  it("AC3 - a remote-lane off-rail holder re-attaches nothing", async () => {
    const owner = offRailOwner();
    fs.rmSync(recordPath(owner));
    rewriteHolder(`session:${owner}`, { via: "remote" });
    await boot();
    const before = sessionsByHolder();
    expect(tok.validateToken(owner)).toBe(false);
    expect(fs.existsSync(recordPath(owner))).toBe(false);
    expect(sessionsByHolder()).toEqual(before);
  });

  it("AC4 - an idle record whose token owns no off-rail lease is still unlinked and released as expired", async () => {
    const owner = offRailOwner();
    const other = init.handleGovernorInit({ projectId: "q", problemId: "backlog.feat.not-offrail" });
    expect(other.ok).toBe(true);
    const old = longAgo();
    rewriteRecord(other.token, { lastActivity: old, createdAt: old });
    await boot();
    expect(tok.validateToken(other.token)).toBe(false);
    expect(fs.existsSync(recordPath(other.token))).toBe(false);
    expect(events("lease.released")).toContainEqual({ projectId: "q", holderKey: `session:${other.token}`, reason: "expired" });
    expect(fs.existsSync(recordPath(owner))).toBe(true);
  });

  it("AC4 - a fresh executing owner record is kept and refused, and is not overwritten by a re-attach", async () => {
    const owner = offRailOwner();
    rewriteRecord(owner, { state: "executing", lastActivity: Date.now() });
    await boot();
    expect(tok.validateToken(owner)).toBe(false);
    const rec = readRecordFile(owner);
    expect(rec.state).toBe("executing");
    expect(rec.reattachedFromLease).toBeUndefined();
    expect(Object.keys(holderOf(owner).sessions)).toContain(owner);
  });

  it("AC8 - while a peer holds the lease lock the owner token is refused and nothing changes, and once the lock is free it re-attaches", async () => {
    const token = offRailOwner();
    const old = longAgo();
    rewriteRecord(token, { lastActivity: old, createdAt: old });
    await boot();
    const lockPath = path.join(lease.getLeaseDir(dir), "acquire.sqlite");
    expect(fs.existsSync(lockPath)).toBe(true);
    const before = leaseRecords();
    const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
    const held = new DatabaseSync(lockPath);
    held.exec("PRAGMA busy_timeout = 0");
    held.exec("BEGIN EXCLUSIVE");
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    let during;
    let logged;
    try {
      during = tok.validateToken(token);
      logged = errSpy.mock.calls.map((c) => c.map(String).join(" "));
    } finally {
      held.exec("COMMIT");
      held.close();
      errSpy.mockRestore();
    }
    expect(during).toBe(false);
    expect(logged.some((l) => l.includes("off-rail owner re-attach check"))).toBe(true);
    expect(logged.join("\n")).not.toContain(token);
    expect(fs.existsSync(recordPath(token))).toBe(true);
    expect(leaseRecords()).toEqual(before);
    expect(tok.validateToken(token)).toBe(true);
  });

  it("AC8 - while the re-attach check throws the owner token is refused, its record survives, holder sessions are unchanged and the failure is logged", async () => {
    const token = offRailOwner();
    const old = longAgo();
    rewriteRecord(token, { lastActivity: old, createdAt: old });
    // A second off-rail owner (another project) whose record is gone exercises the rebuild path.
    const rebuilt = offRailOwner("backlog.feat.offrail-throw-rebuilt", "q");
    fs.rmSync(recordPath(rebuilt));
    const before = leaseRecords();
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.doMock(LEASE_PATH, async (io) => ({ ...(await io()), reattachOffRailOwner: () => { throw new Error("reattach check unavailable (test)"); } }));
    let results;
    let logged;
    try {
      await boot();
      results = [tok.validateToken(token), tok.validateToken(rebuilt)];
      logged = errSpy.mock.calls.map((c) => c.map(String).join(" "));
    } finally {
      vi.doUnmock(LEASE_PATH);
      errSpy.mockRestore();
    }
    expect(results).toEqual([false, false]);
    expect(fs.existsSync(recordPath(token))).toBe(true);
    expect(readRecordFile(token).lastActivity).toBe(old);
    expect(readRecordFile(token).reattachedFromLease).toBeUndefined();
    expect(fs.existsSync(recordPath(rebuilt))).toBe(false);
    expect(leaseRecords()).toEqual(before);
    expect(events("lease.released").filter((e) => e.reason === "expired")).toEqual([]);
    expect(logged.filter((l) => l.includes("re-attach check failed")).length).toBeGreaterThanOrEqual(2);
    expect(logged.join("\n")).not.toContain(token);
    expect(logged.join("\n")).not.toContain(rebuilt);
    // Positive control: once the check works again, the same idle owner token re-attaches.
    await boot();
    expect(tok.validateToken(token)).toBe(true);
  });

  it("AC9 - an owner that ended its own session while off-rail is re-attached, and tokens that never held the off-rail lease are not", () => {
    const token = offRailOwner();
    expect(tok.endSession(token)).toEqual({ released: false, holderKey: `session:${token}`, remaining: "offrail", store: "disk" });
    expect(tok.getSession(token)).toBeNull();
    const other = init.handleGovernorInit({ projectId: "q" });
    expect(other.ok).toBe(true);
    tok.endSession(other.token);
    expect([tok.validateToken(other.token), tok.validateToken(crypto.randomUUID())]).toEqual([false, false]);
    expect(tok.validateToken(token)).toBe(true);
    expect(Object.keys(holderOf(token).sessions)).toContain(token);
    expect(tok.getSession(token).guardrailsDisabled).toBe(false);
  });
});

describe("a re-attached session is limited to the off-rail exits (AC10)", () => {
  const EXITS = ["rks_governor_end", "rks_guardrails_abort", "rks_guardrails_on", "rks_guardrails_review_preview", "rks_guardrails_status"];
  const OUTSIDE = ["rks_git_commit", "dendron_create_note", "dendron_update_field", "dendron_read_note", "rks_guardrails_off", "rks_guardrails_apply_blocks", "rks_governor_init", "rks_project_get", "rks_agent_research", "rks_plan", "rks_exec"];
  const ARGS = { projectId: "p", filename: "research.reattach-probe", message: "probe" };
  const SESSION_CONTEXT = { stage: "session", tokenPresent: true, tokenValid: true, tokenGateArmed: true, leaseRefused: false };

  function expectExitsOnly(token) {
    expect(EXITS.map((t) => [t, tok.checkAllowedTool(token, t, ARGS)])).toEqual(EXITS.map((t) => [t, null]));
    for (const t of OUTSIDE) {
      expect(tok.checkAllowedTool(token, t, ARGS), t).toMatchObject({ ok: false, error: "chain_violation", reason: "reattached_offrail_exits_only", tool: t });
    }
  }

  it("AC10 - the admission table lists exactly the five off-rail exits, and its deny row refuses a marked session only", async () => {
    const adm = await import(ADMISSION_PATH);
    expect([...adm.REATTACHED_OFFRAIL_TOOL_NAMES].sort()).toEqual(EXITS);
    const row = adm.ADMISSION_TABLE.find((r) => r.id === adm.REATTACHED_OFFRAIL_ROW_ID);
    expect(row).toMatchObject({ stage: "session", layer: "chain", effect: "deny", reason: "reattached_offrail_exits_only" });
    const marked = { flowType: "story", state: getStartState("story"), problemId: "backlog.x", reattachedFromLease: true };
    const unmarked = { flowType: "story", state: getStartState("story"), problemId: "backlog.x" };
    const at = (tool, session, extra = {}) => adm.decide({ tool, args: { filename: "research.x" }, session, context: { ...SESSION_CONTEXT, ...extra } });
    expect(at("dendron_create_note", marked)).toMatchObject({ effect: "deny", layer: "chain", reason: "reattached_offrail_exits_only", matchedRule: adm.REATTACHED_OFFRAIL_ROW_ID });
    expect(at("rks_project_get", marked).matchedRule).toBe(adm.REATTACHED_OFFRAIL_ROW_ID);
    // Positive control: the same COMMON tool is admitted for an unmarked session.
    expect(at("rks_project_get", unmarked).effect).toBe("allow");
    expect(EXITS.map((t) => at(t, marked).effect)).toEqual(EXITS.map(() => "allow"));
    // The lease row still outranks the restriction.
    expect(at("dendron_create_note", marked, { leaseRefused: true })).toMatchObject({ layer: "lease", matchedRule: "session.lease.lost" });
  });

  it("AC10 - a kept re-attached record is marked and admitted only for the off-rail exits", async () => {
    const token = offRailOwner("backlog.feat.offrail-kept-limited");
    const old = longAgo();
    rewriteRecord(token, { lastActivity: old, createdAt: old });
    await boot();
    expect(tok.validateToken(token)).toBe(true);
    expect(tok.getSession(token).reattachedFromLease).toBe(true);
    expect(readRecordFile(token).reattachedFromLease).toBe(true);
    expectExitsOnly(token);
  });

  it("AC10 - a session rebuilt from the lease is admitted only for the off-rail exits", async () => {
    const token = offRailOwner("backlog.feat.offrail-rebuilt-limited");
    fs.rmSync(recordPath(token));
    rewriteHolder(`session:${token}`, { sessions: {} });
    await boot();
    expect(tok.validateToken(token)).toBe(true);
    expect(tok.getSession(token).reattachedFromLease).toBe(true);
    expectExitsOnly(token);
  });

  it("AC10 - an owner re-attached after ending its own session is admitted only for the off-rail exits", () => {
    const token = offRailOwner("backlog.feat.offrail-ended-limited");
    tok.endSession(token);
    expect(tok.validateToken(token)).toBe(true);
    expect(tok.getSession(token).reattachedFromLease).toBe(true);
    expectExitsOnly(token);
  });

  it("AC10 - an owner session that was never re-attached keeps its admission (positive control)", () => {
    const token = offRailOwner("backlog.feat.offrail-never-lost");
    expect(tok.getSession(token).reattachedFromLease).toBeUndefined();
    expect(tok.checkAllowedTool(token, "rks_project_get", ARGS)).toBeNull();
    expect(tok.checkAllowedTool(token, "rks_guardrails_on", ARGS)).toBeNull();
  });
});

describe("off-rail exits after a re-attach (AC5)", () => {
  async function reattachedOwner(problemId) {
    const call = await governance();
    const story = init.handleGovernorInit({ projectId: "p", problemId });
    expect(story.ok).toBe(true);
    const off = parse(await call("rks_guardrails_off", { projectId: "p", reason: "r", problemId }, { governorToken: story.token }));
    expect(off.ok).toBe(true);
    const old = longAgo();
    rewriteRecord(story.token, { lastActivity: old, createdAt: old });
    await boot();
    const after = await governance();
    expect(tok.validateToken(story.token)).toBe(true);
    return { token: story.token, call: after };
  }

  it("AC5 - rks_guardrails_on ends the re-attached owner session with ended true", async () => {
    const { token, call } = await reattachedOwner("backlog.feat.offrail-reattach-on");
    const res = parse(await call("rks_guardrails_on", { projectId: "p", detail: "full" }, { governorToken: token }));
    expect(res.offRailSessionEnd).toEqual([{ token, ended: true }]);
    expect(tok.getSession(token)).toBeNull();
  });

  it("AC5 - rks_guardrails_abort ends the re-attached owner session with ended true", async () => {
    const { token, call } = await reattachedOwner("backlog.feat.offrail-reattach-abort");
    const res = parse(await call("rks_guardrails_abort", { projectId: "p" }, { governorToken: token }));
    expect(res.offRailSessionEnd).toEqual([{ token, ended: true }]);
    expect(tok.getSession(token)).toBeNull();
  });
});

describe("server dispatch after a re-attach (AC5)", () => {
  const PROJECT_ID = "offrail-restart-fixture";
  // The token gate is bypassed under any of these; armedPreview clears all three for one call.
  const GATE_ENV = ["NODE_ENV", "RKS_SKIP_PREFLIGHT", "RKS_TEST_MODE"];
  let client = null;
  let server = null;
  let saved = null;

  beforeEach(() => {
    fs.mkdirSync(path.join(dir, ".rks"), { recursive: true });
    fs.mkdirSync(path.join(dir, "routekit"), { recursive: true });
    fs.writeFileSync(path.join(dir, ".rks", "project.json"), JSON.stringify({ id: PROJECT_ID, root: dir, kgFile: "routekit/kg.yaml" }, null, 2));
    fs.writeFileSync(path.join(dir, "routekit", "kg.yaml"), "project: fixture\n");
    saved = { root: process.env.ROUTEKIT_PROJECT_ROOT, id: process.env.ROUTEKIT_PROJECT_ID };
    process.env.ROUTEKIT_PROJECT_ROOT = dir;
    process.env.ROUTEKIT_PROJECT_ID = PROJECT_ID;
  });

  afterEach(async () => {
    try { await client?.close(); } catch { /* ignore */ }
    try { await server?.close(); } catch { /* ignore */ }
    client = null;
    server = null;
    if (saved.root === undefined) delete process.env.ROUTEKIT_PROJECT_ROOT; else process.env.ROUTEKIT_PROJECT_ROOT = saved.root;
    if (saved.id === undefined) delete process.env.ROUTEKIT_PROJECT_ID; else process.env.ROUTEKIT_PROJECT_ID = saved.id;
  });

  async function connect() {
    const { createServer } = await import(SERVER_PATH);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    server = createServer();
    client = new Client({ name: "offrail-reattach", version: "1.0.0" }, { capabilities: {} });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  }

  async function armedCall(name, args) {
    const prev = Object.fromEntries(GATE_ENV.map((k) => [k, process.env[k]]));
    process.env.NODE_ENV = "production";
    delete process.env.RKS_SKIP_PREFLIGHT;
    delete process.env.RKS_TEST_MODE;
    try {
      const res = await client.callTool({ name, arguments: args });
      return JSON.parse(res?.content?.[0]?.text ?? "{}");
    } finally {
      for (const k of GATE_ENV) { if (prev[k] === undefined) delete process.env[k]; else process.env[k] = prev[k]; }
    }
  }

  const armedPreview = (token) => armedCall("rks_guardrails_review_preview", { projectId: PROJECT_ID, _governorToken: token });

  it("AC5 - the re-attached owner reaches rks_guardrails_review_preview past the token gate and the ownership check", async () => {
    const problemId = "backlog.feat.offrail-preview-reattach";
    const token = offRailOwner(problemId, PROJECT_ID);
    // An open off-rail session in the session log, so the preview reaches its ownership check. No
    // active-scope.json exists, so an owner that passes the check is refused no_scope next.
    fs.writeFileSync(path.join(dir, ".rks", "guardrails-off-sessions.jsonl"), JSON.stringify({ sessionId: "sess-reattach", startedAt: new Date().toISOString(), headCommit: "0".repeat(40), problemId, branch: "main", reason: "fixture" }) + "\n");
    const old = longAgo();
    rewriteRecord(token, { lastActivity: old, createdAt: old });
    await boot();
    await connect();
    // Positive control 1: the gate is armed for this tool, so a token nothing can validate is refused.
    const unknown = await armedPreview(crypto.randomUUID());
    expect(unknown).toMatchObject({ error: "unauthorized", tokenStatus: "not_found_or_expired" });
    // Positive control 2: a valid token that does not hold the lease off-rail is refused at ownership.
    const outsider = tok.createSession({ projectId: PROJECT_ID });
    expect((await armedPreview(outsider.token)).reason).toBe("not_off_rail_owner");
    const owned = await armedPreview(token);
    expect(owned.tokenStatus).not.toBe("not_found_or_expired");
    expect(owned.reason).not.toBe("not_off_rail_owner");
    expect(owned).toMatchObject({ ok: false, preview: true, reason: "no_scope" });
  }, 60_000);

  it("AC10 - through the dispatch the re-attached owner is refused write tools and no note is written", async () => {
    const token = offRailOwner("backlog.feat.offrail-dispatch-limited", PROJECT_ID);
    const old = longAgo();
    rewriteRecord(token, { lastActivity: old, createdAt: old });
    await boot();
    await connect();
    const probe = path.join(dir, "notes", "research.reattach-probe.md");
    const write = await armedCall("dendron_create_note", { projectId: PROJECT_ID, filename: "research.reattach-probe", title: "probe", content: "probe", _governorToken: token });
    expect(write).toMatchObject({ ok: false, error: "chain_violation", reason: "reattached_offrail_exits_only", tool: "dendron_create_note" });
    expect(fs.existsSync(probe)).toBe(false);
    const commit = await armedCall("rks_git_commit", { projectId: PROJECT_ID, message: "probe", files: ["probe.txt"], _governorToken: token });
    expect(commit).toMatchObject({ ok: false, error: "chain_violation", reason: "reattached_offrail_exits_only", tool: "rks_git_commit" });
    // Positive control on the same dispatch: the same token still reaches the exit it re-attached for.
    const preview = await armedPreview(token);
    expect(preview.tokenStatus).not.toBe("not_found_or_expired");
    expect(preview.error).not.toBe("chain_violation");
    expect(tok.getSession(token).reattachedFromLease).toBe(true);
  }, 60_000);
});

describe("project_leased refusals redact a session holder token (AC6)", () => {
  it("AC6 - acquireLease and init refusals by a session holder show one stable redacted holderKey, and the record, init echo and lease.refused are as specified", () => {
    const s = init.handleGovernorInit({ projectId: "p", problemId: "backlog.feat.redact-holder" });
    expect(s.ok).toBe(true);
    expect(s.lease.holderKey).toBe(`session:${s.token}`);
    const first = lease.acquireLease({ projectRoot: dir, projectId: "p", flowType: "qa", problemId: "x", token: "tok-peer-1" });
    const second = lease.acquireLease({ projectRoot: dir, projectId: "p", flowType: "qa", problemId: "x", token: "tok-peer-2" });
    const viaInit = init.handleGovernorInit({ projectId: "p", flowType: "qa", problemId: "backlog.feat.redact-peer" });
    const refusals = [first, second, viaInit];
    expect(refusals.map((r) => r.reason)).toEqual(["project_leased", "project_leased", "project_leased"]);
    expect(refusals.map((r) => REDACTED.test(r.holder.holderKey))).toEqual([true, true, true]);
    expect(refusals.map((r) => JSON.stringify(r.holder).includes(s.token))).toEqual([false, false, false]);
    expect(second.holder.holderKey).toBe(first.holder.holderKey);
    expect(viaInit.holder.holderKey).toBe(first.holder.holderKey);
    expect(leaseRecords().map((r) => r.holderKey)).toContain(`session:${s.token}`);
    const refused = events("lease.refused");
    expect(refused.length).toBeGreaterThanOrEqual(3);
    expect(refused.map((p) => REDACTED.test(p.holder?.holderKey ?? ""))).toEqual(refused.map(() => true));
    expect(JSON.stringify(refused)).not.toContain(s.token);
  });

  it("AC6 - a convertToOffRail refusal by a session holder shows the same redacted holderKey and not the token", () => {
    const s = init.handleGovernorInit({ projectId: "p", problemId: "backlog.feat.redact-convert" });
    expect(s.ok).toBe(true);
    const r = lease.convertToOffRail({ projectRoot: dir, projectId: "p", token: null, problemId: "backlog.feat.other" });
    expect(r.reason).toBe("project_leased");
    expect(r.holder.holderKey).toMatch(REDACTED);
    expect(JSON.stringify(r.holder)).not.toContain(s.token);
    const peer = lease.acquireLease({ projectRoot: dir, projectId: "p", flowType: "qa", problemId: "x", token: "tok-peer" });
    expect(r.holder.holderKey).toBe(peer.holder.holderKey);
  });

  it("AC6 - run and anonymous off-rail holder keys are shown unchanged", () => {
    process.env.RKS_DISPATCH_RUN_ID = "run-redact";
    const run = init.handleGovernorInit({ projectId: "p", problemId: "backlog.feat.run-holder" });
    delete process.env.RKS_DISPATCH_RUN_ID;
    expect(run.ok).toBe(true);
    const byRun = lease.acquireLease({ projectRoot: dir, projectId: "p", flowType: "qa", problemId: "x", token: "tok-peer-run" });
    expect(byRun.reason).toBe("project_leased");
    expect(byRun.holder.holderKey).toBe("run:run-redact");
    const anon = lease.convertToOffRail({ projectRoot: dir, projectId: "q", token: null, problemId: "x" });
    expect(anon).toMatchObject({ ok: true, created: true });
    expect(anon.holderKey.startsWith("offrail:")).toBe(true);
    const byAnon = lease.acquireLease({ projectRoot: dir, projectId: "q", flowType: "qa", problemId: "x", token: "tok-peer-anon" });
    expect(byAnon.reason).toBe("project_leased");
    expect(byAnon.holder.holderKey).toBe(anon.holderKey);
  });
});
