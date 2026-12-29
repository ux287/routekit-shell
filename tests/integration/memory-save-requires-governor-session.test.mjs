/**
 * backlog.fix.memory-save-requires-governor-session
 *
 * rks_memory_save leaves UNPROTECTED_TOOL_NAMES and joins COMMON_TOOL_NAMES. With the token gate
 * armed, a call with no live governor token is refused before the handler writes anything, and the
 * live token of an open-flow session at chain state init reaches the handler, which writes and
 * commits notes/memories.<slug>.md as before. The /memory skill saves through a Governor.
 *
 * The gate is armed per call, as tests/integration/supplied-invalid-token-autoroute-refusal.test.mjs
 * does: NODE_ENV=production, RKS_TEST_MODE and RKS_SKIP_PREFLIGHT cleared, all restored in finally.
 * HOME points at a temp dir and RKS_SUBSCRIPTION_CREDENTIAL is "0" so rks_governor_init never probes
 * the claude CLI (as tests/integration/phase-repair-commits-note.test.mjs does). Evidence comes from
 * git and from disk. Every git spawn carries an explicit timeout.
 */
import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { COMMON_TOOL_NAMES, UNPROTECTED_TOOL_NAMES, decide } from "../../packages/mcp-rks/src/shared/admission-table.mjs";
import { CHAIN_MACHINE } from "../../packages/mcp-rks/src/shared/governor-state.mjs";
import { UNPROTECTED_TOOLS, isProtectedTool } from "../../packages/mcp-rks/src/shared/governor-token.mjs";

// Mock only the embedding step (as phase-repair-commits-note.test.mjs does); every git call runs for real.
// AC2/AC3 "no embed runs" is asserted through the commit, not through this mock's call count.
// commitAndEmbed (packages/mcp-rks/src/shared/commit-and-embed.mjs) calls runRagEmbed only after its
// git commit has landed, and under vitest it skips the embed altogether (skipEmbed reads VITEST), so a
// call count would be zero on every path, the successful save included, and would prove nothing.
// A refused call that leaves HEAD unchanged and returns no commitId never reached the embed site.
vi.mock("@routekit/rag/tools", () => ({
  runRagEmbed: vi.fn().mockResolvedValue({ ok: true, addedEmbeddings: 0, removedCount: 0 }),
}));

const TOOL = "rks_memory_save";
const PROJECT_ID = "memory-save-session-fixture";
const TIMEOUT = 15_000;
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const GATE_ENV = ["NODE_ENV", "RKS_SKIP_PREFLIGHT", "RKS_TEST_MODE"];
const SAVED_ENV = [
  "ROUTEKIT_PROJECT_ROOT", "ROUTEKIT_PROJECT_ID", "DENDRON_VAULT_PATH", "ROUTEKIT_NOTES_DIR",
  "HOME", "USERPROFILE", "XDG_CONFIG_HOME", "RKS_SUBSCRIPTION_CREDENTIAL",
];
const OPEN_SESSION = { flowType: "open", state: "init", problemId: null };

const g = (cwd, args) => execFileSync("git", args, { cwd, encoding: "utf8", timeout: TIMEOUT });
const savedEnv = {};
let root = null;
let home = null;

beforeAll(() => {
  for (const k of SAVED_ENV) savedEnv[k] = process.env[k];
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "rks-memory-save-session-home-")));
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "rks-memory-save-session-")));
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.XDG_CONFIG_HOME = path.join(home, ".config");
  process.env.RKS_SUBSCRIPTION_CREDENTIAL = "0";
  process.env.ROUTEKIT_PROJECT_ROOT = root;
  process.env.ROUTEKIT_PROJECT_ID = PROJECT_ID;
  delete process.env.DENDRON_VAULT_PATH;
  delete process.env.ROUTEKIT_NOTES_DIR;
  g(root, ["init", "-b", "feature/memory"]);
  g(root, ["config", "user.email", "t@t"]);
  g(root, ["config", "user.name", "t"]);
  g(root, ["config", "commit.gpgsign", "false"]);
  fs.mkdirSync(path.join(root, ".rks"), { recursive: true });
  fs.mkdirSync(path.join(root, "notes"), { recursive: true });
  fs.writeFileSync(path.join(root, ".rks", "project.json"), JSON.stringify({ id: PROJECT_ID, root, kgFile: ".rks/kg.yaml" }));
  fs.writeFileSync(path.join(root, ".rks", "kg.yaml"), "{}\n");
  // Session, lease and state files under .rks must not dirty the worktree.
  fs.writeFileSync(path.join(root, ".gitignore"), "/.rks/*\n!/.rks/project.json\n!/.rks/kg.yaml\n");
  fs.writeFileSync(path.join(root, "README.md"), "fixture\n");
  fs.writeFileSync(path.join(root, "notes", "fixture.md"), "---\nid: fixture\n---\nbody\n");
  g(root, ["add", "-A"]);
  g(root, ["commit", "-m", "fixture"]);
});

afterAll(() => {
  for (const k of SAVED_ENV) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  for (const dir of [root, home]) {
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

const head = () => g(root, ["rev-parse", "HEAD"]).trim();
const porcelain = () => g(root, ["status", "--porcelain"]).trim();
const subject = () => g(root, ["show", "--format=%s", "--no-patch", "HEAD"]).trim();
const headPaths = () => g(root, ["diff-tree", "--no-commit-id", "--name-only", "-r", "HEAD"]).split("\n").filter(Boolean);
const memoryNotes = () => fs.readdirSync(path.join(root, "notes")).filter((n) => n.startsWith("memories.")).sort();
const parse = (body) => { try { return JSON.parse(body); } catch { return null; } };

const sessionInput = ({ tool = TOOL, session = null, tokenPresent, tokenValid = false, tokenGateArmed = true, leaseRefused = false }) => ({
  tool, args: { projectId: "p", slug: "s", content: "c" }, session,
  context: { stage: "session", tokenPresent, tokenValid, tokenGateArmed, leaseRefused },
});

async function withArmedClient(fn) {
  const prev = Object.fromEntries(GATE_ENV.map((k) => [k, process.env[k]]));
  const { createServer } = await import("../../packages/mcp-rks/src/server.mjs");
  const server = createServer();
  const client = new Client({ name: "memory-save-session-test", version: "0.0.0" }, { capabilities: {} });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(st), client.connect(ct)]);
  process.env.NODE_ENV = "production";
  delete process.env.RKS_SKIP_PREFLIGHT;
  delete process.env.RKS_TEST_MODE;
  const call = async (name, args) => {
    const res = await client.callTool({ name, arguments: args });
    return res?.content?.[0]?.text ?? "";
  };
  try {
    return await fn(call);
  } finally {
    for (const k of GATE_ENV) {
      if (prev[k] === undefined) delete process.env[k];
      else process.env[k] = prev[k];
    }
    await client.close().catch(() => {});
  }
}

// Opens an open-flow session through the server, runs fn with its token, and ends the session last.
async function withOpenSession(call, fn) {
  const init = parse(await call("rks_governor_init", { projectId: PROJECT_ID, flowType: "open" }));
  expect(typeof init?.token, `rks_governor_init returned no token: ${JSON.stringify(init)}`).toBe("string");
  try {
    // The opt-in is pinned to "0": a subscription credential would mean init probed the claude CLI.
    expect(init.credential).not.toBe("subscription");
    expect(init.state).toBe("init");
    return await fn(init.token);
  } finally {
    await call("rks_governor_end", { projectId: PROJECT_ID, _governorToken: init.token }).catch(() => {});
  }
}

describe("rks_memory_save admission table", () => {
  it("is protected and COMMON, absent from UNPROTECTED_TOOL_NAMES and UNPROTECTED_TOOLS and listed in COMMON_TOOL_NAMES", () => {
    expect(UNPROTECTED_TOOL_NAMES).not.toContain(TOOL);
    expect(UNPROTECTED_TOOLS.has(TOOL)).toBe(false);
    expect(isProtectedTool(TOOL)).toBe(true);
    expect(COMMON_TOOL_NAMES).toContain(TOOL);
    // Positive control: a tool that stays unprotected is still listed in both.
    expect(UNPROTECTED_TOOL_NAMES).toContain("rks_governor_end");
    expect(UNPROTECTED_TOOLS.has("rks_governor_end")).toBe(true);
  });

  it("gate armed, a tokenless call routes, an invalid token is denied, and no agent mapping exists", async () => {
    const tokenless = decide(sessionInput({ tokenPresent: false }));
    const invalid = decide(sessionInput({ tokenPresent: true }));
    expect(tokenless).toMatchObject({ effect: "route", layer: "route", reason: "unauthorized", matchedRule: "session.route.tokenless" });
    // An unknown, ended or expired token all reach decide() as present and not valid.
    expect(invalid).toMatchObject({ effect: "deny", layer: "token", reason: "unauthorized", matchedRule: "session.token.supplied-invalid" });
    // A route with no TOOL_TO_AGENT_MAP entry is answered unauthorized; nothing runs the handler.
    const { TOOL_TO_AGENT_MAP } = await import("../../packages/mcp-rks/src/server.mjs");
    expect(Object.keys(TOOL_TO_AGENT_MAP).length).toBeGreaterThan(0);
    expect(Object.hasOwn(TOOL_TO_AGENT_MAP, TOOL)).toBe(false);
    // Positive control: an unprotected tool is still allowed tokenless by the unprotected row.
    expect(decide(sessionInput({ tool: "rks_governor_end", tokenPresent: false }))).toMatchObject({ effect: "allow", matchedRule: "session.token.unprotected" });
  });

  it("a valid token is admitted in every flow and chain state, open/init included", () => {
    const outcomes = [];
    for (const flowType of Object.keys(CHAIN_MACHINE)) {
      for (const state of Object.keys(CHAIN_MACHINE[flowType].states)) {
        const d = decide(sessionInput({ session: { flowType, state, problemId: null }, tokenPresent: true, tokenValid: true }));
        outcomes.push(`${flowType}/${state}:${d.effect}`);
      }
    }
    expect(outcomes).toContain("open/init:allow");
    expect(outcomes.filter((o) => !o.endsWith(":allow"))).toEqual([]);
    // A refused lease is still denied by the lease row: the tool is protected.
    const lost = decide(sessionInput({ session: OPEN_SESSION, tokenPresent: true, tokenValid: true, leaseRefused: true }));
    expect(lost).toMatchObject({ effect: "deny", layer: "lease", matchedRule: "session.lease.lost" });
  });
});

describe("rks_memory_save through createServer with the token gate armed", { timeout: 60_000 }, () => {
  it("a tokenless call is refused unauthorized and writes, stages and commits nothing", async () => {
    const before = head();
    const notesBefore = memoryNotes();
    const body = await withArmedClient((call) => call(TOOL, { projectId: PROJECT_ID, slug: "tokenless-save", content: "x\n" }));
    const p = parse(body);
    expect(p, `response is not JSON: ${body}`).not.toBeNull();
    expect(p.ok).toBe(false);
    expect(p.error).toBe("unauthorized");
    expect(body).not.toContain("_autoRouted");
    expect(p.commitId).toBeUndefined();
    expect(fs.existsSync(path.join(root, "notes", "memories.tokenless-save.md"))).toBe(false);
    expect(memoryNotes()).toEqual(notesBefore);
    expect(head()).toBe(before);
    expect(porcelain()).toBe("");
  });

  it("an unknown token and an ended session token are refused unauthorized and write nothing", async () => {
    const before = head();
    const notesBefore = memoryNotes();
    const results = await withArmedClient(async (call) => {
      const unknown = parse(await call(TOOL, { projectId: PROJECT_ID, slug: "unknown-token-save", content: "x\n", _governorToken: randomUUID() }));
      const init = parse(await call("rks_governor_init", { projectId: PROJECT_ID, flowType: "open" }));
      const end = parse(await call("rks_governor_end", { projectId: PROJECT_ID, _governorToken: init?.token }));
      const ended = parse(await call(TOOL, { projectId: PROJECT_ID, slug: "ended-token-save", content: "x\n", _governorToken: init?.token }));
      return { init, unknown, end, ended };
    });
    expect(typeof results.init?.token, `rks_governor_init returned no token: ${JSON.stringify(results.init)}`).toBe("string");
    expect(results.end?.ok).toBe(true);
    expect(results.end?.ended).toBe(true);
    expect([results.unknown?.ok, results.unknown?.error, results.unknown?.tokenStatus]).toEqual([false, "unauthorized", "not_found_or_expired"]);
    expect([results.ended?.ok, results.ended?.error]).toEqual([false, "unauthorized"]);
    expect([results.unknown?.commitId, results.ended?.commitId]).toEqual([undefined, undefined]);
    expect(memoryNotes()).toEqual(notesBefore);
    expect(head()).toBe(before);
    expect(porcelain()).toBe("");
  });

  it("the live token of an open-flow session at init writes and commits the memory note", async () => {
    const before = head();
    const res = await withArmedClient((call) => withOpenSession(call, async (token) =>
      parse(await call(TOOL, { projectId: PROJECT_ID, slug: "session-save", content: "Saved through a Governor.\n", _governorToken: token }))));
    expect(res?.error).toBeUndefined();
    expect(res?.ok).toBe(true);
    expect(fs.existsSync(path.join(root, "notes", "memories.session-save.md"))).toBe(true);
    expect(head()).not.toBe(before);
    expect(subject()).toBe("docs(memory): save session-save");
    expect(headPaths()).toEqual(["notes/memories.session-save.md"]);
    expect(res.commitId).toBe(head());
    expect(porcelain()).toBe("");
  });

  it("with a live token, an invalid slug is refused and nothing is written", async () => {
    const before = head();
    const notesBefore = memoryNotes();
    const res = await withArmedClient((call) => withOpenSession(call, async (token) =>
      parse(await call(TOOL, { projectId: PROJECT_ID, slug: "a/b", content: "x\n", _governorToken: token }))));
    expect(res?.ok).toBe(false);
    expect(res?.error).not.toBe("unauthorized");
    expect(res?.reason).not.toBe("no_project_root");
    expect(memoryNotes()).toEqual(notesBefore);
    expect(head()).toBe(before);
    expect(porcelain()).toBe("");
  });

  it("with a live token, a save on the protected main branch is refused and nothing is written", async () => {
    g(root, ["checkout", "-b", "main"]);
    let before = null;
    let notesBefore = null;
    let res = null;
    try {
      before = head();
      notesBefore = memoryNotes();
      res = await withArmedClient((call) => withOpenSession(call, async (token) =>
        parse(await call(TOOL, { projectId: PROJECT_ID, slug: "on-main", content: "x\n", _governorToken: token }))));
    } finally {
      g(root, ["checkout", "feature/memory"]);
      g(root, ["branch", "-D", "main"]);
    }
    expect(res?.ok).toBe(false);
    expect(res?.error).toContain("main");
    expect(fs.existsSync(path.join(root, "notes", "memories.on-main.md"))).toBe(false);
    expect(memoryNotes()).toEqual(notesBefore);
    expect(head()).toBe(before);
    expect(porcelain()).toBe("");
  });
});

describe("/memory skill Step 1 saves through a Governor", () => {
  it("opens a session, saves with _governorToken, ends the session, and no longer says no token is needed", () => {
    const src = fs.readFileSync(path.join(REPO_ROOT, ".claude", "skills", "memory", "SKILL.md"), "utf8");
    const start = src.indexOf("### Step 1");
    const stop = src.indexOf("### Step 2");
    expect(start).toBeGreaterThanOrEqual(0);
    expect(stop).toBeGreaterThan(start);
    const step1 = src.slice(start, stop);
    const initAt = step1.indexOf("mcp__rks__rks_governor_init(");
    const endAt = step1.indexOf("mcp__rks__rks_governor_end(");
    expect(initAt).toBeGreaterThanOrEqual(0);
    expect(endAt).toBeGreaterThan(initAt);
    const saveLine = step1.split("\n").find((l) => l.includes("mcp__rks__rks_memory_save("));
    expect(saveLine).toBeDefined();
    expect(saveLine).toContain("_governorToken: token");
    expect(step1).not.toContain("no Governor token is needed");
    expect(step1).not.toMatch(/token-free/);
  });
});
