// CREATE FILE: tests/integration/tokenless-dendron-write-refusal.test.mjs
/**
 * backlog.fix.tokenless-dendron-autoroute-bypasses-write-checks
 *
 * A tokenless dendron write is refused server-side. dendron_edit_note, dendron_fix_frontmatter and
 * dendron_mark_implemented are unmapped from TOOL_TO_AGENT_MAP; the dendron agent built on the remaining
 * tokenless routes (dendron_read_note, dendron_validate_schema) carries a deny-all writeGuard; a tokenless
 * dendron_create_note is admitted only for keyless-notes.<name> on a keyless server (Option B1), and is refused
 * there when its content frontmatter sets phase or any arch_* key, cannot be parsed, or hides a second fence.
 * Each refusal of that create gate emits one auth.auto_route.refused event naming its reason, captured here
 * through a per-file @routekit/telemetry/collector mock that intercepts emit only.
 *
 * Harness: tests/integration/dendron-update-field-autoroute-refusal.test.mjs (createServer + InMemoryTransport,
 * token gate armed per call, runAgent stubbed and spied). The fixture is a mkdtemp git repo with its own
 * .rks/project.json; ROUTEKIT_PROJECT_ID names it, so loadContext resolves the fixture root and never the
 * registry. HOME, USERPROFILE and XDG_CONFIG_HOME point under os.tmpdir(). The credential env
 * (ANTHROPIC_API_KEY, OPENAI_API_KEY, RKS_SUBSCRIPTION_CREDENTIAL) is cleared before every case and restored
 * after it, so a key in a developer or CI shell cannot turn an expected write into a refusal. Only fixture
 * .env files under os.tmpdir() are ever written or read.
 */
import { describe, it, expect, afterAll, beforeEach, afterEach, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

const h = vi.hoisted(() => ({
  runAgentSpy: vi.fn(async () => ({ ok: true, output: { stub: true } })),
  loadContextThrows: false,
  isKeylessThrows: false,
  emitted: [],
}));

// runAgent is stubbed (never a real LLM run) and spied.
vi.mock("../../packages/mcp-rks/src/agents/runner.mjs", async (importOriginal) => ({
  ...(await importOriginal()),
  runAgent: h.runAgentSpy,
}));

// Telemetry capture (precedent: tests/integration/supplied-invalid-token-autoroute-refusal.test.mjs). This per-file
// mock overrides the shared collector stub in tests/setup.mjs: the real collector is kept and only emit is
// intercepted, so every server emit lands in h.emitted.
vi.mock("@routekit/telemetry/collector", async () => {
  const actual = await vi.importActual("@routekit/telemetry/collector");
  return {
    ...actual,
    getTelemetryCollector: (...a) => {
      const real = actual.getTelemetryCollector(...a);
      return new Proxy(real, {
        get(target, prop) {
          if (prop === "emit") return (name, projectId, payload) => { h.emitted.push({ name, projectId, payload }); };
          return Reflect.get(target, prop);
        },
      });
    },
  };
});

// loadContext can be made to throw for one call (fail-closed case); otherwise it is the real one.
vi.mock("../../packages/mcp-rks/src/server/project.mjs", async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    loadContext: async (...args) => {
      if (h.loadContextThrows) throw new Error("simulated loadContext failure");
      return actual.loadContext(...args);
    },
  };
});

// isKeyless can be made to throw for one call (fail-closed case); otherwise it is the real one.
vi.mock("../../packages/mcp-rks/src/llm/credential-preflight.mjs", async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    isKeyless: (...args) => {
      if (h.isKeylessThrows) throw new Error("simulated isKeyless failure");
      return actual.isKeyless(...args);
    },
  };
});

const SPAWN_MS = 15_000;
const PROJECT_ID = "tokenless-dendron-fixture";
const CRED_ENV = ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "RKS_SUBSCRIPTION_CREDENTIAL"];
const GATE_ENV = ["NODE_ENV", "RKS_SKIP_PREFLIGHT", "RKS_TEST_MODE"];
const SAVED_KEYS = [
  "ROUTEKIT_PROJECT_ROOT", "ROUTEKIT_PROJECT_ID", "RKS_PROJECT_ROOT", "DENDRON_VAULT_PATH", "ROUTEKIT_NOTES_DIR",
  "HOME", "USERPROFILE", "XDG_CONFIG_HOME", "PATH",
];
const savedEnv = Object.fromEntries(SAVED_KEYS.map((k) => [k, process.env[k]]));
const FAKE_KEY = "fixture-placeholder-value";

const tmpBase = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tokenless-dendron-")));
const repo = path.join(tmpBase, "repo");
const tmpHome = path.join(tmpBase, "home");
const shimDir = path.join(tmpBase, "shim");
const probeMarker = path.join(tmpBase, "claude-invoked.log");
fs.mkdirSync(tmpHome, { recursive: true });
process.env.HOME = tmpHome;
process.env.USERPROFILE = tmpHome;
process.env.XDG_CONFIG_HOME = path.join(tmpHome, ".config");
process.env.ROUTEKIT_PROJECT_ROOT = repo;
process.env.ROUTEKIT_PROJECT_ID = PROJECT_ID;
delete process.env.RKS_PROJECT_ROOT;
delete process.env.DENDRON_VAULT_PATH;
delete process.env.ROUTEKIT_NOTES_DIR;

const BACKLOG_NOTE = "backlog.fixture.target";
const MARK_NOTE = "backlog.fixture.tokened-mark";
const PLAIN_NOTE = "fixture.tokened-edit";
const NOTE = (id) => `---\nid: "${id}"\ntitle: "Fixture"\nphase: "draft"\n---\n\n## Body\n`;
const notesDir = path.join(repo, "notes");
const notePath = (name) => path.join(notesDir, `${name}.md`);
const envFile = path.join(repo, ".env");
const statusFile = path.join(repo, ".rks", "state", "llm-backend.json");

function git(args) {
  return spawnSync("git", args, { cwd: repo, encoding: "utf8", timeout: SPAWN_MS });
}

fs.mkdirSync(path.join(repo, ".rks"), { recursive: true });
fs.mkdirSync(path.join(repo, "routekit"), { recursive: true });
fs.mkdirSync(notesDir, { recursive: true });
fs.writeFileSync(path.join(repo, ".rks", "project.json"),
  JSON.stringify({ id: PROJECT_ID, root: repo, kgFile: "routekit/kg.yaml", notes: { vaultPath: "notes" } }, null, 2));
fs.writeFileSync(path.join(repo, "routekit", "kg.yaml"), "project: fixture\n");
for (const id of [BACKLOG_NOTE, MARK_NOTE, PLAIN_NOTE]) fs.writeFileSync(notePath(id), NOTE(id));
const gitInit = git(["init", "-b", "main"]);
if (gitInit.status !== 0) throw new Error(`git init failed: ${gitInit.stderr}`);
git(["config", "user.email", "fixture@test.invalid"]);
git(["config", "user.name", "Fixture"]);
git(["config", "commit.gpgsign", "false"]);
git(["add", "-A"]);
git(["commit", "-m", "fixture", "--no-verify"]);

const { createServer, TOOL_TO_AGENT_MAP } = await import("../../packages/mcp-rks/src/server.mjs");
const { createSession, endSession } = await import("../../packages/mcp-rks/src/shared/governor-token.mjs");
const { parseFrontmatter } = await import("../../packages/mcp-rks/src/dendron.mjs");

let savedCred = {};
beforeEach(() => {
  savedCred = Object.fromEntries(CRED_ENV.map((k) => [k, process.env[k]]));
  for (const k of CRED_ENV) delete process.env[k];
  h.loadContextThrows = false;
  h.isKeylessThrows = false;
  h.runAgentSpy.mockClear();
  h.emitted.length = 0;
});

afterEach(() => {
  for (const [k, v] of Object.entries(savedCred)) {
    if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
  h.loadContextThrows = false;
  h.isKeylessThrows = false;
  fs.rmSync(envFile, { recursive: true, force: true });
  fs.rmSync(statusFile, { force: true });
});

afterAll(() => {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
  try { fs.rmSync(tmpBase, { recursive: true, force: true }); } catch { /* best-effort */ }
});

// One tools/call through a fresh in-process server with the token gate armed (NODE_ENV=production and no
// bypass variable), restoring the gate env afterwards.
async function callTool(name, args) {
  const server = createServer();
  const client = new Client({ name: "tokenless-dendron-test", version: "0.0.0" }, { capabilities: {} });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(st), client.connect(ct)]);
  const prev = Object.fromEntries(GATE_ENV.map((k) => [k, process.env[k]]));
  for (const k of GATE_ENV) delete process.env[k];
  process.env.NODE_ENV = "production";
  try {
    const res = await client.callTool({ name, arguments: args });
    const text = res?.content?.[0]?.text ?? "";
    let json = null;
    try { json = JSON.parse(text); } catch { json = null; }
    return { text, json };
  } catch (err) {
    return { text: String(err?.message ?? err), json: null, thrown: err };
  } finally {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
    await client.close().catch(() => {});
  }
}

function snapshotNotes() {
  return Object.fromEntries(fs.readdirSync(notesDir).sort().map((f) => [f, fs.readFileSync(path.join(notesDir, f), "utf8")]));
}

const refusal = ({ json, text }) => ({
  ok: json?.ok,
  error: json?.error,
  tokenStatus: json?.tokenStatus,
  autoRouted: text.includes("_autoRouted"),
});
const REFUSED = { ok: false, error: "unauthorized", tokenStatus: "missing", autoRouted: false };
const createArgs = (filename, extra = {}) => ({ projectId: PROJECT_ID, filename, title: "x", ...extra });

const WRITE_TOOL_INPUTS = [
  ["dendron_create", { filename: "fixture.agent-create", content: "agent body" }],
  ["dendron_edit", { filename: BACKLOG_NOTE, content: "replaced body" }],
  ["dendron_update_field", { filename: BACKLOG_NOTE, field: "status", value: "x" }],
  ["dendron_fix_frontmatter", { filename: BACKLOG_NOTE }],
  ["dendron_mark_implemented", { filename: BACKLOG_NOTE, commitId: "abc1234" }],
];

describe("tokenless dendron writes are refused server-side", () => {
  it("a tokenless dendron_edit_note is refused unauthorized, runs no agent and leaves the note unchanged", async () => {
    const before = snapshotNotes();
    const r = await callTool("dendron_edit_note", {
      projectId: PROJECT_ID, filename: BACKLOG_NOTE, patches: [{ search: "## Body", replace: "## Changed" }],
    });
    expect(refusal(r), r.text).toEqual(REFUSED);
    expect(h.runAgentSpy).not.toHaveBeenCalled();
    expect(snapshotNotes()).toEqual(before);
  });

  it("a tokenless dendron_fix_frontmatter is refused unauthorized and leaves the note unchanged", async () => {
    const before = snapshotNotes();
    const r = await callTool("dendron_fix_frontmatter", { projectId: PROJECT_ID, filename: BACKLOG_NOTE });
    expect(refusal(r), r.text).toEqual(REFUSED);
    expect(h.runAgentSpy).not.toHaveBeenCalled();
    expect(snapshotNotes()).toEqual(before);
  });

  it("a tokenless dendron_mark_implemented is refused unauthorized and neither moves nor modifies the note", async () => {
    const before = snapshotNotes();
    const r = await callTool("dendron_mark_implemented", { projectId: PROJECT_ID, filename: BACKLOG_NOTE, commitId: "abc1234" });
    expect(refusal(r), r.text).toEqual(REFUSED);
    expect(h.runAgentSpy).not.toHaveBeenCalled();
    // The whole notes directory is compared, so a move to a z_implemented name would show here too.
    expect(snapshotNotes()).toEqual(before);
  });

  it("TOOL_TO_AGENT_MAP has no dendron_edit_note, dendron_fix_frontmatter or dendron_mark_implemented key", () => {
    const removed = ["dendron_edit_note", "dendron_fix_frontmatter", "dendron_mark_implemented"];
    expect(removed.filter((k) => Object.hasOwn(TOOL_TO_AGENT_MAP, k))).toEqual([]);
    // Non-vacuity: the read and validate routes are still mapped to the dendron agent.
    expect(TOOL_TO_AGENT_MAP.dendron_read_note?.agent).toBe("dendron");
    expect(TOOL_TO_AGENT_MAP.dendron_validate_schema?.agent).toBe("dendron");
  });

  it("the dendron agent built on the tokenless read and validate routes refuses every write tool and writes nothing", async () => {
    await callTool("dendron_read_note", { projectId: PROJECT_ID, filename: BACKLOG_NOTE });
    await callTool("dendron_validate_schema", { projectId: PROJECT_ID });
    expect(h.runAgentSpy).toHaveBeenCalledTimes(2);
    const configs = h.runAgentSpy.mock.calls.map((call) => call[0]);
    const before = snapshotNotes();
    const outcomes = [];
    for (const config of configs) {
      for (const [name, input] of WRITE_TOOL_INPUTS) {
        const tool = (config?.tools ?? []).find((t) => t.name === name);
        const out = tool ? await tool.execute(input) : { missing: true };
        outcomes.push([name, out?.ok, out?.error]);
      }
    }
    expect(outcomes).toEqual(configs.flatMap(() => WRITE_TOOL_INPUTS.map(([name]) => [name, false, "unauthorized"])));
    expect(snapshotNotes()).toEqual(before);
  });
});

describe("tokenless dendron_create_note (Option B1)", () => {
  it("a backlog.* create is refused on a keyless and on a keyed server, and nothing is written", async () => {
    const before = snapshotNotes();
    const keyless = await callTool("dendron_create_note", createArgs("backlog.fixture.tokenless-create"));
    process.env.ANTHROPIC_API_KEY = FAKE_KEY;
    const keyed = await callTool("dendron_create_note", createArgs("backlog.fixture.tokenless-create"));
    expect(refusal(keyless), keyless.text).toEqual(REFUSED);
    expect(refusal(keyed), keyed.text).toEqual(REFUSED);
    expect(snapshotNotes()).toEqual(before);
  });

  it("a research.* or inbox.* create is refused on a keyless and on a keyed server, and nothing is written", async () => {
    const before = snapshotNotes();
    const outcomes = [];
    for (const keyed of [false, true]) {
      if (keyed) process.env.OPENAI_API_KEY = FAKE_KEY;
      for (const name of ["research.fixture.tokenless", "inbox.fixture.tokenless"]) {
        outcomes.push(refusal(await callTool("dendron_create_note", createArgs(name))));
      }
    }
    expect(outcomes).toEqual([REFUSED, REFUSED, REFUSED, REFUSED]);
    expect(snapshotNotes()).toEqual(before);
  });

  it("a keyless-notes create with no phase or arch_* frontmatter on a keyless server is written verbatim with every embedded key kept", async () => {
    const name = "keyless-notes.fixture-write";
    const content = '---\ncustomKey: "kept"\nsecondKey: "also kept"\n---\n\nkeyless body line\n';
    const r = await callTool("dendron_create_note", createArgs(name, { content }));
    expect(r.json?.ok, r.text).toBe(true);
    expect(r.json?.wrote_verbatim, r.text).toBe(true);
    const parsed = parseFrontmatter(fs.readFileSync(notePath(name), "utf8"));
    expect(parsed.data.customKey).toBe("kept");
    expect(parsed.data.secondKey).toBe("also kept");
    expect(Object.keys(parsed.data).filter((k) => k.startsWith("arch_"))).toEqual([]);
    expect(String(parsed.content).trim()).toBe("keyless body line");
  });

  it("a keyless-notes create whose frontmatter sets phase or an arch_* key, cannot be parsed or hides a second fence is refused and nothing is written", async () => {
    const before = snapshotNotes();
    const cases = [
      ["phase-draft", '---\nphase: "draft"\ncustomKey: "a"\n---\n\nbody\n'],
      ["phase-approved", '---\nphase: "arch-approved"\n---\n\nbody\n'],
      ["arch-key", '---\narch_verdict: "approved"\n---\n\nbody\n'],
      ["unparseable", '---\ncustomKey: [unclosed\n---\n\nbody\n'],
      ["second-fence", '---\ncustomKey: "a"\n---\n---\nphase: "arch-approved"\n---\n\nbody\n'],
      ["crlf", '---\r\nphase: "arch-approved"\r\n---\r\n\r\nbody\r\n'],
      ["leading-space", '  \n---\nphase: "arch-approved"\n---\n\nbody\n'],
    ];
    const outcomes = [];
    for (const [label, content] of cases) {
      const r = await callTool("dendron_create_note", createArgs(`keyless-notes.fixture-guarded-${label}`, { content }));
      outcomes.push([label, refusal(r)]);
    }
    expect(outcomes).toEqual(cases.map(([label]) => [label, REFUSED]));
    expect(snapshotNotes()).toEqual(before);
    // Positive control: the same create whose frontmatter carries only a non-guarded key is admitted and written.
    const controlName = "keyless-notes.fixture-guarded-control";
    const control = await callTool("dendron_create_note", createArgs(controlName, { content: '---\ncustomKey: "a"\n---\n\nbody\n' }));
    expect(control.json?.ok, control.text).toBe(true);
    expect(fs.existsSync(notePath(controlName))).toBe(true);
  });

  it("a keyless-notes create is refused when ANTHROPIC_API_KEY or OPENAI_API_KEY is in the server env", async () => {
    const before = snapshotNotes();
    process.env.ANTHROPIC_API_KEY = FAKE_KEY;
    const anthropic = await callTool("dendron_create_note", createArgs("keyless-notes.fixture-env-anthropic"));
    delete process.env.ANTHROPIC_API_KEY;
    process.env.OPENAI_API_KEY = FAKE_KEY;
    const openai = await callTool("dendron_create_note", createArgs("keyless-notes.fixture-env-openai"));
    expect(refusal(anthropic), anthropic.text).toEqual(REFUSED);
    expect(refusal(openai), openai.text).toEqual(REFUSED);
    expect(snapshotNotes()).toEqual(before);
  });

  it("a keyless-notes create is refused when the project .env carries ANTHROPIC_API_KEY or OPENAI_API_KEY", async () => {
    const before = snapshotNotes();
    fs.writeFileSync(envFile, `ANTHROPIC_API_KEY=${FAKE_KEY}\n`);
    const anthropic = await callTool("dendron_create_note", createArgs("keyless-notes.fixture-dotenv-anthropic"));
    fs.writeFileSync(envFile, `OPENAI_API_KEY=${FAKE_KEY}\n`);
    const openai = await callTool("dendron_create_note", createArgs("keyless-notes.fixture-dotenv-openai"));
    expect(refusal(anthropic), anthropic.text).toEqual(REFUSED);
    expect(refusal(openai), openai.text).toEqual(REFUSED);
    expect(snapshotNotes()).toEqual(before);
  });

  it("a keyless-notes create is refused when RKS_SUBSCRIPTION_CREDENTIAL=1 is in the server env or the project .env, with a ready llm-backend.json", async () => {
    const before = snapshotNotes();
    fs.mkdirSync(path.dirname(statusFile), { recursive: true });
    const status = JSON.stringify({
      ready: true, authMethod: "claude.ai", version: "0.0.0-fixture", reason: null,
      probedAt: Date.now(), ttlMs: 600000, agentsYamlDigest: null,
    });
    fs.writeFileSync(statusFile, status);
    process.env.RKS_SUBSCRIPTION_CREDENTIAL = "1";
    const viaEnv = await callTool("dendron_create_note", createArgs("keyless-notes.fixture-optin-env"));
    delete process.env.RKS_SUBSCRIPTION_CREDENTIAL;
    fs.writeFileSync(envFile, "RKS_SUBSCRIPTION_CREDENTIAL=1\n");
    const viaDotenv = await callTool("dendron_create_note", createArgs("keyless-notes.fixture-optin-dotenv"));
    expect(refusal(viaEnv), viaEnv.text).toEqual(REFUSED);
    expect(refusal(viaDotenv), viaDotenv.text).toEqual(REFUSED);
    expect(snapshotNotes()).toEqual(before);
    expect(fs.readFileSync(statusFile, "utf8")).toBe(status);
  });

  it("a keyless-notes create fails closed when the project .env is unreadable, loadContext throws or the keyless check throws", async () => {
    const before = snapshotNotes();
    fs.mkdirSync(envFile); // a .env that exists but cannot be read as a file
    const unreadable = await callTool("dendron_create_note", createArgs("keyless-notes.fixture-unreadable-env"));
    fs.rmSync(envFile, { recursive: true, force: true });
    h.loadContextThrows = true;
    const noContext = await callTool("dendron_create_note", createArgs("keyless-notes.fixture-no-context"));
    h.loadContextThrows = false;
    h.isKeylessThrows = true;
    const checkThrows = await callTool("dendron_create_note", createArgs("keyless-notes.fixture-check-throws"));
    h.isKeylessThrows = false;
    expect([refusal(unreadable), refusal(noContext), refusal(checkThrows)]).toEqual([REFUSED, REFUSED, REFUSED]);
    expect(snapshotNotes()).toEqual(before);
    // Positive control: with none of the three conditions the same kind of create is admitted and written.
    const control = await callTool("dendron_create_note", createArgs("keyless-notes.fixture-fail-closed-control"));
    expect(control.json?.ok, control.text).toBe(true);
    expect(fs.existsSync(notePath("keyless-notes.fixture-fail-closed-control"))).toBe(true);
  });

  it("the keyless check spawns no claude CLI probe and neither creates nor modifies llm-backend.json", async () => {
    fs.mkdirSync(shimDir, { recursive: true });
    const shim = path.join(shimDir, "claude");
    fs.writeFileSync(shim, `#!/bin/sh\necho invoked >> "${probeMarker}"\nexit 1\n`);
    fs.chmodSync(shim, 0o755);
    process.env.PATH = `${shimDir}${path.delimiter}${savedEnv.PATH ?? ""}`;
    try {
      // Positive control: a spawn of claude on this PATH reaches the shim and leaves the marker.
      const probe = spawnSync("claude", ["--version"], { encoding: "utf8", timeout: SPAWN_MS });
      expect(fs.existsSync(probeMarker), String(probe.error ?? "")).toBe(true);
      fs.rmSync(probeMarker, { force: true });
      const admitted = await callTool("dendron_create_note", createArgs("keyless-notes.fixture-no-probe"));
      process.env.RKS_SUBSCRIPTION_CREDENTIAL = "1";
      const refused = await callTool("dendron_create_note", createArgs("keyless-notes.fixture-no-probe-optin"));
      expect(admitted.json?.ok, admitted.text).toBe(true);
      expect(refusal(refused), refused.text).toEqual(REFUSED);
      expect(fs.existsSync(probeMarker)).toBe(false);
      expect(fs.existsSync(statusFile)).toBe(false);
    } finally {
      if (savedEnv.PATH === undefined) delete process.env.PATH; else process.env.PATH = savedEnv.PATH;
    }
  });

  it("a create named exactly keyless-notes. is refused on a keyless server", async () => {
    const before = snapshotNotes();
    const r = await callTool("dendron_create_note", createArgs("keyless-notes."));
    expect(r.json?.error, r.text).toBe("unauthorized");
    expect(r.text).not.toContain("_autoRouted");
    expect(snapshotNotes()).toEqual(before);
  });

  it("each B1 refusal emits one auth.auto_route.refused after started naming its reason, and an admitted create emits complete", async () => {
    const routeEvents = () => h.emitted
      .filter((e) => e.payload?.tool === "dendron_create_note" && String(e.name).startsWith("auth.auto_route."))
      .map((e) => ({ name: e.name, payload: e.payload }));
    const MARKER = "telemetry-content-marker";
    const runs = [];
    const record = async (label, filename, content) => {
      h.emitted.length = 0;
      const r = await callTool("dendron_create_note", createArgs(filename, { content }));
      runs.push({ label, outcome: refusal(r), events: routeEvents() });
    };
    await record("filename", "backlog.fixture.telemetry-refusal", `${MARKER}\n`);
    await record("guarded", "keyless-notes.fixture-telemetry-guarded", `---\nphase: "draft"\n---\n\n${MARKER}\n`);
    h.loadContextThrows = true;
    await record("root", "keyless-notes.fixture-telemetry-root", `${MARKER}\n`);
    h.loadContextThrows = false;
    process.env.ANTHROPIC_API_KEY = FAKE_KEY;
    await record("keyed", "keyless-notes.fixture-telemetry-keyed", `${MARKER}\n`);
    delete process.env.ANTHROPIC_API_KEY;
    const EXPECTED = [
      ["filename", "filename_not_keyless_notes"],
      ["guarded", "guarded_frontmatter"],
      ["root", "project_root_unresolved"],
      ["keyed", "server_not_keyless"],
    ];
    const observed = runs.map((run) => [
      run.label,
      run.outcome,
      run.events.map((e) => e.name),
      run.events.find((e) => e.name === "auth.auto_route.refused")?.payload,
    ]);
    expect(observed).toEqual(EXPECTED.map(([label, reason]) => [
      label,
      REFUSED,
      ["auth.auto_route.started", "auth.auto_route.refused"],
      { tool: "dendron_create_note", agent: "dendron", refusal: reason },
    ]));
    // No filename, content or credential value in any auto_route payload of a refused create.
    const serialized = JSON.stringify(runs.map((run) => run.events));
    expect(serialized).not.toContain(MARKER);
    expect(serialized).not.toContain("fixture-telemetry");
    expect(serialized).not.toContain(FAKE_KEY);
    // Admitted control: a keyless-notes create on a keyless server emits complete and no refused event.
    h.emitted.length = 0;
    const admitted = await callTool("dendron_create_note", createArgs("keyless-notes.fixture-telemetry-admitted", { content: `${MARKER}\n` }));
    expect(admitted.json?.ok, admitted.text).toBe(true);
    const admittedNames = routeEvents().map((e) => e.name);
    expect(admittedNames).toContain("auth.auto_route.complete");
    expect(admittedNames).not.toContain("auth.auto_route.refused");
  });
});

describe("tokened calls and the tool description", () => {
  it("tokened dendron_create_note and dendron_edit_note reach the session path, tokened dendron_fix_frontmatter and dendron_mark_implemented are refused chain_violation, and a supplied-invalid token is refused", async () => {
    const { token } = createSession({ projectId: PROJECT_ID, flowType: "open" });
    const markBefore = fs.readFileSync(notePath(MARK_NOTE), "utf8");
    let gated;
    let created;
    let edited;
    let fixed;
    let marked;
    try {
      gated = await callTool("dendron_create_note", createArgs("backlog.fixture.tokened-before-chain", { _governorToken: token }));
      created = await callTool("dendron_create_note", createArgs("research.fixture.tokened", { _governorToken: token }));
      edited = await callTool("dendron_edit_note", {
        projectId: PROJECT_ID, filename: PLAIN_NOTE, patches: [{ search: "## Body", replace: "## Body tokened" }], _governorToken: token,
      });
      fixed = await callTool("dendron_fix_frontmatter", { projectId: PROJECT_ID, filename: MARK_NOTE, _governorToken: token });
      marked = await callTool("dendron_mark_implemented", { projectId: PROJECT_ID, filename: MARK_NOTE, commitId: "abc1234", _governorToken: token });
    } finally {
      endSession(token);
    }
    const tokenPath = (r) => ({ unauthorized: r.json?.error === "unauthorized", tokenStatus: r.json?.tokenStatus, autoRouted: r.text.includes("_autoRouted") });
    const PAST_TOKEN_GATE = { unauthorized: false, tokenStatus: undefined, autoRouted: false };
    expect([gated, created, edited, fixed, marked].map(tokenPath)).toEqual([PAST_TOKEN_GATE, PAST_TOKEN_GATE, PAST_TOKEN_GATE, PAST_TOKEN_GATE, PAST_TOKEN_GATE]);
    // No open-flow chain state admits dendron_fix_frontmatter or dendron_mark_implemented, so the chain gate
    // (session.chain.state-refused) refuses both, never TOOL_TO_AGENT_MAP; the note is neither modified nor moved.
    expect([fixed.json?.ok, fixed.json?.error], fixed.text).toEqual([false, "chain_violation"]);
    expect([marked.json?.ok, marked.json?.error], marked.text).toEqual([false, "chain_violation"]);
    expect(fs.readFileSync(notePath(MARK_NOTE), "utf8")).toBe(markBefore);
    expect(fs.readdirSync(notesDir).filter((f) => f.includes("z_implemented"))).toEqual([]);
    // The open-flow backlog create gate (a session args row) refused the backlog create: nothing written.
    expect(gated.json?.ok, gated.text).toBe(false);
    expect(fs.existsSync(notePath("backlog.fixture.tokened-before-chain"))).toBe(false);
    // The research create reached the registered handler, which wrote the note.
    expect(fs.existsSync(notePath("research.fixture.tokened")), created.text).toBe(true);
    expect(h.runAgentSpy).not.toHaveBeenCalled();
    // A supplied token that matches no session is still refused, distinguishably from no token.
    const before = fs.readFileSync(notePath(BACKLOG_NOTE), "utf8");
    const invalid = await callTool("dendron_edit_note", {
      projectId: PROJECT_ID, filename: BACKLOG_NOTE, patches: [{ search: "## Body", replace: "## Invalid" }], _governorToken: randomUUID(),
    });
    expect(invalid.json?.error, invalid.text).toBe("unauthorized");
    expect(invalid.json?.tokenStatus).toBe("not_found_or_expired");
    expect(fs.readFileSync(notePath(BACKLOG_NOTE), "utf8")).toBe(before);
  });

  it("executeDendronCreateNoteVerbatim is untouched and the guarded-frontmatter check runs before it in the tokenless branch", () => {
    const src = fs.readFileSync(new URL("../../packages/mcp-rks/src/server.mjs", import.meta.url), "utf8");
    const start = src.indexOf("async function executeDendronCreateNoteVerbatim");
    const end = src.indexOf("export { executeDendronCreateNoteVerbatim", start);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const helper = src.slice(start, end);
    const gateIds = ["isTokenlessKeylessNotesFilename", "tokenlessCreateCarriesGuardedFrontmatter", "serverIsKeylessForTokenlessCreate", "TOKENLESS_CREATE_PREFIX"];
    expect(gateIds.filter((id) => helper.includes(id))).toEqual([]);
    const branch = src.indexOf("if (directHandler === 'dendron_create_note') {");
    const check = src.indexOf("tokenlessCreateCarriesGuardedFrontmatter(cleanArgs.content)", branch);
    const call = src.indexOf("executeDendronCreateNoteVerbatim(cleanArgs)", branch);
    expect(branch).toBeGreaterThan(-1);
    expect(check).toBeGreaterThan(branch);
    expect(call).toBeGreaterThan(check);
  });

  it("the dendron_create_note description states the tokenless refusal, the keyless-notes exception and the phase and arch_* refusal", async () => {
    const server = createServer();
    const client = new Client({ name: "tokenless-dendron-test", version: "0.0.0" }, { capabilities: {} });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(st), client.connect(ct)]);
    let description;
    try {
      const { tools } = await client.listTools();
      description = tools.find((t) => t.name === "dendron_create_note")?.description;
    } finally {
      await client.close().catch(() => {});
    }
    expect(typeof description).toBe("string");
    expect(description).not.toContain("auto-routes through rks_agent_dendron");
    expect(description).toContain("refused");
    expect(description).toContain("keyless-notes.");
    expect(description).toContain("no LLM credential");
    expect(description).toContain("phase or any arch_* key is refused");
  });
});
