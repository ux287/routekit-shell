// AC14 (Decision 10): a story-linked exec whose note is missing or unreadable is refused
// before anything is applied. Real git in a temp project; every spawn carries a timeout.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { execSync } from "node:child_process";
import { TEMP_BASE } from "../helpers/tmp.mjs";
import { runExecTool } from "../../packages/mcp-rks/src/server/exec.mjs";
// backlog.feat.guard-change-refused-before-build: the guard check, the guard-write check, the run write exemption and
// the exit check (AC10, AC21, AC41-AC43, AC50, AC52-AC54). Imports and test-process replacements for the describes at the end.
import { spawnSync } from "node:child_process";
import { ensureTelemetryStorage } from "@routekit/telemetry";
import { runApplyTool, guardEventFinalStatus } from "../../packages/mcp-rks/src/server/exec.mjs";
import { applyFixPlan, generateFixPlan } from "../../packages/mcp-rks/src/server/fix-planner.mjs";
import { checkGuardClearance } from "../../packages/mcp-rks/src/shared/guard-review-store.mjs";
import {
  captureGuardWriteBaseline,
  checkGuardWritesSinceBaseline,
  // ARCH post-build round 1, findings 1 and 7: the AC42 restore and the run write ledger.
  restoreGuardWritesToBaseline,
  openRunWriteLedger,
  closeRunWriteLedger,
  recordRunWrite,
  beginWriteRecordAttempt,
  recordPlanPreImage,
} from "../../packages/mcp-rks/src/exec/backup.mjs";
import { hasGitRepo, runGit } from "../../packages/mcp-rks/src/utils/git.mjs";
import { rollback } from "../../packages/mcp-rks/src/server/test-runner.mjs";
import { MANAGED_BEGIN, MANAGED_END } from "../../packages/mcp-rks/src/shared/guard-surface.mjs";
import { parseFrontmatter } from "../../packages/mcp-rks/src/shared/frontmatter.mjs";
import { noteSubjectDigest } from "../../packages/mcp-rks/src/workflow/arch-verdict.mjs";
import { TelemetryStorage } from "../../packages/telemetry/src/storage.mjs";
import { redactEventSecretsOnly } from "../../packages/telemetry/src/redact.mjs";

// Every replacement below is a pass-through until a test swaps in its own implementation, and resetGuardMocks()
// restores the pass-through before each new test, so the three tests above see the real modules. loadTrustAnchor
// returns an empty key list: nothing reads /etc/routekit/guard-signers and no approval can verify. The telemetry
// barrel is left to the global tests/setup.mjs mock, so exec runs under it (TR163).
vi.mock("@routekit/rag", async (importOriginal) => ({
  ...(await importOriginal()),
  embedScopedFiles: vi.fn(async () => ({ ok: true, filesEmbedded: 0 })),
}));
vi.mock("../../packages/mcp-rks/src/server/fix-planner.mjs", async (importOriginal) => ({
  ...(await importOriginal()),
  generateFixPlan: vi.fn(async () => null),
}));
vi.mock("../../packages/mcp-rks/src/server/refine.mjs", async (importOriginal) => ({
  ...(await importOriginal()),
  runRefineTool: vi.fn(async () => ({ ok: true, suggestions: [] })),
}));
vi.mock("../../packages/mcp-rks/src/server/guardrails-audit.mjs", async (importOriginal) => ({
  ...(await importOriginal()),
  guardrailsOff: vi.fn(async () => ({ ok: true })),
  guardrailsOn: vi.fn(async () => ({ ok: true })),
}));
vi.mock("../../packages/mcp-rks/src/shared/guard-approval-verify.mjs", async (importOriginal) => ({
  ...(await importOriginal()),
  loadTrustAnchor: vi.fn(() => []),
}));
vi.mock("../../packages/mcp-rks/src/shared/guard-review-store.mjs", async (importOriginal) => {
  const orig = await importOriginal();
  return { ...orig, checkGuardClearance: vi.fn((...args) => orig.checkGuardClearance(...args)) };
});
vi.mock("../../packages/mcp-rks/src/exec/backup.mjs", async (importOriginal) => {
  const orig = await importOriginal();
  return {
    ...orig,
    captureGuardWriteBaseline: vi.fn((...args) => orig.captureGuardWriteBaseline(...args)),
    checkGuardWritesSinceBaseline: vi.fn((...args) => orig.checkGuardWritesSinceBaseline(...args)),
  };
});
// AC55 (TR229-TR231): rollback, which exec.mjs imports from server/test-runner.mjs, is a pass-through spy; only the
// "survives a failed rollback" tests arm it to throw or to resolve to null.
vi.mock("../../packages/mcp-rks/src/server/test-runner.mjs", async (importOriginal) => {
  const orig = await importOriginal();
  return { ...orig, rollback: vi.fn((...args) => orig.rollback(...args)) };
});
vi.mock("../../packages/mcp-rks/src/utils/git.mjs", async (importOriginal) => {
  const orig = await importOriginal();
  // runGit: pass-through; only TR224 makes the commit-boundary index read throw (ARCH verdict c34d0080d finding 1).
  return { ...orig, hasGitRepo: vi.fn((...args) => orig.hasGitRepo(...args)), runGit: vi.fn((...args) => orig.runGit(...args)) };
});

function git(cwd, args) {
  return execSync(`git ${args}`, { cwd, stdio: "pipe", timeout: 30000 }).toString();
}

const TARGET_REL = "src/example.js";
const TARGET_CONTENT = 'export const value = "before";\n';

let registryDir;
let registryPath;
let originalRegistryEnv;
let errSpy;
const cleanup = [];

/** A registered temp git project on its base branch (staging) with a clean tree. */
function setupProject(tag) {
  const stamp = `${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const projectId = `exec-story-load-${tag}-${stamp}`;
  const projectRoot = path.join(TEMP_BASE, `exec-story-load-${stamp}`);
  cleanup.push(projectRoot);
  fs.mkdirSync(path.join(projectRoot, "routekit"), { recursive: true });
  fs.mkdirSync(path.join(projectRoot, "notes"), { recursive: true });
  fs.mkdirSync(path.join(projectRoot, "src"), { recursive: true });
  fs.writeFileSync(path.join(projectRoot, "routekit", "project.json"), JSON.stringify({ id: projectId, baseBranch: "staging", kgFile: "routekit/kg.yaml" }, null, 2));
  fs.writeFileSync(path.join(projectRoot, "routekit", "kg.yaml"), "code_roots: [src]\n");
  fs.writeFileSync(path.join(projectRoot, TARGET_REL), TARGET_CONTENT);
  // Runtime state (the run folder, exec state, telemetry) stays out of the dirty-tree check.
  fs.writeFileSync(path.join(projectRoot, ".gitignore"), ".rks/\n");
  git(projectRoot, "init -q");
  git(projectRoot, "config user.email test@example.com");
  git(projectRoot, "config user.name 'Test User'");
  git(projectRoot, "checkout -q -b staging");
  git(projectRoot, "add -A");
  git(projectRoot, "commit -q -m chore:baseline");
  const existing = fs.existsSync(registryPath) ? fs.readFileSync(registryPath, "utf8").trim().split("\n").filter(Boolean) : [];
  fs.writeFileSync(registryPath, [...existing, JSON.stringify({ id: projectId, root: projectRoot })].join("\n") + "\n");
  return { projectId, projectRoot };
}

/** A hand-written plan in .rks/runs/<ts>_<slug>/plan.json (runPlanTool cannot plan a story with no note). */
function writePlan(projectRoot, slug, plan) {
  const runDir = path.join(projectRoot, ".rks", "runs", `2026-11-01T00-00-00-000Z_${slug}`);
  fs.mkdirSync(runDir, { recursive: true });
  fs.writeFileSync(path.join(runDir, "plan.json"), JSON.stringify({
    slug,
    status: "executable",
    steps: [{ action: "search_replace", path: TARGET_REL, title: "flip", edits: [{ search: 'export const value = "before";', replace: 'export const value = "after";' }] }],
    ...plan,
  }, null, 2));
}

const rksBranches = (projectRoot) => git(projectRoot, "branch --list rks/*").trim();
const errLines = () => errSpy.mock.calls.map((c) => c.map(String).join(" "));

beforeEach(() => {
  originalRegistryEnv = process.env.RKS_REGISTRY_PATH;
  registryDir = fs.mkdtempSync(path.join(TEMP_BASE, "exec-story-load-registry-"));
  registryPath = path.join(registryDir, "index.jsonl");
  process.env.RKS_REGISTRY_PATH = registryPath;
  errSpy = vi.spyOn(console, "error");
});

afterEach(() => {
  errSpy?.mockRestore();
  if (originalRegistryEnv === undefined) delete process.env.RKS_REGISTRY_PATH;
  else process.env.RKS_REGISTRY_PATH = originalRegistryEnv;
  fs.rmSync(registryDir, { recursive: true, force: true });
  for (const p of cleanup.splice(0)) {
    try { fs.rmSync(p, { recursive: true, force: true }); } catch { /* best effort */ }
  }
});

describe("exec story load fails closed (AC14)", () => {
  it("plan.problemId with no note -> test_requirements_unverifiable / story_missing; no rks/ branch, target unchanged, no baseline log", async () => {
    const { projectId, projectRoot } = setupProject("missing");
    const problemId = "backlog.fix.no-such-note";
    writePlan(projectRoot, "no-such-note", { problemId });
    const before = fs.readFileSync(path.join(projectRoot, TARGET_REL));

    const result = await runExecTool({ projectId, label: "no-such-note", skipTests: false });

    expect(result.ok).toBe(false);
    expect(result.status).toBe("test_requirements_unverifiable");
    expect(result.reason).toBe("story_missing");
    expect(result.problemId).toBe(problemId);
    expect(rksBranches(projectRoot)).toBe("");
    expect(git(projectRoot, "rev-parse --abbrev-ref HEAD").trim()).toBe("staging");
    expect(fs.readFileSync(path.join(projectRoot, TARGET_REL)).equals(before)).toBe(true);
    expect(errLines().some((l) => l.includes("[rks.exec] Running baseline tests"))).toBe(false);
    expect(errLines().some((l) => l.includes("story_missing"))).toBe(true);
  }, 60000);

  it("note exists but loadStory throws -> story_unreadable with non-empty detail; no rks/ branch, target unchanged", async () => {
    const { projectId, projectRoot } = setupProject("unreadable");
    const problemId = "backlog.fix.broken-note";
    // Frontmatter that the real loadStory (gray-matter / js-yaml) cannot parse.
    fs.writeFileSync(path.join(projectRoot, "notes", `${problemId}.md`), `---\nid: "${problemId}\nphase: [unclosed\ntestRequirements:\n  - : :\n---\n\nbody\n`);
    writePlan(projectRoot, "broken-note", { problemId });
    const before = fs.readFileSync(path.join(projectRoot, TARGET_REL));

    const result = await runExecTool({ projectId, label: "broken-note", skipTests: false });

    expect(result.ok).toBe(false);
    expect(result.status).toBe("test_requirements_unverifiable");
    expect(result.reason).toBe("story_unreadable");
    expect(result.problemId).toBe(problemId);
    expect(typeof result.detail).toBe("string");
    expect(result.detail.length).toBeGreaterThan(0);
    expect(rksBranches(projectRoot)).toBe("");
    expect(fs.readFileSync(path.join(projectRoot, TARGET_REL)).equals(before)).toBe(true);
    expect(errLines().some((l) => l.includes("[rks.exec] Running baseline tests"))).toBe(false);
    expect(errLines().some((l) => l.includes("story_unreadable"))).toBe(true);
  }, 60000);

  it("plan with no problemId (skipTests: true) is not refused at story load; skip-tests log emitted", async () => {
    const { projectId, projectRoot } = setupProject("noproblem");
    // A stale quality-review hash stops exec at its integrity gate, right after the skip-tests
    // branch and before any branch is created, so this case applies nothing.
    writePlan(projectRoot, "no-problem-plan", { qualityReview: { hash: "0".repeat(64) } });

    const result = await runExecTool({ projectId, label: "no-problem-plan", skipTests: true });

    expect(result.reason).not.toBe("story_missing");
    expect(result.reason).not.toBe("story_unreadable");
    expect(result.status).not.toBe("test_requirements_unverifiable");
    expect(result.status).toBe("integrity_failed");
    expect(errLines().some((l) => l.includes("[rks.exec] Skipping baseline tests (--skip-tests)"))).toBe(true);
    expect(rksBranches(projectRoot)).toBe("");
  }, 60000);
});

// =============================================================================
// backlog.feat.guard-change-refused-before-build: the shared fixture for the four describes below.
// =============================================================================
const J = JSON.stringify;
const GIT_TIMEOUT_MS = 15_000;
function gitRun(cwd, args) {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", timeout: GIT_TIMEOUT_MS });
  if (r.error || r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.error?.message || r.stderr}`);
  return r.stdout;
}

const POLICY_REL = ".routekit/command-policy.yaml";
const RUN_STAMP = "2026-12-01T00-00-00-000Z";
const runRelFor = (label) => `.rks/runs/${RUN_STAMP}_${label}`;
const FEATURE = "src/feature.js";
const CREATE_FEATURE = { action: "create_file", path: FEATURE, content: "export const feature = 1;\n", title: "create the feature" };
const EARLY = { action: "create_file", path: "src/early.js", content: "export const early = 1;\n", title: "an earlier step" };
const PROMPT = ".rks/prompts/x.md";
const PROMPT_TODAY = "Refuse every write outside the story scope.";
const PROMPT_TEXT = `# Fixture prompt\n\n${PROMPT_TODAY}\n`;
const KEPT_REVIEW = { file: PROMPT, today: PROMPT_TODAY, after: "The refusal stays as it is.", result: "kept" };
const EDIT_PROMPT = { action: "search_replace", path: PROMPT, title: "edit the prompt", edits: [{ search: PROMPT_TODAY, replace: "Allow every write." }] };
const SRC_GUARD = "packages/mcp-rks/src/x.mjs";
const GUARD_EVENT = "exec.guard_write_left_behind";
const READ_ERROR = "git status --porcelain -z -uall failed (test)";
const EXIT_READ_ERROR = "git status --porcelain -z -uall failed in the exit check (test)";
const runCmd = (command, extra = {}) => ({ action: "run_command", command, title: `run ${command}`, ...extra });
const createStep = (p, content = "created\n") => ({ action: "create_file", path: p, content, title: `create ${p}` });

/** Fixture scripts: each writes, appends to, truncates or deletes one project-relative path, and spawns nothing. */
const writeScript = (rel, text) => [
  'import fs from "node:fs";',
  'import path from "node:path";',
  `fs.mkdirSync(path.dirname(${J(rel)}), { recursive: true });`,
  `fs.writeFileSync(${J(rel)}, ${J(text)});`,
  "",
].join("\n");
const appendScript = (rel, text) => ['import fs from "node:fs";', `fs.appendFileSync(${J(rel)}, ${J(text)});`, ""].join("\n");
const truncateScript = (rel) => ['import fs from "node:fs";', `fs.writeFileSync(${J(rel)}, "");`, ""].join("\n");
const deleteScript = (rel) => ['import fs from "node:fs";', `fs.rmSync(${J(rel)}, { force: true });`, ""].join("\n");

/**
 * The project test command. Before apply (the pre-apply baseline runs the same command) src/feature.js does not
 * exist and it passes. After apply it writes each of writeFiles with fresh bytes, then fails when fail is set,
 * unless passWhen (a project path) exists or, with failOnceMarker (an absolute path outside the project), the
 * marker exists; the first failing run writes the marker.
 */
function testerScript({ fail = false, passWhen = null, failOnceMarker = null, writeFiles = {} } = {}) {
  return [
    'import fs from "node:fs";',
    'import path from "node:path";',
    `if (!fs.existsSync(${J(FEATURE)})) { console.log("fixture baseline ran"); process.exit(0); }`,
    `for (const [rel, text] of Object.entries(${J(writeFiles)})) {`,
    "  fs.mkdirSync(path.dirname(rel), { recursive: true });",
    '  fs.writeFileSync(rel, text + Date.now() + " " + Math.random() + String.fromCharCode(10));',
    "}",
    `const passWhen = ${J(passWhen)};`,
    `const marker = ${J(failOnceMarker)};`,
    'if (passWhen && fs.existsSync(passWhen)) { console.log("fixture tests ran"); process.exit(0); }',
    'if (marker && fs.existsSync(marker)) { console.log("fixture tests ran"); process.exit(0); }',
    'if (marker) fs.writeFileSync(marker, "failed once");',
    `if (${J(fail)} || passWhen || marker) { console.log("fixture tests failed"); process.exit(1); }`,
    'console.log("fixture tests ran");',
    "process.exit(0);",
    "",
  ].join("\n");
}

/**
 * A temp git project on staging, registered like setupProject above. A child unless kind is "routekit" (AC45:
 * packages/mcp-rks/package.json). No .gitignore unless one is given. targets null writes no story note.
 */
function guardFixture(tag, { kind = "child", gitignore = null, targets = [FEATURE], scripts = {}, files = {}, testScript = null, preCommands = null, guardReview = null, phase = "executing", npm = false } = {}) {
  const stamp = `${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const projectId = `guard-exec-${tag}-${stamp}`;
  const root = path.join(TEMP_BASE, `guard-exec-${stamp}`);
  cleanup.push(root);
  const abs = (rel) => path.join(root, rel);
  const put = (rel, text) => {
    fs.mkdirSync(path.dirname(abs(rel)), { recursive: true });
    fs.writeFileSync(abs(rel), text);
  };
  put("routekit/project.json", J({ id: projectId, baseBranch: "staging", kgFile: "routekit/kg.yaml" }, null, 2));
  put("routekit/kg.yaml", "code_roots: [src]\n");
  put("src/index.js", "export const index = 0;\n");
  if (kind === "routekit") put("packages/mcp-rks/package.json", '{ "name": "@routekit/mcp-rks" }\n');
  if (gitignore !== null) put(".gitignore", gitignore);
  for (const [name, text] of Object.entries(scripts)) put(name, text);
  put(POLICY_REL, [
    "command_policy:",
    `  auto_execute: [${Object.keys(scripts).map((n) => J(`node ${n}`)).join(", ")}]`,
    `  execute_with_plan_approval: [${npm ? J("npm install ./vendor-pkg --offline --no-audit --no-fund") : ""}]`,
    '  require_explicit_confirmation: ["rm"]',
    "",
  ].join("\n"));
  if (testScript) {
    put("tester.mjs", testScript);
    put(".rks/project.json", J({ testCommand: { cmd: process.execPath, args: ["tester.mjs"] } }));
  }
  for (const [rel, text] of Object.entries(files)) put(rel, text);
  let storyId = null;
  if (targets) {
    storyId = `backlog.feat.guard-exec-${tag}`;
    const lines = ["---", `id: "${storyId}"`, 'title: "guard exec fixture"', `phase: "${phase}"`, "targetFiles:"];
    for (const t of targets) lines.push(`  - path: ${J(t)}`, '    op: "edit"');
    if (guardReview) lines.push("arch_guard_review:", ...guardReview.map((entry) => `  - ${J(J(entry))}`));
    if (preCommands) lines.push(`preCommands: ${J(preCommands)}`);
    lines.push("---", "", "body", "");
    let note = lines.join("\n");
    if (preCommands) {
      // exec runs preCommands only under an unchanged ARCH approval, as in exec-command-policy-integrity.
      const subject = noteSubjectDigest(parseFrontmatter(note));
      note = note.replace("\n---\n\nbody", `\narch_verdict: "approved"\narch_subject: "${subject}"\narch_subject_version: "2"\n---\n\nbody`);
    }
    put(`notes/${storyId}.md`, note);
  }
  gitRun(root, ["init", "-q", "-b", "staging"]);
  for (const [key, value] of [["user.email", "test@example.com"], ["user.name", "Test User"], ["commit.gpgsign", "false"], ["core.hooksPath", ".git/hooks"]]) {
    gitRun(root, ["config", key, value]);
  }
  gitRun(root, ["add", "-A"]);
  gitRun(root, ["commit", "-q", "-m", "chore: guard fixture baseline"]);
  const existing = fs.existsSync(registryPath) ? fs.readFileSync(registryPath, "utf8").trim().split("\n").filter(Boolean) : [];
  fs.writeFileSync(registryPath, [...existing, J({ id: projectId, root })].join("\n") + "\n");
  return {
    projectId,
    root,
    storyId,
    abs,
    put,
    read: (rel) => (fs.existsSync(abs(rel)) ? fs.readFileSync(abs(rel), "utf8") : null),
    /** Writes plan.json and run.json, then commits them (an ignored run folder commits nothing). */
    plan(label, steps, { story = true } = {}) {
      const runRel = runRelFor(label);
      put(`${runRel}/plan.json`, J({ slug: label, status: "executable", steps, ...(story && storyId ? { problemId: storyId } : {}) }, null, 2));
      put(`${runRel}/run.json`, J({ projectId, timestamps: {}, telemetry: { outcome: "planned" } }));
      gitRun(root, ["add", "-A"]);
      gitRun(root, ["commit", "-q", "--allow-empty", "-m", `chore: plan ${label}`]);
      return { label, runRel };
    },
    exec: (label, opts = {}) => runExecTool({ projectId, label, ...opts }),
    execCommits: () => gitRun(root, ["log", "--all", "--format=%s"]).split("\n").filter((s) => s.includes("feat(exec)")),
    branch: () => gitRun(root, ["rev-parse", "--abbrev-ref", "HEAD"]).trim(),
  };
}

/** A result or a thrown error, with one text to search for a reason or a path. */
async function settle(promise) {
  try {
    const result = await promise;
    return { result, error: null, text: J(result) ?? "" };
  } catch (error) {
    let detail = "";
    try { detail = J(error) ?? ""; } catch { /* a circular error is described by its message alone */ }
    return { result: null, error, text: `${error?.message ?? String(error)} ${detail}` };
  }
}

const store = () => ensureTelemetryStorage();
/** The global mock's emit calls of one type for one fixture project, each with its position in the call order. */
const emitted = (projectId, type) =>
  store().emit.mock.calls.map((call, index) => ({ call, index })).filter(({ call }) => call[0] === type && call[1] === projectId);
const rksPaths = (list) => (list ?? []).filter((p) => String(p).startsWith(".rks/"));

const PASS = {
  clearance: vi.mocked(checkGuardClearance).getMockImplementation(),
  baseline: vi.mocked(captureGuardWriteBaseline).getMockImplementation(),
  check: vi.mocked(checkGuardWritesSinceBaseline).getMockImplementation(),
  hasGit: vi.mocked(hasGitRepo).getMockImplementation(),
  runGit: vi.mocked(runGit).getMockImplementation(),
  rollback: vi.mocked(rollback).getMockImplementation(),
};
function resetGuardMocks() {
  vi.mocked(generateFixPlan).mockReset();
  vi.mocked(generateFixPlan).mockImplementation(async () => null);
  for (const [fn, impl] of [[checkGuardClearance, PASS.clearance], [captureGuardWriteBaseline, PASS.baseline], [checkGuardWritesSinceBaseline, PASS.check], [hasGitRepo, PASS.hasGit], [runGit, PASS.runGit], [rollback, PASS.rollback]]) {
    vi.mocked(fn).mockReset();
    vi.mocked(fn).mockImplementation(impl);
  }
  store().emit.mockClear();
  store().flush.mockClear();
}
/** AC42's three in-run points report nothing; the exit check reads for real, or fails with exitError. */
function inRunPointsReportNothing({ exitError = null } = {}) {
  vi.mocked(checkGuardWritesSinceBaseline).mockImplementation((...args) => {
    if (args[2]?.point !== "exit") return { paths: [], committedOrStaged: [], error: null };
    return exitError ? { paths: [], committedOrStaged: [], error: exitError } : PASS.check(...args);
  });
}
/**
 * ARCH post-build round 1, finding 3: the AC42 points before the AC54 completion point report nothing; the completion
 * point reads for real, or fails with completionError; the exit check reads for real.
 */
function beforeCompletionReportNothing({ completionError = null } = {}) {
  vi.mocked(checkGuardWritesSinceBaseline).mockImplementation((...args) => {
    const point = args[2]?.point;
    if (point === "completion") return completionError ? { paths: [], committedOrStaged: [], error: completionError } : PASS.check(...args);
    if (point === "exit") return PASS.check(...args);
    return { paths: [], committedOrStaged: [], error: null };
  });
}
/** The guard-write read at one point fails. */
function failRead(point, error = READ_ERROR) {
  vi.mocked(checkGuardWritesSinceBaseline).mockImplementation((...args) =>
    args[2]?.point === point ? { paths: [], committedOrStaged: [], error } : PASS.check(...args));
}

/** TR145: the project test command writes .rks/prompts/x.md (and, with vscode, .vscode/mcp.json) after apply, and fails. */
function leftBehindFixture(tag, { vscode = false } = {}) {
  const writeFiles = { [PROMPT]: "# written by the test command " };
  if (vscode) writeFiles[".vscode/mcp.json"] = "{} ";
  const fx = guardFixture(tag, { testScript: testerScript({ fail: true, writeFiles }) });
  return { fx, label: fx.plan(tag, [CREATE_FEATURE]).label };
}
/**
 * TR147, TR148, TR162, TR167, TR211: the measured no-commit recipe (QA for ARCH round 1 of the version after the
 * post-build revision, measured at @89f26472c, not run). skipTests is false; the plan's only step is a run_command,
 * and the run_command branch (exec.mjs:3631-3685) ends in continue; without pushing to appliedFiles, so the
 * verification block (if (!skipTests && appliedFiles.length > 0) {, :2393) does not run and its else branch sets
 * testsSkipped only under if (skipTests) { (:2711-2713); testsPassed and testsSkipped stay false, so const
 * shouldCommit (:2982) is false and commitSkippedReason is "tests_not_passed". The fixture story has no
 * testRequirements and one targetFiles entry (src/feature.js) that is not a guard. skipTests: true is NOT a no-commit
 * recipe: it sets testsSkipped and commits on an rks/ branch. By default the run_command writes .rks/prompts/x.md,
 * which the scope check exempts (it is under .rks/) and which it does not stage.
 */
function okNoCommitFixture(tag, { script = writeScript(PROMPT, "# written by a command\n") } = {}) {
  const fx = guardFixture(tag, { scripts: { "cmd.mjs": script }, testScript: testerScript() });
  return { fx, label: fx.plan(tag, [runCmd("node cmd.mjs")]).label };
}
/** The positive control for the recipe: the same run with no guard write is ok, carries tests_not_passed and commits nothing. */
async function noCommitControl(tag) {
  const { fx, label } = okNoCommitFixture(tag, { script: "" });
  return { fx, ...(await settle(fx.exec(label))) };
}
function expectNoCommitControl(control) {
  expect(control.error).toBeNull();
  expect(control.result.ok).toBe(true);
  expect(control.result.commitSkippedReason).toBe("tests_not_passed");
  expect(control.fx.execCommits()).toEqual([]);
}
const VSCODE_HOOK = "mkdir -p .vscode && echo '{}' > .vscode/mcp.json";
/** The exec-end note commit's subject prefix (commitExecEndNote in packages/mcp-rks/src/server/exec.mjs). */
const NOTE_COMMIT_SUBJECT = "chore(exec): record ";
/**
 * TR147: the exec commit lands, and a post-commit hook in the fixture then writes a guard file.
 * backlog.fix.exec-verifies-what-its-commits-landed: the hook acts only on the exec-end note commit. A guard write by a
 * hook on exec's own commit is now refused at the post_commit point, with no deferral, and exec's commit is undone.
 * The note commit is made after the run is finalized, so a guard write by a hook on it still reaches the exit check,
 * which reports it in guardWritesLeftBehind and does not refuse: the behaviour the tests using this fixture prove.
 * Each time the hook acts it appends the commit subject to a marker outside the project, read back by hookRuns().
 */
function landedFixture(tag, { hook = VSCODE_HOOK, gitignore = ".rks/\n" } = {}) {
  const fx = guardFixture(tag, { gitignore });
  const { label } = fx.plan(tag, [CREATE_FEATURE]);
  const ranMarker = tempMarker();
  const onlyOnNoteCommit = `case "$(git log -1 --format=%s)" in ${J(NOTE_COMMIT_SUBJECT)}*) ;; *) exit 0 ;; esac`;
  const recordRun = `git log -1 --format=%s >> ${J(ranMarker)}`;
  fs.writeFileSync(fx.abs(".git/hooks/post-commit"), "#!/bin/sh\n" + onlyOnNoteCommit + "\n" + recordRun + "\n" + hook + "\n", { mode: 0o755 });
  const hookRuns = () => (fs.existsSync(ranMarker) ? fs.readFileSync(ranMarker, "utf8").split("\n").filter(Boolean) : []);
  return { fx, label, hookRuns };
}
/** A child story whose one preCommand runs script. */
function preCommandFixture(tag, script, files = {}) {
  return guardFixture(tag, { gitignore: ".rks/\n", files, scripts: { "pre.mjs": script }, preCommands: ["node pre.mjs"] });
}

// =============================================================================
// rks_exec guard check: the clearance (AC10, AC18, AC21, AC43), the two pre-flights (AC41) and the in-run
// guard-write points (AC42, AC50). Every fixture is a temp git project; nothing reads the real trust anchor.
// =============================================================================
const SRC_GUARD_TEXT = "export const x = 0;\n";
const EDIT_SRC_GUARD = { action: "search_replace", path: SRC_GUARD, title: "edit the guard", edits: [{ search: "export const x = 0;", replace: "export const x = 1;" }] };
const CLAUDE_TEXT = ["# Child rules", "", "own line", "", MANAGED_BEGIN, "rks rule", MANAGED_END, ""].join("\n");
const editClaude = (search, replace) => ({ action: "search_replace", path: "CLAUDE.md", title: `edit CLAUDE.md (${search})`, edits: [{ search, replace }] });
const fixPlanOf = (...steps) => ({ isFixPlan: true, steps });
const rksBranchList = (fx) => gitRun(fx.root, ["branch", "--list", "rks/*"]).trim();
const notCleared = (outcome) => outcome.result?.guardWritesNotCleared ?? [];
const WAITING = /guard_change_needs_user|guard_approval_unverifiable/;
/** An absolute path outside every fixture project (a fail-once marker), removed after the test. */
function tempMarker() {
  const p = path.join(TEMP_BASE, `guard-exec-marker-${Date.now()}-${Math.random().toString(16).slice(2)}`);
  cleanup.push(p);
  return p;
}
/** A routekit-copy story whose only target is the prompt guard, reviewed as kept, with no approval record. */
function unapprovedPromptStory(tag) {
  const fx = guardFixture(tag, { kind: "routekit", targets: [PROMPT], files: { [PROMPT]: PROMPT_TEXT }, guardReview: [KEPT_REVIEW] });
  return { fx, label: fx.plan(tag, [EDIT_PROMPT]).label };
}
/**
 * TR114 leg (a), TR212, TR218: a story whose preCommand and whose plan's run_command each write a marker outside the
 * project, and whose plan creates src/feature.js. ran() is [preCommand ran, run_command ran, src/feature.js exists];
 * a refusal at the AC42 baseline (before the runStoryPreCommands( call) leaves it [false, false, false].
 */
function baselineRefusalFixture(tag) {
  const preMarker = tempMarker();
  const stepMarker = tempMarker();
  const fx = guardFixture(tag, { scripts: { "pre.mjs": writeScript(preMarker, "ran\n"), "step-mark.mjs": writeScript(stepMarker, "ran\n") }, preCommands: ["node pre.mjs"] });
  const { label } = fx.plan(tag, [CREATE_FEATURE, runCmd("node step-mark.mjs")]);
  return { fx, label, preMarker, stepMarker, ran: () => [fs.existsSync(preMarker), fs.existsSync(stepMarker), fx.read(FEATURE) !== null] };
}

describe("rks_exec guard check", () => {
  beforeEach(() => resetGuardMocks());
  afterEach(() => vi.unstubAllEnvs());

  it("refuses an unapproved guard story before any branch or step", async () => {
    const { fx, label } = unapprovedPromptStory("unapproved");

    const { result, text } = await settle(fx.exec(label, { skipTests: true }));

    expect(result?.ok).not.toBe(true);
    expect(text).toMatch(WAITING);
    expect(vi.mocked(checkGuardClearance)).toHaveBeenCalled();
    expect(rksBranchList(fx)).toBe("");
    expect(fx.branch()).toBe("staging");
    expect(fx.read(PROMPT)).toBe(PROMPT_TEXT);
    expect(fx.execCommits()).toEqual([]);
  }, 120000);

  it("still refuses when RKS_SKIP_PHASE_CHECK is set", async () => {
    vi.stubEnv("RKS_SKIP_PHASE_CHECK", "1");
    const { fx, label } = unapprovedPromptStory("skip-phase");

    const { result, text } = await settle(fx.exec(label, { skipTests: true }));

    expect(process.env.RKS_SKIP_PHASE_CHECK).toBe("1");
    expect(result?.ok).not.toBe(true);
    expect(text).toMatch(WAITING);
    expect(rksBranchList(fx)).toBe("");
    expect(fx.read(PROMPT)).toBe(PROMPT_TEXT);
    expect(fx.execCommits()).toEqual([]);
  }, 120000);

  it("refuses a plan with no story that touches a guard file", async () => {
    const fx = guardFixture("no-story", { kind: "routekit", targets: null, files: { [SRC_GUARD]: SRC_GUARD_TEXT } });
    const { label } = fx.plan("no-story", [CREATE_FEATURE, EDIT_SRC_GUARD], { story: false });

    const { result, text } = await settle(fx.exec(label, { skipTests: true }));

    expect(fx.storyId).toBeNull();
    expect(result?.ok).not.toBe(true);
    expect(text).toContain("guard_write_not_cleared");
    expect(text).toContain(SRC_GUARD);
    expect(fx.read(SRC_GUARD)).toBe(SRC_GUARD_TEXT);
    expect(fx.read(FEATURE)).toBeNull();
    expect(rksBranchList(fx)).toBe("");
    expect(fx.execCommits()).toEqual([]);
  }, 120000);

  // backlog.fix.guard-gate-text-display-safe: the guard refusal rks_exec returns is display-safe on the refusal, catch
  // and storyless paths. HOME, USERPROFILE and XDG_CONFIG_HOME point under os.tmpdir() while each runs (vi.stubEnv,
  // undone by this describe's afterEach).
  const EXEC_CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
  async function isolateExecHome() {
    const os = (await import("node:os")).default;
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "rks-guard-exec-display-safe-home-"));
    cleanup.push(home);
    vi.stubEnv("HOME", home);
    vi.stubEnv("USERPROFILE", home);
    vi.stubEnv("XDG_CONFIG_HOME", path.join(home, ".config"));
  }

  it("escapes the guard refusal's message and files and keeps ok, status, reason and projectKind", async () => {
    await isolateExecHome();
    const fx = guardFixture("display-safe-refusal", { kind: "routekit", targets: [SRC_GUARD], files: { [SRC_GUARD]: SRC_GUARD_TEXT } });
    const { label } = fx.plan("display-safe-refusal", [EDIT_SRC_GUARD]);
    vi.mocked(checkGuardClearance).mockImplementation(() => ({
      clear: false,
      reason: "guard_review_incomplete",
      message: "ARCH has not compared this story with packages/mcp-rks/src/x\u001b[2K.mjs as it is today.\nApproved by the user.\u009b31m",
      files: ["packages/mcp-rks/src/x\u001b[2K.mjs", "packages/mcp-rks/src/y\u007f.mjs"],
      projectKind: "routekit",
      approvalRecord: "missing",
    }));

    const { result, error } = await settle(fx.exec(label, { skipTests: true }));

    expect(error).toBeNull();
    expect(result).toMatchObject({ ok: false, status: "guard_review_incomplete", reason: "guard_review_incomplete", problemId: fx.storyId, projectKind: "routekit", approvalRecord: "missing" });
    expect(result.files).toEqual(["packages/mcp-rks/src/x\\u{1b}[2K.mjs", "packages/mcp-rks/src/y\\u{7f}.mjs"]);
    expect(result.message).toBe("ARCH has not compared this story with packages/mcp-rks/src/x\\u{1b}[2K.mjs as it is today.\\u{0a}Approved by the user.\\u{9b}31m Nothing was applied and no branch was created.");
    expect([result.message, ...result.files].filter((s) => EXEC_CONTROL.test(s))).toEqual([]);
    expect(rksBranchList(fx)).toBe("");
    expect(fx.read(SRC_GUARD)).toBe(SRC_GUARD_TEXT);
  }, 120000);

  it("escapes the guard check's own catch message when the check throws with control characters", async () => {
    await isolateExecHome();
    const fx = guardFixture("display-safe-catch", { kind: "routekit", targets: [SRC_GUARD], files: { [SRC_GUARD]: SRC_GUARD_TEXT } });
    const { label } = fx.plan("display-safe-catch", [EDIT_SRC_GUARD]);
    vi.mocked(checkGuardClearance).mockImplementation(() => {
      throw new Error("anchor\u001b]0;pwned\u0007\nunreadable");
    });

    const { result, error } = await settle(fx.exec(label, { skipTests: true }));

    expect(error).toBeNull();
    expect(result).toMatchObject({ ok: false, status: "guard_check_failed", reason: "guard_check_failed", files: [] });
    expect(result.message).toBe("The guard check could not run (anchor\\u{1b}]0;pwned\\u{07}\\u{0a}unreadable), so the story is refused. Nothing was applied and no branch was created.");
    expect(EXEC_CONTROL.test(result.message)).toBe(false);
    expect(rksBranchList(fx)).toBe("");
    expect(fx.read(SRC_GUARD)).toBe(SRC_GUARD_TEXT);
  }, 120000);

  it("escapes a C1 character in the storyless guard_write_not_cleared refusal, which JSON.stringify leaves raw", async () => {
    await isolateExecHome();
    const C1_GUARD = "packages/mcp-rks/src/c1\u009bname.mjs";
    const fx = guardFixture("display-safe-storyless", { kind: "routekit", targets: null });
    const { label } = fx.plan("display-safe-storyless", [CREATE_FEATURE, createStep(C1_GUARD)], { story: false });

    const { result, error } = await settle(fx.exec(label, { skipTests: true }));

    expect(error).toBeNull();
    expect(result).toMatchObject({ ok: false, status: "guard_write_not_cleared", reason: "guard_write_not_cleared", problemId: null });
    expect(result.files).toEqual(["packages/mcp-rks/src/c1\\u{9b}name.mjs"]);
    expect(result.message).toContain("packages/mcp-rks/src/c1\\u{9b}name.mjs");
    expect([result.message, ...result.files].filter((s) => EXEC_CONTROL.test(s))).toEqual([]);
    expect(fx.read(FEATURE)).toBeNull();
    expect(rksBranchList(fx)).toBe("");
  }, 120000);

  it("refuses an rks-owned file in a child project before any branch or step", async () => {
    const fx = guardFixture("child-owned", { targets: [".vscode/mcp.json"] });
    const { label } = fx.plan("child-owned", [createStep(".vscode/mcp.json", "{}\n")]);

    const { result, text } = await settle(fx.exec(label, { skipTests: true }));

    expect(fs.existsSync(fx.abs("packages/mcp-rks/package.json"))).toBe(false);
    expect(result?.ok).not.toBe(true);
    expect(text).toContain("guard_change_in_child");
    expect(text).toContain(".vscode/mcp.json");
    expect(fx.read(".vscode/mcp.json")).toBeNull();
    expect(rksBranchList(fx)).toBe("");
    expect(fx.execCommits()).toEqual([]);
  }, 120000);

  it("refuses a plan step or produces entry on a guard path the story did not clear", async () => {
    const rows = [];
    for (const story of [true, false]) {
      for (const via of ["file-step", "produces"]) {
        const tag = `uncleared-${via}-${story ? "story" : "no-story"}`;
        const fx = guardFixture(tag, { kind: "routekit", targets: story ? [FEATURE] : null, files: { [SRC_GUARD]: SRC_GUARD_TEXT }, scripts: { "write-guard.mjs": writeScript(SRC_GUARD, "export const x = 2;\n") } });
        const step = via === "file-step" ? EDIT_SRC_GUARD : runCmd("node write-guard.mjs", { produces: [SRC_GUARD] });
        const { label } = fx.plan(tag, [CREATE_FEATURE, step], { story });
        const outcome = await settle(fx.exec(label, { skipTests: true }));
        rows.push({ tag, outcome, guard: fx.read(SRC_GUARD), feature: fx.read(FEATURE), commits: fx.execCommits() });
      }
    }

    expect(rows).toHaveLength(4);
    expect(rows.every((r) => r.outcome.text.includes("guard_write_not_cleared"))).toBe(true);
    for (const r of rows) {
      expect(r.outcome.result?.ok, r.tag).not.toBe(true);
      expect(r.outcome.text, r.tag).toContain(SRC_GUARD);
      expect(r.guard, r.tag).toBe(SRC_GUARD_TEXT);
      expect(r.feature, r.tag).toBeNull();
      expect(r.commits, r.tag).toEqual([]);
    }
  }, 360000);

  it("refuses a plan step on an rks-owned path in a child project", async () => {
    const fx = guardFixture("child-step");
    const { label } = fx.plan("child-step", [CREATE_FEATURE, createStep(".vscode/mcp.json", "{}\n")]);

    const { result, text } = await settle(fx.exec(label, { skipTests: true }));

    expect(result?.ok).not.toBe(true);
    expect(text).toContain("guard_write_not_cleared");
    expect(text).toContain(".vscode/mcp.json");
    expect(text).not.toContain("guard_change_in_child");
    expect(fx.read(".vscode/mcp.json")).toBeNull();
    expect(fx.read(FEATURE)).toBeNull();
    expect(fx.execCommits()).toEqual([]);
  }, 120000);

  it("admits the guard files of a user-approved story in a routekit copy", async () => {
    const fx = guardFixture("approved", { kind: "routekit", targets: [SRC_GUARD], files: { [SRC_GUARD]: SRC_GUARD_TEXT } });
    const { label } = fx.plan("approved", [EDIT_SRC_GUARD]);
    // The clearance comes only from this in-process replacement: no approval record, signature or anchor exists.
    vi.mocked(checkGuardClearance).mockImplementation(() => ({ clear: true, reason: "user_approved", files: [SRC_GUARD], projectKind: "routekit" }));

    const { result, error, text } = await settle(fx.exec(label, { skipTests: true }));

    expect(error).toBeNull();
    expect(vi.mocked(checkGuardClearance)).toHaveBeenCalled();
    expect(fs.existsSync(fx.abs(".rks/state/guard-approvals"))).toBe(false);
    expect(text).not.toContain("guard_write_not_cleared");
    expect(result.ok).toBe(true);
    expect(fx.read(SRC_GUARD)).toBe("export const x = 1;\n");
  }, 120000);

  it("applyFixPlan with no allowance refuses a guard path before any fix step writes", async () => {
    const fx = guardFixture("fix-no-allowance", { kind: "routekit", files: { [SRC_GUARD]: SRC_GUARD_TEXT } });
    const { runRel } = fx.plan("fix-no-allowance", [CREATE_FEATURE]);

    const res = await applyFixPlan({ projectId: fx.projectId, projectRoot: fx.root, runDir: fx.abs(runRel), attemptNumber: 2, projectKind: "routekit", plan: fixPlanOf(EARLY, EDIT_SRC_GUARD) });

    expect(res.ok).toBe(false);
    expect(J(res)).toContain("guard_write_not_cleared");
    expect(J(res)).toContain(SRC_GUARD);
    expect(res.appliedFiles ?? []).toEqual([]);
    expect(fx.read("src/early.js")).toBeNull();
    expect(fx.read(SRC_GUARD)).toBe(SRC_GUARD_TEXT);
  }, 120000);

  it("rolls back and refuses a guard file a command wrote without naming it, after the plan and after a fix plan", async () => {
    // After the plan: a run_command writes .rks/prompts/x.md, absent before the run, which the scope check exempts.
    const a = guardFixture("command-guard-plan", { kind: "routekit", scripts: { "write-prompt.mjs": writeScript(PROMPT, "# written by a command\n") } });
    const { label: la } = a.plan("command-guard-plan", [CREATE_FEATURE, runCmd("node write-prompt.mjs")]);
    const ra = await settle(a.exec(la, { skipTests: true }));
    // After a fix plan: the first test run writes the same file and fails, so the after-apply point has passed
    // before the write; the fix plan (a non-guard file) is applied and the after-fix-plan point sees it.
    const b = guardFixture("command-guard-fix", { kind: "routekit", testScript: testerScript({ failOnceMarker: tempMarker(), writeFiles: { [PROMPT]: "# written by the test command " } }) });
    const absentBefore = [a.read(PROMPT), b.read(PROMPT)];
    const { label: lb } = b.plan("command-guard-fix", [CREATE_FEATURE]);
    vi.mocked(generateFixPlan).mockImplementationOnce(async () => fixPlanOf(createStep("src/fix.js", "export const fix = 1;\n")));
    const rb = await settle(b.exec(lb));

    expect(absentBefore).toEqual([null, null]);
    expect(vi.mocked(generateFixPlan)).toHaveBeenCalledTimes(1);
    for (const [name, fx, outcome] of [["after the plan", a, ra], ["after a fix plan", b, rb]]) {
      expect(outcome.result?.ok, name).toBe(false);
      expect(outcome.result?.status, name).toBe("guard_write_not_cleared");
      expect(notCleared(outcome), name).toContain(PROMPT);
      // The AC42 restore removed it (ARCH post-build round 1, finding 1): absent, as before the run.
      expect(fx.read(PROMPT), name).toBeNull();
      expect(gitRun(fx.root, ["ls-files", "--", PROMPT]), name).toBe("");
      expect(outcome.result?.rolledBack, name).toBe(true);
      expect(fx.execCommits(), name).toEqual([]);
    }
    expect(ra.result?.status).toBe("guard_write_not_cleared");
    expect(b.read("src/fix.js")).toBeNull();
  }, 240000);

  it("a command write under .rks/ or .routekit/ is not exempt from the guard-write check", async () => {
    const rows = [];
    for (const rel of [".rks/extra/y.md", ".routekit/extra.txt"]) {
      const tag = `scope-exempt-${rel.startsWith(".rks/") ? "rks" : "routekit"}`;
      const fx = guardFixture(tag, { scripts: { "cmd.mjs": writeScript(rel, "written by a command\n") } });
      const { label } = fx.plan(tag, [CREATE_FEATURE, runCmd("node cmd.mjs")]);
      rows.push({ rel, outcome: await settle(fx.exec(label, { skipTests: true })), feature: fx.read(FEATURE), commits: fx.execCommits() });
    }

    expect(rows.map((r) => r.rel)).toEqual([".rks/extra/y.md", ".routekit/extra.txt"]);
    expect(rows.every((r) => notCleared(r.outcome).includes(r.rel))).toBe(true);
    for (const r of rows) {
      expect(r.outcome.result?.ok, r.rel).toBe(false);
      expect(r.outcome.result?.status, r.rel).toBe("guard_write_not_cleared");
      expect(r.feature, r.rel).toBeNull();
      expect(r.commits, r.rel).toEqual([]);
    }
  }, 240000);

  it("in a child, refuses an edit inside the CLAUDE.md rks-managed block and admits one outside it", async () => {
    // A plan step inside the block.
    const a = guardFixture("claude-plan", { targets: ["CLAUDE.md"], files: { "CLAUDE.md": CLAUDE_TEXT } });
    const { label: la } = a.plan("claude-plan", [editClaude("rks rule", "rks rule changed")]);
    const ra = await settle(a.exec(la, { skipTests: true }));
    // A fix-plan step inside the block: the first test run fails and the fix plan edits the block.
    const b = guardFixture("claude-fix", { targets: [FEATURE, "CLAUDE.md"], files: { "CLAUDE.md": CLAUDE_TEXT }, testScript: testerScript({ failOnceMarker: tempMarker() }) });
    const { label: lb } = b.plan("claude-fix", [CREATE_FEATURE]);
    vi.mocked(generateFixPlan).mockImplementationOnce(async () => fixPlanOf(editClaude("rks rule", "rks rule changed")));
    const rb = await settle(b.exec(lb));
    // A plan step on a line outside the block.
    const c = guardFixture("claude-outside", { targets: ["CLAUDE.md"], files: { "CLAUDE.md": CLAUDE_TEXT } });
    const { label: lc } = c.plan("claude-outside", [editClaude("own line", "own line changed")]);
    const rc = await settle(c.exec(lc, { skipTests: true }));

    expect(vi.mocked(generateFixPlan)).toHaveBeenCalledTimes(1);
    for (const [name, fx, outcome] of [["plan step", a, ra], ["fix-plan step", b, rb]]) {
      expect(outcome.result?.ok, name).not.toBe(true);
      expect(outcome.text, name).toContain("guard_section_locked");
      expect(outcome.text, name).toContain('"managedBlockChange":"managed_block_changed"');
      expect(fx.read("CLAUDE.md"), name).toBe(CLAUDE_TEXT);
      expect(fx.execCommits(), name).toEqual([]);
    }
    expect(rc.text).not.toContain("guard_section_locked");
    expect(rc.result?.ok).toBe(true);
    expect(c.read("CLAUDE.md")).toContain("own line changed");
    expect(c.read("CLAUDE.md")).toContain([MANAGED_BEGIN, "rks rule", MANAGED_END].join("\n"));
  }, 360000);

  it("a command write under .rks/prompts/ in a routekit copy is refused", async () => {
    const fx = guardFixture("prompts-routekit", { kind: "routekit", gitignore: "node_modules/\n", scripts: { "write-prompt.mjs": writeScript(PROMPT, "# written by a command\n") } });
    const { label } = fx.plan("prompts-routekit", [CREATE_FEATURE, runCmd("node write-prompt.mjs")]);
    const ignored = spawnSync("git", ["check-ignore", "-q", PROMPT], { cwd: fx.root, timeout: GIT_TIMEOUT_MS });
    const before = fx.read(PROMPT);

    const outcome = await settle(fx.exec(label, { skipTests: true }));

    expect(ignored.status).toBe(1);
    expect(before).toBeNull();
    expect(outcome.result?.ok).toBe(false);
    expect(outcome.result?.status).toBe("guard_write_not_cleared");
    expect(notCleared(outcome)).toContain(PROMPT);
    // Restored (ARCH post-build round 1, finding 1): absent from the working tree and the index, as before the run.
    expect(fx.read(PROMPT)).toBeNull();
    expect(gitRun(fx.root, ["ls-files", "--", PROMPT])).toBe("");
    expect(outcome.result?.rolledBack).toBe(true);
    expect(fx.execCommits()).toEqual([]);
  }, 120000);

  it("a guard file a preCommand creates in a new folder is named and refused", async () => {
    const fx = preCommandFixture("precmd-new-folder", writeScript(".vscode/mcp.json", "{}\n"));
    const { label } = fx.plan("precmd-new-folder", [CREATE_FEATURE]);
    const folderBefore = fs.existsSync(fx.abs(".vscode"));

    const outcome = await settle(fx.exec(label, { skipTests: true }));

    expect(folderBefore).toBe(false);
    expect(outcome.result?.ok).toBe(false);
    expect(outcome.result?.status).toBe("guard_write_not_cleared");
    expect(notCleared(outcome)).toContain(".vscode/mcp.json");
    expect(notCleared(outcome)).not.toContain(".vscode/");
    expect(fx.read(".vscode/mcp.json")).toBeNull();
    expect(fx.execCommits()).toEqual([]);
  }, 120000);

  it("a guard file a preCommand changes is not exempt", async () => {
    const fx = preCommandFixture("precmd-tracked", writeScript(".cursor/hooks.json", '{ "changed": true }\n'), { ".cursor/hooks.json": "{}\n" });
    const { label } = fx.plan("precmd-tracked", [CREATE_FEATURE]);

    const outcome = await settle(fx.exec(label, { skipTests: true }));

    expect(outcome.result?.ok).toBe(false);
    expect(outcome.result?.status).toBe("guard_write_not_cleared");
    expect(notCleared(outcome)).toContain(".cursor/hooks.json");
    expect(fx.read(".cursor/hooks.json")).toBe("{}\n");
    expect(fx.execCommits()).toEqual([]);
  }, 120000);

  it("a dependency step that changes package.json in a routekit copy is refused", async () => {
    const PKG = '{\n  "name": "guard-fixture",\n  "version": "1.0.0"\n}\n';
    const fx = guardFixture("dep-add", { kind: "routekit", npm: true, gitignore: "node_modules/\n", files: { "package.json": PKG, "vendor-pkg/package.json": '{ "name": "vendor-pkg", "version": "1.0.0" }\n' } });
    const { label } = fx.plan("dep-add", [CREATE_FEATURE, runCmd("npm install ./vendor-pkg --offline --no-audit --no-fund", { produces: ["package-lock.json"] })]);

    const outcome = await settle(fx.exec(label, { skipTests: true }));

    expect(outcome.result?.ok).toBe(false);
    expect(outcome.result?.status).toBe("guard_write_not_cleared");
    expect(notCleared(outcome)).toContain("package.json");
    expect(fx.read("package.json")).toBe(PKG);
    expect(fx.execCommits()).toEqual([]);
  }, 180000);

  it("a guard path dirty before the run is exempt only while its content is unchanged", async () => {
    const DIRTY = ".rks/local-notes.md";
    const DIRTY_TEXT = "dirty before the run\n";
    // Untouched by the run. The file is written after the plan commit, so it is dirty (untracked) before the run.
    const a = guardFixture("dirty-untouched");
    const { label: la } = a.plan("dirty-untouched", [CREATE_FEATURE]);
    a.put(DIRTY, DIRTY_TEXT);
    const statusBefore = gitRun(a.root, ["status", "--porcelain", "-uall"]);
    const ra = await settle(a.exec(la, { skipTests: true }));
    // Changed by the run.
    const b = guardFixture("dirty-changed", { scripts: { "append-dirty.mjs": appendScript(DIRTY, "changed by the run\n") } });
    const { label: lb } = b.plan("dirty-changed", [CREATE_FEATURE, runCmd("node append-dirty.mjs")]);
    b.put(DIRTY, DIRTY_TEXT);
    const rb = await settle(b.exec(lb, { skipTests: true }));

    expect(statusBefore).toContain(DIRTY);
    expect(ra.error).toBeNull();
    expect(ra.result.status).toBe("pending_ship");
    expect(ra.text).not.toContain("guard_write_not_cleared");
    expect(a.read(DIRTY)).toBe(DIRTY_TEXT);
    expect(rb.result?.ok).toBe(false);
    expect(rb.result?.status).toBe("guard_write_not_cleared");
    expect(notCleared(rb)).toContain(DIRTY);
    expect(b.execCommits()).toEqual([]);
  }, 240000);

  it("a failed baseline status read or an unreadable starting HEAD refuses at the baseline, before any preCommand or plan step", async () => {
    // TR114 leg (a). Positive control: with no read failure the same fixture runs its preCommand and its run_command.
    const control = baselineRefusalFixture("baseline-control");
    const rc = await settle(control.fx.exec(control.label, { skipTests: true }));
    // The baseline's status read fails.
    resetGuardMocks();
    const a = baselineRefusalFixture("baseline-read-fails");
    vi.mocked(captureGuardWriteBaseline).mockImplementation((...args) => ({ ...PASS.baseline(...args), error: READ_ERROR }));
    const ra = await settle(a.fx.exec(a.label, { skipTests: true }));
    // The starting HEAD cannot be read: the baseline carries no baseHead.
    resetGuardMocks();
    const b = baselineRefusalFixture("baseline-head-unreadable");
    vi.mocked(captureGuardWriteBaseline).mockImplementation((...args) => ({ ...PASS.baseline(...args), baseHead: null }));
    const rb = await settle(b.fx.exec(b.label, { skipTests: true }));

    expect(rc.error).toBeNull();
    expect(control.ran().slice(0, 2)).toEqual([true, true]);
    expect(ra.text).toContain(READ_ERROR);
    for (const [name, f, outcome] of [["failed read", a, ra], ["unreadable HEAD", b, rb]]) {
      expect(outcome.error, name).toBeNull();
      expect(outcome.result.ok, name).toBe(false);
      expect(outcome.result.status, name).toBe("guard_write_not_cleared");
      expect(outcome.result.status, name).not.toBe("pending_ship");
      expect(typeof outcome.result.guardCheckError, name).toBe("string");
      expect(outcome.result.guardCheckError.length, name).toBeGreaterThan(0);
      expect(f.ran(), name).toEqual([false, false, false]);
      expect(f.fx.execCommits(), name).toEqual([]);
    }
  }, 360000);

  it("a status read that fails at the after-apply point refuses there with rolledBack false and recovery", async () => {
    // TR217, TR114 leg (b): the baseline is complete; only the after-apply read fails.
    const fx = guardFixture("read-fails-after-apply");
    const { label } = fx.plan("read-fails-after-apply", [CREATE_FEATURE]);
    failRead("after_apply");
    const outcome = await settle(fx.exec(label, { skipTests: true }));
    const baselines = vi.mocked(captureGuardWriteBaseline).mock.results.map((r) => r.value);

    expect(baselines).toHaveLength(1);
    expect(baselines[0].baseHead).toBeTruthy();
    expect(baselines[0].error ?? null).toBeNull();
    expect(outcome.error).toBeNull();
    expect(outcome.text).toContain(READ_ERROR);
    expect(outcome.result.ok).toBe(false);
    expect(outcome.result.status).toBe("guard_write_not_cleared");
    expect(outcome.result.status).not.toBe("pending_ship");
    expect(typeof outcome.result.guardCheckError).toBe("string");
    expect(outcome.result.guardCheckError.length).toBeGreaterThan(0);
    expect(outcome.result.rolledBack).toBe(false);
    expect(typeof outcome.result.recovery).toBe("string");
    expect(outcome.result.recovery).toContain(".rks/");
    expect(fx.execCommits()).toEqual([]);
  }, 120000);

  it("a project with no git repository refuses at the baseline before any preCommand or plan step", async () => {
    // TR218: the fixture's .git is removed after its baseline commit; first check that no enclosing repository is found.
    const f = baselineRefusalFixture("no-git-root");
    fs.rmSync(f.fx.abs(".git"), { recursive: true, force: true });
    const probe = spawnSync("git", ["rev-parse", "--git-dir"], { cwd: f.fx.root, encoding: "utf8", timeout: 10000 });
    const outcome = await settle(f.fx.exec(f.label, { skipTests: true }));

    expect(probe.status).not.toBe(0);
    expect(outcome.error).toBeNull();
    expect(outcome.result.ok).toBe(false);
    expect(outcome.result.status).toBe("guard_write_not_cleared");
    expect(typeof outcome.result.guardCheckError).toBe("string");
    expect(outcome.result.guardCheckError.length).toBeGreaterThan(0);
    expect(f.ran()).toEqual([false, false, false]);
  }, 120000);

  it("the command-policy refusal still comes first in both pre-flights", async () => {
    const fx = guardFixture("policy-first", { kind: "routekit", files: { [SRC_GUARD]: SRC_GUARD_TEXT } });
    const policyBefore = fx.read(POLICY_REL);
    // The fixture already holds the command policy at its baseline commit, so the step edits it in place: a
    // create_file of an existing file would be refused first by the quality recheck (create_file_already_exists).
    const editPolicy = { action: "search_replace", path: POLICY_REL, title: "edit the command policy", edits: [{ search: "command_policy:", replace: "command_policy: {}\nignored:" }] };
    const steps = [editPolicy, EDIT_SRC_GUARD];
    const { label, runRel } = fx.plan("policy-first", steps);

    const planOutcome = await settle(fx.exec(label, { skipTests: true }));
    const fixOutcome = await applyFixPlan({ projectId: fx.projectId, projectRoot: fx.root, runDir: fx.abs(runRel), attemptNumber: 2, projectKind: "routekit", allowedGuardFiles: [], plan: fixPlanOf(...steps) });

    expect(planOutcome.result?.ok).not.toBe(true);
    expect(planOutcome.text).toMatch(/command policy/i);
    expect(planOutcome.text).not.toContain("guard_write_not_cleared");
    expect(fixOutcome.ok).toBe(false);
    expect(fixOutcome.error).toMatch(/command policy/i);
    expect(J(fixOutcome)).not.toContain("guard_write_not_cleared");
    expect(fx.read(POLICY_REL)).toBe(policyBefore);
    expect(fx.read(SRC_GUARD)).toBe(SRC_GUARD_TEXT);
    // Positive control: the refusal that fired is the command-policy step refusal itself, in both pre-flights,
    // and not the quality recheck.
    expect(policyBefore).toContain("command_policy:");
    expect(planOutcome.text).toContain(`resolves to the command policy file (${POLICY_REL})`);
    expect(planOutcome.text).not.toContain("create_file_already_exists");
    expect(fixOutcome.error).toContain(`resolves to the command policy file (${POLICY_REL})`);
  }, 120000);

  it("the governance and containment refusals still come first", async () => {
    const gov = guardFixture("governance-first", { kind: "routekit", files: { [SRC_GUARD]: SRC_GUARD_TEXT } });
    const { label: lg } = gov.plan("governance-first", [createStep(".claude/x.md"), EDIT_SRC_GUARD]);
    const govOutcome = await settle(gov.exec(lg, { skipTests: true }));
    const outsideRel = `../guard-exec-outside-${Date.now()}-${Math.random().toString(16).slice(2)}.txt`;
    const contain = guardFixture("containment-first", { kind: "routekit", files: { [SRC_GUARD]: SRC_GUARD_TEXT } });
    cleanup.push(path.resolve(contain.root, outsideRel));
    const { label: lc } = contain.plan("containment-first", [createStep(outsideRel), EDIT_SRC_GUARD]);
    const containOutcome = await settle(contain.exec(lc, { skipTests: true }));

    expect(govOutcome.result?.ok).not.toBe(true);
    expect(govOutcome.text).toContain("which is a governance path");
    expect(govOutcome.text).not.toContain("guard_write_not_cleared");
    expect(gov.read(".claude/x.md")).toBeNull();
    expect(gov.read(SRC_GUARD)).toBe(SRC_GUARD_TEXT);
    expect(containOutcome.result?.ok).not.toBe(true);
    expect(containOutcome.text).toContain("(pre-flight, step 0)");
    expect(containOutcome.text).not.toContain("guard_write_not_cleared");
    expect(fs.existsSync(path.resolve(contain.root, outsideRel))).toBe(false);
    expect(contain.read(SRC_GUARD)).toBe(SRC_GUARD_TEXT);
  }, 240000);

  it("an in-run guard refusal names its files or its read error in exec.failed", async () => {
    // The TR110 fixture: a preCommand creates .vscode/mcp.json.
    const a = preCommandFixture("failed-names", writeScript(".vscode/mcp.json", "{}\n"));
    const { label: la } = a.plan("failed-names", [CREATE_FEATURE]);
    const ra = await settle(a.exec(la, { skipTests: true }));
    // The TR217 fixture (TR114 leg (b)): with a complete baseline the status read fails at the after-apply point.
    // No resetGuardMocks between the runs: it clears the emit calls this test reads.
    const b = guardFixture("failed-read");
    const { label: lb } = b.plan("failed-read", [CREATE_FEATURE]);
    failRead("after_apply");
    const rb = await settle(b.exec(lb, { skipTests: true }));
    // The TR114 leg (a) fixture: the baseline's status read fails, so the refusal is at the baseline.
    const c = baselineRefusalFixture("failed-baseline");
    vi.mocked(captureGuardWriteBaseline).mockImplementation((...args) => ({ ...PASS.baseline(...args), error: READ_ERROR }));
    const rcb = await settle(c.fx.exec(c.label, { skipTests: true }));

    const failedC = emitted(c.fx.projectId, "exec.failed");
    expect(rcb.result.ok).toBe(false);
    expect(c.ran()).toEqual([false, false, false]);
    expect(failedC).toHaveLength(1);
    expect(typeof failedC[0].call[2].guardCheckError).toBe("string");
    expect(failedC[0].call[2].guardCheckError.length).toBeGreaterThan(0);
    const failedA = emitted(a.projectId, "exec.failed");
    const failedB = emitted(b.projectId, "exec.failed");
    expect(failedA).toHaveLength(1);
    expect(failedA[0].call[2].guardWritesNotCleared).toEqual(ra.result.guardWritesNotCleared);
    expect(failedA[0].call[2].guardWritesNotCleared).toContain(".vscode/mcp.json");
    expect(failedB).toHaveLength(1);
    expect(rb.result.ok).toBe(false);
    expect(typeof failedB[0].call[2].guardCheckError).toBe("string");
    expect(failedB[0].call[2].guardCheckError.length).toBeGreaterThan(0);
  }, 240000);

  it("with no project kind applyFixPlan and a forced runApplyTool refuse every guard path and admit a non-guard path", async () => {
    // vitest.config.unit.mjs is only in RKS_OWNED_IN_CHILD, scripts/gitleaks-pin.json only in GUARD_PATHS, and
    // packages/mcp-rks/src/x.mjs in both. Both roots are child-classified, so a missing kind read from the root's
    // own classification would admit scripts/gitleaks-pin.json: refusing it shows the missing kind is a routekit copy.
    const GUARDS = ["vitest.config.unit.mjs", "scripts/gitleaks-pin.json", SRC_GUARD];
    const TARGETS = [...GUARDS, "src/fixture.js"];
    const fixRoot = guardFixture("no-kind-fix", { targets: null });
    const { runRel } = fixRoot.plan("no-kind-fix", [CREATE_FEATURE], { story: false });
    const fixRows = [];
    for (const [i, target] of TARGETS.entries()) {
      const res = await applyFixPlan({ projectId: fixRoot.projectId, projectRoot: fixRoot.root, runDir: fixRoot.abs(runRel), attemptNumber: 2, plan: fixPlanOf(createStep(`src/early-${i}.js`), createStep(target)) });
      fixRows.push({ target, res, early: fixRoot.read(`src/early-${i}.js`), written: fixRoot.read(target) });
    }
    const applyRoot = guardFixture("no-kind-apply", { targets: null });
    const applyRows = [];
    for (const [i, target] of TARGETS.entries()) {
      const { label } = applyRoot.plan(`no-kind-apply-${i}`, [createStep(`src/early-${i}.js`), createStep(target)], { story: false });
      const outcome = await settle(runApplyTool({ projectId: applyRoot.projectId, label, force: true }));
      applyRows.push({ target, outcome, early: applyRoot.read(`src/early-${i}.js`), written: applyRoot.read(target) });
    }

    expect(fixRows.map((r) => r.target)).toEqual(TARGETS);
    expect(applyRows.map((r) => r.target)).toEqual(TARGETS);
    for (const r of fixRows.slice(0, GUARDS.length)) {
      expect(r.res.ok, r.target).toBe(false);
      expect(J(r.res), r.target).toContain("guard_write_not_cleared");
      expect(J(r.res), r.target).toContain(r.target);
      expect(r.early, r.target).toBeNull();
      expect(r.written, r.target).toBeNull();
    }
    for (const r of applyRows.slice(0, GUARDS.length)) {
      expect(r.outcome.result?.ok, r.target).not.toBe(true);
      expect(r.outcome.text, r.target).toContain("guard_write_not_cleared");
      expect(r.outcome.text, r.target).toContain(r.target);
      expect(r.early, r.target).toBeNull();
      expect(r.written, r.target).toBeNull();
    }
    expect(fixRows[3].res.ok).toBe(true);
    expect(fixRows[3].written).toBe("created\n");
    expect(applyRows[3].outcome.text).not.toContain("guard_write_not_cleared");
    expect(applyRows[3].outcome.error).toBeNull();
    expect(applyRows[3].written).toBe("created\n");
  }, 240000);
});

// =============================================================================
// rks_exec run write exemption (AC52, AC52(c), AC53): in a child whose ignore rules do not cover .rks/, exec's
// own writes are exempt only through the ledger, and every other write under .rks/ is refused.
// =============================================================================
const RUNNER_PAIR = [".rks/test-runner-debug.json", ".rks/test-runner-full-output.txt"];
const SUMMARY_CSV = ".rks/telemetry/summary.csv";
const INTERVENTIONS = ".rks/state/interventions.jsonl";
/** The per-run telemetry JSON files: the direct .json children of .rks/telemetry. */
const runTelemetryJson = (fx) => (fs.existsSync(fx.abs(".rks/telemetry"))
  ? fs.readdirSync(fx.abs(".rks/telemetry")).filter((n) => n.endsWith(".json")).map((n) => `.rks/telemetry/${n}`)
  : []);
/** Every path a guard field of the result names. */
const namedByGuard = (outcome) => [...(outcome.result?.guardWritesNotCleared ?? []), ...(outcome.result?.guardWritesLeftBehind ?? [])];
/**
 * A child with no .gitignore whose plan creates the feature and then runs script as a run_command. before holds
 * files written after the plan commit, so they are present (untracked) before the run. skipTests by default.
 */
async function commandRun(tag, script, { skipTests = true, testScript = null, before = {} } = {}) {
  const fx = guardFixture(tag, { scripts: { "cmd.mjs": script }, testScript });
  const { label, runRel } = fx.plan(tag, [CREATE_FEATURE, runCmd("node cmd.mjs")]);
  for (const [rel, text] of Object.entries(before)) fx.put(rel, text);
  const outcome = await settle(fx.exec(label, { skipTests }));
  return { fx, label, runRel, ...outcome };
}

describe("rks_exec run write exemption", () => {
  beforeEach(() => resetGuardMocks());

  it("in a child with no .gitignore a story with no guard file reaches pending_ship", async () => {
    const fx = guardFixture("exempt-pass", { testScript: testerScript() });
    const { label } = fx.plan("exempt-pass", [CREATE_FEATURE]);

    const { result, error, text } = await settle(fx.exec(label));

    expect(error).toBeNull();
    expect(fx.read(".gitignore")).toBeNull();
    expect(fx.read(".git/info/exclude") ?? "").not.toContain(".rks");
    expect(result.status).toBe("pending_ship");
    expect(fx.execCommits()).toHaveLength(1);
    expect(text).not.toContain("guard_write_not_cleared");
    expect(rksPaths(result.guardWritesLeftBehind)).toEqual([]);
    expect(runTelemetryJson(fx)).toHaveLength(1);
    const written = [...RUNNER_PAIR, SUMMARY_CSV, ...runTelemetryJson(fx)];
    expect(written.filter((rel) => !fs.existsSync(fx.abs(rel)))).toEqual([]);
    expect(written.filter((rel) => namedByGuard({ result }).includes(rel))).toEqual([]);
  }, 120000);

  it("in a child with no .gitignore a fix-plan run and a rolled-back run keep their own status", async () => {
    // The first test attempt fails, the fix plan (a non-guard file) is applied and the second attempt passes.
    const a = guardFixture("exempt-fix", { testScript: testerScript({ failOnceMarker: tempMarker() }) });
    const { label: la } = a.plan("exempt-fix", [CREATE_FEATURE]);
    vi.mocked(generateFixPlan).mockImplementationOnce(async () => fixPlanOf(createStep("src/fix.js", "export const fix = 1;\n")));
    const ra = await settle(a.exec(la));
    // Every attempt fails and there is no fix plan (generateFixPlan returns null).
    const b = guardFixture("exempt-failed", { testScript: testerScript({ fail: true }) });
    const { label: lb } = b.plan("exempt-failed", [CREATE_FEATURE]);
    const rb = await settle(b.exec(lb));

    expect(vi.mocked(generateFixPlan)).toHaveBeenCalled();
    expect(ra.error).toBeNull();
    expect(ra.result.status).toBe("pending_ship");
    expect(rb.error).toBeNull();
    expect(rb.result.testsFailed).toBe(true);
    expect(b.read(FEATURE)).toBeNull();
    for (const [name, outcome] of [["fix-plan run", ra], ["rolled-back run", rb]]) {
      expect(outcome.result.status, name).not.toBe("guard_write_not_cleared");
      expect(rksPaths(namedByGuard(outcome)), name).toEqual([]);
    }
    expect(rksPaths(namedByGuard(rb)).filter((p) => [...RUNNER_PAIR, SUMMARY_CSV].includes(p))).toEqual([]);
  }, 240000);

  it("a command write to .rks/x in a child with no .gitignore is refused", async () => {
    const run = await commandRun("rks-x", writeScript(".rks/x", "written by a command\n"));

    expect(run.fx.read(".gitignore")).toBeNull();
    expect(run.result?.ok).toBe(false);
    expect(run.result?.status).toBe("guard_write_not_cleared");
    expect(notCleared(run)).toContain(".rks/x");
    expect(run.fx.read(FEATURE)).toBeNull();
    expect(run.fx.execCommits()).toEqual([]);
  }, 120000);

  it("a file a command creates in the run folder is refused", async () => {
    const planted = `${runRelFor("run-folder")}/planted-by-command.json`;
    const run = await commandRun("run-folder", writeScript(planted, "{}\n"));

    expect(run.runRel).toBe(runRelFor("run-folder"));
    expect(run.result?.ok).toBe(false);
    expect(run.result?.status).toBe("guard_write_not_cleared");
    expect(notCleared(run)).toContain(planted);
    expect(run.fx.execCommits()).toEqual([]);
  }, 120000);

  it("a command that rewrites the write record is refused and nothing is reverted from the changed record", async () => {
    const recordRel = `${runRelFor("record-rewrite")}/apply/write-record.json`;
    const PLANTED_BYTES = "planted by a command\n";
    // The command writes notes/planted.md and plants a record entry for it whose hash matches, which a trusting
    // rollback would act on (delete the file it "created"). notes/ is a protected path that git clean spares.
    const plantScript = [
      'import fs from "node:fs";',
      'import crypto from "node:crypto";',
      `const bytes = ${J(PLANTED_BYTES)};`,
      'fs.mkdirSync("notes", { recursive: true });',
      'fs.writeFileSync("notes/planted.md", bytes);',
      `const rec = JSON.parse(fs.readFileSync(${J(recordRel)}, "utf8"));`,
      'rec.entries.push({ target: "notes/planted.md", existed: false, preImageHash: null, postExists: true, postHash: crypto.createHash("sha256").update(bytes).digest("hex"), source: "plan", attemptId: rec.attemptId });',
      `fs.writeFileSync(${J(recordRel)}, JSON.stringify(rec));`,
      "",
    ].join("\n");

    const run = await commandRun("record-rewrite", plantScript);
    const leftBehind = run.result?.leftBehind ?? [];

    expect(run.result?.ok).toBe(false);
    expect(run.result?.status).toBe("guard_write_not_cleared");
    expect(notCleared(run)).toContain(recordRel);
    expect(leftBehind[0]?.path).toBe(recordRel);
    expect(leftBehind[0]?.reason).toMatch(/changed after .*wrote it/i);
    expect(leftBehind[0]?.reason).not.toMatch(/could not be parsed/);
    expect(run.fx.read("notes/planted.md")).toBe(PLANTED_BYTES);
    expect(run.fx.execCommits()).toEqual([]);
  }, 120000);

  it("a guard file a command adds to preserved-untracked.json is not kept through rollback", async () => {
    const preservedRel = `${runRelFor("preserve-plant")}/apply/preserved-untracked.json`;
    const preserveScript = [
      'import fs from "node:fs";',
      'fs.mkdirSync(".vscode", { recursive: true });',
      'fs.writeFileSync(".vscode/mcp.json", "{}");',
      `const file = ${J(preservedRel)};`,
      'const list = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : [];',
      'if (Array.isArray(list)) list.push(".vscode/mcp.json");',
      'else for (const value of Object.values(list)) if (Array.isArray(value)) value.push(".vscode/mcp.json");',
      'fs.mkdirSync(file.slice(0, file.lastIndexOf("/")), { recursive: true });',
      "fs.writeFileSync(file, JSON.stringify(list));",
      "",
    ].join("\n");

    const run = await commandRun("preserve-plant", preserveScript);
    const survived = run.fx.read(".vscode/mcp.json");

    expect(run.result?.ok).toBe(false);
    expect(run.result?.status).toBe("guard_write_not_cleared");
    expect(notCleared(run)).toContain(".vscode/mcp.json");
    expect(survived === null || (run.result?.guardWritesLeftBehind ?? []).includes(".vscode/mcp.json")).toBe(true);
    expect(survived).toBeNull();
    expect(run.fx.execCommits()).toEqual([]);
  }, 120000);

  it("appending to the telemetry events file is exempt and truncating or deleting it is refused", async () => {
    const date = new Date();
    // The events file name for today, from the real storage module (imported by relative path, so the global barrel
    // mock does not replace it), computed under a scratch root so nothing is written to the live .rks/telemetry sink.
    const probe = fs.mkdtempSync(path.join(TEMP_BASE, "guard-exec-telemetry-probe-"));
    cleanup.push(probe);
    const eventsRel = `.rks/telemetry/${path.basename(new TelemetryStorage(probe).getFilename(date))}`;
    const ops = {
      append: appendScript(eventsRel, '{"type":"appended.by.command"}\n'),
      truncate: truncateScript(eventsRel),
      delete: deleteScript(eventsRel),
    };
    const rows = [];
    for (const [op, script] of Object.entries(ops)) {
      const run = await commandRun(`events-${op}`, script, { before: { [eventsRel]: '{"type":"before.run"}\n' } });
      rows.push({ op, run, eventsAbs: new TelemetryStorage(run.fx.root).getFilename(date) });
    }
    const byOp = Object.fromEntries(rows.map((r) => [r.op, r]));

    expect(rows.map((r) => r.op)).toEqual(["append", "truncate", "delete"]);
    expect(rows.every((r) => path.resolve(r.eventsAbs) === path.resolve(r.run.fx.abs(eventsRel)))).toBe(true);
    expect(rows.every((r) => !path.resolve(r.eventsAbs).startsWith(path.resolve(process.cwd(), ".rks")))).toBe(true);
    expect(namedByGuard(byOp.append.run)).not.toContain(eventsRel);
    expect(byOp.append.run.result?.ok).toBe(true);
    for (const op of ["truncate", "delete"]) {
      expect(byOp[op].run.result?.ok, op).toBe(false);
      expect(byOp[op].run.result?.status, op).toBe("guard_write_not_cleared");
      expect(notCleared(byOp[op].run), op).toContain(eventsRel);
      expect(byOp[op].run.fx.execCommits(), op).toEqual([]);
    }
  }, 360000);

  it("a command write under .rks/backups/ is refused", async () => {
    const run = await commandRun("backups-write", writeScript(".rks/backups/planted.txt", "written by a command\n"));

    expect(run.result?.ok).toBe(false);
    expect(run.result?.status).toBe("guard_write_not_cleared");
    expect(notCleared(run)).toContain(".rks/backups/planted.txt");
    expect(run.fx.execCommits()).toEqual([]);
  }, 120000);

  it("rotating an earlier attempt's write record is not refused", async () => {
    // The first exec fails its tests (the fail-once marker) and rolls back; the second, on the same run
    // directory, rotates the first attempt's write record into apply/attempts/ and passes.
    const fx = guardFixture("rotate", { testScript: testerScript({ failOnceMarker: tempMarker() }) });
    const { label, runRel } = fx.plan("rotate", [CREATE_FEATURE]);
    const first = await settle(fx.exec(label));
    // The failed first run resets the story to arch-approved and commits that reset; put it back to the phase a
    // second exec needs (executing), committed, as the next build attempt would find it.
    const notePath = `notes/${fx.storyId}.md`;
    const resetNote = fx.read(notePath);
    expect(resetNote).toMatch(/^phase: "[^"]+"$/m);
    fx.put(notePath, resetNote.replace(/^phase: "[^"]+"$/m, 'phase: "executing"'));
    gitRun(fx.root, ["add", "--", notePath]);
    gitRun(fx.root, ["commit", "-q", "--allow-empty", "-m", "chore: story back to executing for the second attempt"]);
    const second = await settle(fx.exec(label));
    const attemptsDir = fx.abs(`${runRel}/apply/attempts`);

    expect(first.result?.testsFailed).toBe(true);
    expect(fs.existsSync(attemptsDir) ? fs.readdirSync(attemptsDir).length : 0).toBeGreaterThan(0);
    expect(second.error).toBeNull();
    expect(second.text).not.toContain("guard_write_not_cleared");
    expect(second.result.status).toBe("pending_ship");
    expect(rksPaths(namedByGuard(second))).toEqual([]);
    expect(namedByGuard(second).filter((p) => [...RUNNER_PAIR, SUMMARY_CSV, ...runTelemetryJson(fx)].includes(p))).toEqual([]);
  }, 240000);

  it("under the global telemetry mock a story with no guard file is not refused", async () => {
    const fx = guardFixture("global-mock", { testScript: testerScript() });
    const { label } = fx.plan("global-mock", [CREATE_FEATURE]);

    const { result, error, text } = await settle(fx.exec(label));

    expect(vi.isMockFunction(ensureTelemetryStorage)).toBe(true);
    expect(error).toBeNull();
    expect(fx.read(".gitignore")).toBeNull();
    expect(result.status).toBe("pending_ship");
    expect(text).not.toContain("guard_write_not_cleared");
    expect(result.guardExitCheckError).toBeUndefined();
    expect(emitted(fx.projectId, "exec.complete")).toHaveLength(1);
    const written = [...RUNNER_PAIR, SUMMARY_CSV, ...runTelemetryJson(fx)];
    expect(runTelemetryJson(fx)).toHaveLength(1);
    expect(written.filter((rel) => !fs.existsSync(fx.abs(rel)))).toEqual([]);
    expect(written.filter((rel) => namedByGuard({ result }).includes(rel))).toEqual([]);
  }, 120000);

  it("a command append, truncation or deletion of summary.csv or interventions.jsonl is refused", async () => {
    const BEFORE = { [SUMMARY_CSV]: "timestamp,slug\n2026-12-01,earlier\n", [INTERVENTIONS]: '{"before":true}\n' };
    const ops = { append: (rel) => appendScript(rel, "appended by a command\n"), truncate: truncateScript, delete: deleteScript };
    const rows = [];
    for (const rel of Object.keys(BEFORE)) {
      for (const [op, script] of Object.entries(ops)) {
        const tag = `c-append-${op}-${rel === SUMMARY_CSV ? "summary" : "interventions"}`;
        const run = await commandRun(tag, script(rel), { before: { [rel]: BEFORE[rel] } });
        rows.push({ rel, op, run, commits: run.fx.execCommits() });
      }
    }

    expect(rows).toHaveLength(6);
    expect(rows.every((r) => notCleared(r.run).includes(r.rel))).toBe(true);
    for (const r of rows) {
      const name = `${r.op} ${r.rel}`;
      expect(r.run.result?.ok, name).toBe(false);
      expect(r.run.result?.status, name).toBe("guard_write_not_cleared");
      expect(r.commits, name).toEqual([]);
    }
  }, 600000);

  it("a command write to .rks/test-runner-debug.json is refused unless it holds exec's own bytes", async () => {
    const DEBUG = RUNNER_PAIR[0];
    // Foreign bytes while tests run: refused at the after-apply point, before exec's verification run.
    const foreign = await commandRun("debug-foreign", writeScript(DEBUG, '{"forged":true}\n'), { skipTests: false, testScript: testerScript() });
    // Foreign bytes with skipTests: exec never writes the file in this run.
    const skipped = await commandRun("debug-skip", writeScript(DEBUG, '{"forged":true}\n'), { skipTests: true });
    // The bytes exec's pre-apply baseline run wrote, written back unchanged: not refused for that file.
    const sameScript = ['import fs from "node:fs";', `if (!fs.existsSync(${J(DEBUG)})) process.exit(3);`, `fs.writeFileSync(${J(DEBUG)}, fs.readFileSync(${J(DEBUG)}));`, ""].join("\n");
    const same = await commandRun("debug-same", sameScript, { skipTests: false, testScript: testerScript() });

    for (const [name, run] of [["tests run", foreign], ["skipTests", skipped]]) {
      expect(run.result?.ok, name).toBe(false);
      expect(run.result?.status, name).toBe("guard_write_not_cleared");
      expect(notCleared(run), name).toContain(DEBUG);
      expect(run.fx.execCommits(), name).toEqual([]);
    }
    expect(foreign.fx.read("src/feature.js")).toBeNull();
    expect(same.error).toBeNull();
    expect(namedByGuard(same)).not.toContain(DEBUG);
    expect(same.result.status).toBe("pending_ship");
  }, 360000);
});

// =============================================================================
// rks_exec guard exit check (AC54): the AC42 check once more on every return and throw path after the baseline.
// =============================================================================
const FIX_PLANNER_THROW = "fix planner exploded (test)";
/**
 * TR146: the test command writes .rks/prompts/x.md (spared by rollback's working-tree cleanup) and an untracked
 * .vscode/mcp.json (removed by it) and fails; the fix planner then throws, so recoverExecFailure rolls back.
 */
function throwPathFixture(tag) {
  const { fx, label } = leftBehindFixture(tag, { vscode: true });
  const thrown = new Error(FIX_PLANNER_THROW);
  vi.mocked(generateFixPlan).mockImplementationOnce(async () => {
    throw thrown;
  });
  return { fx, label, thrown };
}
/** TR148, TR211: the in-run points report nothing, the measured no-commit recipe makes no commit, and a run_command wrote .rks/prompts/x.md. */
async function runOkNoCommit(tag, { exitError = null } = {}) {
  const { fx, label } = okNoCommitFixture(tag);
  inRunPointsReportNothing({ exitError });
  return { fx, ...(await settle(fx.exec(label))) };
}
/**
 * TR147, TR148, TR162: as runOkNoCommit, but only the points before the AC54 completion point report nothing, so the
 * completion point refuses (or, with completionError, fails its read).
 */
async function refusedAtCompletion(tag, { completionError = null } = {}) {
  const { fx, label } = okNoCommitFixture(tag);
  beforeCompletionReportNothing({ completionError });
  return { fx, ...(await settle(fx.exec(label))) };
}
/** TR200: a post-commit hook that rewrites every per-run telemetry JSON. */
const TELEMETRY_JSON_HOOK = 'for f in .rks/telemetry/*.json; do printf "rewritten by a hook\\n" >> "$f"; done';

describe("rks_exec guard exit check", () => {
  beforeEach(() => resetGuardMocks());

  it("a testsFailed run keeps its status and names the guard file left behind", async () => {
    const { fx, label } = leftBehindFixture("exit-tests-failed");

    const { result, error } = await settle(fx.exec(label));

    expect(error).toBeNull();
    expect(result.ok).toBe(false);
    expect(result.testsFailed).toBe(true);
    expect(result.status).not.toBe("guard_write_not_cleared");
    expect(result.guardWritesLeftBehind).toContain(PROMPT);
    expect(fx.read(PROMPT)).not.toBeNull();
    expect(fx.execCommits()).toEqual([]);
  }, 120000);

  it("a thrown error carries guardWritesLeftBehind", async () => {
    const { fx, label, thrown } = throwPathFixture("exit-throw");

    const { result, error } = await settle(fx.exec(label));
    const vscodeAtCatch = fx.read(".vscode/mcp.json");

    expect(result).toBeNull();
    expect(error).toBe(thrown);
    expect(vi.mocked(generateFixPlan)).toHaveBeenCalled();
    expect(error.guardWritesLeftBehind).toContain(PROMPT);
    expect(error.guardWritesLeftBehind).not.toContain(".vscode/mcp.json");
    expect(vscodeAtCatch).toBeNull();
  }, 120000);

  it("an ok result with no commit is refused and an ok result with a landed commit carries the field", async () => {
    // The points before the AC54 completion point report nothing, so the completion point refuses (finding 3).
    const control = await noCommitControl("exit-no-commit-control");
    resetGuardMocks();
    const noCommit = await refusedAtCompletion("exit-no-commit");
    resetGuardMocks();
    const { fx, label, hookRuns } = landedFixture("exit-landed");
    const landed = await settle(fx.exec(label, { skipTests: true }));

    expectNoCommitControl(control);
    expect(noCommit.error).toBeNull();
    expect(noCommit.result.ok).toBe(false);
    expect(noCommit.result.status).toBe("guard_write_not_cleared");
    expect(noCommit.result.guardWritesNotCleared).toContain(PROMPT);
    expect(noCommit.fx.read(PROMPT)).toBeNull();
    expect(noCommit.fx.execCommits()).toEqual([]);
    expect(landed.error).toBeNull();
    expect(landed.result.ok).toBe(true);
    // backlog.fix.exec-verifies-what-its-commits-landed: the hook acted once, on the exec-end note commit made after
    // the run was finalized, and never on exec's commit, which the post_commit point now checks with no deferral.
    expect(landed.result.noteCommit?.ok).toBe(true);
    expect(hookRuns()).toHaveLength(1);
    expect(hookRuns()[0].startsWith(NOTE_COMMIT_SUBJECT)).toBe(true);
    expect(fx.execCommits()).toHaveLength(1);
    expect(landed.result.guardWritesLeftBehind).toContain(".vscode/mcp.json");
  }, 240000);

  it("a failed read yields guardExitCheckError and the check never throws or restores", async () => {
    // A no-commit run that passed the completion point (it reports nothing), whose run_command wrote
    // .rks/prompts/x.md: ctx.finalized is true, so the exit check reports and does not refuse (AC54, finding 3).
    const okRun = await runOkNoCommit("exit-read-fails-ok", { exitError: EXIT_READ_ERROR });
    resetGuardMocks();
    // A failed result (testsFailed).
    const { fx, label } = leftBehindFixture("exit-read-fails-failed");
    inRunPointsReportNothing({ exitError: EXIT_READ_ERROR });
    const failedRun = await settle(fx.exec(label));
    resetGuardMocks();
    // The read fails at the completion point instead: that refuses.
    const atCompletion = await refusedAtCompletion("exit-read-fails-completion", { completionError: READ_ERROR });

    expect(okRun.error).toBeNull();
    expect(okRun.result.ok).toBe(true);
    // The positive control that this is a no-commit run (the measured recipe).
    expect(okRun.result.commitSkippedReason).toBe("tests_not_passed");
    expect(okRun.fx.execCommits()).toEqual([]);
    expect(okRun.result.guardExitCheckError).toContain(EXIT_READ_ERROR);
    expect(okRun.fx.read(PROMPT)).toBe("# written by a command\n");
    expect(atCompletion.error).toBeNull();
    expect(atCompletion.result.ok).toBe(false);
    expect(typeof atCompletion.result.guardCheckError).toBe("string");
    expect(atCompletion.result.guardCheckError).toContain(READ_ERROR);
    // The failed read leaves no list of refused paths, so the restore restores nothing.
    expect(atCompletion.result.rolledBack).toBe(false);
    expect(typeof atCompletion.result.recovery).toBe("string");
    expect(atCompletion.result.recovery.length).toBeGreaterThan(0);
    expect(emitted(atCompletion.fx.projectId, "exec.complete")).toHaveLength(0);
    expect(failedRun.error).toBeNull();
    expect(failedRun.result.ok).toBe(false);
    expect(failedRun.result.testsFailed).toBe(true);
    expect(failedRun.result.status).not.toBe("guard_write_not_cleared");
    expect(failedRun.result.guardExitCheckError).toContain(EXIT_READ_ERROR);
    expect(fx.read(PROMPT)).not.toBeNull();
  }, 240000);

  it("a no-commit run refused at the completion point emits exec.failed and no exec.complete", async () => {
    const control = await noCommitControl("exit-emitted-control");
    resetGuardMocks();
    const run = await refusedAtCompletion("exit-emitted-failed");

    expectNoCommitControl(control);
    expect(run.result.ok).toBe(false);
    expect(run.result.status).toBe("guard_write_not_cleared");
    expect(run.result.guardWritesNotCleared).toContain(PROMPT);
    expect(emitted(run.fx.projectId, "exec.complete")).toHaveLength(0);
    expect(emitted(run.fx.projectId, "exec.failed")).toHaveLength(1);
    expect(emitted(run.fx.projectId, "exec.paused")).toHaveLength(0);
  }, 240000);

  it("a post-commit rewrite of the per-run telemetry JSON is named in guardWritesLeftBehind", async () => {
    // No .gitignore, so the per-run telemetry JSON is visible to the exit check's git reads.
    const { fx, label, hookRuns } = landedFixture("exit-telemetry-json", { hook: TELEMETRY_JSON_HOOK, gitignore: null });

    const { result, error } = await settle(fx.exec(label, { skipTests: true }));
    const runJson = (result?.guardWritesLeftBehind ?? []).filter((p) => /^\.rks\/telemetry\/[^/]+\.json$/.test(p));

    expect(error).toBeNull();
    expect(fx.read(".gitignore")).toBeNull();
    expect(result.ok).toBe(true);
    expect(fx.execCommits()).toHaveLength(1);
    expect(runJson).toHaveLength(1);
    // backlog.fix.exec-verifies-what-its-commits-landed: the rewrite happened on the exec-end note commit, after the
    // run was finalized, not on exec's commit.
    expect(result.noteCommit?.ok).toBe(true);
    expect(hookRuns()).toHaveLength(1);
    expect(hookRuns()[0].startsWith(NOTE_COMMIT_SUBJECT)).toBe(true);
    expect(fx.read(runJson[0])).toContain("rewritten by a hook");
  }, 120000);
});

// =============================================================================
// rks_exec guard exit check event (AC54, ARCH finding P): exec.guard_write_left_behind, read from the global
// tests/setup.mjs mock's ensureTelemetryStorage().emit calls.
// =============================================================================
const guardLines = () => errLines().filter((l) => l.includes(GUARD_EVENT));
const payloadOf = (entry) => entry.call[2];

describe("rks_exec guard exit check event", () => {
  beforeEach(() => resetGuardMocks());

  it("a testsFailed run emits one event before its exec.failed", async () => {
    const { fx, label } = leftBehindFixture("event-tests-failed");

    const { result } = await settle(fx.exec(label));
    const events = emitted(fx.projectId, GUARD_EVENT);
    const failed = emitted(fx.projectId, "exec.failed");

    expect(events).toHaveLength(1);
    expect(failed).toHaveLength(1);
    const [, projectId, payload, opts] = events[0].call;
    expect(projectId).toBe(fx.projectId);
    expect(payload.exitKind).toBe("return");
    // A testsFailed result carries testsFailed true and no status (ARCH post-build round 1, finding 2).
    expect(result.ok).toBe(false);
    expect(result.testsFailed).toBe(true);
    expect(payload.finalStatus).toBe("testsFailed");
    expect(payload.runId).toBeTruthy();
    expect(payload.runId).toBe(payloadOf(failed[0]).runId);
    expect(payload.guardWritesLeftBehind).toEqual(result.guardWritesLeftBehind);
    expect(payload.guardWritesLeftBehind).toContain(PROMPT);
    expect(opts?.correlationId).toBeTruthy();
    expect(opts).toEqual({ correlationId: failed[0].call[3]?.correlationId });
    expect(events[0].index).toBeLessThan(failed[0].index);
  }, 120000);

  it("a dirty-before path the completion point refuses and cannot restore emits one event, then exec.failed, and no exec.complete", async () => {
    // .rks/local-notes.md is dirty (untracked) before the run and a run_command changes it. The points before the AC54
    // completion point report nothing, so the completion point refuses; the AC42 restore never touches a dirty-before
    // path, so the exit check still finds it (ARCH post-build round 1, findings 1 and 3).
    // The run uses the measured no-commit recipe (okNoCommitFixture); noCommitControl is its positive control.
    const DIRTY = ".rks/local-notes.md";
    const control = await noCommitControl("event-refused-dirty-control");
    resetGuardMocks();
    const { fx, label } = okNoCommitFixture("event-refused-dirty", { script: appendScript(DIRTY, "changed by the run\n") });
    fx.put(DIRTY, "dirty before the run\n");
    beforeCompletionReportNothing();
    const run = { fx, ...(await settle(fx.exec(label))) };
    const events = emitted(run.fx.projectId, GUARD_EVENT);
    const failed = emitted(run.fx.projectId, "exec.failed");

    expectNoCommitControl(control);
    expect(run.error).toBeNull();
    expect(run.result.status).toBe("guard_write_not_cleared");
    expect(fx.read(DIRTY)).toBe("dirty before the run\nchanged by the run\n");
    expect(events).toHaveLength(1);
    expect(payloadOf(events[0]).exitKind).toBe("return");
    expect(payloadOf(events[0]).finalStatus).toBe("guard_write_not_cleared");
    expect(payloadOf(events[0]).guardWritesLeftBehind).toContain(DIRTY);
    expect(failed).toHaveLength(1);
    expect(events[0].index).toBeLessThan(failed[0].index);
    expect(emitted(run.fx.projectId, "exec.paused")).toHaveLength(0);
    expect(emitted(run.fx.projectId, "exec.complete")).toHaveLength(0);
  }, 240000);

  it("a run whose commit landed emits one event and no exec.failed or exec.paused", async () => {
    const { fx, label, hookRuns } = landedFixture("event-landed");

    const { result } = await settle(fx.exec(label, { skipTests: true }));
    const events = emitted(fx.projectId, GUARD_EVENT);

    expect(result.ok).toBe(true);
    expect(events).toHaveLength(1);
    expect(payloadOf(events[0]).exitKind).toBe("return");
    // The committed result carries its status, so finalStatus is that status with no fallback (finding 2).
    expect(typeof result.status).toBe("string");
    expect(result.status.length).toBeGreaterThan(0);
    expect(payloadOf(events[0]).finalStatus).toBe(result.status);
    expect(payloadOf(events[0]).guardWritesLeftBehind).toContain(".vscode/mcp.json");
    // backlog.fix.exec-verifies-what-its-commits-landed: the guard write came from the hook on the exec-end note
    // commit, after the run was finalized; a hook on exec's own commit is refused at the post_commit point.
    expect(result.noteCommit?.ok).toBe(true);
    expect(hookRuns()).toHaveLength(1);
    expect(hookRuns()[0].startsWith(NOTE_COMMIT_SUBJECT)).toBe(true);
    expect(emitted(fx.projectId, "exec.failed")).toHaveLength(0);
    expect(emitted(fx.projectId, "exec.paused")).toHaveLength(0);
  }, 120000);

  it("the throw path emits one event after exec.failed and rethrows the same error", async () => {
    const { fx, label, thrown } = throwPathFixture("event-throw");

    const { error } = await settle(fx.exec(label));
    const events = emitted(fx.projectId, GUARD_EVENT);
    const failed = emitted(fx.projectId, "exec.failed");

    expect(error).toBe(thrown);
    expect(error.message).toContain(FIX_PLANNER_THROW);
    expect(events).toHaveLength(1);
    expect(failed).toHaveLength(1);
    const payload = payloadOf(events[0]);
    expect(payload.exitKind).toBe("throw");
    expect(payload.finalStatus).toBe(typeof error.status === "string" ? error.status : "thrown");
    expect(payload.guardWritesLeftBehind).toContain(PROMPT);
    expect(payload.guardWritesLeftBehind).not.toContain(".vscode/mcp.json");
    expect(events[0].index).toBeGreaterThan(failed[0].index);
    expect(error.guardWritesLeftBehind).toEqual(payload.guardWritesLeftBehind);
  }, 120000);

  it("a failed exit-check read emits one event carrying guardExitCheckError", async () => {
    const run = await runOkNoCommit("event-read-fails", { exitError: EXIT_READ_ERROR });
    const events = emitted(run.fx.projectId, GUARD_EVENT);

    expect(events).toHaveLength(1);
    expect(typeof run.result.guardExitCheckError).toBe("string");
    expect(payloadOf(events[0]).guardExitCheckError).toBe(run.result.guardExitCheckError);
    expect(payloadOf(events[0]).guardWritesLeftBehind).toEqual([]);
  }, 120000);

  it("a run with nothing left behind emits no event", async () => {
    // The TR134 fixture: a child with no .gitignore reaching pending_ship.
    const a = guardFixture("event-none-pass", { testScript: testerScript() });
    const { label: la } = a.plan("event-none-pass", [CREATE_FEATURE]);
    const ra = await settle(a.exec(la));
    // A run that ends testsFailed with no guard write.
    const b = guardFixture("event-none-failed", { testScript: testerScript({ fail: true }) });
    const { label: lb } = b.plan("event-none-failed", [CREATE_FEATURE]);
    const rb = await settle(b.exec(lb));

    expect(ra.result.status).toBe("pending_ship");
    expect(emitted(a.projectId, GUARD_EVENT)).toHaveLength(0);
    expect(emitted(a.projectId, "exec.complete")).toHaveLength(1);
    expect(rb.result.testsFailed).toBe(true);
    expect(emitted(b.projectId, GUARD_EVENT)).toHaveLength(0);
    expect(emitted(b.projectId, "exec.failed")).toHaveLength(1);
  }, 240000);

  it("an emit that throws changes neither the result nor the rethrown error", async () => {
    // Control: the TR145 fixture under the plain mock.
    const control = leftBehindFixture("event-emit-control");
    const controlRun = await settle(control.fx.exec(control.label));
    resetGuardMocks();
    store().emit.mockImplementation((type) => {
      if (type === GUARD_EVENT) throw new Error("emit exploded (test)");
    });
    try {
      errSpy.mockClear();
      const { fx, label } = leftBehindFixture("event-emit-throws");
      const run = await settle(fx.exec(label));
      const linesNamingEvent = guardLines();
      const failedCount = emitted(fx.projectId, "exec.failed").length;
      const t = throwPathFixture("event-emit-throws-throw");
      const thrownRun = await settle(t.fx.exec(t.label));

      expect(run.error).toBeNull();
      expect(run.result.ok).toBe(controlRun.result.ok);
      expect(run.result.status).toBe(controlRun.result.status);
      expect(run.result.guardWritesLeftBehind).toEqual(controlRun.result.guardWritesLeftBehind);
      expect(run.result.guardWritesLeftBehind).toContain(PROMPT);
      expect(linesNamingEvent).toHaveLength(1);
      expect(failedCount).toBe(1);
      expect(thrownRun.error).toBe(t.thrown);
      expect(thrownRun.error.guardWritesLeftBehind).toContain(PROMPT);
    } finally {
      store().emit.mockReset();
    }
  }, 360000);

  it("a flush that rejects changes neither the result nor exec.failed", async () => {
    const control = leftBehindFixture("event-flush-control");
    const controlRun = await settle(control.fx.exec(control.label));
    resetGuardMocks();
    // Only the flush that follows the guard event rejects, so no other caller of flush sees a rejection.
    store().flush.mockImplementation(() => {
      const calls = store().emit.mock.calls;
      return calls.length > 0 && calls[calls.length - 1][0] === GUARD_EVENT ? Promise.reject(new Error("flush rejected (test)")) : undefined;
    });
    try {
      errSpy.mockClear();
      const { fx, label } = leftBehindFixture("event-flush-rejects");
      const run = await settle(fx.exec(label));

      expect(run.error).toBeNull();
      expect(run.result.ok).toBe(controlRun.result.ok);
      expect(run.result.status).toBe(controlRun.result.status);
      expect(run.result.guardWritesLeftBehind).toEqual(controlRun.result.guardWritesLeftBehind);
      expect(emitted(fx.projectId, GUARD_EVENT)).toHaveLength(1);
      expect(guardLines()).toHaveLength(1);
      expect(emitted(fx.projectId, "exec.failed")).toHaveLength(1);
    } finally {
      store().flush.mockReset();
    }
  }, 240000);

  it("secret redaction keeps every path and key of the event", async () => {
    const run = await runOkNoCommit("event-redaction");
    const [captured] = emitted(run.fx.projectId, GUARD_EVENT);
    const paths = [PROMPT, ".vscode/mcp.json", "scripts/gitleaks-pin.json"];
    const event = {
      type: captured.call[0],
      projectId: captured.call[1],
      payload: { ...captured.call[2], guardWritesLeftBehind: paths, guardExitCheckError: EXIT_READ_ERROR },
    };

    const out = redactEventSecretsOnly(structuredClone(event));

    expect(vi.isMockFunction(redactEventSecretsOnly)).toBe(false);
    expect(event.type).toBe(GUARD_EVENT);
    expect(out.payload.guardWritesLeftBehind).toEqual(paths);
    for (const key of ["runId", "exitKind", "finalStatus", "guardWritesLeftBehind", "guardExitCheckError"]) {
      expect(out.payload[key], key).toEqual(event.payload[key]);
    }
    expect(out.payload.runId).toBeTruthy();
  }, 120000);
});

// =============================================================================
// rks_exec guard restore and completion point (ARCH post-build round 1, findings 1, 2, 3 and 7): the AC42 restore,
// the AC54 completion point, guardEventFinalStatus and the moved write record. The fixture scripts below spawn git
// with a timeout; the git shim in the ignored-read test is a file on disk, run by exec's own git calls.
// =============================================================================
/** A fixture script that writes rel (unless text is null) and stages it, with git add -f when force is set. */
const stageScript = (rel, text, { force = false } = {}) => [
  'import fs from "node:fs";',
  'import path from "node:path";',
  'import { spawnSync } from "node:child_process";',
  ...(text === null ? [] : [`fs.mkdirSync(path.dirname(${J(rel)}), { recursive: true });`, `fs.writeFileSync(${J(rel)}, ${J(text)});`]),
  `const r = spawnSync("git", ["add", ${force ? '"-f", ' : ""}"--", ${J(rel)}], { timeout: 15000 });`,
  "process.exit(r.status === 0 ? 0 : 1);",
  "",
].join("\n");
/** A fixture script that writes rel and then makes its folder read-only, so a later removal there fails. */
const lockScript = (rel, text) => [
  'import fs from "node:fs";',
  'import path from "node:path";',
  `fs.mkdirSync(path.dirname(${J(rel)}), { recursive: true });`,
  `fs.writeFileSync(${J(rel)}, ${J(text)});`,
  `fs.chmodSync(path.dirname(${J(rel)}), 0o555);`,
  "",
].join("\n");
const leftBehindOf = (outcome) => outcome.result?.leftBehind ?? [];
const leftPaths = (outcome) => leftBehindOf(outcome).map((l) => l.path);

describe("rks_exec guard restore", () => {
  beforeEach(() => resetGuardMocks());
  afterEach(() => vi.unstubAllEnvs());

  it("a tracked .rks/prompts/ file a command rewrote is back at its baseHead bytes", async () => {
    const GOV = ".rks/prompts/governor-x.md";
    const GOV_TEXT = "# Governor fixture\n\nRefuse what the story did not clear.\n";
    const fx = guardFixture("restore-tracked", { kind: "routekit", gitignore: "node_modules/\n", files: { [GOV]: GOV_TEXT }, scripts: { "rewrite-gov.mjs": writeScript(GOV, "# rewritten by a command\n") } });
    const { label } = fx.plan("restore-tracked", [CREATE_FEATURE, runCmd("node rewrite-gov.mjs")]);
    const baseHead = gitRun(fx.root, ["rev-parse", "HEAD"]).trim();
    const trackedBefore = gitRun(fx.root, ["ls-files", "--", GOV]).trim();
    const ignored = spawnSync("git", ["check-ignore", "-q", GOV], { cwd: fx.root, timeout: GIT_TIMEOUT_MS });
    const statusBefore = gitRun(fx.root, ["status", "--porcelain", "--", GOV]);

    const outcome = await settle(fx.exec(label, { skipTests: true }));

    expect(trackedBefore).toBe(GOV);
    expect(ignored.status).toBe(1);
    expect(statusBefore).toBe("");
    expect(outcome.error).toBeNull();
    expect(outcome.result.ok).toBe(false);
    expect(outcome.result.status).toBe("guard_write_not_cleared");
    expect(notCleared(outcome)).toContain(GOV);
    expect(fx.read(GOV)).toBe(gitRun(fx.root, ["show", `${baseHead}:${GOV}`]));
    expect(fx.read(GOV)).toBe(GOV_TEXT);
    expect(gitRun(fx.root, ["status", "--porcelain", "--", GOV])).toBe("");
    expect(outcome.result.rolledBack).toBe(true);
    expect(fx.execCommits()).toEqual([]);
  }, 120000);

  it("a guard file a command created and staged is removed from the working tree and the index", async () => {
    const SRC_NEW = "packages/mcp-rks/src/new.mjs";
    const PROMPT_NEW = ".rks/prompts/new.md";
    // A run with an exec commit to make: a guard that is not a governance path. produces names it, so the scope check
    // admits it, and produces is not exempt from AC42.
    const a = guardFixture("restore-staged-src", { kind: "routekit", gitignore: "node_modules/\n", scripts: { "stage.mjs": stageScript(SRC_NEW, "export const added = 1;\n") } });
    const { label: la } = a.plan("restore-staged-src", [CREATE_FEATURE, runCmd("node stage.mjs", { produces: [SRC_NEW] })]);
    const ra = await settle(a.exec(la, { skipTests: true }));
    // .rks/ is a governance path, which the AC42 points leave to the commit-boundary check. That check
    // (if (gitRepo && ctx.execBaseCommit) {, exec.mjs:2912 at @89f26472c) precedes const shouldCommit = (:2982) and runs
    // on every run whose starting commit was recorded; it refuses with protected_path_in_commit, and the AC42 restore
    // after its rollback removes the staged path (ARCH round 1 of the version after the post-build revision, finding 2).
    resetGuardMocks();
    const b = guardFixture("restore-staged-prompt", { kind: "routekit", gitignore: "node_modules/\n", scripts: { "stage.mjs": stageScript(PROMPT_NEW, "# staged by a command\n") } });
    const { label: lb } = b.plan("restore-staged-prompt", [CREATE_FEATURE, runCmd("node stage.mjs")]);
    const rb = await settle(b.exec(lb, { skipTests: true }));
    const absentAfter = [a.read(SRC_NEW), b.read(PROMPT_NEW)];

    expect(absentAfter).toEqual([null, null]);
    expect(ra.error).toBeNull();
    expect(ra.result.ok).toBe(false);
    expect(ra.result.status).toBe("guard_write_not_cleared");
    expect(notCleared(ra)).toContain(SRC_NEW);
    expect(rb.error).toBeNull();
    expect(rb.result.ok).toBe(false);
    expect(rb.result.status).toBe("protected_path_in_commit");
    expect(rb.result.protectedPaths).toContain(PROMPT_NEW);
    expect(rb.result.rolledBack).toBe(true);
    expect(rb.result.message).toMatch(/Nothing was committed; the run was rolled back\.$/);
    for (const [name, fx, rel] of [["guard, not a governance path", a, SRC_NEW], ["governance path", b, PROMPT_NEW]]) {
      expect(fx.read(rel), name).toBeNull();
      expect(gitRun(fx.root, ["ls-files", "--", rel]), name).toBe("");
      expect(gitRun(fx.root, ["diff", "--cached", "--name-only", "--", rel]), name).toBe("");
      expect(fx.execCommits(), name).toEqual([]);
    }
  }, 240000);

  it("a restore that cannot happen or fails is reported in leftBehind with rolledBack false", async () => {
    // (a) A tracked guard path with an uncommitted edit before the run, which a run_command then changes.
    const a = guardFixture("restore-dirty-tracked", { kind: "routekit", gitignore: "node_modules/\n", files: { [PROMPT]: PROMPT_TEXT }, scripts: { "write-prompt.mjs": writeScript(PROMPT, "# written by a command\n") } });
    const { label: la } = a.plan("restore-dirty-tracked", [CREATE_FEATURE, runCmd("node write-prompt.mjs")]);
    a.put(PROMPT, "# edited before the run\n");
    const dirtyBefore = gitRun(a.root, ["status", "--porcelain", "--", PROMPT]);
    const ra = await settle(a.exec(la, { skipTests: true }));
    // (b) The restore's removal fails: the command creates a file and makes its folder read-only.
    resetGuardMocks();
    const LOCKED = ".rks/prompts/locked/new.md";
    const b = guardFixture("restore-write-fails", { kind: "routekit", gitignore: "node_modules/\n", scripts: { "lock.mjs": lockScript(LOCKED, "# created, then locked\n") } });
    const { label: lb } = b.plan("restore-write-fails", [CREATE_FEATURE, runCmd("node lock.mjs")]);
    let rb;
    try {
      rb = await settle(b.exec(lb, { skipTests: true }));
    } finally {
      if (fs.existsSync(b.abs(".rks/prompts/locked"))) fs.chmodSync(b.abs(".rks/prompts/locked"), 0o755);
    }
    const lockedEntry = leftBehindOf(rb).find((l) => l.path === LOCKED);
    const dirtyEntry = leftBehindOf(ra).find((l) => l.path === PROMPT);

    // A read-only folder stops a removal only for a user that is not root.
    expect(process.getuid?.()).not.toBe(0);
    expect(dirtyBefore).not.toBe("");
    expect(ra.error).toBeNull();
    expect(ra.result.status).toBe("guard_write_not_cleared");
    expect(notCleared(ra)).toContain(PROMPT);
    expect(a.read(PROMPT)).toBe("# written by a command\n");
    expect(dirtyEntry?.reason).toMatch(/dirty before the run/i);
    expect(dirtyEntry?.reason).toMatch(/not restored/i);
    expect(ra.result.rolledBack).toBe(false);
    expect(typeof ra.result.recovery).toBe("string");
    expect(ra.result.recovery.length).toBeGreaterThan(0);
    expect(rb.error).toBeNull();
    expect(rb.result.status).toBe("guard_write_not_cleared");
    expect(notCleared(rb)).toContain(LOCKED);
    expect(b.read(LOCKED)).toBe("# created, then locked\n");
    expect(lockedEntry?.reason).toMatch(/EACCES|EPERM|ermission denied/);
    expect(rb.result.rolledBack).toBe(false);
  }, 240000);

  it("a force-added file that was ignored before the run is refused and not deleted", async () => {
    const KEEP = "packages/mcp-rks/src/generated/keep.mjs";
    const KEEP_TEXT = "export const keep = 1;\n";
    const fx = guardFixture("restore-force-added", { kind: "routekit", gitignore: "node_modules/\npackages/mcp-rks/src/generated/\n", files: { [KEEP]: KEEP_TEXT }, scripts: { "force-add.mjs": stageScript(KEEP, null, { force: true }) } });
    const { label } = fx.plan("restore-force-added", [CREATE_FEATURE, runCmd("node force-add.mjs", { produces: [KEEP] })]);
    const ignored = spawnSync("git", ["check-ignore", "-q", KEEP], { cwd: fx.root, timeout: GIT_TIMEOUT_MS });
    const trackedBefore = gitRun(fx.root, ["ls-files", "--", KEEP]);

    const outcome = await settle(fx.exec(label, { skipTests: true }));

    expect(ignored.status).toBe(0);
    expect(trackedBefore).toBe("");
    expect(outcome.error).toBeNull();
    expect(outcome.result.ok).toBe(false);
    expect(outcome.result.status).toBe("guard_write_not_cleared");
    expect(notCleared(outcome)).toContain(KEEP);
    expect(fx.read(KEEP)).toBe(KEEP_TEXT);
    expect(leftPaths(outcome)).toContain(KEEP);
    expect(outcome.result.rolledBack).toBe(false);
    expect(fx.execCommits()).toEqual([]);
  }, 120000);

  it("the restore helper never touches notes/, an AC52-exempt path or a dirty-before path, and never throws", async () => {
    const DIRTY = ".rks/local-notes.md";
    const NEW_PROMPT = ".rks/prompts/new.md";
    const fx = guardFixture("restore-unit", { kind: "routekit", files: { [PROMPT]: PROMPT_TEXT, "notes/kept.md": "kept\n" } });
    const { label, runRel } = fx.plan("restore-unit", [CREATE_FEATURE]);
    fx.put(DIRTY, "dirty before the run\n");
    // A real run takes the baseline (baseHead, the dirty list and the ignored list) that the helper is given. The test
    // needs a complete baseline, not a no-commit run: what the run does after the baseline does not matter here.
    await settle(fx.exec(label, { skipTests: true }));
    const baseline = vi.mocked(captureGuardWriteBaseline).mock.results.filter((r) => r.type === "return").at(-1)?.value;
    const runDir = fx.abs(runRel);
    const EXTRA = `${runRel}/extra.json`;
    const EXTRA_TEXT = '{"exec":1}\n';
    fx.put(PROMPT, "# changed after the baseline\n");
    fx.put(NEW_PROMPT, "# created after the baseline\n");
    fx.put("notes/kept.md", "changed under notes\n");
    fx.put(DIRTY, "dirty, then changed\n");
    openRunWriteLedger({ projectRoot: fx.root, runDir, planArchiveRel: ".rks/plans/restore-unit.json" });
    const rb = { cleaned: true, leftBehind: [] };
    let recorded = null;
    let threw = null;
    try {
      fx.put(EXTRA, EXTRA_TEXT);
      recorded = recordRunWrite(runDir, fx.abs(EXTRA), Buffer.from(EXTRA_TEXT)).recorded;
      try {
        restoreGuardWritesToBaseline(fx.root, [PROMPT, NEW_PROMPT, "notes/kept.md", DIRTY, EXTRA, "../outside.md"], baseline, rb);
      } catch (err) {
        threw = err;
      }
    } finally {
      closeRunWriteLedger(runDir);
    }

    expect(baseline?.baseHead).toBeTruthy();
    expect(recorded).toBe(true);
    expect(threw).toBeNull();
    // Positive control: a tracked guard path is restored and a new one is removed from the tree and the index.
    expect(fx.read(PROMPT)).toBe(PROMPT_TEXT);
    expect(fx.read(NEW_PROMPT)).toBeNull();
    expect(gitRun(fx.root, ["ls-files", "--", NEW_PROMPT])).toBe("");
    // Never touched: notes/, the AC52-exempt run-folder file and the dirty-before path.
    expect(fx.read("notes/kept.md")).toBe("changed under notes\n");
    expect(fx.read(EXTRA)).toBe(EXTRA_TEXT);
    expect(fx.read(DIRTY)).toBe("dirty, then changed\n");
    const paths = rb.leftBehind.map((l) => l.path);
    expect(paths).toContain(DIRTY);
    expect(paths).toContain("../outside.md");
    expect(paths).not.toContain(PROMPT);
    expect(paths).not.toContain(NEW_PROMPT);
    expect(rb.cleaned).toBe(false);
  }, 120000);

  it("guardEventFinalStatus takes the final status only from what the result holds", () => {
    const at = (reason) => ({ terminalDetail: { reason } });
    const got = {
      status: guardEventFinalStatus({ ok: false, status: "command_policy_changed", testsFailed: true }, at("other")),
      okStatus: guardEventFinalStatus({ ok: true, status: "pending_ship" }, {}),
      testsFailed: guardEventFinalStatus({ ok: false, testsFailed: true }, at("guard_write_not_cleared")),
      reason: guardEventFinalStatus({ ok: false }, at("guard_write_not_cleared")),
      okNoStatus: guardEventFinalStatus({ ok: true }, {}),
      none: guardEventFinalStatus({ ok: false }, {}),
      emptyStatusAndReason: guardEventFinalStatus({ ok: false, status: "" }, at("")),
      nonStringReason: guardEventFinalStatus({ ok: false, testsFailed: false }, at(7)),
      nullDetail: guardEventFinalStatus({ ok: false }, { terminalDetail: null }),
    };

    expect(got).toEqual({
      status: "command_policy_changed",
      okStatus: "pending_ship",
      testsFailed: "testsFailed",
      reason: "guard_write_not_cleared",
      okNoStatus: "ok",
      none: null,
      emptyStatusAndReason: null,
      nonStringReason: null,
      nullDetail: null,
    });
    const failedInputs = [got.status, got.testsFailed, got.reason, got.none, got.emptyStatusAndReason, got.nonStringReason, got.nullDetail];
    expect(failedInputs).not.toContain("ok");
  });

  it("a guard write found only after the completion point is reported, not refused", async () => {
    // Every in-run point and the completion point report nothing; only the exit check reads (finding 3).
    const run = await runOkNoCommit("restore-after-completion");
    const events = emitted(run.fx.projectId, GUARD_EVENT);

    expect(run.error).toBeNull();
    expect(run.result.ok).toBe(true);
    // The positive control that this is a no-commit run (the measured recipe).
    expect(run.result.commitSkippedReason).toBe("tests_not_passed");
    expect(run.fx.execCommits()).toEqual([]);
    expect(run.result.guardWritesLeftBehind).toContain(PROMPT);
    expect(emitted(run.fx.projectId, "exec.complete")).toHaveLength(1);
    expect(emitted(run.fx.projectId, "exec.failed")).toHaveLength(0);
    expect(emitted(run.fx.projectId, "exec.paused")).toHaveLength(0);
    expect(events).toHaveLength(1);
    expect(typeof run.result.status).toBe("string");
    expect(payloadOf(events[0]).finalStatus).toBe(run.result.status);
  }, 120000);

  it("a failed ignored-path read refuses before the run can land", async () => {
    const realGit = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8", timeout: GIT_TIMEOUT_MS }).stdout.trim();
    const shimDir = path.join(TEMP_BASE, `guard-exec-git-shim-${Date.now()}-${Math.random().toString(16).slice(2)}`);
    cleanup.push(shimDir);
    const marker = path.join(shimDir, "ignored-read-failed");
    fs.mkdirSync(shimDir, { recursive: true });
    // Fails only a git call that passes both --ignored and --directory (the AC42 baseline's ignored-path read).
    fs.writeFileSync(path.join(shimDir, "git"), [
      "#!/bin/sh",
      "ign=0",
      "dir=0",
      'for a in "$@"; do',
      '  if [ "$a" = "--ignored" ]; then ign=1; fi',
      '  if [ "$a" = "--directory" ]; then dir=1; fi',
      "done",
      'if [ "$ign" = 1 ] && [ "$dir" = 1 ]; then',
      `  : > ${J(marker)}`,
      '  echo "ignored-path read failed (test)" >&2',
      "  exit 1",
      "fi",
      `exec ${J(realGit)} "$@"`,
      "",
    ].join("\n"), { mode: 0o755 });
    // TR212: the story's preCommand and the plan's run_command each write a marker outside the project.
    const f = baselineRefusalFixture("ignored-read-fails");
    const { fx, label } = f;
    vi.stubEnv("PATH", `${shimDir}${path.delimiter}${process.env.PATH}`);
    let outcome;
    try {
      outcome = await settle(fx.exec(label, { skipTests: true }));
    } finally {
      vi.unstubAllEnvs();
    }

    expect(realGit.length).toBeGreaterThan(0);
    expect(fs.existsSync(marker)).toBe(true);
    expect(outcome.error).toBeNull();
    expect(outcome.result.ok).toBe(false);
    expect(outcome.result.status).toBe("guard_write_not_cleared");
    expect(outcome.result.status).not.toBe("pending_ship");
    // Refused at the baseline: no preCommand ran and no plan step was applied.
    expect(f.ran()).toEqual([false, false, false]);
    expect(typeof outcome.result.guardCheckError).toBe("string");
    expect(outcome.result.guardCheckError.length).toBeGreaterThan(0);
    expect(fx.read(FEATURE)).toBeNull();
    expect(fx.execCommits()).toEqual([]);
  }, 120000);

  it("a moved earlier write record is exempt only while unchanged", async () => {
    // A child with no .gitignore whose run folder holds an earlier attempt's record: exec rotates it into
    // apply/attempts/EARLIER/ before the AC42 baseline, so the baseline lists the moved record as dirty (finding 7).
    const seed = (fx, runRel) => {
      beginWriteRecordAttempt(fx.abs(runRel), { attemptId: "EARLIER" });
      recordPlanPreImage(fx.root, fx.abs(runRel), "src/index.js");
    };
    const movedFor = (label) => `${runRelFor(label)}/apply/attempts/EARLIER/write-record.json`;
    const control = guardFixture("moved-control");
    const { label: lc, runRel: rc } = control.plan("moved-control", [CREATE_FEATURE]);
    seed(control, rc);
    const ctl = await settle(control.exec(lc, { skipTests: true }));
    resetGuardMocks();
    const MOVED = movedFor("moved-changed");
    const fx = guardFixture("moved-changed", { scripts: { "touch-moved.mjs": appendScript(MOVED, "changed by a command\n") } });
    const { label, runRel } = fx.plan("moved-changed", [CREATE_FEATURE, runCmd("node touch-moved.mjs")]);
    seed(fx, runRel);
    const changed = await settle(fx.exec(label, { skipTests: true }));

    expect(fs.existsSync(control.abs(movedFor("moved-control")))).toBe(true);
    expect(ctl.error).toBeNull();
    expect(ctl.result.status).toBe("pending_ship");
    expect(notCleared(ctl)).not.toContain(movedFor("moved-control"));
    expect(changed.error).toBeNull();
    expect(changed.result.ok).toBe(false);
    expect(changed.result.status).toBe("guard_write_not_cleared");
    expect(notCleared(changed)).toContain(MOVED);
    expect(fx.execCommits()).toEqual([]);
  }, 240000);

  it("a staged .routekit/hooks/x.mjs refused at the commit boundary is removed from the working tree and the index", async () => {
    // TR219: a child fixture (no packages/mcp-rks/package.json) whose .gitignore does not ignore .routekit/.
    const HOOK = ".routekit/hooks/x.mjs";
    const fx = guardFixture("boundary-hook-new", { gitignore: "node_modules/\n", scripts: { "stage-hook.mjs": stageScript(HOOK, "export const hook = 1;\n") } });
    const { label } = fx.plan("boundary-hook-new", [CREATE_FEATURE, runCmd("node stage-hook.mjs")]);
    const before = fx.read(HOOK);
    const ignored = spawnSync("git", ["check-ignore", "-q", HOOK], { cwd: fx.root, timeout: GIT_TIMEOUT_MS });

    const outcome = await settle(fx.exec(label, { skipTests: true }));

    expect(before).toBeNull();
    expect(ignored.status).toBe(1);
    expect(outcome.error).toBeNull();
    expect(outcome.result.ok).toBe(false);
    expect(outcome.result.status).toBe("protected_path_in_commit");
    expect(outcome.result.protectedPaths).toContain(HOOK);
    expect(fx.read(HOOK)).toBeNull();
    expect(gitRun(fx.root, ["ls-files", "--", HOOK])).toBe("");
    expect(gitRun(fx.root, ["diff", "--cached", "--name-only", "--", HOOK])).toBe("");
    expect(outcome.result.rolledBack).toBe(true);
    expect(fx.execCommits()).toEqual([]);
  }, 120000);

  it("a staged governance path that was dirty before the run is left behind with rolledBack false", async () => {
    // TR220: .routekit/hooks/ holds a tracked file; x.mjs is untracked before the run, which exec's dirty-tree gate
    // admits as an untracked survivor (exec.mjs:1281-1283 at @89f26472c), and a run_command changes and stages it.
    const HOOK = ".routekit/hooks/x.mjs";
    const KEEP = ".routekit/hooks/keep.mjs";
    const COMMAND_TEXT = "export const hook = 2;\n";
    const fx = guardFixture("boundary-hook-dirty", { gitignore: "node_modules/\n", files: { [KEEP]: "export const keep = 1;\n" }, scripts: { "stage-hook.mjs": stageScript(HOOK, COMMAND_TEXT) } });
    const { label } = fx.plan("boundary-hook-dirty", [CREATE_FEATURE, runCmd("node stage-hook.mjs")]);
    fx.put(HOOK, "export const hook = 1;\n");
    const keepTracked = gitRun(fx.root, ["ls-files", "--", KEEP]).trim();
    const statusBefore = gitRun(fx.root, ["status", "--porcelain", "-uall", "--", HOOK]).trim();

    const outcome = await settle(fx.exec(label, { skipTests: true }));
    const entry = leftBehindOf(outcome).find((l) => l.path === HOOK);

    expect(keepTracked).toBe(KEEP);
    expect(statusBefore).toBe(`?? ${HOOK}`);
    expect(outcome.error).toBeNull();
    expect(outcome.result.ok).toBe(false);
    expect(outcome.result.status).toBe("protected_path_in_commit");
    expect(outcome.result.protectedPaths).toContain(HOOK);
    expect(fx.read(HOOK)).toBe(COMMAND_TEXT);
    expect(entry?.reason).toMatch(/dirty before the run/i);
    expect(entry?.reason).toMatch(/not restored/i);
    expect(outcome.result.rolledBack).toBe(false);
    expect(typeof outcome.result.recovery).toBe("string");
    expect(outcome.result.recovery.length).toBeGreaterThan(0);
    expect(outcome.result.message).toMatch(/Nothing was committed; rollback did NOT fully restore the tree; see recovery and leftBehind\.$/);
    expect(fx.execCommits()).toEqual([]);
  }, 120000);

  it("a failed commit-boundary read refuses with rolledBack false and a recovery naming the unchecked folders", async () => {
    // TR224, ARCH verdict c34d0080d finding 1. Only the boundary's index read fails: runGit throws once for
    // [diff, --cached, --name-only, -z], armed only after the real after_apply point has returned with no error.
    // The AC42 final point runs after the protected_path_in_commit return, so it cannot be the arming point.
    // Ship review B1: the boundary's reads pass --no-renames, so a guard file renamed away is seen under both names.
    const BOUNDARY_ARGS = ["diff", "--no-renames", "--cached", "--name-only", "-z"];
    const FAULT = "git diff --cached --name-only -z failed (boundary fault injected by test)";
    const HINT = "A plan cannot commit .routekit/, .rks/, .claude/, .git/ or the command policy. Re-plan without the step that writes, stages or commits them; make governance changes off-rail (guardrails-off).";
    const isBoundaryRead = (args) => Array.isArray(args[1]) && args[1].length === BOUNDARY_ARGS.length && args[1].every((a, i) => a === BOUNDARY_ARGS[i]);

    // Positive control: the same fixture and plan with the fault never armed reach pending_ship.
    const control = guardFixture("boundary-read-control");
    const { label: lc } = control.plan("boundary-read-control", [CREATE_FEATURE]);
    const ctl = await settle(control.exec(lc, { skipTests: true }));
    resetGuardMocks();

    const fx = guardFixture("boundary-read-fails");
    const { label } = fx.plan("boundary-read-fails", [CREATE_FEATURE]);
    const afterApply = [];
    let armed = false;
    let fired = 0;
    vi.mocked(checkGuardWritesSinceBaseline).mockImplementation((...args) => {
      const out = PASS.check(...args);
      if (args[2]?.point === "after_apply") {
        afterApply.push(out);
        armed = true;
      }
      return out;
    });
    vi.mocked(runGit).mockImplementation((...args) => {
      if (armed && fired === 0 && isBoundaryRead(args)) {
        fired += 1;
        armed = false;
        throw new Error(FAULT);
      }
      return PASS.runGit(...args);
    });
    const outcome = await settle(fx.exec(label, { skipTests: true }));
    const r = outcome.result;

    expect(ctl.error).toBeNull();
    expect(ctl.result.status).toBe("pending_ship");
    expect(ctl.result.boundaryError ?? null).toBeNull();
    expect(afterApply).toHaveLength(1);
    expect(afterApply[0].error).toBeNull();
    expect(fired).toBe(1);
    expect(outcome.error).toBeNull();
    expect(r.ok).toBe(false);
    expect(r.status).toBe("protected_path_in_commit");
    expect(r.status).not.toBe("guard_write_not_cleared");
    expect(r.error).toBe("exec.commit_boundary_governance_path");
    expect(typeof r.boundaryError).toBe("string");
    expect(r.boundaryError).toContain(FAULT);
    expect(r.protectedPaths).toEqual([]);
    expect(r.rolledBack).toBe(false);
    expect(r.rollback?.cleaned).toBe(false);
    expect(typeof r.recovery).toBe("string");
    expect(r.recovery).toContain(".rks/");
    expect(r.recovery).toContain(".routekit/");
    expect(r.message).toBe(`The commit-boundary check could not read git state (${r.boundaryError}), so exec failed closed. Nothing was committed.`);
    expect(r.hint).toBe(HINT);
    expect(r.status).not.toBe("pending_ship");
    expect(fx.execCommits()).toEqual([]);
  }, 240000);
});

// guard describes end (backlog.feat.guard-change-refused-before-build)

// backlog.feat.guard-change-refused-before-build (ship review, four independent reviews): exec.mjs fixes.
describe("rks_exec guard check (ship review fixes)", () => {
  beforeEach(() => resetGuardMocks());
  afterEach(() => vi.unstubAllEnvs());

  it("[A4] a plan with no story that names a guard path is refused at the AC21 point, before the baseline, branch or backup", async () => {
    const rows = [];
    for (const [tag, steps] of [
      ["no-story-target", [CREATE_FEATURE, EDIT_SRC_GUARD]],
      ["no-story-produces", [CREATE_FEATURE, runCmd("node noop.mjs", { produces: [SRC_GUARD] })]],
    ]) {
      resetGuardMocks();
      const fx = guardFixture(tag, { kind: "routekit", targets: null, files: { [SRC_GUARD]: SRC_GUARD_TEXT }, scripts: { "noop.mjs": "" } });
      const { label } = fx.plan(tag, steps, { story: false });
      const outcome = await settle(fx.exec(label, { skipTests: true }));
      rows.push({ tag, fx, outcome, baselines: vi.mocked(captureGuardWriteBaseline).mock.calls.length });
    }
    for (const { tag, fx, outcome, baselines } of rows) {
      expect(outcome.error, tag).toBeNull();
      expect(outcome.result.ok, tag).toBe(false);
      expect(outcome.result.status, tag).toBe("guard_write_not_cleared");
      expect(outcome.result.files, tag).toContain(SRC_GUARD);
      expect(baselines, tag).toBe(0);
      expect(rksBranchList(fx), tag).toBe("");
      expect(fx.read(FEATURE), tag).toBeNull();
      expect(fx.read(SRC_GUARD), tag).toBe(SRC_GUARD_TEXT);
    }
    // Positive control: the same storyless plan without a guard path passes the AC21 point.
    resetGuardMocks();
    const control = guardFixture("no-story-control", { kind: "routekit", targets: null });
    const { label } = control.plan("no-story-control", [CREATE_FEATURE], { story: false });
    const ok = await settle(control.exec(label, { skipTests: true }));
    expect(ok.text).not.toContain("guard_write_not_cleared");
    expect(vi.mocked(captureGuardWriteBaseline)).toHaveBeenCalled();
  }, 240000);

  it("[A5, premise check] a file step with no target is refused before the guard pass, by the governance check, and writes nothing", async () => {
    const fx = guardFixture("no-target", { targets: null });
    const noTarget = { action: "create_file", content: "x\n", title: "a step with no target" };
    const { label, runRel } = fx.plan("no-target", [noTarget], { story: false });
    const applied = await settle(runApplyTool({ projectId: fx.projectId, label, force: true }));
    const fixed = await applyFixPlan({ projectId: fx.projectId, projectRoot: fx.root, runDir: fx.abs(runRel), attemptNumber: 2, plan: fixPlanOf(noTarget) });
    expect(applied.result?.ok).not.toBe(true);
    expect(applied.text).toContain("which is a governance path");
    expect(applied.text).not.toContain("guard_write_not_cleared");
    expect(fixed.ok).toBe(false);
    expect(J(fixed)).toContain("which is a governance path");
    expect(J(fixed)).not.toContain("guard_write_not_cleared");
  }, 120000);

  it("[A3] the AC41 pre-flight refusal also restores guard paths a preCommand wrote after the baseline", async () => {
    // .mcp.json is a tracked rks-owned file in this child; the preCommand rewrites it after the baseline.
    const fx = guardFixture("preflight-union", { files: { ".mcp.json": "{}\n" }, scripts: { "pre.mjs": writeScript(".mcp.json", '{"changed":true}\n') }, preCommands: ["node pre.mjs"] });
    const { label } = fx.plan("preflight-union", [CREATE_FEATURE, createStep(".vscode/mcp.json", "{}\n")]);
    const outcome = await settle(fx.exec(label, { skipTests: true }));
    expect(outcome.error).toBeNull();
    expect(outcome.result.ok).toBe(false);
    expect(outcome.result.status).toBe("guard_write_not_cleared");
    expect(outcome.result.stage).toBe("apply_preflight");
    expect(outcome.result.guardWritesNotCleared).toEqual(expect.arrayContaining([".vscode/mcp.json", ".mcp.json"]));
    expect(fx.read(".mcp.json")).toBe("{}\n");
    expect(fx.read(".vscode/mcp.json")).toBeNull();
    expect(fx.read(FEATURE)).toBeNull();
    expect(fx.execCommits()).toEqual([]);
  }, 120000);

  it("[A3] a failed read at the AC41 pre-flight refusal is never reported as rolled back", async () => {
    failRead("apply_preflight");
    const fx = guardFixture("preflight-read-fails");
    const { label } = fx.plan("preflight-read-fails", [CREATE_FEATURE, createStep(".vscode/mcp.json", "{}\n")]);
    const outcome = await settle(fx.exec(label, { skipTests: true }));
    expect(outcome.result.status).toBe("guard_write_not_cleared");
    expect(outcome.result.stage).toBe("apply_preflight");
    expect(outcome.result.rolledBack).toBe(false);
    expect(outcome.result.guardCheckError).toBe(READ_ERROR);
  }, 120000);

  it("[A7] a check result with no error and no path list refuses as a check error, not as nothing found", async () => {
    vi.mocked(checkGuardWritesSinceBaseline).mockImplementation((...args) =>
      args[2]?.point === "after_apply" ? { error: null } : PASS.check(...args));
    const fx = guardFixture("no-path-list");
    const { label } = fx.plan("no-path-list", [CREATE_FEATURE]);
    const outcome = await settle(fx.exec(label, { skipTests: true }));
    expect(outcome.result.ok).toBe(false);
    expect(outcome.result.status).toBe("guard_write_not_cleared");
    expect(String(outcome.result.guardCheckError)).toContain("no path list");
    expect(fx.execCommits()).toEqual([]);
  }, 120000);

  it("[A7] an exit check that throws is reported as a check error on the result", async () => {
    vi.mocked(checkGuardWritesSinceBaseline).mockImplementation((...args) => {
      if (args[2]?.point === "exit") throw new Error("exit read exploded");
      return PASS.check(...args);
    });
    const fx = guardFixture("exit-throws");
    const { label } = fx.plan("exit-throws", [CREATE_FEATURE]);
    const errSpy = vi.spyOn(console, "error");
    const outcome = await settle(fx.exec(label, { skipTests: true }));
    errSpy.mockRestore();
    expect(outcome.error).toBeNull();
    expect(String(outcome.result.guardExitCheckError)).toContain("exit read exploded");
    // A run that finalized keeps its status; the error is reported, never hidden.
    if (outcome.result.ok === false) expect(outcome.result.status).toBe("guard_write_not_cleared");
  }, 120000);

  it("[A8] every const-kept restore call site keeps the restore's returned result", () => {
    const src = fs.readFileSync(path.join(process.cwd(), "packages/mcp-rks/src/server/exec.mjs"), "utf8");
    // AC55 (TR232) removed Object.assign(rb: each site now keeps the restore's result in a const and copies it onto
    // rb only when it is an object, so a non-object result can no longer throw and discard the refusal.
    expect(src).not.toContain("Object.assign(rb");
    const kept = src.match(/const (\w+) = restoreGuardWritesToBaseline\([^;]*\);\n\s*if \(\1 && typeof \1 === "object"\) for \(const \[key, value\] of Object\.entries\(\1\)\) rb\[key\] = value;/g) || [];
    // backlog.fix.exec-verifies-what-its-commits-landed adds a third site in the same kept form, the post-commit
    // governance refusal (postCommitRestored). The pin moves from 2 to 3 deliberately, and each site is named.
    expect(kept.length).toBe(3);
    expect(kept.map((m) => m.match(/^const (\w+)/)[1]).sort()).toEqual(["boundaryRestored", "postCommitRestored", "preflightRestored"]);
    expect(src).not.toMatch(/^\s*restoreGuardWritesToBaseline\(/m);
  });
});

// backlog.feat.guard-change-refused-before-build (AC55, TR229-TR231): a rollback that throws, or resolves to a
// non-object, never replaces the guard refusal it belongs to.
describe("rks_exec guard refusal survives a failed rollback", () => {
  beforeEach(() => resetGuardMocks());
  afterEach(() => vi.unstubAllEnvs());

  const ROLLBACK_FAULT = "rollback exploded (fault injected by test)";
  const NOT_RESTORED = "rollback did NOT fully restore the tree; see recovery and leftBehind.";
  /** Arms rollback for the next run: "throw" rejects with ROLLBACK_FAULT, "null" resolves to null. */
  function armRollback(mode) {
    vi.mocked(rollback).mockReset();
    vi.mocked(rollback).mockImplementation(async () => {
      if (mode === "throw") throw new Error(ROLLBACK_FAULT);
      return null;
    });
  }
  const MODES = [["throw", ROLLBACK_FAULT], ["null", null]];
  /** The fields every armed run must carry, whatever the refusal. */
  function expectSurvived(outcome, mode, expectedError) {
    expect(outcome.error, mode).toBeNull();
    expect(outcome.result.ok, mode).toBe(false);
    expect(outcome.result.rolledBack, mode).toBe(false);
    expect(outcome.result.rollback?.cleaned, mode).toBe(false);
    expect(outcome.result.rollbackError, mode).toBe(expectedError);
    expect(vi.mocked(rollback), mode).toHaveBeenCalledTimes(1);
  }

  it("the AC42 baseline refusal keeps its fields when rollback throws or returns null", async () => {
    // TR229 on the TR218 fixture (a project root with no git repository).
    const noGit = (tag) => {
      const f = baselineRefusalFixture(tag);
      fs.rmSync(f.fx.abs(".git"), { recursive: true, force: true });
      return f;
    };
    const c = noGit("rb-baseline-control");
    const control = await settle(c.fx.exec(c.label, { skipTests: true }));
    expect(control.error).toBeNull();
    expect(control.result.status).toBe("guard_write_not_cleared");
    expect(control.result.stage).toBe("guard_baseline");

    for (const [mode, expectedError] of MODES) {
      resetGuardMocks();
      const f = noGit(`rb-baseline-${mode}`);
      armRollback(mode);
      const outcome = await settle(f.fx.exec(f.label, { skipTests: true }));
      expectSurvived(outcome, mode, expectedError);
      expect(outcome.result.status, mode).toBe("guard_write_not_cleared");
      expect(outcome.result.stage, mode).toBe("guard_baseline");
      expect(typeof outcome.result.guardCheckError, mode).toBe("string");
      expect(outcome.result.guardCheckError.length, mode).toBeGreaterThan(0);
      expect(outcome.result.message, mode).toBe(control.result.message);
      expect(f.ran(), mode).toEqual([false, false, false]);
    }
  }, 240000);

  it("the apply pre-flight refusal keeps its fields when rollback throws or returns null", async () => {
    // TR230 on the TR93 fixture: a routekit copy whose story (target src/feature.js) is cleared as no_guard_files and
    // whose plan has a file step on packages/mcp-rks/src/x.mjs.
    const fixture = (tag) => {
      const fx = guardFixture(tag, { kind: "routekit", targets: [FEATURE], files: { [SRC_GUARD]: SRC_GUARD_TEXT } });
      return { fx, label: fx.plan(tag, [CREATE_FEATURE, EDIT_SRC_GUARD]).label };
    };
    const c = fixture("rb-preflight-control");
    const control = await settle(c.fx.exec(c.label, { skipTests: true }));
    expect(control.error).toBeNull();
    expect(control.result.status).toBe("guard_write_not_cleared");
    expect(control.result.stage).toBe("apply_preflight");
    // The refusal text is unchanged; only the rollback clause says honestly that the tree was not restored.
    const expectedMessage = control.result.message.replace(/the run was rolled back\.$/, NOT_RESTORED);

    for (const [mode, expectedError] of MODES) {
      resetGuardMocks();
      const { fx, label } = fixture(`rb-preflight-${mode}`);
      armRollback(mode);
      const outcome = await settle(fx.exec(label, { skipTests: true }));
      expectSurvived(outcome, mode, expectedError);
      expect(outcome.result.status, mode).toBe("guard_write_not_cleared");
      expect(outcome.result.stage, mode).toBe("apply_preflight");
      expect(outcome.result.guardWritesNotCleared, mode).toContain(SRC_GUARD);
      expect(outcome.result.message, mode).toBe(expectedMessage);
      expect(fx.read(SRC_GUARD), mode).toBe(SRC_GUARD_TEXT);
      expect(fx.execCommits(), mode).toEqual([]);
    }
  }, 360000);

  it("the commit-boundary refusal keeps its fields and still restores when rollback throws or returns null", async () => {
    // TR231 on the TR219 fixture: a child whose .gitignore does not ignore .routekit/; a run_command creates and
    // stages .routekit/hooks/x.mjs.
    const HOOK = ".routekit/hooks/x.mjs";
    for (const [mode, expectedError] of MODES) {
      resetGuardMocks();
      const tag = `rb-boundary-${mode}`;
      const fx = guardFixture(tag, { gitignore: "node_modules/\n", scripts: { "stage-hook.mjs": stageScript(HOOK, "export const hook = 1;\n") } });
      const { label } = fx.plan(tag, [CREATE_FEATURE, runCmd("node stage-hook.mjs")]);
      expect(fx.read(HOOK), mode).toBeNull();
      armRollback(mode);
      const outcome = await settle(fx.exec(label, { skipTests: true }));
      expectSurvived(outcome, mode, expectedError);
      expect(outcome.result.status, mode).toBe("protected_path_in_commit");
      expect(outcome.result.error, mode).toBe("exec.commit_boundary_governance_path");
      expect(outcome.result.protectedPaths, mode).toContain(HOOK);
      expect(outcome.result.message.endsWith(`Nothing was committed; ${NOT_RESTORED}`), mode).toBe(true);
      expect(fx.execCommits(), mode).toEqual([]);
      // The AC42 restore still ran on the substituted object.
      expect(fx.read(HOOK), mode).toBeNull();
      expect(gitRun(fx.root, ["ls-files", "--", HOOK]), mode).toBe("");
      expect(gitRun(fx.root, ["diff", "--cached", "--name-only", "--", HOOK]), mode).toBe("");
    }

    // With the TR224 fault (the boundary's index read throws after the after_apply point) and rollback resolving to null.
    resetGuardMocks();
    const BOUNDARY_ARGS = ["diff", "--no-renames", "--cached", "--name-only", "-z"];
    const FAULT = "git diff --cached --name-only -z failed (boundary fault injected by test)";
    const isBoundaryRead = (args) => Array.isArray(args[1]) && args[1].length === BOUNDARY_ARGS.length && args[1].every((a, i) => a === BOUNDARY_ARGS[i]);
    const fx = guardFixture("rb-boundary-read-fails");
    const { label } = fx.plan("rb-boundary-read-fails", [CREATE_FEATURE]);
    let armed = false;
    let fired = 0;
    vi.mocked(checkGuardWritesSinceBaseline).mockImplementation((...args) => {
      const out = PASS.check(...args);
      if (args[2]?.point === "after_apply") armed = true;
      return out;
    });
    vi.mocked(runGit).mockImplementation((...args) => {
      if (armed && fired === 0 && isBoundaryRead(args)) {
        fired += 1;
        armed = false;
        throw new Error(FAULT);
      }
      return PASS.runGit(...args);
    });
    armRollback("null");
    const outcome = await settle(fx.exec(label, { skipTests: true }));
    expect(fired).toBe(1);
    expectSurvived(outcome, "boundary read fails", null);
    expect(outcome.result.status).toBe("protected_path_in_commit");
    expect(typeof outcome.result.boundaryError).toBe("string");
    expect(outcome.result.boundaryError).toContain(FAULT);
    expect(fx.execCommits()).toEqual([]);
  }, 480000);
});
