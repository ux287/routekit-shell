// CREATE FILE: tests/integration/phase-repair-requires-governor-token.test.mjs
/**
 * backlog.fix.phase-repair-requires-governor-token: dispatch witnesses.
 * Drives rks_phase_repair through createServer() + InMemoryTransport against an os.tmpdir git repo
 * with a bare origin (pattern: tests/integration/phase-repair-commits-note.test.mjs). The token gate
 * is ARMED by removing NODE_ENV, RKS_TEST_MODE and RKS_SKIP_PREFLIGHT around the call. Each test runs
 * a second case with RKS_TEST_MODE=1 set (backlog.fix.token-gate-test-mode-env-bypass-removed): that
 * value no longer switches off the gate, so that case witnesses that every result equals the armed one.
 * Sessions are opened and ended outside withGate, under the worker's environment. Every git spawn
 * carries a timeout. HOME, USERPROFILE and XDG_CONFIG_HOME point under os.tmpdir() for the file, and
 * RKS_SUBSCRIPTION_CREDENTIAL is "0" (a defined value other than "1" is off and skips the project .env
 * read), so rks_governor_init never spawns the claude CLI. All four keys are saved and restored.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { tokenGateBypass } from "../../packages/mcp-rks/src/shared/token-gate-bypass.mjs";
import { getSession } from "../../packages/mcp-rks/src/shared/governor-token.mjs";

// Mock only the embedding step (as phase-repair-commits-note.test.mjs does); every git call runs for real.
vi.mock("@routekit/rag/tools", () => ({
  runRagEmbed: vi.fn().mockResolvedValue({ ok: true, addedEmbeddings: 0, removedCount: 0 }),
}));

const TIMEOUT = 20_000;
const PROJECT_ID = "test-project";
const TOOL = "rks_phase_repair";
const GATE_KEYS = ["NODE_ENV", "RKS_TEST_MODE", "RKS_SKIP_PREFLIGHT"];
const ISOLATED_KEYS = ["HOME", "USERPROFILE", "XDG_CONFIG_HOME", "RKS_SUBSCRIPTION_CREDENTIAL"];
const g = (cwd, args) => execFileSync("git", args, { cwd, encoding: "utf8", timeout: TIMEOUT });

const tmpDirs = [];
const savedHome = {};
let tempHome;

beforeAll(() => {
  tempHome = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "rks-phase-repair-token-home-")));
  for (const k of ISOLATED_KEYS) savedHome[k] = process.env[k];
  process.env.HOME = tempHome;
  process.env.USERPROFILE = tempHome;
  process.env.XDG_CONFIG_HOME = path.join(tempHome, ".config");
  process.env.RKS_SUBSCRIPTION_CREDENTIAL = "0";
});

afterAll(() => {
  for (const k of ISOLATED_KEYS) {
    if (savedHome[k] === undefined) delete process.env[k];
    else process.env[k] = savedHome[k];
  }
  if (tempHome) fs.rmSync(tempHome, { recursive: true, force: true });
});

afterEach(() => {
  while (tmpDirs.length) fs.rmSync(tmpDirs.pop(), { recursive: true, force: true });
});

/** A project repo on `staging` with a bare origin, everything committed. */
function initProject() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "rks-phase-repair-token-")));
  tmpDirs.push(root);
  g(root, ["init", "-b", "staging"]);
  g(root, ["config", "user.email", "t@t"]);
  g(root, ["config", "user.name", "t"]);
  g(root, ["config", "commit.gpgsign", "false"]);
  fs.mkdirSync(path.join(root, ".rks"), { recursive: true });
  fs.mkdirSync(path.join(root, "notes"), { recursive: true });
  fs.writeFileSync(path.join(root, ".rks", "project.json"), JSON.stringify({ id: PROJECT_ID, root, kgFile: ".rks/kg.yaml" }));
  fs.writeFileSync(path.join(root, ".rks", "kg.yaml"), "{}\n");
  // Session, lease and state files written by rks_governor_init never dirty the worktree.
  fs.writeFileSync(path.join(root, ".gitignore"), "/.rks/*\n!/.rks/project.json\n!/.rks/kg.yaml\n");
  fs.writeFileSync(path.join(root, "README.md"), "# t\n");
  g(root, ["add", "-A"]);
  g(root, ["commit", "-m", "init"]);
  const bare = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "rks-phase-repair-token-bare-")));
  tmpDirs.push(bare);
  g(bare, ["init", "--bare", "-b", "staging"]);
  g(root, ["remote", "add", "origin", bare]);
  g(root, ["push", "-u", "origin", "staging"]);
  return { root, bare };
}

/** A story at arch-approved with a merged trailer commit: the evidence rks_phase_repair needs. */
function seedRepairable(root, id) {
  fs.writeFileSync(
    path.join(root, "notes", `${id}.md`),
    `---\nid: "${id}"\ntitle: "T"\ncreated: 1\nupdated: 2\nphase: "arch-approved"\n---\n\n## Problem\n\nbody\n`,
  );
  fs.writeFileSync(path.join(root, "src-work.mjs"), "// work\n");
  g(root, ["add", "-A"]);
  g(root, ["commit", "-m", `feat(off-rail): work\n\nSession: abc\nStory: ${id}`]);
  g(root, ["push", "origin", "staging"]);
}

const archivedId = (id) => id.replace(/^backlog\./, "backlog.z_implemented.");
const head = (root) => g(root, ["rev-parse", "HEAD"]).trim();
const snapshot = (root, id) => ({
  head: head(root),
  notes: fs.readdirSync(path.join(root, "notes")).sort(),
  note: fs.readFileSync(path.join(root, "notes", `${id}.md`), "utf8"),
  porcelain: g(root, ["status", "--porcelain"]),
});

async function withClient(root, fn) {
  const prevRoot = process.env.ROUTEKIT_PROJECT_ROOT;
  const prevId = process.env.ROUTEKIT_PROJECT_ID;
  process.env.ROUTEKIT_PROJECT_ROOT = root;
  process.env.ROUTEKIT_PROJECT_ID = PROJECT_ID;
  const { createServer } = await import("../../packages/mcp-rks/src/server.mjs");
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
  const server = createServer();
  const client = new Client({ name: "phase-repair-token", version: "0.0.0" }, { capabilities: {} });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(st), client.connect(ct)]);
  try {
    return await fn(client);
  } finally {
    await client.close().catch(() => {});
    if (prevRoot === undefined) delete process.env.ROUTEKIT_PROJECT_ROOT;
    else process.env.ROUTEKIT_PROJECT_ROOT = prevRoot;
    if (prevId === undefined) delete process.env.ROUTEKIT_PROJECT_ID;
    else process.env.ROUTEKIT_PROJECT_ID = prevId;
  }
}

const call = async (c, name, args) => JSON.parse((await c.callTool({ name, arguments: args })).content[0].text);

/** Runs fn with no gate variable set (armed) or with RKS_TEST_MODE=1 set, which no longer bypasses the gate. */
async function withGate(armed, fn) {
  const saved = Object.fromEntries(GATE_KEYS.map((k) => [k, process.env[k]]));
  for (const k of GATE_KEYS) delete process.env[k];
  if (!armed) process.env.RKS_TEST_MODE = "1";
  try {
    const bypassActive = tokenGateBypass(process.env).active;
    return { bypassActive, result: await fn() };
  } finally {
    for (const k of GATE_KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
}

const openSession = async (c) => {
  const init = await call(c, "rks_governor_init", { projectId: PROJECT_ID, flowType: "open" });
  // The opt-in is pinned to "0", so init never probes the claude CLI: a subscription credential means the pin failed.
  expect(init.credential).not.toBe("subscription");
  return init;
};

/** Opens a live open-flow session, calls rks_phase_repair with its token under the given gate, ends it. */
async function liveRepair(armed) {
  const { root, bare } = initProject();
  const id = "backlog.fix.token-live";
  seedRepairable(root, id);
  const before = head(root);
  const out = await withClient(root, async (c) => {
    const init = await openSession(c);
    const stateBefore = getSession(init.token)?.state;
    try {
      const gated = await withGate(armed, () => call(c, TOOL, { projectId: PROJECT_ID, storyId: id, _governorToken: init.token }));
      return { token: init.token, stateBefore, stateAfter: getSession(init.token)?.state, ...gated };
    } finally {
      await call(c, "rks_governor_end", { projectId: PROJECT_ID, _governorToken: init.token });
    }
  });
  return { root, bare, id, before, ...out };
}

const UNAUTHORIZED = { ok: false, error: "unauthorized", tool: TOOL };

describe("rks_phase_repair through server dispatch requires a live governor session token", { timeout: 60_000 }, () => {
  it("a tokenless call is refused with tokenStatus missing, with no gate variable set and with RKS_TEST_MODE=1; phase, notes and HEAD unchanged", async () => {
    const { root } = initProject();
    const id = "backlog.fix.token-tokenless";
    seedRepairable(root, id);
    const before = snapshot(root, id);
    const [armed, bypassed] = await withClient(root, async (c) => [
      await withGate(true, () => call(c, TOOL, { projectId: PROJECT_ID, storyId: id })),
      await withGate(false, () => call(c, TOOL, { projectId: PROJECT_ID, storyId: id })),
    ]);
    expect(armed.bypassActive).toBe(false);
    // backlog.fix.token-gate-test-mode-env-bypass-removed: RKS_TEST_MODE=1 no longer switches off the gate (AC2).
    expect(bypassed.bypassActive).toBe(false);
    expect(armed.result).toMatchObject({ ...UNAUTHORIZED, tokenStatus: "missing" });
    expect(bypassed.result).toMatchObject({ ...UNAUTHORIZED, tokenStatus: "missing" });
    expect(armed.result.remedy).toContain("rks_governor_init");
    expect(bypassed.result.remedy).toContain("rks_governor_init");
    expect(armed.result).not.toHaveProperty("repaired");
    expect(bypassed.result).not.toHaveProperty("repaired");
    expect(before.note).toContain('phase: "arch-approved"');
    expect(snapshot(root, id)).toEqual(before);
  });

  it("a token naming no live session is refused with tokenStatus not_found_or_expired, with no gate variable set and with RKS_TEST_MODE=1; nothing changes", async () => {
    const { root } = initProject();
    const id = "backlog.fix.token-dead";
    seedRepairable(root, id);
    const out = await withClient(root, async (c) => {
      const init = await openSession(c);
      const ended = await call(c, "rks_governor_end", { projectId: PROJECT_ID, _governorToken: init.token });
      const before = snapshot(root, id);
      const args = (token) => ({ projectId: PROJECT_ID, storyId: id, _governorToken: token });
      return {
        init,
        ended,
        before,
        unknownArmed: await withGate(true, () => call(c, TOOL, args("phase-repair-no-such-session"))),
        unknownBypassed: await withGate(false, () => call(c, TOOL, args("phase-repair-no-such-session"))),
        endedArmed: await withGate(true, () => call(c, TOOL, args(init.token))),
        endedBypassed: await withGate(false, () => call(c, TOOL, args(init.token))),
      };
    });
    expect(typeof out.init.token).toBe("string");
    expect(out.ended.ok).toBe(true);
    expect([out.unknownArmed.bypassActive, out.endedArmed.bypassActive]).toEqual([false, false]);
    // backlog.fix.token-gate-test-mode-env-bypass-removed: RKS_TEST_MODE=1 no longer switches off the gate (AC2).
    expect([out.unknownBypassed.bypassActive, out.endedBypassed.bypassActive]).toEqual([false, false]);
    expect(out.unknownArmed.result).toMatchObject({ ...UNAUTHORIZED, tokenStatus: "not_found_or_expired" });
    expect(out.unknownBypassed.result).toMatchObject({ ...UNAUTHORIZED, tokenStatus: "not_found_or_expired" });
    expect(out.endedArmed.result).toMatchObject({ ...UNAUTHORIZED, tokenStatus: "not_found_or_expired" });
    expect(out.endedBypassed.result).toMatchObject({ ...UNAUTHORIZED, tokenStatus: "not_found_or_expired" });
    expect(out.unknownArmed.result.remedy).toContain("rks_governor_init");
    expect(out.before.note).toContain('phase: "arch-approved"');
    expect(snapshot(root, id)).toEqual(out.before);
  });

  it("a live open-flow token reaches the handler and repairs, with no gate variable set and with RKS_TEST_MODE=1, leaving the chain state unchanged", async () => {
    const armed = await liveRepair(true);
    const bypassed = await liveRepair(false);
    expect(armed.bypassActive).toBe(false);
    // backlog.fix.token-gate-test-mode-env-bypass-removed: RKS_TEST_MODE=1 no longer switches off the gate (AC2).
    expect(bypassed.bypassActive).toBe(false);
    expect(typeof armed.token).toBe("string");
    expect(armed.stateBefore).toBe("init");
    expect(armed.stateAfter).toBe(armed.stateBefore);
    expect(bypassed.stateBefore).toBe("init");
    expect(bypassed.stateAfter).toBe(bypassed.stateBefore);
    expect(armed.result).toMatchObject({ repaired: true, note: { ok: true } });
    expect(bypassed.result).toMatchObject({ repaired: true, note: { ok: true } });
    expect(head(armed.root)).not.toBe(armed.before);
    expect(head(bypassed.root)).not.toBe(bypassed.before);
    expect(g(armed.root, ["show", `HEAD:notes/${archivedId(armed.id)}.md`])).toContain('phase: "integrated"');
    expect(g(bypassed.root, ["show", `HEAD:notes/${archivedId(bypassed.id)}.md`])).toContain('phase: "integrated"');
    expect(fs.existsSync(path.join(armed.root, "notes", `${armed.id}.md`))).toBe(false);
    expect(fs.existsSync(path.join(bypassed.root, "notes", `${bypassed.id}.md`))).toBe(false);
    expect(g(armed.bare, ["rev-parse", "staging"]).trim()).toBe(head(armed.root));
    expect(g(bypassed.bare, ["rev-parse", "staging"]).trim()).toBe(head(bypassed.root));
    expect(g(armed.root, ["status", "--porcelain"]).trim()).toBe("");
    expect(g(bypassed.root, ["status", "--porcelain"]).trim()).toBe("");
  });
});
