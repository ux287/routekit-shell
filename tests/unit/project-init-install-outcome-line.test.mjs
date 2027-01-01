/**
 * backlog.fix.project-init-next-steps-reports-install-outcome
 *
 * attachProject returns the observed installDependencies result as dependencyInstall, the CLI JSON
 * carries it, and init/attach print one line derived only from it. Real git in temp dirs for the
 * attachProject cases; every spawn has an explicit timeout; git runs under an isolated env restored
 * in afterEach. Every attachProject call passes a TEMP shellRoot and a recording install stub (no
 * registry write, no npm). CLI cases inject attachProject through handleProjectCommand deps.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { attachProject } from "../../packages/cli/src/project/bootstrap.mjs";
import { handleProjectCommand } from "../../packages/cli/src/cli/project.js";

const TIMEOUT = 120_000;
const TEST_TIMEOUT = 60_000;
const REPO = path.resolve(import.meta.dirname, "../..");
const ENV_KEYS = ["HOME", "GIT_CONFIG_NOSYSTEM", "GIT_CONFIG_GLOBAL", "GIT_CEILING_DIRECTORIES",
  "GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL"];
const tmps = [];
let savedEnv;

const INSTALLED_LINE = "Dependencies installed during setup.";
const NO_MANIFEST_LINE = "No supported dependency manifest was detected; no dependency install was run.";
const FAILED_PREFIX = "Next steps: the automatic dependency install did not complete";
const FALLBACK_LINE = "Next steps: run npm install inside the project when you're ready.";

function mkTmp(name) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), name));
  tmps.push(d);
  return d;
}
function gitOk(cwd, args) {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", timeout: TIMEOUT });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
  return r.stdout;
}

/** A client repo with history on main whose info/exclude is a directory, so the content-only exclude write fails. */
function brokenExcludeRepo() {
  const root = mkTmp("rks-dio-client-");
  gitOk(root, ["init", "-q"]);
  gitOk(root, ["checkout", "-q", "-b", "main"]);
  fs.writeFileSync(path.join(root, "README.md"), "# client\n");
  gitOk(root, ["add", "README.md"]);
  gitOk(root, ["commit", "-q", "-m", "client baseline"]);
  const exclude = path.resolve(root, gitOk(root, ["rev-parse", "--git-path", "info/exclude"]).trim());
  fs.rmSync(exclude, { recursive: true, force: true });
  fs.mkdirSync(exclude, { recursive: true });
  return root;
}

/** Temp shellRoot holding what attachProject reads (same set as attach-existing-repo-branch-check). */
function makeShellRoot() {
  const root = mkTmp("rks-dio-shell-");
  for (const rel of ["templates/base", "templates/generic", ".rks/prompts", ".rks/project.json",
    ".claude/skills", ".claude/agents", ".routekit/hooks-manifest.json", ".routekit/skills-manifest.json",
    "scripts/vitest-runner.mjs", "scripts/lib/spawn-managed.mjs", "scripts/mcp/codex-shim.sh",
    "packages/hooks", "package.json"]) {
    const src = path.join(REPO, rel);
    if (fs.existsSync(src)) fs.cpSync(src, path.join(root, rel), { recursive: true });
  }
  return root;
}

function recordingInstall(result) {
  const calls = [];
  const fn = async (root) => {
    calls.push(root);
    return result;
  };
  fn.calls = calls;
  return fn;
}

async function attachFresh(result) {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const install = recordingInstall(result);
  const res = await attachProject({
    shellRoot: makeShellRoot(),
    projectRoot: mkTmp("rks-dio-fresh-"),
    projectId: "dio-fresh",
    installDependencies: install,
  });
  return { res, install };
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
    ? { id: "p", stack: "s", path: mkTmp("rks-dio-cli-i-") }
    : { id: "p", path: mkTmp("rks-dio-cli-a-") };
  await handleProjectCommand({ sub, kv, SHELL_ROOT: mkTmp("rks-dio-cli-shell-"), args: [] }, cliDeps(boot, exit));
  const lines = logged(log);
  return { lines, json: printedJson(lines), exit };
}

beforeEach(() => {
  savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  const home = mkTmp("rks-dio-home-");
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

describe("attachProject dependencyInstall", () => {
  it("returns a ran true ok true install result as dependencyInstall", async () => {
    const { res, install } = await attachFresh({ ran: true, ok: true });
    expect(install.calls).toHaveLength(1);
    expect(res.ok).toBe(true);
    expect(res.dependencyInstall).toEqual({ ran: true, ok: true });
  }, TEST_TIMEOUT);

  it("returns a ran false install result as dependencyInstall", async () => {
    const { res, install } = await attachFresh({ ran: false });
    expect(install.calls).toHaveLength(1);
    expect(res.dependencyInstall).toEqual({ ran: false });
  }, TEST_TIMEOUT);

  it("returns a ran true ok false install result as dependencyInstall", async () => {
    const { res, install } = await attachFresh({ ran: true, ok: false, error: "exit 1" });
    expect(install.calls).toHaveLength(1);
    expect(res.dependencyInstall).toEqual({ ran: true, ok: false, error: "exit 1" });
  }, TEST_TIMEOUT);

  it("adds no dependencyInstall field when installDependencies resolves undefined", async () => {
    const { res, install } = await attachFresh(undefined);
    expect(install.calls).toHaveLength(1);
    expect(res.ok).toBe(true);
    expect(res).not.toHaveProperty("dependencyInstall");
  }, TEST_TIMEOUT);

  it("adds no dependencyInstall field and skips the install on a content-only exclude failure", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    const install = recordingInstall({ ran: true, ok: true });
    const res = await attachProject({
      shellRoot: makeShellRoot(),
      projectRoot: brokenExcludeRepo(),
      projectId: "dio-co-fail",
      contentOnly: true,
      installDependencies: install,
    });
    expect(res.ok).toBe(false);
    expect(install.calls).toEqual([]);
    expect(res).not.toHaveProperty("dependencyInstall");
  }, TEST_TIMEOUT);
});

describe("CLI JSON dependencyInstall", () => {
  it("init JSON includes dependencyInstall when boot carries it", async () => {
    const { json, exit } = await runCli("init", { ok: true, vendor: null, dependencyInstall: { ran: true, ok: true } });
    expect(exit).toEqual([0]);
    expect(json).toHaveLength(1);
    expect(json[0].dependencyInstall).toEqual({ ran: true, ok: true });
  });

  it("init JSON has no dependencyInstall key when boot has none", async () => {
    const { json, exit } = await runCli("init", { ok: true, vendor: null });
    expect(exit).toEqual([0]);
    expect(json).toHaveLength(1);
    expect(json[0]).not.toHaveProperty("dependencyInstall");
  });
});

describe("init success install-outcome line", () => {
  it("ran true ok true prints the installed line and no run npm install line", async () => {
    const { lines, exit } = await runCli("init", { ok: true, vendor: null, dependencyInstall: { ran: true, ok: true } });
    expect(exit).toEqual([0]);
    expect(lines).toContain(INSTALLED_LINE);
    expect(lines.some((l) => l.includes("run npm install"))).toBe(false);
  });

  it("ran false prints the no-manifest line and no run npm install line", async () => {
    const { lines, exit } = await runCli("init", { ok: true, vendor: null, dependencyInstall: { ran: false } });
    expect(exit).toEqual([0]);
    expect(lines).toContain(NO_MANIFEST_LINE);
    expect(lines.some((l) => l.includes("run npm install"))).toBe(false);
  });

  it("ran true ok false prints the install-did-not-complete Next steps line", async () => {
    const { lines, exit } = await runCli("init", { ok: true, vendor: null, dependencyInstall: { ran: true, ok: false, error: "exit 1" } });
    expect(exit).toEqual([0]);
    expect(lines.some((l) => l.startsWith(FAILED_PREFIX))).toBe(true);
    expect(lines).not.toContain(INSTALLED_LINE);
  });

  it("absent dependencyInstall prints the unchanged Next steps fallback line", async () => {
    const { lines, exit } = await runCli("init", { ok: true, vendor: null });
    expect(exit).toEqual([0]);
    expect(lines).toContain(FALLBACK_LINE);
  });

  it("boot ok false prints no Next steps line and no install-outcome line", async () => {
    const { lines, exit } = await runCli("init", {
      ok: false,
      vendor: null,
      error: "content_only_exclude_failed: boom",
      dependencyInstall: { ran: true, ok: true },
    });
    expect(exit).toEqual([1]);
    expect(lines.some((l) => l.includes("Next steps"))).toBe(false);
    expect(lines).not.toContain(INSTALLED_LINE);
  });
});

describe("attach success install-outcome line", () => {
  it("prints the mapped line immediately after Attached project", async () => {
    const { lines, exit } = await runCli("attach", { ok: true, vendor: null, dependencyInstall: { ran: true, ok: true } });
    expect(exit).toEqual([0]);
    const idx = lines.findIndex((l) => l.startsWith("Attached project"));
    expect(idx).toBeGreaterThanOrEqual(0);
    expect(lines[idx + 1]).toBe(INSTALLED_LINE);
  });

  it("prints the install-did-not-complete line after Attached project when the install failed", async () => {
    const { lines, exit } = await runCli("attach", { ok: true, vendor: null, dependencyInstall: { ran: true, ok: false, error: "exit 1" } });
    expect(exit).toEqual([0]);
    const idx = lines.findIndex((l) => l.startsWith("Attached project"));
    expect(idx).toBeGreaterThanOrEqual(0);
    expect(lines[idx + 1].startsWith(FAILED_PREFIX)).toBe(true);
  });
});
