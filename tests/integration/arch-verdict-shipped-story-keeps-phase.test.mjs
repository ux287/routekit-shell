// CREATE FILE: tests/integration/arch-verdict-shipped-story-keeps-phase.test.mjs
/**
 * backlog.fix.arch-verdict-keeps-shipped-story-arch-approved
 *
 * On the arch-approved -> ready retraction path only, rks_arch_verdict looks for a commit with
 * a line exactly `Story: <id>`, or else a commit whose subject is exactly `feat(exec): <id>`
 * (the two forms rks_phase_repair accepts), reachable from the integration branch that .rks/project.json at
 * the handler's own projectRoot configures. Shipped: the needs-revision verdict is recorded and
 * the phase stays arch-approved. Not shipped, or a probe that cannot run: the phase returns to
 * ready as before.
 *
 * Drives the REAL handler through registerGovernanceHandlers with a getDendronContext stub, so
 * each test picks its own project root and git repository. The handler is called directly, not
 * through createServer: the server's lane gate re-reads .rks/project.json on every call and an
 * unparseable file makes the lane read-only, which would refuse the call before the handler ran.
 * Every root, HOME, USERPROFILE and XDG_CONFIG_HOME lives under os.tmpdir().
 */
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { createHandlerRegistry } from "../../packages/mcp-rks/src/server/handlers/registry.mjs";
import { registerGovernanceHandlers } from "../../packages/mcp-rks/src/server/handlers/governance.mjs";
import { parseFrontmatter } from "../../packages/mcp-rks/src/dendron.mjs";
import { classifyStoryGate } from "../../packages/mcp-rks/src/server/guardrails-audit.mjs";
import { TOOL_DESCRIPTION } from "../../packages/mcp-rks/src/workflow/arch-verdict.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const SCHEMA_KEYS = [
  "guardrailsOffSchema", "guardrailsOnSchema", "guardrailsAbortSchema", "guardrailsStatusSchema", "phaseRepairSchema",
  "archVerdictSchema", "governorInitSchema", "governorEndSchema", "guardrailsReviewPreviewSchema", "testBlockCheckSchema",
];
const passSchemas = () => Object.fromEntries(SCHEMA_KEYS.map((k) => [k, z.object({}).passthrough()]));
const F = (item, file) => ({ item, file, detail: "d" });
const ENV_KEYS = ["HOME", "USERPROFILE", "XDG_CONFIG_HOME"];
const savedEnv = {};
let home;
let root;

beforeAll(() => {
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "rks-arch-shipped-home-")));
  for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.XDG_CONFIG_HOME = path.join(home, ".config");
});

afterAll(() => {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  fs.rmSync(home, { recursive: true, force: true });
});

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "rks-arch-shipped-root-")));
  fs.mkdirSync(path.join(root, "notes"), { recursive: true });
  fs.mkdirSync(path.join(root, ".rks"), { recursive: true });
  writeProjectJson({ id: "arch-shipped-fixture" });
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

function writeProjectJson(value) {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  fs.writeFileSync(path.join(root, ".rks", "project.json"), text);
}

function git(args) {
  const res = spawnSync("git", args, {
    cwd: root,
    encoding: "utf8",
    timeout: 15_000,
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1" },
  });
  if (res.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${res.stderr || res.stdout || res.error?.message}`);
  return res.stdout;
}

function commit(message) {
  git(["-c", "user.name=Fixture", "-c", "user.email=fixture@example.com", "-c", "commit.gpgsign=false", "commit", "-q", "--allow-empty", "-m", message]);
  return git(["rev-parse", "HEAD"]).trim();
}

function initRepo(branch = "staging") {
  git(["init", "-q", "-b", branch]);
  commit("chore: fixture root commit");
}

function writeNote(id, phase, extra = "") {
  const p = path.join(root, "notes", `${id}.md`);
  const lines = [
    "---",
    `id: "${id}"`,
    'title: "Fixture"',
    "created: 1",
    "updated: 2",
    `phase: "${phase}"`,
    "targetFiles:",
    '  - path: "src/fixture.js"',
    '    op: "edit"',
  ];
  if (extra) lines.push(extra);
  lines.push("---", "", "## Problem", "", "Fixture body.", "");
  fs.writeFileSync(p, lines.join("\n"));
  return p;
}

const fmOf = (p) => parseFrontmatter(fs.readFileSync(p, "utf8")).data;

async function callVerdict(storyId, findings) {
  const r = createHandlerRegistry();
  registerGovernanceHandlers(r, passSchemas(), {
    getDendronContext: () => ({ notesDir: path.join(root, "notes"), projectRoot: root }),
    assertNotesDir: () => {},
    notePathFromFilename: (dir, id) => path.join(dir, `${id}.md`),
    commitDendronWriteResult: async ({ innerResult }) => innerResult,
    reconcileActiveScopeOnInit: () => ({ removed: false }),
  });
  const args = { projectId: "arch-shipped-unregistered", storyId, findings };
  const res = await r.lookupHandler("rks_arch_verdict")(args, { tool: "rks_arch_verdict", args, activeToken: null, governorToken: null });
  return JSON.parse(res.content[0].text);
}

const hasShippedCheck = (res) => Object.prototype.hasOwnProperty.call(res, "shippedCheck");

// AC10 log witness: every console.error call made during one handler call, joined per call, and the
// subset that names the story under review. The spy is restored before returning.
async function callVerdictCapturingErrors(storyId, findings) {
  const spy = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    const res = await callVerdict(storyId, findings);
    const lines = spy.mock.calls.map((c) => c.map(String).join(" "));
    return { res, lines, naming: lines.filter((l) => l.includes(storyId)) };
  } finally {
    spy.mockRestore();
  }
}

describe("rks_arch_verdict shipped-story exception", () => {
  it("a needs-revision verdict on a shipped arch-approved story keeps phase arch-approved, reports shippedCheck shipped and the guardrails-off gate refuses it", async () => {
    const id = "backlog.fix.shipped-fixture";
    initRepo("staging");
    const sha = commit(`feat: ship the fixture\n\nStory: ${id}`);
    const p = writeNote(id, "arch-approved", 'arch_verdict: "approved"');

    const res = await callVerdict(id, [F(1, "src/fixture.js")]);

    expect(res.ok).toBe(true);
    expect(res.verdict).toBe("needs-revision");
    expect(res.phase).toBe("arch-approved");
    expect(res.shippedCheck).toEqual({ status: "shipped", form: "trailer", commit: sha, branch: "staging", trailer: `Story: ${id}` });
    const fm = fmOf(p);
    expect(fm.arch_verdict).toBe("needs-revision");
    expect(fm.phase).toBe("arch-approved");
    const gate = classifyStoryGate({
      problemId: id,
      notePath: p,
      noteExists: true,
      phase: fm.phase,
      readError: null,
      archivedNotePath: null,
      branch: "staging",
      archVerdict: fm.arch_verdict,
    });
    expect(gate.ok).toBe(false);
    expect(gate.reason).toBe("story_not_ready");
  });

  it("the integration branch is read from .rks/project.json at the handler projectRoot", async () => {
    const id = "backlog.fix.shipped-on-release-line";
    initRepo("staging");
    git(["checkout", "-q", "-b", "release-line"]);
    const sha = commit(`feat: ship on the release line\n\nStory: ${id}`);
    git(["checkout", "-q", "staging"]);
    writeProjectJson({ id: "arch-shipped-fixture", branches: { integration: "release-line" } });
    const p = writeNote(id, "arch-approved", 'arch_verdict: "approved"');

    const res = await callVerdict(id, [F(1, "src/fixture.js")]);

    expect(res.ok).toBe(true);
    expect(res.phase).toBe("arch-approved");
    expect(res.shippedCheck).toEqual({ status: "shipped", form: "trailer", commit: sha, branch: "release-line", trailer: `Story: ${id}` });
    expect(fmOf(p).phase).toBe("arch-approved");
  });

  it("with no git repository at the root the phase returns to ready and shippedCheck is unreadable", async () => {
    const id = "backlog.fix.no-git-fixture";
    const p = writeNote(id, "arch-approved", 'arch_verdict: "approved"');

    const { res, naming } = await callVerdictCapturingErrors(id, [F(1, "src/fixture.js")]);

    expect(res.ok).toBe(true);
    expect(res.verdict).toBe("needs-revision");
    expect(res.phase).toBe("ready");
    const fm = fmOf(p);
    expect(fm.phase).toBe("ready");
    expect(fm.arch_verdict).toBe("needs-revision");
    expect(res.shippedCheck.status).toBe("unreadable");
    expect(res.shippedCheck.status).not.toBe("not_shipped");
    expect(typeof res.shippedCheck.detail).toBe("string");
    expect(res.shippedCheck.detail.length).toBeGreaterThan(0);
    expect(naming).toHaveLength(1);
    expect(naming[0]).toContain(res.shippedCheck.branch ?? "<unresolved>");
    expect(naming[0]).toContain(res.shippedCheck.detail);
    expect(naming[0]).toMatch(/retract/);
    expect(naming[0]).toContain("ready");
  });

  it("when the configured integration branch does not exist the phase returns to ready and shippedCheck is unreadable", async () => {
    const id = "backlog.fix.missing-branch-fixture";
    initRepo("staging");
    commit(`feat: ship on staging only\n\nStory: ${id}`);
    writeProjectJson({ id: "arch-shipped-fixture", branches: { integration: "no-such-branch" } });
    const p = writeNote(id, "arch-approved", 'arch_verdict: "approved"');

    const { res, naming } = await callVerdictCapturingErrors(id, [F(1, "src/fixture.js")]);

    expect(res.ok).toBe(true);
    expect(res.phase).toBe("ready");
    expect(fmOf(p).phase).toBe("ready");
    expect(res.shippedCheck.status).toBe("unreadable");
    expect(res.shippedCheck.branch).toBe("no-such-branch");
    expect(typeof res.shippedCheck.detail).toBe("string");
    expect(res.shippedCheck.detail.length).toBeGreaterThan(0);
    expect(naming).toHaveLength(1);
    expect(naming[0]).toContain("no-such-branch");
    expect(naming[0]).toContain(res.shippedCheck.detail);
    expect(naming[0]).toMatch(/retract/);
    expect(naming[0]).toContain("ready");
  });

  it("when .rks/project.json does not parse the phase returns to ready and shippedCheck is unreadable", async () => {
    const id = "backlog.fix.bad-config-fixture";
    initRepo("staging");
    commit(`feat: ship the fixture\n\nStory: ${id}`);
    writeProjectJson("{ this is not json");
    const p = writeNote(id, "arch-approved", 'arch_verdict: "approved"');

    const { res, naming } = await callVerdictCapturingErrors(id, [F(1, "src/fixture.js")]);

    expect(res.ok).toBe(true);
    expect(res.phase).toBe("ready");
    expect(fmOf(p).phase).toBe("ready");
    expect(res.shippedCheck.status).toBe("unreadable");
    expect(typeof res.shippedCheck.detail).toBe("string");
    expect(res.shippedCheck.detail.length).toBeGreaterThan(0);
    expect(naming).toHaveLength(1);
    expect(naming[0]).toContain("<unresolved>");
    expect(naming[0]).toContain(res.shippedCheck.detail);
    expect(naming[0]).toMatch(/retract/);
    expect(naming[0]).toContain("ready");
  });

  it("a story shipped by a pre-0.66 exec commit (subject exactly feat(exec): <id>, no trailer) keeps phase arch-approved and reports form legacy_exec_subject", async () => {
    const id = "backlog.fix.legacy-shipped-fixture";
    initRepo("staging");
    const sha = commit(`feat(exec): ${id}`);
    const p = writeNote(id, "arch-approved", 'arch_verdict: "approved"');

    const res = await callVerdict(id, [F(1, "src/fixture.js")]);

    expect(res.ok).toBe(true);
    expect(res.verdict).toBe("needs-revision");
    expect(res.phase).toBe("arch-approved");
    expect(res.shippedCheck).toEqual({ status: "shipped", form: "legacy_exec_subject", commit: sha, branch: "staging", subject: `feat(exec): ${id}` });
    const fm = fmOf(p);
    expect(fm.arch_verdict).toBe("needs-revision");
    expect(fm.phase).toBe("arch-approved");
  });

  it("with neither a trailer nor an exact feat(exec) subject commit the phase returns to ready and shippedCheck is not_shipped with both forms checked", async () => {
    const id = "backlog.fix.not-shipped-fixture";
    initRepo("staging");
    commit(`feat: a longer sibling id\n\nStory: ${id}.child`);
    commit(`feat(exec): ${id}.child`);
    commit(`Revert feat(exec): ${id}`);
    const p = writeNote(id, "arch-approved", 'arch_verdict: "approved"');

    const res = await callVerdict(id, [F(1, "src/fixture.js")]);

    expect(res.ok).toBe(true);
    expect(res.phase).toBe("ready");
    expect(fmOf(p).phase).toBe("ready");
    expect(res.shippedCheck).toEqual({ status: "not_shipped", branch: "staging", formsChecked: ["trailer", "legacy_exec_subject"] });
  });

  it("an approved verdict runs no probe and its response has no shippedCheck key", async () => {
    const id = "backlog.fix.approved-fixture";
    initRepo("staging");
    commit(`feat: ship the fixture\n\nStory: ${id}`);
    const p = writeNote(id, "ready");

    const res = await callVerdict(id, []);

    expect(res.ok).toBe(true);
    expect(res.verdict).toBe("approved");
    expect(res.phase).toBe("arch-approved");
    expect(fmOf(p).phase).toBe("arch-approved");
    expect(hasShippedCheck(res)).toBe(false);
  });

  it("a needs-revision verdict on a story at draft, ready or executed runs no probe and has no shippedCheck key", async () => {
    initRepo("staging");
    const observed = [];
    for (const phase of ["draft", "ready", "executed"]) {
      const id = `backlog.fix.other-phase-${phase}`;
      commit(`feat: ship ${id}\n\nStory: ${id}`);
      const p = writeNote(id, phase);
      const res = await callVerdict(id, [F(1, "src/fixture.js")]);
      observed.push({ phase, ok: res.ok, verdict: res.verdict, responsePhase: res.phase, diskPhase: fmOf(p).phase, shippedCheck: hasShippedCheck(res) });
    }
    expect(observed).toEqual([
      { phase: "draft", ok: true, verdict: "needs-revision", responsePhase: "draft", diskPhase: "draft", shippedCheck: false },
      { phase: "ready", ok: true, verdict: "needs-revision", responsePhase: "ready", diskPhase: "ready", shippedCheck: false },
      { phase: "executed", ok: true, verdict: "needs-revision", responsePhase: "executed", diskPhase: "executed", shippedCheck: false },
    ]);
  });

  it("the unreadable-probe console.error line is written on no path where the probe read git or did not run", async () => {
    initRepo("staging");
    const trailerId = "backlog.fix.log-shipped-trailer";
    const legacyId = "backlog.fix.log-shipped-legacy";
    const notShippedId = "backlog.fix.log-not-shipped";
    const approvedId = "backlog.fix.log-approved";
    commit(`feat: ship the fixture\n\nStory: ${trailerId}`);
    commit(`feat(exec): ${legacyId}`);
    commit(`feat: ship the fixture\n\nStory: ${approvedId}`);
    for (const phase of ["draft", "ready", "executed"]) commit(`feat: ship\n\nStory: backlog.fix.log-other-${phase}`);
    const cases = [
      { id: trailerId, phase: "arch-approved", extra: 'arch_verdict: "approved"', findings: [F(1, "src/fixture.js")] },
      { id: legacyId, phase: "arch-approved", extra: 'arch_verdict: "approved"', findings: [F(1, "src/fixture.js")] },
      { id: notShippedId, phase: "arch-approved", extra: 'arch_verdict: "approved"', findings: [F(1, "src/fixture.js")] },
      { id: approvedId, phase: "ready", extra: "", findings: [] },
      { id: "backlog.fix.log-other-draft", phase: "draft", extra: "", findings: [F(1, "src/fixture.js")] },
      { id: "backlog.fix.log-other-ready", phase: "ready", extra: "", findings: [F(1, "src/fixture.js")] },
      { id: "backlog.fix.log-other-executed", phase: "executed", extra: "", findings: [F(1, "src/fixture.js")] },
    ];
    const observed = [];
    for (const c of cases) {
      writeNote(c.id, c.phase, c.extra);
      const { res, naming } = await callVerdictCapturingErrors(c.id, c.findings);
      observed.push({ id: c.id, ok: res.ok, status: res.shippedCheck ? res.shippedCheck.status : null, linesNamingStory: naming.length });
    }
    expect(observed).toEqual([
      { id: trailerId, ok: true, status: "shipped", linesNamingStory: 0 },
      { id: legacyId, ok: true, status: "shipped", linesNamingStory: 0 },
      { id: notShippedId, ok: true, status: "not_shipped", linesNamingStory: 0 },
      { id: approvedId, ok: true, status: null, linesNamingStory: 0 },
      { id: "backlog.fix.log-other-draft", ok: true, status: null, linesNamingStory: 0 },
      { id: "backlog.fix.log-other-ready", ok: true, status: null, linesNamingStory: 0 },
      { id: "backlog.fix.log-other-executed", ok: true, status: null, linesNamingStory: 0 },
    ]);
  });
});

describe("rks_arch_verdict description states the shipped-story exception", () => {
  const PINNED = [
    "a needs-revision verdict on a story at phase arch-approved returns its phase to ready",
    "planned, executing and executed are not demoted",
  ];

  it("TOOL_DESCRIPTION names the exception and shippedCheck and keeps the pinned retraction phrases", () => {
    expect(TOOL_DESCRIPTION).toContain("Shipped-story exception");
    expect(TOOL_DESCRIPTION).toContain("shippedCheck");
    expect(TOOL_DESCRIPTION).toContain("Story: <storyId>");
    expect(TOOL_DESCRIPTION).toContain("feat(exec): <storyId>");
    expect(TOOL_DESCRIPTION).toContain(PINNED[0]);
    expect(TOOL_DESCRIPTION).toContain(PINNED[1]);
  });

  it("the surface golden rks_arch_verdict description names the exception and shippedCheck and keeps the pinned phrases", () => {
    const golden = fs.readFileSync(path.join(REPO_ROOT, "tests", "integration", "fixtures", "mcp-surface.golden.json"), "utf8");
    const line = golden.split("\n").find((l) => l.includes("Record an ARCH review's findings and receive the computed verdict"));
    expect(line).toBeDefined();
    expect(line).toContain("Shipped-story exception");
    expect(line).toContain("shippedCheck");
    expect(line).toContain("Story: <storyId>");
    expect(line).toContain("feat(exec): <storyId>");
    expect(line).toContain(PINNED[0]);
    expect(line).toContain(PINNED[1]);
  });
});
