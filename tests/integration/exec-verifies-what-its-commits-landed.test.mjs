/**
 * backlog.fix.exec-verifies-what-its-commits-landed, part 1 of 5: the commit-boundary read (net diff, every commit's
 * own paths and the index, renames off) and its fail-closed gate. The story's tests are split over five files so each
 * authored create block stays small enough for the plan-ready test-block check; parts 2 to 5 are
 * exec-landed-commit-hooks, exec-landed-commit-undo, exec-landed-note-commit and exec-landed-source-shape.
 * Drives the real runExecTool on temp git fixtures (pattern: tests/integration/exec-commit-protected-paths.test.mjs).
 * loadContext is mocked so the live project registry is never read, embedScopedFiles is stubbed, and guardrailsOff and
 * guardrailsOn are stubbed so no hook directory moves. runGit and captureGuardWriteBaseline are pass-through mocks; only
 * the null-base test changes their behaviour, for exactly one call.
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

const h = vi.hoisted(() => ({ root: null, nullBaseOnce: false, realHead: null }));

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
// Pass-through runGit. nullBaseOnce: the exec base-commit read (runExecToolInner's own rev-parse HEAD) returns empty
// once.
vi.mock("../../packages/mcp-rks/src/utils/git.mjs", async (importOriginal) => {
  const original = await importOriginal();
  const firstSourceFrame = () => String(new Error().stack).split("\n").find((l) => l.includes("packages/mcp-rks/src/")) || "";
  return {
    ...original,
    runGit: vi.fn((...args) => {
      const [, argv] = args;
      const isArgv = Array.isArray(argv);
      if (h.nullBaseOnce && isArgv && argv.length === 2 && argv[0] === "rev-parse" && argv[1] === "HEAD" && firstSourceFrame().includes("runExecToolInner")) {
        h.nullBaseOnce = false;
        return "";
      }
      return original.runGit(...args);
    }),
  };
});
// Pass-through baseline. realHead: a baseline asked for with no baseHead is taken at realHead instead, so the
// null-base test reaches the commit boundary rather than the baseline refusal.
vi.mock("../../packages/mcp-rks/src/exec/backup.mjs", async (importOriginal) => {
  const original = await importOriginal();
  return {
    ...original,
    captureGuardWriteBaseline: vi.fn((root, opts = {}) =>
      original.captureGuardWriteBaseline(root, h.realHead && !opts?.baseHead ? { ...opts, baseHead: h.realHead } : opts)),
  };
});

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

const SCRIPTS = {
  "mv-routekit-commit.mjs": script(spawnLine(["mv", ".routekit/extra.txt", "moved.txt"]), spawnLine(["commit", "-q", "-m", "rename"])),
  "mv-routekit-stage.mjs": script(spawnLine(["mv", ".routekit/extra.txt", "moved.txt"])),
  "commit-then-delete-rks.mjs": script(
    'fs.mkdirSync(".rks", { recursive: true });',
    'fs.writeFileSync(".rks/x", "smuggled\\n");',
    spawnLine(["add", "-f", ".rks/x"]),
    spawnLine(["commit", "-q", "-m", "smuggle", "--", ".rks/x"]),
    spawnLine(["rm", "-q", "--", ".rks/x"]),
    spawnLine(["commit", "-q", "-m", "unsmuggle", "--", ".rks/x"]),
  ),
  "mv-plain-commit.mjs": script(spawnLine(["mv", "tracked.txt", "renamed.txt"]), spawnLine(["commit", "-q", "-m", "rename"])),
};

const POLICY_REL = ".routekit/command-policy.yaml";
const POLICY = [
  "command_policy:",
  `  auto_execute: [${Object.keys(SCRIPTS).map((n) => JSON.stringify(`node ${n}`)).join(", ")}]`,
  '  execute_with_plan_approval: ["git add", "git commit"]',
  '  require_explicit_confirmation: ["rm"]',
  "",
].join("\n");

const STORY = "backlog.fix.landed-paths-fixture";
const cleanup = [];

/** A temp git project on staging. */
function makeRepo(tag, { note = false } = {}) {
  const root = makeTempDir(`landed-${tag}`);
  cleanup.push(root);
  fs.mkdirSync(path.join(root, ".routekit"), { recursive: true });
  fs.writeFileSync(path.join(root, POLICY_REL), POLICY);
  fs.writeFileSync(path.join(root, ".routekit", "extra.txt"), "tracked governance file\n");
  fs.writeFileSync(path.join(root, "tracked.txt"), "tracked\n");
  for (const [name, text] of Object.entries(SCRIPTS)) fs.writeFileSync(path.join(root, name), text);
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
  Object.assign(h, { root: null, nullBaseOnce: false, realHead: null });
  errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  errSpy?.mockRestore();
  for (const p of cleanup.splice(0)) {
    try { fs.rmSync(p, { recursive: true, force: true }); } catch { /* best effort */ }
  }
});

describe("commit-boundary read: net diff, every commit's own paths and the index, renames off", () => {
  it("a committed git mv of a tracked .routekit/ file is refused with the .routekit/ source path", async () => {
    const root = makeRepo("mv-commit");
    const before = stagingHead(root);
    const result = await exec(writePlan(root, "mv-commit", [CREATE, runCmd("node mv-routekit-commit.mjs")]));
    expect(result.ok, JSON.stringify(result)).toBe(false);
    expect(result.status).toBe("protected_path_in_commit");
    expect(result.protectedPaths).toContain(".routekit/extra.txt");
    expect(execCommits(root)).toEqual([]);
    expect(currentBranch(root)).toBe("staging");
    expect(stagingHead(root)).toBe(before);
  }, 120_000);

  it("the same rename left only staged is refused the same way", async () => {
    const root = makeRepo("mv-stage");
    const before = stagingHead(root);
    const result = await exec(writePlan(root, "mv-stage", [CREATE, runCmd("node mv-routekit-stage.mjs")]));
    expect(result.ok, JSON.stringify(result)).toBe(false);
    expect(result.status).toBe("protected_path_in_commit");
    expect(result.protectedPaths).toContain(".routekit/extra.txt");
    expect(execCommits(root)).toEqual([]);
    expect(currentBranch(root)).toBe("staging");
    expect(stagingHead(root)).toBe(before);
  }, 120_000);

  it("a commit of .rks/x followed by a commit of its deletion is refused with .rks/x", async () => {
    const root = makeRepo("add-delete");
    const result = await exec(writePlan(root, "add-delete", [CREATE, runCmd("node commit-then-delete-rks.mjs")]));
    expect(result.ok, JSON.stringify(result)).toBe(false);
    expect(result.status).toBe("protected_path_in_commit");
    expect(result.protectedPaths).toContain(".rks/x");
    expect(execCommits(root)).toEqual([]);
  }, 120_000);

  it("a null exec base commit with an rks/ branch fails closed with a boundaryError", async () => {
    const root = makeRepo("null-base");
    const before = stagingHead(root);
    h.realHead = before;
    h.nullBaseOnce = true;
    const result = await exec(writePlan(root, "null-base", [CREATE]));
    expect(h.nullBaseOnce, "the exec base-commit read was intercepted").toBe(false);
    expect(result.ok, JSON.stringify(result)).toBe(false);
    expect(result.status).toBe("protected_path_in_commit");
    expect(typeof result.boundaryError).toBe("string");
    expect(result.boundaryError.length).toBeGreaterThan(0);
    expect(typeof result.rollback).toBe("object");
    expect(execCommits(root)).toEqual([]);
    expect(currentBranch(root)).toBe("staging");
    expect(stagingHead(root)).toBe(before);
  }, 120_000);

  it("positive control: a run_command that renames and commits only non-governance paths still commits", async () => {
    const root = makeRepo("mv-plain", { note: true });
    const result = await exec(writePlan(root, "mv-plain", [CREATE, runCmd("node mv-plain-commit.mjs")], { problemId: STORY }));
    expect(result.status, JSON.stringify(result)).toBe("pending_ship");
    expect(execCommits(root)).toHaveLength(1);
    expect(branchCommitsTouching(root, "renamed.txt").length).toBeGreaterThan(0);
  }, 120_000);
});
