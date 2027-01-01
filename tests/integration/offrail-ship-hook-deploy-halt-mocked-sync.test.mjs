/**
 * backlog.fix.offrail-ship-halts-on-incomplete-hook-deploy: the hook_deploy_incomplete halt, mocked sync.
 *
 * Moved out of tests/unit/offrail-ship-halts-on-incomplete-hook-deploy.test.mjs (which keeps only its source-text
 * cases) by backlog.fix.hook-deploy-halt-mocked-tests-leave-unit-tier: every case re-imports guardrails-audit.mjs (well over
 * 1000 lines) after vi.resetModules(), which tests/unit/unit-tier-purity.test.mjs rule (b) assigns to the
 * integration tier. Case titles and assertions are unchanged.
 *
 * scripts/sync-hooks.mjs is registered per test with vi.doMock after vi.resetModules, as a mock with fault
 * switches: syncAll throws, syncAll self-skips (skippedProject), the drift checks throw, the module import
 * rejects, and the post-deploy check (listFilesRecursive) throws. Each test loads a fresh guardrails-audit.mjs
 * graph, so the switch in force when it loads is the one the deploy sees. The unmocked end-to-end proof lives in
 * tests/integration/offrail-ship-halts-on-incomplete-hook-deploy.test.mjs (vi.mock is file-scoped, so the two
 * cannot share a file).
 *
 * Run:
 *   npx vitest run --config vitest.config.mock.mjs tests/integration/offrail-ship-hook-deploy-halt-mocked-sync.test.mjs
 */
import { describe, it, expect, vi, beforeEach, afterEach, beforeAll, afterAll } from "vitest";
import fs from "node:fs";
import path from "node:path";
import {
  PROBLEM_ID,
  CANONICAL,
  CANONICAL_EDIT,
  NON_HOOK_EDIT,
  NEW_HOOK,
  NEW_HOOK_CREATE,
  isolateGitHome,
  git,
  writeFile,
  makeProject,
  cleanup,
  headOf,
  offRailBranches,
  stagedPaths,
} from "../helpers/hook-deploy-halt-fixture.mjs";

// Real guardrailsOff -> guardrailsOn cycles against a git repo exceed vitest's 5s default.
vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

// Fault switches read by the sync-hooks mock; reset before every test.
const knobs = { syncThrows: false, skipProject: false, driftThrows: false, importRejects: false, listThrows: false };

function resetKnobs() {
  knobs.syncThrows = false;
  knobs.skipProject = false;
  knobs.driftThrows = false;
  knobs.importRejects = false;
  knobs.listThrows = false;
}

function syncFactory() {
  return {
    isOffRailActive: vi.fn((root) => fs.existsSync(path.join(root, ".routekit", "hooks.bak"))),
    syncAll: vi.fn(() => {
      if (knobs.syncThrows) throw new Error("simulated sync failure");
      return {
        projectSynced: knobs.skipProject ? null : ["write/probe-hook.mjs"],
        templateSynced: ["write/probe-hook.mjs"],
        skippedProject: knobs.skipProject,
      };
    }),
    checkDrift: vi.fn(() => {
      if (knobs.driftThrows) throw new Error("simulated drift check failure");
      return { ok: true, issues: [], srcCount: 1, destCount: 1 };
    }),
    checkOrphans: vi.fn(() => {
      if (knobs.driftThrows) throw new Error("simulated drift check failure");
      return { ok: true, issues: [], destCount: 1 };
    }),
    listFilesRecursive: vi.fn(() => {
      if (knobs.listThrows) throw new Error("simulated post-deploy check failure");
      return [];
    }),
    syncHooks: vi.fn(() => []),
    pruneExtraFiles: vi.fn(() => ({ removed: [], kept: [] })),
  };
}

/**
 * A fresh guardrails-audit.mjs graph over the current switches. The sync-hooks mock is registered before the
 * module loads; when knobs.importRejects is set it is then replaced by a factory that throws, so the dynamic
 * import inside runHookDeploy rejects while guardrails-audit.mjs itself loaded.
 */
async function load() {
  vi.resetModules();
  vi.doMock("../../scripts/sync-hooks.mjs", syncFactory);
  vi.doMock("../../packages/mcp-rks/src/server/git-tools.mjs", () => ({
    runGitPR: vi.fn(async () => ({ ok: true, url: "https://example.test/pr/1", number: 1 })),
    runStagingMerge: vi.fn(async () => ({ ok: true })),
    runCycleComplete: vi.fn(async () => ({ ok: true, branch: "staging" })),
  }));
  vi.doMock("../../packages/mcp-rks/src/shared/commit-and-embed.mjs", () => ({
    commitAndEmbed: vi.fn(async () => ({ commitId: "mockcommit123", ragEmbedWarning: null })),
  }));
  const audit = await import("../../packages/mcp-rks/src/server/guardrails-audit.mjs");
  const gitTools = await import("../../packages/mcp-rks/src/server/git-tools.mjs");
  const commit = await import("../../packages/mcp-rks/src/shared/commit-and-embed.mjs");
  if (knobs.importRejects) {
    vi.doMock("../../scripts/sync-hooks.mjs", () => {
      throw new Error("simulated sync-hooks import failure");
    });
  }
  return { guardrailsOff: audit.guardrailsOff, guardrailsOn: audit.guardrailsOn, gitTools, commit };
}

let restoreHome = null;
beforeAll(() => {
  restoreHome = isolateGitHome();
});
afterAll(() => {
  if (restoreHome) restoreHome();
  restoreHome = null;
});

describe("offrail ship halts on incomplete hook deploy", () => {
  let dir = null;

  beforeEach(() => {
    resetKnobs();
    dir = null;
  });

  afterEach(() => {
    vi.doUnmock("../../scripts/sync-hooks.mjs");
    vi.doUnmock("../../packages/mcp-rks/src/server/git-tools.mjs");
    vi.doUnmock("../../packages/mcp-rks/src/shared/commit-and-embed.mjs");
    vi.resetModules();
    if (dir) cleanup(dir);
    dir = null;
  });

  it("halts before any branch or commit when the hook sync throws", async () => {
    knobs.syncThrows = true;
    const m = await load();
    dir = makeProject();
    const off = await m.guardrailsOff(dir, "hook deploy halt", "all", PROBLEM_ID);
    const before = headOf(dir);
    writeFile(dir, CANONICAL, CANONICAL_EDIT.written);

    const res = await m.guardrailsOn(dir);

    expect(off.ok).toBe(true);
    expect(res.haltReason).toBe("hook_deploy_incomplete");
    expect(res.autoShipped).toBe(false);
    expect(res.shipOutcome).toBe("halted");
    expect(String(res.hookDeploy.error).startsWith("Hook sync failed")).toBe(true);
    expect(offRailBranches(dir)).toBe("");
    expect(headOf(dir)).toBe(before);
    expect(stagedPaths(dir)).toBe("");
    expect(m.commit.commitAndEmbed).not.toHaveBeenCalled();
    expect(m.gitTools.runGitPR).not.toHaveBeenCalled();
    expect(m.gitTools.runStagingMerge).not.toHaveBeenCalled();
    expect(m.gitTools.runCycleComplete).not.toHaveBeenCalled();
  });

  it("halts when the sync self-skips with off_rail_still_active", async () => {
    knobs.skipProject = true;
    const m = await load();
    dir = makeProject();
    await m.guardrailsOff(dir, "self-skip halt", "all", PROBLEM_ID);
    const before = headOf(dir);
    writeFile(dir, CANONICAL, CANONICAL_EDIT.written);

    const res = await m.guardrailsOn(dir);

    expect(res.hookDeploy.skipped).toBe("off_rail_still_active");
    expect(res.haltReason).toBe("hook_deploy_incomplete");
    expect(res.autoShipped).toBe(false);
    expect(res.shipOutcome).toBe("halted");
    expect(headOf(dir)).toBe(before);
    expect(m.commit.commitAndEmbed).not.toHaveBeenCalled();
    expect(m.gitTools.runStagingMerge).not.toHaveBeenCalled();
  });

  it("halts when the sync-hooks module cannot be loaded", async () => {
    knobs.importRejects = true;
    const m = await load();
    dir = makeProject();
    await m.guardrailsOff(dir, "import reject halt", "all", PROBLEM_ID);
    const before = headOf(dir);
    writeFile(dir, CANONICAL, CANONICAL_EDIT.written);

    const res = await m.guardrailsOn(dir);

    expect(res.hookDeploy.skipped).toBe("sync_hooks_unavailable");
    expect(res.haltReason).toBe("hook_deploy_incomplete");
    expect(res.autoShipped).toBe(false);
    expect(res.shipOutcome).toBe("halted");
    expect(headOf(dir)).toBe(before);
    expect(m.commit.commitAndEmbed).not.toHaveBeenCalled();
    expect(m.gitTools.runStagingMerge).not.toHaveBeenCalled();
  });

  it("halts when the drift check failed even though the sync reported synced true", async () => {
    knobs.driftThrows = true;
    const m = await load();
    dir = makeProject();
    await m.guardrailsOff(dir, "drift failure halt", "all", PROBLEM_ID);
    const before = headOf(dir);
    writeFile(dir, CANONICAL, CANONICAL_EDIT.written);

    const res = await m.guardrailsOn(dir);

    expect(res.hookDeploy.synced).toBe(true);
    expect(res.hookDeploy.error).toContain("Hook drift check failed");
    expect(res.haltReason).toBe("hook_deploy_incomplete");
    expect(res.autoShipped).toBe(false);
    expect(headOf(dir)).toBe(before);
    expect(m.commit.commitAndEmbed).not.toHaveBeenCalled();
    expect(m.gitTools.runStagingMerge).not.toHaveBeenCalled();
  });

  it("halts and records the failure when the post-deploy check cannot run", async () => {
    knobs.listThrows = true;
    const m = await load();
    dir = makeProject();
    await m.guardrailsOff(dir, "post-deploy failure halt", "all", PROBLEM_ID);
    writeFile(dir, CANONICAL, CANONICAL_EDIT.written);

    const res = await m.guardrailsOn(dir);

    expect(res.hookDeploy.synced).toBe(true);
    expect(res.hookDeploy.postDeploy.ok).toBe(false);
    expect(res.hookDeploy.postDeploy.error).toContain("simulated post-deploy check failure");
    expect(res.hookDeploy.error).toContain("Hook post-deploy check failed");
    expect(res.haltReason).toBe("hook_deploy_incomplete");
    expect(m.commit.commitAndEmbed).not.toHaveBeenCalled();
  });

  it("counts an untracked new hook file as touching the canonical source", async () => {
    knobs.syncThrows = true;
    const m = await load();
    dir = makeProject({ edits: [], creates: [NEW_HOOK_CREATE] });
    await m.guardrailsOff(dir, "untracked hook", "all", PROBLEM_ID);
    writeFile(dir, NEW_HOOK, NEW_HOOK_CREATE.written);

    const res = await m.guardrailsOn(dir);
    const trackedHookChanges = (res.changedFiles || []).filter((p) => p.startsWith("packages/hooks/"));

    expect(res.newFiles).toContain(NEW_HOOK);
    expect(trackedHookChanges).toEqual([]);
    expect(res.haltReason).toBe("hook_deploy_incomplete");
    expect(res.autoShipped).toBe(false);
    expect(m.commit.commitAndEmbed).not.toHaveBeenCalled();
  });

  it("halt message names skipped and error and the response keeps the full hookDeploy field", async () => {
    knobs.skipProject = true;
    const m = await load();
    dir = makeProject();
    await m.guardrailsOff(dir, "halt message", "all", PROBLEM_ID);
    writeFile(dir, CANONICAL, CANONICAL_EDIT.written);

    const res = await m.guardrailsOn(dir);
    const status = git(["status", "--porcelain", "--", CANONICAL], dir).stdout;

    expect(res.haltReason).toBe("hook_deploy_incomplete");
    expect(res.hookDeploy.skipped).toBe("off_rail_still_active");
    expect(typeof res.hookDeploy.error).toBe("string");
    expect(res.message).toContain("off_rail_still_active");
    expect(res.message).toContain(res.hookDeploy.error);
    expect(res.message).toContain("Nothing was staged, committed, merged or pushed");
    expect(res.message).toContain("still in the worktree");
    expect(Object.keys(res.hookDeploy)).toEqual(expect.arrayContaining(["checked", "synced", "skipped", "drift", "error"]));
    expect(status).toMatch(/^ ?M /);
    expect(fs.readFileSync(path.join(dir, CANONICAL), "utf8")).toBe(CANONICAL_EDIT.written);
  });

  it("a non-hook session ships even when the drift check throws", async () => {
    knobs.driftThrows = true;
    const m = await load();
    dir = makeProject({ edits: [NON_HOOK_EDIT] });
    const off = await m.guardrailsOff(dir, "non-hook session", "all", PROBLEM_ID);
    writeFile(dir, NON_HOOK_EDIT.path, NON_HOOK_EDIT.written);

    const res = await m.guardrailsOn(dir);
    const commitStep = (res.shipSteps || []).find((s) => s.step === "commit");

    expect(off.ok).toBe(true);
    expect(res.ok).toBe(true);
    expect(res.haltReason ?? null).toBeNull();
    expect(res.hookDeploy.skipped).toBe("session_did_not_touch_canonical_hooks");
    expect(res.hookDeploy.error).toContain("Hook drift check failed");
    expect(commitStep).toBeDefined();
    expect(m.commit.commitAndEmbed).toHaveBeenCalled();
  });

  it("guardrailsOn never rejects under any hook deploy fault", async () => {
    const faults = ["syncThrows", "driftThrows", "importRejects", "listThrows"];
    const outcomes = [];
    for (const fault of faults) {
      resetKnobs();
      knobs[fault] = true;
      const m = await load();
      const root = makeProject();
      try {
        await m.guardrailsOff(root, `never rejects: ${fault}`, "all", PROBLEM_ID);
        writeFile(root, CANONICAL, CANONICAL_EDIT.written);
        const outcome = await m.guardrailsOn(root).then(
          (r) => ({ fault, rejected: false, ok: r.ok, hooksRestored: r.hooksRestored, haltReason: r.haltReason }),
          (e) => ({ fault, rejected: true, error: String(e?.message || e) }),
        );
        outcomes.push(outcome);
      } finally {
        cleanup(root);
      }
    }

    expect(outcomes).toEqual(
      faults.map((fault) => ({ fault, rejected: false, ok: true, hooksRestored: true, haltReason: "hook_deploy_incomplete" })),
    );
  });
});
