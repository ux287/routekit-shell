/**
 * backlog.fix.exec-failure-phase-reset-left-uncommitted: when rks_exec fails, refuses or is aborted and
 * the story note is reset from executing to arch-approved, exec commits that reset itself (note only,
 * on the base branch) and reports the outcome observed from git.
 *
 * Drives the REAL runExecTool and runExecAbortTool on temp git repos (git init -b staging, repo-local
 * identity). loadContext is mocked so the live project registry is never read, embedScopedFiles is
 * stubbed, and guardrailsOff/guardrailsOn are stubbed so no hook directory moves.
 * Every spawnSync carries timeout: GIT_TIMEOUT.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { makeTempDir } from "../helpers/tmp.mjs";

const h = vi.hoisted(() => ({ root: null }));

vi.mock("../../packages/mcp-rks/src/server/project.mjs", async (importOriginal) => ({
  ...(await importOriginal()),
  loadContext: vi.fn(async (projectId) => ({ record: { id: projectId, root: h.root }, projectJson: { baseBranch: "staging" } })),
}));
vi.mock("@routekit/rag", async (importOriginal) => ({
  ...(await importOriginal()),
  embedScopedFiles: vi.fn(async () => ({ ok: true, filesEmbedded: 0 })),
}));
vi.mock("../../packages/mcp-rks/src/server/guardrails-audit.mjs", async (importOriginal) => ({
  ...(await importOriginal()),
  guardrailsOff: vi.fn(async () => ({ ok: true })),
  guardrailsOn: vi.fn(async () => ({ ok: true })),
}));
// backlog.fix.exec-qa-review-no-env-bypass: FAIL_STEP plans a test file, so exec sends the plan to the
// QA agent review before the static analysis gate. This stub passes that review.
vi.mock("../../packages/mcp-rks/src/server/qa-agent.mjs", async (importOriginal) => ({
  ...(await importOriginal()),
  runQaAgentReview: vi.fn(async () => ({
    blocked: false,
    verdict: "pass",
    notPerformedReason: null,
    exploitableGaps: [],
    missingTestCases: [],
    reasoning: "stub",
  })),
}));

const { runExecTool, runExecAbortTool } = await import("../../packages/mcp-rks/src/server/exec.mjs");

const GIT_TIMEOUT = 15_000;
const PROJECT_ID = "phase-reset-commit";
const STORY = "backlog.fix.phase-reset-fixture";
const NOTE_REL = `notes/${STORY}.md`;
const RESET_TEXT = "executing → arch-approved";
const BAD_TEST = ["import { it } from \"vitest\";", "it(\"does nothing\", () => {});", ""].join("\n");
const CREATE_STEP = { action: "create_file", path: "applied.txt", content: "applied by the plan\n", title: "create applied file" };
const FAIL_STEP = { action: "create_file", path: "tests/bad.test.mjs", content: BAD_TEST, title: "empty test trips the static gate" };
const REJECT_HOOK = ["#!/bin/sh", "echo 'commit-msg: fixture rejects every commit' >&2", "exit 1", ""].join("\n");

const cleanup = [];
let savedSkipStatic;
let errSpy;
let warnSpy;

function run(root, args) {
  const r = spawnSync("git", args, { cwd: root, encoding: "utf8", timeout: GIT_TIMEOUT });
  return { status: r.status, stdout: String(r.stdout || ""), stderr: String(r.stderr || "") };
}

function git(root, args) {
  const r = run(root, args);
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout;
}

function makeRepo(tag, { phase = "executing" } = {}) {
  const root = makeTempDir(`phase-reset-${tag}`);
  cleanup.push(root);
  fs.writeFileSync(path.join(root, ".gitignore"), ".rks/*\n!.rks/plans/\n");
  fs.writeFileSync(path.join(root, "README.md"), "fixture\n");
  fs.mkdirSync(path.join(root, "notes"), { recursive: true });
  // backlog.feat.guard-change-refused-before-build (AC4): a target that is not a guard.
  fs.writeFileSync(path.join(root, NOTE_REL), `---\nid: "${STORY}"\ntitle: "fixture"\nphase: "${phase}"\ntargetFiles:\n  - path: "src/fixture.js"\n    op: "edit"\n---\n\nbody\n`);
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
  const runDir = path.join(root, ".rks", "runs", `2026-12-12T00-00-00-000Z_${label}`);
  fs.mkdirSync(runDir, { recursive: true });
  fs.writeFileSync(path.join(runDir, "plan.json"), JSON.stringify({ slug: label, status: "executable", steps, problemId: STORY, ...extra }, null, 2));
  fs.writeFileSync(path.join(runDir, "run.json"), JSON.stringify({ projectId: PROJECT_ID, timestamps: {}, telemetry: { outcome: "planned" } }));
  return runDir;
}

function writeRunRecord(root, runId) {
  const runDir = path.join(root, ".rks", "runs", runId);
  fs.mkdirSync(runDir, { recursive: true });
  const state = { currentPhase: "applyingSteps", storyId: STORY, completedSteps: [], startedAt: new Date(0).toISOString() };
  fs.writeFileSync(path.join(runDir, "exec-state.json"), JSON.stringify(state, null, 2));
}

async function execOutcome(label) {
  try {
    return { result: await runExecTool({ projectId: PROJECT_ID, label, skipTests: true }), error: null };
  } catch (error) {
    return { result: null, error };
  }
}

const readPhase = (root) => {
  const m = fs.readFileSync(path.join(root, NOTE_REL), "utf8").match(/^phase:\s*["']?([a-z-]+)["']?\s*$/m);
  return m ? m[1] : null;
};
const headSha = (root) => git(root, ["rev-parse", "HEAD"]).trim();
const currentBranch = (root) => git(root, ["rev-parse", "--abbrev-ref", "HEAD"]).trim();
const statusPaths = (root) => git(root, ["status", "--porcelain"]).split("\n").filter(Boolean).map((l) => l.slice(3));
const headFiles = (root) => git(root, ["show", "--name-only", "--format=", "HEAD"]).split("\n").map((s) => s.trim()).filter(Boolean);
const headMessage = (root) => git(root, ["log", "-1", "--format=%B"]);
const reachableFromBase = (root) => run(root, ["merge-base", "--is-ancestor", "HEAD", "staging"]).status === 0;

beforeEach(() => {
  h.root = null;
  savedSkipStatic = process.env.RKS_SKIP_STATIC_ANALYSIS;
  delete process.env.RKS_SKIP_STATIC_ANALYSIS;
  // FAIL_STEP plans a test file; the runQaAgentReview stub above passes its QA review.
  errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  if (savedSkipStatic === undefined) delete process.env.RKS_SKIP_STATIC_ANALYSIS;
  else process.env.RKS_SKIP_STATIC_ANALYSIS = savedSkipStatic;
  errSpy?.mockRestore();
  warnSpy?.mockRestore();
  vi.clearAllMocks();
  for (const p of cleanup.splice(0)) {
    try { fs.rmSync(p, { recursive: true, force: true }); } catch { /* best effort */ }
  }
});

describe("exec failure phase reset is committed or attributed", () => {
  it("throw path: a pre-mutation throw resets executing to arch-approved and commits the note", async () => {
    const root = makeRepo("throw-commit");
    const before = headSha(root);
    fs.writeFileSync(path.join(root, "README.md"), "locally modified\n");
    writePlan(root, "throw-commit", [CREATE_STEP]);
    const { error } = await execOutcome("throw-commit");
    expect(error).not.toBeNull();
    expect(readPhase(root)).toBe("arch-approved");
    expect(statusPaths(root)).not.toContain(NOTE_REL);
    expect(headSha(root)).not.toBe(before);
    expect(headMessage(root)).toContain(STORY);
    expect(headMessage(root)).toContain(RESET_TEXT);
    expect(currentBranch(root)).toBe("staging");
    expect(reachableFromBase(root)).toBe(true);
  }, 60_000);

  it("throw path: the error annotation reports the observed commit outcome", async () => {
    const root = makeRepo("throw-annotation");
    fs.writeFileSync(path.join(root, "README.md"), "locally modified\n");
    writePlan(root, "throw-annotation", [CREATE_STEP]);
    const { error } = await execOutcome("throw-annotation");
    expect(error).not.toBeNull();
    expect(error.message).toContain(`phase reset ${RESET_TEXT}`);
    expect(error.message).not.toContain("uncommitted note change");
    expect(error.message).toContain(headSha(root).slice(0, 7));
    expect(error.phaseResetCommit).toMatchObject({ committed: true, branch: "staging", commitId: headSha(root).slice(0, 7) });
  }, 60_000);

  it("throw path: a failed commit leaves the reset uncommitted, HEAD unchanged, and names rks_plan", async () => {
    const root = makeRepo("throw-hook");
    fs.mkdirSync(path.join(root, ".git", "hooks"), { recursive: true });
    fs.writeFileSync(path.join(root, ".git", "hooks", "commit-msg"), REJECT_HOOK, { mode: 0o755 });
    const before = headSha(root);
    fs.writeFileSync(path.join(root, "README.md"), "locally modified\n");
    writePlan(root, "throw-hook", [CREATE_STEP]);
    const { error } = await execOutcome("throw-hook");
    expect(error).not.toBeNull();
    expect(readPhase(root)).toBe("arch-approved");
    expect(headSha(root)).toBe(before);
    expect(error.message).toContain("uncommitted note change");
    expect(error.message).toContain("rks_plan");
    expect(error.phaseResetCommit).toMatchObject({ attempted: true, committed: false, step: "commit", commitsWith: "rks_plan" });
  }, 60_000);

  it("return path: an ok:false failure commits the reset and reports it from the git outcome", async () => {
    const root = makeRepo("return-path");
    const before = headSha(root);
    writePlan(root, "return-path", [FAIL_STEP]);
    const { result, error } = await execOutcome("return-path");
    expect(error).toBeNull();
    expect(result.ok).toBe(false);
    expect(result.status).toBe("static_analysis_failed");
    expect(readPhase(root)).toBe("arch-approved");
    expect(statusPaths(root)).not.toContain(NOTE_REL);
    expect(headSha(root)).not.toBe(before);
    expect(result.phaseResetCommit).toMatchObject({ committed: true, branch: "staging", commitId: headSha(root).slice(0, 7) });
    expect(currentBranch(root)).toBe("staging");
    expect(reachableFromBase(root)).toBe(true);
  }, 60_000);

  it("resumable pause: needs_approval does not reset or commit", async () => {
    const root = makeRepo("pause");
    const before = headSha(root);
    const pauseDir = writePlan(root, "pause", [CREATE_STEP], { guardrail: { level: "guardrail-critical" } });
    // The guardrail-critical branch hashes plan.yaml for the approval record, while the loader reads
    // plan.json first; write both (JSON is valid YAML) so the pause path is reached.
    fs.copyFileSync(path.join(pauseDir, "plan.json"), path.join(pauseDir, "plan.yaml"));
    const { result, error } = await execOutcome("pause");
    expect(error).toBeNull();
    expect(result.status).toBe("needs_approval");
    expect(readPhase(root)).toBe("executing");
    expect(headSha(root)).toBe(before);
    expect(result.phaseResetCommit).toBeUndefined();
  }, 60_000);

  it("the reset commit includes only the story note", async () => {
    const root = makeRepo("only-note");
    fs.writeFileSync(path.join(root, "README.md"), "locally modified\n");
    fs.writeFileSync(path.join(root, "scratch.txt"), "untracked scratch\n");
    writePlan(root, "only-note", [CREATE_STEP]);
    const { error } = await execOutcome("only-note");
    expect(error).not.toBeNull();
    expect(headFiles(root)).toEqual([NOTE_REL]);
    expect(fs.readFileSync(path.join(root, "README.md"), "utf8")).toBe("locally modified\n");
    expect(fs.readFileSync(path.join(root, "scratch.txt"), "utf8")).toBe("untracked scratch\n");
    expect(statusPaths(root)).toEqual(expect.arrayContaining(["README.md", "scratch.txt"]));
  }, 60_000);

  it("no reset and no commit when the phase was not executing", async () => {
    const root = makeRepo("not-executing", { phase: "arch-approved" });
    const before = headSha(root);
    writePlan(root, "not-executing", [CREATE_STEP]);
    const { error } = await execOutcome("not-executing");
    expect(error).not.toBeNull();
    expect(readPhase(root)).toBe("arch-approved");
    expect(headSha(root)).toBe(before);
    expect(error.phaseResetCommit).toBeUndefined();
  }, 60_000);

  it("rks_exec_abort stranded leg commits the reset and reports it observed", async () => {
    const root = makeRepo("abort-stranded");
    const before = headSha(root);
    const r = await runExecAbortTool({ projectId: PROJECT_ID, reason: "test" });
    expect(r.ok).toBe(true);
    expect(readPhase(root)).toBe("arch-approved");
    expect(statusPaths(root)).not.toContain(NOTE_REL);
    expect(headSha(root)).not.toBe(before);
    expect(headFiles(root)).toEqual([NOTE_REL]);
    expect(r.phaseResetCommit).toMatchObject({ committed: true, branch: "staging", commitId: headSha(root).slice(0, 7) });
  }, 60_000);

  it("rks_exec_abort run-record leg commits the reset and reports it observed", async () => {
    const root = makeRepo("abort-record");
    const before = headSha(root);
    writeRunRecord(root, "2026-12-12T00-00-00-000Z_abort-record");
    const r = await runExecAbortTool({ projectId: PROJECT_ID, reason: "test" });
    expect(r.cleanup.phaseReset).toBe(true);
    expect(readPhase(root)).toBe("arch-approved");
    expect(headSha(root)).not.toBe(before);
    expect(headFiles(root)).toEqual([NOTE_REL]);
    expect(r.cleanup.phaseResetCommit).toMatchObject({ committed: true, branch: "staging", commitId: headSha(root).slice(0, 7) });
  }, 60_000);

  it("after a committed reset git status lists no note change", async () => {
    const root = makeRepo("clean-after");
    writePlan(root, "clean-after", [FAIL_STEP]);
    const { result } = await execOutcome("clean-after");
    expect(result?.ok).toBe(false);
    expect(result.status).toBe("static_analysis_failed");
    expect(result.phaseResetCommit?.committed).toBe(true);
    expect(readPhase(root)).toBe("arch-approved");
    expect(statusPaths(root)).toEqual([]);
  }, 60_000);

  it("a re-plan and exec after a committed reset are not refused because of the reset", async () => {
    const root = makeRepo("replan");
    writePlan(root, "replan-first", [FAIL_STEP]);
    const first = await execOutcome("replan-first");
    expect(first.result?.ok).toBe(false);
    expect(first.result.status).toBe("static_analysis_failed");
    expect(first.result.phaseResetCommit?.committed).toBe(true);
    expect(statusPaths(root)).toEqual([]);
    // rks_plan's effect on the story: the note is advanced back to executing and committed.
    const note = path.join(root, NOTE_REL);
    fs.writeFileSync(note, fs.readFileSync(note, "utf8").replace('phase: "arch-approved"', 'phase: "executing"'));
    git(root, ["commit", "-q", "-am", "plan: advance to executing"]);
    writePlan(root, "replan-second", [CREATE_STEP]);
    const second = await execOutcome("replan-second");
    // Positive: the second exec ran past the dirty-tree gate and applied its step.
    expect(second.error?.message ?? null).toBeNull();
    expect(second.result?.ok).toBe(true);
    expect(git(root, ["log", "--all", "--format=%H", "--", "applied.txt"]).trim()).not.toBe("");
  }, 60_000);

  it("the reset commit after rollback is reachable from the base branch", async () => {
    const root = makeRepo("reachable");
    writePlan(root, "reachable", [FAIL_STEP]);
    const { result, error } = await execOutcome("reachable");
    expect(error).toBeNull();
    expect(result.ok).toBe(false);
    expect(result.status).toBe("static_analysis_failed");
    expect(result.phaseResetCommit?.committed).toBe(true);
    expect(result.phaseResetCommit.branch).toBe("staging");
    const sha = git(root, ["rev-parse", result.phaseResetCommit.commitId]).trim();
    expect(currentBranch(root)).toBe("staging");
    expect(git(root, ["rev-parse", "staging"]).trim()).toBe(sha);
    expect(run(root, ["merge-base", "--is-ancestor", sha, "staging"]).status).toBe(0);
  }, 60_000);

  it("not on base branch: the reset is reported uncommitted with reason not_on_base_branch and no commit is made", async () => {
    const root = makeRepo("not-on-base");
    git(root, ["checkout", "-q", "-b", "rks/feature-fixture"]);
    const before = headSha(root);
    const r = await runExecAbortTool({ projectId: PROJECT_ID, reason: "test" });
    expect(r.ok).toBe(true);
    expect(readPhase(root)).toBe("arch-approved");
    expect(headSha(root)).toBe(before);
    expect(currentBranch(root)).toBe("rks/feature-fixture");
    expect(statusPaths(root)).toContain(NOTE_REL);
    expect(r.phaseResetCommit).toMatchObject({ attempted: false, committed: false, reason: "not_on_base_branch", branch: "rks/feature-fixture", commitsWith: "rks_plan" });
  }, 60_000);

  it("not its own repository: a project root nested in another checkout makes no commit in the enclosing repository", async () => {
    const parent = makeRepo("enclosing");
    const parentHead = headSha(parent);
    const child = path.join(parent, "nested-project");
    fs.mkdirSync(path.join(child, "notes"), { recursive: true });
    // backlog.feat.guard-change-refused-before-build (AC4): a target that is not a guard.
    fs.writeFileSync(path.join(child, NOTE_REL), `---\nid: "${STORY}"\ntitle: "nested"\nphase: "executing"\ntargetFiles:\n  - path: "src/fixture.js"\n    op: "edit"\n---\n\nbody\n`);
    h.root = child;
    const r = await runExecAbortTool({ projectId: PROJECT_ID, reason: "test" });
    expect(readPhase(child)).toBe("arch-approved");
    expect(headSha(parent)).toBe(parentHead);
    expect(git(parent, ["log", "--all", "--format=%H", "--", `nested-project/${NOTE_REL}`]).trim()).toBe("");
    expect(r.phaseResetCommit).toMatchObject({ attempted: false, committed: false, reason: "not_repo_root", commitsWith: "rks_plan" });
  }, 60_000);
});
