/**
 * backlog.feat.detect-project-test-runner — Stage 3 (attach and the init/attach CLI).
 *
 * attachProject runs for real in temp folders with real git, under an isolated git env restored in
 * afterEach (pattern: tests/unit/project-init-install-outcome-line.test.mjs). Every spawn in this
 * file passes an explicit timeout and every real attach test has a per-test timeout. Every
 * attachProject call passes a TEMP shellRoot and an install stub (no npm). CLI cases inject
 * attachProject through handleProjectCommand deps.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { attachProject, storeTestRunnerIfIgnored } from "../../packages/cli/src/project/bootstrap.mjs";
import { handleProjectCommand } from "../../packages/cli/src/cli/project.js";
import { TEST_RUNNER_RECORD_REL } from "../../packages/mcp-rks/src/shared/test-runner-detection.mjs";

const GIT_TIMEOUT = 15_000;
const TEST_TIMEOUT = 60_000;
const REPO = path.resolve(import.meta.dirname, "../..");
const ENV_KEYS = ["HOME", "GIT_CONFIG_NOSYSTEM", "GIT_CONFIG_GLOBAL", "GIT_CEILING_DIRECTORIES",
  "GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL"];
const MOCHA_PKG = JSON.stringify({ name: "x", devDependencies: { mocha: "10.2.0" } }, null, 2);
const NOT_IGNORED_LINE = "The test runner result was not stored: .rks/state/test-runner.json is not git-ignored in this project. The next upgrade or doctor run adds the ignore rule and stores it.";
const NO_MANIFEST_LINE = "No supported dependency manifest was detected; no dependency install was run.";
const TR = {
  ok: true,
  result: null,
  stored: { written: true, path: ".rks/state/test-runner.json" },
  lines: ["project root: mocha found", "commitTestCommand is missing"],
  error: null,
};
const tmps = [];
let savedEnv;

function mkTmp(name) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), name));
  tmps.push(d);
  return d;
}
function git(cwd, args) {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", timeout: GIT_TIMEOUT });
  if (r.error) throw r.error;
  return r;
}
function gitOk(cwd, args) {
  const r = git(cwd, args);
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
  return r.stdout;
}

/** Temp shellRoot holding what attachProject reads (same set as project-init-install-outcome-line). */
function makeShellRoot() {
  const root = mkTmp("rks-trd-shell-");
  for (const rel of ["templates/base", "templates/generic", ".rks/prompts", ".rks/project.json",
    ".claude/skills", ".claude/agents", ".routekit/hooks-manifest.json", ".routekit/skills-manifest.json",
    "scripts/vitest-runner.mjs", "scripts/lib/spawn-managed.mjs", "scripts/mcp/codex-shim.sh",
    "packages/hooks", "package.json"]) {
    const src = path.join(REPO, rel);
    if (fs.existsSync(src)) fs.cpSync(src, path.join(root, rel), { recursive: true });
  }
  return root;
}

async function attach(projectRoot) {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  return attachProject({
    shellRoot: makeShellRoot(),
    projectRoot,
    projectId: "trd-attach",
    installDependencies: async () => ({ ran: false }),
  });
}

const logged = (spy) => spy.mock.calls.map((c) => c.map(String).join(" "));
function printedJson(lines) {
  const objs = [];
  for (const l of lines) {
    if (!l.trim().startsWith("{")) continue;
    try {
      objs.push(JSON.parse(l));
    } catch { /* not JSON */ }
  }
  return objs;
}
function cliDeps(boot, exit) {
  return {
    processExit: (code) => exit.push(code),
    initProjectFromStack: async (args) => ({ targetPath: args.targetPath }),
    listTemplates: () => [{ stackId: "s" }],
    attachProject: async () => boot,
    verifyProjectRoot: () => ({ status: "pass", checks: [] }),
  };
}
async function runCli(sub, boot) {
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  const exit = [];
  const kv = sub === "init"
    ? { id: "p", stack: "s", path: mkTmp("rks-trd-cli-i-") }
    : { id: "p", path: mkTmp("rks-trd-cli-a-") };
  await handleProjectCommand({ sub, kv, SHELL_ROOT: mkTmp("rks-trd-cli-shell-"), args: [] }, cliDeps(boot, exit));
  const lines = logged(log);
  return { lines, json: printedJson(lines), exit };
}

beforeEach(() => {
  savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  const home = mkTmp("rks-trd-home-");
  Object.assign(process.env, {
    HOME: home,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: path.join(home, ".gitconfig"),
    // Both spellings: on macOS os.tmpdir() is under /var, which realpaths to /private/var.
    GIT_CEILING_DIRECTORIES: [os.tmpdir(), fs.realpathSync(os.tmpdir())].join(path.delimiter),
    GIT_AUTHOR_NAME: "t",
    GIT_AUTHOR_EMAIL: "t@example.com",
    GIT_COMMITTER_NAME: "t",
    GIT_COMMITTER_EMAIL: "t@example.com",
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  for (const d of tmps.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

describe("attachProject returns and stores the test runner result", () => {
  it("a fresh folder given the template .gitignore: the result is returned and the record is stored, ignored and untracked", async () => {
    const root = mkTmp("rks-trd-fresh-");
    fs.writeFileSync(path.join(root, "package.json"), MOCHA_PKG);
    const res = await attach(root);
    expect(res.ok).toBe(true);
    expect(gitOk(root, ["rev-parse", "--is-inside-work-tree"]).trim()).toBe("true");
    expect(res.testRunner.ok).toBe(true);
    const rootFolder = res.testRunner.result.folders.find((f) => f.folder === ".");
    expect(rootFolder.outcome).toBe("unsupported");
    expect(rootFolder.runners.map((r) => r.name)).toEqual(["mocha"]);
    expect(res.testRunner.stored).toEqual({ written: true, path: TEST_RUNNER_RECORD_REL });
    // Ship review item 1: the outcome carries the unsupported runner's issue text.
    expect(res.testRunner.issueTexts.map((t) => [t.folder, t.runner])).toEqual([[".", "mocha"]]);
    expect(res.testRunner.issueTexts[0].text).toContain("Title: Support the mocha test runner");
    expect(fs.existsSync(path.join(root, TEST_RUNNER_RECORD_REL))).toBe(true);
    expect(git(root, ["check-ignore", "-q", "--", TEST_RUNNER_RECORD_REL]).status).toBe(0);
    expect(gitOk(root, ["ls-files", "--", TEST_RUNNER_RECORD_REL]).trim()).toBe("");
    expect(gitOk(root, ["status", "--porcelain", "--untracked-files=all", "--", ".rks/state"]).trim()).toBe("");
  }, TEST_TIMEOUT);

  it("a git repository with no commits and its own .gitignore: nothing is stored, reason not_ignored, and the record is not in the baseline commit", async () => {
    const root = mkTmp("rks-trd-own-");
    gitOk(root, ["init", "-q"]);
    fs.writeFileSync(path.join(root, ".gitignore"), "node_modules/\n");
    fs.writeFileSync(path.join(root, "package.json"), MOCHA_PKG);
    const res = await attach(root);
    expect(res.ok).toBe(true);
    // Precondition of the scenario: the project's own .gitignore does not cover the record.
    expect(git(root, ["check-ignore", "-q", "--", TEST_RUNNER_RECORD_REL]).status).toBe(1);
    expect(res.testRunner.ok).toBe(true);
    expect(res.testRunner.stored).toEqual({ written: false, path: TEST_RUNNER_RECORD_REL, reason: "not_ignored" });
    expect(res.testRunner.lines).toContain(NOT_IGNORED_LINE);
    expect(fs.existsSync(path.join(root, TEST_RUNNER_RECORD_REL))).toBe(false);
    expect(git(root, ["rev-parse", "--verify", "-q", "HEAD"]).status).toBe(0);
    expect(gitOk(root, ["ls-tree", "-r", "--name-only", "HEAD"]).split("\n")).not.toContain(TEST_RUNNER_RECORD_REL);
    expect(gitOk(root, ["ls-files", "--", TEST_RUNNER_RECORD_REL]).trim()).toBe("");
  }, TEST_TIMEOUT);
});

describe("storeTestRunnerIfIgnored tells not-ignored apart from a failed git check-ignore (ship review item 5)", () => {
  const outcome = () => ({ ok: true, result: { folders: [] }, stored: { written: false, reason: "not_requested" }, lines: ["l1"], error: null });
  const gitErr = (props) => Object.assign(new Error(props.message || "git failed"), props);

  it("exit 0 (ignored): stores through write, and calls git check-ignore with a 30 s timeout in the project root", () => {
    const exec = vi.fn();
    const write = vi.fn(() => ({ written: true, path: TEST_RUNNER_RECORD_REL }));
    const tr = storeTestRunnerIfIgnored("/p", outcome(), { exec, write });
    expect(exec).toHaveBeenCalledTimes(1);
    const [cmd, args, opts] = exec.mock.calls[0];
    expect([cmd, args]).toEqual(["git", ["check-ignore", "-q", "--", TEST_RUNNER_RECORD_REL]]);
    expect(opts).toMatchObject({ cwd: "/p", timeout: 30_000 });
    expect(write).toHaveBeenCalledWith("/p", { folders: [] });
    expect(tr.stored).toEqual({ written: true, path: TEST_RUNNER_RECORD_REL });
    expect(tr.lines).toEqual(["l1"]);
  });

  it("exit 1 (not ignored): not stored, reason not_ignored, and the not-ignored line", () => {
    const write = vi.fn();
    const tr = storeTestRunnerIfIgnored("/p", outcome(), { exec: () => { throw gitErr({ status: 1 }); }, write });
    expect(write).not.toHaveBeenCalled();
    expect(tr.stored).toEqual({ written: false, path: TEST_RUNNER_RECORD_REL, reason: "not_ignored" });
    expect(tr.lines).toContain(NOT_IGNORED_LINE);
  });

  it.each([
    ["exit 128 (no repository)", { status: 128, message: "fatal: not a git repository" }],
    ["git missing (ENOENT, no status)", { code: "ENOENT", message: "spawnSync git ENOENT" }],
    ["a timeout (ETIMEDOUT, status null)", { code: "ETIMEDOUT", status: null, message: "spawnSync git ETIMEDOUT" }],
  ])("%s: not stored, reason check_ignore_failed with the error, never not_ignored", (_label, props) => {
    const write = vi.fn();
    const tr = storeTestRunnerIfIgnored("/p", outcome(), { exec: () => { throw gitErr(props); }, write });
    expect(write).not.toHaveBeenCalled();
    expect(tr.stored).toEqual({ written: false, path: TEST_RUNNER_RECORD_REL, reason: "check_ignore_failed", error: props.message });
    expect(tr.lines).not.toContain(NOT_IGNORED_LINE);
    expect(tr.lines[tr.lines.length - 1]).toBe(`The test runner result was not stored: could not check whether ${TEST_RUNNER_RECORD_REL} is git-ignored (${props.message}).`);
  });

  it("a failed detection (ok false) is returned unchanged and git is not run", () => {
    const exec = vi.fn();
    const failed = { ok: false, result: null, stored: { written: false, reason: "detection_failed" }, lines: ["x"], error: "boom" };
    expect(storeTestRunnerIfIgnored("/p", failed, { exec })).toEqual({ ok: false, result: null, stored: { written: false, reason: "detection_failed" }, lines: ["x"], error: "boom" });
    expect(exec).not.toHaveBeenCalled();
  });
});

describe("project init and attach print the test runner result", () => {
  it.each(["init", "attach"])("%s prints each unsupported runner's issue text, indented, after the Test runner lines (ship review item 1)", async (sub) => {
    const tr = {
      ...TR,
      result: { folders: [{ folder: ".", outcome: "unsupported", runners: [{ name: "mocha", supported: false, issueText: "Title: Support the mocha test runner\n\n- Runner: mocha" }] }] },
    };
    const { lines, exit } = await runCli(sub, { ok: true, vendor: null, dependencyInstall: { ran: false }, testRunner: tr });
    expect(exit).toEqual([0]);
    const i = lines.indexOf("Test runner: commitTestCommand is missing");
    expect(i).toBeGreaterThanOrEqual(0);
    expect(lines.slice(i + 1, i + 5)).toEqual([
      "Test runner: issue text for mocha (project root):",
      "    Title: Support the mocha test runner",
      "",
      "    - Runner: mocha",
    ]);
  });

  it("init prints one Test runner line per result line after the install-outcome line, and adds testRunner to the JSON", async () => {
    const { lines, json, exit } = await runCli("init", { ok: true, vendor: null, dependencyInstall: { ran: false }, testRunner: TR });
    expect(exit).toEqual([0]);
    const i = lines.indexOf(NO_MANIFEST_LINE);
    expect(i).toBeGreaterThanOrEqual(0);
    expect(lines.slice(i + 1, i + 3)).toEqual(["Test runner: project root: mocha found", "Test runner: commitTestCommand is missing"]);
    expect(json).toHaveLength(1);
    expect(json[0].testRunner).toEqual(TR);
  });

  it("attach prints them after the install-outcome line that follows Attached project, and adds testRunner to the JSON", async () => {
    const { lines, json, exit } = await runCli("attach", { ok: true, vendor: null, dependencyInstall: { ran: false }, testRunner: TR });
    expect(exit).toEqual([0]);
    const idx = lines.findIndex((l) => l.startsWith("Attached project"));
    expect(idx).toBeGreaterThanOrEqual(0);
    expect(lines.slice(idx + 1, idx + 4)).toEqual([
      NO_MANIFEST_LINE,
      "Test runner: project root: mocha found",
      "Test runner: commitTestCommand is missing",
    ]);
    expect(json).toHaveLength(1);
    expect(json[0].testRunner).toEqual(TR);
  });

  it.each(["init", "attach"])("%s prints no Test runner line and adds no testRunner key when attach returned none", async (sub) => {
    const { lines, json, exit } = await runCli(sub, { ok: true, vendor: null });
    expect(exit).toEqual([0]);
    expect(lines.filter((l) => l.startsWith("Test runner:"))).toEqual([]);
    expect(json).toHaveLength(1);
    expect(json[0]).not.toHaveProperty("testRunner");
  });
});
