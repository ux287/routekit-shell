// backlog.fix.unobservable-test-file-refused-before-build: AC6-AC11 and AC13. guardrailsOff, runPlanReadyTool and
// readPlanReadyGate are called directly (no protected tool handler, so no governor token is involved) on temp
// fixture roots with a sandboxed HOME; the tool descriptions are read with listTools on an in-memory server. The
// only repo files read are checked-in sources: CLAUDE.md, the Cursor render, the QA and ARCH prompts, governance.mjs,
// server.mjs and the golden surface fixture. No .rks state, .env, .mcp.json or user config is read.
import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { renderShellCursorRule, syncShellCursorRule } from "../../scripts/sync-cursor-rules.mjs";

// Counting faults (the anchor-only-edit-target-gates.test.mjs technique): a run with counting on measures how
// many story-note parses guardrailsOff makes on a story this check refuses (the check's own read is the last);
// a second run on a fixture of the same shape then fails exactly that parse.
const fault = vi.hoisted(() => ({ counting: false, noteCalls: 0, failNoteAt: 0 }));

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

const { parseFrontmatter } = await import("../../packages/mcp-rks/src/dendron.mjs");
const { guardrailsOff, findUnobservableTestFiles } = await import("../../packages/mcp-rks/src/server/guardrails-audit.mjs");
const { runPlanReadyTool, findTestFileUnobservableIssues } = await import("../../packages/mcp-rks/src/server/plan-ready.mjs");
const { readPlanReadyGate } = await import("../../packages/mcp-rks/src/server/handlers/governance.mjs");
const { TOOL_DESCRIPTION } = await import("../../packages/mcp-rks/src/workflow/arch-verdict.mjs");

const STORY = "backlog.fix.fixture-unobservable-test-file";
const TIMEOUT = 120_000;
const AT = "@" + "@";
const A = "packages/app/src/a.mjs";
const FILE_BODY = "alpha\nbravo\n";
const OBSERVED = "tests/unit/a.test.mjs";
const UNOBSERVED = "packages/app/__tests__/a.spec.mjs";
const HELPER = "tests/unit/helper.mjs";
const PROJECT_ID = "unobservable-fixture";
const CHECK = "test_file_unobservable";
const BULLET_PREFIX = "- `reason: 'test_file_unobservable'` — ";
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const readRepo = (rel) => fs.readFileSync(path.join(REPO, rel), "utf8");
const norm = (s) => String(s).replace(/\s+/g, " ");
const SAVED_ENV = ["HOME", "USERPROFILE", "XDG_CONFIG_HOME", "ROUTEKIT_PROJECT_ROOT", "ROUTEKIT_PROJECT_ID", "DENDRON_VAULT_PATH", "ROUTEKIT_NOTES_DIR"];
const prevEnv = Object.fromEntries(SAVED_ENV.map((k) => [k, process.env[k]]));
let home;
const dirs = [];

function setEnv(key, value) {
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

function put(dir, rel, body) {
  const abs = path.join(dir, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, body);
}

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

const changeSection = ["### " + A, "", AT + "SEARCH", "alpha", AT + "REPLACE", "alpha 2", AT + "END", ""];
const anchorSection = ["### " + A, "", AT + "SEARCH", "alpha", AT + "REPLACE", "alpha", AT + "END", ""];

function noteText(testFiles, bodyLines, phase = "arch-approved") {
  const fm = [
    "---",
    "id: " + JSON.stringify(STORY),
    "title: \"Fixture\"",
    "created: 1",
    "updated: 2",
    "phase: " + JSON.stringify(phase),
    "testExempt: true",
    "targetFiles:",
    "  - " + JSON.stringify({ path: A, op: "edit" }),
  ];
  if (typeof testFiles === "string") fm.push("testFiles: " + JSON.stringify(testFiles));
  else if (testFiles !== null) fm.push("testFiles:", ...testFiles.map((f) => "  - " + JSON.stringify(f)));
  fm.push("---");
  return [...fm, "", "## Problem", "", "Fixture.", "", ...bodyLines].join("\n") + "\n";
}

function offProject(testFiles, bodyLines, { mock = true } = {}) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "unobservable-off-")));
  dirs.push(dir);
  put(dir, ".gitignore", ".rks/\n.routekit/hooks.bak/\n");
  put(dir, ".routekit/hooks/write/w.mjs", "export default {};\n");
  put(dir, ".routekit/hooks/read/r.mjs", "export default {};\n");
  put(dir, ".routekit/hooks/system/s.mjs", "export default {};\n");
  put(dir, ".routekit/hooks-manifest.json", JSON.stringify({ hooks: [{ name: "w", tier: "write" }, { name: "r", tier: "read" }, { name: "s", tier: "system" }] }));
  if (mock) put(dir, "vitest.config.mock.mjs", "export default {};\n");
  put(dir, A, FILE_BODY);
  put(dir, OBSERVED, "export {};\n");
  put(dir, "notes/" + STORY + ".md", noteText(testFiles, bodyLines));
  git(dir, ["init", "-q", "-b", "staging"]);
  git(dir, ["config", "user.email", "fixture@example.com"]);
  git(dir, ["config", "user.name", "Fixture"]);
  git(dir, ["config", "commit.gpgsign", "false"]);
  git(dir, ["config", "core.hooksPath", ".git/hooks"]);
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "-m", "baseline"]);
  return dir;
}

async function open(dir) {
  const prev = process.env.ROUTEKIT_PROJECT_ROOT;
  process.env.ROUTEKIT_PROJECT_ROOT = dir;
  try {
    return await guardrailsOff(dir, "t", "all", STORY, "test-project", {});
  } finally {
    setEnv("ROUTEKIT_PROJECT_ROOT", prev);
  }
}

beforeAll(() => {
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "unobservable-home-")));
  fs.mkdirSync(path.join(home, ".config"), { recursive: true });
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.XDG_CONFIG_HOME = path.join(home, ".config");
  process.env.ROUTEKIT_PROJECT_ID = "unobservable-fixture";
  delete process.env.DENDRON_VAULT_PATH;
  delete process.env.ROUTEKIT_NOTES_DIR;
});

afterAll(() => {
  SAVED_ENV.forEach((k) => setEnv(k, prevEnv[k]));
  [home, ...dirs].filter(Boolean).forEach((d) => fs.rmSync(d, { recursive: true, force: true }));
});

describe("guardrailsOff test_file_unobservable refusal", () => {
  it("AC6 refuses unobservable testFiles in order before any hook move or scope file", async () => {
    const dir = offProject([OBSERVED, UNOBSERVED, HELPER], changeSection);
    const res = await open(dir);
    expect(res).toMatchObject({ ok: false, blocked: true, reason: "test_file_unobservable" });
    expect(res.entries).toEqual([
      { path: UNOBSERVED, reason: "outside_every_tier" },
      { path: HELPER, reason: "not_a_test_file" },
    ]);
    expect(res.message).toContain(UNOBSERVED);
    expect(res.message).toContain(HELPER);
    expect(res.message).toContain("full_suite_gate");
    expect(res.message).not.toContain(OBSERVED + " (");
    expect(fs.existsSync(path.join(dir, ".routekit/hooks/write/w.mjs"))).toBe(true);
    expect(fs.existsSync(path.join(dir, ".routekit/hooks.bak"))).toBe(false);
    expect(fs.existsSync(path.join(dir, ".rks/active-scope.json"))).toBe(false);
  }, TIMEOUT);

  it("AC7 the anchor-only refusal keeps its precedence", async () => {
    const res = await open(offProject([UNOBSERVED], anchorSection));
    expect(res).toMatchObject({ ok: false, blocked: true, reason: "anchor_only_edit_target" });
  }, TIMEOUT);

  it("AC8 a story with only observable testFiles or no testFiles field opens", async () => {
    const observedOnly = await open(offProject([OBSERVED], changeSection));
    const noTestFiles = await open(offProject(null, changeSection));
    expect([observedOnly, noTestFiles].map((r) => ({ ok: r.ok, reason: r.reason ?? null }))).toEqual([
      { ok: true, reason: null },
      { ok: true, reason: null },
    ]);
  }, TIMEOUT);

  it("AC9 fails closed on a testFiles that is not a list, on non-string or blank entries and on a note its own read cannot parse", async () => {
    const notList = await open(offProject(OBSERVED, changeSection));
    const notListNoMock = await open(offProject(OBSERVED, changeSection, { mock: false }));
    const badEntries = await open(offProject([OBSERVED, 42, "", "   "], changeSection));
    const badEntriesNoMock = await open(offProject([42, ""], changeSection, { mock: false }));
    const countDir = offProject([UNOBSERVED], changeSection);
    const failDir = offProject([UNOBSERVED], changeSection);
    fault.noteCalls = 0;
    fault.failNoteAt = 0;
    fault.counting = true;
    let counted;
    try {
      counted = await open(countDir);
    } finally {
      fault.counting = false;
    }
    const ownRead = fault.noteCalls;
    fault.noteCalls = 0;
    fault.failNoteAt = ownRead;
    fault.counting = true;
    let unreadable;
    try {
      unreadable = await open(failDir);
    } finally {
      fault.counting = false;
      fault.failNoteAt = 0;
    }
    const shape = (r) => ({ reason: r.reason, entries: (r.entries || []).map((e) => ({ path: e.path, reason: e.reason })) });
    expect([notList, notListNoMock].map(shape)).toEqual([
      { reason: CHECK, entries: [{ path: null, reason: "test_files_not_a_list" }] },
      { reason: CHECK, entries: [{ path: null, reason: "test_files_not_a_list" }] },
    ]);
    expect(notList.message).toContain("testFiles is not a list");
    expect(badEntries.entries).toEqual([
      { path: "42", reason: "invalid_path" },
      { path: "", reason: "invalid_path" },
      { path: "   ", reason: "invalid_path" },
    ]);
    expect(badEntriesNoMock.entries).toEqual([
      { path: "42", reason: "invalid_path" },
      { path: "", reason: "invalid_path" },
    ]);
    expect(counted.reason).toBe(CHECK);
    expect(ownRead).toBeGreaterThan(0);
    expect(unreadable).toMatchObject({ ok: false, blocked: true, reason: CHECK });
    expect(unreadable.entries).toHaveLength(1);
    expect(unreadable.entries[0]).toMatchObject({ path: null, reason: "test_files_unreadable" });
    expect(unreadable.message).toContain("could not be read or parsed");
    expect(unreadable.message).toContain("injected story note parse failure");
    expect([notList, notListNoMock, badEntries, badEntriesNoMock].map((r) => r.ok)).toEqual([false, false, false, false]);
    expect([countDir, failDir].map((d) => fs.existsSync(path.join(d, ".rks/active-scope.json")))).toEqual([false, false]);
  }, TIMEOUT);
});

function gateRoot() {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "unobservable-gate-")));
  dirs.push(dir);
  put(dir, ".rks/project.json", JSON.stringify({ id: PROJECT_ID }));
  put(dir, "vitest.config.mock.mjs", "export default {};\n");
  put(dir, A, FILE_BODY);
  put(dir, OBSERVED, "export {};\n");
  fs.mkdirSync(path.join(dir, "notes"), { recursive: true });
  return dir;
}

async function gatesFor(dir, testFiles) {
  const notePath = path.join(dir, "notes", STORY + ".md");
  put(dir, "notes/" + STORY + ".md", noteText(testFiles, changeSection, "ready"));
  const prev = process.env.ROUTEKIT_PROJECT_ROOT;
  process.env.ROUTEKIT_PROJECT_ROOT = dir;
  try {
    const pr = await runPlanReadyTool({ projectRoot: dir, problemId: STORY, projectId: PROJECT_ID });
    const gate = readPlanReadyGate({ projectRoot: dir, notePath });
    const fm = parseFrontmatter(fs.readFileSync(notePath, "utf8")).data;
    return {
      ready: pr.ready,
      planReady: (pr.issues || []).filter((i) => i.check === CHECK),
      gate: (gate.gateIssues || []).filter((i) => i.check === CHECK),
      predicate: findUnobservableTestFiles({ frontmatter: fm, projectRoot: dir }),
      issues: findTestFileUnobservableIssues({ frontmatter: fm, projectRoot: dir }),
    };
  } finally {
    setEnv("ROUTEKIT_PROJECT_ROOT", prev);
  }
}

async function liveDescription(name) {
  const { createServer } = await import("../../packages/mcp-rks/src/server.mjs");
  const server = createServer();
  const client = new Client({ name: "test", version: "0.0.0" }, { capabilities: {} });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(st), client.connect(ct)]);
  try {
    return ((await client.listTools()).tools.find((t) => t.name === name) || {}).description;
  } finally {
    await client.close();
  }
}

describe("test_file_unobservable at the plan-ready gate", () => {
  it("AC10 rks_plan_ready and readPlanReadyGate report every unobservable testFiles entry as a blocking issue", async () => {
    const dir = gateRoot();
    const mixed = await gatesFor(dir, [OBSERVED, UNOBSERVED, HELPER]);
    const notList = await gatesFor(dir, OBSERVED);
    const observedOnly = await gatesFor(dir, [OBSERVED]);
    const noField = await gatesFor(dir, null);
    expect(mixed.ready).toBe(false);
    expect(mixed.planReady.map((i) => i.file)).toEqual([UNOBSERVED, HELPER]);
    expect(mixed.planReady.map((i) => i.reason)).toEqual(["outside_every_tier", "not_a_test_file"]);
    expect(mixed.planReady.map((i) => [STORY, i.file, "full_suite_gate"].every((s) => i.message.includes(s)))).toEqual([true, true]);
    expect(mixed.gate).toEqual(mixed.planReady.map(({ check, file, suggestion }) => ({ check, file, suggestion })));
    expect(mixed.issues.map((i) => i.file)).toEqual(mixed.predicate.map((e) => e.path));
    expect(notList.ready).toBe(false);
    expect(notList.planReady.map((i) => [i.file, i.reason])).toEqual([["testFiles", "test_files_not_a_list"]]);
    expect(notList.gate.map((i) => i.file)).toEqual(["testFiles"]);
    expect([observedOnly, noField].map((r) => ({ planReady: r.planReady.length, gate: r.gate.length }))).toEqual([
      { planReady: 0, gate: 0 },
      { planReady: 0, gate: 0 },
    ]);
  }, TIMEOUT);
});

describe("test_file_unobservable sources, descriptions and CLAUDE.md", () => {
  it("AC11 the gate doc, both tool descriptions, the golden surface, server.mjs and the QA and ARCH prompts name test_file_unobservable", async () => {
    const gov = readRepo("packages/mcp-rks/src/server/handlers/governance.mjs");
    const server = readRepo("packages/mcp-rks/src/server.mjs");
    const gateAt = gov.indexOf("const readPlanReadyGate");
    const docStart = gov.lastIndexOf("/**", gateAt);
    const gateEnd = gov.indexOf("export { readPlanReadyGate }");
    const golden = JSON.parse(readRepo("tests/integration/fixtures/mcp-surface.golden.json"));
    const desc = (name) => (golden.tools.find((t) => t.name === name) || {}).description;
    const live = await liveDescription("rks_test_block_check");
    expect(gateAt).toBeGreaterThan(-1);
    expect(docStart).toBeGreaterThan(-1);
    expect(gateEnd).toBeGreaterThan(gateAt);
    expect(gov.slice(docStart, gateAt)).toContain(CHECK);
    expect(gov.slice(gateAt, gateEnd)).toContain("findTestFileUnobservableIssues(input)");
    expect(TOOL_DESCRIPTION).toContain(CHECK);
    expect(live).toContain(CHECK);
    expect(desc("rks_arch_verdict")).toBe(TOOL_DESCRIPTION);
    expect(desc("rks_test_block_check")).toBe(live);
    expect(server).toMatch(/import \{[^}]*\bfindTestFileUnobservableIssues\b[^}]*\} from "\.\/server\/plan-ready\.mjs";/);
    expect(norm(readRepo(".rks/prompts/governor-qa.md"))).toContain("a `test_file_unobservable` entry");
    expect(norm(readRepo(".rks/prompts/governor-arch.md"))).toContain("Plan-ready `test_file_unobservable` issues");
  }, TIMEOUT);

  it("AC13 CLAUDE.md routes the test_file_unobservable gate response and the Cursor render carries it", () => {
    const claude = readRepo("CLAUDE.md");
    const lines = claude.split("\n");
    const gateStart = lines.findIndex((l) => l.startsWith("**`rks_guardrails_off` gate responses**"));
    const gateEnd = lines.findIndex((l, k) => k > gateStart && l.startsWith("## "));
    const at = lines.findIndex((l) => l.startsWith(BULLET_PREFIX));
    const entry = norm(lines[at] || "");
    const mdc = readRepo(".cursor/rules/rks-shell-dispatcher.mdc");
    expect(gateStart).toBeGreaterThan(-1);
    expect(at).toBeGreaterThan(gateStart);
    expect(at).toBeLessThan(gateEnd);
    expect(entry).toContain("Send the story back through PO");
    expect(entry).toContain("then `/qa` and `/arch`, then retry");
    expect(entry).toContain("never edit `testFiles` yourself to get past it");
    expect(mdc.split("\n")).toContain(lines[at]);
    expect(mdc).toBe(renderShellCursorRule(claude));
    // The read-only form of node scripts/sync-cursor-rules.mjs --check: "unchanged" is what makes it exit 0.
    expect(syncShellCursorRule({ repoRoot: REPO, check: true }).status).toBe("unchanged");
  });
});
