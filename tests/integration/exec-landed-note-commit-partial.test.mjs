/**
 * backlog.fix.exec-landed-commit-hardening: verifyNoteCommit's --keep fallback when it fails after git reset --soft
 * moved the branch (soft_partial, AC1 and AC2), when it fails before git reset --soft (AC3), and the successful keep and
 * soft_then_restore outcomes (AC3).
 * Drives the real runExecTool on temp git fixtures (pattern: tests/integration/exec-landed-note-commit.test.mjs).
 * loadContext is mocked so the live project registry is never read, embedScopedFiles is stubbed, and guardrailsOff and
 * guardrailsOn are stubbed so no hook directory moves. runGit is a pass-through mock that observes git reset --keep and
 * git reset --soft, and faults, once each and only when a test arms it, the fallback's path read, its restore, or the
 * read-back after the restore fault.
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

const h = vi.hoisted(() => ({
  root: null,
  keepRefused: false,
  softSeen: false,
  failFallbackDiff: false,
  failRestoreAfterSoft: false,
  failReadBack: false,
  armReadBack: false,
  fallbackDiffFaults: 0,
  restoreFaults: 0,
  readBackFaults: 0,
}));
const FRESH = { root: null, keepRefused: false, softSeen: false, failFallbackDiff: false, failRestoreAfterSoft: false, failReadBack: false, armReadBack: false, fallbackDiffFaults: 0, restoreFaults: 0, readBackFaults: 0 };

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
// Pass-through runGit. reset --keep and reset --soft are observed; the faults fire once each, only when armed.
vi.mock("../../packages/mcp-rks/src/utils/git.mjs", async (importOriginal) => {
  const original = await importOriginal();
  return {
    ...original,
    runGit: vi.fn((...args) => {
      const a = Array.isArray(args[1]) ? args[1] : [];
      if (a[0] === "reset" && a[1] === "--keep") {
        try {
          return original.runGit(...args);
        } catch (err) {
          h.keepRefused = true;
          throw err;
        }
      }
      if (a[0] === "reset" && a[1] === "--soft") {
        const out = original.runGit(...args);
        h.softSeen = true;
        return out;
      }
      // The fallback's path read: diff --no-renames --name-only -z <exec commit> <HEAD before the reset>.
      if (h.failFallbackDiff && h.keepRefused && a[0] === "diff" && a.length === 6 && !a.includes("--") && !a.includes("--cached")) {
        h.failFallbackDiff = false;
        h.fallbackDiffFaults += 1;
        throw new Error("fallback diff fault injected by test");
      }
      if (h.failRestoreAfterSoft && h.softSeen && a[0] === "restore") {
        h.failRestoreAfterSoft = false;
        h.restoreFaults += 1;
        h.armReadBack = h.failReadBack;
        throw new Error("restore fault injected by test");
      }
      if (h.armReadBack && a[0] === "diff" && a.includes("--")) {
        h.armReadBack = false;
        h.readBackFaults += 1;
        throw new Error("read-back fault injected by test");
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
const ON_NOTE_COMMIT = [
  '[ -n "$RKS_FIXTURE_HOOK" ] && exit 0',
  'case "$(git log -1 --format=%s)" in "chore(exec): record"*) ;; *) exit 0 ;; esac',
  "export RKS_FIXTURE_HOOK=1",
  "unset GIT_INDEX_FILE",
];
// git reset --keep refuses: the hook commits tracked.txt and then changes it again locally.
const KEEP_REFUSED_HOOK = sh(
  ...ON_NOTE_COMMIT,
  "echo hook-committed > tracked.txt",
  "git add tracked.txt",
  'git commit -q --no-verify -m "hook extra commit"',
  "echo hook-local-change > tracked.txt",
);
// git reset --keep succeeds: the hook only adds an extra commit.
const EXTRA_COMMIT_HOOK = sh(
  ...ON_NOTE_COMMIT,
  "mkdir -p .routekit",
  "echo extra > .routekit/x",
  "git add -f .routekit/x",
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
const KEEP_PREFIX = "git reset --keep refused (";
const cleanup = [];

/** A temp git project on staging with the story note. The hook is installed after the baseline commit. */
function makeRepo(tag, hook) {
  const root = makeTempDir(`landed-partial-${tag}`);
  cleanup.push(root);
  fs.mkdirSync(path.join(root, ".routekit"), { recursive: true });
  fs.writeFileSync(path.join(root, POLICY_REL), POLICY);
  fs.writeFileSync(path.join(root, ".routekit", "extra.txt"), "tracked governance file\n");
  fs.writeFileSync(path.join(root, "tracked.txt"), "tracked\n");
  fs.writeFileSync(path.join(root, ".gitignore"), ".rks/*\n!.rks/plans/\n");
  fs.mkdirSync(path.join(root, "notes"), { recursive: true });
  fs.writeFileSync(path.join(root, "notes", `${STORY}.md`), `---\nid: "${STORY}"\ntitle: "fixture"\nphase: "executing"\ntargetFiles:\n  - path: "plan-created.txt"\n    op: "create"\n---\n\nbody\n`);
  git(root, ["init", "-q", "-b", "staging"]);
  git(root, ["config", "user.email", "t@t"]);
  git(root, ["config", "user.name", "t"]);
  git(root, ["config", "commit.gpgsign", "false"]);
  git(root, ["config", "core.hooksPath", ".git/hooks"]);
  git(root, ["add", "-A"]);
  git(root, ["commit", "-q", "-m", "baseline"]);
  const hookPath = path.join(root, ".git", "hooks", "post-commit");
  fs.mkdirSync(path.dirname(hookPath), { recursive: true });
  fs.writeFileSync(hookPath, hook);
  fs.chmodSync(hookPath, 0o755);
  h.root = root;
  return root;
}

function writePlan(root, label) {
  const runDir = path.join(root, ".rks", "runs", `2026-12-29T00-00-00-000Z_${label}`);
  fs.mkdirSync(runDir, { recursive: true });
  const steps = [{ action: "create_file", path: "plan-created.txt", content: "created\n", title: "create" }];
  fs.writeFileSync(path.join(runDir, "plan.json"), JSON.stringify({ slug: label, status: "executable", steps, problemId: STORY }, null, 2));
  fs.writeFileSync(path.join(runDir, "run.json"), JSON.stringify({ projectId: "landed", timestamps: {}, telemetry: { outcome: "planned" } }));
  return label;
}

/** Runs a note-carrying plan with one post-commit hook; returns the repo, the result and its noteCommitVerification. */
async function noteCommitRun(tag, hook) {
  const root = makeRepo(tag, hook);
  const result = await runExecTool({ projectId: "landed", label: writePlan(root, tag), skipTests: true });
  return { root, result, v: result.noteCommitVerification ?? null };
}

const ENV_KEYS = ["HOME", "XDG_CONFIG_HOME", "GIT_CONFIG_GLOBAL", "GIT_CONFIG_NOSYSTEM"];
const savedEnv = {};
let tempHome = null;
let errSpy;
beforeAll(() => {
  for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
  tempHome = fs.mkdtempSync(path.join(os.tmpdir(), "rks-landed-partial-home-"));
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
  Object.assign(h, FRESH);
  errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  errSpy?.mockRestore();
  for (const p of cleanup.splice(0)) {
    try { fs.rmSync(p, { recursive: true, force: true }); } catch { /* best effort */ }
  }
});

describe("verifyNoteCommit soft_partial fallback", () => {
  it("AC1 a fallback that fails after git reset --soft records soft_partial and names the paths still differing", async () => {
    h.failRestoreAfterSoft = true;
    const { root, result, v } = await noteCommitRun("soft-partial-dirty", KEEP_REFUSED_HOOK);
    expect(result.status, JSON.stringify(result)).toBe("note_commit_unverified");
    expect(h.keepRefused).toBe(true);
    expect(h.restoreFaults).toBe(1);
    expect(v.resetMode).toBe("soft_partial");
    expect(v.resetOk).toBe(false);
    expect(v.resetError.startsWith(KEEP_PREFIX)).toBe(true);
    expect(v.resetError).toContain("restore fault injected by test");
    expect(v.fallbackDirtyPaths).toContain("tracked.txt");
    expect(v.fallbackDirtyPaths.filter((p) => !v.resetError.includes(p))).toEqual([]);
    expect(v.fallbackDirtyPaths.filter((p) => !v.fallbackPaths.includes(p))).toEqual([]);
    // Measured independently: the fallback paths git diff reads as differing from the exec commit, worktree or index.
    const read = (extra) => git(root, ["diff", "--no-renames", ...extra, "--name-only", "-z", v.resetTo, "--", ...v.fallbackPaths]).split("\0").filter(Boolean);
    const measured = [...new Set([...read([]), ...read(["--cached"])])].sort();
    expect([...v.fallbackDirtyPaths].sort()).toEqual(measured);
  }, 120_000);

  it("AC2 a failed read-back after git reset --soft leaves fallbackDirtyPaths null and lists the fallback paths", async () => {
    h.failRestoreAfterSoft = true;
    h.failReadBack = true;
    const { result, v } = await noteCommitRun("soft-partial-unread", KEEP_REFUSED_HOOK);
    expect(result.status, JSON.stringify(result)).toBe("note_commit_unverified");
    expect(h.restoreFaults).toBe(1);
    expect(h.readBackFaults).toBe(1);
    expect(v.resetMode).toBe("soft_partial");
    expect(v.resetOk).toBe(false);
    expect(v).toHaveProperty("fallbackDirtyPaths", null);
    expect(v.resetError.startsWith(KEEP_PREFIX)).toBe(true);
    expect(v.resetError).toContain("which paths still differ could not be read");
    expect(v.resetError).toContain("read-back fault injected by test");
    expect(v.fallbackPaths).toContain("tracked.txt");
    expect(v.fallbackPaths.filter((p) => !v.resetError.includes(p))).toEqual([]);
  }, 120_000);

  it("AC3 a fallback that fails before git reset --soft keeps resetMode null and fallbackDirtyPaths null", async () => {
    h.failFallbackDiff = true;
    const { result, v } = await noteCommitRun("fails-before-soft", KEEP_REFUSED_HOOK);
    expect(result.status, JSON.stringify(result)).toBe("note_commit_unverified");
    expect(h.keepRefused).toBe(true);
    expect(h.fallbackDiffFaults).toBe(1);
    expect(h.softSeen).toBe(false);
    expect(v.resetMode).toBeNull();
    expect(v).toHaveProperty("fallbackDirtyPaths", null);
    expect(v.resetOk).toBe(false);
    expect(v.resetError.startsWith(KEEP_PREFIX)).toBe(true);
    expect(v.resetError).toContain("fallback diff fault injected by test");
  }, 120_000);

  it("AC3 the keep and soft_then_restore outcomes carry fallbackDirtyPaths null", async () => {
    const keep = await noteCommitRun("outcome-keep", EXTRA_COMMIT_HOOK);
    const soft = await noteCommitRun("outcome-soft", KEEP_REFUSED_HOOK);
    const outcome = ({ v }) => ({ mode: v?.resetMode, ok: v?.resetOk, carries: Object.prototype.hasOwnProperty.call(v ?? {}, "fallbackDirtyPaths"), dirty: v?.fallbackDirtyPaths });
    expect([outcome(keep), outcome(soft)]).toEqual([
      { mode: "keep", ok: true, carries: true, dirty: null },
      { mode: "soft_then_restore", ok: true, carries: true, dirty: null },
    ]);
  }, 240_000);
});
