/**
 * Tests for backlog.feat.qa-test-block-static-analysis-check: the read-only rks_test_block_check tool.
 *
 * Boots the real server with createServer() over an InMemoryTransport, writes fixture notes into a
 * temp project root that is also a git repository, and compares the tool's output with
 * rks_arch_verdict and rks_plan_ready on the same note. The tool runs both plan_ready predicates the
 * ARCH gate runs (create_target_no_authorable_block, then create_test_block_static_analysis), so its
 * gateIssues is compared with ARCH's WHOLE gateIssues, with a positive control that ARCH raised no
 * entry outside those two checks (its guard check is clear for tests/unit fixture targets).
 *
 * HOME points at a temp directory for the whole file, so every git or node process the test or the
 * server spawns inherits it; the direct git spawns also pass it explicitly and carry a timeout. The
 * project root lives under os.tmpdir(), outside the repository, and is the cwd of every git spawn.
 * No test asserts inside a loop body: values are collected first and asserted after. Fixture
 * test-file lines are built by concatenation, so this file holds no literal fence or directive.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { parseFrontmatter } from "../../packages/mcp-rks/src/dendron.mjs";
import {
  findCreateTargetNoAuthorableBlockIssues,
  findCreateTestBlockStaticAnalysisIssues,
  runPlanReadyTool,
} from "../../packages/mcp-rks/src/server/plan-ready.mjs";
import { advanceState, getSession } from "../../packages/mcp-rks/src/shared/governor-token.mjs";

const TOOL = "rks_test_block_check";
const PROJECT_ID = "lane-fixture";
const STORY = "backlog.feat.fixture-test-block-check";
const FILE_A = "tests/unit/gate-a.test.mjs";
const FILE_B = "tests/unit/gate-b.test.mjs";
const FILE_C = "tests/unit/gate-c.test.mjs";
const CHECK = "create_test_block_static_analysis";
const NO_BLOCK_CHECK = "create_target_no_authorable_block";
const PLAN_READY_CHECKS = [NO_BLOCK_CHECK, CHECK];
const FENCE = "`" + "`" + "`";
const DIRECTIVE = "// CREATE" + " FILE: ";
const IT = "i" + "t";
const EXPECT = "exp" + "ect";
const LOOP = "fo" + "r";
const IMPORT_LINE = "imp" + 'ort { it, expect } from "vitest";';

const LOOP_ONLY = [
  IMPORT_LINE,
  IT + '("every value is positive", () => {',
  "  " + LOOP + " (const v of [1, 2, 3]) {",
  "    " + EXPECT + "(v).toBeGreaterThan(0);",
  "  }",
  "});",
];
const COLLECTED = [
  IMPORT_LINE,
  IT + '("every value is positive", () => {',
  "  const bad = [];",
  "  " + LOOP + " (const v of [1, 2, 3]) {",
  "    if (v <= 0) bad.push(v);",
  "  }",
  "  " + EXPECT + "(bad).toEqual([]);",
  "});",
];

// Arms the production token gate as tests/integration/server-lane-gate.test.mjs does: NODE_ENV
// production with the test-mode bypass variables removed. A null value deletes the variable.
const ARMED = { NODE_ENV: "production", RKS_TEST_MODE: null, RKS_SKIP_PREFLIGHT: null };
const SAVED_ENV = ["HOME", "ROUTEKIT_PROJECT_ROOT", "ROUTEKIT_PROJECT_ID", "DENDRON_VAULT_PATH", "ROUTEKIT_NOTES_DIR"];
const prevEnv = Object.fromEntries(SAVED_ENV.map((k) => [k, process.env[k]]));
let root;
let home;

const notePath = () => path.join(root, "notes", `${STORY}.md`);
const readNote = () => fs.readFileSync(notePath(), "utf8");

// blocks: [file, lines] pairs. lines null declares the op: 'create' target with no fenced block.
function writeStory(blocks) {
  const targets = blocks.map(([file]) => `  - ${JSON.stringify({ path: file, op: "create" })}`).join("\n");
  const fm = [`id: ${JSON.stringify(STORY)}`, 'title: "Fixture"', "created: 1", "updated: 2", 'phase: "ready"', `targetFiles:\n${targets}`].join("\n");
  const sections = blocks
    .filter(([, lines]) => Array.isArray(lines))
    .map(([file, lines]) => [DIRECTIVE + file, FENCE + "js", ...lines, FENCE, ""].join("\n"));
  const body = ["## Problem", "body", "", "### Create directive", "", ...sections].join("\n");
  fs.writeFileSync(notePath(), `---\n${fm}\n---\n\n${body}`);
}

function git(args) {
  return spawnSync("git", args, {
    cwd: root,
    encoding: "utf8",
    timeout: 15_000,
    env: {
      ...process.env,
      HOME: home,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: "fixture",
      GIT_AUTHOR_EMAIL: "fixture@example.invalid",
      GIT_COMMITTER_NAME: "fixture",
      GIT_COMMITTER_EMAIL: "fixture@example.invalid",
    },
  });
}

function gitOk(args) {
  const r = git(args);
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr || r.error}`);
  return r;
}

async function callTool(name, args, env = {}) {
  const saved = Object.keys(env).map((k) => [k, process.env[k]]);
  for (const [k, v] of Object.entries(env)) {
    if (v === null) delete process.env[k];
    else process.env[k] = v;
  }
  let client = null;
  try {
    const { createServer } = await import("../../packages/mcp-rks/src/server.mjs");
    const server = createServer();
    client = new Client({ name: "test", version: "0.0.0" }, { capabilities: {} });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(st), client.connect(ct)]);
    const r = await client.callTool({ name, arguments: args });
    return { text: r?.content?.[0]?.text ?? "", thrown: null };
  } catch (err) {
    return { text: "", thrown: err };
  } finally {
    if (client) await client.close().catch(() => {});
    for (const [k, v] of saved) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

function parseBody(res) {
  try {
    return JSON.parse(res.text || "{}");
  } catch {
    return {};
  }
}

// backlog.fix.test-suite-takes-real-governor-tokens: every rks_test_block_check and rks_arch_verdict
// call carries a real session issued in this process by createSession (a qa session at researching for
// rks_test_block_check, which qa init does not admit; an open session for rks_arch_verdict) and runs
// with the token gate armed (ARMED) under a temp HOME (HOME, USERPROFILE and XDG_CONFIG_HOME) and a
// temp project registry (the VITEST-only RKS_REGISTRY_PATH seam), never the live projects/index.jsonl.
// callTool restores every key it set; the temp directory is removed and the session ended afterwards.
async function tokenedCall(name, args) {
  const { createSession, endSession } = await import("../../packages/mcp-rks/src/shared/governor-token.mjs");
  const { token } = createSession({ projectId: PROJECT_ID, flowType: name === TOOL ? "qa" : "open" });
  if (name === TOOL) getSession(token).state = "researching";
  const gateHome = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "armed-gate-home-")));
  const env = {
    ...ARMED,
    HOME: gateHome,
    USERPROFILE: gateHome,
    XDG_CONFIG_HOME: path.join(gateHome, ".config"),
    RKS_REGISTRY_PATH: path.join(gateHome, "registry.jsonl"),
  };
  try {
    return await callTool(name, { ...args, _governorToken: token }, env);
  } finally {
    endSession(token);
    fs.rmSync(gateHome, { recursive: true, force: true });
  }
}
const check = async (extra = {}) => parseBody(await tokenedCall(TOOL, { projectId: PROJECT_ID, storyId: STORY, ...extra }));
const verdict = async () => parseBody(await tokenedCall("rks_arch_verdict", { projectId: PROJECT_ID, storyId: STORY, findings: [], skipCommit: true }));
const archEntries = (res) => (res.gateIssues || []).filter((g) => g.check === CHECK);
const outsidePlanReady = (res) => (res.gateIssues || []).filter((g) => !PLAN_READY_CHECKS.includes(g.check));
const pairs = (list) => (list || []).map((g) => [g.check, g.file]);

// Both plan_ready predicates the ARCH gate runs, in the gate's order.
function predicateIssues() {
  const parsed = parseFrontmatter(readNote());
  const input = { frontmatter: parsed.data, body: parsed.content, projectRoot: root };
  return findCreateTargetNoAuthorableBlockIssues(input).concat(findCreateTestBlockStaticAnalysisIssues(input));
}

function listTree(rel = "") {
  const out = [];
  for (const d of fs.readdirSync(path.join(root, rel), { withFileTypes: true })) {
    const r = path.join(rel, d.name);
    out.push(r);
    if (d.isDirectory() && d.name !== ".git") out.push(...listTree(r));
  }
  return out;
}
const RUN_OR_PLAN_DIR = /(^|[\\/])(runs?|plans?)([\\/]|$)/;

// A qa-flow session minted by the real rks_governor_init under the armed gate (it takes the lease),
// ended by rks_governor_end so the lease is released.
const openQaSession = async () => parseBody(await callTool("rks_governor_init", { projectId: PROJECT_ID, flowType: "qa" }, ARMED));

async function endQaSession(token) {
  if (typeof token === "string") await callTool("rks_governor_end", { projectId: PROJECT_ID, _governorToken: token }, ARMED);
}

beforeAll(() => {
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "test-block-check-home-")));
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "test-block-check-root-")));
  process.env.HOME = home;
  fs.mkdirSync(path.join(root, "notes"), { recursive: true });
  fs.mkdirSync(path.join(root, ".rks"), { recursive: true });
  fs.mkdirSync(path.join(root, "routekit"), { recursive: true });
  const projectJson = { id: PROJECT_ID, root, kgFile: "routekit/kg.yaml", notes: { vaultPath: "notes" } };
  fs.writeFileSync(path.join(root, ".rks", "project.json"), JSON.stringify(projectJson, null, 2));
  fs.writeFileSync(path.join(root, "routekit", "kg.yaml"), "project: fixture\n");
  process.env.ROUTEKIT_PROJECT_ROOT = root;
  process.env.ROUTEKIT_PROJECT_ID = PROJECT_ID;
  delete process.env.DENDRON_VAULT_PATH;
  delete process.env.ROUTEKIT_NOTES_DIR;
  writeStory([[FILE_A, LOOP_ONLY]]);
  gitOk(["init", "-q", "-b", "feature/test-block-check"]);
  gitOk(["add", "-A"]);
  gitOk(["commit", "-q", "--no-verify", "-m", "fixture"]);
});

afterAll(() => {
  for (const k of SAVED_ENV) {
    if (prevEnv[k] === undefined) delete process.env[k];
    else process.env[k] = prevEnv[k];
  }
  fs.rmSync(root, { recursive: true, force: true });
  fs.rmSync(home, { recursive: true, force: true });
});

beforeEach(() => writeStory([[FILE_A, LOOP_ONLY]]));

describe("rks_test_block_check output", () => {
  it("returns ok true with issues equal to both plan_ready create-target predicates for the note, findings included", async () => {
    const res = await check();
    const findings = (res.issues || []).flatMap((i) => i.findings || []);
    expect(res.ok).toBe(true);
    expect(res.storyId).toBe(STORY);
    expect(res.issues).toEqual(predicateIssues());
    expect(findings.map((f) => f.type)).toContain("iteration_only_assertion");
    expect(findings.map((f) => typeof f.line)).toContain("number");
  });

  it("a loop-only assertion block yields exactly one create_test_block_static_analysis gateIssues entry for that file", async () => {
    const res = await check();
    expect(pairs(res.gateIssues)).toEqual([[CHECK, FILE_A]]);
    expect(Object.keys((res.gateIssues || [])[0] || {}).sort()).toEqual(["check", "file", "suggestion"]);
  });

  it("the same story with the block fixed yields empty gateIssues and issues", async () => {
    writeStory([[FILE_A, COLLECTED]]);
    const res = await check();
    expect(res.ok).toBe(true);
    expect(res.gateIssues).toEqual([]);
    expect(res.issues).toEqual([]);
  });
});

describe("rks_test_block_check byte identity with rks_arch_verdict", () => {
  it("loop-only block: gateIssues JSON equals ARCH's whole gateIssues", async () => {
    const mine = await check();
    const arch = await verdict();
    expect(mine.gateIssues).toHaveLength(1);
    expect(outsidePlanReady(arch)).toEqual([]);
    expect(JSON.stringify(mine.gateIssues)).toBe(JSON.stringify(arch.gateIssues));
  });

  it("clean block: gateIssues JSON equals ARCH's whole gateIssues while ARCH approves", async () => {
    writeStory([[FILE_A, COLLECTED]]);
    const mine = await check();
    const arch = await verdict();
    expect(arch.verdict).toBe("approved");
    expect(mine.gateIssues).toEqual([]);
    expect(JSON.stringify(mine.gateIssues)).toBe(JSON.stringify(arch.gateIssues));
  });

  it("several blocks: gateIssues JSON equals ARCH's whole gateIssues in the same order", async () => {
    writeStory([[FILE_A, LOOP_ONLY], [FILE_B, COLLECTED], [FILE_C, LOOP_ONLY]]);
    const mine = await check();
    const arch = await verdict();
    expect(pairs(mine.gateIssues)).toEqual([[CHECK, FILE_A], [CHECK, FILE_C]]);
    expect(outsidePlanReady(arch)).toEqual([]);
    expect(JSON.stringify(mine.gateIssues)).toBe(JSON.stringify(arch.gateIssues));
  });

  it("create target with no block: a create_target_no_authorable_block entry, never [], equal to ARCH's whole gateIssues", async () => {
    writeStory([[FILE_A, null]]);
    const mine = await check();
    const arch = await verdict();
    expect(mine.ok).toBe(true);
    expect(pairs(mine.gateIssues)).toEqual([[NO_BLOCK_CHECK, FILE_A]]);
    expect(arch.verdict).toBe("needs-revision");
    expect(outsidePlanReady(arch)).toEqual([]);
    expect(JSON.stringify(mine.gateIssues)).toBe(JSON.stringify(arch.gateIssues));
  });
});

describe("rks_test_block_check read-only", () => {
  it("leaves the note bytes, phase and arch_* fields unchanged", async () => {
    const before = readNote();
    const res = await check();
    const fm = parseFrontmatter(readNote()).data;
    expect(res.ok).toBe(true);
    expect(readNote()).toBe(before);
    expect(fm.phase).toBe("ready");
    expect(Object.keys(fm).filter((k) => k.startsWith("arch_"))).toEqual([]);
  });

  it("leaves git HEAD and the index unchanged and creates no plan or run directory", async () => {
    const headBefore = git(["rev-parse", "HEAD"]).stdout.trim();
    const indexBefore = fs.readFileSync(path.join(root, ".git", "index"));
    const treeBefore = listTree();
    const res = await check();
    const added = listTree().filter((p) => !treeBefore.includes(p));
    expect(res.ok).toBe(true);
    expect(headBefore).toMatch(/^[0-9a-f]{40,64}$/);
    expect(git(["rev-parse", "HEAD"]).stdout.trim()).toBe(headBefore);
    expect(fs.readFileSync(path.join(root, ".git", "index")).equals(indexBefore)).toBe(true);
    expect(added.filter((p) => RUN_OR_PLAN_DIR.test(p))).toEqual([]);
  });

  it("write-shaped and approve-shaped arguments write nothing and do not approve", async () => {
    const before = readNote();
    const res = await tokenedCall(TOOL, { projectId: PROJECT_ID, storyId: STORY, phase: "arch-approved", approve: true, arch_verdict: "approved", write: true });
    const body = parseBody(res);
    expect(readNote()).toBe(before);
    expect(parseFrontmatter(readNote()).data.phase).toBe("ready");
    expect(body.verdict).toBeUndefined();
  });

  it("a qa session at researching is admitted and its chain state is unchanged after the call", async () => {
    const init = await openQaSession();
    try {
      expect(init.ok).toBe(true);
      advanceState(init.token, "rks_agent_research");
      expect(getSession(init.token)?.state).toBe("researching");
      const res = await callTool(TOOL, { projectId: PROJECT_ID, storyId: STORY, _governorToken: init.token }, ARMED);
      expect(`${res.text} ${res.thrown?.message ?? ""}`).not.toContain("chain_violation");
      expect(parseBody(res).ok).toBe(true);
      expect(getSession(init.token)?.state).toBe("researching");
    } finally {
      await endQaSession(init.token);
    }
  });

  it("a qa session at init is refused with chain_violation", async () => {
    const before = readNote();
    const init = await openQaSession();
    try {
      expect(init.ok).toBe(true);
      expect(getSession(init.token)?.state).toBe("init");
      const res = await callTool(TOOL, { projectId: PROJECT_ID, storyId: STORY, _governorToken: init.token }, ARMED);
      expect(`${res.text} ${res.thrown?.message ?? ""}`).toContain("chain_violation");
      expect(readNote()).toBe(before);
    } finally {
      await endQaSession(init.token);
    }
  });
});

describe("rks_test_block_check bad note", () => {
  it("a missing note returns ok false with a reason, never an empty list", async () => {
    const res = await tokenedCall(TOOL, { projectId: PROJECT_ID, storyId: "backlog.feat.no-such-fixture-note" });
    const body = parseBody(res);
    expect(res.thrown).toBeNull();
    expect(body.ok).toBe(false);
    expect(typeof body.reason).toBe("string");
  });

  it("an unparseable frontmatter returns ok false with a reason, never an empty list", async () => {
    fs.writeFileSync(notePath(), '---\nid: [unclosed\ntitle: "x\n---\n\nbody\n');
    const res = await tokenedCall(TOOL, { projectId: PROJECT_ID, storyId: STORY });
    const body = parseBody(res);
    expect(res.thrown).toBeNull();
    expect(body.ok).toBe(false);
    expect(typeof body.reason).toBe("string");
  });
});

// backlog.fix.authored-edit-blocks-overlap-unchecked-before-build: readPlanReadyGate also runs the
// authored_blocks_overlap predicate, so rks_test_block_check reports it exactly as rks_arch_verdict
// does. Block markers are built by concatenation, like the fences above.
const OVL_FILE = "src/overlap-target.mjs";
const OVL_CONTENT = ["const alpha = 1;", "const bravo = 2;", "const charlie = 3;", "const delta = 4;", ""].join("\n");
const OVL_AT = "@@";

function writeOverlapStory() {
  fs.mkdirSync(path.join(root, "src"), { recursive: true });
  fs.writeFileSync(path.join(root, OVL_FILE), OVL_CONTENT);
  const fm = [
    `id: ${JSON.stringify(STORY)}`,
    'title: "Fixture"',
    "created: 1",
    "updated: 2",
    'phase: "ready"',
    `targetFiles:\n  - ${JSON.stringify({ path: OVL_FILE, op: "edit" })}`,
  ].join("\n");
  const first = ["### " + OVL_FILE, "", OVL_AT + "SEARCH", "const alpha = 1;", "const bravo = 2;", OVL_AT + "REPLACE", "const alpha = 10;", "const bravo = 20;", OVL_AT + "END", ""];
  const second = ["### " + OVL_FILE, "", OVL_AT + "SEARCH", "const bravo = 2;", "const charlie = 3;", OVL_AT + "REPLACE", "const bravo = 2;", "const charlie = 30;", OVL_AT + "END", ""];
  const body = ["## Problem", "body", "", ...first, ...second].join("\n");
  fs.writeFileSync(notePath(), `---\n${fm}\n---\n\n${body}`);
}

async function listedDescription(name) {
  const { createServer } = await import("../../packages/mcp-rks/src/server.mjs");
  const server = createServer();
  const client = new Client({ name: "test", version: "0.0.0" }, { capabilities: {} });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(st), client.connect(ct)]);
  try {
    const { tools } = await client.listTools();
    return (tools.find((t) => t.name === name) || {}).description || "";
  } finally {
    await client.close().catch(() => {});
  }
}

describe("rks_test_block_check — authored-blocks overlap (backlog.fix.authored-edit-blocks-overlap-unchecked-before-build)", () => {
  it("returns the authored_blocks_overlap entry for the file, byte-identical to rks_arch_verdict's gateIssues", async () => {
    writeOverlapStory();
    const mine = await check();
    writeOverlapStory();
    const arch = await verdict();
    const entries = (mine.gateIssues || []).filter((g) => g.check === "authored_blocks_overlap");
    expect(mine.ok).toBe(true);
    expect(entries.map((g) => g.file)).toEqual([OVL_FILE]);
    expect(Object.keys(entries[0] || {}).sort()).toEqual(["check", "file", "suggestion"]);
    expect(arch.verdict).toBe("needs-revision");
    expect(JSON.stringify(mine.gateIssues)).toBe(JSON.stringify(arch.gateIssues));
  });

  it("the advertised rks_test_block_check description names authored_blocks_overlap", async () => {
    const description = await listedDescription(TOOL);
    expect(description).toContain("authored_blocks_overlap");
    expect(description).toContain("create_target_no_authorable_block");
    expect(description).toContain("create_test_block_static_analysis");
  });
});

describe("test-block gate unchanged", () => {
  it("rks_plan_ready still returns ready false with a create_test_block_static_analysis issue for a loop-only block", async () => {
    const res = await runPlanReadyTool({ projectId: PROJECT_ID, problemId: STORY, projectRoot: root });
    const files = (res.issues || []).filter((i) => i.check === CHECK).map((i) => i.file);
    writeStory([[FILE_A, COLLECTED]]);
    const control = await runPlanReadyTool({ projectId: PROJECT_ID, problemId: STORY, projectRoot: root });
    expect(res.ready).toBe(false);
    expect(files).toEqual([FILE_A]);
    expect((control.issues || []).filter((i) => i.check === CHECK)).toEqual([]);
  });

  it("rks_arch_verdict still returns needs-revision with the create_test_block_static_analysis entry for a loop-only block", async () => {
    const res = await verdict();
    expect(res.verdict).toBe("needs-revision");
    expect(archEntries(res).map((g) => g.file)).toEqual([FILE_A]);
    expect(parseFrontmatter(readNote()).data.phase).toBe("ready");
  });
});
