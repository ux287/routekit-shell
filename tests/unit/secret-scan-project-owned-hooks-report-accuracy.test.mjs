// tests/unit/secret-scan-project-owned-hooks-report-accuracy.test.mjs
// backlog.fix.secret-scan-project-owned-hooks-report-accuracy
// Real temp git repos; no real gitleaks and no network. A stub gitleaks script on PATH stands in for
// the scanner. Installer CLI runs (direct, or through defaultArmSecretScan) load a node --import
// preload that makes fetch return 404, and the shell cache dir is not passed on. armSecretScan's
// scanner supply gets a fake pin and a stub fetchImpl serving a local fixture archive. Git runs
// under an isolated env (temp HOME, GIT_CONFIG_NOSYSTEM, fixed identity). Every spawn has a timeout.
// POSIX-only like tests/unit/secret-scan-advice-project-owned-hooks.test.mjs: sh stubs named gitleaks,
// chmod bits and a fixture tar holding gitleaks cannot stand in for gitleaks.exe on win32, so every
// block is describe.skipIf(IS_WIN).
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { checkSecretScanPosture } from "../../packages/mcp-rks/src/server/preflight.mjs";
import { attachProject, defaultArmSecretScan, secretScanNotArmedWarning } from "../../packages/cli/src/project/bootstrap.mjs";
import { upgradeProject } from "../../packages/cli/src/project/upgrade.mjs";
import { armSecretScan, installPreCommitShim, preCommitShim } from "../../scripts/install-git-hooks.mjs";

const IS_WIN = process.platform === "win32";
const T = 15_000;
const ARM_T = 60_000;
const TEST_TIMEOUT = 90_000;
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const SCRIPT = path.join(REPO_ROOT, "scripts", "install-git-hooks.mjs");
const CONSTANTS = path.join(REPO_ROOT, "packages", "mcp-rks", "src", "shared", "secret-scan-constants.mjs");
const PREFLIGHT = path.join(REPO_ROOT, "packages", "mcp-rks", "src", "server", "preflight.mjs");
const HOOK_SRC = path.join(REPO_ROOT, ".routekit", "git-hooks", "pre-commit");
const HOOK_REL = ".routekit/git-hooks/pre-commit";
const OVERRIDE = "RKS_ALLOW_UNSCANNED_COMMIT";
const OLD_CLAIM = "does not run rks's";
const OLD_STDERR = "secret scan is off because";
const OBSERVED = /did not install or verify/i;
const TEAM_PRE_COMMIT = "#!/bin/sh\necho team pre-commit\nexit 0\n";

const tmps = [];
const ENV_KEYS = ["HOME", "GIT_CONFIG_NOSYSTEM", "GIT_CONFIG_GLOBAL", "GIT_CEILING_DIRECTORIES",
  "GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL", OVERRIDE];
let savedEnv;
function mkTmp(name) {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `${name}-`)));
  tmps.push(d);
  return d;
}
beforeEach(() => {
  savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  const home = mkTmp("rks-hpa-home");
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
  while (tmps.length) fs.rmSync(tmps.pop(), { recursive: true, force: true });
});

function git(cwd, args) {
  const r = spawnSync("git", args, { cwd, encoding: "utf-8", timeout: T });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
  return r.stdout.trim();
}
function write(root, rel, content, mode) {
  const p = path.join(root, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, content);
  if (mode !== undefined) fs.chmodSync(p, mode);
  return p;
}
/** Raw `git config --get core.hooksPath` stdout (empty when unset). */
function hooksPathOf(root) {
  return spawnSync("git", ["config", "--get", "core.hooksPath"], { cwd: root, encoding: "utf-8", timeout: T }).stdout;
}
/** The repository's default hooks folder, absolute: <git common dir>/hooks. */
function defaultHooksDir(root) {
  return path.join(path.resolve(root, git(root, ["rev-parse", "--git-common-dir"])), "hooks");
}
function writeDefaultPreCommit(root, body) {
  const dir = defaultHooksDir(root);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "pre-commit");
  fs.writeFileSync(file, body, { mode: 0o755 });
  fs.chmodSync(file, 0o755);
  return file;
}
function writeHusky(root) {
  write(root, ".husky/_/pre-commit", "#!/bin/sh\necho team-hook\n", 0o755);
  write(root, ".husky/pre-commit", "npx lint-staged\n");
}
/** A stub gitleaks that answers `version` and exits 0 otherwise. */
function stubScannerDir() {
  const dir = mkTmp("rks-hpa-stub-gitleaks");
  write(dir, "gitleaks", '#!/bin/sh\nif [ "$1" = "version" ]; then echo 8.30.1; exit 0; fi\nexit 0\n', 0o755);
  return dir;
}
/** A repo carrying rks's executable hook file; hooksPath is a string or a function of the root. */
function makeRepo({ hooksPath = null, husky = false } = {}) {
  const root = mkTmp("rks-hpa-repo");
  git(root, ["init", "-q"]);
  write(root, HOOK_REL, fs.readFileSync(HOOK_SRC), 0o755);
  if (husky) writeHusky(root);
  if (hooksPath !== null) {
    const value = typeof hooksPath === "function" ? hooksPath(root) : hooksPath;
    git(root, ["config", "--local", "core.hooksPath", value]);
  }
  return root;
}
function check(root) {
  return checkSecretScanPosture({ projectRoot: root, env: { PATH: stubScannerDir() } });
}
function fetch404Preload() {
  const file = write(mkTmp("rks-hpa-preload"), "fetch-404.mjs", 'globalThis.fetch = async () => new Response("", { status: 404 });\n');
  return pathToFileURL(file).href;
}
function runInstaller(root, preload = fetch404Preload()) {
  const env = { ...process.env, PATH: `${stubScannerDir()}${path.delimiter}${process.env.PATH ?? ""}` };
  delete env[OVERRIDE];
  return spawnSync(process.execPath, ["--import", preload, SCRIPT, "--project", root, "--json"], {
    encoding: "utf-8",
    timeout: T,
    env,
  });
}
function lastJson(stdout) {
  return JSON.parse(stdout.trim().split("\n").pop());
}
/** core.hooksPath, every .husky file and the default-hooks-folder pre-commit, as base64. */
function snapshot(root) {
  const files = {};
  const walk = (dir) => {
    if (!fs.existsSync(dir)) return;
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else files[path.relative(root, p)] = fs.readFileSync(p).toString("base64");
    }
  };
  walk(path.join(root, ".husky"));
  const pc = path.join(defaultHooksDir(root), "pre-commit");
  if (fs.existsSync(pc)) files[path.relative(root, pc)] = fs.readFileSync(pc).toString("base64");
  return { hooksPath: hooksPathOf(root), files };
}
/** The project's own hooks: core.hooksPath=.husky/_ with husky files, or an unmarked pre-commit. */
function applyProjectHooks(root, kind) {
  if (kind === "husky") {
    writeHusky(root);
    git(root, ["config", "--local", "core.hooksPath", ".husky/_"]);
  } else {
    writeDefaultPreCommit(root, TEAM_PRE_COMMIT);
  }
}
/** defaultArmSecretScan's spawn seam: fetch stubbed to 404 and no shell cache dir, so no network. */
function stubbedDownloadSpawn(cmd, args, opts) {
  const cut = args.indexOf("--cache-dir");
  const kept = cut === -1 ? args : [...args.slice(0, cut), ...args.slice(cut + 2)];
  return spawnSync(cmd, ["--import", fetch404Preload(), ...kept], { ...opts, timeout: ARM_T });
}
/** Arms through defaultArmSecretScan against the real scripts/install-git-hooks.mjs. */
const armThroughRealInstaller = (root) =>
  defaultArmSecretScan({ shellRoot: REPO_ROOT, projectRoot: root, spawn: stubbedDownloadSpawn, timeoutMs: ARM_T });
const installStub = () => ({ ran: false });
/** Temp shellRoot holding what attachProject reads (same set as secret-scan-arming-children). */
function makeShellRoot() {
  const root = mkTmp("rks-hpa-shell");
  for (const rel of ["templates/base", "templates/generic", ".rks/prompts", ".rks/project.json",
    ".claude/skills", ".claude/agents", ".routekit/hooks-manifest.json", ".routekit/skills-manifest.json",
    "scripts/vitest-runner.mjs", "scripts/lib/spawn-managed.mjs", "scripts/mcp/codex-shim.sh",
    "packages/hooks", "package.json"]) {
    const src = path.join(REPO_ROOT, rel);
    if (fs.existsSync(src)) fs.cpSync(src, path.join(root, rel), { recursive: true });
  }
  write(root, HOOK_REL, fs.readFileSync(HOOK_SRC), 0o755);
  return root;
}
/** An existing repository with history and the project's own hooks, ready for attach. */
function makeAttachChild(kind) {
  const root = mkTmp("rks-hpa-achild");
  write(root, "README.md", "# child\n");
  git(root, ["init", "-q", "-b", "main"]);
  git(root, ["add", "README.md"]);
  git(root, ["commit", "-q", "-m", "fixture"]);
  applyProjectHooks(root, kind);
  return root;
}
/** A child committed on feature/work, stamped 0.59.6, with the project's own hooks. */
function makeUpgradeChild(kind) {
  const root = mkTmp("rks-hpa-uchild");
  write(root, ".rks/project.json", JSON.stringify({ id: "child", rksVersion: "0.59.6" }, null, 2) + "\n");
  write(root, "src/app.js", "export const a = 1;\n");
  write(root, ".routekit/hooks/read/a.mjs", "// old hook\n");
  write(root, ".claude/settings.json", JSON.stringify({ hooks: {} }, null, 2) + "\n");
  write(root, ".mcp.json", JSON.stringify({ mcpServers: {} }, null, 2) + "\n");
  write(root, ".gitignore", "node_modules/\n.rks/.upgrade-backup/\n.rks/.backup/\n");
  git(root, ["init", "-q", "-b", "feature/work"]);
  git(root, ["add", "-A"]);
  git(root, ["commit", "-q", "-m", "fixture"]);
  applyProjectHooks(root, kind);
  return root;
}
function makeUpgradeShell() {
  const shell = mkTmp("rks-hpa-ushell");
  write(shell, ".routekit/hooks-manifest.json", "{}\n");
  write(shell, HOOK_REL, fs.readFileSync(HOOK_SRC), 0o755);
  return shell;
}
function upgradeDeps() {
  return {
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
    armSecretScan: armThroughRealInstaller,
  };
}
/** A tar holding a stub gitleaks, and a fake pin whose sha256 is that tar's: no network needed. */
function fixturePin() {
  const src = mkTmp("rks-hpa-fixture-src");
  write(src, "gitleaks", "#!/bin/sh\necho 8.30.1\n", 0o755);
  const file = "gitleaks-fixture.tar";
  const archive = path.join(mkTmp("rks-hpa-fixture"), file);
  const r = spawnSync("tar", ["-cf", archive, "-C", src, "gitleaks"], { encoding: "utf-8", timeout: T });
  if (r.status !== 0) throw new Error(`tar failed: ${r.stderr}`);
  const bytes = fs.readFileSync(archive);
  const sha256 = crypto.createHash("sha256").update(bytes).digest("hex");
  const key = `${process.platform}-${process.arch}`;
  return { bytes, pin: { version: "8.30.1", baseUrl: "https://fixture.invalid/", assets: { [key]: { file, sha256 } } } };
}
/**
 * A node --import preload for the real installer CLI: loadPin's read of scripts/gitleaks-pin.json
 * returns the fixture pin and fetch serves the fixture archive, so the CLI run installs a stub
 * scanner (scanner.installed true) with no network.
 */
function fixtureInstallPreload() {
  const { bytes, pin } = fixturePin();
  const dir = mkTmp("rks-hpa-preload-install");
  const archive = write(dir, "fixture.tar", bytes);
  const src = [
    'import fs from "node:fs";',
    `const PIN = ${JSON.stringify(JSON.stringify(pin))};`,
    `const ARCHIVE = ${JSON.stringify(archive)};`,
    "const readFileSync = fs.readFileSync;",
    "fs.readFileSync = function (p, ...rest) {",
    '  if (typeof p === "string" && p.endsWith("gitleaks-pin.json")) return PIN;',
    "  return readFileSync.call(this, p, ...rest);",
    "};",
    "globalThis.fetch = async () => new Response(readFileSync(ARCHIVE), { status: 200 });",
    "",
  ].join("\n");
  return pathToFileURL(write(dir, "fixture-install.mjs", src)).href;
}

const RKS_SPELLINGS = [
  ["dot-slash", () => "./.routekit/git-hooks"],
  ["trailing-slash", () => ".routekit/git-hooks/"],
  ["absolute", (root) => path.join(root, ".routekit", "git-hooks")],
];
const HUSKY_SPELLINGS = [
  ["relative", () => ".husky/_"],
  ["absolute", (root) => path.join(root, ".husky", "_")],
];
const PARITY_CASES = [
  ...RKS_SPELLINGS.map(([label, spell]) => [`rks ${label}`, () => makeRepo({ hooksPath: spell })]),
  ["default folder with rks shim", () => {
    const root = makeRepo({ hooksPath: defaultHooksDir });
    writeDefaultPreCommit(root, preCommitShim());
    return root;
  }],
  ["default folder with project pre-commit", () => {
    const root = makeRepo({ hooksPath: defaultHooksDir });
    writeDefaultPreCommit(root, TEAM_PRE_COMMIT);
    return root;
  }],
  ...HUSKY_SPELLINGS.map(([label, spell]) => [`husky ${label}`, () => makeRepo({ hooksPath: spell, husky: true })]),
];

describe.skipIf(IS_WIN)("rks hooks folder spellings", () => {
  it("installer arms via core_hooks_path_rks for dot-slash, trailing-slash and absolute spellings", () => {
    const got = RKS_SPELLINGS.map(([label, spell]) => {
      const root = makeRepo({ hooksPath: spell });
      const before = hooksPathOf(root);
      const res = installPreCommitShim(root);
      return [label, res.armed, res.via, before !== "" && hooksPathOf(root) === before];
    });
    expect(got).toEqual([
      ["dot-slash", true, "core_hooks_path_rks", true],
      ["trailing-slash", true, "core_hooks_path_rks", true],
      ["absolute", true, "core_hooks_path_rks", true],
    ]);
  });

  it("preflight does not class dot-slash, trailing-slash or absolute spellings as hooks_path_foreign", () => {
    const got = RKS_SPELLINGS.map(([label, spell]) => {
      const c = check(makeRepo({ hooksPath: spell }));
      return [label, c.posture.hookArmed, c.posture.hookReason === "hooks_path_foreign"];
    });
    expect(got).toEqual([
      ["dot-slash", true, false],
      ["trailing-slash", true, false],
      ["absolute", true, false],
    ]);
  });
});

describe.skipIf(IS_WIN)("core.hooksPath set to the default hooks folder", () => {
  it("with the rks shim both installer and preflight report armed", () => {
    const root = makeRepo({ hooksPath: defaultHooksDir });
    writeDefaultPreCommit(root, preCommitShim());
    const before = hooksPathOf(root);
    const c = check(root);
    const res = installPreCommitShim(root);
    expect(before.trim()).toBe(defaultHooksDir(root));
    expect(c.posture.hookArmed).toBe(true);
    expect(res.armed).toBe(true);
    expect(hooksPathOf(root)).toBe(before);
  });

  it("with a project-owned pre-commit both report foreign_pre_commit and the file is byte-identical", () => {
    const root = makeRepo({ hooksPath: defaultHooksDir });
    const file = writeDefaultPreCommit(root, TEAM_PRE_COMMIT);
    const before = fs.readFileSync(file);
    const c = check(root);
    const res = installPreCommitShim(root);
    expect(res.armed).toBe(false);
    expect(res.reason).toBe("foreign_pre_commit");
    expect(c.posture.hookArmed).toBe(false);
    expect(c.posture.hookReason).toBe("foreign_pre_commit");
    expect(fs.readFileSync(file).equals(before)).toBe(true);
  });
});

describe.skipIf(IS_WIN)("core.hooksPath pointing elsewhere", () => {
  it("relative and absolute .husky/_ stay core_hooks_path and hooks_path_foreign", () => {
    const got = HUSKY_SPELLINGS.map(([label, spell]) => {
      const root = makeRepo({ hooksPath: spell, husky: true });
      const c = check(root);
      const res = installPreCommitShim(root);
      return [label, res.armed, res.reason, c.posture.hookReason];
    });
    expect(got).toEqual([
      ["relative", false, "core_hooks_path", "hooks_path_foreign"],
      ["absolute", false, "core_hooks_path", "hooks_path_foreign"],
    ]);
  });

  it("installer returns a structured result instead of throwing outside a repository with a global core.hooksPath", () => {
    const outside = mkTmp("rks-hpa-norepo");
    const got = [".husky/_", path.join(outside, ".routekit", "git-hooks")].map((value) => {
      git(outside, ["config", "--global", "core.hooksPath", value]);
      const res = installPreCommitShim(outside);
      return [res.armed, res.reason ?? res.via];
    });
    expect(got).toEqual([[false, "core_hooks_path"], [true, "core_hooks_path_rks"]]);
  });
});

describe.skipIf(IS_WIN)("installer and preflight parity", () => {
  it("reach the same armed verdict for every hooksPath case", () => {
    const verdicts = PARITY_CASES.map(([label, setup]) => {
      const root = setup();
      const c = check(root);
      const res = installPreCommitShim(root);
      return [label, res.armed, c.posture.hookArmed];
    });
    const mismatched = verdicts.filter(([, installerArmed, preflightArmed]) => installerArmed !== preflightArmed);
    expect(verdicts).toHaveLength(7);
    expect(mismatched).toEqual([]);
  });

  it("both import one shared hooksPath resolver from secret-scan-constants", async () => {
    const constantsSrc = fs.readFileSync(CONSTANTS, "utf-8");
    const resolvers = [...constantsSrc.matchAll(/^export (?:async )?function (\w+)/gm)]
      .map((m) => m[1])
      .filter((name) => /hookspath/i.test(name));
    expect(resolvers).toHaveLength(1);
    const mod = await import(pathToFileURL(CONSTANTS).href);
    expect(typeof mod[resolvers[0]]).toBe("function");
    const importedFromConstants = (file) =>
      [...fs.readFileSync(file, "utf-8").matchAll(/import\s*\{([^}]*)\}\s*from\s*["'][^"']*secret-scan-constants\.mjs["']/g)]
        .flatMap((m) => m[1].split(","))
        .map((s) => s.trim().split(/\s+as\s+/)[0])
        .filter(Boolean);
    expect(importedFromConstants(PREFLIGHT)).toContain(resolvers[0]);
    expect(importedFromConstants(SCRIPT)).toContain(resolvers[0]);
  });
});

describe.skipIf(IS_WIN)("advice states only what rks observed", () => {
  it("preflight hint says rks did not install or verify its hook", () => {
    const husky = check(makeRepo({ hooksPath: ".husky/_", husky: true }));
    const foreignRoot = makeRepo();
    writeDefaultPreCommit(foreignRoot, TEAM_PRE_COMMIT);
    const foreign = check(foreignRoot);
    expect(husky.posture.hookReason).toBe("hooks_path_foreign");
    expect(foreign.posture.hookReason).toBe("foreign_pre_commit");
    expect(husky.hint).not.toContain(OLD_CLAIM);
    expect(foreign.hint).not.toContain(OLD_CLAIM);
    expect(husky.hint).toMatch(OBSERVED);
    expect(foreign.hint).toMatch(OBSERVED);
  });

  it("attach and upgrade warning says rks did not install or verify its hook", () => {
    const pathWarning = secretScanNotArmedWarning({
      armed: false, reason: "core_hooks_path", hook: { armed: false, reason: "core_hooks_path", hooksPath: ".husky/_" },
    });
    const fileWarning = secretScanNotArmedWarning({
      armed: false, reason: "foreign_pre_commit", hook: { armed: false, reason: "foreign_pre_commit", hookFile: "/repo/.git/hooks/pre-commit" },
    });
    expect(pathWarning).not.toContain(OLD_CLAIM);
    expect(fileWarning).not.toContain(OLD_CLAIM);
    expect(pathWarning).toMatch(OBSERVED);
    expect(fileWarning).toMatch(OBSERVED);
  });

  it("installer stderr says rks did not install or verify its hook", () => {
    const huskyRun = runInstaller(makeRepo({ hooksPath: ".husky/_", husky: true }));
    const foreignRoot = makeRepo();
    writeDefaultPreCommit(foreignRoot, TEAM_PRE_COMMIT);
    const foreignRun = runInstaller(foreignRoot);
    expect(lastJson(huskyRun.stdout).reason).toBe("core_hooks_path");
    expect(lastJson(foreignRun.stdout).reason).toBe("foreign_pre_commit");
    expect(huskyRun.stderr).not.toContain(OLD_STDERR);
    expect(foreignRun.stderr).not.toContain(OLD_STDERR);
    expect(huskyRun.stderr).toMatch(OBSERVED);
    expect(foreignRun.stderr).toMatch(OBSERVED);
  });
});

describe.skipIf(IS_WIN)("attach and upgrade leave project-owned hooks byte-identical", () => {
  it("attachProject leaves core.hooksPath and hook files byte-identical", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const shell = makeShellRoot();
    const got = [];
    for (const kind of ["husky", "pre-commit"]) {
      const child = makeAttachChild(kind);
      const before = snapshot(child);
      const res = await attachProject({
        shellRoot: shell, projectRoot: child, projectId: `hpa-attach-${kind}`,
        installDependencies: installStub, armSecretScan: armThroughRealInstaller,
      });
      got.push({ kind, reason: res.secretScan.reason, before, after: snapshot(child) });
    }
    expect(got.map((g) => [g.kind, g.reason])).toEqual([["husky", "core_hooks_path"], ["pre-commit", "foreign_pre_commit"]]);
    expect(Object.keys(got[0].before.files).length).toBeGreaterThan(0);
    expect(Object.keys(got[1].before.files).length).toBeGreaterThan(0);
    expect(got.map((g) => g.after)).toEqual(got.map((g) => g.before));
  }, TEST_TIMEOUT);

  it("upgradeProject leaves core.hooksPath and hook files byte-identical", () => {
    const got = ["husky", "pre-commit"].map((kind) => {
      const root = makeUpgradeChild(kind);
      const before = snapshot(root);
      const r = upgradeProject({ projectRoot: root, projectId: "child", shellRoot: makeUpgradeShell(), opts: {} }, upgradeDeps());
      return { kind, reason: r.secretScan?.reason, before, after: snapshot(root) };
    });
    expect(got.map((g) => [g.kind, g.reason])).toEqual([["husky", "core_hooks_path"], ["pre-commit", "foreign_pre_commit"]]);
    expect(Object.keys(got[0].before.files).length).toBeGreaterThan(0);
    expect(Object.keys(got[1].before.files).length).toBeGreaterThan(0);
    expect(got.map((g) => g.after)).toEqual(got.map((g) => g.before));
  }, TEST_TIMEOUT);
});

describe.skipIf(IS_WIN)("warning fed real installer output", () => {
  it("names the hooks path for core_hooks_path", () => {
    const r = runInstaller(makeRepo({ hooksPath: ".husky/_", husky: true }));
    const res = lastJson(r.stdout);
    expect(r.status).toBe(0);
    expect(res.reason).toBe("core_hooks_path");
    expect(res.hook.hooksPath).toBe(".husky/_");
    expect(secretScanNotArmedWarning(res)).toContain(".husky/_");
  });

  it("names the hook file for foreign_pre_commit", () => {
    const root = makeRepo();
    const file = writeDefaultPreCommit(root, TEAM_PRE_COMMIT);
    const r = runInstaller(root);
    const res = lastJson(r.stdout);
    expect(r.status).toBe(0);
    expect(res.reason).toBe("foreign_pre_commit");
    expect(res.hook.hookFile).toBe(file);
    expect(secretScanNotArmedWarning(res)).toContain(file);
  });
});

describe.skipIf(IS_WIN)("scanner supply with project-owned hooks", () => {
  it("armSecretScan installs the scanner with a stub download while the hook stays not armed", async () => {
    const { bytes, pin } = fixturePin();
    const fetched = [];
    const fetchImpl = async (url) => {
      fetched.push(url);
      return new Response(bytes, { status: 200 });
    };
    const env = { PATH: mkTmp("rks-hpa-empty-path") };
    const huskyRoot = makeRepo({ hooksPath: ".husky/_", husky: true });
    const foreignRoot = makeRepo();
    const foreignFile = writeDefaultPreCommit(foreignRoot, TEAM_PRE_COMMIT);
    const foreignBefore = fs.readFileSync(foreignFile);
    const husky = await armSecretScan(huskyRoot, { pin, fetchImpl, env, cacheDirs: [] });
    const foreign = await armSecretScan(foreignRoot, { pin, fetchImpl, env, cacheDirs: [] });
    expect(fetched).toHaveLength(2);
    expect([husky.armed, husky.reason, husky.hook.reason, husky.scanner.installed])
      .toEqual([false, "core_hooks_path", "core_hooks_path", true]);
    expect([foreign.armed, foreign.reason, foreign.hook.reason, foreign.scanner.installed])
      .toEqual([false, "foreign_pre_commit", "foreign_pre_commit", true]);
    expect(fs.existsSync(husky.scanner.bin)).toBe(true);
    expect(fs.readFileSync(foreignFile).equals(foreignBefore)).toBe(true);
  }, TEST_TIMEOUT);

  it("installer stderr does not say the run changed nothing overall when it installed the scanner", () => {
    const preload = fixtureInstallPreload();
    const huskyRoot = makeRepo({ hooksPath: ".husky/_", husky: true });
    const foreignRoot = makeRepo();
    writeDefaultPreCommit(foreignRoot, TEAM_PRE_COMMIT);
    const runs = [huskyRoot, foreignRoot].map((root) => {
      const r = runInstaller(root, preload);
      const res = lastJson(r.stdout);
      return [
        res.reason,
        res.scanner.installed,
        /nothing (was )?changed/i.test(r.stderr),
        /nothing (was )?changed(?! in core\.hooksPath)/i.test(r.stderr),
      ];
    });
    expect(runs).toEqual([
      ["core_hooks_path", true, true, false],
      ["foreign_pre_commit", true, true, false],
    ]);
  }, TEST_TIMEOUT);
});
