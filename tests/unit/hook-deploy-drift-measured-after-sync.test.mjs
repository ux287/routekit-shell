/**
 * backlog.fix.hook-deploy-drift-measured-after-sync — drift measurement timing, mocked sync.
 *
 * scripts/sync-hooks.mjs is mocked with ROUND-AWARE drift checks: a check invoked before
 * syncAll returns the first-round result (which can carry the PRE_SYNC_ONLY_ISSUE
 * sentinel), and a check invoked after syncAll returns the second-round result. A
 * call-sequence recorder pins WHEN each check ran relative to the sync. Switches force
 * the off-rail self-skip, a throwing sync and a throwing post-sync re-check.
 *
 * The unmocked end-to-end proof lives in
 * tests/integration/hook-deploy-drift-measured-after-sync.test.mjs: vi.mock is
 * file-scoped, so the two cannot share a file.
 *
 * Fixtures are temp git repos under os.tmpdir(), removed in afterEach. Every git spawn
 * carries an explicit timeout. Nothing outside the temp dir is read or written.
 *
 * Run:
 *   npx vitest run --config vitest.config.unit.mjs tests/unit/hook-deploy-drift-measured-after-sync.test.mjs
 */
import { describe, it, expect, vi, beforeEach, afterEach, beforeAll, afterAll } from "vitest";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawnSync } from "node:child_process";
import { approvedEditBlocks } from "../helpers/approved-edit-block.mjs";

// Real guardrailsOff -> guardrailsOn cycles against a git repo exceed vitest's 5s default.
vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

const SENTINEL = "PRE_SYNC_ONLY_ISSUE";

// --- instrumentation state (module scope; reset in beforeEach) ---
const callLog = [];
const checkResults = [];
const knobs = {
  firstRound: "sentinel",
  forceOffRail: false,
  syncThrows: false,
  recheckThrows: false,
};

function resetInstrumentation() {
  callLog.length = 0;
  checkResults.length = 0;
  knobs.firstRound = "sentinel";
  knobs.forceOffRail = false;
  knobs.syncThrows = false;
  knobs.recheckThrows = false;
}

function treeTag(dest) {
  return String(dest).includes(path.join("templates", "generic")) ? "template" : "project";
}

function firstRoundDrift() {
  if (knobs.firstRound === "tagged") {
    return { ok: false, issues: ["DRIFT_ISSUE"], srcCount: 1, destCount: 1 };
  }
  return {
    ok: false,
    issues: [`${SENTINEL} content differs: write/probe-hook.mjs`],
    srcCount: 1,
    destCount: 1,
  };
}

function firstRoundOrphans(dest) {
  if (knobs.firstRound === "tagged") {
    return { ok: false, issues: [`ORPHAN_ISSUE_${treeTag(dest)}`], destCount: 1 };
  }
  return {
    ok: false,
    issues: [`${SENTINEL} content drift (deployed != packages/hooks): write/probe-hook.mjs`],
    destCount: 1,
  };
}

/**
 * Record one drift-check call. A call made after syncAll has been invoked is a
 * second-round (post-sync) call: it throws when recheckThrows is set, and otherwise
 * returns the clean second-round result.
 */
function recordCheck(fn, dest, makeFirstRound, makeSecondRound) {
  const afterSync = callLog.includes("syncAll");
  callLog.push(fn);
  if (afterSync && knobs.recheckThrows) {
    throw new Error("simulated recheck failure");
  }
  const out = afterSync ? makeSecondRound() : makeFirstRound();
  checkResults.push({ fn, dest, afterSync, result: out });
  return out;
}

vi.mock("../../scripts/sync-hooks.mjs", () => ({
  isOffRailActive: vi.fn(
    (root) => knobs.forceOffRail || fs.existsSync(path.join(root, ".routekit", "hooks.bak")),
  ),
  syncAll: vi.fn((args) => {
    callLog.push("syncAll");
    if (knobs.syncThrows) {
      throw new Error("simulated sync failure");
    }
    return {
      projectSynced: args.offRailActive ? null : ["write/probe-hook.mjs"],
      templateSynced: ["write/probe-hook.mjs"],
      skippedProject: Boolean(args.offRailActive),
    };
  }),
  checkDrift: vi.fn((src, dest) =>
    recordCheck("checkDrift", dest, firstRoundDrift, () => ({
      ok: true,
      issues: [],
      srcCount: 1,
      destCount: 1,
    })),
  ),
  checkOrphans: vi.fn((src, dest) =>
    recordCheck(
      "checkOrphans",
      dest,
      () => firstRoundOrphans(dest),
      () => ({ ok: true, issues: [], destCount: 1 }),
    ),
  ),
  syncHooks: vi.fn(() => []),
  listFilesRecursive: vi.fn(() => []),
  pruneExtraFiles: vi.fn(() => ({ removed: [], kept: [] })),
}));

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

const PROBLEM_ID = "test-hook-drift-timing-story";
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

/** Temp project with a canonical packages/hooks source and a deployed .routekit/hooks tree. */
function makeTempProject() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rks-hook-drift-timing-"));

  const hooksDir = path.join(dir, ".routekit", "hooks");
  fs.mkdirSync(path.join(hooksDir, "write"), { recursive: true });
  fs.mkdirSync(path.join(hooksDir, "read"), { recursive: true });
  fs.writeFileSync(path.join(hooksDir, "write", "probe-hook.mjs"), "// deployed v1\n");
  fs.writeFileSync(path.join(hooksDir, "read", "probe-read-hook.mjs"), "// deployed read v1\n");
  fs.writeFileSync(
    path.join(dir, ".routekit", "hooks-manifest.json"),
    JSON.stringify({ "probe-hook": { tier: "write" }, "probe-read-hook": { tier: "read" } }, null, 2),
  );

  const canonical = path.join(dir, "packages", "hooks", "write");
  fs.mkdirSync(canonical, { recursive: true });
  fs.writeFileSync(path.join(canonical, "probe-hook.mjs"), "// canonical v1\n");

  fs.mkdirSync(path.join(dir, ".rks"), { recursive: true });
  // Keep the off-rail enforcement gate from calling a live reviewer.
  fs.writeFileSync(
    path.join(dir, ".rks", "review-policy.yaml"),
    "# Fixture: keep the off-rail enforcement gate from calling a live reviewer.\nenabled: false\n",
  );

  const notesDir = path.join(dir, "notes");
  fs.mkdirSync(notesDir, { recursive: true });
  fs.writeFileSync(
    path.join(notesDir, `${PROBLEM_ID}.md`),
    [
      "---",
      `id: "${PROBLEM_ID}"`,
      'title: "hook drift timing fixture"',
      'phase: "arch-approved"',
      "targetFiles:",
      '  - path: "packages/hooks/write/probe-hook.mjs"',
      '    op: "edit"',
      "---",
      "",
      // guardrailsOff refuses an existing edit target with no approved block (anchor_only_edit_target), so
      // the note approves exactly the change every row writes: "// canonical v2\n" over "// canonical v1\n".
      approvedEditBlocks([{ path: "packages/hooks/write/probe-hook.mjs", base: "// canonical v1\n", written: "// canonical v2\n" }]),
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

/** Touch the canonical hook source so the sync gate opens. */
function editCanonicalHook(dir, contents) {
  fs.writeFileSync(path.join(dir, "packages", "hooks", "write", "probe-hook.mjs"), contents);
}

/** True when a first-round (pre-sync) mock result carried the sentinel. */
function firstRoundCarriedSentinel() {
  return checkResults
    .filter((r) => !r.afterSync)
    .some((r) => JSON.stringify(r.result).includes(SENTINEL));
}

/** The recorded calls made after the (single) syncAll call. */
function callsAfterSync() {
  const idx = callLog.indexOf("syncAll");
  return idx === -1 ? [] : callLog.slice(idx + 1);
}

describe("hookDeploy drift measurement timing", () => {
  let dir;

  beforeEach(() => {
    resetInstrumentation();
    dir = makeTempProject();
  });

  afterEach(() => {
    cleanup(dir);
  });

  it("reports the checks run after a successful syncAll", async () => {
    await guardrailsOff(dir, "after-sync measurement", "all", PROBLEM_ID);
    editCanonicalHook(dir, "// canonical v2\n");

    const result = await guardrailsOn(dir, { skipAutoShip: true });
    const hd = result.hookDeploy;

    expect(result.ok).toBe(true);
    expect(firstRoundCarriedSentinel()).toBe(true);
    expect(hd.synced).toBe(true);
    expect(hd.drift.ok).toBe(true);
    expect(hd.drift.issues).toEqual([]);
    expect(hd.drift.measuredAt).toBe("after_sync");

    expect(callLog.filter((c) => c === "syncAll")).toHaveLength(1);
    expect(callsAfterSync()).toEqual(["checkDrift", "checkOrphans", "checkOrphans"]);
  });

  it("runs one read-only round labelled no_sync when the session did not touch canonical hooks", async () => {
    knobs.firstRound = "tagged";
    await guardrailsOff(dir, "no-sync measurement", "all", PROBLEM_ID);
    fs.writeFileSync(path.join(dir, "README.md"), "# touched, not a hook\n");

    const result = await guardrailsOn(dir, { skipAutoShip: true });
    const hd = result.hookDeploy;

    expect(result.ok).toBe(true);
    expect(hd.skipped).toBe("session_did_not_touch_canonical_hooks");
    expect(hd.synced).toBe(false);
    expect(callLog.filter((c) => c === "syncAll")).toHaveLength(0);
    expect(callLog).toEqual(["checkDrift", "checkOrphans", "checkOrphans"]);
    expect(hd.drift.measuredAt).toBe("no_sync");
    expect(hd.drift.issues).toEqual([
      "[canonical<->template] DRIFT_ISSUE",
      "[.routekit/hooks] ORPHAN_ISSUE_project",
      "[templates/generic/.routekit/hooks] ORPHAN_ISSUE_template",
    ]);
  });

  it("never carries the pre-sync measurement under drift or an unlabelled key", async () => {
    await guardrailsOff(dir, "pre-sync never under drift", "all", PROBLEM_ID);
    editCanonicalHook(dir, "// canonical v2\n");

    const result = await guardrailsOn(dir, { skipAutoShip: true });
    const hd = result.hookDeploy;

    expect(hd.synced).toBe(true);
    expect(firstRoundCarriedSentinel()).toBe(true);
    expect(JSON.stringify(hd.drift)).not.toContain(SENTINEL);

    const carrying = Object.keys(hd).filter(
      (k) => k !== "drift" && String(JSON.stringify(hd[k] ?? null)).includes(SENTINEL),
    );
    const unlabelled = carrying.filter((k) => !/before/i.test(k));
    expect(unlabelled).toEqual([]);
  });

  it("re-measures after the off_rail_still_active template write", async () => {
    knobs.forceOffRail = true;
    await guardrailsOff(dir, "off-rail self-skip", "all", PROBLEM_ID);
    editCanonicalHook(dir, "// canonical v2\n");

    const result = await guardrailsOn(dir, { skipAutoShip: true });
    const hd = result.hookDeploy;

    expect(result.ok).toBe(true);
    expect(firstRoundCarriedSentinel()).toBe(true);
    expect(hd.skipped).toBe("off_rail_still_active");
    expect(hd.error).toContain("self-skipped");
    expect(hd.drift.measuredAt).toBe("after_sync");
    expect(callsAfterSync()).toEqual(["checkDrift", "checkOrphans", "checkOrphans"]);
    expect(JSON.stringify(hd.drift.issues)).not.toContain(SENTINEL);
  });

  it("re-measures after a sync that throws", async () => {
    knobs.syncThrows = true;
    await guardrailsOff(dir, "throwing sync", "all", PROBLEM_ID);
    editCanonicalHook(dir, "// canonical v2\n");

    const result = await guardrailsOn(dir, { skipAutoShip: true });
    const hd = result.hookDeploy;

    expect(result.ok).toBe(true);
    expect(firstRoundCarriedSentinel()).toBe(true);
    expect(hd.synced).toBe(false);
    expect(hd.error).toContain("simulated sync failure");
    expect(hd.drift.measuredAt).toBe("after_sync");
    expect(callsAfterSync()).toEqual(["checkDrift", "checkOrphans", "checkOrphans"]);
    expect(JSON.stringify(hd.drift.issues)).not.toContain(SENTINEL);
  });

  it("reports a failed post-sync re-check in error and never labels drift after_sync", async () => {
    knobs.recheckThrows = true;
    await guardrailsOff(dir, "throwing re-check", "all", PROBLEM_ID);
    editCanonicalHook(dir, "// canonical v2\n");

    const result = await guardrailsOn(dir, { skipAutoShip: true });
    const hd = result.hookDeploy;

    expect(result.ok).toBe(true);
    expect(callLog.filter((c) => c === "syncAll")).toHaveLength(1);
    expect(hd.error).toContain("simulated recheck failure");
    expect(hd.drift?.measuredAt).not.toBe("after_sync");
    expect(hd.drift === null || hd.drift.measuredAt === "before_sync").toBe(true);
  });

  it("keeps both the sync failure and the re-check failure in error", async () => {
    knobs.syncThrows = true;
    knobs.recheckThrows = true;
    await guardrailsOff(dir, "both fail", "all", PROBLEM_ID);
    editCanonicalHook(dir, "// canonical v2\n");

    const result = await guardrailsOn(dir, { skipAutoShip: true });
    const hd = result.hookDeploy;

    expect(result.ok).toBe(true);
    expect(hd.error).toContain("simulated sync failure");
    expect(hd.error).toContain("simulated recheck failure");
  });

  it("a throwing post-sync re-check does not abort guardrailsOn, and halts the ship with hook_deploy_incomplete", async () => {
    knobs.recheckThrows = true;
    await guardrailsOff(dir, "re-check failure with ship", "all", PROBLEM_ID);
    editCanonicalHook(dir, "// canonical v2\n");

    const result = await guardrailsOn(dir);

    expect(result.ok).toBe(true);
    expect(result.hooksRestored).toBe(true);
    expect(result.changesDetected).toBeGreaterThan(0);
    expect(result).toHaveProperty("autoShipped");
    expect(fs.existsSync(path.join(dir, ".routekit", "hooks.bak"))).toBe(false);
    expect(result.hookDeploy.error).toContain("simulated recheck failure");
    // backlog.fix.offrail-ship-halts-on-incomplete-hook-deploy: the session changed packages/hooks/ and the
    // deploy recorded an error, so the ship halts instead of shipping.
    expect(result.haltReason).toBe("hook_deploy_incomplete");
    expect(result.autoShipped).toBe(false);
  });
});
