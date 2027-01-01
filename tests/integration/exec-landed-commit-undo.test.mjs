/**
 * backlog.fix.exec-verifies-what-its-commits-landed, part 3 of 5: a failed post-commit read fails closed, a hook that
 * commits altered plan-archive bytes is refused, both post-commit refusals report the observed undo of exec's commit,
 * and a benign operator pre-commit hook still runs and the run finalizes.
 * Drives the real runExecTool on temp git fixtures (pattern: tests/integration/exec-commit-protected-paths.test.mjs).
 * loadContext is mocked so the live project registry is never read, embedScopedFiles is stubbed, and guardrailsOff and
 * guardrailsOn are stubbed so no hook directory moves. runGit is a pass-through mock; only the post-commit
 * read-failure test changes its behaviour, for exactly one call.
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

const h = vi.hoisted(() => ({ root: null, failPostCommitRead: false, postCommitReadFaults: 0 }));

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
// Pass-through runGit. failPostCommitRead: the per-commit log read throws once, and only once HEAD is exec's commit.
vi.mock("../../packages/mcp-rks/src/utils/git.mjs", async (importOriginal) => {
  const original = await importOriginal();
  const { spawnSync: spawnGit } = await import("node:child_process");
  const headSubject = (root) => {
    const r = spawnGit("git", ["log", "-1", "--format=%s"], { cwd: root, encoding: "utf8", timeout: 15_000 });
    return r.status === 0 ? String(r.stdout).trim() : "";
  };
  return {
    ...original,
    runGit: vi.fn((...args) => {
      const [root, argv] = args;
      if (h.failPostCommitRead && Array.isArray(argv) && argv[0] === "log" && argv.includes("--no-renames") && argv.includes("--name-only") && argv.includes("--format=") && headSubject(root).startsWith("feat(exec)")) {
        h.failPostCommitRead = false;
        h.postCommitReadFaults += 1;
        throw new Error("post-commit read fault injected by test");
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

// The benign hook records that it ran in a marker file OUTSIDE the repository: backlog.feat.exec-guard-check-reads-the-filesystem
// adds .git/ to the guard paths, so a marker under .git/ would itself be a guard write.
const preCommitBenign = (marker) => sh("git diff --cached --name-only > /dev/null", `echo ran >> "${marker}"`);
// A pre-commit hook that stages altered plan-archive bytes, then puts the original bytes back in the worktree, so
// only the committed blob differs from the bytes exec wrote (ARCH round 2 ruling on the archive exclusion).
const PRE_COMMIT_TAMPERS_ARCHIVE = sh(
  "for f in $(git diff --cached --name-only -- .rks/plans); do",
  '  cp "$f" hook-archive-original',
  '  printf "tampered\\n" >> "$f"',
  '  git add -f "$f"',
  '  cp hook-archive-original "$f"',
  "  rm -f hook-archive-original",
  "done",
);
const PRE_COMMIT_WRITES_GUARD_UNSTAGED = sh("mkdir -p .vscode", "echo hook > .vscode/mcp.json");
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
const stagingHead = (root) => git(root, ["rev-parse", "staging"]).trim();
const currentBranch = (root) => git(root, ["branch", "--show-current"]).trim();
const execCommits = (root) => git(root, ["log", "--branches", "--format=%H %s"]).split("\n").filter((l) => l.includes("feat(exec)"));
const branchCommitsTouching = (root, rel) => git(root, ["log", "--branches", "--format=%H", "--", rel]).split("\n").filter(Boolean);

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
  Object.assign(h, { root: null, failPostCommitRead: false, postCommitReadFaults: 0 });
  errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  errSpy?.mockRestore();
  for (const p of cleanup.splice(0)) {
    try { fs.rmSync(p, { recursive: true, force: true }); } catch { /* best effort */ }
  }
});

describe("post-commit re-check: repository git hooks on exec's commit", () => {
  it("a failed post-commit read refuses and undoes the commit; it is never treated as no change", async () => {
    const root = makeRepo("post-commit-read-fails");
    const before = stagingHead(root);
    h.failPostCommitRead = true;
    const result = await exec(writePlan(root, "post-commit-read-fails", [CREATE]));
    expect(h.postCommitReadFaults).toBe(1);
    expect(result.ok, JSON.stringify(result)).toBe(false);
    expect(result.status).toBe("protected_path_after_commit");
    expect(result.stage).toBe("post_commit");
    expect(typeof result.boundaryError).toBe("string");
    expect(result.boundaryError).toContain("post-commit read fault injected by test");
    expect(result.rolledBack).toBe(false);
    expect(result.undo?.ok).toBe(true);
    expect(execCommits(root)).toEqual([]);
    expect(currentBranch(root)).toBe("staging");
    expect(stagingHead(root)).toBe(before);
  }, 120_000);

  it("a hook that commits altered plan-archive bytes and restores the worktree copy is refused at stage post_commit with the archive path", async () => {
    const root = makeRepo("archive-tamper", { hooks: { "pre-commit": PRE_COMMIT_TAMPERS_ARCHIVE } });
    const before = stagingHead(root);
    const result = await exec(writePlan(root, "archive-tamper", [CREATE]));
    expect(result.ok, JSON.stringify(result)).toBe(false);
    expect(result.status).toBe("protected_path_after_commit");
    expect(result.stage).toBe("post_commit");
    const archived = (result.protectedPaths ?? []).filter((p) => p.startsWith(".rks/plans/"));
    expect(archived).toHaveLength(1);
    expect(result.planArchiveCheck?.matches).toBe(false);
    expect(typeof result.planArchiveCheck?.expectedBlob).toBe("string");
    expect(result.planArchiveCheck?.committedBlob).not.toBe(result.planArchiveCheck?.expectedBlob);
    expect(result.undo?.ok).toBe(true);
    expect(execCommits(root)).toEqual([]);
    expect(branchCommitsTouching(root, archived[0])).toEqual([]);
    expect(currentBranch(root)).toBe("staging");
    expect(stagingHead(root)).toBe(before);
  }, 120_000);

  it("both post-commit refusals report the observed undo of exec's commit", async () => {
    const rows = [];
    for (const [tag, hooks] of [["undo-gov", { "post-commit": postCommitHook("feat(exec)", ".routekit/x") }], ["undo-guard", { "pre-commit": PRE_COMMIT_WRITES_GUARD_UNSTAGED }]]) {
      const root = makeRepo(tag, { hooks });
      const before = stagingHead(root);
      const r = await exec(writePlan(root, tag, [CREATE]));
      rows.push({ status: r.status, stage: r.stage, undo: r.undo, before });
    }
    expect(rows.map((x) => [x.status, x.stage])).toEqual([["protected_path_after_commit", "post_commit"], ["guard_write_not_cleared", "post_commit"]]);
    expect(rows.map((x) => x.undo)).toMatchObject(rows.map((x) => ({ attempted: true, ok: true, resetTo: x.before, observedHead: x.before })));
  }, 240_000);

  it("a benign operator pre-commit hook still runs on exec's commit and the run finalizes", async () => {
    const markerDir = makeTempDir("landed-hook-marker");
    cleanup.push(markerDir);
    const ranFile = path.join(markerDir, "hook-ran");
    const root = makeRepo("benign-hook", { note: true, hooks: { "pre-commit": preCommitBenign(ranFile) } });
    const result = await exec(writePlan(root, "benign-hook", [CREATE], { problemId: STORY }));
    expect(result.status, JSON.stringify(result)).toBe("pending_ship");
    expect(execCommits(root)).toHaveLength(1);
    expect(fs.existsSync(ranFile)).toBe(true);
    expect(fs.readFileSync(ranFile, "utf8").split("\n").filter(Boolean).length).toBeGreaterThanOrEqual(1);
  }, 120_000);
});
