/**
 * Secret-scan advice when a project owns its git hooks
 * (backlog.fix.secret-scan-advice-project-owned-hooks).
 *
 * Real temp git repos; no real gitleaks. A stub gitleaks shell script on PATH stands in for the
 * scanner, and the installer CLI runs under a node --import preload that makes fetch return 404,
 * so no network is touched. Every spawnSync carries a timeout.
 */
import { describe, it, expect, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { checkSecretScanPosture } from "../../packages/mcp-rks/src/server/preflight.mjs";
import { secretScanNotArmedWarning } from "../../packages/cli/src/project/bootstrap.mjs";

const T = 15_000;
const IS_WIN = process.platform === "win32";
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const SCRIPT = path.join(REPO_ROOT, "scripts", "install-git-hooks.mjs");
const HOOK_SRC = path.join(REPO_ROOT, ".routekit", "git-hooks", "pre-commit");
const BY_HAND = "sh .routekit/git-hooks/pre-commit";
const REPROVISION = "Re-provision the gate";
const OVERRIDE = "RKS_ALLOW_UNSCANNED_COMMIT";
const CONTROL = /[\u0000-\u001f\u007f]/;

const tmps = [];
afterEach(() => {
  while (tmps.length) fs.rmSync(tmps.pop(), { recursive: true, force: true });
});
function mkTmp(name) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), `${name}-`));
  tmps.push(d);
  return d;
}
function git(cwd, args) {
  const r = spawnSync("git", args, { cwd, encoding: "utf-8", timeout: T });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
  return r.stdout.trim();
}
function hooksDirOf(root) {
  return path.resolve(root, git(root, ["rev-parse", "--git-path", "hooks"]));
}
function emptyPath() {
  return mkTmp("rks-empty-path");
}
/** A stub gitleaks: answers `version`, otherwise exits with `code`. */
function stubScannerDir(code = 0) {
  const dir = mkTmp("rks-stub-gitleaks");
  const body = `#!/bin/sh\nif [ "$1" = "version" ]; then echo 8.30.1; exit 0; fi\nexit ${code}\n`;
  fs.writeFileSync(path.join(dir, "gitleaks"), body, { mode: 0o755 });
  return dir;
}
/** A repo carrying rks's hook file; optional foreign core.hooksPath, optional .husky files. */
function makeRepo({ hooksPath = null, hookFile = true, husky = false } = {}) {
  const root = mkTmp("rks-owned-hooks");
  git(root, ["init", "-q"]);
  if (hookFile) {
    fs.mkdirSync(path.join(root, ".routekit", "git-hooks"), { recursive: true });
    fs.copyFileSync(HOOK_SRC, path.join(root, ".routekit", "git-hooks", "pre-commit"));
    fs.chmodSync(path.join(root, ".routekit", "git-hooks", "pre-commit"), 0o755);
  }
  if (husky) {
    fs.mkdirSync(path.join(root, ".husky", "_"), { recursive: true });
    fs.writeFileSync(path.join(root, ".husky", "_", "pre-commit"), "#!/bin/sh\necho team-hook\n", { mode: 0o755 });
    fs.writeFileSync(path.join(root, ".husky", "pre-commit"), "npx lint-staged\n");
  }
  if (hooksPath !== null) git(root, ["config", "--local", "core.hooksPath", hooksPath]);
  return root;
}
function writeForeignPreCommit(root) {
  const dir = hooksDirOf(root);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "pre-commit");
  fs.writeFileSync(file, "#!/bin/sh\necho team pre-commit\nexit 0\n", { mode: 0o755 });
  return file;
}
function check(root, env) {
  return checkSecretScanPosture({ projectRoot: root, env: env ?? { PATH: stubScannerDir(0) } });
}
function fetch404Preload() {
  const dir = mkTmp("rks-preload");
  const file = path.join(dir, "fetch-404.mjs");
  fs.writeFileSync(file, "globalThis.fetch = async () => new Response(\"\", { status: 404 });\n");
  return pathToFileURL(file).href;
}
function runInstaller(root, extra = []) {
  const env = { ...process.env, PATH: `${stubScannerDir(0)}${path.delimiter}${process.env.PATH ?? ""}` };
  delete env[OVERRIDE];
  return spawnSync(
    process.execPath,
    ["--import", fetch404Preload(), SCRIPT, "--project", root, "--json", ...extra],
    { encoding: "utf-8", timeout: T, env },
  );
}
function lastJson(stdout) {
  return JSON.parse(stdout.trim().split("\n").pop());
}
function snapshot(root) {
  const cfg = spawnSync("git", ["config", "--get", "core.hooksPath"], { cwd: root, encoding: "utf-8", timeout: T });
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
  const pc = path.join(hooksDirOf(root), "pre-commit");
  if (fs.existsSync(pc)) files[path.relative(root, pc)] = fs.readFileSync(pc).toString("base64");
  return { hooksPath: cfg.stdout, files };
}

describe.skipIf(IS_WIN)("preflight advice for a project-owned core.hooksPath", () => {
  it("names the hooks path, says upgrade and npm install will not turn the scan on, says rks did not check, and offers both actions", () => {
    const c = check(makeRepo({ hooksPath: ".husky/_" }));
    expect(c.hint).toContain(".husky/_");
    expect(c.hint).toContain("routekit project upgrade");
    expect(c.hint).toContain("npm install");
    expect(c.hint).toMatch(/will not turn/i);
    expect(c.hint).toMatch(/(does|did) not check/i);
    expect(c.hint).toMatch(/team/i);
    expect(c.hint).toContain("CI");
    expect(c.hint).toContain(BY_HAND);
  });

  it("omits the Re-provision sentence, commits are not scanned and the override variable", () => {
    const c = check(makeRepo({ hooksPath: ".husky/_" }));
    expect(c.hint).not.toContain(REPROVISION);
    expect(c.hint).not.toContain("commits are not scanned");
    expect(c.hint).not.toContain(OVERRIDE);
  });

  it("still fails with hooks_path_foreign and armed, hookArmed and passed false", () => {
    const c = check(makeRepo({ hooksPath: ".husky/_" }));
    expect(c.passed).toBe(false);
    expect(c.posture.armed).toBe(false);
    expect(c.posture.hookArmed).toBe(false);
    expect(c.posture.hookReason).toBe("hooks_path_foreign");
    expect(c.detail).toContain("hooks_path_foreign");
  });

  it("the override-set warning still appears when the override variable is set", () => {
    const c = check(makeRepo({ hooksPath: ".husky/_" }), { PATH: stubScannerDir(0), [OVERRIDE]: "1" });
    expect(c.posture.warnings).toContain("override_set_in_server_env");
    expect(c.hint).toMatch(/server/i);
  });

  it("with the hook file missing the by-hand command is not offered as ready", () => {
    const c = check(makeRepo({ hooksPath: ".husky/_", hookFile: false }));
    expect(c.passed).toBe(false);
    expect(c.hint).not.toContain(BY_HAND);
    expect(c.hint).toContain("routekit project upgrade");
    expect(c.hint).toMatch(/will not turn/i);
    expect(c.hint).not.toContain(REPROVISION);
    expect(c.hint).not.toContain("commits are not scanned");
    expect(c.hint).not.toContain(OVERRIDE);
  });

  it("with no scanner found the by-hand command is not offered as ready", () => {
    const c = check(makeRepo({ hooksPath: ".husky/_" }), { PATH: emptyPath() });
    expect(c.passed).toBe(false);
    expect(c.hint).not.toContain(BY_HAND);
    expect(c.hint).toContain("routekit project upgrade");
    expect(c.hint).toMatch(/will not turn/i);
    expect(c.hint).not.toContain(REPROVISION);
    expect(c.hint).not.toContain("commits are not scanned");
    expect(c.hint).not.toContain(OVERRIDE);
    expect(c.hint.match(/No gitleaks scanner was found/g)).toBeNull();
    expect(c.hint.match(/routekit project upgrade/g)).toHaveLength(1);
  });

  it("a hooks path holding control characters is shown cleaned on one line", () => {
    const c = check(makeRepo({ hooksPath: ".husky/\t\u001b[31m_\u2028\u2029x" }));
    expect(c.posture.hookReason).toBe("hooks_path_foreign");
    expect(c.hint).toContain(".husky/");
    expect(CONTROL.test(c.hint)).toBe(false);
    expect(/[\u2028\u2029]/.test(c.hint)).toBe(false);
  });
});

describe.skipIf(IS_WIN)("preflight advice for a project-owned pre-commit file", () => {
  it("an unmarked pre-commit gives foreign_pre_commit, fails, names the file and gives the advice", () => {
    const root = makeRepo();
    writeForeignPreCommit(root);
    const c = check(root);
    expect(c.passed).toBe(false);
    expect(c.posture.hookArmed).toBe(false);
    expect(c.posture.hookReason).toBe("foreign_pre_commit");
    expect(c.detail).toContain("foreign_pre_commit");
    expect(c.hint).toContain(path.join(".git", "hooks", "pre-commit"));
    expect(c.hint).toMatch(/team/i);
    expect(c.hint).toContain(BY_HAND);
    expect(c.hint).not.toContain(REPROVISION);
  });

  it("no pre-commit file still gives not_installed with today's hint", () => {
    const c = check(makeRepo());
    expect(c.posture.hookReason).toBe("not_installed");
    expect(c.passed).toBe(false);
    const sentence = "The gitleaks pre-commit hook is not armed (not_installed), so commits are not scanned.";
    expect(c.hint).toContain(sentence);
    expect(c.hint.indexOf(REPROVISION)).toBeGreaterThan(c.hint.indexOf(sentence));
  });

  it("an unreadable pre-commit keeps not_installed", () => {
    const root = makeRepo();
    fs.mkdirSync(path.join(hooksDirOf(root), "pre-commit"), { recursive: true });
    const c = check(root);
    expect(c.posture.hookReason).toBe("not_installed");
    expect(c.passed).toBe(false);
  });

  it("hook_file_missing keeps today's Re-provision sentence", () => {
    const c = check(makeRepo({ hooksPath: ".routekit/git-hooks", hookFile: false }));
    expect(c.posture.hookReason).toBe("hook_file_missing");
    expect(c.hint).toContain(
      "Re-provision the gate: run `npm install` in the rks shell, or `routekit project upgrade` in a child project.",
    );
  });
});

describe.skipIf(IS_WIN)("the by-hand scan reaches the scanner", () => {
  it("sh .routekit/git-hooks/pre-commit under core.hooksPath=.husky/_ exits 0 on a clean scan and 1 on a finding", () => {
    const root = makeRepo({ hooksPath: ".husky/_", husky: true });
    fs.writeFileSync(path.join(root, "app.txt"), "hello\n");
    git(root, ["add", "app.txt"]);
    const run = (code) => {
      const env = { ...process.env, PATH: `${stubScannerDir(code)}${path.delimiter}${process.env.PATH ?? ""}` };
      delete env[OVERRIDE];
      return spawnSync("sh", [".routekit/git-hooks/pre-commit"], { cwd: root, env, encoding: "utf-8", timeout: T });
    };
    expect(run(0).status).toBe(0);
    expect(run(1).status).toBe(1);
  });
});

describe("secretScanNotArmedWarning for project-owned hooks", () => {
  const noRefusal = (w) => {
    expect(w).not.toContain("may be refused");
    expect(w).not.toContain("(routekit project upgrade)");
    expect(w).not.toContain(OVERRIDE);
  };

  it("core_hooks_path names the hooks path and gives the advice without refusal, upgrade fix or skip", () => {
    const w = secretScanNotArmedWarning({ armed: false, reason: "core_hooks_path", hook: { armed: false, reason: "core_hooks_path", hooksPath: ".husky/_" } });
    expect(w).toContain(".husky/_");
    expect(w).toContain(BY_HAND);
    expect(w).toMatch(/will not turn/i);
    noRefusal(w);
  });

  it("foreign_pre_commit names the hook file and gives the advice without refusal, upgrade fix or skip", () => {
    const hookFile = "/repo/.git/hooks/pre-commit";
    const w = secretScanNotArmedWarning({ armed: false, reason: "foreign_pre_commit", hook: { armed: false, reason: "foreign_pre_commit", hookFile } });
    expect(w).toContain(hookFile);
    expect(w).toContain(BY_HAND);
    noRefusal(w);
  });

  it("works when hook details are missing", () => {
    const got = [];
    for (const reason of ["core_hooks_path", "foreign_pre_commit"]) {
      for (const result of [{ armed: false, reason }, { armed: false, reason, hook: {} }]) {
        const w = secretScanNotArmedWarning(result);
        const s = String(w);
        got.push([reason, typeof w, s.includes("undefined"), s.includes("null"), s.includes("may be refused")]);
      }
    }
    expect(got).toEqual([
      ["core_hooks_path", "string", false, false, false],
      ["core_hooks_path", "string", false, false, false],
      ["foreign_pre_commit", "string", false, false, false],
      ["foreign_pre_commit", "string", false, false, false],
    ]);
  });

  it("a hook path with a line break or control character is shown cleaned on one line", () => {
    const w = secretScanNotArmedWarning({ armed: false, reason: "core_hooks_path", hook: { hooksPath: ".husky/\n_\u0007x\u2028\u2029y" } });
    expect(CONTROL.test(w)).toBe(false);
    expect(/[\u2028\u2029]/.test(w)).toBe(false);
  });

  it("the by-hand command is offered as ready only when the arm result shows a scanner, and otherwise points to preflight", () => {
    const hook = { armed: false, reason: "core_hooks_path", hooksPath: ".husky/_" };
    const ready = secretScanNotArmedWarning({ armed: false, reason: "core_hooks_path", hook, scanner: { installed: true } });
    const unconfirmed = secretScanNotArmedWarning({ armed: false, reason: "core_hooks_path", hook, scanner: { installed: false, reason: "download_failed" } });
    expect(ready).toContain(`scan staged changes by hand from the project root with \`${BY_HAND}\``);
    expect(ready).not.toContain("preflight");
    expect(unconfirmed).not.toContain("scan staged changes by hand");
    expect(unconfirmed).toContain(BY_HAND);
    expect(unconfirmed).toMatch(/needs the hook file and a gitleaks scanner/);
    expect(unconfirmed).toContain("preflight");
    noRefusal(ready);
    noRefusal(unconfirmed);
  });

  it("other reasons keep today's text", () => {
    const w = secretScanNotArmedWarning({ armed: false, reason: "download_failed" });
    expect(w).toContain("gitleaks pre-commit secret scan NOT armed (download_failed).");
    expect(w).toContain(
      "Commits may be refused by the hook until a scanner is provisioned (routekit project upgrade); to commit without a scan set RKS_ALLOW_UNSCANNED_COMMIT=1.",
    );
  });
});

describe.skipIf(IS_WIN)("install-git-hooks CLI for project-owned hooks", () => {
  const ownHooksLine = (stderr) => {
    expect(stderr).not.toContain("REFUSED");
    expect(stderr).toMatch(/own (git )?hooks/i);
    expect(stderr).toMatch(/nothing (was )?changed/i);
  };

  it("core_hooks_path: no REFUSED line, a short own-hooks line, JSON and exit codes unchanged", () => {
    const root = makeRepo({ hooksPath: ".husky/_", husky: true });
    const r = runInstaller(root);
    expect(r.status).toBe(0);
    const res = lastJson(r.stdout);
    expect(res.armed).toBe(false);
    expect(res.reason).toBe("core_hooks_path");
    ownHooksLine(r.stderr);
    expect(runInstaller(root, ["--strict"]).status).not.toBe(0);
  });

  it("foreign_pre_commit: no REFUSED line, a short own-hooks line, JSON and exit codes unchanged", () => {
    const root = makeRepo();
    writeForeignPreCommit(root);
    const r = runInstaller(root);
    expect(r.status).toBe(0);
    const res = lastJson(r.stdout);
    expect(res.armed).toBe(false);
    expect(res.reason).toBe("foreign_pre_commit");
    ownHooksLine(r.stderr);
    expect(runInstaller(root, ["--strict"]).status).not.toBe(0);
  });

  it("other reasons still print the REFUSED line", () => {
    const dir = mkTmp("rks-not-git");
    const r = runInstaller(dir);
    expect(r.status).toBe(0);
    expect(lastJson(r.stdout).reason).toBe("not_a_git_repo");
    expect(r.stderr).toContain(
      "without gitleaks, commits are REFUSED. To skip a scan: RKS_ALLOW_UNSCANNED_COMMIT=1 git commit ...",
    );
  });
});

describe.skipIf(IS_WIN)("project-owned hooks are left byte-identical", () => {
  it("core.hooksPath and the project's hook files are byte-identical after preflight and the installer", () => {
    const huskyRoot = makeRepo({ hooksPath: ".husky/_", husky: true });
    const foreignRoot = makeRepo({ husky: true });
    writeForeignPreCommit(foreignRoot);
    const pairs = [];
    for (const root of [huskyRoot, foreignRoot]) {
      const before = snapshot(root);
      check(root);
      runInstaller(root);
      runInstaller(root, ["--strict"]);
      pairs.push([before, snapshot(root)]);
    }
    expect(pairs).toHaveLength(2);
    expect(pairs.map(([, after]) => after)).toEqual(pairs.map(([before]) => before));
  });
});
