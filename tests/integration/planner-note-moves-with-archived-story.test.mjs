// backlog.fix.planner-note-moves-with-archived-story
//
// Every path that archives a story to backlog.z_implemented.* also moves the story's
// <storyId>.planner-note.md, rewrites its id and forStory, and (where the path commits) puts the
// move in the same commit. A sibling story whose id starts with the same text is never touched.
// Real git in temp repos; every subprocess spawn carries an explicit timeout.
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { archiveShippedStory } from "../../packages/mcp-rks/src/server/story-ship.mjs";
import { archiveAndCommitIntegratedNote } from "../../packages/mcp-rks/src/server/guardrails-audit.mjs";
import { markImplemented } from "../../packages/mcp-rks/src/dendron.mjs";
import { PLANNER_NOTE_SUFFIX } from "../../packages/mcp-rks/src/shared/planner-note.mjs";
import { createCycleCompleteAgent } from "../../packages/mcp-rks/src/agents/cycle-complete.mjs";
import { updateBacklogStatus } from "../../packages/mcp-rks/src/server/git/git-utils.mjs";
import { runRelease } from "../../packages/mcp-rks/src/server/git/git-release.mjs";

// Only the embedding step is mocked; every git call runs for real.
vi.mock("@routekit/rag/tools", () => ({
  runRagEmbed: vi.fn().mockResolvedValue({ ok: true, addedEmbeddings: 0, removedCount: 0 }),
}));

const TIMEOUT = 15_000;
const SUITE = { timeout: 60_000 };
const g = (cwd, args) => execFileSync("git", args, { cwd, encoding: "utf8", timeout: TIMEOUT });
const HERE = path.dirname(fileURLToPath(import.meta.url));
const tmpDirs = [];
afterEach(() => { while (tmpDirs.length) fs.rmSync(tmpDirs.pop(), { recursive: true, force: true }); });

// backlog.fix.phase-repair-requires-governor-token: callRks opens a governor session for rks_phase_repair. HOME,
// USERPROFILE and XDG_CONFIG_HOME point under os.tmpdir() and RKS_SUBSCRIPTION_CREDENTIAL is "0" (a defined
// value other than "1" is off and skips the project .env read), so rks_governor_init never spawns the claude
// CLI or reads the real HOME. The mcp-dendron child spawned by callMcpDendron inherits the same values. Every
// key is saved and restored.
const ISOLATED_ENV_KEYS = ["HOME", "USERPROFILE", "XDG_CONFIG_HOME", "RKS_SUBSCRIPTION_CREDENTIAL"];
const savedIsolatedEnv = {};
let isolatedHome = null;
beforeAll(() => {
  for (const k of ISOLATED_ENV_KEYS) savedIsolatedEnv[k] = process.env[k];
  isolatedHome = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "rks-planner-archive-home-")));
  process.env.HOME = isolatedHome;
  process.env.USERPROFILE = isolatedHome;
  process.env.XDG_CONFIG_HOME = path.join(isolatedHome, ".config");
  process.env.RKS_SUBSCRIPTION_CREDENTIAL = "0";
});
afterAll(() => {
  for (const k of ISOLATED_ENV_KEYS) {
    if (savedIsolatedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedIsolatedEnv[k];
  }
  if (isolatedHome) fs.rmSync(isolatedHome, { recursive: true, force: true });
});

const STORY = "backlog.fix.sample";
const SIBLING = "backlog.fix.sample-two";
const archivedIdOf = (id) => id.replace(/^backlog\./, "backlog.z_implemented.");
const plannerIdOf = (storyId) => `${storyId}${PLANNER_NOTE_SUFFIX}`;
const escapeRe = (v) => String(v).replace(/[.*+?^$()|[\]\\{}]/g, "\\$&");
const fieldRe = (field, value) => new RegExp("^" + field + ': "?' + escapeRe(value) + '"?$', "m");
const listNotes = (notesDir) => fs.readdirSync(notesDir).sort();
const nameStatusOf = (root) => g(root, ["show", "--name-status", "--no-renames", "--format=", "HEAD"])
  .split("\n").filter(Boolean).map((l) => l.split(/\s+/));
const notesEntries = (ns) => ns.filter(([, p]) => p.startsWith("notes/"));
const rel = (id) => `notes/${id}.md`;

function initRepo({ withOrigin = true, branch = "staging", projectJson = false } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "rks-planner-archive-")));
  tmpDirs.push(root);
  g(root, ["init", "-b", "staging"]);
  g(root, ["config", "user.email", "t@t"]);
  g(root, ["config", "user.name", "t"]);
  g(root, ["config", "commit.gpgsign", "false"]);
  fs.mkdirSync(path.join(root, "notes"), { recursive: true });
  if (projectJson) {
    fs.mkdirSync(path.join(root, ".rks"), { recursive: true });
    fs.writeFileSync(path.join(root, ".rks", "project.json"),
      JSON.stringify({ id: "test-project", root, kgFile: ".rks/kg.yaml", notes: { vaultPath: "notes" } }));
    fs.writeFileSync(path.join(root, ".rks", "kg.yaml"), "{}\n");
  }
  fs.writeFileSync(path.join(root, "README.md"), "# t\n");
  g(root, ["add", "-A"]);
  g(root, ["commit", "-m", "init"]);
  if (withOrigin) {
    const bare = fs.mkdtempSync(path.join(os.tmpdir(), "rks-planner-archive-bare-"));
    tmpDirs.push(bare);
    g(bare, ["init", "--bare", "-b", "staging"]);
    g(root, ["remote", "add", "origin", bare]);
    g(root, ["push", "-u", "origin", "staging"]);
  }
  if (branch !== "staging") g(root, ["checkout", "-q", "-b", branch]);
  return { root, notesDir: path.join(root, "notes") };
}

function writeStory(notesDir, id, phase = "integrated") {
  fs.writeFileSync(path.join(notesDir, `${id}.md`),
    `---\nid: "${id}"\ntitle: "T"\nstatus: "not-implemented"\nphase: "${phase}"\n---\n\nbody\n`);
}

function writePlannerNote(notesDir, storyId) {
  const id = plannerIdOf(storyId);
  fs.writeFileSync(path.join(notesDir, `${id}.md`),
    `---\nid: "${id}"\ntitle: "Planner note"\ndesc: "d"\nforStory: "${storyId}"\narchSubject: "abc"\n---\n\nitems\n`);
}

function seedPair(notesDir, phase = "integrated") {
  writeStory(notesDir, STORY, phase);
  writePlannerNote(notesDir, STORY);
  writeStory(notesDir, SIBLING, phase);
  writePlannerNote(notesDir, SIBLING);
  const siblingStory = path.join(notesDir, `${SIBLING}.md`);
  const siblingPlanner = path.join(notesDir, `${plannerIdOf(SIBLING)}.md`);
  return { siblingStory, siblingPlanner, storyBefore: fs.readFileSync(siblingStory), plannerBefore: fs.readFileSync(siblingPlanner) };
}

function expectSiblingUntouched(seed) {
  expect(fs.readFileSync(seed.siblingStory).equals(seed.storyBefore)).toBe(true);
  expect(fs.readFileSync(seed.siblingPlanner).equals(seed.plannerBefore)).toBe(true);
}

function expectPlannerMoved(notesDir) {
  const newPlannerId = plannerIdOf(archivedIdOf(STORY));
  const newPlanner = path.join(notesDir, `${newPlannerId}.md`);
  expect(fs.existsSync(path.join(notesDir, `${plannerIdOf(STORY)}.md`))).toBe(false);
  expect(fs.existsSync(newPlanner)).toBe(true);
  const text = fs.readFileSync(newPlanner, "utf8");
  expect(text).toMatch(fieldRe("id", newPlannerId));
  expect(text).toMatch(fieldRe("forStory", archivedIdOf(STORY)));
}

function expectOnlyStoryRenamed(before, after) {
  const expected = before.filter((n) => n !== `${STORY}.md`).concat(`${archivedIdOf(STORY)}.md`).sort();
  expect(after).toEqual(expected);
}

/** The four entries of a commit that moved the story and its planner note. */
function expectFourEntryMove(entries) {
  expect(entries).toContainEqual(["D", rel(STORY)]);
  expect(entries).toContainEqual(["A", rel(archivedIdOf(STORY))]);
  expect(entries).toContainEqual(["D", rel(plannerIdOf(STORY))]);
  expect(entries).toContainEqual(["A", rel(plannerIdOf(archivedIdOf(STORY)))]);
  expect(entries.length).toBe(4);
}

function expectTwoEntryMove(entries) {
  expect(entries).toContainEqual(["D", rel(STORY)]);
  expect(entries).toContainEqual(["A", rel(archivedIdOf(STORY))]);
  expect(entries.length).toBe(2);
}

/** An in-process MCP client on the mcp-rks server, bound to `root`. */
async function withClient(root, fn) {
  const prevRoot = process.env.ROUTEKIT_PROJECT_ROOT;
  const prevId = process.env.ROUTEKIT_PROJECT_ID;
  process.env.ROUTEKIT_PROJECT_ROOT = root;
  process.env.ROUTEKIT_PROJECT_ID = "test-project";
  const { createServer } = await import("../../packages/mcp-rks/src/server.mjs");
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
  const server = createServer();
  const client = new Client({ name: "test", version: "0.0.0" }, { capabilities: {} });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(st), client.connect(ct)]);
  try {
    return await fn(client);
  } finally {
    await client.close().catch(() => {});
    if (prevRoot === undefined) delete process.env.ROUTEKIT_PROJECT_ROOT; else process.env.ROUTEKIT_PROJECT_ROOT = prevRoot;
    if (prevId === undefined) delete process.env.ROUTEKIT_PROJECT_ID; else process.env.ROUTEKIT_PROJECT_ID = prevId;
  }
}

// backlog.fix.phase-repair-requires-governor-token: rks_phase_repair needs a live session token, so it is
// called inside an open-flow session (init, call with the token, end). rks_governor_init and rks_governor_end
// are unprotected and stay tokenless.
// backlog.fix.test-suite-takes-real-governor-tokens (AC5): no chain state admits dendron_mark_implemented, so it
// is not called through CallTool. The handler registerDendronHandlers registers is called directly, with
// TOOL_ARG_SCHEMAS.dendron_mark_implemented and the DENDRON_HANDLER_HELPERS object createServer itself passes,
// inside withClient so ROUTEKIT_PROJECT_ROOT and ROUTEKIT_PROJECT_ID stay pinned to the fixture.
async function callMarkImplementedHandler(args) {
  const { DENDRON_HANDLER_HELPERS, TOOL_ARG_SCHEMAS } = await import("../../packages/mcp-rks/src/server.mjs");
  const { registerDendronHandlers } = await import("../../packages/mcp-rks/src/server/handlers/dendron.mjs");
  const handlers = new Map();
  registerDendronHandlers(
    { registerHandler: (tool, handler) => handlers.set(tool, handler) },
    { markImplementedSchema: TOOL_ARG_SCHEMAS.dendron_mark_implemented },
    DENDRON_HANDLER_HELPERS,
  );
  return handlers.get("dendron_mark_implemented")(args, {});
}
const callRks = (root, name, args) =>
  withClient(root, async (c) => {
    const parse = (r) => JSON.parse(r.content[0].text);
    if (name === "dendron_mark_implemented") return parse(await callMarkImplementedHandler(args));
    if (name !== "rks_phase_repair") return parse(await c.callTool({ name, arguments: args }));
    const init = parse(await c.callTool({ name: "rks_governor_init", arguments: { projectId: args.projectId, flowType: "open" } }));
    if (typeof init.token !== "string") throw new Error(`rks_governor_init returned no token: ${JSON.stringify(init)}`);
    try {
      // The opt-in is pinned to "0" in beforeAll: a subscription credential would mean init probed the claude CLI.
      if (init.credential === "subscription") throw new Error("rks_governor_init resolved a subscription credential; the opt-in pin failed");
      return parse(await c.callTool({ name, arguments: { ...args, _governorToken: init.token } }));
    } finally {
      await c.callTool({ name: "rks_governor_end", arguments: { projectId: args.projectId, _governorToken: init.token } }).catch(() => {});
    }
  });

/**
 * Spawn packages/mcp-dendron/src/server.mjs over stdio and call one tool. A setTimeout kill guard
 * ends the child if it does not answer in time.
 */
function callMcpDendron(root, name, args) {
  const serverPath = path.join(HERE, "../../packages/mcp-dendron/src/server.mjs");
  return new Promise((resolve, reject) => {
    const env = { ...process.env, ROUTEKIT_PROJECT_ROOT: root };
    delete env.DENDRON_VAULT_PATH;
    delete env.ROUTEKIT_NOTES_DIR;
    const child = spawn(process.execPath, [serverPath], { cwd: root, env, stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    let err = "";
    let done = false;
    const finish = (fn, value) => {
      if (done) return;
      done = true;
      clearTimeout(guard);
      child.kill("SIGKILL");
      fn(value);
    };
    const guard = setTimeout(() => finish(reject, new Error(`mcp-dendron did not answer in ${TIMEOUT}ms: ${err}`)), TIMEOUT);
    child.on("error", (e) => finish(reject, e));
    child.stderr.on("data", (d) => { err += d; });
    child.stdout.on("data", (d) => {
      out += d;
      let nl;
      while ((nl = out.indexOf("\n")) !== -1) {
        const line = out.slice(0, nl).trim();
        out = out.slice(nl + 1);
        if (!line) continue;
        let msg;
        try { msg = JSON.parse(line); } catch { continue; }
        if (msg.id === 1) {
          child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
          child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name, arguments: args } }) + "\n");
        } else if (msg.id === 2) {
          if (msg.error) finish(reject, new Error(msg.error.message));
          else finish(resolve, JSON.parse(msg.result.content[0].text));
        }
      }
    });
    child.stdin.write(JSON.stringify({
      jsonrpc: "2.0", id: 1, method: "initialize",
      params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "test", version: "0.0.0" } },
    }) + "\n");
  });
}

describe("mcp-dendron planner-note suffix", () => {
  it("the local constant in packages/mcp-dendron/src/server.mjs equals PLANNER_NOTE_SUFFIX", () => {
    const src = fs.readFileSync(path.join(HERE, "../../packages/mcp-dendron/src/server.mjs"), "utf8");
    const m = src.match(/const PLANNER_NOTE_SUFFIX = ["']([^"']+)["'];/);
    expect(m).not.toBeNull();
    expect(m[1]).toBe(PLANNER_NOTE_SUFFIX);
  });
});

describe("archiveShippedStory", () => {
  it("moves the planner note with the story and leaves a same-prefix sibling alone", () => {
    const { root, notesDir } = initRepo({ withOrigin: false });
    const seed = seedPair(notesDir);
    const res = archiveShippedStory({ projectRoot: root, notesDir, problemId: STORY });
    expect(res.archived).toBe(true);
    expectPlannerMoved(notesDir);
    expect(res.plannerNote).toEqual({
      oldPath: path.join(notesDir, `${plannerIdOf(STORY)}.md`),
      newPath: path.join(notesDir, `${plannerIdOf(archivedIdOf(STORY))}.md`),
    });
    expectSiblingUntouched(seed);
  });

  it("with no planner note changes only the story note", () => {
    const { root, notesDir } = initRepo({ withOrigin: false });
    writeStory(notesDir, STORY);
    const before = listNotes(notesDir);
    const res = archiveShippedStory({ projectRoot: root, notesDir, problemId: STORY });
    expect(res.archived).toBe(true);
    expect(res.plannerNote).toBeNull();
    expectOnlyStoryRenamed(before, listNotes(notesDir));
  });
});

describe("rks_story_ship mark_implemented commit", SUITE, () => {
  // Setup copied from tests/integration/story-ship-mark-implemented-pushed.test.mjs. The mocks are
  // scoped to this block (doMock + a fresh module graph), so no other block sees them.
  let shipRoot;
  afterEach(() => {
    vi.doUnmock("../../packages/mcp-rks/src/server/project.mjs");
    vi.doUnmock("../../packages/mcp-rks/src/server/branch-protection.mjs");
    vi.doUnmock("../../packages/mcp-rks/src/server/review.mjs");
    vi.resetModules();
  });

  async function loadShip() {
    vi.resetModules();
    vi.doMock("../../packages/mcp-rks/src/server/project.mjs", () => ({
      loadContext: vi.fn(async () => ({
        record: { root: shipRoot, id: "test-project" },
        projectJson: { branches: { working: "staging", integration: "staging", production: "main" } },
      })),
      getBranchConfig: vi.fn(() => ({ working: "staging", integration: "staging", production: "main" })),
      getWorkflowConfig: vi.fn(() => ({ autoMergeIntegration: false })),
    }));
    vi.doMock("../../packages/mcp-rks/src/server/branch-protection.mjs", () => ({ assertNotOnProtectedBranch: vi.fn() }));
    vi.doMock("../../packages/mcp-rks/src/server/review.mjs", () => ({
      runReview: vi.fn(async () => ({ ok: true, verdict: "pass", findings: [] })),
      loadReviewPolicy: vi.fn(() => ({ enabled: false })),
      redactReview: vi.fn((r) => r),
    }));
    return (await import("../../packages/mcp-rks/src/server/story-ship.mjs")).runStoryShipTool;
  }

  /** The mark commit: the newest commit whose subject is the mark_implemented subject. */
  function markCommitEntries(root) {
    const sha = g(root, ["log", "--format=%H", "--grep", `^chore: mark ${STORY} as implemented`, "-1", "staging"]).trim();
    expect(sha).not.toBe("");
    return g(root, ["show", "--name-status", "--no-renames", "--format=", sha])
      .split("\n").filter(Boolean).map((l) => l.split(/\s+/));
  }

  function shipRepo({ planner }) {
    const { root, notesDir } = initRepo({ withOrigin: true });
    g(root, ["checkout", "-q", "-b", "rks/test-branch"]);
    if (planner) seedPair(notesDir, "executed");
    else writeStory(notesDir, STORY, "executed");
    fs.writeFileSync(path.join(root, "feature.txt"), "feature\n");
    g(root, ["add", "-A"]);
    g(root, ["commit", "-q", "-m", "feat: test feature"]);
    return { root, notesDir };
  }

  it("commits the planner-note rename in the same commit as the story rename", async () => {
    const { root, notesDir } = shipRepo({ planner: true });
    shipRoot = root;
    const runStoryShipTool = await loadShip();
    const result = await runStoryShipTool({ projectId: "test-project", problemId: STORY });
    expect(result.steps.find((s) => s.step === "mark_implemented")?.ok).toBe(true);
    expectFourEntryMove(markCommitEntries(root));
    expectPlannerMoved(notesDir);
  });

  it("with no planner note commits only the story rename", async () => {
    const { root } = shipRepo({ planner: false });
    shipRoot = root;
    const runStoryShipTool = await loadShip();
    const result = await runStoryShipTool({ projectId: "test-project", problemId: STORY });
    expect(result.steps.find((s) => s.step === "mark_implemented")?.ok).toBe(true);
    expectTwoEntryMove(markCommitEntries(root));
  });
});

describe("archiveAndCommitIntegratedNote (off-rail auto-ship commit)", SUITE, () => {
  it("commits the planner-note rename in the same commit as the story rename", () => {
    const { root, notesDir } = initRepo();
    seedPair(notesDir);
    g(root, ["add", "-A"]);
    g(root, ["commit", "-m", "stories"]);
    g(root, ["push", "origin", "staging"]);
    const res = archiveAndCommitIntegratedNote(root, STORY, "staging", `chore(story): advance ${STORY} to integrated`);
    expect(res.archive.archived).toBe(true);
    expect(res.note.ok).toBe(true);
    expectFourEntryMove(nameStatusOf(root));
  });

  it("with no planner note commits only the story rename", () => {
    const { root, notesDir } = initRepo();
    writeStory(notesDir, STORY);
    g(root, ["add", "-A"]);
    g(root, ["commit", "-m", "story"]);
    g(root, ["push", "origin", "staging"]);
    const res = archiveAndCommitIntegratedNote(root, STORY, "staging", `chore(story): advance ${STORY} to integrated`);
    expect(res.archive.archived).toBe(true);
    expectTwoEntryMove(nameStatusOf(root));
  });
});

describe("rks_phase_repair commit", SUITE, () => {
  // Setup copied from tests/integration/phase-repair-commits-note.test.mjs ("archives the note to
  // backlog.z_implemented in the repair commit and pushes it").
  function repairRepo({ planner }) {
    const { root, notesDir } = initRepo({ projectJson: true });
    if (planner) seedPair(notesDir, "arch-approved");
    else writeStory(notesDir, STORY, "arch-approved");
    fs.writeFileSync(path.join(root, "src-work.mjs"), "// work\n");
    g(root, ["add", "-A"]);
    g(root, ["commit", "-m", `feat(off-rail): work\n\nSession: abc\nStory: ${STORY}`]);
    g(root, ["push", "origin", "staging"]);
    return { root, notesDir };
  }

  it("commits the planner-note rename in the same commit as the story rename", async () => {
    const { root, notesDir } = repairRepo({ planner: true });
    const res = await callRks(root, "rks_phase_repair", { projectId: "test-project", storyId: STORY });
    expect(res.repaired).toBe(true);
    expect(res.note.ok).toBe(true);
    expectFourEntryMove(notesEntries(nameStatusOf(root)));
    expectPlannerMoved(notesDir);
  });

  it("with no planner note commits only the story rename", async () => {
    const { root } = repairRepo({ planner: false });
    const res = await callRks(root, "rks_phase_repair", { projectId: "test-project", storyId: STORY });
    expect(res.repaired).toBe(true);
    expect(res.note.ok).toBe(true);
    expectTwoEntryMove(notesEntries(nameStatusOf(root)));
  });
});

describe("runRelease bump commit", SUITE, () => {
  // Setup copied from describe('release archives a live integrated note it releases') in
  // tests/integration/git-release.test.mjs.
  const RELEASE_NOTES = "- Test release notes written from the released stories.";
  const RELEASE_NOTES_PHRASE = "Test release notes written from the released stories.";

  function releaseRepo({ planner }) {
    const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "rks-planner-release-")));
    tmpDirs.push(base);
    const bareDir = path.join(base, "origin.git");
    const workDir = path.join(base, "work");
    g(base, ["init", "--bare", "--initial-branch", "main", bareDir]);
    g(base, ["clone", "-q", bareDir, workDir]);
    g(workDir, ["config", "user.email", "test@test.com"]);
    g(workDir, ["config", "user.name", "Test"]);
    g(workDir, ["config", "commit.gpgsign", "false"]);
    fs.writeFileSync(path.join(workDir, "package.json"), JSON.stringify({ name: "test", version: "0.1.0" }, null, 2) + "\n");
    const notesDir = path.join(workDir, "notes");
    fs.mkdirSync(notesDir, { recursive: true });
    g(workDir, ["add", "."]);
    g(workDir, ["commit", "-q", "-m", "initial"]);
    g(workDir, ["push", "-q", "origin", "main"]);
    g(workDir, ["checkout", "-q", "-b", "staging"]);
    g(workDir, ["push", "-q", "-u", "origin", "staging"]);
    fs.writeFileSync(path.join(workDir, "feature.txt"), "new feature\n");
    writeStory(notesDir, STORY);
    if (planner) writePlannerNote(notesDir, STORY);
    g(workDir, ["add", "-A"]);
    g(workDir, ["commit", "-q", "-m", "docs: one live integrated story"]);
    g(workDir, ["push", "-q", "origin", "staging"]);
    return { workDir, notesDir };
  }

  async function releaseAndBumpEntries(workDir) {
    const result = await runRelease({
      projectRoot: workDir, version: "patch", changelog: RELEASE_NOTES, notesCoverage: { [STORY]: RELEASE_NOTES_PHRASE },
    });
    expect(result.ok, result.error).toBe(true);
    const sha = g(workDir, ["log", "--format=%H", "--grep", `^chore(release): ${result.version}`, "-1", "staging"]).trim();
    expect(sha).not.toBe("");
    return g(workDir, ["show", "--name-status", "--no-renames", "--format=", sha])
      .split("\n").filter(Boolean).map((l) => l.split(/\s+/));
  }

  it("commits the planner-note rename with the archived story", async () => {
    const { workDir, notesDir } = releaseRepo({ planner: true });
    const entries = await releaseAndBumpEntries(workDir);
    expectFourEntryMove(notesEntries(entries));
    expectPlannerMoved(notesDir);
  });

  it("with no planner note commits only the story rename", async () => {
    const { workDir } = releaseRepo({ planner: false });
    const entries = await releaseAndBumpEntries(workDir);
    expectTwoEntryMove(notesEntries(entries));
  });
});

describe("cycle-complete mark_implemented tool", () => {
  async function runTool(root) {
    const agent = createCycleCompleteAgent({ projectId: "rks-test", storyId: STORY, projectRoot: root });
    const tool = agent.tools.find((t) => t.name === "mark_implemented");
    return tool.execute({ storyId: STORY });
  }

  it("moves the planner note with the story and leaves a same-prefix sibling alone", async () => {
    const { root, notesDir } = initRepo({ withOrigin: false });
    const seed = seedPair(notesDir);
    const result = await runTool(root);
    expect(result.updated).toBe(true);
    expect(fs.existsSync(path.join(notesDir, `${archivedIdOf(STORY)}.md`))).toBe(true);
    expectPlannerMoved(notesDir);
    expectSiblingUntouched(seed);
  });

  it("with no planner note changes only the story note", async () => {
    const { root, notesDir } = initRepo({ withOrigin: false });
    writeStory(notesDir, STORY);
    const before = listNotes(notesDir);
    const result = await runTool(root);
    expect(result.updated).toBe(true);
    expectOnlyStoryRenamed(before, listNotes(notesDir));
  });
});

describe("dendron_mark_implemented handler", SUITE, () => {
  // In-memory MCP client, as in tests/integration/note-write-index-matches-head.test.mjs, on a
  // feature branch so the commit is not refused as a protected-branch write.
  function handlerRepo({ planner }) {
    const { root, notesDir } = initRepo({ withOrigin: false, projectJson: true, branch: "feature/planner-archive" });
    const seed = planner ? seedPair(notesDir) : (writeStory(notesDir, STORY), null);
    g(root, ["add", "-A"]);
    g(root, ["commit", "-q", "-m", "stories"]);
    return { root, notesDir, seed };
  }

  it("moves the planner note in the same commit and leaves a same-prefix sibling alone", async () => {
    const { root, notesDir, seed } = handlerRepo({ planner: true });
    const res = await callRks(root, "dendron_mark_implemented", { filename: STORY });
    expect(res.commitOk).toBe(true);
    expectPlannerMoved(notesDir);
    expectSiblingUntouched(seed);
    const entries = nameStatusOf(root);
    expectFourEntryMove(entries);
    expect(entries.map(([, p]) => p)).not.toContain(rel(SIBLING));
    expect(entries.map(([, p]) => p)).not.toContain(rel(plannerIdOf(SIBLING)));
  });

  it("with no planner note commits only the story rename", async () => {
    const { root } = handlerRepo({ planner: false });
    const res = await callRks(root, "dendron_mark_implemented", { filename: STORY });
    expect(res.commitOk).toBe(true);
    expectTwoEntryMove(nameStatusOf(root));
  });
});

describe("markImplemented", () => {
  it("moves the planner note with the story and leaves a same-prefix sibling alone", () => {
    const { notesDir } = initRepo({ withOrigin: false });
    const seed = seedPair(notesDir);
    markImplemented(notesDir, `${STORY}.md`, "abc123");
    expect(fs.existsSync(path.join(notesDir, `${archivedIdOf(STORY)}.md`))).toBe(true);
    expectPlannerMoved(notesDir);
    expectSiblingUntouched(seed);
  });

  it("with no planner note changes only the story note", () => {
    const { notesDir } = initRepo({ withOrigin: false });
    writeStory(notesDir, STORY);
    const before = listNotes(notesDir);
    markImplemented(notesDir, `${STORY}.md`, "abc123");
    const after = listNotes(notesDir);
    expect(after).toContain(`${archivedIdOf(STORY)}.md`);
    expectOnlyStoryRenamed(before, after);
  });
});

describe("mcp-dendron dendron_mark_implemented", SUITE, () => {
  it("moves the planner note with the story and leaves a same-prefix sibling alone", async () => {
    const { root, notesDir } = initRepo({ withOrigin: false });
    const seed = seedPair(notesDir);
    const res = await callMcpDendron(root, "dendron_mark_implemented", { filename: `${STORY}.md` });
    expect(res.ok).toBe(true);
    expect(fs.existsSync(path.join(notesDir, `${archivedIdOf(STORY)}.md`))).toBe(true);
    expectPlannerMoved(notesDir);
    expectSiblingUntouched(seed);
  });

  it("with no planner note changes only the story note", async () => {
    const { root, notesDir } = initRepo({ withOrigin: false });
    writeStory(notesDir, STORY);
    const before = listNotes(notesDir);
    const res = await callMcpDendron(root, "dendron_mark_implemented", { filename: `${STORY}.md` });
    expect(res.ok).toBe(true);
    expectOnlyStoryRenamed(before, listNotes(notesDir));
  });
});

describe("updateBacklogStatus", () => {
  it("moves the planner note with the story and leaves a same-prefix sibling alone", () => {
    const { root, notesDir } = initRepo({ withOrigin: false });
    const seed = seedPair(notesDir);
    const res = updateBacklogStatus(root, STORY, "abc123");
    expect(res.updated).toBe(true);
    expect(fs.existsSync(path.join(notesDir, `${archivedIdOf(STORY)}.md`))).toBe(true);
    expectPlannerMoved(notesDir);
    expectSiblingUntouched(seed);
  });

  it("with no planner note changes only the story note", () => {
    const { root, notesDir } = initRepo({ withOrigin: false });
    writeStory(notesDir, STORY);
    const before = listNotes(notesDir);
    const res = updateBacklogStatus(root, STORY, "abc123");
    expect(res.updated).toBe(true);
    expectOnlyStoryRenamed(before, listNotes(notesDir));
  });
});

// ── Review follow-ups ────────────────────────────────────────────────────────────────────────────

/** A planner note already sits at the archived name, so the move must not overwrite it. */
function seedTargetPlanner(notesDir) {
  const target = path.join(notesDir, `${plannerIdOf(archivedIdOf(STORY))}.md`);
  fs.writeFileSync(target, "---\nid: \"existing\"\n---\n\nexisting\n");
  return { target, before: fs.readFileSync(target) };
}

/** A commit made with an untracked planner note: the story rename plus the planner note's new path. */
function expectUntrackedPlannerCommit(entries) {
  expect(entries).toContainEqual(["D", rel(STORY)]);
  expect(entries).toContainEqual(["A", rel(archivedIdOf(STORY))]);
  expect(entries).toContainEqual(["A", rel(plannerIdOf(archivedIdOf(STORY)))]);
  expect(entries.map(([, p]) => p)).not.toContain(rel(plannerIdOf(STORY)));
  expect(entries.length).toBe(3);
}

describe("a planner note already at the archived name", () => {
  it("markImplemented archives the story and reports plannerNoteError instead of throwing", () => {
    const { notesDir } = initRepo({ withOrigin: false });
    writeStory(notesDir, STORY);
    writePlannerNote(notesDir, STORY);
    const existing = seedTargetPlanner(notesDir);
    const res = markImplemented(notesDir, `${STORY}.md`, "abc123");
    expect(res.ok).toBe(true);
    expect(res.plannerNote).toBeNull();
    expect(res.plannerNoteError).toMatch(/already exists/);
    expect(fs.existsSync(path.join(notesDir, `${archivedIdOf(STORY)}.md`))).toBe(true);
    expect(fs.existsSync(path.join(notesDir, `${plannerIdOf(STORY)}.md`))).toBe(true);
    expect(fs.readFileSync(existing.target).equals(existing.before)).toBe(true);
  });

  it("archiveShippedStory archives the story and reports plannerNoteError", () => {
    const { root, notesDir } = initRepo({ withOrigin: false });
    writeStory(notesDir, STORY);
    writePlannerNote(notesDir, STORY);
    const existing = seedTargetPlanner(notesDir);
    const res = archiveShippedStory({ projectRoot: root, notesDir, problemId: STORY });
    expect(res.archived).toBe(true);
    expect(res.plannerNote).toBeNull();
    expect(res.plannerNoteError).toMatch(/already exists/);
    expect(fs.readFileSync(existing.target).equals(existing.before)).toBe(true);
  });
});

describe("an untracked planner note", SUITE, () => {
  it("archiveAndCommitIntegratedNote still commits the story rename and the planner note's new path", () => {
    const { root, notesDir } = initRepo();
    writeStory(notesDir, STORY);
    g(root, ["add", "-A"]);
    g(root, ["commit", "-m", "story"]);
    g(root, ["push", "origin", "staging"]);
    writePlannerNote(notesDir, STORY);
    const res = archiveAndCommitIntegratedNote(root, STORY, "staging", `chore(story): advance ${STORY} to integrated`);
    expect(res.archive.archived).toBe(true);
    expect(res.note.ok).toBe(true);
    expectUntrackedPlannerCommit(nameStatusOf(root));
  });

  it("rks_phase_repair still commits the story rename and the planner note's new path", async () => {
    const { root, notesDir } = initRepo({ projectJson: true });
    writeStory(notesDir, STORY, "arch-approved");
    fs.writeFileSync(path.join(root, "src-work.mjs"), "// work\n");
    g(root, ["add", "-A"]);
    g(root, ["commit", "-m", `feat(off-rail): work\n\nSession: abc\nStory: ${STORY}`]);
    g(root, ["push", "origin", "staging"]);
    writePlannerNote(notesDir, STORY);
    const res = await callRks(root, "rks_phase_repair", { projectId: "test-project", storyId: STORY });
    expect(res.repaired).toBe(true);
    expect(res.note.ok).toBe(true);
    expectUntrackedPlannerCommit(notesEntries(nameStatusOf(root)));
  });

  it("the dendron_mark_implemented handler still commits the story rename and the planner note's new path", async () => {
    const { root, notesDir } = initRepo({ withOrigin: false, projectJson: true, branch: "feature/planner-archive" });
    writeStory(notesDir, STORY);
    g(root, ["add", "-A"]);
    g(root, ["commit", "-q", "-m", "story"]);
    writePlannerNote(notesDir, STORY);
    const res = await callRks(root, "dendron_mark_implemented", { filename: STORY });
    expect(res.commitOk).toBe(true);
    expectUntrackedPlannerCommit(nameStatusOf(root));
  });
});
