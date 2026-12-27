/**
 * backlog.fix.hook-deploy-drift-measured-after-sync — hookDeploy.drift against the REAL sync.
 *
 * scripts/sync-hooks.mjs is deliberately NOT mocked here: these tests prove that the
 * reported drift describes the hook trees as they are after guardrailsOn returns, using
 * the real checkDrift / checkOrphans / syncAll. Call-order and fault-injection
 * assertions that need a mocked sync live in
 * tests/unit/hook-deploy-drift-measured-after-sync.test.mjs (vi.mock is file-scoped).
 *
 * Fixtures are temp git repos under os.tmpdir(), removed in afterEach. Every git spawn
 * carries an explicit timeout. Nothing outside the temp dir is read or written.
 *
 * Run:
 *   npx vitest run --config vitest.config.mock.mjs tests/integration/hook-deploy-drift-measured-after-sync.test.mjs
 */
import { describe, it, expect, vi, beforeEach, afterEach, beforeAll, afterAll } from "vitest";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawnSync } from "node:child_process";
import { checkDrift, checkOrphans } from "../../scripts/sync-hooks.mjs";
import { approvedEditBlocks } from "../helpers/approved-edit-block.mjs";

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

vi.mock("../../packages/mcp-rks/src/server/git-tools.mjs", () => ({
  runGitPR: vi.fn().mockResolvedValue({ ok: true, url: "https://example.test/pr/1", number: 1 }),
  runStagingMerge: vi.fn().mockResolvedValue({ ok: true }),
  runCycleComplete: vi.fn().mockResolvedValue({ ok: true, branch: "staging" }),
}));

vi.mock("../../packages/mcp-rks/src/shared/commit-and-embed.mjs", () => ({
  commitAndEmbed: vi.fn().mockResolvedValue({ commitId: "mockcommit123", ragEmbedWarning: null }),
}));

const { guardrailsOff, guardrailsOn } = await import(
  "../../packages/mcp-rks/src/server/guardrails-audit.mjs"
);

const PROBLEM_ID = "test-hook-drift-real-sync-story";
const DEPLOYED_HOOK = path.join(".routekit", "hooks", "write", "probe-hook.mjs");
const CANONICAL_HOOK = path.join("packages", "hooks", "write", "probe-hook.mjs");
const ORPHAN_HOOK = path.join(".routekit", "hooks", "write", "orphan-only.mjs");

// The env is built from process.env at spawn time, so it carries the file's temp HOME.
const GIT_ENV = () => ({
  ...process.env,
  GIT_AUTHOR_NAME: "test",
  GIT_AUTHOR_EMAIL: "test@test.com",
  GIT_COMMITTER_NAME: "test",
  GIT_COMMITTER_EMAIL: "test@test.com",
});

// HOME (with XDG_CONFIG_HOME inside it, and GIT_CONFIG_GLOBAL unset) is a temp dir for every git spawn this
// file makes or causes; code under test inherits process.env. Set before any spawn, restored after the file
// (deleted when it was unset), and the temp dir removed.
let sweepSavedHome;
let sweepSavedEnv;
let sweepTempHome;
beforeAll(() => {
  sweepSavedHome = process.env.HOME;
  sweepSavedEnv = { XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL };
  sweepTempHome = fs.mkdtempSync(path.join(os.tmpdir(), "rks-git-env-home-"));
  process.env.HOME = sweepTempHome;
  process.env.XDG_CONFIG_HOME = path.join(sweepTempHome, ".config");
  delete process.env.GIT_CONFIG_GLOBAL;
});
afterAll(() => {
  if (sweepSavedHome === undefined) delete process.env.HOME; else process.env.HOME = sweepSavedHome;
  for (const [key, value] of Object.entries(sweepSavedEnv || {})) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  if (sweepTempHome) fs.rmSync(sweepTempHome, { recursive: true, force: true });
});

function git(args, cwd) {
  return spawnSync("git", args, { cwd, encoding: "utf8", timeout: 120_000, env: GIT_ENV() });
}

/**
 * Temp project whose canonical packages/hooks and deployed .routekit/hooks match at t0.
 * withOrphan adds a COMMITTED deployed-only hook with no packages/hooks source.
 * written is the canonical hook content the row writes in-session; the fixture note approves exactly
 * that change over the committed "// v1\n", because guardrailsOff refuses an existing edit target with
 * no approved block (anchor_only_edit_target).
 */
function makeTempProject({ withOrphan = false, written = "// v2\n" } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rks-hook-drift-real-"));

  const hooksDir = path.join(dir, ".routekit", "hooks");
  fs.mkdirSync(path.join(hooksDir, "write"), { recursive: true });
  fs.mkdirSync(path.join(hooksDir, "read"), { recursive: true });
  fs.writeFileSync(path.join(dir, DEPLOYED_HOOK), "// v1\n");
  fs.writeFileSync(path.join(hooksDir, "read", "probe-read-hook.mjs"), "// read v1\n");
  if (withOrphan) {
    fs.writeFileSync(path.join(dir, ORPHAN_HOOK), "// deployed-only orphan\n");
  }
  fs.writeFileSync(
    path.join(dir, ".routekit", "hooks-manifest.json"),
    JSON.stringify({ "probe-hook": { tier: "write" }, "probe-read-hook": { tier: "read" } }, null, 2),
  );

  fs.mkdirSync(path.join(dir, "packages", "hooks", "write"), { recursive: true });
  fs.mkdirSync(path.join(dir, "packages", "hooks", "read"), { recursive: true });
  fs.writeFileSync(path.join(dir, CANONICAL_HOOK), "// v1\n");
  fs.writeFileSync(path.join(dir, "packages", "hooks", "read", "probe-read-hook.mjs"), "// read v1\n");

  fs.mkdirSync(path.join(dir, ".rks"), { recursive: true });
  // Keep the off-rail enforcement gate from calling a live reviewer.
  fs.writeFileSync(
    path.join(dir, ".rks", "review-policy.yaml"),
    "# Fixture: keep the off-rail enforcement gate from calling a live reviewer.\nenabled: false\n",
  );
  fs.writeFileSync(path.join(dir, "README.md"), "# fixture\n");

  const notesDir = path.join(dir, "notes");
  fs.mkdirSync(notesDir, { recursive: true });
  fs.writeFileSync(
    path.join(notesDir, `${PROBLEM_ID}.md`),
    [
      "---",
      `id: "${PROBLEM_ID}"`,
      'title: "hook drift real sync fixture"',
      'phase: "arch-approved"',
      "targetFiles:",
      '  - path: "packages/hooks/write/probe-hook.mjs"',
      '    op: "edit"',
      "---",
      "",
      approvedEditBlocks([{ path: "packages/hooks/write/probe-hook.mjs", base: "// v1\n", written }]),
    ].join("\n"),
  );

  git(["init", "-b", "staging"], dir);
  git(["config", "user.email", "test@test.com"], dir);
  git(["config", "user.name", "test"], dir);
  git(["add", "-A"], dir);
  git(["commit", "-m", "init"], dir);

  return dir;
}

function cleanup(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    /* best-effort */
  }
}

describe("hookDeploy drift against the real sync", () => {
  let dir;

  beforeEach(() => {
    dir = makeTempProject();
  });

  afterEach(() => {
    cleanup(dir);
  });

  it("reports post-sync drift ok when the sync fixed a deployed content difference", async () => {
    cleanup(dir);
    dir = makeTempProject({ written: "// v2 CONTENT_DRIFT_SENTINEL\n" });

    await guardrailsOff(dir, "content drift fixed by sync", "all", PROBLEM_ID);
    fs.writeFileSync(path.join(dir, CANONICAL_HOOK), "// v2 CONTENT_DRIFT_SENTINEL\n");

    // Precondition: the canonical edit differs from the deployed fixture content.
    const committedDeployed = git(["show", `HEAD:${DEPLOYED_HOOK.split(path.sep).join("/")}`], dir);
    expect(committedDeployed.status).toBe(0);
    expect(fs.readFileSync(path.join(dir, CANONICAL_HOOK), "utf8")).not.toBe(committedDeployed.stdout);

    const result = await guardrailsOn(dir, { skipAutoShip: true });
    const hd = result.hookDeploy;

    expect(result.ok).toBe(true);
    expect(hd.synced).toBe(true);
    expect(hd.drift.ok).toBe(true);
    expect(hd.drift.measuredAt).toBe("after_sync");
    expect(typeof hd.drift.canonicalCount).toBe("number");
    const probeContentDrift = hd.drift.issues.filter(
      (i) => i.includes("content drift") && i.includes("probe-hook.mjs"),
    );
    expect(probeContentDrift).toEqual([]);

    const deployedBytes = fs.readFileSync(path.join(dir, DEPLOYED_HOOK));
    const canonicalBytes = fs.readFileSync(path.join(dir, CANONICAL_HOOK));
    expect(deployedBytes.equals(canonicalBytes)).toBe(true);
  });

  it("still reports a deployed-only orphan that survives the sync", async () => {
    cleanup(dir);
    dir = makeTempProject({ withOrphan: true, written: "// v2 ORPHAN_CASE\n" });

    await guardrailsOff(dir, "orphan survives sync", "all", PROBLEM_ID);
    fs.writeFileSync(path.join(dir, CANONICAL_HOOK), "// v2 ORPHAN_CASE\n");

    const result = await guardrailsOn(dir, { skipAutoShip: true });
    const hd = result.hookDeploy;

    expect(result.ok).toBe(true);
    expect(hd.synced).toBe(true);
    expect(hd.drift.ok).toBe(false);
    expect(hd.drift.measuredAt).toBe("after_sync");
    const orphanIssues = hd.drift.issues.filter(
      (i) =>
        i.includes("[.routekit/hooks]") &&
        i.includes("orphan (deployed-only") &&
        i.includes("orphan-only.mjs"),
    );
    expect(orphanIssues.length).toBeGreaterThan(0);
    expect(fs.existsSync(path.join(dir, ORPHAN_HOOK))).toBe(true);
  });

  it("labels the single read-only measurement no_sync when no sync ran", async () => {
    await guardrailsOff(dir, "no sync", "all", PROBLEM_ID);
    fs.writeFileSync(path.join(dir, "README.md"), "# touched, but not a hook\n");

    const result = await guardrailsOn(dir, { skipAutoShip: true });
    const hd = result.hookDeploy;

    expect(result.ok).toBe(true);
    expect(hd.skipped).toBe("session_did_not_touch_canonical_hooks");
    expect(hd.synced).toBe(false);
    expect(hd.drift.measuredAt).toBe("no_sync");

    // One read-only measurement, computed here with the real checks and production prefixes.
    const src = path.join(dir, "packages", "hooks");
    const projectHooks = path.join(dir, ".routekit", "hooks");
    const templateHooks = path.join(dir, "templates", "generic", ".routekit", "hooks");
    const templateDrift = checkDrift(src, templateHooks);
    const projectOrphans = checkOrphans(src, projectHooks);
    const templateOrphans = checkOrphans(src, templateHooks);
    const expectedIssues = [
      ...templateDrift.issues.map((i) => `[canonical<->template] ${i}`),
      ...projectOrphans.issues.map((i) => `[.routekit/hooks] ${i}`),
      ...templateOrphans.issues.map((i) => `[templates/generic/.routekit/hooks] ${i}`),
    ];

    expect(hd.drift.ok).toBe(templateDrift.ok && projectOrphans.ok && templateOrphans.ok);
    expect(hd.drift.issues).toEqual(expectedIssues);
  });
});
