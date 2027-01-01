/**
 * backlog.fix.offrail-ship-halts-on-incomplete-hook-deploy: the hook_deploy_incomplete halt against the REAL sync.
 *
 * scripts/sync-hooks.mjs is deliberately NOT mocked here: these cases prove the halt, and the ship that is not
 * halted, against the real syncAll, checkDrift and checkOrphans and the post-deploy check. Fault-injection cases
 * that need a mocked sync live in tests/integration/offrail-ship-hook-deploy-halt-mocked-sync.test.mjs (vi.mock is
 * file-scoped). commitAndEmbed makes a real commit so the shipped commit can be read back from git.
 *
 * Fixtures are temp git repos under os.tmpdir(), removed after each test. HOME is a temp dir, GIT_CONFIG_GLOBAL is
 * unset and GIT_CONFIG_NOSYSTEM is set for every git spawn this file makes or causes. Every spawn has a timeout.
 *
 * Run:
 *   npx vitest run --config vitest.config.mock.mjs tests/integration/offrail-ship-halts-on-incomplete-hook-deploy.test.mjs
 */
import { describe, it, expect, vi, beforeEach, afterEach, beforeAll, afterAll } from "vitest";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawnSync } from "node:child_process";
import { approvedEditBlocks } from "../helpers/approved-edit-block.mjs";

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

vi.mock("../../packages/mcp-rks/src/server/git-tools.mjs", () => ({
  runGitPR: vi.fn().mockResolvedValue({ ok: true, url: "https://example.test/pr/1", number: 1 }),
  runStagingMerge: vi.fn().mockResolvedValue({ ok: true }),
  runCycleComplete: vi.fn().mockResolvedValue({ ok: true, branch: "staging" }),
}));

// A REAL commit, so the shipped commit can be inspected, without the RAG embed the real helper runs.
vi.mock("../../packages/mcp-rks/src/shared/commit-and-embed.mjs", async () => {
  const { spawnSync: sp } = await import("node:child_process");
  return {
    commitAndEmbed: vi.fn(async (projectRoot, message) => {
      sp("git", ["commit", "-m", message], { cwd: projectRoot, encoding: "utf8", timeout: 60_000 });
      const head = sp("git", ["rev-parse", "HEAD"], { cwd: projectRoot, encoding: "utf8", timeout: 60_000 });
      return { commitId: (head.stdout || "").trim(), ragEmbedWarning: null };
    }),
  };
});

const { guardrailsOff, guardrailsOn } = await import("../../packages/mcp-rks/src/server/guardrails-audit.mjs");
const { commitAndEmbed } = await import("../../packages/mcp-rks/src/shared/commit-and-embed.mjs");

const PROBLEM_ID = "test-hook-deploy-halt-e2e-story";
const CANONICAL = "packages/hooks/write/probe-hook.mjs";
const READ_CANONICAL = "packages/hooks/read/probe-read-hook.mjs";
const DEPLOYED = ".routekit/hooks/write/probe-hook.mjs";
const TEMPLATE = "templates/generic/.routekit/hooks/write/probe-hook.mjs";
const ORPHAN = ".routekit/hooks/write/orphan-only.mjs";
// The non-hook session edits a path under packages/ but outside packages/hooks/. A fixture with no
// .rks/project.json takes the default off-rail admission (RKS_CORE_PATTERNS), which refuses a story whose only
// target is README.md with non_core_work, so no session would open and guardrailsOn would never ship.
const NON_HOOK = "packages/app/probe.txt";

// The env is built from process.env at spawn time, so it carries the temp HOME and GIT_CONFIG_NOSYSTEM.
const GIT_ENV = () => ({
  ...process.env,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "test",
  GIT_AUTHOR_EMAIL: "test@test.com",
  GIT_COMMITTER_NAME: "test",
  GIT_COMMITTER_EMAIL: "test@test.com",
});

let savedEnv;
let tempHome;
beforeAll(() => {
  savedEnv = {
    HOME: process.env.HOME,
    XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
    GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL,
    GIT_CONFIG_NOSYSTEM: process.env.GIT_CONFIG_NOSYSTEM,
  };
  tempHome = fs.mkdtempSync(path.join(os.tmpdir(), "rks-hook-halt-e2e-home-"));
  process.env.HOME = tempHome;
  process.env.XDG_CONFIG_HOME = path.join(tempHome, ".config");
  process.env.GIT_CONFIG_NOSYSTEM = "1";
  delete process.env.GIT_CONFIG_GLOBAL;
});
afterAll(() => {
  for (const [key, value] of Object.entries(savedEnv || {})) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  if (tempHome) fs.rmSync(tempHome, { recursive: true, force: true });
});

function git(args, cwd) {
  return spawnSync("git", args, { cwd, encoding: "utf8", timeout: 60_000, env: GIT_ENV() });
}

function writeFile(root, rel, text) {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), text);
}

/**
 * Temp project whose canonical packages/hooks, deployed .routekit/hooks and template copy all match at t0.
 * withOrphan adds a COMMITTED deployed-only hook that packages/hooks does not hold.
 */
function makeProject({ withOrphan = false, targets, body }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "rks-hook-deploy-halt-e2e-"));
  writeFile(root, DEPLOYED, "// v1\n");
  writeFile(root, ".routekit/hooks/read/probe-read-hook.mjs", "// read v1\n");
  if (withOrphan) writeFile(root, ORPHAN, "// deployed-only orphan\n");
  writeFile(
    root,
    ".routekit/hooks-manifest.json",
    JSON.stringify({ "probe-hook": { tier: "write" }, "probe-read-hook": { tier: "read" } }, null, 2),
  );
  writeFile(root, CANONICAL, "// v1\n");
  writeFile(root, READ_CANONICAL, "// read v1\n");
  writeFile(root, TEMPLATE, "// v1\n");
  writeFile(root, "templates/generic/.routekit/hooks/read/probe-read-hook.mjs", "// read v1\n");
  writeFile(root, "README.md", "# fixture\n");
  writeFile(root, NON_HOOK, "probe v1\n");
  // Keep the off-rail enforcement gate from calling a live reviewer.
  writeFile(root, ".rks/review-policy.yaml", "# Fixture: no live reviewer.\nenabled: false\n");
  const targetLines = targets.flatMap((t) => [`  - path: "${t.path}"`, `    op: "${t.op}"`]);
  writeFile(
    root,
    `notes/${PROBLEM_ID}.md`,
    ["---", `id: "${PROBLEM_ID}"`, 'title: "hook deploy halt e2e fixture"', 'phase: "arch-approved"', "targetFiles:", ...targetLines, "---", "", body].join("\n"),
  );
  git(["init", "-b", "staging"], root);
  git(["config", "user.email", "test@test.com"], root);
  git(["config", "user.name", "test"], root);
  git(["add", "-A"], root);
  git(["commit", "-m", "init"], root);
  return root;
}

function cleanup(root) {
  try {
    fs.rmSync(root, { recursive: true, force: true });
  } catch {
    /* best-effort */
  }
}

const headOf = (root) => git(["rev-parse", "HEAD"], root).stdout.trim();
const committedPaths = (root, commitId) =>
  String(git(["show", "--name-only", "--pretty=format:", commitId], root).stdout || "")
    .split("\n")
    .map((s) => s.trim())
    .filter(Boolean);

describe("offrail ship hook deploy halt end-to-end", () => {
  let dir = null;

  beforeEach(() => {
    commitAndEmbed.mockClear();
    dir = null;
  });

  afterEach(() => {
    if (dir) cleanup(dir);
    dir = null;
  });

  it("halts on a post-deploy mismatch from a deployed-only orphan", async () => {
    const written = "// v2 ORPHAN_HALT\n";
    dir = makeProject({
      withOrphan: true,
      targets: [{ path: CANONICAL, op: "edit" }],
      body: approvedEditBlocks([{ path: CANONICAL, base: "// v1\n", written }]),
    });
    await guardrailsOff(dir, "orphan halt", "all", PROBLEM_ID);
    const before = headOf(dir);
    writeFile(dir, CANONICAL, written);

    const res = await guardrailsOn(dir);
    const issues = res.hookDeploy?.postDeploy?.issues || [];

    expect(res.hookDeploy.synced).toBe(true);
    expect(res.hookDeploy.postDeploy.ok).toBe(false);
    expect(issues.some((i) => i.includes("orphan-only.mjs"))).toBe(true);
    expect(res.message).toContain("orphan-only.mjs");
    expect(res.haltReason).toBe("hook_deploy_incomplete");
    expect(res.autoShipped).toBe(false);
    expect(headOf(dir)).toBe(before);
    expect(commitAndEmbed).not.toHaveBeenCalled();
  });

  it("halts when the session removed the whole packages/hooks directory", async () => {
    dir = makeProject({
      targets: [{ path: CANONICAL, op: "delete" }, { path: READ_CANONICAL, op: "delete" }],
      body: "The session removes the canonical hook source; there is no edit or create target.\n",
    });
    await guardrailsOff(dir, "canonical source removed", "all", PROBLEM_ID);
    const before = headOf(dir);
    fs.rmSync(path.join(dir, "packages", "hooks"), { recursive: true, force: true });

    const res = await guardrailsOn(dir);

    expect(res.hookDeploy.skipped).toBe("no_canonical_hooks_source");
    expect(res.haltReason).toBe("hook_deploy_incomplete");
    expect(res.autoShipped).toBe(false);
    expect(headOf(dir)).toBe(before);
    expect(commitAndEmbed).not.toHaveBeenCalled();
  });

  it("halts on a post-deploy orphan when the session only deletes one hook source file", async () => {
    dir = makeProject({
      targets: [{ path: READ_CANONICAL, op: "delete" }],
      body: "The session deletes one canonical hook source file; there is no edit or create target.\n",
    });
    const off = await guardrailsOff(dir, "one hook source deleted", "all", PROBLEM_ID);
    const before = headOf(dir);
    fs.rmSync(path.join(dir, READ_CANONICAL), { force: true });

    const res = await guardrailsOn(dir);
    const issues = res.hookDeploy?.postDeploy?.issues || [];

    expect(off.ok).toBe(true);
    expect(fs.existsSync(path.join(dir, READ_CANONICAL))).toBe(false);
    expect(res.changedFiles).toContain(READ_CANONICAL);
    expect(res.hookDeploy.synced).toBe(true);
    expect(res.hookDeploy.postDeploy.ok).toBe(false);
    expect(issues.some((i) => i.includes("probe-read-hook.mjs"))).toBe(true);
    expect(res.haltReason).toBe("hook_deploy_incomplete");
    expect(res.autoShipped).toBe(false);
    expect(headOf(dir)).toBe(before);
    expect(commitAndEmbed).not.toHaveBeenCalled();
  });

  it("a non-hook session ships despite pre-existing hook drift", async () => {
    const written = "probe v2\n";
    dir = makeProject({
      withOrphan: true,
      targets: [{ path: NON_HOOK, op: "edit" }],
      body: approvedEditBlocks([{ path: NON_HOOK, base: "probe v1\n", written }]),
    });
    const off = await guardrailsOff(dir, "non-hook session with drift", "all", PROBLEM_ID);
    writeFile(dir, NON_HOOK, written);

    const res = await guardrailsOn(dir);
    const commitStep = (res.shipSteps || []).find((s) => s.step === "commit");

    expect(off.ok).toBe(true);
    expect(res.ok).toBe(true);
    expect(res.haltReason ?? null).toBeNull();
    expect(commitStep).toBeDefined();
    expect(res.hookDeploy.skipped).toBe("session_did_not_touch_canonical_hooks");
    expect(res.hookDeploy.drift.ok).toBe(false);
  });

  it("a complete hook deploy ships with deployed and template copies in the same commit", async () => {
    const written = "// v2 CLEAN_DEPLOY\n";
    dir = makeProject({
      targets: [{ path: CANONICAL, op: "edit" }],
      body: approvedEditBlocks([{ path: CANONICAL, base: "// v1\n", written }]),
    });
    await guardrailsOff(dir, "clean deploy", "all", PROBLEM_ID);
    writeFile(dir, CANONICAL, written);

    const res = await guardrailsOn(dir);
    const commitStep = (res.shipSteps || []).find((s) => s.step === "commit");
    const files = commitStep?.commitId ? committedPaths(dir, commitStep.commitId) : [];

    expect(res.haltReason ?? null).toBeNull();
    expect(res.hookDeploy.synced).toBe(true);
    expect(res.hookDeploy.postDeploy.ok).toBe(true);
    expect(commitStep?.commitId).toBeTruthy();
    expect(files).toContain(CANONICAL);
    expect(files).toContain(DEPLOYED);
    expect(files).toContain(TEMPLATE);
  });
});
