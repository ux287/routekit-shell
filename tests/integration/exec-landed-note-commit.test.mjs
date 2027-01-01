/**
 * backlog.fix.exec-verifies-what-its-commits-landed, part 4 of 5: the exec-end note commit verification, and the
 * positive control that a run with no hooks finalizes with a verified note commit on top of exec's commit.
 * Drives the real runExecTool on temp git fixtures (pattern: tests/integration/exec-commit-protected-paths.test.mjs).
 * loadContext is mocked so the live project registry is never read, embedScopedFiles is stubbed, and guardrailsOff and
 * guardrailsOn are stubbed so no hook directory moves.
 * Isolation: HOME and XDG_CONFIG_HOME point at a temp dir, GIT_CONFIG_NOSYSTEM is set, GIT_CONFIG_GLOBAL is unset, and
 * every fixture sets core.hooksPath to .git/hooks, so no global or system git config can interfere.
 * The exec.note_commit_unverified count is read from the shared ensureTelemetryStorage stub in tests/setup.mjs.
 * Every spawnSync in this file passes an explicit timeout.
 */
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { ensureTelemetryStorage } from "@routekit/telemetry";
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
const sh = (...lines) => ["#!/bin/sh", ...lines, "exit 0", ""].join("\n");

/** A post-commit hook that acts once, on the commit whose subject starts with subjectPrefix. */
const postCommitHook = (subjectPrefix, rel, { amend = false } = {}) => sh(
  '[ -n "$RKS_FIXTURE_HOOK" ] && exit 0',
  `case "$(git log -1 --format=%s)" in "${subjectPrefix}"*) ;; *) exit 0 ;; esac`,
  "export RKS_FIXTURE_HOOK=1",
  "unset GIT_INDEX_FILE",
  `mkdir -p "${path.posix.dirname(rel)}"`,
  `echo extra > "${rel}"`,
  `git add -f "${rel}"`,
  amend ? "git commit -q --no-verify --amend --no-edit" : 'git commit -q --no-verify -m "hook extra commit"',
);

const POLICY_REL = ".routekit/command-policy.yaml";
const POLICY = [
  "command_policy:",
  "  auto_execute: []",
  '  execute_with_plan_approval: ["git add", "git commit"]',
  '  require_explicit_confirmation: ["rm"]',
  "",
].join("\n");

const STORY = "backlog.fix.landed-paths-fixture";
const cleanup = [];

/** A temp git project on staging. Operator hooks are installed after the baseline commit, so they fire only in the run. */
function makeRepo(tag, { note = false, hooks = {} } = {}) {
  const root = makeTempDir(`landed-${tag}`);
  cleanup.push(root);
  fs.mkdirSync(path.join(root, ".routekit"), { recursive: true });
  fs.writeFileSync(path.join(root, POLICY_REL), POLICY);
  fs.writeFileSync(path.join(root, ".routekit", "extra.txt"), "tracked governance file\n");
  fs.writeFileSync(path.join(root, "tracked.txt"), "tracked\n");
  fs.writeFileSync(path.join(root, ".gitignore"), ".rks/*\n!.rks/plans/\n");
  if (note) {
    fs.mkdirSync(path.join(root, "notes"), { recursive: true });
    fs.writeFileSync(path.join(root, "notes", `${STORY}.md`), `---\nid: "${STORY}"\ntitle: "fixture"\nphase: "executing"\ntargetFiles:\n  - path: "plan-created.txt"\n    op: "create"\n---\n\nbody\n`);
  }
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
const exec = (label) => runExecTool({ projectId: "landed", label, skipTests: true });
const currentBranch = (root) => git(root, ["branch", "--show-current"]).trim();
const execCommits = (root) => git(root, ["log", "--branches", "--format=%H %s"]).split("\n").filter((l) => l.includes("feat(exec)"));
const branchCommitsTouching = (root, rel) => git(root, ["log", "--branches", "--format=%H", "--", rel]).split("\n").filter(Boolean);
const rksBranches = (root) => git(root, ["branch", "--list", "rks/*"]).split("\n").map((s) => s.replace(/^[*+]?\s*/, "").trim()).filter(Boolean);
const eventsOf = (type) => ensureTelemetryStorage().emit.mock.calls.filter((c) => c[0] === type);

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
  ensureTelemetryStorage().emit.mockClear();
  errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  errSpy?.mockRestore();
  for (const p of cleanup.splice(0)) {
    try { fs.rmSync(p, { recursive: true, force: true }); } catch { /* best effort */ }
  }
});

describe("post-commit re-check: repository git hooks on exec's commit", () => {
  it("positive control: no hooks and only non-governance changes commit and finalize as before", async () => {
    const root = makeRepo("no-hooks", { note: true });
    const result = await exec(writePlan(root, "no-hooks", [CREATE], { problemId: STORY }));
    expect(result.status, JSON.stringify(result)).toBe("pending_ship");
    expect(result.planArchive.status).toBe("committed");
    expect(result.noteCommit?.ok).toBe(true);
    expect(typeof result.noteCommit.commitId).toBe("string");
    expect(result).not.toHaveProperty("noteCommitVerification");
    expect(eventsOf("exec.note_commit_unverified")).toHaveLength(0);
    const [execLine] = execCommits(root);
    expect(execLine).toBeDefined();
    const [branch] = rksBranches(root);
    expect(git(root, ["rev-parse", `${branch}^`]).trim()).toBe(execLine.split(" ")[0]);
  }, 120_000);
});

/** Runs a note-carrying plan with one post-commit hook and returns what git and the result observed. */
async function noteCommitRun(tag, hook) {
  const root = makeRepo(tag, { note: true, hooks: { "post-commit": hook } });
  const result = await exec(writePlan(root, tag, [CREATE], { problemId: STORY }));
  const [execLine] = execCommits(root);
  const [branch] = rksBranches(root);
  return { root, result, execSha: execLine ? execLine.split(" ")[0] : null, branch: branch ?? null };
}

function expectNoteCommitReset({ root, result, execSha, branch }, rel, reason) {
  expect(result.ok, JSON.stringify(result)).toBe(false);
  expect(result.status).toBe("note_commit_unverified");
  expect(result.noteCommitVerification.reason).toBe(reason);
  expect(result.noteCommitVerification.resetOk).toBe(true);
  expect(result.noteCommitVerification.resetMode).toBe("keep");
  expect(execSha).not.toBeNull();
  expect(result.noteCommitVerification.resetTo).toBe(execSha);
  expect(branch).not.toBeNull();
  expect(git(root, ["rev-parse", branch]).trim()).toBe(execSha);
  expect(branchCommitsTouching(root, rel)).toEqual([]);
  expect(result).not.toHaveProperty("noteCommit");
  expect(eventsOf("exec.note_commit_unverified")).toHaveLength(1);
}

describe("exec-end note commit verification", () => {
  it("a post-commit hook on the note commit that adds a governance path in an extra commit resets the rks/ branch to the exec commit and emits one event", async () => {
    const run = await noteCommitRun("note-extra-governance", postCommitHook("chore(exec): record", ".routekit/x"));
    expect(run.result.status, JSON.stringify(run.result)).toBe("note_commit_unverified");
    expectNoteCommitReset(run, ".routekit/x", "extra_commits_after_exec_commit");
  }, 120_000);

  it("a post-commit hook on the note commit that adds a guard path in an extra commit is detected the same way", async () => {
    const run = await noteCommitRun("note-extra-guard", postCommitHook("chore(exec): record", ".vscode/mcp.json"));
    expect(run.result.status, JSON.stringify(run.result)).toBe("note_commit_unverified");
    expectNoteCommitReset(run, ".vscode/mcp.json", "extra_commits_after_exec_commit");
  }, 120_000);

  it("a note commit a hook amended to carry another path is detected the same way", async () => {
    const run = await noteCommitRun("note-amended", postCommitHook("chore(exec): record", ".vscode/mcp.json", { amend: true }));
    expect(run.result.status, JSON.stringify(run.result)).toBe("note_commit_unverified");
    expectNoteCommitReset(run, ".vscode/mcp.json", "note_commit_carries_other_paths");
  }, 120_000);

  it("an unverified note commit leaves the story at arch-approved on disk, the note uncommitted and the rks/ branch tip at the exec commit", async () => {
    const run = await noteCommitRun("note-end-state", postCommitHook("chore(exec): record", ".routekit/x"));
    expectNoteCommitReset(run, ".routekit/x", "extra_commits_after_exec_commit");
    const noteRel = `notes/${STORY}.md`;
    expect(fs.readFileSync(path.join(run.root, noteRel), "utf8")).toMatch(/^phase:\s*["']?arch-approved["']?\s*$/m);
    expect(git(run.root, ["status", "--porcelain", "--", noteRel]).trim()).not.toBe("");
    expect(run.result.phaseResetCommit?.committed).toBe(false);
    expect(run.result.phaseResetCommit?.reason).toBe("not_on_base_branch");
    expect(currentBranch(run.root)).toBe(run.branch);
    expect(git(run.root, ["rev-parse", run.branch]).trim()).toBe(run.execSha);
    expect(run.result.noteCommitVerification.observedPaths).toEqual(expect.any(Array));
    expect(run.result.requiredNext).toBeNull();
  }, 120_000);

  // ARCH post-build warn, the stricter option: git reset --keep refuses when a path the unverified commits changed also
  // has a local change. The fallback moves the branch with --soft and restores exactly those paths to the exec commit,
  // so the rks/ branch still ends at the verified exec commit and the hook's committed and local changes are both gone.
  it("when git reset --keep refuses, the fallback still moves the rks/ branch to the exec commit and restores the hook's paths", async () => {
    const hook = sh(
      '[ -n "$RKS_FIXTURE_HOOK" ] && exit 0',
      'case "$(git log -1 --format=%s)" in "chore(exec): record"*) ;; *) exit 0 ;; esac',
      "export RKS_FIXTURE_HOOK=1",
      "unset GIT_INDEX_FILE",
      "echo hook-committed > tracked.txt",
      "git add tracked.txt",
      'git commit -q --no-verify -m "hook extra commit"',
      "echo hook-local-change > tracked.txt",
    );
    const run = await noteCommitRun("note-keep-refused", hook);
    const v = run.result.noteCommitVerification;
    expect(run.result.status, JSON.stringify(run.result)).toBe("note_commit_unverified");
    expect(v.reason).toBe("extra_commits_after_exec_commit");
    expect(typeof v.keepError).toBe("string");
    expect(v.keepError.length).toBeGreaterThan(0);
    expect(v.resetMode).toBe("soft_then_restore");
    expect(v.fallbackPaths).toContain("tracked.txt");
    expect(v.resetOk).toBe(true);
    expect(v.resetError).toBeNull();
    expect(run.execSha).not.toBeNull();
    expect(v.resetTo).toBe(run.execSha);
    expect(run.branch).not.toBeNull();
    expect(git(run.root, ["rev-parse", run.branch]).trim()).toBe(run.execSha);
    expect(currentBranch(run.root)).toBe(run.branch);
    expect(fs.readFileSync(path.join(run.root, "tracked.txt"), "utf8")).toBe("tracked\n");
    expect(git(run.root, ["status", "--porcelain", "--", "tracked.txt"]).trim()).toBe("");
    expect(run.result).not.toHaveProperty("noteCommit");
    expect(eventsOf("exec.note_commit_unverified")).toHaveLength(1);
  }, 120_000);
});
