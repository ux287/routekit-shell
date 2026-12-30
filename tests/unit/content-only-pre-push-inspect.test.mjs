// backlog.fix.content-only-push-guard-with-foreign-hooks-path.report-inactive-hook
// Real git in temp dirs. HOME and git config are isolated and every spawn has a timeout.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  PRE_PUSH_MARKER,
  VAULT_ROOT_NOTE_PATHS,
  composeContentOnlyExtraPaths,
  contentOnlyPrePushWarning,
  inspectContentOnlyPrePush,
  installContentOnlyPrePush,
  listSeededNotePaths,
  renderPrePushHook,
} from "../../packages/cli/src/project/content-only.mjs";
import { runDoctor } from "../../packages/cli/src/project/doctor.mjs";
import { attachProject } from "../../packages/cli/src/project/bootstrap.mjs";
import { upgradeProject } from "../../packages/cli/src/project/upgrade.mjs";

const REPO = path.resolve(import.meta.dirname, "../..");
const CLI = path.join(REPO, "packages", "cli", "bin", "routekit.js");
const T = 30_000;
const TT = 90_000;
const CLI_T = 90_000;
const CLI_TT = 200_000;
const PROVEN_CHECK = "a direct `git push` is not checked by the current rks hook";
const PROVEN_REFUSE = "rks cannot refuse a direct push in this state";
const UNPROVEN_CHECK = "it is not confirmed that a direct `git push` is checked by the current rks hook";
const UNPROVEN_REFUSE = "it is not confirmed that rks can refuse a direct push in this state";
const MAYBE_RUNS = "not confirmed to run the rks check";
const EXTRA = ["/notes/x.md"];
const OTHER_HOOK = "#!/bin/sh\nexit 0\n";
const dirs = [];
let envSnapshot;

function tmp(name) {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), name)));
  dirs.push(d);
  return d;
}
function write(root, rel, body, mode) {
  const p = path.join(root, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, body);
  if (mode !== undefined) fs.chmodSync(p, mode);
  return p;
}
function git(cwd, args) {
  return spawnSync("git", args, { cwd, encoding: "utf8", timeout: T });
}
function gitOk(cwd, args) {
  const r = git(cwd, args);
  if (r.error || r.status !== 0) throw new Error("git " + args.join(" ") + " failed: " + (r.error ? r.error.message : r.stderr));
  return r.stdout;
}
function repo() {
  const root = tmp("rks-cppi-repo-");
  gitOk(root, ["init", "-q", "--template="]);
  gitOk(root, ["symbolic-ref", "HEAD", "refs/heads/main"]);
  write(root, "README.md", "# client\n");
  gitOk(root, ["add", "README.md"]);
  gitOk(root, ["commit", "-q", "-m", "client"]);
  return root;
}
function managedRepo(extraPaths = EXTRA) {
  const root = repo();
  installContentOnlyPrePush(root, { extraPaths });
  return root;
}
const defaultHook = (root) => path.join(root, ".git", "hooks", "pre-push");
const inspect = (root, opts = { extraPaths: EXTRA }) => inspectContentOnlyPrePush(root, opts);
const realAll = (files) => files.map((f) => fs.realpathSync(f));

// Every file under .git/hooks and .husky, plus the config, as text.
function hookState(root) {
  const out = {};
  const walk = (rel) => {
    const abs = path.join(root, rel);
    if (!fs.existsSync(abs)) return;
    for (const name of fs.readdirSync(abs).sort()) {
      const child = path.join(rel, name);
      const st = fs.statSync(path.join(root, child));
      if (st.isDirectory()) walk(child);
      else out[child] = st.mode + ":" + fs.readFileSync(path.join(root, child), "utf8");
    }
  };
  walk(path.join(".git", "hooks"));
  walk(".husky");
  const cfg = path.join(root, ".git", "config");
  out.config = fs.existsSync(cfg) ? fs.readFileSync(cfg, "utf8") : null;
  return out;
}
// A managed file in .git/hooks, and core.hooksPath at a husky folder with another hook.
function huskyRepo(extraPaths = EXTRA) {
  const root = managedRepo(extraPaths);
  write(root, ".husky/_/pre-push", OTHER_HOOK, 0o755);
  gitOk(root, ["config", "core.hooksPath", ".husky/_"]);
  return root;
}

beforeEach(() => {
  envSnapshot = { ...process.env };
  for (const k of Object.keys(process.env)) {
    if (k.startsWith("GIT_") && k !== "GIT_EXEC_PATH") delete process.env[k];
  }
  const home = tmp("rks-cppi-home-");
  const globalConfig = write(
    home,
    ".gitconfig",
    "[maintenance]\n\tauto = false\n\tautoDetach = false\n[gc]\n\tauto = 0\n\tautoDetach = false\n",
  );
  Object.assign(process.env, {
    HOME: home,
    XDG_CONFIG_HOME: path.join(home, ".config"),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: globalConfig,
    GIT_CEILING_DIRECTORIES: [os.tmpdir(), fs.realpathSync(os.tmpdir())].join(path.delimiter),
    GIT_AUTHOR_NAME: "t",
    GIT_AUTHOR_EMAIL: "t@example.com",
    GIT_COMMITTER_NAME: "t",
    GIT_COMMITTER_EMAIL: "t@example.com",
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  for (const k of Object.keys(process.env)) if (!(k in envSnapshot)) delete process.env[k];
  Object.assign(process.env, envSnapshot);
  while (dirs.length) fs.rmSync(dirs.pop(), { recursive: true, force: true });
});

describe("inspectContentOnlyPrePush", () => {
  it("is active with no reasons when the current hook is in the default folder", () => {
    const r = inspect(managedRepo());
    expect(r.state).toBe("active");
    expect(r.reasons).toEqual([]);
    expect(r.inactiveManagedFiles).toEqual([]);
    expect(contentOnlyPrePushWarning(r)).toBeNull();
  }, TT);

  it("reports missing when no hook file exists", () => {
    const r = inspect(repo());
    expect(r.state).toBe("inactive");
    expect(r.reasons).toEqual(["missing"]);
    const dangling = repo();
    fs.mkdirSync(path.join(dangling, ".git", "hooks"), { recursive: true });
    fs.symlinkSync(path.join(dangling, "gone-hook"), defaultHook(dangling));
    const d = inspect(dangling);
    expect(d.state).toBe("inactive");
    expect(d.reasons).toEqual(["missing"]);
  }, TT);

  it("reports not_managed for another hook", () => {
    const root = repo();
    write(root, ".git/hooks/pre-push", OTHER_HOOK, 0o755);
    const r = inspect(root);
    expect(r.state).toBe("inactive");
    expect(r.reasons).toEqual(["not_managed"]);
    const folder = repo();
    fs.mkdirSync(defaultHook(folder), { recursive: true });
    const f = inspect(folder);
    expect(f.state).toBe("inactive");
    expect(f.reasons).toEqual(["not_managed"]);
    expect(contentOnlyPrePushWarning(f)).toContain(UNPROVEN_CHECK);
  }, TT);

  it("reports not_executable for the current hook without an execute bit", () => {
    const root = managedRepo();
    fs.chmodSync(defaultHook(root), 0o644);
    const r = inspect(root);
    expect(r.state).toBe("inactive");
    expect(r.reasons).toEqual(["not_executable"]);
  }, TT);

  it("reports not_current for the marker with exit 0 and for an older path list", () => {
    const markerOnly = repo();
    write(markerOnly, ".git/hooks/pre-push", "#!/bin/sh\n" + PRE_PUSH_MARKER + "\nexit 0\n", 0o755);
    const a = inspect(markerOnly);
    expect(a.state).toBe("inactive");
    expect(a.reasons).toEqual(["not_current"]);
    const b = inspect(managedRepo([]));
    expect(b.state).toBe("inactive");
    expect(b.reasons).toEqual(["not_current"]);
  }, TT);

  it("is never active when the expected text is not known", () => {
    const r = inspectContentOnlyPrePush(managedRepo([]));
    expect(r.state).toBe("inactive");
    expect(r.reasons).toEqual(["not_current"]);
  }, TT);

  it("reports error for a folder with no repository and for a broken .git file", () => {
    const a = inspect(tmp("rks-cppi-nogit-"));
    expect(a.state).toBe("inactive");
    expect(a.reasons).toEqual(["error"]);
    expect(a.error.length).toBeGreaterThan(0);
    const broken = tmp("rks-cppi-broken-");
    write(broken, ".git", "gitdir: " + path.join(broken, "nowhere") + "\n");
    const b = inspect(broken);
    expect(b.state).toBe("inactive");
    expect(b.reasons).toEqual(["error"]);
  }, TT);

  it("does not use a parent repository", () => {
    const parent = managedRepo();
    const sub = path.join(parent, "sub");
    fs.mkdirSync(sub);
    const r = inspect(sub);
    expect(r.state).toBe("inactive");
    expect(r.reasons).toEqual(["error"]);
  }, TT);

  it("stops a git that hangs and reports error", () => {
    const root = managedRepo();
    const bin = tmp("rks-cppi-bin-");
    write(bin, "git", "#!/bin/sh\nexec sleep 60\n", 0o755);
    process.env.PATH = bin + path.delimiter + process.env.PATH;
    const started = Date.now();
    const r = inspect(root, { extraPaths: EXTRA, timeoutMs: 500 });
    expect(r.state).toBe("inactive");
    expect(r.reasons).toEqual(["error"]);
    expect(Date.now() - started).toBeLessThan(20_000);
  }, TT);

  it("reports both reasons for a husky folder and names the old managed file", () => {
    const root = huskyRepo();
    const r = inspect(root);
    expect(r.state).toBe("inactive");
    expect(r.reasons).toEqual(["core_hooks_path", "not_managed"]);
    expect(r.configuredHooksPath).toBe(".husky/_");
    expect(fs.realpathSync(r.hookPath)).toBe(path.join(root, ".husky", "_", "pre-push"));
    expect(realAll(r.inactiveManagedFiles)).toEqual([defaultHook(root)]);
  }, TT);

  it("is active when core.hooksPath is the folder with the current hook, relative or absolute", () => {
    const rel = managedRepo();
    gitOk(rel, ["config", "core.hooksPath", ".git/hooks"]);
    expect(inspect(rel).state).toBe("active");
    const abs = managedRepo();
    gitOk(abs, ["config", "core.hooksPath", path.join(abs, ".git", "hooks")]);
    expect(inspect(abs).state).toBe("active");
    const moved = repo();
    write(moved, "own-hooks/pre-push", renderPrePushHook(EXTRA), 0o755);
    gitOk(moved, ["config", "core.hooksPath", "own-hooks"]);
    expect(inspect(moved).state).toBe("active");
  }, TT);

  it("reports an absolute path to an empty folder as core_hooks_path and missing", () => {
    const root = managedRepo();
    const folder = tmp("rks-cppi-abs-");
    gitOk(root, ["config", "core.hooksPath", folder]);
    const r = inspect(root);
    expect(r.reasons).toEqual(["core_hooks_path", "missing"]);
    expect(r.configuredHooksPath).toBe(folder);
    expect(realAll(r.inactiveManagedFiles)).toEqual([defaultHook(root)]);
  }, TT);

  it("sees core.hooksPath in the global config, relative and absolute", () => {
    const root = managedRepo();
    expect(inspect(root).state).toBe("active");
    const folder = tmp("rks-cppi-global-");
    gitOk(root, ["config", "--global", "core.hooksPath", folder]);
    const abs = inspect(root);
    expect(abs.reasons).toEqual(["core_hooks_path", "missing"]);
    expect(abs.configuredHooksPath).toBe(folder);
    gitOk(root, ["config", "--global", "core.hooksPath", "rel-hooks"]);
    const rel = inspect(root);
    expect(rel.reasons).toEqual(["core_hooks_path", "missing"]);
    expect(path.resolve(rel.hookPath)).toBe(path.join(root, "rel-hooks", "pre-push"));
  }, TT);

  it("sees core.hooksPath in a worktree config, for that worktree only", () => {
    const root = managedRepo();
    const wt = path.join(tmp("rks-cppi-wt-"), "wt");
    gitOk(root, ["config", "extensions.worktreeConfig", "true"]);
    gitOk(root, ["worktree", "add", "-q", "-b", "side", wt]);
    gitOk(wt, ["config", "--worktree", "core.hooksPath", "wt-hooks"]);
    const side = inspect(wt);
    expect(side.reasons).toEqual(["core_hooks_path", "missing"]);
    expect(realAll(side.inactiveManagedFiles)).toEqual([defaultHook(root)]);
    expect(inspect(root).state).toBe("active");
  }, TT);

  it("resolves a linked worktree and a relative path to that worktree", () => {
    const root = managedRepo();
    const wt = path.join(tmp("rks-cppi-wt2-"), "wt");
    gitOk(root, ["worktree", "add", "-q", "-b", "side", wt]);
    expect(inspect(wt).state).toBe("active");
    write(wt, "own-hooks/pre-push", renderPrePushHook(EXTRA), 0o755);
    gitOk(root, ["config", "core.hooksPath", "own-hooks"]);
    expect(inspect(wt).state).toBe("active");
    expect(inspect(root).reasons).toEqual(["core_hooks_path", "missing"]);
  }, TT);

  it("ignores an inherited GIT_DIR in both directions", () => {
    const good = managedRepo();
    const bad = huskyRepo();
    process.env.GIT_DIR = path.join(bad, ".git");
    const control = git(good, ["config", "--get", "core.hooksPath"]);
    const a = inspect(good);
    process.env.GIT_DIR = path.join(good, ".git");
    const b = inspect(bad);
    delete process.env.GIT_DIR;
    expect(control.stdout.trim()).toBe(".husky/_");
    expect(a.state).toBe("active");
    expect(b.reasons).toEqual(["core_hooks_path", "not_managed"]);
  }, TT);

  it("agrees with real git push, and push decisions stay as they are", () => {
    const setup = (root) => {
      const bare = tmp("rks-cppi-bare-");
      gitOk(bare, ["init", "-q", "--bare", "--template="]);
      gitOk(root, ["remote", "add", "origin", bare]);
      write(root, ".mcp.json", "{}\n");
      gitOk(root, ["add", "-f", ".mcp.json"]);
      gitOk(root, ["commit", "-q", "-m", "rks file"]);
      return git(root, ["push", "origin", "HEAD:refs/heads/main"]);
    };
    const active = managedRepo();
    expect(inspect(active).state).toBe("active");
    const refused = setup(active);
    expect(refused.status).not.toBe(0);
    expect(refused.stderr).toContain(".mcp.json");
    const inactive = huskyRepo();
    expect(inspect(inactive).state).toBe("inactive");
    const allowed = setup(inactive);
    expect(allowed.status, allowed.stderr).toBe(0);
  }, TT);

  it("writes nothing and leaves the installer result as it is", () => {
    const root = huskyRepo();
    const before = hookState(root);
    inspect(root);
    expect(hookState(root)).toEqual(before);
    expect(installContentOnlyPrePush(root, { extraPaths: EXTRA })).toEqual({
      installed: false,
      reason: "core_hooks_path",
      hooksPath: ".husky/_",
    });
    expect(hookState(root)).toEqual(before);
  }, TT);

  it("uses careful words in the shared text", () => {
    const root = huskyRepo();
    const text = contentOnlyPrePushWarning(inspect(root));
    expect(text).toContain("core_hooks_path");
    expect(text).toContain("not_managed");
    expect(text).toContain(".husky/_");
    expect(text).toContain(path.join(".git", "hooks", "pre-push"));
    const others = [text, contentOnlyPrePushWarning(inspect(repo())), contentOnlyPrePushWarning(inspect(tmp("rks-cppi-text-")))];
    for (const t of others) expect(t).not.toMatch(/no check runs|rks's own pushes are checked|vault-root|offRail/i);
  }, TT);

  it("says a direct push is not checked only when git runs no hook", () => {
    const noBit = managedRepo();
    fs.chmodSync(defaultHook(noBit), 0o644);
    const empty = managedRepo();
    gitOk(empty, ["config", "core.hooksPath", tmp("rks-cppi-empty-")]);
    const mixed = inspect(huskyRepo());
    const cases = [
      [["missing"], inspect(repo())],
      [["not_executable"], inspect(noBit)],
      [["core_hooks_path", "missing"], inspect(empty)],
      [["not_managed", "not_executable"], { ...mixed, reasons: ["not_managed", "not_executable"] }],
    ];
    expect(cases).toHaveLength(4);
    for (const [reasons, result] of cases) {
      expect(result.reasons).toEqual(reasons);
      const text = contentOnlyPrePushWarning(result);
      for (const reason of reasons) expect(text).toContain(reason);
      expect(text).toContain(PROVEN_CHECK);
      expect(text).toContain(PROVEN_REFUSE);
      expect(text).not.toContain(UNPROVEN_CHECK);
      expect(text).not.toContain(UNPROVEN_REFUSE);
      expect(text).not.toContain(MAYBE_RUNS);
    }
  }, TT);

  it("says not confirmed and never cannot when the reasons do not prove it", () => {
    const other = repo();
    write(other, ".git/hooks/pre-push", OTHER_HOOK, 0o755);
    const marker = repo();
    write(marker, ".git/hooks/pre-push", "#!/bin/sh\n" + PRE_PUSH_MARKER + "\nexit 0\n", 0o755);
    const moved = repo();
    write(moved, "own-hooks/pre-push", renderPrePushHook([]), 0o755);
    gitOk(moved, ["config", "core.hooksPath", "own-hooks"]);
    const failed = inspect(tmp("rks-cppi-text-"));
    const cases = [
      [["not_managed"], inspect(other), true],
      [["core_hooks_path", "not_managed"], inspect(huskyRepo()), true],
      [["not_current"], inspect(marker), true],
      [["not_current"], inspect(managedRepo([])), true],
      [["core_hooks_path", "not_current"], inspect(moved), true],
      [["error"], failed, false],
      [["error"], { ...failed, error: "git says: cannot open config" }, false],
    ];
    expect(cases).toHaveLength(7);
    for (const [reasons, result, maybeRuns] of cases) {
      expect(result.reasons).toEqual(reasons);
      const text = contentOnlyPrePushWarning(result);
      for (const reason of reasons) expect(text).toContain(reason);
      expect(text).toContain(UNPROVEN_CHECK);
      expect(text).toContain(UNPROVEN_REFUSE);
      expect(text).not.toContain(PROVEN_CHECK);
      expect(text).not.toContain("cannot");
      expect(text.includes(MAYBE_RUNS)).toBe(maybeRuns);
    }
  }, TT);
});

describe("doctor check 10", () => {
  function shell() {
    const s = tmp("rks-cppi-shell-");
    write(s, "templates/base/notes/backlog.md", "b\n");
    write(s, "packages/hooks/write/sample.mjs", "// x\n");
    write(s, "templates/generic/.routekit/hooks/write/sample.mjs", "// x\n");
    write(s, ".routekit/hooks-manifest.json", "{}\n");
    return s;
  }
  const extraFor = (s) =>
    Array.from(
      new Set([
        ...composeContentOnlyExtraPaths(listSeededNotePaths({ shellRoot: s, stackId: null }), VAULT_ROOT_NOTE_PATHS),
        "/AGENTS.md",
        "/CLAUDE.md",
      ]),
    ).sort();
  function mark(root, contentOnly = true, more = {}) {
    write(root, ".rks/project.json", JSON.stringify({ id: "child-x", ...(contentOnly ? { vcs: { contentOnly: true } } : {}), ...more }));
    return root;
  }
  // A content-only child whose .mcp.json points at another rks shell, version 9.9.9. Another stamp makes the pin stale.
  function pinned(root, stamp = "9.9.9") {
    const other = tmp("rks-cppi-other-");
    write(other, "package.json", JSON.stringify({ name: "rks", version: "9.9.9" }));
    const bin = write(other, "packages/mcp-rks/bin/mcp-rks.mjs", "// bin\n");
    write(root, ".mcp.json", JSON.stringify({ mcpServers: { rks: { command: "node", args: [bin] } } }));
    return mark(root, true, { rksVersion: stamp });
  }
  const deps = (root, more = {}) => ({
    syncHooks: () => {},
    checkDrift: () => ({ ok: true, issues: [] }),
    syncProject: () => [],
    repinMcpServer: () => ({ ok: true }),
    migrateConfig: () => ({ ok: true, applied: [], noOp: true }),
    seedVitestFiles: () => ({ created: [], templateMissing: [] }),
    upsertProject: () => {},
    loadProjects: () => [{ id: "child-x", root }],
    ...more,
  });
  const run = (s, root, dryRun, more) => runDoctor({ shellRoot: s, dryRun, deps: deps(root, more) });
  const entries = (r) => r.findings.childContentOnlyPrePush;
  const found = (r) => r.findings.nonRecoverable.filter((n) => n.check === 10);
  const fixers = (r) => r.findings.appliedFixers.filter((n) => n.check === 10);

  it("reports inactive in wet and dry runs, writes nothing and leaves Check 9 as it is", async () => {
    const s = shell();
    const root = mark(huskyRepo(extraFor(s)));
    const before = hookState(root);
    const wet = await run(s, root, false);
    const dry = await run(s, root, true);
    expect(found(wet)).toHaveLength(1);
    expect(found(wet)[0].reasons).toEqual(["core_hooks_path", "not_managed"]);
    expect(found(wet)[0].reason).toContain(".husky/_");
    expect(found(dry)).toEqual(found(wet));
    expect(wet.exitCode).toBe(1);
    expect(fixers(wet)).toEqual([]);
    expect(fixers(dry)).toEqual([]);
    expect(hookState(root)).toEqual(before);
    expect(wet.findings.childRuntimeGitignore).toEqual([{ id: "child-x", ok: true, reason: "content-only" }]);
    expect(wet.findings.childTrackedRuntimeArtifacts).toEqual([{ id: "child-x", files: [] }]);
    expect(wet.findings.nonRecoverable.filter((n) => n.check === 9)).toEqual([]);
  }, TT);

  it("reports active in wet and dry runs", async () => {
    const s = shell();
    const root = mark(managedRepo(extraFor(s)));
    const before = hookState(root);
    const wet = await run(s, root, false);
    const dry = await run(s, root, true);
    expect(entries(wet)).toHaveLength(1);
    expect(entries(wet)[0]).toMatchObject({ id: "child-x", state: "active", reasons: [] });
    expect(entries(dry)).toEqual(entries(wet));
    expect(found(wet)).toEqual([]);
    expect(found(dry)).toEqual([]);
    expect(hookState(root)).toEqual(before);
  }, TT);

  it("gives no check 10 entry to a child that is not content-only", async () => {
    const s = shell();
    const r = await run(s, mark(huskyRepo(extraFor(s)), false), true);
    expect(entries(r)).toEqual([]);
    expect(found(r)).toEqual([]);
  }, TT);

  it("never calls a non-git content-only child active", async () => {
    const r = await run(shell(), mark(tmp("rks-cppi-plain-")), false);
    expect(entries(r)[0].state).toBe("inactive");
    expect(entries(r)[0].reasons).toEqual(["error"]);
    expect(found(r)).toHaveLength(1);
  }, TT);

  it("books an inspector that throws as an error", async () => {
    const s = shell();
    const boom = () => {
      throw new Error("boom-inspect");
    };
    const r = await run(s, mark(managedRepo(extraFor(s))), true, { inspectContentOnlyPrePush: boom });
    expect(entries(r)[0].state).toBe("inactive");
    expect(entries(r)[0].reasons).toEqual(["error"]);
    expect(entries(r)[0].error).toContain("boom-inspect");
    expect(found(r)).toHaveLength(1);
  }, TT);

  it("skips only the text check for a child pinned to another shell", async () => {
    const s = shell();
    const moved = repo();
    write(moved, "own-hooks/pre-push", renderPrePushHook(extraFor(s)), 0o755);
    gitOk(moved, ["config", "core.hooksPath", "own-hooks"]);
    const good = [managedRepo(extraFor(s)), moved];
    expect(good).toHaveLength(2);
    for (const root of good) {
      const ok = await run(s, pinned(root), true);
      expect(ok.findings.childMcpPointer[0].judgedBasis).toBe("release-pin");
      expect(entries(ok)).toHaveLength(1);
      expect(entries(ok)[0]).toMatchObject({ id: "child-x", skipped: true, reason: expect.any(String) });
      expect(entries(ok)[0].state).not.toBe("active");
      expect(found(ok)).toEqual([]);
    }
    const gone = managedRepo(extraFor(s));
    gitOk(gone, ["config", "core.hooksPath", "empty-hooks"]);
    const bad = [
      [huskyRepo(extraFor(s)), ["core_hooks_path", "not_managed"]],
      [gone, ["core_hooks_path", "missing"]],
    ];
    expect(bad).toHaveLength(2);
    for (const [root, reasons] of bad) {
      const r = await run(s, pinned(root), true);
      expect(r.findings.childMcpPointer[0].judgedBasis).toBe("release-pin");
      expect(found(r)).toHaveLength(1);
      expect(found(r)[0].reasons).toEqual(reasons);
      expect(entries(r)[0].skipped).toBeUndefined();
    }
    const stale = await run(s, pinned(managedRepo(extraFor(s)), "9.9.8"), true);
    expect(stale.findings.childMcpPointer[0].judgedBasis).toBe("stale-release-pin");
    expect(entries(stale)).toHaveLength(1);
    expect(entries(stale)[0]).toMatchObject({ id: "child-x", skipped: true, reason: expect.any(String) });
    expect(entries(stale)[0].state).not.toBe("active");
    expect(found(stale)).toEqual([]);
    expect(stale.findings.nonRecoverable.filter((n) => n.check === 3)).toHaveLength(1);
    const staleBad = await run(s, pinned(huskyRepo(extraFor(s)), "9.9.8"), true);
    expect(staleBad.findings.childMcpPointer[0].judgedBasis).toBe("stale-release-pin");
    expect(found(staleBad)).toHaveLength(1);
    expect(found(staleBad)[0].reasons).toEqual(["core_hooks_path", "not_managed"]);
    expect(entries(staleBad)[0].skipped).toBeUndefined();
  }, TT);

  it("prints active, inactive and skipped from the command", () => {
    const runCli = (s, children) => {
      write(s, "projects/index.jsonl", children.map((c) => JSON.stringify(c) + "\n").join(""));
      return spawnSync(process.execPath, [CLI, "doctor", "--dry-run"], {
        cwd: s,
        encoding: "utf8",
        timeout: CLI_T,
        env: { ...process.env, ROUTEKIT_SHELL_ROOT: s, ROUTEKIT_PROJECT_ID: "routekit-shell-core" },
      });
    };
    const s = shell();
    const on = runCli(s, [
      { id: "child-x", root: mark(managedRepo(extraFor(s))) },
      { id: "child-p", root: pinned(managedRepo(extraFor(s))) },
    ]);
    expect(on.error).toBeUndefined();
    expect(on.stdout).toContain("child child-x: content-only pre-push: active");
    expect(on.stdout).toContain("child child-p: content-only pre-push: skipped");
    const off = runCli(s, [{ id: "child-x", root: mark(huskyRepo(extraFor(s))) }]);
    expect(off.error).toBeUndefined();
    expect(off.stdout).toContain("child child-x: content-only pre-push: inactive (core_hooks_path, not_managed)");
    expect(off.stdout).toContain("NON-RECOVERABLE check=10 id=child-x");
    expect(off.status).toBe(1);
  }, CLI_TT);
});

describe("attach and upgrade warnings", () => {
  function attachShell() {
    const s = tmp("rks-cppi-ashell-");
    for (const rel of [
      "templates/base", "templates/generic", ".rks/prompts", ".rks/project.json", ".claude/skills", ".claude/agents",
      ".routekit/hooks-manifest.json", ".routekit/skills-manifest.json", "scripts/vitest-runner.mjs",
      "scripts/lib/spawn-managed.mjs", "scripts/mcp/codex-shim.sh", "packages/hooks", "package.json",
    ]) {
      const src = path.join(REPO, rel);
      if (fs.existsSync(src)) fs.cpSync(src, path.join(s, rel), { recursive: true });
    }
    return s;
  }
  const attach = (root) =>
    attachProject({
      shellRoot: attachShell(),
      projectRoot: root,
      projectId: "co-inspect",
      contentOnly: true,
      installDependencies: () => ({ ran: false }),
      armSecretScan: () => ({ armed: true }),
    });
  const upgrade = (root) => {
    const s = tmp("rks-cppi-ushell-");
    write(s, "templates/base/notes/backlog.md", "b\n");
    write(s, ".routekit/hooks-manifest.json", "{}\n");
    write(root, ".rks/project.json", JSON.stringify({ id: "child", rksVersion: "0.20.18", vcs: { contentOnly: true } }));
    return upgradeProject({ projectRoot: root, projectId: "child", shellRoot: s }, {
      readRksVersion: () => "0.20.19",
      syncProject: () => [],
      repinMcpServer: () => ({ ok: true, changed: false, argsChanged: false, envRootChanges: [] }),
      migrateChildSettingsHookPaths: () => false,
      ensureHookRegistration: () => ({ changed: false }),
      mergeRksPermissionAllow: () => ({ changed: false, reason: "unchanged", added: [], addedAsk: [] }),
      migrateConfig: () => ({ ok: true, applied: [], noOp: true }),
      seedVitestFiles: () => ({ created: [], templateMissing: [] }),
      armSecretScan: () => ({ armed: true }),
      now: () => "TS",
    });
  };
  // Both wording pairs hold this text, so the filter finds every inactive-hook warning.
  const direct = (warnings) => warnings.filter((w) => w.includes("checked by the current rks hook"));

  it("attach names the path and the old file, still succeeds and changes no hook file", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const root = huskyRepo([]);
    const before = hookState(root);
    const res = await attach(root);
    expect(res.ok).toBe(true);
    expect(res.contentOnly.prePush).toMatchObject({ installed: false, reason: "core_hooks_path" });
    const w = direct(res.contentOnly.warnings);
    expect(w).toHaveLength(1);
    expect(w[0]).toContain(UNPROVEN_CHECK);
    expect(w[0]).toContain(UNPROVEN_REFUSE);
    expect(w[0]).not.toContain("cannot");
    expect(w[0]).toContain(".husky/_");
    expect(w[0]).toContain(path.join(".git", "hooks", "pre-push"));
    expect(warn.mock.calls.map((c) => c.join(" "))).toContain("[rks.attach] " + w[0]);
    expect(hookState(root)).toEqual(before);
  }, TT);

  it("upgrade names the path and the old file and changes no hook file", () => {
    const root = huskyRepo([]);
    const before = hookState(root);
    const report = upgrade(root);
    expect(report.ok).toBe(true);
    const w = direct(report.warnings);
    expect(w).toHaveLength(1);
    expect(w[0]).toContain(UNPROVEN_CHECK);
    expect(w[0]).toContain(UNPROVEN_REFUSE);
    expect(w[0]).not.toContain("cannot");
    expect(w[0]).toContain(".husky/_");
    expect(w[0]).toContain(path.join(".git", "hooks", "pre-push"));
    expect(hookState(root)).toEqual(before);
  }, TT);

  it("attach and upgrade add no such warning when the hook is active", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const control = [inspect(huskyRepo()), inspect(repo())].map((r) => contentOnlyPrePushWarning(r));
    expect(direct(control)).toHaveLength(2);
    const res = await attach(repo());
    expect(res.contentOnly.prePush.installed).toBe(true);
    expect(direct(res.contentOnly.warnings)).toEqual([]);
    const report = upgrade(managedRepo([]));
    expect(report.contentOnly.prePush.installed).toBe(true);
    expect(direct(report.warnings)).toEqual([]);
  }, TT);
});
