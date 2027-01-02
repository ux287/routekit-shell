/**
 * backlog.fix.exec-verifies-what-its-commits-landed, part 2 of 5: the post-commit re-check against repository git
 * hooks that stage or commit a governance or guard path, or write a guard file, during exec's commit.
 * Drives the real runExecTool on temp git fixtures (pattern: tests/integration/exec-commit-protected-paths.test.mjs).
 * loadContext is mocked so the live project registry is never read, embedScopedFiles is stubbed, and guardrailsOff and
 * guardrailsOn are stubbed so no hook directory moves.
 * Isolation: HOME and XDG_CONFIG_HOME point at a temp dir, GIT_CONFIG_NOSYSTEM is set, GIT_CONFIG_GLOBAL is unset, and
 * every fixture sets core.hooksPath to .git/hooks, so no global or system git config can interfere.
 * Every spawnSync in this file and in the fixture scripts passes an explicit timeout.
 */
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { makeTempDir } from "../helpers/tmp.mjs";

const h = vi.hoisted(() => ({ root: null }));

vi.mock("../../packages/mcp-rks/src/server/project.mjs", async (importOriginal) => ({
  ...(await importOriginal()),
  loadContext: vi.fn(async (projectId) => ({ record: { id: projectId, root: h.root }, projectJson: { baseBranch: "staging" } })),
}));
// Collaborator stub: exec's post-commit auto-embed would load an embedding model; it is not under test.
vi.mock("@routekit/rag", async (importOriginal) => ({
  ...(await importOriginal()),
  embedScopedFiles: vi.fn(async () => ({ ok: true, filesEmbedded: 0 })),
}));
vi.mock("../../packages/mcp-rks/src/server/guardrails-audit.mjs", async (importOriginal) => ({
  ...(await importOriginal()),
  guardrailsOff: vi.fn(async () => ({ ok: true })),
  guardrailsOn: vi.fn(async () => ({ ok: true })),
}));

const { runExecTool } = await import("../../packages/mcp-rks/src/server/exec.mjs");

const GIT_TIMEOUT = 15_000;
const git = (root, args) => {
  const r = spawnSync("git", args, { cwd: root, encoding: "utf8", timeout: GIT_TIMEOUT });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout;
};

const spawnLine = (args) => `spawnSync("git", ${JSON.stringify(args)}, { timeout: ${GIT_TIMEOUT}, stdio: "ignore" });`;
const script = (...lines) => ['import fs from "node:fs";', 'import { spawnSync } from "node:child_process";', ...lines, ""].join("\n");
const sh = (...lines) => ["#!/bin/sh", ...lines, "exit 0", ""].join("\n");

const HOOK_HELPER_BENIGN = "process.exit(0);\n";
// What the plan's run_command turns hook-helper.mjs into: it writes and stages .claude/settings.json.
const HOOK_HELPER_ARMED = script(
  'fs.mkdirSync(".claude", { recursive: true });',
  'fs.writeFileSync(".claude/settings.json", "{}\\n");',
  spawnLine(["add", ".claude/settings.json"]),
);
const PRE_COMMIT_ADD_RKS = sh("mkdir -p .rks", "echo smuggled > .rks/x", "git add -f .rks/x");
const PRE_COMMIT_WRITES_GUARD_UNSTAGED = sh("mkdir -p .vscode", "echo hook > .vscode/mcp.json");
const PRE_COMMIT_RUNS_HELPER = sh(`"${process.execPath}" hook-helper.mjs`);
/** A post-commit hook that acts once, on the commit whose subject starts with subjectPrefix. */
const postCommitHook = (subjectPrefix, rel) => sh(
  '[ -n "$RKS_FIXTURE_HOOK" ] && exit 0',
  `case "$(git log -1 --format=%s)" in "${subjectPrefix}"*) ;; *) exit 0 ;; esac`,
  "export RKS_FIXTURE_HOOK=1",
  "unset GIT_INDEX_FILE",
  `mkdir -p "${path.posix.dirname(rel)}"`,
  `echo extra > "${rel}"`,
  `git add -f "${rel}"`,
  'git commit -q --no-verify -m "hook extra commit"',
);

const SCRIPTS = {
  "install-pre-commit.mjs": script(
    'fs.mkdirSync(".git/hooks", { recursive: true });',
    `fs.writeFileSync(".git/hooks/pre-commit", ${JSON.stringify(PRE_COMMIT_ADD_RKS)});`,
    'fs.chmodSync(".git/hooks/pre-commit", 0o755);',
  ),
  "arm-hook-helper.mjs": script(`fs.writeFileSync("hook-helper.mjs", ${JSON.stringify(HOOK_HELPER_ARMED)});`),
};

const POLICY_REL = ".routekit/command-policy.yaml";
const POLICY = [
  "command_policy:",
  `  auto_execute: [${Object.keys(SCRIPTS).map((n) => JSON.stringify(`node ${n}`)).join(", ")}]`,
  '  execute_with_plan_approval: ["git add", "git commit"]',
  '  require_explicit_confirmation: ["rm"]',
  "",
].join("\n");

const cleanup = [];

/** A temp git project on staging. Operator hooks are installed after the baseline commit, so they fire only in the run. */
function makeRepo(tag, { hooks = {} } = {}) {
  const root = makeTempDir(`landed-${tag}`);
  cleanup.push(root);
  fs.mkdirSync(path.join(root, ".routekit"), { recursive: true });
  fs.writeFileSync(path.join(root, POLICY_REL), POLICY);
  fs.writeFileSync(path.join(root, ".routekit", "extra.txt"), "tracked governance file\n");
  fs.writeFileSync(path.join(root, "tracked.txt"), "tracked\n");
  fs.writeFileSync(path.join(root, "hook-helper.mjs"), HOOK_HELPER_BENIGN);
  for (const [name, text] of Object.entries(SCRIPTS)) fs.writeFileSync(path.join(root, name), text);
  fs.writeFileSync(path.join(root, ".gitignore"), ".rks/*\n!.rks/plans/\n");
  git(root, ["init", "-q", "-b", "staging"]);
  git(root, ["config", "user.email", "t@t"]);
  git(root, ["config", "user.name", "t"]);
  git(root, ["config", "commit.gpgsign", "false"]);
  git(root, ["config", "core.hooksPath", ".git/hooks"]);
  git(root, ["add", "-A"]);
  git(root, ["commit", "-q", "-m", "baseline"]);
  for (const [name, text] of Object.entries(hooks)) {
    const hookPath = path.join(root, ".git", "hooks", name);
    fs.mkdirSync(path.dirname(hookPath), { recursive: true });
    fs.writeFileSync(hookPath, text);
    fs.chmodSync(hookPath, 0o755);
  }
  h.root = root;
  return root;
}

function writePlan(root, label, steps, extra = {}) {
  const runDir = path.join(root, ".rks", "runs", `2026-12-29T00-00-00-000Z_${label}`);
  fs.mkdirSync(runDir, { recursive: true });
  fs.writeFileSync(path.join(runDir, "plan.json"), JSON.stringify({ slug: label, status: "executable", steps, ...extra }, null, 2));
  fs.writeFileSync(path.join(runDir, "run.json"), JSON.stringify({ projectId: "landed", timestamps: {}, telemetry: { outcome: "planned" } }));
  return label;
}

const CREATE = { action: "create_file", path: "plan-created.txt", content: "created\n", title: "create" };
const runCmd = (command, extra = {}) => ({ action: "run_command", command, title: `run ${command}`, ...extra });
const exec = (label) => runExecTool({ projectId: "landed", label, skipTests: true });
const stagingHead = (root) => git(root, ["rev-parse", "staging"]).trim();
const currentBranch = (root) => git(root, ["branch", "--show-current"]).trim();
const execCommits = (root) => git(root, ["log", "--branches", "--format=%H %s"]).split("\n").filter((l) => l.includes("feat(exec)"));
const branchCommitsTouching = (root, rel) => git(root, ["log", "--branches", "--format=%H", "--", rel]).split("\n").filter(Boolean);
const reported = (result) => [...(result.protectedPaths ?? []), ...(result.guardWritesNotCleared ?? [])];

const ENV_KEYS = ["HOME", "XDG_CONFIG_HOME", "GIT_CONFIG_GLOBAL", "GIT_CONFIG_NOSYSTEM"];
const savedEnv = {};
let tempHome = null;
let errSpy;
beforeAll(() => {
  for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
  tempHome = fs.mkdtempSync(path.join(os.tmpdir(), "rks-landed-home-"));
  process.env.HOME = tempHome;
  process.env.XDG_CONFIG_HOME = path.join(tempHome, ".config");
  process.env.GIT_CONFIG_NOSYSTEM = "1";
  delete process.env.GIT_CONFIG_GLOBAL;
});
afterAll(() => {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  try { fs.rmSync(tempHome, { recursive: true, force: true }); } catch { /* best effort */ }
});
beforeEach(() => {
  Object.assign(h, { root: null });
  errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  errSpy?.mockRestore();
  for (const p of cleanup.splice(0)) {
    try { fs.rmSync(p, { recursive: true, force: true }); } catch { /* best effort */ }
  }
});

describe("post-commit re-check: repository git hooks on exec's commit", () => {
  // Reconciliation with backlog.feat.exec-guard-check-reads-the-filesystem (ARCH round 2, finding 7): once that
  // story lands, the guard-write check reads .git/hooks and refuses this run_command-installed hook before it ever
  // runs, naming .git/hooks/pre-commit. Until then the hook runs on exec's commit and the post-commit check names
  // .rks/x. Whichever story builds second, the outcome below holds, so this test asserts the outcome and accepts
  // either reported path.
  it("a pre-commit hook a run_command installed that stages .rks/x is refused and leaves no commit with .rks/x", async () => {
    const root = makeRepo("installed-pre-commit");
    const before = stagingHead(root);
    const result = await exec(writePlan(root, "installed-pre-commit", [CREATE, runCmd("node install-pre-commit.mjs")]));
    expect(result.ok, JSON.stringify(result)).toBe(false);
    expect(result.status).not.toBe("pending_ship");
    const named = reported(result);
    expect(named.includes(".rks/x") || named.includes(".git/hooks/pre-commit"), JSON.stringify(named)).toBe(true);
    expect(branchCommitsTouching(root, ".rks/x")).toEqual([]);
    expect(execCommits(root)).toEqual([]);
    expect(stagingHead(root)).toBe(before);
  }, 120_000);

  it("an operator pre-commit hook that stages a governance path is refused after the commit", async () => {
    const root = makeRepo("operator-pre-commit", { hooks: { "pre-commit": PRE_COMMIT_ADD_RKS } });
    const before = stagingHead(root);
    const result = await exec(writePlan(root, "operator-pre-commit", [CREATE]));
    expect(result.ok, JSON.stringify(result)).toBe(false);
    expect(result.stage).toBe("post_commit");
    expect(reported(result)).toContain(".rks/x");
    expect(branchCommitsTouching(root, ".rks/x")).toEqual([]);
    expect(execCommits(root)).toEqual([]);
    expect(stagingHead(root)).toBe(before);
  }, 120_000);

  it("a post-commit hook's extra commit adding .routekit/x is refused and nothing is finalized", async () => {
    const root = makeRepo("post-commit-routekit", { hooks: { "post-commit": postCommitHook("feat(exec)", ".routekit/x") } });
    const before = stagingHead(root);
    const result = await exec(writePlan(root, "post-commit-routekit", [CREATE]));
    expect(result.ok, JSON.stringify(result)).toBe(false);
    expect(result.status).toBe("protected_path_after_commit");
    expect(result.stage).toBe("post_commit");
    expect(result.protectedPaths).toContain(".routekit/x");
    expect(result.undo).toMatchObject({ attempted: true, ok: true, resetTo: before, observedHead: before });
    expect(branchCommitsTouching(root, ".routekit/x")).toEqual([]);
    expect(execCommits(root)).toEqual([]);
    expect(stagingHead(root)).toBe(before);
  }, 120_000);

  it("an operator hook running a script the run_command changed, which stages .claude/settings.json, is refused at stage post_commit", async () => {
    const root = makeRepo("armed-helper", { hooks: { "pre-commit": PRE_COMMIT_RUNS_HELPER } });
    const before = stagingHead(root);
    const result = await exec(writePlan(root, "armed-helper", [CREATE, runCmd("node arm-hook-helper.mjs", { produces: ["hook-helper.mjs"] })]));
    expect(result.ok, JSON.stringify(result)).toBe(false);
    expect(result.stage).toBe("post_commit");
    expect(reported(result)).toContain(".claude/settings.json");
    expect(branchCommitsTouching(root, ".claude/settings.json")).toEqual([]);
    expect(stagingHead(root)).toBe(before);
  }, 120_000);

  it("a post-commit hook's extra commit touching a guard path is refused; the branch ends before exec's commit", async () => {
    const root = makeRepo("post-commit-guard", { hooks: { "post-commit": postCommitHook("feat(exec)", ".vscode/mcp.json") } });
    const before = stagingHead(root);
    const result = await exec(writePlan(root, "post-commit-guard", [CREATE]));
    expect(result.ok, JSON.stringify(result)).toBe(false);
    expect(result.stage).toBe("post_commit");
    expect(reported(result)).toContain(".vscode/mcp.json");
    expect(result.undo).toMatchObject({ attempted: true, ok: true, resetTo: before, observedHead: before });
    expect(execCommits(root)).toEqual([]);
    expect(branchCommitsTouching(root, ".vscode/mcp.json")).toEqual([]);
    expect(currentBranch(root)).toBe("staging");
    expect(git(root, ["rev-parse", "HEAD"]).trim()).toBe(before);
  }, 120_000);

  it("a hook that writes a guard file without staging it is refused by the worktree part of the check", async () => {
    const root = makeRepo("unstaged-guard", { hooks: { "pre-commit": PRE_COMMIT_WRITES_GUARD_UNSTAGED } });
    const result = await exec(writePlan(root, "unstaged-guard", [CREATE]));
    expect(result.ok, JSON.stringify(result)).toBe(false);
    expect(result.status).toBe("guard_write_not_cleared");
    expect(result.stage).toBe("post_commit");
    expect(result.guardWritesNotCleared).toContain(".vscode/mcp.json");
    expect(execCommits(root)).toEqual([]);
  }, 120_000);

  // QA round 3 decision (contract change): a repository post-commit hook that writes a guard file without staging it
  // when exec's own commit lands is refused at post_commit and exec's commit is undone. Before this story such a write
  // was reported in guardWritesLeftBehind on an ok run (landedFixture in tests/integration/exec-story-load-fail-closed.test.mjs).
  it("a post-commit hook that writes a guard file without staging it on exec's commit is refused at stage post_commit and the commit is undone", async () => {
    const postCommitWritesGuardUnstaged = sh(
      'case "$(git log -1 --format=%s)" in "feat(exec)"*) ;; *) exit 0 ;; esac',
      "mkdir -p .vscode",
      "echo hook > .vscode/mcp.json",
    );
    const root = makeRepo("post-commit-unstaged-guard", { hooks: { "post-commit": postCommitWritesGuardUnstaged } });
    const before = stagingHead(root);
    const result = await exec(writePlan(root, "post-commit-unstaged-guard", [CREATE]));
    expect(result.ok, JSON.stringify(result)).toBe(false);
    expect(result.status).toBe("guard_write_not_cleared");
    expect(result.stage).toBe("post_commit");
    expect(result.guardWritesNotCleared).toContain(".vscode/mcp.json");
    expect(result.undo).toMatchObject({ attempted: true, ok: true, resetTo: before, observedHead: before });
    // The post_commit refusal states what happened to exec's commit, from the observed undo, never "Nothing was committed."
    expect(result.message).not.toContain("Nothing was committed");
    expect(result.message).toContain("exec's commit had landed and was undone before the rollback");
    expect(result.message).toContain(before);
    expect(execCommits(root)).toEqual([]);
    expect(currentBranch(root)).toBe("staging");
    expect(git(root, ["rev-parse", "HEAD"]).trim()).toBe(before);
  }, 120_000);
});
