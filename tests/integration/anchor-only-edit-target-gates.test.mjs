// CREATE FILE: tests/integration/anchor-only-edit-target-gates.test.mjs
/**
 * backlog.fix.anchor-only-edit-story-reaches-build: an existing op:'edit' target with no
 * SEARCH/REPLACE block whose REPLACE differs from its SEARCH is reported as anchor_only_edit_target
 * by rks_plan_ready, rks_arch_verdict, rks_test_block_check and rks_guardrails_off, with one answer
 * at all four.
 *
 * Every fixture project lives under os.tmpdir(). HOME, USERPROFILE and XDG_CONFIG_HOME point at a
 * temp directory for the whole file, so every git process the code under test spawns inherits
 * them; the direct git spawns set them after the process.env spread and carry a timeout.
 * SEARCH/REPLACE markers, fences and the create directive are built by concatenation. No assertion
 * sits only inside a loop: values are collected, then asserted after it with a case count.
 */
import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { z } from "zod";
import { renderShellCursorRule, syncShellCursorRule } from "../../scripts/sync-cursor-rules.mjs";

// Counting faults. A run with counting on measures how many story-note parses and block-parser
// calls guardrailsOff makes on a story this check refuses (the check's own read is the last of
// each); a second run then fails exactly that call.
const fault = vi.hoisted(() => ({ counting: false, noteCalls: 0, failNoteAt: 0, editCalls: 0, failEditAt: 0 }));

vi.mock("../../packages/mcp-rks/src/dendron.mjs", async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    parseFrontmatter: (...args) => {
      if (fault.counting) {
        fault.noteCalls += 1;
        if (fault.noteCalls === fault.failNoteAt) throw new Error("injected story note parse failure");
      }
      return actual.parseFrontmatter(...args);
    },
  };
});

vi.mock("../../packages/mcp-rks/src/llm/reviewer.mjs", async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    extractExplicitEdits: (...args) => {
      if (fault.counting) {
        fault.editCalls += 1;
        if (fault.editCalls === fault.failEditAt) throw new Error("injected edit block parser failure");
      }
      return actual.extractExplicitEdits(...args);
    },
  };
});

// backlog.fix.guardrails-off-handler-requires-session: the rks_guardrails_off handler refuses a call that carries
// no live governor token of the project (governor_token_required) before any lease write. openViaHandler passes
// HANDLER_TOKEN, which these three session lookups report as a live, non-terminal session of PROJECT_ID; every
// other token is answered by the real module.
vi.mock("../../packages/mcp-rks/src/shared/governor-token.mjs", async (importOriginal) => {
  const actual = await importOriginal();
  const live = "anchor-only-handler-token";
  const liveSession = () => ({ token: live, projectId: "lane-fixture", createdAt: Date.now(), lastActivity: Date.now() });
  return {
    ...actual,
    validateToken: (token, ...rest) => (token === live ? true : actual.validateToken(token, ...rest)),
    getSession: (token, ...rest) => (token === live ? liveSession() : actual.getSession(token, ...rest)),
    isSessionTerminal: (token, ...rest) => (token === live ? false : actual.isSessionTerminal(token, ...rest)),
  };
});
const HANDLER_TOKEN = "anchor-only-handler-token";

const { parseFrontmatter } = await import("../../packages/mcp-rks/src/dendron.mjs");
const { runPlanReadyTool, findAnchorOnlyEditTargetIssues } = await import("../../packages/mcp-rks/src/server/plan-ready.mjs");
const { guardrailsOff, findAnchorOnlyEditTargets } = await import("../../packages/mcp-rks/src/server/guardrails-audit.mjs");
const { TOOL_DESCRIPTION, ARCH_MAX_ROUNDS } = await import("../../packages/mcp-rks/src/workflow/arch-verdict.mjs");
const { REFINE_ANCHOR_MARKER } = await import("../../packages/mcp-rks/src/shared/refine-shapes.mjs");

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const readRepo = (rel) => fs.readFileSync(path.join(REPO, rel), "utf8");
const norm = (s) => String(s).replace(/\s+/g, " ");

const STORY = "backlog.fix.fixture-anchor-only";
const PROJECT_ID = "lane-fixture";
const CHECK = "anchor_only_edit_target";
const TIMEOUT = 120_000;
const AT = "@" + "@";
const FENCE = "`" + "`" + "`";
const DIRECTIVE = "// CREATE" + " FILE: ";
const FILE_BODY = "alpha\nbravo\ncharlie\n";
const GUARD_FILE = ".claude/settings.json";
const GUARD_LINE = '{"alpha": 1}';

const A = "packages/app/src/a.mjs"; // anchor only
const B = "packages/app/src/b.mjs"; // a real change
const C = "packages/app/src/c.mjs"; // no block
const E = "packages/app/src/e.mjs"; // a SEARCH with no REPLACE
const G = "packages/app/src/g.mjs"; // an anchor beside a real change
const M = "packages/app/src/m.mjs"; // the refine-anchor marker above an anchor-only block
const DIR = "packages/app/src/dir";
const NEW = "packages/app/src/new.mjs";
const DEL = "packages/app/src/del.mjs";
const MISSING = "packages/app/src/missing.mjs";

const edit = (p) => ({ path: p, op: "edit" });
const anchor = (line) => [AT + "SEARCH", line, AT + "REPLACE", line, AT + "END"];
const change = (from, to) => [AT + "SEARCH", from, AT + "REPLACE", to, AT + "END"];
const searchOnly = (line) => [AT + "SEARCH", line, AT + "END"];
const section = (file, ...blocks) => ["### " + file, "", ...blocks.flatMap((b) => [...b, ""])];
const createSection = (file) => ["### " + file, "", FENCE + "js", DIRECTIVE + file, "export const created = 1;", FENCE, ""];

// The SEARCH-only section comes last, so an unterminated block cannot swallow a later section.
const MIXED_TARGETS = [A, B, C, G, M, E].map(edit);
const MIXED_BODY = [
  ...section(A, anchor("alpha")),
  ...section(B, change("charlie", "charlie 2")),
  ...section(G, anchor("alpha"), change("charlie", "charlie 2")),
  REFINE_ANCHOR_MARKER,
  ...section(M, anchor("alpha")),
  ...section(E, searchOnly("alpha")),
];
const MIXED_EXPECTED = [A, C, E, M].sort();

const SAVED_ENV = ["HOME", "USERPROFILE", "XDG_CONFIG_HOME", "ROUTEKIT_PROJECT_ROOT", "ROUTEKIT_PROJECT_ID", "DENDRON_VAULT_PATH", "ROUTEKIT_NOTES_DIR"];
const prevEnv = Object.fromEntries(SAVED_ENV.map((k) => [k, process.env[k]]));
const setEnv = (k, v) => {
  if (v === undefined || v === null) delete process.env[k];
  else process.env[k] = v;
};
let home;
let root;
const dirs = [];

function put(dir, rel, body) {
  const abs = path.join(dir, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, body);
}

function writeFixtureFiles(dir) {
  [A, B, C, E, G, M, DEL].forEach((p) => put(dir, p, FILE_BODY));
  put(dir, DIR + "/keep.txt", FILE_BODY);
}

function noteText(targets, bodyLines, { phase = "arch-approved", extraFm = [] } = {}) {
  const tf = targets.length === 0 ? "targetFiles: []" : "targetFiles:\n" + targets.map((t) => "  - " + JSON.stringify(t)).join("\n");
  const fm = ["---", "id: " + JSON.stringify(STORY), 'title: "Fixture"', "created: 1", "updated: 2", "phase: " + JSON.stringify(phase), "testExempt: true", tf, ...extraFm, "---"];
  return [...fm, "", "## Problem", "", "Fixture.", "", ...bodyLines].join("\n") + "\n";
}

const writeNote = (dir, targets, bodyLines, opts) => put(dir, "notes/" + STORY + ".md", noteText(targets, bodyLines, opts));
const readFm = () => parseFrontmatter(fs.readFileSync(path.join(root, "notes", STORY + ".md"), "utf8")).data;
const files = (list) => (list || []).filter((i) => i.check === CHECK).map((i) => i.file).sort();
const offFiles = (res) => (res.entries || []).filter((e) => e.reason === "no_approved_edit").map((e) => e.path).sort();

function git(dir, args) {
  const r = spawnSync("git", args, {
    cwd: dir,
    encoding: "utf8",
    timeout: 30_000,
    env: { ...process.env, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: path.join(home, ".config"), GIT_CONFIG_NOSYSTEM: "1" },
  });
  if (r.status !== 0) throw new Error("git " + args.join(" ") + " failed: " + (r.stderr || r.error?.message || r.signal));
  return (r.stdout || "").trim();
}

function offProject(targets, bodyLines, { projectJson = null, extraFiles = {} } = {}) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "anchor-only-off-")));
  dirs.push(dir);
  put(dir, ".gitignore", ".rks/\n.routekit/hooks.bak/\n");
  put(dir, ".routekit/hooks/write/w.mjs", "export default {};\n");
  put(dir, ".routekit/hooks/read/r.mjs", "export default {};\n");
  put(dir, ".routekit/hooks/system/s.mjs", "export default {};\n");
  put(dir, ".routekit/hooks-manifest.json", JSON.stringify({ hooks: [{ name: "w", tier: "write" }, { name: "r", tier: "read" }, { name: "s", tier: "system" }] }));
  if (projectJson) put(dir, ".rks/project.json", JSON.stringify(projectJson));
  writeFixtureFiles(dir);
  Object.entries(extraFiles).forEach(([rel, body]) => put(dir, rel, body));
  writeNote(dir, targets, bodyLines);
  git(dir, ["init", "-q", "-b", "staging"]);
  git(dir, ["config", "user.email", "fixture@example.com"]);
  git(dir, ["config", "user.name", "Fixture"]);
  git(dir, ["config", "commit.gpgsign", "false"]);
  git(dir, ["config", "core.hooksPath", ".git/hooks"]);
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "-m", "baseline"]);
  return dir;
}

async function open(dir, options) {
  const prev = process.env.ROUTEKIT_PROJECT_ROOT;
  process.env.ROUTEKIT_PROJECT_ROOT = dir;
  try {
    return await guardrailsOff(dir, "t", "all", STORY, "test-project", options);
  } finally {
    setEnv("ROUTEKIT_PROJECT_ROOT", prev);
  }
}

function offRailLeases(dir) {
  const leaseDir = path.join(dir, ".rks", "session", "lease");
  if (!fs.existsSync(leaseDir)) return [];
  return fs.readdirSync(leaseDir).filter((n) => n.endsWith(".json")).filter((n) => {
    try {
      return JSON.parse(fs.readFileSync(path.join(leaseDir, n), "utf8"))?.offRail === true;
    } catch {
      return true;
    }
  });
}

function leaseRecordNames(dir) {
  const leaseDir = path.join(dir, ".rks", "session", "lease");
  if (!fs.existsSync(leaseDir)) return [];
  return fs.readdirSync(leaseDir).filter((n) => n.endsWith(".json") && !n.startsWith("."));
}

// The handler's loadContext needs .rks/project.json and a KG file in the fixture.
const HANDLER_FIXTURE = { projectJson: { id: PROJECT_ID }, extraFiles: { "routekit/kg.yaml": "nodes: []\n" } };

// The rks_guardrails_off handler on a fresh registry, with the REAL guardrailsOff and the REAL lease
// module. The handler converts the project lease before it calls guardrailsOff and rolls the
// conversion back when guardrailsOff refuses (handlers/governance.mjs). The call carries HANDLER_TOKEN, a live
// session of PROJECT_ID (a tokenless call is refused governor_token_required before any lease write), so the
// conversion creates an off-rail holder record keyed on that token under <dir>/.rks/session/lease, and the
// refusal path removes it again.
async function openViaHandler(dir) {
  const { createHandlerRegistry } = await import("../../packages/mcp-rks/src/server/handlers/registry.mjs");
  const { registerGovernanceHandlers } = await import("../../packages/mcp-rks/src/server/handlers/governance.mjs");
  // backlog.fix.guardrails-off-refuses-stale-server-tools: this registry-only setup may run before any server.mjs load, so
  // it records what the server.mjs on disk declares, as server.mjs does when it loads.
  const freshness = await import("../../packages/mcp-rks/src/shared/server-tool-freshness.mjs");
  freshness.recordLoadedToolNames(freshness.toolNamesFromServerSource(fs.readFileSync(freshness.SERVER_SOURCE_PATH, "utf8")));
  const tok = await import("../../packages/mcp-rks/src/shared/governor-token.mjs");
  const registry = createHandlerRegistry();
  const pass = z.object({}).passthrough();
  registerGovernanceHandlers(registry, {
    guardrailsOffSchema: pass, guardrailsOnSchema: pass, guardrailsAbortSchema: pass, guardrailsStatusSchema: pass,
    phaseRepairSchema: pass, archVerdictSchema: pass, governorInitSchema: pass, governorEndSchema: pass,
    guardrailsReviewPreviewSchema: pass, testBlockCheckSchema: pass,
  }, {
    getDendronContext: () => null, assertNotesDir: () => {}, notePathFromFilename: () => null, commitDendronWriteResult: () => null,
    reconcileActiveScopeOnInit: () => ({ removed: false, reason: "anchor-only-test" }),
  });
  const prevRoot = process.env.ROUTEKIT_PROJECT_ROOT;
  const prevSessionRoot = tok.getSessionProjectRoot();
  process.env.ROUTEKIT_PROJECT_ROOT = dir;
  tok.setProjectRoot(dir);
  try {
    const res = await registry.lookupHandler("rks_guardrails_off")(
      { projectId: PROJECT_ID, reason: "t", problemId: STORY },
      Object.freeze({ tool: "rks_guardrails_off", args: {}, activeToken: undefined, governorToken: HANDLER_TOKEN, clientName: null }),
    );
    return JSON.parse(res?.content?.[0]?.text ?? "{}");
  } finally {
    tok.setProjectRoot(prevSessionRoot);
    setEnv("ROUTEKIT_PROJECT_ROOT", prevRoot);
  }
}

async function withClient(fn) {
  const { createServer } = await import("../../packages/mcp-rks/src/server.mjs");
  const server = createServer();
  const client = new Client({ name: "test", version: "0.0.0" }, { capabilities: {} });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(st), client.connect(ct)]);
  try {
    return await fn(client);
  } finally {
    await client.close();
  }
}

// backlog.fix.test-suite-takes-real-governor-tokens: each call carries a real session issued in this
// process by createSession (open flow for rks_arch_verdict; qa flow at researching for
// rks_test_block_check, which qa init does not admit) and runs with the token gate armed
// (NODE_ENV=production, RKS_TEST_MODE and RKS_SKIP_PREFLIGHT cleared) under a temp HOME (HOME,
// USERPROFILE and XDG_CONFIG_HOME) and a temp project registry (the VITEST-only RKS_REGISTRY_PATH
// seam), never the live projects/index.jsonl; the env is restored, the temp directory removed and the
// session ended after it.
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
    for (const k of ARMED_GATE_KEYS) setEnv(k, prev[k]);
    fs.rmSync(gateHome, { recursive: true, force: true });
  }
}

const callTool = (name, args) =>
  withClient(async (client) => {
    const { createSession, getSession, endSession } = await import("../../packages/mcp-rks/src/shared/governor-token.mjs");
    const { token } =
      name === "rks_test_block_check"
        ? createSession({ projectId: PROJECT_ID, flowType: "qa" })
        : createSession({ projectId: PROJECT_ID, flowType: "open" });
    if (name === "rks_test_block_check") getSession(token).state = "researching";
    try {
      const r = await withArmedGate(() => client.callTool({ name, arguments: { ...args, _governorToken: token } }));
      return JSON.parse(r?.content?.[0]?.text ?? "{}");
    } finally {
      endSession(token);
    }
  });
const liveDescription = (name) => withClient(async (client) => ((await client.listTools()).tools.find((t) => t.name === name) || {}).description);
const verdict = () => callTool("rks_arch_verdict", { projectId: PROJECT_ID, storyId: STORY, findings: [], skipCommit: true });
const blockCheck = () => callTool("rks_test_block_check", { projectId: PROJECT_ID, storyId: STORY });
const planReady = () => runPlanReadyTool({ projectRoot: root, problemId: STORY, projectId: PROJECT_ID });

async function allGates(targets, bodyLines) {
  writeNote(root, targets, bodyLines, { phase: "ready" });
  const pr = await planReady();
  const tb = await blockCheck();
  writeNote(root, targets, bodyLines, { phase: "ready" });
  const av = await verdict();
  const off = await open(offProject(targets, bodyLines));
  return {
    planReady: files(pr.issues),
    archVerdict: files(av.gateIssues),
    blockCheck: files(tb.gateIssues),
    guardrailsOff: offFiles(off),
    offReason: off.reason,
    verdict: av.verdict,
  };
}

function mdSection(src, heading) {
  const lines = src.split("\n");
  const start = lines.indexOf(heading);
  const end = lines.findIndex((l, k) => k > start && l.startsWith("## "));
  return start < 0 ? "" : lines.slice(start, end < 0 ? undefined : end).join("\n");
}

beforeAll(() => {
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "anchor-only-home-")));
  fs.mkdirSync(path.join(home, ".config"), { recursive: true });
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.XDG_CONFIG_HOME = path.join(home, ".config");
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "anchor-only-root-")));
  writeFixtureFiles(root);
  put(root, ".rks/project.json", JSON.stringify({ id: PROJECT_ID }));
  fs.mkdirSync(path.join(root, "notes"), { recursive: true });
  process.env.ROUTEKIT_PROJECT_ROOT = root;
  process.env.ROUTEKIT_PROJECT_ID = PROJECT_ID;
  delete process.env.DENDRON_VAULT_PATH;
  delete process.env.ROUTEKIT_NOTES_DIR;
});

afterAll(() => {
  SAVED_ENV.forEach((k) => setEnv(k, prevEnv[k]));
  [root, home, ...dirs].filter(Boolean).forEach((d) => fs.rmSync(d, { recursive: true, force: true }));
});

describe("anchor_only_edit_target — rks_plan_ready", () => {
  it("AC0a an anchor-only existing edit target is a blocking issue naming the story, the target and the anchor, and anchor_only_target stays a warning", async () => {
    writeNote(root, [edit(A)], section(A, anchor("alpha")));
    const res = await planReady();
    const issues = (res.issues || []).filter((i) => i.check === CHECK);
    expect(res.ready).toBe(false);
    expect(issues.map((i) => i.file)).toEqual([A]);
    expect(issues[0].message).toContain(STORY);
    expect(issues[0].message).toContain(A);
    expect(issues[0].message).toContain(JSON.stringify("alpha"));
    expect((res.warnings || []).filter((w) => w.check === "anchor_only_target").map((w) => w.file)).toEqual([A]);
    expect((res.issues || []).some((i) => i.check === "anchor_only_target")).toBe(false);
    // Amendment 4 (D3): a leading "./" on the heading or on the targetFiles path still reports A, and the message
    // still names the anchor block's first SEARCH line. Values are collected, then asserted after the loop.
    const dotSlashCases = [
      { targets: [edit(A)], body: section("./" + A, anchor("alpha")) },
      { targets: [edit("./" + A)], body: section(A, anchor("alpha")) },
    ];
    const dotSlash = [];
    for (const c of dotSlashCases) {
      writeNote(root, c.targets, c.body);
      const r = await planReady();
      const own = (r.issues || []).filter((i) => i.check === CHECK);
      dotSlash.push({
        ready: r.ready,
        files: own.map((i) => i.file),
        namesStory: own.length === 1 && own[0].message.includes(STORY),
        namesAnchor: own.length === 1 && own[0].message.includes(JSON.stringify("alpha")),
      });
    }
    expect(dotSlash).toHaveLength(2);
    expect(dotSlash).toEqual(dotSlashCases.map(() => ({ ready: false, files: [A], namesStory: true, namesAnchor: true })));
  }, TIMEOUT);
});

describe("anchor_only_edit_target — rks_arch_verdict and rks_test_block_check", () => {
  it("AC0b ARCH returns needs-revision with the gate issue at round 1 and at the cap, never in the ledger, and the phase stays ready", async () => {
    const capRound = ['arch_round: "' + (ARCH_MAX_ROUNDS - 1) + '"'];
    writeNote(root, [edit(A)], section(A, anchor("alpha")), { phase: "ready" });
    const first = await verdict();
    const firstFm = readFm();
    writeNote(root, [edit(A)], section(A, anchor("alpha")), { phase: "ready", extraFm: capRound });
    const capped = await verdict();
    const cappedFm = readFm();
    // Positive control: the same story with a real change is approved at the same round.
    writeNote(root, [edit(A)], section(A, change("alpha", "alpha 2")), { phase: "ready", extraFm: capRound });
    const control = await verdict();
    const firstEntries = (first.gateIssues || []).filter((g) => g.check === CHECK);
    const cappedEntries = (capped.gateIssues || []).filter((g) => g.check === CHECK);
    expect(control.verdict).toBe("approved");
    expect([first.verdict, capped.verdict]).toEqual(["needs-revision", "needs-revision"]);
    expect(firstEntries.map((g) => g.file)).toEqual([A]);
    expect(cappedEntries.map((g) => g.file)).toEqual([A]);
    expect(Object.keys(firstEntries[0] || {}).sort()).toEqual(["check", "file", "suggestion"]);
    // findings: [] and an empty ledger, so every counted finding is a gate issue.
    expect(first.findingsCount).toBe((first.gateIssues || []).length);
    expect(capped.findingsCount).toBe((capped.gateIssues || []).length);
    expect([firstFm.arch_ledger ?? [], firstFm.arch_deferred ?? [], cappedFm.arch_ledger ?? [], cappedFm.arch_deferred ?? []]).toEqual([[], [], [], []]);
    expect([firstFm.phase, cappedFm.phase]).toEqual(["ready", "ready"]);
  }, TIMEOUT);

  it("AC0c rks_test_block_check reports the same anchor_only_edit_target entries in gateIssues and issues", async () => {
    writeNote(root, [edit(A)], section(A, anchor("alpha")), { phase: "ready" });
    const res = await blockCheck();
    expect(res.ok).toBe(true);
    expect(files(res.gateIssues)).toEqual([A]);
    expect(files(res.issues)).toEqual([A]);
  }, TIMEOUT);
});

describe("anchor_only_edit_target — one answer at every gate", () => {
  it("AC0d the four gates name the same anchor_only_edit_target files, plan_ready, ARCH and test-block-check name A and G as anchored_location_unedited, and a directory target is reported at three gates and refused as invalid_scope at open", async () => {
    const mixed = await allGates(MIXED_TARGETS, MIXED_BODY);
    const dirTarget = await allGates([edit(DIR)], []);
    // backlog.fix.identity-anchor-gate-verdicts-disagree: A (an unmarked identity-only block) and G (an identity
    // block beside a change that does not overlap it) are also anchored_location_unedited; M is refine-marked and
    // exempt from that check, and B and E carry no identity block.
    const ALU = "anchored_location_unedited";
    const ALU_EXPECTED = [A, G].sort();
    const alu = (list) => (list || []).filter((i) => i.check === ALU).map((i) => i.file).sort();
    writeNote(root, MIXED_TARGETS, MIXED_BODY, { phase: "ready" });
    const pr = await planReady();
    const tb = await blockCheck();
    writeNote(root, MIXED_TARGETS, MIXED_BODY, { phase: "ready" });
    const av = await verdict();
    expect(mixed).toMatchObject({ planReady: MIXED_EXPECTED, archVerdict: MIXED_EXPECTED, blockCheck: MIXED_EXPECTED, guardrailsOff: MIXED_EXPECTED, offReason: CHECK, verdict: "needs-revision" });
    expect(dirTarget).toMatchObject({ planReady: [DIR], archVerdict: [DIR], blockCheck: [DIR], offReason: "invalid_scope" });
    expect({ planReady: alu(pr.issues), archVerdict: alu(av.gateIssues), blockCheck: alu(tb.gateIssues), blockCheckIssues: alu(tb.issues) })
      .toEqual({ planReady: ALU_EXPECTED, archVerdict: ALU_EXPECTED, blockCheck: ALU_EXPECTED, blockCheckIssues: ALU_EXPECTED });
    expect(av.verdict).toBe("needs-revision");
  }, TIMEOUT);

  it("AC0e the refine-anchor marker exempts no target", async () => {
    const res = await allGates([edit(M)], [REFINE_ANCHOR_MARKER, ...section(M, anchor("alpha"))]);
    expect(res).toMatchObject({ planReady: [M], archVerdict: [M], blockCheck: [M], guardrailsOff: [M], offReason: CHECK });
  }, TIMEOUT);

  it("AC0f a SEARCH with no REPLACE and a target with no block are reported at every gate", async () => {
    const res = await allGates([edit(C), edit(E)], section(E, searchOnly("alpha")));
    const both = [C, E].sort();
    expect(res).toMatchObject({ planReady: both, archVerdict: both, blockCheck: both, guardrailsOff: both, offReason: CHECK });
  }, TIMEOUT);

  it("AC0g an anchor beside a real change is not reported as anchor_only_edit_target at any gate, and plan_ready, ARCH and test-block-check report it as anchored_location_unedited", async () => {
    // backlog.fix.identity-anchor-gate-verdicts-disagree: the change block inherits label G through the run rule
    // and does not overlap the "alpha" anchor, so the anchor is the residue shape that story refuses.
    const ALU = "anchored_location_unedited";
    const body = section(G, anchor("alpha"), change("charlie", "charlie 2"));
    const res = await allGates([edit(G)], body);
    writeNote(root, [edit(G)], body, { phase: "ready" });
    const pr = await planReady();
    const tb = await blockCheck();
    writeNote(root, [edit(G)], body, { phase: "ready" });
    const av = await verdict();
    const alu = (list) => (list || []).filter((i) => i.check === ALU).map((i) => i.file).sort();
    expect(res).toMatchObject({ planReady: [], archVerdict: [], blockCheck: [], guardrailsOff: [] });
    expect(res.offReason).not.toBe(CHECK);
    expect({ planReady: alu(pr.issues), archVerdict: alu(av.gateIssues), blockCheck: alu(tb.gateIssues), blockCheckIssues: alu(tb.issues) })
      .toEqual({ planReady: [G], archVerdict: [G], blockCheck: [G], blockCheckIssues: [G] });
    expect(pr.ready).toBe(false);
    expect(av.verdict).toBe("needs-revision");
  }, TIMEOUT);
});

describe("anchor_only_edit_target — rks_guardrails_off", () => {
  it("AC1 refuses an anchor-only target before any hook move or scope file, and the handler rolls back its off-rail lease", async () => {
    const dir = offProject([edit(A)], section(A, anchor("alpha")));
    const res = await open(dir);
    const handlerDir = offProject([edit(A)], section(A, anchor("alpha")), HANDLER_FIXTURE);
    const handlerRes = await openViaHandler(handlerDir);
    // Positive control: the same handler opens a real-change story and leaves its off-rail lease record,
    // so the empty lease directory after the refusal is an observed rollback, not a blind read.
    const controlDir = offProject([edit(A)], section(A, change("alpha", "alpha 2")), HANDLER_FIXTURE);
    const controlRes = await openViaHandler(controlDir);
    expect(res).toMatchObject({ ok: false, blocked: true, reason: CHECK });
    expect(res.entries).toEqual([{ path: A, reason: "no_approved_edit" }]);
    expect(res.message).toContain(STORY);
    expect(fs.existsSync(path.join(dir, ".routekit/hooks/write/w.mjs"))).toBe(true);
    expect(fs.existsSync(path.join(dir, ".routekit/hooks.bak"))).toBe(false);
    expect(fs.existsSync(path.join(dir, ".rks/active-scope.json"))).toBe(false);
    expect(handlerRes).toMatchObject({ ok: false, blocked: true, reason: CHECK });
    expect(handlerRes.entries).toEqual([{ path: A, reason: "no_approved_edit" }]);
    expect(handlerRes.leaseRollback).toBeUndefined();
    expect(leaseRecordNames(handlerDir)).toEqual([]);
    expect(fs.existsSync(path.join(handlerDir, ".routekit/hooks/write/w.mjs"))).toBe(true);
    expect(fs.existsSync(path.join(handlerDir, ".rks/active-scope.json"))).toBe(false);
    expect(controlRes.ok).toBe(true);
    expect(offRailLeases(controlDir)).toHaveLength(1);
  }, TIMEOUT);

  it("AC1 a story the guard check or the no-targetFiles backstop refuses keeps that reason", async () => {
    const extraFiles = { [GUARD_FILE]: GUARD_LINE + "\n" };
    // offRail roots admit the guard file, so path admission (which runs before the guard check) does
    // not refuse it as non_core_work and the row reaches the guard check it tests.
    const projectJson = { offRail: { enabled: true, roots: ["packages/*", ".claude/*"] } };
    const cases = [
      { name: "guard file", targets: [edit(GUARD_FILE)], withChange: section(GUARD_FILE, change(GUARD_LINE, '{"alpha": 2}')), anchorOnly: section(GUARD_FILE, anchor(GUARD_LINE)) },
      { name: "no targetFiles", targets: [], withChange: section(A, change("alpha", "alpha 2")), anchorOnly: section(A, anchor("alpha")) },
    ];
    const seen = [];
    for (const c of cases) {
      const changeRes = await open(offProject(c.targets, c.withChange, { extraFiles, projectJson }));
      const anchorRes = await open(offProject(c.targets, c.anchorOnly, { extraFiles, projectJson }));
      seen.push({ name: c.name, change: changeRes.reason, anchor: anchorRes.reason });
    }
    expect(seen).toHaveLength(cases.length);
    expect(seen.map((s) => s.anchor)).toEqual(seen.map((s) => s.change));
    expect(seen.filter((s) => typeof s.change !== "string" || s.change === CHECK)).toEqual([]);
    expect(seen[0].change).toMatch(/^guard_/);
  }, TIMEOUT);

  it("AC2 refuses an existing edit target with no block", async () => {
    const res = await open(offProject([edit(C)], ["### " + C, "", "Prose only, no block.", ""]));
    expect(res).toMatchObject({ ok: false, blocked: true, reason: CHECK });
    expect(res.entries).toEqual([{ path: C, reason: "no_approved_edit" }]);
  }, TIMEOUT);

  it("AC3 opens a story whose every existing edit target carries a real change", async () => {
    const dir = offProject([edit(A), edit(B)], [...section(A, change("alpha", "alpha 2")), ...section(B, change("charlie", "charlie 2"))]);
    const res = await open(dir);
    expect(res.reason).not.toBe(CHECK);
    expect(res.ok).toBe(true);
    expect(fs.existsSync(path.join(dir, ".rks/active-scope.json"))).toBe(true);
  }, TIMEOUT);

  it("AC4 create, delete and missing edit targets produce no entry", async () => {
    const targets = [edit(B), { path: NEW, op: "create" }, { path: DEL, op: "delete" }, edit(MISSING)];
    const body = [...section(B, change("charlie", "charlie 2")), ...createSection(NEW)];
    writeNote(root, targets, body);
    const pr = await planReady();
    const res = await open(offProject(targets, body));
    expect(files(pr.issues)).toEqual([]);
    expect(res.reason).not.toBe(CHECK);
    expect(offFiles(res)).toEqual([]);
  }, TIMEOUT);

  it("AC5 only the anchor-only target is named when another target carries a real change", async () => {
    const targets = [edit(A), edit(B)];
    const body = [...section(A, anchor("alpha")), ...section(B, change("charlie", "charlie 2"))];
    writeNote(root, targets, body);
    const pr = await planReady();
    const res = await open(offProject(targets, body));
    expect(files(pr.issues)).toEqual([A]);
    expect(res).toMatchObject({ ok: false, reason: CHECK });
    expect(res.entries).toEqual([{ path: A, reason: "no_approved_edit" }]);
  }, TIMEOUT);

  it("AC6 fails closed with story_note_unreadable and edit_blocks_unreadable", async () => {
    const targets = [edit(A)];
    const body = section(A, anchor("alpha"));
    const [measureDir, noteDir, editDir] = [offProject(targets, body), offProject(targets, body), offProject(targets, body)];
    const reset = () => Object.assign(fault, { counting: false, noteCalls: 0, failNoteAt: 0, editCalls: 0, failEditAt: 0 });
    let measured;
    let noteFail;
    let editFail;
    let counts = { notes: 0, edits: 0 };
    try {
      reset();
      fault.counting = true;
      measured = await open(measureDir);
      counts = { notes: fault.noteCalls, edits: fault.editCalls };
      reset();
      Object.assign(fault, { counting: true, failNoteAt: counts.notes });
      noteFail = await open(noteDir);
      reset();
      Object.assign(fault, { counting: true, failEditAt: counts.edits });
      editFail = await open(editDir);
    } finally {
      reset();
    }
    expect(measured.reason).toBe(CHECK);
    expect(measured.message).toContain("approves no change to " + A);
    expect(counts.notes).toBeGreaterThan(0);
    expect(counts.edits).toBeGreaterThan(0);
    expect(noteFail).toMatchObject({ ok: false, blocked: true, reason: CHECK });
    expect(noteFail.entries).toHaveLength(1);
    expect(noteFail.entries[0]).toMatchObject({ path: null, reason: "story_note_unreadable" });
    expect(editFail).toMatchObject({ ok: false, blocked: true, reason: CHECK });
    expect(editFail.entries).toHaveLength(1);
    expect(editFail.entries[0]).toMatchObject({ path: null, reason: "edit_blocks_unreadable" });
    expect(noteFail.message).toContain("the story note could not be read or parsed");
    expect(editFail.message).toContain("SEARCH/REPLACE blocks could not be parsed");
    expect([noteFail.message, editFail.message].filter((m) => String(m).includes("approves no change"))).toEqual([]);
    expect([noteDir, editDir].map((d) => fs.existsSync(path.join(d, ".rks/active-scope.json")))).toEqual([false, false]);
  }, TIMEOUT);

  it("AC7 no option, environment variable or project.json key skips the check", async () => {
    const body = section(A, anchor("alpha"));
    const variants = [
      { name: "no override" },
      { name: "options", options: { force: true, skipAnchorCheck: true, allowAnchorOnly: true, skipChecks: true } },
      { name: "environment", env: { RKS_TEST_MODE: "1", RKS_SKIP_PREFLIGHT: "1", RKS_SKIP_ANCHOR_ONLY_CHECK: "1", RKS_GUARDRAILS_FORCE: "1" } },
      { name: "project.json", projectJson: { offRail: { enabled: true, roots: ["packages/*"] }, anchorOnlyEditTarget: false, skipAnchorOnlyCheck: true } },
    ];
    const outcomes = [];
    for (const v of variants) {
      const dir = offProject([edit(A)], body, { projectJson: v.projectJson || null });
      const saved = Object.keys(v.env || {}).map((k) => [k, process.env[k]]);
      Object.entries(v.env || {}).forEach(([k, val]) => setEnv(k, val));
      try {
        const res = await open(dir, v.options);
        outcomes.push({ name: v.name, reason: res.reason, entries: res.entries });
      } finally {
        saved.forEach(([k, val]) => setEnv(k, val));
      }
    }
    expect(outcomes).toHaveLength(variants.length);
    expect(outcomes).toEqual(variants.map((v) => ({ name: v.name, reason: CHECK, entries: [{ path: A, reason: "no_approved_edit" }] })));
  }, TIMEOUT);
});

describe("anchor_only_edit_target — sources, descriptions and prompts", () => {
  it("AC0h the descriptions and governance name anchor_only_edit_target, the projection occurs once and server.mjs imports the predicate", async () => {
    const gov = readRepo("packages/mcp-rks/src/server/handlers/governance.mjs");
    const server = readRepo("packages/mcp-rks/src/server.mjs");
    const gateAt = gov.indexOf("const readPlanReadyGate");
    const docStart = gov.lastIndexOf("/**", gateAt);
    const gateEnd = gov.indexOf("export { readPlanReadyGate }");
    expect(TOOL_DESCRIPTION).toContain(CHECK);
    expect(gateAt).toBeGreaterThan(-1);
    expect(docStart).toBeGreaterThan(-1);
    expect(gateEnd).toBeGreaterThan(gateAt);
    expect(gov.slice(docStart, gateEnd)).toContain(CHECK);
    expect(gov.split("({ check, file, suggestion }) => ({ check, file, suggestion })").length - 1).toBe(1);
    expect([TOOL_DESCRIPTION, gov].filter((s) => s.includes("only plan_ready check") || s.includes("Those two are the only"))).toEqual([]);
    expect(server).toMatch(/import \{[^}]*\bfindAnchorOnlyEditTargetIssues\b[^}]*\} from "\.\/server\/plan-ready\.mjs";/);
    expect(await liveDescription("rks_test_block_check")).toContain(CHECK);
  }, TIMEOUT);

  it("AC8 findAnchorOnlyEditTargets uses approvedEditBlocks and the issues predicate returns its verdict", () => {
    const src = readRepo("packages/mcp-rks/src/server/guardrails-audit.mjs");
    const fnStart = src.indexOf("export function findAnchorOnlyEditTargets(");
    const fn = src.slice(fnStart, src.indexOf("\n}\n", fnStart));
    const input = { frontmatter: { id: STORY, targetFiles: MIXED_TARGETS }, body: MIXED_BODY.join("\n"), projectRoot: root };
    const verdictPaths = findAnchorOnlyEditTargets(input).map((e) => e.path).sort();
    expect([typeof findAnchorOnlyEditTargets, typeof findAnchorOnlyEditTargetIssues]).toEqual(["function", "function"]);
    expect(src.split("\n").filter((l) => /^import\b.*\bextractExplicitEdits\b/.test(l))).toHaveLength(1);
    expect(fnStart).toBeGreaterThan(-1);
    expect(fn).toContain("approvedEditBlocks(");
    expect(fn).not.toContain("extractExplicitEdits(");
    expect(findAnchorOnlyEditTargetIssues(input).map((i) => i.file).sort()).toEqual(verdictPaths);
    expect(verdictPaths).toEqual(MIXED_EXPECTED);
  });

  it("AC9 governor-po.md requires the full approved change for every existing edit target", () => {
    const po = norm(readRepo(".rks/prompts/governor-po.md"));
    expect(po).toContain("**Every `op: 'edit'` target on an existing file carries its full approved change");
    expect(po).toContain("REPLACE differs from SEARCH");
    // backlog.fix.identity-anchor-gate-verdicts-disagree removed the ESCAPE HATCH; the rule names what does not exempt a target.
    expect(po).toContain("No marker, label or `desc`");
    expect(po).not.toContain("ESCAPE HATCH");
    expect(po).toContain(CHECK);
  });

  it("AC10 governor-qa.md step 5b requires a real block for every existing edit target", () => {
    const qa = norm(readRepo(".rks/prompts/governor-qa.md"));
    expect(qa).toContain("Every `op: 'edit'` target on an existing file, including each test file you fold in, must carry its approved change");
    expect(qa).toContain("For any other target without such a block, return `failed` naming the target");
  });

  it("AC11 governor-arch.md Item 4 blocks an anchor-only target and the checklist keeps 11 items", () => {
    const arch = readRepo(".rks/prompts/governor-arch.md");
    const qaRaw = readRepo(".rks/prompts/governor-qa.md");
    const lines = arch.split("\n");
    const items = lines.map((l) => /^\s*\*\*Item (\d+)/.exec(l)).filter(Boolean).map((m) => Number(m[1]));
    const i4 = lines.findIndex((l) => /^\s*\*\*Item 4\b/.test(l));
    const i5 = lines.findIndex((l) => /^\s*\*\*Item 5\b/.test(l));
    const item4 = norm(lines.slice(i4, i5).join("\n"));
    const capAt = arch.indexOf("regardless of residue");
    const capPara = arch.slice(capAt, arch.indexOf("\n\n", capAt));
    const b4Line = qaRaw.split("\n").find((l) => l.includes("It runs, read-only, the plan_ready checks")) || "";
    expect(items).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
    expect(i4).toBeGreaterThan(-1);
    expect(i5).toBeGreaterThan(i4);
    expect(item4).toContain(CHECK);
    expect(item4).toContain("is a blocking finding under this item");
    expect(item4).toContain("Do NOT clear this finding");
    expect(capAt).toBeGreaterThan(-1);
    expect(capPara).toContain(CHECK);
    expect(mdSection(arch, "## Graceful Degradation")).toContain(CHECK);
    expect(mdSection(arch, "## Rules")).toContain(CHECK);
    expect(arch).not.toContain(AT + "SEARCH");
    expect(arch).not.toContain("no_search_pattern_for_modify");
    expect(b4Line).toContain(CHECK);
    expect(qaRaw).not.toContain("no_search_pattern_for_modify");
  });

  it("AC12 CLAUDE.md lists the anchor_only_edit_target gate response", () => {
    const lines = readRepo("CLAUDE.md").split("\n");
    const gateStart = lines.findIndex((l) => l.startsWith("**`rks_guardrails_off` gate responses**"));
    const gateEnd = lines.findIndex((l, k) => k > gateStart && l.startsWith("## "));
    const at = lines.findIndex((l) => l.startsWith("- `reason: 'anchor_only_edit_target'` — "));
    const entry = norm(lines[at] || "");
    expect(gateStart).toBeGreaterThan(-1);
    expect(at).toBeGreaterThan(gateStart);
    expect(at).toBeLessThan(gateEnd);
    expect(entry).toContain("Send the story back through PO");
    expect(entry).toContain("then `/qa` and `/arch`, then retry");
    expect(entry).toContain("never write the change yourself to get past it");
  });

  it("AC12b the Cursor render carries the same gate response and equals a fresh render of CLAUDE.md", () => {
    const claude = readRepo("CLAUDE.md");
    const mdc = readRepo(".cursor/rules/rks-shell-dispatcher.mdc");
    const bullet = claude.split("\n").find((l) => l.startsWith("- `reason: 'anchor_only_edit_target'` — ")) || "";
    expect(bullet).not.toBe("");
    expect(mdc.split("\n")).toContain(bullet);
    expect(mdc).toBe(renderShellCursorRule(claude));
    // The read-only form of node scripts/sync-cursor-rules.mjs --check: "unchanged" is what makes it exit 0.
    expect(syncShellCursorRule({ repoRoot: REPO, check: true }).status).toBe("unchanged");
  });

  it("AC13 governor-qa.md step b4 says what an empty gateIssues means and how to handle the entry", () => {
    const raw = readRepo(".rks/prompts/governor-qa.md");
    const qa = norm(raw);
    expect(raw).not.toContain("says nothing about edit targets");
    expect(raw).not.toContain("says nothing about any other edit-target check");
    expect(qa).toContain("An empty `gateIssues` means only that none of the checks it runs found an issue");
    expect(qa).toContain("Handle an `anchor_only_edit_target` entry as step 5b says");
  });

  it("AC14 the golden descriptions match the live surface and name anchor_only_edit_target", async () => {
    const golden = JSON.parse(readRepo("tests/integration/fixtures/mcp-surface.golden.json"));
    const desc = (name) => (golden.tools.find((t) => t.name === name) || {}).description;
    const live = await liveDescription("rks_test_block_check");
    expect(desc("rks_arch_verdict")).toBe(TOOL_DESCRIPTION);
    expect(desc("rks_test_block_check")).toBe(live);
    expect(desc("rks_arch_verdict")).toContain(CHECK);
    expect(desc("rks_test_block_check")).toContain(CHECK);
  }, TIMEOUT);
});
