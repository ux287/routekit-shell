/**
 * S9b governance handler family - integration tier (backlog.feat.server-mjs-governance-handler-family).
 * Pattern: tests/integration/server-handler-agent-bootstrap.test.mjs. createServer() + InMemoryTransport
 * against a remote-less os.tmpdir git fixture bound through ROUTEKIT_PROJECT_ROOT / ROUTEKIT_PROJECT_ID.
 * No case sets RKS_SKIP_PREFLIGHT: none of the seven has a preflight.mjs table entry (preflight.mjs:67-73).
 * backlog.fix.test-suite-takes-real-governor-tokens: every protected call this file makes
 * (rks_guardrails_off, rks_guardrails_on, rks_guardrails_abort, rks_arch_verdict, rks_phase_repair) runs
 * with the token gate armed and carries a real session token issued in this process (an rks_governor_init
 * token where the case takes one, otherwise an open-flow createSession token), or, in GI-TR2's first call,
 * carries none and asserts the armed refusal.
 * No quoted telemetry-package specifier appears in this file (telemetry-global-mock-triage).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const h = vi.hoisted(() => ({
  guardrailsOff: vi.fn(), guardrailsOn: vi.fn(), guardrailsAbort: vi.fn(), getSessionHistory: vi.fn(), commitAndPushNote: vi.fn(),
  runGitCheckout: vi.fn(), repairPhaseToIntegrated: vi.fn(),
}));
vi.mock("../../packages/mcp-rks/src/server/guardrails-audit.mjs", async (io) => ({ ...(await io()), guardrailsOff: h.guardrailsOff, guardrailsOn: h.guardrailsOn, guardrailsAbort: h.guardrailsAbort, getSessionHistory: h.getSessionHistory, commitAndPushNote: h.commitAndPushNote }));
vi.mock("../../packages/mcp-rks/src/server/git-tools.mjs", async (io) => ({ ...(await io()), runGitCheckout: h.runGitCheckout }));
vi.mock("../../packages/mcp-rks/src/workflow/auto-phase.mjs", async (io) => ({ ...(await io()), repairPhaseToIntegrated: h.repairPhaseToIntegrated }));

import { loadContext, getBranchConfig } from "../../packages/mcp-rks/src/server/project.mjs";
import { setProjectRoot, getSession, createSession, endSession } from "../../packages/mcp-rks/src/shared/governor-token.mjs";
import { CO_AUTHOR_REJECTED_WARNING, coAuthorTrailer } from "../../packages/mcp-rks/src/shared/commit-attribution.mjs";
import { resolveNotesDir } from "../../packages/mcp-rks/src/dendron.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const SELF_ABS = fileURLToPath(import.meta.url);
// The story note at its live path, or at its backlog.z_implemented.* path once archived; the filename is
// built at run time so this file does not pin the note to one path.
const STORY_ID = "backlog.feat.server-mjs-governance-handler-family";
const STORY_NOTE = [STORY_ID, STORY_ID.replace(/^backlog\./, "backlog.z_implemented.")]
  .map((id) => path.join(REPO_ROOT, "notes", `${id}.md`))
  .find((p) => fs.existsSync(p)) ?? path.join(REPO_ROOT, "notes", `${STORY_ID}.md`);
const PROJECT_ID = "s9b-governance-int";
const DECLARED_BASE = "s9b-base";
const FEATURE = "feature/s9b-off-base";
const GIT_TIMEOUT_MS = 15_000;

// Fixture git helper: every spawnSync carries timeout (GI-TR11).
function git(cwd, args) {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", timeout: GIT_TIMEOUT_MS });
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
  return r.stdout;
}
const isUnder = (child, parent) => {
  const rel = path.relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
};

// Expected bytes: the same committed build-base literals as the unit file, captured from the PRE-MOVE
// build-base server.mjs at commit b1ae5e490fefb33f5f94e39ed614b785f6524bce (git show
// <sha>:packages/mcp-rks/src/server.mjs, lines 2685, 2647 and 2644), pasted verbatim. The GI-TR7 error
// code was captured by running this file against the PRE-MOVE tree at the same sha (the client
// rejected with that code). GI-TR9 compares getSession(token).state with the value read just before each
// call; rks_phase_repair bypasses the chain state machine (COMMON_TOOLS, STATE_BYPASS_TOOLS), so no
// post-call state literal is captured.
const INVALID_ARCH_ROUND_DETAIL_AT_BASE = "arch_round must be a finite numeric scalar. Refusing rather than coercing to 0, which would silently restart the round counter and re-freeze the ledger.";
const SKIP_NOTE_AT_BASE = (currentBranch, integrationBranch) => ({ ok: false, skipped: true, reason: "not_on_integration_branch", currentBranch, integrationBranch });
const COMMIT_SUBJECT_AT_BASE = (storyId) => `chore(story): advance ${storyId} to integrated (rks_phase_repair)`;
const NOTE_NOT_FOUND_CODE_AT_BASE = -32602;

let fix;
let before;
let BASE;
let INTEGRATION;
let openToken = null;
const saved = {};
const RUN_ID = "s9b-gov-int-run";

function repoSnapshot() {
  const scope = path.join(REPO_ROOT, ".rks", "active-scope.json");
  return {
    head: git(REPO_ROOT, ["rev-parse", "HEAD"]).trim(),
    branch: git(REPO_ROOT, ["rev-parse", "--abbrev-ref", "HEAD"]).trim(),
    porcelain: git(REPO_ROOT, ["status", "--porcelain"]),
    stashes: git(REPO_ROOT, ["stash", "list"]),
    hooksBak: fs.existsSync(path.join(REPO_ROOT, ".routekit", "hooks.bak")),
    scope: fs.existsSync(scope) ? fs.readFileSync(scope, "utf8") : null,
    guardState: fs.existsSync(path.join(REPO_ROOT, ".rks", "guardrails-state.json")),
    storyPhase: /^phase: .*$/m.exec(fs.readFileSync(STORY_NOTE, "utf8"))?.[0],
  };
}

beforeAll(async () => {
  expect(process.env.NODE_ENV).toBe("test");
  expect(process.env.RKS_SKIP_PREFLIGHT).not.toBe("1");
  // backlog.fix.phase-repair-requires-governor-token: GI-TR6, GI-TR8 and GI-TR12 call rks_governor_init. HOME,
  // USERPROFILE and XDG_CONFIG_HOME point under os.tmpdir() and RKS_SUBSCRIPTION_CREDENTIAL is "0" (a defined
  // value other than "1" is off and skips the project .env read), so init never spawns the claude CLI or reads
  // the real HOME. Set before the first repoSnapshot, so GI-TR10's snapshot runs under the same environment.
  // Saved here and restored in afterAll.
  saved.isolatedEnv = Object.fromEntries(["HOME", "USERPROFILE", "XDG_CONFIG_HOME", "RKS_SUBSCRIPTION_CREDENTIAL"].map((k) => [k, process.env[k]]));
  saved.home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "rks-s9b-gov-int-home-")));
  process.env.HOME = saved.home;
  process.env.USERPROFILE = saved.home;
  process.env.XDG_CONFIG_HOME = path.join(saved.home, ".config");
  process.env.RKS_SUBSCRIPTION_CREDENTIAL = "0";
  before = repoSnapshot();
  fix = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "rks-s9b-gov-int-")));
  fs.mkdirSync(path.join(fix, ".rks"), { recursive: true });
  fs.mkdirSync(path.join(fix, "notes"), { recursive: true });
  fs.writeFileSync(path.join(fix, ".rks", "project.json"), JSON.stringify({ id: PROJECT_ID, root: fix, kgFile: ".rks/kg.yaml", baseBranch: DECLARED_BASE }));
  fs.writeFileSync(path.join(fix, ".rks", "kg.yaml"), "{}\n");
  // Ignore everything but the two tracked files: notes, session and telemetry writes made during the
  // run never dirty the fixture worktree.
  fs.writeFileSync(path.join(fix, ".gitignore"), "*\n!.gitignore\n!a.txt\n");
  saved.root = process.env.ROUTEKIT_PROJECT_ROOT;
  saved.id = process.env.ROUTEKIT_PROJECT_ID;
  // backlog.feat.project-lease-actor-attribution: every session (and the anonymous off-rail holder) this
  // file creates shares ONE run holder, so GI-TR8's open-then-story pair on PROJECT_ID is admitted.
  saved.runId = process.env.RKS_DISPATCH_RUN_ID;
  process.env.RKS_DISPATCH_RUN_ID = RUN_ID;
  process.env.ROUTEKIT_PROJECT_ROOT = fix;
  process.env.ROUTEKIT_PROJECT_ID = PROJECT_ID;
  const ctx = await loadContext(PROJECT_ID);
  // Every moved body resolves the project root through loadContext; it must be the fixture, never the repo.
  expect(ctx.record.root).toBe(fix);
  BASE = ctx.projectJson?.baseBranch || "staging";
  INTEGRATION = getBranchConfig(ctx.record, ctx.projectJson).integration;
  git(fix, ["init", "-b", INTEGRATION]);
  git(fix, ["config", "user.email", "s9b@example.com"]);
  git(fix, ["config", "user.name", "S9b"]);
  git(fix, ["config", "commit.gpgsign", "false"]);
  fs.writeFileSync(path.join(fix, "a.txt"), "a v1\n");
  git(fix, ["add", ".gitignore", "a.txt"]);
  git(fix, ["commit", "-m", "init"]);
  expect(git(fix, ["remote"]).trim()).toBe("");
  // Session persistence goes to the fixture, never to the real repository's .rks/.
  setProjectRoot(fix);
});

afterAll(() => {
  if (saved.root === undefined) delete process.env.ROUTEKIT_PROJECT_ROOT;
  else process.env.ROUTEKIT_PROJECT_ROOT = saved.root;
  if (saved.id === undefined) delete process.env.ROUTEKIT_PROJECT_ID;
  else process.env.ROUTEKIT_PROJECT_ID = saved.id;
  if (saved.runId === undefined) delete process.env.RKS_DISPATCH_RUN_ID;
  else process.env.RKS_DISPATCH_RUN_ID = saved.runId;
  for (const [k, v] of Object.entries(saved.isolatedEnv ?? {})) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  if (saved.home) fs.rmSync(saved.home, { recursive: true, force: true });
  if (fix) fs.rmSync(fix, { recursive: true, force: true });
});

beforeEach(() => {
  for (const fn of Object.values(h)) fn.mockReset();
});

// backlog.fix.test-suite-takes-real-governor-tokens: the protected tools this file calls. Each such call
// runs with the token gate armed (NODE_ENV=production, RKS_TEST_MODE and RKS_SKIP_PREFLIGHT cleared)
// under a temp HOME (HOME, USERPROFILE and XDG_CONFIG_HOME) and a temp project registry (the
// VITEST-only RKS_REGISTRY_PATH seam), never the live projects/index.jsonl. A protected call that
// carries no token gets a real open-flow session from createSession, ended after the call. The env is
// restored and the temp directory removed after each call. Unprotected tools are called as before.
// A call made with { withoutToken: true } runs armed and carries no token, to assert the refusal.
const PROTECTED_TOOLS_CALLED = new Set(["rks_guardrails_off", "rks_guardrails_on", "rks_guardrails_abort", "rks_arch_verdict", "rks_phase_repair"]);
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

async function rawCallTool(name, args, { withoutToken = false } = {}) {
  const { createServer } = await import("../../packages/mcp-rks/src/server.mjs");
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
  const server = createServer();
  const client = new Client({ name: "s9b-governance", version: "0.0.0" }, { capabilities: {} });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(st), client.connect(ct)]);
  try {
    if (!PROTECTED_TOOLS_CALLED.has(name)) return await client.callTool({ name, arguments: args });
    if (withoutToken || typeof args._governorToken === "string") return await withArmedGate(() => client.callTool({ name, arguments: args }));
    const { token } = createSession({ projectId: PROJECT_ID, flowType: "open" });
    try {
      return await withArmedGate(() => client.callTool({ name, arguments: { ...args, _governorToken: token } }));
    } finally {
      endSession(token);
    }
  } finally {
    await client.close().catch(() => {});
  }
}
async function callTool(name, args) {
  const r = await rawCallTool(name, args);
  return JSON.parse(r.content?.[0]?.text ?? "");
}
const fixtureBranch = () => git(fix, ["rev-parse", "--abbrev-ref", "HEAD"]).trim();
function writeFixtureNote(id, extra = "") {
  const p = path.join(resolveNotesDir(fix), `${id}.md`);
  fs.writeFileSync(p, `---\nid: "${id}"\ntitle: "S9b"\ncreated: 1\nupdated: 2\nphase: "ready"\n${extra}---\n\n## Problem\n\nbody\n`);
  return p;
}

describe("S9b governance through createServer", { timeout: 30_000 }, () => {
  it("GI-TR1 fixture is remote-less, outside the repo, and the before snapshot is captured", () => {
    expect(process.env.NODE_ENV).toBe("test");
    expect(process.env.ROUTEKIT_PROJECT_ROOT).toBe(fix);
    expect(process.env.ROUTEKIT_PROJECT_ID).toBe(PROJECT_ID);
    expect(git(fix, ["remote"]).trim()).toBe("");
    expect(isUnder(fs.realpathSync(fix), REPO_ROOT)).toBe(false);
    expect(BASE).toBe(DECLARED_BASE);
    expect(fixtureBranch()).toBe(INTEGRATION);
    expect(fs.existsSync(path.join(fix, "notes"))).toBe(true);
    expect(before.head).toMatch(/^[0-9a-f]{40}$/);
    expect(typeof before.porcelain).toBe("string");
    expect(typeof before.stashes).toBe("string");
    expect(typeof before.hooksBak).toBe("boolean");
    expect(typeof before.guardState).toBe("boolean");
    expect(before.storyPhase).toMatch(/^phase: /);
    // Never set by this file: none of the seven has a preflight.mjs table entry.
    expect(fs.readFileSync(SELF_ABS, "utf8")).not.toMatch(new RegExp("process\\.env\\.RKS_SKIP_" + "PREFLIGHT\\s*="));
  });

  it("GI-TR2 rks_guardrails_off projection", async () => {
    // backlog.fix.test-suite-takes-real-governor-tokens: the tokenless call runs with the token gate armed, so
    // the dispatch gate refuses it unauthorized before the handler runs, and no lease or guard write happens.
    const refused = await rawCallTool("rks_guardrails_off", { projectId: PROJECT_ID, reason: "s9b reason", problemId: "backlog.feat.s9b-x" }, { withoutToken: true });
    expect(JSON.parse(refused.content[0].text)).toMatchObject({ error: "unauthorized" });
    expect(h.guardrailsOff).not.toHaveBeenCalled();
    // AC4: the same call with a live open-flow session token (RUN_ID shares the lease) reaches guardrailsOff.
    const session = await callTool("rks_governor_init", { projectId: PROJECT_ID });
    expect(typeof session.token).toBe("string");
    const res = { ok: true, s9b: "off-through-createServer" };
    h.guardrailsOff.mockResolvedValueOnce(res);
    const off = await callTool("rks_guardrails_off", { projectId: PROJECT_ID, reason: "s9b reason", problemId: "backlog.feat.s9b-x", _governorToken: session.token });
    expect(off).toEqual(res);
    expect(off).not.toHaveProperty("lease"); // disk store (setProjectRoot(fix) in beforeAll): no lease key
    expect(h.guardrailsOff).toHaveBeenCalledTimes(1);
    expect(h.guardrailsOff.mock.calls[0]).toEqual([fix, "s9b reason", "all", "backlog.feat.s9b-x", PROJECT_ID]);
  });

  it("GI-TR3 rks_guardrails_on projection and coAuthor rejection", async () => {
    const res = { ok: true, s9b: "on-through-createServer" };
    h.guardrailsOn.mockResolvedValue(res);
    const on = await callTool("rks_guardrails_on", { projectId: PROJECT_ID, detail: "full" });
    // backlog.fix.guardrails-off-handler-requires-session: GI-TR2's off converted the run holder with a session
    // token, so this ok on may also report that session as ended; the rest is the guardrailsOn result.
    const onRest = { ...on };
    delete onRest.offRailSessionEnd;
    expect(onRest).toEqual(res);
    expect(on).not.toHaveProperty("lease");
    // The handler passes the off-rail owner options: requireOffRailOwner true, the caller token (null when
    // absent) and the lease root.
    // backlog.fix.test-suite-takes-real-governor-tokens: rks_guardrails_on is protected, so the call carries a
    // real open-flow token (injected by rawCallTool) and the handler passes it through.
    expect(h.guardrailsOn.mock.calls[0]).toEqual([fix, { requireOffRailOwner: true, token: expect.any(String), leaseRoot: expect.any(String) }, PROJECT_ID]);

    await callTool("rks_guardrails_on", { projectId: PROJECT_ID, restoreFromTemplate: true });
    expect(h.guardrailsOn.mock.calls[1]).toEqual([fix, { requireOffRailOwner: true, token: expect.any(String), leaseRoot: expect.any(String), restoreFromTemplate: true }, PROJECT_ID]);
    expect(Object.keys(h.guardrailsOn.mock.calls[1][1]).filter((k) => !["requireOffRailOwner", "token", "leaseRoot"].includes(k))).toEqual(["restoreFromTemplate"]);

    const rejected = "s9b-not-a-name-and-email";
    expect(coAuthorTrailer(rejected)).toBe("");
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const r = await callTool("rks_guardrails_on", { projectId: PROJECT_ID, coAuthor: rejected });
      expect(r).toEqual({ ...res, coAuthorRejected: true, coAuthorWarning: CO_AUTHOR_REJECTED_WARNING });
    } finally {
      errSpy.mockRestore();
    }
    expect(h.guardrailsOn).toHaveBeenCalledTimes(3);
  });

  it("GI-TR4 rks_guardrails_abort coercion", async () => {
    h.guardrailsAbort.mockResolvedValue({ ok: true, s9b: "abort" });
    const abort = await callTool("rks_guardrails_abort", { projectId: PROJECT_ID });
    expect(abort).toEqual({ ok: true, s9b: "abort" });
    expect(abort).not.toHaveProperty("lease");
    // backlog.fix.test-suite-takes-real-governor-tokens: rks_guardrails_abort is protected; the injected token is passed through.
    expect(h.guardrailsAbort.mock.calls[0]).toEqual([fix, { discardPreExisting: false, requireOffRailOwner: true, token: expect.any(String), leaseRoot: expect.any(String) }, PROJECT_ID]);
    await callTool("rks_guardrails_abort", { projectId: PROJECT_ID, discardPreExisting: true });
    expect(h.guardrailsAbort.mock.calls[1]).toEqual([fix, { discardPreExisting: true, requireOffRailOwner: true, token: expect.any(String), leaseRoot: expect.any(String) }, PROJECT_ID]);
  });

  it("GI-TR5 rks_guardrails_status limit default", async () => {
    const history = { sessions: [{ id: "s9b-int" }] };
    h.getSessionHistory.mockReturnValue(history);
    expect(await callTool("rks_guardrails_status", { projectId: PROJECT_ID })).toEqual(history);
    expect(h.getSessionHistory.mock.calls[0]).toEqual([fix, 10]);
    expect(await callTool("rks_guardrails_status", { projectId: PROJECT_ID, limit: 1 })).toEqual(history);
    expect(h.getSessionHistory.mock.calls[1]).toEqual([fix, 1]);
  });

  it("GI-TR6 rks_phase_repair refusal, on-branch commit and off-branch skip", async () => {
    const storyId = "backlog.feat.s9b-int-repair";
    const ctx = await loadContext(PROJECT_ID);
    const integrationBranch = getBranchConfig(ctx.record, ctx.projectJson).integration;
    expect(integrationBranch).toBe(INTEGRATION);
    const headBefore = git(fix, ["rev-parse", "HEAD"]).trim();

    // backlog.fix.phase-repair-requires-governor-token: rks_phase_repair is protected even with the token
    // gate bypassed, so every call here carries a live open-flow session token (RUN_ID shares the lease).
    const session = await callTool("rks_governor_init", { projectId: PROJECT_ID });
    expect(typeof session.token).toBe("string");
    // The opt-in is pinned to "0" in beforeAll: a subscription credential would mean init probed the claude CLI.
    expect(session.credential).not.toBe("subscription");
    const tok = session.token;

    // Refusal: no note key, no commit, HEAD unchanged.
    h.repairPhaseToIntegrated.mockResolvedValueOnce({ repaired: false, reason: "s9b no evidence" });
    const refused = await callTool("rks_phase_repair", { projectId: PROJECT_ID, storyId, _governorToken: tok });
    expect(h.repairPhaseToIntegrated).toHaveBeenCalledTimes(1);
    expect(h.repairPhaseToIntegrated.mock.calls[0]).toEqual([fix, storyId, PROJECT_ID, { integrationBranch }]);
    expect(refused).toEqual({ repaired: false, reason: "s9b no evidence" });
    expect(refused).not.toHaveProperty("note");
    expect(h.commitAndPushNote).not.toHaveBeenCalled();
    expect(git(fix, ["rev-parse", "HEAD"]).trim()).toBe(headBefore);

    // Repaired on the integration branch: the real branch probe runs in the fixture.
    expect(fixtureBranch()).toBe(integrationBranch);
    const committed = { ok: true, commitId: "s9b0001", pushed: false };
    // A repair that reached integrated archives (backlog.fix.offrail-ship-and-phase-repair-skip-archive)
    // and commits both the live and the z_implemented path. The fixture holds no such note, so the
    // real archiveShippedStory reports an error and renames nothing.
    h.repairPhaseToIntegrated.mockResolvedValueOnce({ repaired: true, to: "integrated" });
    h.commitAndPushNote.mockReturnValueOnce(committed);
    const on = await callTool("rks_phase_repair", { projectId: PROJECT_ID, storyId, _governorToken: tok });
    expect(h.commitAndPushNote).toHaveBeenCalledTimes(1);
    expect(h.commitAndPushNote.mock.calls[0]).toEqual([
      fix,
      [
        path.join(resolveNotesDir(fix), `${storyId}.md`),
        path.join(resolveNotesDir(fix), `${storyId.replace(/^backlog\./, "backlog.z_implemented.")}.md`),
      ],
      integrationBranch,
      COMMIT_SUBJECT_AT_BASE(storyId),
    ]);
    expect(on.note).toEqual(committed);
    expect(on.archive.archived).toBe(false);

    // Repaired on another branch: the build-base skip object, no commit.
    git(fix, ["checkout", "-b", FEATURE]);
    try {
      expect(fixtureBranch()).toBe(FEATURE);
      h.repairPhaseToIntegrated.mockResolvedValueOnce({ repaired: true });
      const off = await callTool("rks_phase_repair", { projectId: PROJECT_ID, storyId, _governorToken: tok });
      expect(off.note).toEqual(SKIP_NOTE_AT_BASE(FEATURE, integrationBranch));
      expect(h.commitAndPushNote).toHaveBeenCalledTimes(1);
    } finally {
      git(fix, ["checkout", integrationBranch]);
      git(fix, ["branch", "-D", FEATURE]);
    }
    expect(fixtureBranch()).toBe(integrationBranch);
    expect(git(fix, ["rev-parse", "HEAD"]).trim()).toBe(headBefore);
  });

  it("GI-TR7 rks_arch_verdict Note not found and invalid_arch_round", async () => {
    const err = await rawCallTool("rks_arch_verdict", { projectId: PROJECT_ID, storyId: "backlog.feat.s9b-int-missing", findings: [] }).catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err.message).toContain("Note not found");
    expect(err.code).toBe(NOTE_NOT_FOUND_CODE_AT_BASE);

    const id = "backlog.feat.s9b-int-bad-round";
    const p = writeFixtureNote(id, 'arch_round: "abc"\n');
    const bytes = fs.readFileSync(p);
    const r = await callTool("rks_arch_verdict", { projectId: PROJECT_ID, storyId: id, findings: [] });
    expect(r).toEqual({ ok: false, error: "invalid_arch_round", field: "arch_round", value: "abc", storyId: id, detail: INVALID_ARCH_ROUND_DETAIL_AT_BASE });
    expect(fs.readFileSync(p).equals(bytes)).toBe(true);
  });

  it("GI-TR8 rks_governor_init response keys and branch correction", async () => {
    // Open flow, no problemId.
    const open = await callTool("rks_governor_init", { projectId: PROJECT_ID });
    expect(open.ok).toBe(true);
    expect(typeof open.token).toBe("string");
    expect(open.token.length).toBeGreaterThan(0);
    expect(typeof open.scopeFileRemoved).toBe("boolean");
    expect(Object.keys(open.scopeFileReconcile).sort()).toEqual(["reason", "removed"]);
    expect(open.scopeFileReconcile.removed).toBe(open.scopeFileRemoved);
    expect(open).toHaveProperty("orphanGuardrails");
    expect(open).not.toHaveProperty("branch");
    expect(h.runGitCheckout).not.toHaveBeenCalled();
    openToken = open.token;

    // Story flow off the base branch: the mocked checkout corrects, the real fixture branch does not move.
    const problemId = "backlog.feat.s9b-int-governor-init";
    writeFixtureNote(problemId);
    git(fix, ["checkout", "-b", FEATURE]);
    try {
      expect(fixtureBranch()).toBe(FEATURE);
      expect(FEATURE).not.toBe(BASE);
      expect(FEATURE.startsWith("rks/")).toBe(false);
      h.runGitCheckout.mockResolvedValueOnce({ ok: true });
      const story = await callTool("rks_governor_init", { projectId: PROJECT_ID, problemId });
      expect(story.ok).toBe(true);
      expect(h.runGitCheckout).toHaveBeenCalledTimes(1);
      expect(h.runGitCheckout.mock.calls[0][0]).toEqual({ projectRoot: fix, branch: BASE });
      expect(story.branchCorrected).toEqual({ from: FEATURE, to: BASE });
      expect(story.branch).toBe(BASE);
      expect(story.baseBranch).toBe(BASE);
      expect(fixtureBranch()).toBe(FEATURE);
    } finally {
      git(fix, ["checkout", INTEGRATION]);
      git(fix, ["branch", "-D", FEATURE]);
    }
    expect(fixtureBranch()).toBe(INTEGRATION);
  });

  it("GI-TR9 a tokened rks_phase_repair reaches the registry and leaves chain state unchanged (state-bypass tool; not a revert witness)", async () => {
    expect(typeof openToken).toBe("string");
    expect(getSession(openToken)).not.toBeNull();

    // Missing storyId: the moved body's zod parse throws.
    const stateBefore1 = getSession(openToken).state;
    const err = await rawCallTool("rks_phase_repair", { projectId: PROJECT_ID, _governorToken: openToken }).catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err.message).toContain("storyId");
    expect(err.message).toContain("Required");
    expect(h.repairPhaseToIntegrated).not.toHaveBeenCalled();
    expect(getSession(openToken).state).toBe(stateBefore1);

    // Valid tokened call: reaches the mocked entry point exactly once, chain state unchanged.
    const stateBefore2 = getSession(openToken).state;
    h.repairPhaseToIntegrated.mockResolvedValueOnce({ repaired: false, reason: "s9b tokened" });
    const r = await callTool("rks_phase_repair", { projectId: PROJECT_ID, storyId: "backlog.feat.s9b-int-tokened", _governorToken: openToken });
    expect(h.repairPhaseToIntegrated).toHaveBeenCalledTimes(1);
    expect(r).toEqual({ repaired: false, reason: "s9b tokened" });
    expect(getSession(openToken).state).toBe(stateBefore2);
  });

  // backlog.feat.project-lease-actor-attribution AC2: outside the run, the live run holder refuses the init.
  it("GI-TR12 without the run id, a story init is refused project_leased while the run's sessions are live", async () => {
    expect(getSession(openToken)).not.toBeNull();
    const prior = process.env.RKS_DISPATCH_RUN_ID;
    delete process.env.RKS_DISPATCH_RUN_ID;
    try {
      const raw = await rawCallTool("rks_governor_init", { projectId: PROJECT_ID, problemId: "backlog.feat.s9b-int-outsider" });
      expect(raw.isError).toBe(true);
      const story = JSON.parse(raw.content[0].text);
      expect(story.ok).toBe(false);
      expect(story.reason).toBe("project_leased");
      expect(story.holder.holderKey).toBe(`run:${RUN_ID}`);
      expect(story).not.toHaveProperty("token");
    } finally {
      if (prior === undefined) delete process.env.RKS_DISPATCH_RUN_ID;
      else process.env.RKS_DISPATCH_RUN_ID = prior;
    }
  });

  it("GI-TR11 every subprocess spawn in this file carries an explicit timeout", () => {
    const src = fs.readFileSync(SELF_ABS, "utf8");
    const lines = src
      .split("\n")
      .map((l) => l.replace(/"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|`(?:[^`\\\n]|\\.)*`/g, '""'))
      .map((l) => { const i = l.indexOf("//"); return i === -1 ? l : l.slice(0, i); });
    const SPAWN_FAMILY_RE = /(?<![\w.])(spawnSync|spawn|execSync|execFileSync|execFile|exec|fork|execa)\s*\(/g;
    let calls = 0;
    for (let i = 0; i < lines.length; i++) {
      for (const m of lines[i].matchAll(SPAWN_FAMILY_RE)) {
        if (/function\s+$/.test(lines[i].slice(0, m.index))) continue;
        calls++;
        // Collect the call text until its parentheses balance.
        let depth = 0;
        let text = "";
        outer: for (let j = i; j < lines.length; j++) {
          const seg = j === i ? lines[j].slice(m.index) : lines[j];
          for (const ch of seg) {
            text += ch;
            if (ch === "(") depth++;
            else if (ch === ")" && --depth === 0) break outer;
          }
          text += "\n";
        }
        expect(text, `line ${i + 1}`).toMatch(/\btimeout\s*:/);
      }
    }
    expect(calls).toBeGreaterThanOrEqual(1);
  });

  it("GI-TR10 repository snapshot unchanged, entry points were only mocks, fixture removed", async () => {
    expect(repoSnapshot()).toEqual(before);
    expect(git(fix, ["remote"]).trim()).toBe("");
    for (const name of Object.keys(h)) expect(vi.isMockFunction(h[name]), name).toBe(true);
    // The module bindings the moved bodies resolve are the mocks, not the real entry points.
    const audit = await import("../../packages/mcp-rks/src/server/guardrails-audit.mjs");
    expect(audit.guardrailsOff).toBe(h.guardrailsOff);
    expect(audit.guardrailsOn).toBe(h.guardrailsOn);
    expect(audit.guardrailsAbort).toBe(h.guardrailsAbort);
    expect(audit.getSessionHistory).toBe(h.getSessionHistory);
    expect(audit.commitAndPushNote).toBe(h.commitAndPushNote);
    expect((await import("../../packages/mcp-rks/src/server/git-tools.mjs")).runGitCheckout).toBe(h.runGitCheckout);
    expect((await import("../../packages/mcp-rks/src/workflow/auto-phase.mjs")).repairPhaseToIntegrated).toBe(h.repairPhaseToIntegrated);
    // telemetry-global-mock-triage SPECIFIER_LITERAL (:89): no quoted or backticked telemetry specifier.
    expect(fs.readFileSync(SELF_ABS, "utf8")).not.toMatch(new RegExp("(['\"\\x60])@routekit" + "\\/telemetry(?:\\/[A-Za-z0-9._-]+)*\\1"));
    fs.rmSync(fix, { recursive: true, force: true });
    expect(fs.existsSync(fix)).toBe(false);
  });
});
