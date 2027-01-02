/**
 * backlog.fix.exec-landed-commit-hardening: both post-commit refusals with a failed undo (AC9, AC10), and the
 * post-rollback read-back of the refused governance paths (AC4, AC5, AC6).
 * Drives the real runExecTool on temp git fixtures (pattern: tests/integration/exec-landed-commit-undo.test.mjs).
 * loadContext is mocked so the live project registry is never read, embedScopedFiles is stubbed, and guardrailsOff and
 * guardrailsOn are stubbed so no hook directory moves. runGit is a pass-through mock that only observes the read-back's
 * index read (diff --no-renames --cached --name-only -z <base> -- <paths>); the AC4 test answers it once with a
 * residue path and the AC5 test faults it once.
 * Isolation: HOME and XDG_CONFIG_HOME point at a temp dir, GIT_CONFIG_NOSYSTEM is set, GIT_CONFIG_GLOBAL is unset, and
 * every fixture sets core.hooksPath to .git/hooks, so no global or system git config can interfere.
 * Every spawnSync in this file passes an explicit timeout.
 */
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { makeTempDir } from "../helpers/tmp.mjs";

const h = vi.hoisted(() => ({ root: null, fakeResidue: null, failResidueRead: false, residueReads: 0 }));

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
// Pass-through runGit. Only the read-back's index read is observed (counted), and answered or faulted once when armed.
vi.mock("../../packages/mcp-rks/src/utils/git.mjs", async (importOriginal) => {
  const original = await importOriginal();
  const isResidueIndexRead = (argv) => Array.isArray(argv) && argv[0] === "diff" && argv[1] === "--no-renames" && argv[2] === "--cached" && argv[3] === "--name-only" && argv[4] === "-z" && argv[6] === "--";
  return {
    ...original,
    runGit: vi.fn((...args) => {
      const [, argv] = args;
      if (isResidueIndexRead(argv)) {
        h.residueReads += 1;
        if (h.failResidueRead) {
          h.failResidueRead = false;
          throw new Error("residue read fault injected by test");
        }
        if (h.fakeResidue) {
          const answer = `${h.fakeResidue}\0`;
          h.fakeResidue = null;
          return answer;
        }
      }
      return original.runGit(...args);
    }),
  };
});

const { runExecTool } = await import("../../packages/mcp-rks/src/server/exec.mjs");

const GIT_TIMEOUT = 15_000;
const git = (root, args) => {
  const r = spawnSync("git", args, { cwd: root, encoding: "utf8", timeout: GIT_TIMEOUT });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout;
};
const sh = (...lines) => ["#!/bin/sh", ...lines, "exit 0", ""].join("\n");
/** A post-commit hook that acts once, on exec's commit (subject feat(exec)...), and runs body there. */
const onExecCommit = (...body) => sh(
  '[ -n "$RKS_FIXTURE_HOOK" ] && exit 0',
  'case "$(git log -1 --format=%s)" in "feat(exec)"*) ;; *) exit 0 ;; esac',
  "export RKS_FIXTURE_HOOK=1",
  "unset GIT_INDEX_FILE",
  ...body,
);
const COMMIT_GOVERNANCE = ["mkdir -p .routekit", "echo extra > .routekit/x", "git add -f .routekit/x", 'git commit -q --no-verify -m "hook extra commit"'];
const WRITE_GUARD_UNSTAGED = ["mkdir -p .vscode", "echo hook > .vscode/mcp.json"];
// ARCH's suggested failed-undo fixture: a detached HEAD makes undoExecCommits refuse (HEAD is not this run's rks/ branch).
const DETACH = "git checkout -q --detach";
const RECOVERY = (branch) => `exec's commit was not undone: check ${branch} and remove that commit by hand before re-running.`;
const READ_BACK_RESIDUE = "after the rollback";
const READ_BACK_FAILED = "the post-rollback read-back of the refused governance paths failed";

const POLICY_REL = ".routekit/command-policy.yaml";
const POLICY = [
  "command_policy:",
  "  auto_execute: []",
  '  execute_with_plan_approval: ["git add", "git commit"]',
  '  require_explicit_confirmation: ["rm"]',
  "",
].join("\n");

const cleanup = [];

/** A temp git project on staging. Operator hooks are installed after the baseline commit, so they fire only in the run. */
function makeRepo(tag, { hooks = {} } = {}) {
  const root = makeTempDir(`landed-hardening-${tag}`);
  cleanup.push(root);
  fs.mkdirSync(path.join(root, ".routekit"), { recursive: true });
  fs.writeFileSync(path.join(root, POLICY_REL), POLICY);
  fs.writeFileSync(path.join(root, ".routekit", "extra.txt"), "tracked governance file\n");
  fs.writeFileSync(path.join(root, "tracked.txt"), "tracked\n");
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

function writePlan(root, label, steps) {
  const runDir = path.join(root, ".rks", "runs", `2026-12-29T00-00-00-000Z_${label}`);
  fs.mkdirSync(runDir, { recursive: true });
  fs.writeFileSync(path.join(runDir, "plan.json"), JSON.stringify({ slug: label, status: "executable", steps }, null, 2));
  fs.writeFileSync(path.join(runDir, "run.json"), JSON.stringify({ projectId: "landed", timestamps: {}, telemetry: { outcome: "planned" } }));
  return label;
}

const CREATE = { action: "create_file", path: "plan-created.txt", content: "created\n", title: "create" };
const exec = (label) => runExecTool({ projectId: "landed", label, skipTests: true });
const readBackEntries = (result) => (result.leftBehind ?? []).filter((l) => l && typeof l.reason === "string" && (l.reason.includes(READ_BACK_RESIDUE) || l.reason.includes(READ_BACK_FAILED)));

const ENV_KEYS = ["HOME", "XDG_CONFIG_HOME", "GIT_CONFIG_GLOBAL", "GIT_CONFIG_NOSYSTEM"];
const savedEnv = {};
let tempHome = null;
let errSpy;
beforeAll(() => {
  for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
  tempHome = fs.mkdtempSync(path.join(os.tmpdir(), "rks-landed-hardening-home-"));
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
  Object.assign(h, { root: null, fakeResidue: null, failResidueRead: false, residueReads: 0 });
  errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  errSpy?.mockRestore();
  for (const p of cleanup.splice(0)) {
    try { fs.rmSync(p, { recursive: true, force: true }); } catch { /* best effort */ }
  }
});

describe("post-commit refusal hardening", () => {
  it("AC9 a failed undo in the post-commit governance refusal is reported with rolledBack false and the recovery sentence", async () => {
    const root = makeRepo("undo-fails-gov", { hooks: { "post-commit": onExecCommit(...COMMIT_GOVERNANCE, DETACH) } });
    const result = await exec(writePlan(root, "undo-fails-gov", [CREATE]));
    expect(result.ok, JSON.stringify(result)).toBe(false);
    expect(result.status).toBe("protected_path_after_commit");
    expect(result.stage).toBe("post_commit");
    expect(result.protectedPaths).toContain(".routekit/x");
    expect(result.undo?.ok).toBe(false);
    expect(result.branch).toMatch(/^rks\//);
    expect(result.message).toContain("exec's commit could NOT be undone");
    expect(result.rolledBack).toBe(false);
    expect(result.recovery).toContain(RECOVERY(result.branch));
  }, 120_000);

  it("AC10 a failed undo in the post-commit guard-write refusal is reported with rolledBack false and the recovery sentence", async () => {
    const root = makeRepo("undo-fails-guard", { hooks: { "post-commit": onExecCommit(...WRITE_GUARD_UNSTAGED, DETACH) } });
    const result = await exec(writePlan(root, "undo-fails-guard", [CREATE]));
    expect(result.ok, JSON.stringify(result)).toBe(false);
    expect(result.status).toBe("guard_write_not_cleared");
    expect(result.stage).toBe("post_commit");
    expect(result.undo?.ok).toBe(false);
    expect(result.undo?.branch).toMatch(/^rks\//);
    expect(result.message).toContain("exec's commit had landed and could NOT be undone");
    expect(result.rolledBack).toBe(false);
    expect(result.recovery).toContain(RECOVERY(result.undo.branch));
  }, 120_000);

  it("AC4 a refused governance path the read-back finds still differing is left behind once and rolledBack is false", async () => {
    const root = makeRepo("residue-read", { hooks: { "post-commit": onExecCommit(...COMMIT_GOVERNANCE) } });
    h.fakeResidue = ".routekit/x";
    const result = await exec(writePlan(root, "residue-read", [CREATE]));
    expect(result.ok, JSON.stringify(result)).toBe(false);
    expect(result.status).toBe("protected_path_after_commit");
    expect(result.undo?.ok).toBe(true);
    expect(h.residueReads).toBe(1);
    const entries = (result.leftBehind ?? []).filter((l) => l && l.path === ".routekit/x");
    expect(entries).toHaveLength(1);
    expect(entries[0].reason).toContain("in the index or the worktree");
    expect(result.rolledBack).toBe(false);
    expect(result.recovery).toContain(".routekit/x");
  }, 120_000);

  it("AC5 a failed read-back of the refused governance paths adds a null-path leftBehind entry and rolledBack is false", async () => {
    const root = makeRepo("residue-read-fails", { hooks: { "post-commit": onExecCommit(...COMMIT_GOVERNANCE) } });
    h.failResidueRead = true;
    const result = await exec(writePlan(root, "residue-read-fails", [CREATE]));
    expect(result.ok, JSON.stringify(result)).toBe(false);
    expect(result.status).toBe("protected_path_after_commit");
    expect(result.undo?.ok).toBe(true);
    expect(h.residueReads).toBe(1);
    const failed = (result.leftBehind ?? []).filter((l) => l && l.path === null && typeof l.reason === "string" && l.reason.includes(READ_BACK_FAILED));
    expect(failed).toHaveLength(1);
    expect(failed[0].reason).toContain("residue read fault injected by test");
    expect(result.rolledBack).toBe(false);
  }, 120_000);

  it("AC6 with no residue the read-back runs once and adds no leftBehind entry", async () => {
    const root = makeRepo("residue-none", { hooks: { "post-commit": onExecCommit(...COMMIT_GOVERNANCE) } });
    const result = await exec(writePlan(root, "residue-none", [CREATE]));
    expect(result.ok, JSON.stringify(result)).toBe(false);
    expect(result.status).toBe("protected_path_after_commit");
    expect(result.undo?.ok).toBe(true);
    expect(h.residueReads).toBe(1);
    expect(readBackEntries(result)).toEqual([]);
  }, 120_000);
});
