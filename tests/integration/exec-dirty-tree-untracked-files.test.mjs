/**
 * backlog.fix.exec-dirty-tree-gate-untracked-files: the rks_exec dirty-tree gate does not count
 * untracked paths as dirt, never commits an untracked file no plan step targets, adopts an untracked
 * plan target, and never loses a pre-existing untracked file on success or on rollback.
 *
 * Drives the REAL runExecTool on temp git repos (git init -b staging, repo-local identity). Harness
 * modelled on tests/integration/exec-commit-failed-not-pending-ship.test.mjs: loadContext is mocked so
 * the live project registry is never read, embedScopedFiles is stubbed, and guardrailsOff/guardrailsOn
 * are stubbed so no hook directory moves. The failure exit is exec's Layer D static analysis gate (a
 * plan-created test file with an empty body), which rolls back and returns ok:false.
 * Every spawnSync carries timeout: GIT_TIMEOUT.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { ensureTelemetryStorage } from "@routekit/telemetry";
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
const { readPorcelainStatus, untrackedEntryCovers, cleanupWorkingTree, readPreservedUntracked } = await import("../../packages/mcp-rks/src/exec/backup.mjs");

const GIT_TIMEOUT = 15_000;
const PROJECT_ID = "untracked-gate";
const STORY = "backlog.fix.untracked-gate-fixture";
const DIRTY_PREFIX = "rks.exec: Cannot proceed with uncommitted changes in working tree";
const UNRELATED = "local-notes.txt";
const UNRELATED_BYTES = Buffer.from("operator scratch, never committed\n");
const ADOPTED = "config.local.json";
const ADOPTED_BYTES = Buffer.from("{\n  \"a\": 1\n}\n");
const ADOPTED_PLAN_CONTENT = "{\n  \"a\": 2\n}\n";
const BAD_TEST = ["import { it } from \"vitest\";", "it(\"does nothing\", () => {});", ""].join("\n");
const CREATE_STEP = { action: "create_file", path: "applied.txt", content: "applied by the plan\n", title: "create applied file" };
const FAIL_STEP = { action: "create_file", path: "tests/bad.test.mjs", content: BAD_TEST, title: "empty test trips the static gate" };

const cleanup = [];
let savedSkipStatic;
let errSpy;
let warnSpy;

function git(root, args) {
  const r = spawnSync("git", args, { cwd: root, encoding: "utf8", timeout: GIT_TIMEOUT });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return String(r.stdout || "");
}

function makeRepo(tag) {
  const root = makeTempDir(`untracked-gate-${tag}`);
  cleanup.push(root);
  fs.writeFileSync(path.join(root, ".gitignore"), ".rks/*\n!.rks/plans/\n");
  fs.writeFileSync(path.join(root, "README.md"), "fixture\n");
  fs.mkdirSync(path.join(root, "src"), { recursive: true });
  fs.writeFileSync(path.join(root, "src", "app.txt"), "committed app\n");
  fs.mkdirSync(path.join(root, "notes"), { recursive: true });
  // backlog.feat.guard-change-refused-before-build (AC4): a target that is not a guard.
  fs.writeFileSync(path.join(root, "notes", `${STORY}.md`), `---\nid: "${STORY}"\ntitle: "fixture"\nphase: "executing"\ntargetFiles:\n  - path: "src/fixture.js"\n    op: "edit"\n---\n\nbody\n`);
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

function writePlan(root, label, steps) {
  const runDir = path.join(root, ".rks", "runs", `2026-12-12T00-00-00-000Z_${label}`);
  fs.mkdirSync(runDir, { recursive: true });
  fs.writeFileSync(path.join(runDir, "plan.json"), JSON.stringify({ slug: label, status: "executable", steps, problemId: STORY }, null, 2));
  fs.writeFileSync(path.join(runDir, "run.json"), JSON.stringify({ projectId: PROJECT_ID, timestamps: {}, telemetry: { outcome: "planned" } }));
  return runDir;
}

async function execOutcome(label) {
  try {
    return { result: await runExecTool({ projectId: PROJECT_ID, label, skipTests: true }), error: null };
  } catch (error) {
    return { result: null, error };
  }
}

const put = (root, rel, bytes) => {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), bytes);
};
const bytesOf = (root, rel) => fs.readFileSync(path.join(root, rel));
const headSha = (root) => git(root, ["rev-parse", "HEAD"]).trim();
const committedSince = (root, baseSha) =>
  git(root, ["log", "--name-only", "--format=", "--all", "--not", baseSha]).split("\n").map((s) => s.trim()).filter(Boolean);
// A refusal thrown as McpError reaches the caller as "MCP error -32600: rks.exec: ..."; strip that
// SDK prefix (the repo convention in tests/helpers/admission-conformance.mjs) and keep the anchor.
const MCP_ERROR_PREFIX_RE = /^(?:MCP error -?\d+: )+/;
const refusalText = (error) => String(error?.message ?? "").replace(MCP_ERROR_PREFIX_RE, "");
const isDirtyTreeRefusal = (error) => Boolean(error) && refusalText(error).startsWith(DIRTY_PREFIX);
const emitsOf = (event) => ensureTelemetryStorage().emit.mock.calls.filter((c) => c[0] === event);
const dirtyTreeTerminal = () => JSON.stringify(emitsOf("exec.failed")).includes("\"dirty_tree\"");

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

describe("exec dirty-tree gate untracked files", () => {
  it("an untracked file no plan step targets does not trigger the dirty-tree refusal", async () => {
    const root = makeRepo("t0");
    put(root, UNRELATED, UNRELATED_BYTES);
    writePlan(root, "t0", [CREATE_STEP]);
    const { result, error } = await execOutcome("t0");
    expect(isDirtyTreeRefusal(error)).toBe(false);
    expect(error).toBeNull();
    expect(result.ok).toBe(true);
    expect(dirtyTreeTerminal()).toBe(false);
  }, 60_000);

  it("an untracked unrelated file is absent from every commit exec creates", async () => {
    const root = makeRepo("t1");
    const base = headSha(root);
    put(root, UNRELATED, UNRELATED_BYTES);
    writePlan(root, "t1", [CREATE_STEP]);
    const { result } = await execOutcome("t1");
    expect(result?.ok).toBe(true);
    const paths = committedSince(root, base);
    expect(paths).toContain("applied.txt");
    expect(paths).not.toContain(UNRELATED);
  }, 60_000);

  it("an untracked unrelated file survives a successful exec byte-identical", async () => {
    const root = makeRepo("t2");
    put(root, UNRELATED, UNRELATED_BYTES);
    writePlan(root, "t2", [CREATE_STEP]);
    const { result } = await execOutcome("t2");
    expect(result?.ok).toBe(true);
    expect(fs.existsSync(path.join(root, UNRELATED))).toBe(true);
    expect(bytesOf(root, UNRELATED).equals(UNRELATED_BYTES)).toBe(true);
  }, 60_000);

  it("an untracked unrelated file survives a failed exec rollback byte-identical", async () => {
    const root = makeRepo("t3");
    put(root, UNRELATED, UNRELATED_BYTES);
    writePlan(root, "t3", [CREATE_STEP, FAIL_STEP]);
    const { result, error } = await execOutcome("t3");
    expect(error).toBeNull();
    expect(result.ok).toBe(false);
    expect(result.status).toBe("static_analysis_failed");
    expect(fs.existsSync(path.join(root, "tests", "bad.test.mjs"))).toBe(false);
    expect(fs.existsSync(path.join(root, UNRELATED))).toBe(true);
    expect(bytesOf(root, UNRELATED).equals(UNRELATED_BYTES)).toBe(true);
  }, 60_000);

  it("an untracked plan target is adopted and the plan result is committed without a hand-commit remedy", async () => {
    const root = makeRepo("t4");
    put(root, ADOPTED, ADOPTED_BYTES);
    writePlan(root, "t4", [{ action: "edit_file", path: ADOPTED, content: ADOPTED_PLAN_CONTENT, title: "edit the untracked target" }]);
    const { result, error } = await execOutcome("t4");
    expect(isDirtyTreeRefusal(error)).toBe(false);
    expect(error).toBeNull();
    expect(result.ok).toBe(true);
    expect(JSON.stringify(result)).not.toContain("rks_git_commit");
    const sha = git(root, ["log", "--all", "--format=%H", "-1", "--", ADOPTED]).trim();
    expect(sha).not.toBe("");
    expect(git(root, ["show", `${sha}:${ADOPTED}`])).toBe(ADOPTED_PLAN_CONTENT);
  }, 60_000);

  it("rollback restores the pre-exec bytes of an untracked plan target", async () => {
    const root = makeRepo("t5");
    put(root, ADOPTED, ADOPTED_BYTES);
    writePlan(root, "t5", [{ action: "edit_file", path: ADOPTED, content: ADOPTED_PLAN_CONTENT, title: "edit the untracked target" }, FAIL_STEP]);
    const { result, error } = await execOutcome("t5");
    expect(error).toBeNull();
    expect(result.ok).toBe(false);
    expect(result.status).toBe("static_analysis_failed");
    expect(fs.existsSync(path.join(root, ADOPTED))).toBe(true);
    expect(bytesOf(root, ADOPTED).equals(ADOPTED_BYTES)).toBe(true);
    expect(git(root, ["status", "--porcelain"])).toContain(`?? ${ADOPTED}`);
  }, 60_000);

  it("a collapsed untracked directory entry containing a plan target is classified as a plan target", async () => {
    const root = makeRepo("t6");
    const base = headSha(root);
    const other = Buffer.from("sibling, not a plan target\n");
    put(root, "cfg/settings.json", "{\"mode\":\"old\"}\n");
    put(root, "cfg/other.txt", other);
    expect(readPorcelainStatus(root)).toContainEqual(expect.objectContaining({ path: "cfg/", untracked: true }));
    expect(untrackedEntryCovers("cfg/", "cfg/settings.json")).toBe(true);
    expect(untrackedEntryCovers("cfg/", "src/app.txt")).toBe(false);
    writePlan(root, "t6", [{ action: "edit_file", path: "cfg/settings.json", content: "{\"mode\":\"new\"}\n", title: "edit inside the collapsed dir" }]);
    const { result, error } = await execOutcome("t6");
    expect(isDirtyTreeRefusal(error)).toBe(false);
    expect(result?.ok).toBe(true);
    const paths = committedSince(root, base);
    expect(paths).toContain("cfg/settings.json");
    expect(paths).not.toContain("cfg/other.txt");
    expect(bytesOf(root, "cfg/other.txt").equals(other)).toBe(true);
  }, 60_000);

  it("a modified tracked unrelated file still triggers the dirty-tree refusal", async () => {
    const root = makeRepo("t7");
    fs.writeFileSync(path.join(root, "README.md"), "locally modified\n");
    writePlan(root, "t7", [CREATE_STEP]);
    const { error } = await execOutcome("t7");
    expect(isDirtyTreeRefusal(error)).toBe(true);
    expect(dirtyTreeTerminal()).toBe(true);
  }, 60_000);

  it("a modified tracked plan target still triggers the dirty-tree refusal", async () => {
    const root = makeRepo("t8");
    fs.writeFileSync(path.join(root, "src", "app.txt"), "locally modified app\n");
    writePlan(root, "t8", [{ action: "edit_file", path: "src/app.txt", content: "plan app\n", title: "edit tracked target" }]);
    const { error } = await execOutcome("t8");
    expect(isDirtyTreeRefusal(error)).toBe(true);
    expect(dirtyTreeTerminal()).toBe(true);
  }, 60_000);

  it("the refusal message labels modified and untracked paths distinctly", async () => {
    const root = makeRepo("t9");
    fs.writeFileSync(path.join(root, "README.md"), "locally modified\n");
    put(root, UNRELATED, UNRELATED_BYTES);
    writePlan(root, "t9", [CREATE_STEP]);
    const { error } = await execOutcome("t9");
    expect(isDirtyTreeRefusal(error)).toBe(true);
    const msg = refusalText(error);
    expect(msg.startsWith(`${DIRTY_PREFIX} (1 file(s)):`)).toBe(true);
    const modifiedAt = msg.indexOf("Modified files");
    const untrackedAt = msg.indexOf("Untracked files");
    expect(modifiedAt).toBeGreaterThan(-1);
    expect(untrackedAt).toBeGreaterThan(modifiedAt);
    expect(msg.slice(modifiedAt, untrackedAt)).toContain("README.md");
    expect(msg.slice(modifiedAt, untrackedAt)).not.toContain(UNRELATED);
    expect(msg.slice(untrackedAt)).toContain(UNRELATED);
  }, 60_000);

  it("exec.dirty_tree_detected telemetry carries separate untracked and modified counts", async () => {
    const root = makeRepo("t10");
    fs.writeFileSync(path.join(root, "README.md"), "locally modified\n");
    put(root, UNRELATED, UNRELATED_BYTES);
    writePlan(root, "t10", [CREATE_STEP]);
    const { error } = await execOutcome("t10");
    expect(isDirtyTreeRefusal(error)).toBe(true);
    const events = emitsOf("exec.dirty_tree_detected");
    expect(events.length).toBeGreaterThan(0);
    expect(events.at(-1)[2]).toMatchObject({ untrackedFiles: 1, modifiedFiles: 1, untrackedPlanTargetFiles: 0, planTargetFiles: 0 });
  }, 60_000);

  it("the preservation record lists every untracked survivor and only the untracked plan targets", async () => {
    const root = makeRepo("t11");
    fs.writeFileSync(path.join(root, "README.md"), "locally modified\n");
    put(root, UNRELATED, UNRELATED_BYTES);
    put(root, ADOPTED, ADOPTED_BYTES);
    const runDir = writePlan(root, "t11", [{ action: "edit_file", path: ADOPTED, content: ADOPTED_PLAN_CONTENT, title: "edit the untracked target" }]);
    const { error } = await execOutcome("t11");
    expect(isDirtyTreeRefusal(error)).toBe(true);
    const record = JSON.parse(fs.readFileSync(path.join(runDir, "apply", "preserved-untracked.json"), "utf8"));
    expect(record.version).toBe(1);
    expect([...record.paths].sort()).toEqual([ADOPTED, UNRELATED].sort());
    expect(record.planTargets).toEqual([ADOPTED]);
    expect(readPreservedUntracked(runDir)).toMatchObject({ status: "ok", planTargets: [ADOPTED] });
  }, 60_000);

  it("each exec attempt rewrites the preservation record, replacing a stale one with empty lists", async () => {
    const root = makeRepo("t12");
    fs.writeFileSync(path.join(root, "README.md"), "locally modified\n");
    const runDir = writePlan(root, "t12", [CREATE_STEP]);
    const recordPath = path.join(runDir, "apply", "preserved-untracked.json");
    fs.mkdirSync(path.dirname(recordPath), { recursive: true });
    fs.writeFileSync(recordPath, JSON.stringify({ version: 1, paths: ["stale.txt"], planTargets: ["stale.txt"] }));
    const { error } = await execOutcome("t12");
    expect(isDirtyTreeRefusal(error)).toBe(true);
    expect(JSON.parse(fs.readFileSync(recordPath, "utf8"))).toEqual({ version: 1, paths: [], planTargets: [] });
  }, 60_000);

  it("cleanupWorkingTree spares the paths of a readable preservation record and still cleans other untracked files", () => {
    const root = makeRepo("t13");
    put(root, UNRELATED, UNRELATED_BYTES);
    put(root, "cfg/other.txt", "kept dir member\n");
    put(root, "stray.txt", "not preserved\n");
    const result = cleanupWorkingTree(root, { preserved: { status: "ok", paths: [UNRELATED, "cfg/"], planTargets: [] } });
    expect(result.cleaned).toBe(true);
    expect(bytesOf(root, UNRELATED).equals(UNRELATED_BYTES)).toBe(true);
    expect(fs.existsSync(path.join(root, "cfg", "other.txt"))).toBe(true);
    expect(fs.existsSync(path.join(root, "stray.txt"))).toBe(false);
  });

  it("cleanupWorkingTree skips git clean and reports cleaned false when the preservation record is unreadable", () => {
    const root = makeRepo("t14");
    put(root, UNRELATED, UNRELATED_BYTES);
    put(root, "stray.txt", "would be cleaned\n");
    const result = cleanupWorkingTree(root, { preserved: { status: "unparseable", paths: [], planTargets: [], error: "bad json" } });
    expect(result.cleaned).toBe(false);
    expect(Object.keys(result).sort()).toEqual(["cleaned", "error", "method"]);
    expect(result.error).toContain("bad json");
    expect(bytesOf(root, UNRELATED).equals(UNRELATED_BYTES)).toBe(true);
    expect(fs.existsSync(path.join(root, "stray.txt"))).toBe(true);
  });

  it("cleanupWorkingTree spares a preserved path whose name holds glob metacharacters, and only that path", () => {
    const root = makeRepo("t17");
    const bracketBytes = Buffer.from("bracketed name\n");
    const starBytes = Buffer.from("asterisk name\n");
    put(root, "scratch[1].txt", bracketBytes);
    put(root, "scratch1.txt", "an unescaped scratch[1].txt pattern would match this\n");
    put(root, "wild*.txt", starBytes);
    put(root, "wildcard.txt", "an unescaped wild*.txt pattern would match this\n");
    const result = cleanupWorkingTree(root, { preserved: { status: "ok", paths: ["scratch[1].txt", "wild*.txt"], planTargets: [] } });
    expect(result.cleaned).toBe(true);
    expect(bytesOf(root, "scratch[1].txt").equals(bracketBytes)).toBe(true);
    expect(bytesOf(root, "wild*.txt").equals(starBytes)).toBe(true);
    expect(fs.existsSync(path.join(root, "scratch1.txt"))).toBe(false);
    expect(fs.existsSync(path.join(root, "wildcard.txt"))).toBe(false);
  });

  it("rks_exec_abort reads the aborted run's preservation record and spares its untracked paths", async () => {
    const root = makeRepo("t18");
    put(root, UNRELATED, UNRELATED_BYTES);
    put(root, "stray.txt", "not preserved\n");
    const runDir = path.join(root, ".rks", "runs", "2026-12-12T00-00-00-000Z_t18");
    fs.mkdirSync(path.join(runDir, "apply"), { recursive: true });
    fs.writeFileSync(path.join(runDir, "exec-state.json"), JSON.stringify({ currentPhase: "applyingSteps", storyId: STORY, completedSteps: [], startedAt: new Date().toISOString() }));
    fs.writeFileSync(path.join(runDir, "apply", "preserved-untracked.json"), JSON.stringify({ version: 1, paths: [UNRELATED], planTargets: [] }));
    const r = await runExecAbortTool({ projectId: PROJECT_ID, reason: "abort leg witness" });
    expect(r.cleanup.workingTree.cleaned).toBe(true);
    expect(bytesOf(root, UNRELATED).equals(UNRELATED_BYTES)).toBe(true);
    expect(fs.existsSync(path.join(root, "stray.txt"))).toBe(false);
  }, 60_000);

  it("rollback deletes a file the plan created inside a preserved untracked directory and keeps its siblings", async () => {
    const root = makeRepo("t15");
    const other = Buffer.from("sibling, not a plan target\n");
    put(root, "cfg/other.txt", other);
    writePlan(root, "t15", [{ action: "create_file", path: "cfg/new.json", content: "{}\n", title: "create inside the untracked dir" }, FAIL_STEP]);
    const { result, error } = await execOutcome("t15");
    expect(error).toBeNull();
    expect(result.ok).toBe(false);
    expect(result.status).toBe("static_analysis_failed");
    expect(fs.existsSync(path.join(root, "cfg", "new.json"))).toBe(false);
    expect(bytesOf(root, "cfg/other.txt").equals(other)).toBe(true);
  }, 60_000);

  it("readPorcelainStatus returns no entries when git status fails so every path is treated as modified", () => {
    expect(readPorcelainStatus("/nonexistent", { run: () => ({ status: 128, stdout: "", stderr: "fatal" }) })).toEqual([]);
    expect(readPorcelainStatus("/nonexistent", { run: () => ({ error: new Error("spawn failed"), status: null }) })).toEqual([]);
  });
});
