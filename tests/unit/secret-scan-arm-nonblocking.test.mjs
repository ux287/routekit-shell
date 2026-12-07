// tests/unit/secret-scan-arm-nonblocking.test.mjs
// backlog.fix.secret-scan-arm-nonblocking-in-mcp-server — attachProject arms the secret scan through
// an async, non-blocking spawn; upgradeProject keeps the synchronous seam. Fake installers live in
// temp shellRoots: no network. Every spawn carries an explicit timeout.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  attachProject,
  defaultArmSecretScan,
  defaultArmSecretScanAsync,
} from "../../packages/cli/src/project/bootstrap.mjs";
import { upgradeProject } from "../../packages/cli/src/project/upgrade.mjs";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const BOOTSTRAP_SRC = path.join(REPO, "packages", "cli", "src", "project", "bootstrap.mjs");
const T = 15_000;
const TEST_TIMEOUT = 90_000;
const HOOK_REL = ".routekit/git-hooks/pre-commit";
const HOOK_BODY = "#!/bin/sh\n# test hook\nexit 0\n";
const INSTALLER_REL = "scripts/install-git-hooks.mjs";
const OVERRIDE = "RKS_ALLOW_UNSCANNED_COMMIT";
const dirs = [];
const tmp = (p) => { const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), p))); dirs.push(d); return d; };
const git = (cwd, args) => execFileSync("git", args, { cwd, encoding: "utf-8", timeout: T }).trim();
const installStub = () => ({ ran: false });
function write(root, rel, content) {
  const p = path.join(root, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, content);
}
/** A temp shellRoot holding only a fake installer with the given body. */
function fakeShell(body) {
  const shell = tmp("rks-san-shell-");
  write(shell, INSTALLER_REL, body);
  return shell;
}
/** Fake installer body: after delayMs, print a log line then `obj` as the JSON last line. */
const printJson = (obj, delayMs = 0) =>
  `setTimeout(() => { process.stdout.write("log line\\n" + JSON.stringify(${JSON.stringify(obj)}) + "\\n"); }, ${delayMs});\n`;
/** A fake ChildProcess for an injected async spawn; kill() emits close asynchronously. */
function fakeChild() {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.kill = vi.fn(() => { setImmediate(() => child.emit("close", null, "SIGTERM")); return true; });
  return child;
}
/** Temp shellRoot holding what attachProject reads (same set as secret-scan-arming-children). */
function makeShellRoot() {
  const root = tmp("rks-san-ashell-");
  for (const rel of ["templates/base", "templates/generic", ".rks/prompts", ".rks/project.json",
    ".claude/skills", ".claude/agents", ".routekit/hooks-manifest.json", ".routekit/skills-manifest.json",
    "scripts/vitest-runner.mjs", "scripts/lib/spawn-managed.mjs", "scripts/mcp/codex-shim.sh",
    "packages/hooks", "package.json"]) {
    const src = path.join(REPO, rel);
    if (fs.existsSync(src)) fs.cpSync(src, path.join(root, rel), { recursive: true });
  }
  write(root, HOOK_REL, HOOK_BODY);
  return root;
}
/** A child committed on `feature/work`, stamped 0.59.6 (same shape as secret-scan-arming-children). */
function makeUpgradeChild() {
  const root = tmp("rks-san-child-");
  write(root, ".rks/project.json", JSON.stringify({ id: "child", rksVersion: "0.59.6" }, null, 2) + "\n");
  write(root, "src/app.js", "export const a = 1;\n");
  write(root, ".routekit/hooks/read/a.mjs", "// old hook\n");
  write(root, ".claude/settings.json", JSON.stringify({ hooks: {} }, null, 2) + "\n");
  write(root, ".mcp.json", JSON.stringify({ mcpServers: {} }, null, 2) + "\n");
  write(root, ".gitignore", "node_modules/\n.rks/.upgrade-backup/\n.rks/.backup/\n");
  git(root, ["init", "-q", "-b", "feature/work"]);
  git(root, ["add", "-A"]);
  git(root, ["commit", "-q", "-m", "fixture"]);
  return root;
}
/** upgradeProject deps with every dependency stubbed EXCEPT armSecretScan (default seam). */
const upgradeDeps = () => ({
  readRksVersion: () => "0.59.7",
  syncProject: () => [],
  repinMcpServer: () => ({ ok: true, changed: false, argsChanged: false, envRootChanges: [] }),
  migrateChildSettingsHookPaths: () => false,
  ensureHookRegistration: () => ({ changed: false }),
  mergeRksPermissionAllow: () => ({ changed: false, reason: "unchanged", added: [], addedAsk: [] }),
  migrateConfig: () => ({ ok: true, applied: [], noOp: true }),
  seedVitestFiles: () => ({ created: [], templateMissing: [] }),
  installProvenanceWorkflow: () => ({ written: [], skipped: [] }),
  listVaultRootExcludes: () => ({ entries: [] }),
  now: () => "TS",
});

const ENV_KEYS = ["HOME", "GIT_CONFIG_NOSYSTEM", "GIT_CONFIG_GLOBAL", "GIT_CEILING_DIRECTORIES",
  "GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL", OVERRIDE];
let savedEnv;
beforeEach(() => {
  savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  const home = tmp("rks-san-home-");
  Object.assign(process.env, {
    HOME: home,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: path.join(home, ".gitconfig"),
    GIT_CEILING_DIRECTORIES: [os.tmpdir(), fs.realpathSync(os.tmpdir())].join(path.delimiter),
    GIT_AUTHOR_NAME: "t",
    GIT_AUTHOR_EMAIL: "t@example.com",
    GIT_COMMITTER_NAME: "t",
    GIT_COMMITTER_EMAIL: "t@example.com",
  });
  delete process.env[OVERRIDE];
});
afterEach(() => {
  vi.restoreAllMocks();
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  while (dirs.length) fs.rmSync(dirs.pop(), { recursive: true, force: true });
});

describe("defaultArmSecretScanAsync — non-blocking", () => {
  it("lets timers fire while the installer runs and resolves to its JSON", async () => {
    const shell = fakeShell(printJson({ armed: true, scannerSource: "path", fake: 1 }, 800));
    let ticks = 0;
    const iv = setInterval(() => { ticks += 1; }, 20);
    const res = await defaultArmSecretScanAsync({ shellRoot: shell, projectRoot: tmp("rks-san-proj-"), timeoutMs: T });
    clearInterval(iv);
    expect(ticks).toBeGreaterThan(0);
    expect(res).toEqual({ armed: true, scannerSource: "path", fake: 1 });
  }, TEST_TIMEOUT);

  it("caps buffered stdout but keeps the tail so the JSON last line survives", async () => {
    const shell = fakeShell("// never run\n");
    const child = fakeChild();
    const obj = { armed: true, scannerSource: "path", fake: "big" };
    setImmediate(() => {
      const junk = Buffer.alloc(512 * 1024, "x");
      for (let i = 0; i < 4; i += 1) child.stdout.emit("data", junk);
      child.stdout.emit("data", Buffer.from("\n" + JSON.stringify(obj) + "\n"));
      child.emit("close", 0, null);
    });
    const res = await defaultArmSecretScanAsync({ shellRoot: shell, projectRoot: tmp("rks-san-proj-"), spawn: () => child, timeoutMs: T });
    expect(res).toEqual(obj);
  });

  it("unparseable oversized stdout reports at most 500 chars from the capped tail", async () => {
    const shell = fakeShell("// never run\n");
    const child = fakeChild();
    setImmediate(() => {
      child.stdout.emit("data", Buffer.alloc(2 * 1024 * 1024, "y"));
      child.emit("close", 3, null);
    });
    const res = await defaultArmSecretScanAsync({ shellRoot: shell, projectRoot: tmp("rks-san-proj-"), spawn: () => child, timeoutMs: T });
    expect(res).toEqual({ armed: false, reason: "installer_output_unparseable", status: 3, stdout: "y".repeat(500) });
  });
});

describe("attachProject — default seam is non-blocking", () => {
  it("an interval ticks while the default-seam installer is running", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const shell = makeShellRoot();
    const marks = tmp("rks-san-marks-");
    const started = path.join(marks, "started");
    const done = path.join(marks, "done");
    write(shell, INSTALLER_REL,
      `import fs from "node:fs";\nfs.writeFileSync(${JSON.stringify(started)}, "1");\n` +
      `setTimeout(() => { fs.writeFileSync(${JSON.stringify(done)}, "1"); ` +
      `process.stdout.write(JSON.stringify({ armed: true, scannerSource: "path", fake: true }) + "\\n"); }, 800);\n`);
    let ticksWhileRunning = 0;
    const iv = setInterval(() => {
      if (fs.existsSync(started) && !fs.existsSync(done)) ticksWhileRunning += 1;
    }, 20);
    const res = await attachProject({
      shellRoot: shell, projectRoot: path.join(tmp("rks-san-parent-"), "child"), projectId: "san-attach",
      installDependencies: installStub,
    });
    clearInterval(iv);
    expect(ticksWhileRunning).toBeGreaterThan(0);
    expect(res.secretScan).toEqual({ armed: true, scannerSource: "path", fake: true });
  }, TEST_TIMEOUT);
});

describe("defaultArmSecretScanAsync — parity with defaultArmSecretScan", () => {
  it("installer missing", async () => {
    const shell = tmp("rks-san-empty-");
    const projectRoot = tmp("rks-san-proj-");
    const sync = defaultArmSecretScan({ shellRoot: shell, projectRoot });
    const asyncRes = await defaultArmSecretScanAsync({ shellRoot: shell, projectRoot });
    expect(sync.reason).toBe("installer_missing");
    expect(asyncRes).toEqual(sync);
  });

  it("valid JSON last line", async () => {
    const obj = { armed: true, scannerSource: "path", fake: "parity" };
    const shell = fakeShell(printJson(obj));
    const projectRoot = tmp("rks-san-proj-");
    const sync = defaultArmSecretScan({ shellRoot: shell, projectRoot, timeoutMs: T });
    const asyncRes = await defaultArmSecretScanAsync({ shellRoot: shell, projectRoot, timeoutMs: T });
    expect(sync).toEqual(obj);
    expect(asyncRes).toEqual(sync);
  }, TEST_TIMEOUT);

  it("unparseable output", async () => {
    const shell = fakeShell(`process.stdout.write("definitely not json\\n");\n`);
    const projectRoot = tmp("rks-san-proj-");
    const sync = defaultArmSecretScan({ shellRoot: shell, projectRoot, timeoutMs: T });
    const asyncRes = await defaultArmSecretScanAsync({ shellRoot: shell, projectRoot, timeoutMs: T });
    expect(sync).toMatchObject({ armed: false, reason: "installer_output_unparseable" });
    expect(asyncRes).toEqual(sync);
  }, TEST_TIMEOUT);

  it("spawn error", async () => {
    const shell = fakeShell("// never run\n");
    const projectRoot = tmp("rks-san-proj-");
    const sync = defaultArmSecretScan({ shellRoot: shell, projectRoot, spawn: () => ({ error: new Error("spawn boom") }) });
    const emitted = await defaultArmSecretScanAsync({
      shellRoot: shell, projectRoot, timeoutMs: T,
      spawn: () => {
        const c = fakeChild();
        setImmediate(() => { c.emit("error", new Error("spawn boom")); c.emit("close", null, null); });
        return c;
      },
    });
    const thrown = await defaultArmSecretScanAsync({
      shellRoot: shell, projectRoot, timeoutMs: T, spawn: () => { throw new Error("spawn boom"); },
    });
    expect(sync).toEqual({ armed: false, reason: "installer_spawn_failed", error: "spawn boom" });
    expect(emitted).toEqual(sync);
    expect(thrown).toEqual(sync);
  });

  it("timeout", async () => {
    const shell = fakeShell("setTimeout(() => {}, 5000);\n");
    const projectRoot = tmp("rks-san-proj-");
    const sync = defaultArmSecretScan({ shellRoot: shell, projectRoot, timeoutMs: 300 });
    const asyncRes = await defaultArmSecretScanAsync({ shellRoot: shell, projectRoot, timeoutMs: 300 });
    const expected = { armed: false, reason: "installer_spawn_failed", error: `spawnSync ${process.execPath} ETIMEDOUT` };
    expect(sync).toEqual(expected);
    expect(asyncRes).toEqual(expected);
    expect(asyncRes).toEqual(sync);
  }, TEST_TIMEOUT);
});

describe("defaultArmSecretScanAsync — timeout kills the child", () => {
  it("kills the injected child and resolves not armed without rejecting", async () => {
    const shell = fakeShell("// never run\n");
    const child = fakeChild();
    const spawnSpy = vi.fn(() => child);
    const p = defaultArmSecretScanAsync({ shellRoot: shell, projectRoot: tmp("rks-san-proj-"), spawn: spawnSpy, timeoutMs: 50 });
    await expect(p).resolves.toMatchObject({ armed: false });
    expect(child.kill).toHaveBeenCalled();
    expect(spawnSpy).toHaveBeenCalledTimes(1);
    expect(spawnSpy.mock.calls[0][0]).toBe(process.execPath);
  });

  it("escalates to SIGKILL and destroys the pipes when the child ignores SIGTERM", async () => {
    const shell = fakeShell("// never run\n");
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.stdout.destroy = vi.fn();
    child.stderr.destroy = vi.fn();
    // Ignores SIGTERM (no close); only SIGKILL makes it exit.
    child.kill = vi.fn((sig) => {
      if (sig === "SIGKILL") setImmediate(() => { child.emit("exit", null, "SIGKILL"); child.emit("close", null, "SIGKILL"); });
      return true;
    });
    const res = await defaultArmSecretScanAsync({
      shellRoot: shell, projectRoot: tmp("rks-san-proj-"), spawn: () => child, timeoutMs: 30, killGraceMs: 60,
    });
    expect(res).toMatchObject({ armed: false, reason: "installer_spawn_failed" });
    expect(child.kill).toHaveBeenCalledTimes(1);
    expect(child.kill.mock.calls[0][0]).toBeUndefined();
    expect(child.stdout.destroy).toHaveBeenCalled();
    expect(child.stderr.destroy).toHaveBeenCalled();
    await vi.waitFor(() => expect(child.kill).toHaveBeenCalledWith("SIGKILL"), { timeout: 2000, interval: 10 });
  });

  it("does not send SIGKILL when the child exits on SIGTERM within the grace period", async () => {
    const shell = fakeShell("// never run\n");
    const child = fakeChild();
    child.kill = vi.fn(() => { setImmediate(() => { child.emit("exit", null, "SIGTERM"); child.emit("close", null, "SIGTERM"); }); return true; });
    const res = await defaultArmSecretScanAsync({
      shellRoot: shell, projectRoot: tmp("rks-san-proj-"), spawn: () => child, timeoutMs: 30, killGraceMs: 60,
    });
    expect(res).toMatchObject({ armed: false });
    await new Promise((r) => setTimeout(r, 150));
    expect(child.kill).toHaveBeenCalledTimes(1);
  });
});

describe("upgradeProject — keeps the synchronous seam", () => {
  it("returns secretScan as a plain object from the default seam", () => {
    const root = makeUpgradeChild();
    const shell = tmp("rks-san-ushell-");
    write(shell, ".routekit/hooks-manifest.json", "{}\n");
    write(shell, HOOK_REL, HOOK_BODY);
    write(shell, INSTALLER_REL, printJson({ armed: true, scannerSource: "path", fake: "upgrade" }));
    const r = upgradeProject({ projectRoot: root, projectId: "child", shellRoot: shell, opts: {} }, upgradeDeps());
    expect(typeof r.secretScan?.then).toBe("undefined");
    expect(r.secretScan).toMatchObject({ armed: true, scannerSource: "path", fake: "upgrade" });
  }, TEST_TIMEOUT);
});

describe("bootstrap.mjs — runDependencyInstall comment placement", () => {
  it("the doc comment sits directly above runDependencyInstall, not above the gitleaks banner", () => {
    const src = fs.readFileSync(BOOTSTRAP_SRC, "utf8");
    const detect = src.indexOf("export function detectEcosystem(");
    const hookRel = src.indexOf("export const SECRET_SCAN_HOOK_REL");
    const comment = src.indexOf("// Install a freshly-scaffolded child's declared deps");
    const fn = src.indexOf("export function runDependencyInstall(");
    expect(detect).toBeGreaterThan(-1);
    expect(hookRel).toBeGreaterThan(detect);
    expect(comment).toBeGreaterThan(hookRel);
    expect(fn).toBeGreaterThan(comment);
    const between = src.slice(comment, fn).split("\n").map((l) => l.trim()).filter(Boolean);
    expect(between.every((l) => l.startsWith("//"))).toBe(true);
    expect(src.slice(detect, hookRel)).not.toContain("freshly-scaffolded");
  });
});
