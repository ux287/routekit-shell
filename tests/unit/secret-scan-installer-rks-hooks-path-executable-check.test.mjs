// tests/unit/secret-scan-installer-rks-hooks-path-executable-check.test.mjs
// backlog.fix.secret-scan-installer-rks-hooks-path-executable-check
// The installer reports the rks core.hooksPath route armed only when the tracked hook file is
// executable, the same verdict preflight reaches. POSIX-only: the executable bit has no meaning
// on win32, so every block is describe.skipIf(IS_WIN).
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { checkSecretScanPosture } from "../../packages/mcp-rks/src/server/preflight.mjs";
import { armSecretScan, installPreCommitShim } from "../../scripts/install-git-hooks.mjs";
import { secretScanNotArmedWarning } from "../../packages/cli/src/project/bootstrap.mjs";

const IS_WIN = process.platform === "win32";
const T = 15_000;
const TEST_TIMEOUT = 60_000;
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const SCRIPT = path.join(REPO_ROOT, "scripts", "install-git-hooks.mjs");
const HOOK_REL = ".routekit/git-hooks/pre-commit";
const HOOK_SRC = path.join(REPO_ROOT, ".routekit", "git-hooks", "pre-commit");
const OVERRIDE = "RKS_ALLOW_UNSCANNED_COMMIT";
const ARMED_LINE = "secret scan armed";
const CHMOD_FIX = "chmod +x .routekit/git-hooks/pre-commit";

const tmps = [];
const ENV_KEYS = ["HOME", "GIT_CONFIG_NOSYSTEM", "GIT_CONFIG_GLOBAL", "GIT_CEILING_DIRECTORIES", OVERRIDE];
let savedEnv;

function mkTmp(name) {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `${name}-`)));
  tmps.push(d);
  return d;
}

beforeEach(() => {
  savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  const home = mkTmp("rks-hpx-home");
  Object.assign(process.env, {
    HOME: home,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: path.join(home, ".gitconfig"),
    GIT_CEILING_DIRECTORIES: [os.tmpdir(), fs.realpathSync(os.tmpdir())].join(path.delimiter),
  });
  delete process.env[OVERRIDE];
});

afterEach(() => {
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

/** A stub gitleaks that answers `version` and exits 0 otherwise. */
function stubScannerDir() {
  const dir = mkTmp("rks-hpx-stub-gitleaks");
  write(dir, "gitleaks", '#!/bin/sh\nif [ "$1" = "version" ]; then echo 8.30.1; exit 0; fi\nexit 0\n', 0o755);
  return dir;
}

/** A repo with core.hooksPath=.routekit/git-hooks; the tracked hook is written at `mode`, or not at all when null. */
function rksRepo(mode) {
  const root = mkTmp("rks-hpx-repo");
  git(root, ["init", "-q"]);
  if (mode !== null) write(root, HOOK_REL, fs.readFileSync(HOOK_SRC), mode);
  git(root, ["config", "--local", "core.hooksPath", ".routekit/git-hooks"]);
  return root;
}

const rejectingFetch = async () => {
  throw new Error("network down (stub)");
};
const arm = (root) => armSecretScan(root, { fetchImpl: rejectingFetch, env: { PATH: stubScannerDir() }, cacheDirs: [] });
const check = (root) => checkSecretScanPosture({ projectRoot: root, env: { PATH: stubScannerDir() } });

function fetch404Preload() {
  const file = write(mkTmp("rks-hpx-preload"), "fetch-404.mjs", 'globalThis.fetch = async () => new Response("", { status: 404 });\n');
  return pathToFileURL(file).href;
}

function runInstaller(root, extraArgs) {
  const env = { ...process.env, PATH: `${stubScannerDir()}${path.delimiter}${process.env.PATH ?? ""}` };
  delete env[OVERRIDE];
  return spawnSync(process.execPath, ["--import", fetch404Preload(), SCRIPT, "--project", root, ...extraArgs], {
    encoding: "utf-8",
    timeout: T,
    env,
  });
}

describe.skipIf(IS_WIN)("armSecretScan on the core_hooks_path_rks route", () => {
  it("reports hook_file_not_executable and not armed when the tracked pre-commit is mode 0644", async () => {
    const r = await arm(rksRepo(0o644));
    expect(r.armed).toBe(false);
    expect(r.reason).toBe("hook_file_not_executable");
  }, TEST_TIMEOUT);

  it("stays armed via core_hooks_path_rks when the tracked pre-commit is mode 0755", async () => {
    const r = await arm(rksRepo(0o755));
    expect(r.armed).toBe(true);
    expect(r.scannerSource).toBe("path");
    expect(r.hook).toEqual({ armed: true, via: "core_hooks_path_rks" });
  }, TEST_TIMEOUT);
});

describe.skipIf(IS_WIN)("installer executable check source", () => {
  it("imports the shared isExecutableFile and carries no X_OK check of its own", () => {
    const src = fs.readFileSync(SCRIPT, "utf-8");
    const imported = [...src.matchAll(/import\s*\{([^}]*)\}\s*from\s*["'][^"']*secret-scan-constants\.mjs["']/g)]
      .flatMap((m) => m[1].split(","))
      .map((s) => s.trim().split(/\s+as\s+/)[0])
      .filter(Boolean);
    expect(imported).toContain("isExecutableFile");
    expect(src).not.toContain("X_OK");
  });
});

describe.skipIf(IS_WIN)("installPreCommitShim rks route without the rks folder", () => {
  it("returns armed via core_hooks_path_rks when .routekit/git-hooks does not exist", () => {
    const root = rksRepo(null);
    expect(fs.existsSync(path.join(root, ".routekit", "git-hooks"))).toBe(false);
    expect(installPreCommitShim(root)).toEqual({ armed: true, via: "core_hooks_path_rks" });
    expect(fs.existsSync(path.join(root, ".routekit", "git-hooks"))).toBe(false);
    expect(fs.existsSync(path.join(root, ".git", "hooks", "pre-commit"))).toBe(false);
  });
});

describe.skipIf(IS_WIN)("installer and preflight parity for a non-executable rks hook", () => {
  it("both report not armed with the same hook_file_not_executable reason", async () => {
    const root = rksRepo(0o644);
    const c = check(root);
    const r = await arm(root);
    expect([r.armed, r.reason]).toEqual([false, "hook_file_not_executable"]);
    expect([c.posture.hookArmed, c.posture.hookReason]).toEqual([false, "hook_file_not_executable"]);
    expect(r.reason).toBe(c.posture.hookReason);
  }, TEST_TIMEOUT);

  it("both report hook_file_missing, not hook_file_not_executable, when the hook path is a directory", async () => {
    const root = rksRepo(null);
    fs.mkdirSync(path.join(root, HOOK_REL), { recursive: true });
    const c = check(root);
    const r = await arm(root);
    expect([r.armed, r.reason]).toEqual([false, "hook_file_missing"]);
    expect([c.posture.hookArmed, c.posture.hookReason]).toEqual([false, "hook_file_missing"]);
    expect(secretScanNotArmedWarning(r)).not.toContain("chmod");
  }, TEST_TIMEOUT);
});

describe.skipIf(IS_WIN)("installer CLI on the not-executable outcome", () => {
  it("default run exits 0 and does not print the secret scan armed line", () => {
    const r = runInstaller(rksRepo(0o644), []);
    expect(r.error).toBeUndefined();
    expect(r.status).toBe(0);
    expect(r.stdout).not.toContain(ARMED_LINE);
    expect(r.stderr).toContain("hook_file_not_executable");
  }, TEST_TIMEOUT);

  it("--strict exits non-zero with reason hook_file_not_executable", () => {
    const r = runInstaller(rksRepo(0o644), ["--json", "--strict"]);
    expect(r.error).toBeUndefined();
    expect(r.status).not.toBe(0);
    const result = JSON.parse(r.stdout.trim().split("\n").pop());
    expect(result.armed).toBe(false);
    expect(result.reason).toBe("hook_file_not_executable");
  }, TEST_TIMEOUT);
});

describe.skipIf(IS_WIN)("installer CLI message for a non-executable rks hook", () => {
  it("says git will not run the hook, commits are not scanned and how to fix it, with no REFUSED line", () => {
    const r = runInstaller(rksRepo(0o644), []);
    expect(r.error).toBeUndefined();
    expect(r.status).toBe(0);
    expect(r.stderr).toContain("git will not run it");
    expect(r.stderr).toContain("commits are not scanned");
    expect(r.stderr).toContain(CHMOD_FIX);
    expect(r.stderr).not.toContain("REFUSED");
  }, TEST_TIMEOUT);
});

describe("attach and upgrade warning for a non-executable rks hook", () => {
  it("names the skipped hook, unscanned commits and the chmod fix, and claims no refusal or upgrade repair", () => {
    const w = secretScanNotArmedWarning({
      armed: false,
      reason: "hook_file_not_executable",
      hook: { armed: true, via: "core_hooks_path_rks" },
    });
    expect(w).toContain("NOT armed (hook_file_not_executable)");
    expect(w).toContain("git will not run it");
    expect(w).toContain("commits are not scanned");
    expect(w).toContain(CHMOD_FIX);
    expect(w).toContain("routekit project upgrade does not change");
    expect(w).not.toContain("Commits may be refused");
    expect(w).not.toContain("until a scanner is provisioned");
  });
});

describe.skipIf(IS_WIN)("attach and upgrade warning from the installer real result", () => {
  it("builds the hook_file_not_executable warning from armSecretScan on a mode-0644 rks hook", async () => {
    const r = await arm(rksRepo(0o644));
    expect(r.reason).toBe("hook_file_not_executable");
    const w = secretScanNotArmedWarning(r);
    expect(w).toContain("NOT armed (hook_file_not_executable)");
    expect(w).toContain(CHMOD_FIX);
    expect(w).not.toContain("Commits may be refused");
  }, TEST_TIMEOUT);
});
