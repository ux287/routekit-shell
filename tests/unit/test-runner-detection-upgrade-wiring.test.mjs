/**
 * backlog.feat.detect-project-test-runner — Stage 4 (upgrade).
 *
 * upgradeProject runs for real against temp children with every reconciler and the git primitive
 * injected (pattern: tests/unit/upgrade-commits-own-footprint.test.mjs) and the detector injected as
 * deps.detectAndStoreTestRunner. deps.git and deps.listVaultRootExcludes (which runs git itself) are
 * injected, so no test here runs git through either. The content-only test still reaches
 * refreshContentOnlyGuards, whose .git/info/exclude and pre-push helpers run git directly and cannot
 * be injected, so that test may start git and carries a per-test timeout. Real-git behaviour with the
 * real detector lives in tests/integration/upgrade-leaves-child-tree-clean.test.mjs.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { upgradeProject } from "../../packages/cli/src/project/upgrade.mjs";
import { handleProjectCommand } from "../../packages/cli/src/cli/project.js";

const RULE = ".rks/state/test-runner.json";
// A fresh outcome per call: upgradeProject rewrites report.testRunner.stored and appends to its lines
// after a failed .gitignore self-heal, so a shared constant would leak between tests.
const outcome = () => ({
  ok: true,
  result: { folders: [] },
  stored: { written: true, path: RULE },
  lines: ["project root: mocha found"],
  error: null,
});
const created = [];
afterEach(() => {
  vi.restoreAllMocks();
  while (created.length) rmSync(created.pop(), { recursive: true, force: true });
});

function setupChild({ from = "0.20.18", gitignore = "node_modules/\n", contentOnly = false } = {}) {
  const projectRoot = mkdtempSync(join(tmpdir(), "rks-trd-upg-child-"));
  const shellRoot = mkdtempSync(join(tmpdir(), "rks-trd-upg-shell-"));
  created.push(projectRoot, shellRoot);
  mkdirSync(join(projectRoot, ".rks"), { recursive: true });
  const cfg = { id: "calc", rksVersion: from };
  if (contentOnly) cfg.vcs = { contentOnly: true };
  writeFileSync(join(projectRoot, ".rks", "project.json"), JSON.stringify(cfg, null, 2));
  writeFileSync(join(projectRoot, ".mcp.json"), JSON.stringify({ mcpServers: {} }));
  mkdirSync(join(projectRoot, ".claude"), { recursive: true });
  writeFileSync(join(projectRoot, ".claude", "settings.json"), JSON.stringify({ hooks: {} }));
  // "DIRECTORY" makes .gitignore a folder, so healGitignore's read throws and the self-heal fails.
  if (gitignore === "DIRECTORY") mkdirSync(join(projectRoot, ".gitignore"), { recursive: true });
  else writeFileSync(join(projectRoot, ".gitignore"), gitignore);
  mkdirSync(join(shellRoot, ".routekit"), { recursive: true });
  writeFileSync(join(shellRoot, ".routekit", "hooks-manifest.json"), JSON.stringify({}));
  return { projectRoot, shellRoot };
}

/** A git primitive that fails every call, as in a non-repository. */
const notARepoGit = () =>
  vi.fn(() => {
    throw new Error("fatal: not a git repository (or any of the parent directories): .git");
  });

function spies(detect, to = "0.20.19") {
  return {
    readRksVersion: vi.fn(() => to),
    syncProject: vi.fn(() => []),
    repinMcpServer: vi.fn(() => ({ ok: true, changed: false, argsChanged: false, envRootChanges: [] })),
    migrateChildSettingsHookPaths: vi.fn(() => false),
    ensureHookRegistration: vi.fn(() => ({ changed: false })),
    mergeRksPermissionAllow: vi.fn(() => ({ changed: false, reason: "unchanged", added: [], addedAsk: [] })),
    migrateConfig: vi.fn(() => ({ ok: true, applied: [], noOp: true })),
    seedVitestFiles: vi.fn(() => ({ created: [], templateMissing: [] })),
    now: () => "TS",
    git: notARepoGit(),
    // Runs git itself (upgrade.mjs refreshContentOnlyGuards); the caller reads .entries from the result.
    listVaultRootExcludes: vi.fn(() => ({ entries: [] })),
    detectAndStoreTestRunner: detect,
  };
}
const run = (projectRoot, shellRoot, d, opts) =>
  upgradeProject({ projectRoot, projectId: "calc", shellRoot, opts }, d);

describe("upgradeProject refreshes the test runner result", () => {
  it("calls the injected detector once with the child root and { write: true } after a successful or unneeded self-heal, and reports its return value as report.testRunner", () => {
    // The self-heal appends the rules: the .gitignore holds only node_modules/.
    const healed = setupChild();
    const out = outcome();
    const detect = vi.fn(() => out);
    const r = run(healed.projectRoot, healed.shellRoot, spies(detect));
    expect(r.ok).toBe(true);
    expect(detect).toHaveBeenCalledTimes(1);
    expect(detect.mock.calls[0][0]).toBe(healed.projectRoot);
    expect(detect.mock.calls[0][1]).toEqual({ write: true });
    expect(r.testRunner).toBe(out);
    // The .gitignore already holds every IGNORE_RULE: the self-heal appends nothing and does not fail.
    const complete = setupChild({ gitignore: `node_modules/\n.rks/.upgrade-backup/\n.rks/.backup/\n${RULE}\n` });
    const detect2 = vi.fn(() => outcome());
    run(complete.projectRoot, complete.shellRoot, spies(detect2));
    expect(detect2).toHaveBeenCalledTimes(1);
    expect(detect2.mock.calls[0][1]).toEqual({ write: true });
  });

  it("a failed .gitignore self-heal gives write false, stored reason not_ignored with a line saying why, and the upgrade still succeeds", () => {
    const { projectRoot, shellRoot } = setupChild({ gitignore: "DIRECTORY" });
    const detect = vi.fn(() => outcome());
    const r = run(projectRoot, shellRoot, spies(detect));
    expect(r.ok).toBe(true);
    expect(r.stampAdvanced).toBe(true);
    expect(r.warnings.some((w) => w.startsWith(".gitignore self-heal skipped: "))).toBe(true);
    expect(detect).toHaveBeenCalledTimes(1);
    expect(detect.mock.calls[0][1]).toEqual({ write: false });
    expect(r.testRunner.stored).toEqual({ written: false, path: RULE, reason: "not_ignored" });
    expect(r.testRunner.lines.some((l) => l.includes("was not stored") && l.includes(".gitignore self-heal failed"))).toBe(true);
  });

  it("a content-only child skips the self-heal and is stored: write true", () => {
    const { projectRoot, shellRoot } = setupChild({ contentOnly: true });
    const detect = vi.fn(() => outcome());
    const r = run(projectRoot, shellRoot, spies(detect));
    expect(r.ok).toBe(true);
    expect(detect).toHaveBeenCalledTimes(1);
    expect(detect.mock.calls[0][1]).toEqual({ write: true });
    expect(r.testRunner.stored).toEqual({ written: true, path: RULE });
  }, 30_000);

  it("a detector that throws is caught into report.testRunner and the upgrade still succeeds", () => {
    const { projectRoot, shellRoot } = setupChild();
    const detect = vi.fn(() => {
      throw new Error("boom");
    });
    const r = run(projectRoot, shellRoot, spies(detect));
    expect(r.ok).toBe(true);
    expect(r.stampAdvanced).toBe(true);
    expect(r.testRunner).toEqual({ ok: false, result: null, lines: ["Test runner detection failed: boom"], error: "boom" });
  });

  it("a dry run never calls the detector and reports no testRunner", () => {
    const { projectRoot, shellRoot } = setupChild();
    const detect = vi.fn(() => outcome());
    const r = run(projectRoot, shellRoot, spies(detect), { dryRun: true });
    expect(r.dryRun).toBe(true);
    expect(detect).not.toHaveBeenCalled();
    expect(r.testRunner).toBeUndefined();
  });

  it("calls the detector after the .gitignore self-heal has added the record rule, and before vitest seeding", () => {
    const { projectRoot, shellRoot } = setupChild();
    const ignoreAtCall = [];
    const detect = vi.fn((root) => {
      ignoreAtCall.push(readFileSync(join(root, ".gitignore"), "utf8"));
      return outcome();
    });
    const d = spies(detect);
    run(projectRoot, shellRoot, d);
    expect(ignoreAtCall).toHaveLength(1);
    expect(ignoreAtCall[0].split("\n").map((l) => l.trim())).toContain(RULE);
    expect(d.seedVitestFiles).toHaveBeenCalled();
    expect(detect.mock.invocationCallOrder[0]).toBeLessThan(d.seedVitestFiles.mock.invocationCallOrder[0]);
  });
});

const SHELL_ROOT = "/tmp/shell-root";
function okReport(over = {}) {
  return {
    ok: true, projectId: "fixture-child", from: "0.20.18", to: "0.20.19", boundary: "patch", gated: false,
    dryRun: false, backupPath: null, reconciled: [], migrationsApplied: [], preserved: [],
    stampAdvanced: true, restartRequired: true, warnings: [], ...over,
  };
}

describe("project upgrade prints the test runner result", () => {
  let logs;
  beforeEach(() => {
    logs = [];
    vi.spyOn(console, "log").mockImplementation((...a) => logs.push(a.join(" ")));
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  const makeDeps = (report) => ({
    processExit: vi.fn(),
    upgradeProject: vi.fn(() => report),
    getProjectById: vi.fn(() => ({ id: "fixture-child", root: "/tmp/child-root" })),
  });

  it("prints one '  test runner: <line>' per report.testRunner line, after the backup line", async () => {
    const report = okReport({ backupPath: ".rks/.upgrade-backup/x", testRunner: { ok: true, lines: ["a", "b"] } });
    await handleProjectCommand({ sub: "upgrade", kv: { id: "fixture-child" }, SHELL_ROOT }, makeDeps(report));
    const backupIdx = logs.indexOf("  backup: .rks/.upgrade-backup/x");
    expect(backupIdx).toBeGreaterThanOrEqual(0);
    expect(logs.slice(backupIdx + 1, backupIdx + 3)).toEqual(["  test runner: a", "  test runner: b"]);
  });

  it("prints no test runner line when the report has no testRunner", async () => {
    await handleProjectCommand({ sub: "upgrade", kv: { id: "fixture-child" }, SHELL_ROOT }, makeDeps(okReport()));
    expect(logs.some((l) => l.startsWith("Upgraded "))).toBe(true);
    expect(logs.filter((l) => l.includes("test runner:"))).toEqual([]);
  });
});

// ARCH round 2, item 3: every caller of upgradeProject prints the result. Seams as in
// tests/unit/project-upgrade-dispatch.test.mjs (--all: deps.loadProjects) and
// tests/unit/project-adopt.test.mjs (adopt: a real temp shell root and child, upgradeProject injected).
describe("project upgrade --all and project adopt print the test runner result", () => {
  let logs;
  beforeEach(() => {
    logs = [];
    vi.spyOn(console, "log").mockImplementation((...a) => logs.push(a.join(" ")));
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  it("upgrade --all prints one '  <id>: test runner: <line>' per line after that child's upgrade line, and none without a testRunner", async () => {
    const childRoot = mkdtempSync(join(tmpdir(), "rks-trd-all-child-"));
    created.push(childRoot);
    const deps = (report) => ({
      processExit: vi.fn(),
      upgradeProject: vi.fn(() => report),
      loadProjects: vi.fn(() => [{ id: "c1", root: childRoot }]),
    });
    await handleProjectCommand({ sub: "upgrade", kv: { all: true }, SHELL_ROOT }, deps(okReport({ testRunner: { ok: true, lines: ["a", "b"] } })));
    const upgradedIdx = logs.indexOf("  c1: 0.20.18 → 0.20.19 [patch]");
    expect(upgradedIdx).toBeGreaterThanOrEqual(0);
    expect(logs.indexOf("  c1: test runner: a")).toBeGreaterThan(upgradedIdx);
    expect(logs.filter((l) => l.includes("test runner:"))).toEqual(["  c1: test runner: a", "  c1: test runner: b"]);

    logs.length = 0;
    await handleProjectCommand({ sub: "upgrade", kv: { all: true }, SHELL_ROOT }, deps(okReport()));
    expect(logs.indexOf("  c1: 0.20.18 → 0.20.19 [patch]")).toBeGreaterThanOrEqual(0);
    expect(logs.filter((l) => l.includes("test runner:"))).toEqual([]);
  });

  it("adopt prints one '  test runner: <line>' per line right after its migration lines, and none without a testRunner", async () => {
    // A fresh shell root and child per run, as in tests/unit/project-adopt.test.mjs makeShellRoot/makeChild.
    const adoptOnce = (report) => {
      const shell = mkdtempSync(join(tmpdir(), "rks-trd-adopt-shell-"));
      const child = mkdtempSync(join(tmpdir(), "rks-trd-adopt-child-"));
      created.push(shell, child);
      writeFileSync(join(shell, "package.json"), JSON.stringify({ name: "routekit-shell-core", version: "0.37.0" }));
      mkdirSync(join(child, ".rks"), { recursive: true });
      mkdirSync(join(child, "routekit"), { recursive: true });
      writeFileSync(join(child, "routekit", "kg.yaml"), "stack: base\n");
      writeFileSync(join(child, ".rks", "project.json"), JSON.stringify({ id: "fixture-child", rksVersion: "0.20.34", kgFile: "routekit/kg.yaml" }, null, 2));
      return handleProjectCommand(
        { sub: "adopt", kv: { id: "fixture-child", path: child }, SHELL_ROOT: shell },
        { processExit: vi.fn(), upgradeProject: vi.fn(() => report) },
      );
    };
    await adoptOnce(okReport({ boundary: "minor", migrationsApplied: ["m1"], testRunner: { ok: true, lines: ["a", "b"] } }));
    const migIdx = logs.indexOf("  migration: m1");
    expect(migIdx).toBeGreaterThanOrEqual(0);
    expect(logs.slice(migIdx + 1, migIdx + 3)).toEqual(["  test runner: a", "  test runner: b"]);

    logs.length = 0;
    await adoptOnce(okReport({ boundary: "minor", migrationsApplied: ["m1"] }));
    expect(logs.indexOf("  migration: m1")).toBeGreaterThanOrEqual(0);
    expect(logs.filter((l) => l.includes("test runner:"))).toEqual([]);
  });
});

// Ship review item 1: the human upgrade output prints each unsupported runner's issue text (the text
// its line tells the user to post), indented, after the result's lines, at all three call sites.
describe("project upgrade --id, --all and adopt print the issue text of an unsupported runner", () => {
  let logs;
  beforeEach(() => {
    logs = [];
    vi.spyOn(console, "log").mockImplementation((...a) => logs.push(a.join(" ")));
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  const TR_UNSUPPORTED = {
    ok: true,
    lines: ["a"],
    result: { folders: [{ folder: "web", outcome: "unsupported", runners: [{ name: "mocha", supported: false, issueText: "Title: Support the mocha test runner\n\n- Runner: mocha" }] }] },
  };

  it("upgrade --id: heading after the lines, body indented four spaces past the prefix's indent", async () => {
    await handleProjectCommand(
      { sub: "upgrade", kv: { id: "fixture-child" }, SHELL_ROOT },
      { processExit: vi.fn(), upgradeProject: vi.fn(() => okReport({ testRunner: TR_UNSUPPORTED })), getProjectById: vi.fn(() => ({ id: "fixture-child", root: "/tmp/child-root" })) },
    );
    const i = logs.indexOf("  test runner: a");
    expect(i).toBeGreaterThanOrEqual(0);
    expect(logs.slice(i + 1, i + 5)).toEqual([
      "  test runner: issue text for mocha (web):",
      "      Title: Support the mocha test runner",
      "",
      "      - Runner: mocha",
    ]);
  });

  it("upgrade --all: the same block under the child's id prefix", async () => {
    const childRoot = mkdtempSync(join(tmpdir(), "rks-trd-all-issue-"));
    created.push(childRoot);
    await handleProjectCommand(
      { sub: "upgrade", kv: { all: true }, SHELL_ROOT },
      { processExit: vi.fn(), upgradeProject: vi.fn(() => okReport({ testRunner: TR_UNSUPPORTED })), loadProjects: vi.fn(() => [{ id: "c1", root: childRoot }]) },
    );
    const i = logs.indexOf("  c1: test runner: a");
    expect(i).toBeGreaterThanOrEqual(0);
    expect(logs.slice(i + 1, i + 3)).toEqual(["  c1: test runner: issue text for mocha (web):", "      Title: Support the mocha test runner"]);
  });

  it("adopt: the same block after its test runner lines", async () => {
    const shell = mkdtempSync(join(tmpdir(), "rks-trd-adopt-issue-shell-"));
    const child = mkdtempSync(join(tmpdir(), "rks-trd-adopt-issue-child-"));
    created.push(shell, child);
    writeFileSync(join(shell, "package.json"), JSON.stringify({ name: "routekit-shell-core", version: "0.37.0" }));
    mkdirSync(join(child, ".rks"), { recursive: true });
    mkdirSync(join(child, "routekit"), { recursive: true });
    writeFileSync(join(child, "routekit", "kg.yaml"), "stack: base\n");
    writeFileSync(join(child, ".rks", "project.json"), JSON.stringify({ id: "fixture-child", rksVersion: "0.20.34", kgFile: "routekit/kg.yaml" }, null, 2));
    await handleProjectCommand(
      { sub: "adopt", kv: { id: "fixture-child", path: child }, SHELL_ROOT: shell },
      { processExit: vi.fn(), upgradeProject: vi.fn(() => okReport({ boundary: "minor", migrationsApplied: ["m1"], testRunner: TR_UNSUPPORTED })) },
    );
    const i = logs.indexOf("  test runner: a");
    expect(i).toBeGreaterThanOrEqual(0);
    expect(logs[i + 1]).toBe("  test runner: issue text for mocha (web):");
    expect(logs[i + 2]).toBe("      Title: Support the mocha test runner");
  });
});
