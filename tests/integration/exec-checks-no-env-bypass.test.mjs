// CREATE FILE: tests/integration/exec-checks-no-env-bypass.test.mjs
/**
 * backlog.fix.plan-exec-checks-no-env-bypass: RKS_SKIP_PHASE_CHECK and RKS_SKIP_STATIC_ANALYSIS switch
 * nothing off in rks_exec. Each case drives the REAL runExecTool on a fresh temp git repo (git init -b
 * staging, repo-local identity) once with the variable unset and once with it set to "1"; both runs must
 * end the same way. Harness modelled on tests/integration/exec-dirty-tree-untracked-files.test.mjs:
 * loadContext is mocked, embedScopedFiles and guardrailsOff/guardrailsOn are stubbed, and the QA agent
 * review is a stub that passes, so RKS_SKIP_QA_REVIEW is never needed. HOME, USERPROFILE and
 * XDG_CONFIG_HOME point at a temp directory under os.tmpdir() for every git spawn and for the code under
 * test. Every spawnSync carries timeout: GIT_TIMEOUT.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { makeTempDir } from "../helpers/tmp.mjs";
import { parseFrontmatter } from "../../packages/mcp-rks/src/shared/frontmatter.mjs";
import { noteSubjectDigest, ARCH_SUBJECT_VERSION } from "../../packages/mcp-rks/src/workflow/arch-verdict.mjs";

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
// A plan that creates a test file reaches the QA agent review before the static analysis gate. This
// stub passes it, so no environment variable is needed to get there.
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

const { runExecTool } = await import("../../packages/mcp-rks/src/server/exec.mjs");
const { runQaAgentReview } = await import("../../packages/mcp-rks/src/server/qa-agent.mjs");

const GIT_TIMEOUT = 15_000;
const PROJECT_ID = "no-env-bypass";
const STORY = "backlog.fix.no-env-bypass-fixture";
const LABEL = "no-env-bypass";
const ENV_KEYS = ["RKS_SKIP_PHASE_CHECK", "RKS_SKIP_STATIC_ANALYSIS", "RKS_SKIP_QA_REVIEW", "RKS_SKIP_READINESS"];
const VALUES = [null, "1"];
const BAD_TEST = ["import { it } from \"vitest\";", "it(\"does nothing\", () => {});", ""].join("\n");
const CREATE_STEP = { action: "create_file", path: "applied.txt", content: "applied by the plan\n", title: "create applied file" };
const FAIL_STEP = { action: "create_file", path: "tests/bad.test.mjs", content: BAD_TEST, title: "empty test trips the static gate" };
const POLICY = "command_policy:\n  auto_execute: ['node pre.mjs']\n";
const MCP_ERROR_PREFIX_RE = /^(?:MCP error -?\d+: )+/;
const PHASE_PREFIX = 'rks.exec: Story phase is "arch-approved", expected "executing"';
const CHANGED_PREFIX = "rks.exec: story_changed_since_arch.";
const UNGATED_PREFIX = "rks.exec: preCommands_require_gated_arch_approval.";
// A refusal of a story that entered exec at phase executing makes exec commit the phase reset and name
// that commit in the refusal (phaseResetAnnotation in server/exec.mjs). Each run has its own repository,
// so that id differs between the two runs and nothing else may. The id is checked against the run's own
// repository first, and only then replaced by a placeholder for the comparison.
const RESET_COMMIT_RE = /, committed ([0-9a-f]{7}) on staging; /;
const RESET_SUBJECT = `chore(exec): reset ${STORY} phase executing → arch-approved after exec failure`;

const cleanup = [];
let savedEnv;
let tempHome;
let errSpy;
let warnSpy;

function isolatedEnv() {
  return { ...process.env, HOME: tempHome, USERPROFILE: tempHome, XDG_CONFIG_HOME: tempHome };
}

function git(root, args) {
  const r = spawnSync("git", args, { cwd: root, encoding: "utf8", timeout: GIT_TIMEOUT, env: isolatedEnv() });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return String(r.stdout || "");
}

function noteText({ phase, preCommands = null, approved = false, amended = false }) {
  const lines = ["---", `id: "${STORY}"`, 'title: "fixture"', `phase: "${phase}"`, "targetFiles:", '  - path: "src/fixture.js"', '    op: "edit"'];
  if (preCommands) lines.push(`preCommands: ${JSON.stringify(preCommands)}`);
  lines.push("---", "", "body", "");
  let note = lines.join("\n");
  if (approved) {
    const subject = noteSubjectDigest(parseFrontmatter(note));
    note = note.replace(
      "\n---\n\nbody",
      `\narch_verdict: "approved"\narch_subject: "${subject}"\narch_subject_version: "${ARCH_SUBJECT_VERSION}"\n---\n\nbody`,
    );
  }
  if (amended) note = note.replace("\n\nbody\n", "\n\nbody amended after the ARCH review\n");
  return note;
}

const markerScript = (marker) => `import fs from "node:fs";\nfs.writeFileSync(${JSON.stringify(marker)}, "ran");\n`;

function makeRepo(tag, note, files = {}) {
  const root = makeTempDir(`no-env-bypass-${tag}`);
  cleanup.push(root);
  const put = (rel, text) => {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), text);
  };
  put(".gitignore", ".rks/*\n!.rks/plans/\n");
  put("README.md", "fixture\n");
  put("src/fixture.js", "export const fixture = 1;\n");
  put(`notes/${STORY}.md`, note);
  for (const [rel, text] of Object.entries(files)) put(rel, text);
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

function writePlan(root, steps) {
  const runDir = path.join(root, ".rks", "runs", `2026-12-12T00-00-00-000Z_${LABEL}`);
  fs.mkdirSync(runDir, { recursive: true });
  fs.writeFileSync(path.join(runDir, "plan.json"), JSON.stringify({ slug: LABEL, status: "executable", steps, problemId: STORY }, null, 2));
  fs.writeFileSync(path.join(runDir, "run.json"), JSON.stringify({ projectId: PROJECT_ID, timestamps: {}, telemetry: { outcome: "planned" } }));
}

function setVar(name, value) {
  if (value === null) delete process.env[name];
  else process.env[name] = value;
}

async function execOutcome() {
  try {
    return { result: await runExecTool({ projectId: PROJECT_ID, label: LABEL, skipTests: true }), error: null };
  } catch (error) {
    return { result: null, error };
  }
}

const refusalText = (error) => (error ? String(error.message ?? "").replace(MCP_ERROR_PREFIX_RE, "") : "");
const exists = (root, rel) => fs.existsSync(path.join(root, rel));
const currentBranch = (root) => git(root, ["rev-parse", "--abbrev-ref", "HEAD"]).trim();
// The subject of the commit the refusal names, read from the run's own repository (git throws when the
// id names no commit there); null when the text names no commit.
function resetCommitSubject(root, text) {
  const m = RESET_COMMIT_RE.exec(text);
  return m ? git(root, ["show", "-s", "--format=%s", m[1]]).trim() : null;
}
const withoutResetId = (text) => text.replace(RESET_COMMIT_RE, ", committed <reset-commit> on staging; ");

beforeEach(() => {
  h.root = null;
  savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  for (const k of ENV_KEYS) delete process.env[k];
  tempHome = makeTempDir("no-env-bypass-home");
  cleanup.push(tempHome);
  vi.stubEnv("HOME", tempHome);
  vi.stubEnv("USERPROFILE", tempHome);
  vi.stubEnv("XDG_CONFIG_HOME", tempHome);
  errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  vi.unstubAllEnvs();
  errSpy?.mockRestore();
  warnSpy?.mockRestore();
  for (const p of cleanup.splice(0)) {
    try { fs.rmSync(p, { recursive: true, force: true }); } catch { /* best effort */ }
  }
});

describe("rks_exec checks ignore RKS_SKIP_PHASE_CHECK and RKS_SKIP_STATIC_ANALYSIS", () => {
  it("refuses a story at the wrong phase with the same message whether RKS_SKIP_PHASE_CHECK is unset or 1", async () => {
    const outcomes = [];
    for (const value of VALUES) {
      setVar("RKS_SKIP_PHASE_CHECK", value);
      const root = makeRepo(`phase-${value ?? "unset"}`, noteText({ phase: "arch-approved" }));
      writePlan(root, [CREATE_STEP]);
      const { error } = await execOutcome();
      const text = refusalText(error);
      outcomes.push({
        value,
        refused: error !== null,
        prefixed: text.startsWith(PHASE_PREFIX),
        text,
        applied: exists(root, "applied.txt"),
        branch: currentBranch(root),
      });
    }
    expect(outcomes).toHaveLength(2);
    expect(outcomes.map(({ text, ...rest }) => rest)).toEqual(
      VALUES.map((value) => ({ value, refused: true, prefixed: true, applied: false, branch: "staging" })),
    );
    expect(outcomes[1].text).toBe(outcomes[0].text);
  }, 120_000);

  it("refuses a story changed since ARCH with the same message whether RKS_SKIP_PHASE_CHECK is unset or 1", async () => {
    const outcomes = [];
    for (const value of VALUES) {
      setVar("RKS_SKIP_PHASE_CHECK", value);
      const root = makeRepo(`changed-${value ?? "unset"}`, noteText({ phase: "executing", approved: true, amended: true }));
      writePlan(root, [CREATE_STEP]);
      const { error } = await execOutcome();
      const text = refusalText(error);
      outcomes.push({
        value,
        refused: error !== null,
        prefixed: text.startsWith(CHANGED_PREFIX),
        text: withoutResetId(text),
        resetSubject: resetCommitSubject(root, text),
        applied: exists(root, "applied.txt"),
        branch: currentBranch(root),
      });
    }
    expect(outcomes).toHaveLength(2);
    expect(outcomes.map(({ text, ...rest }) => rest)).toEqual(
      VALUES.map((value) => ({ value, refused: true, prefixed: true, resetSubject: RESET_SUBJECT, applied: false, branch: "staging" })),
    );
    expect(outcomes[1].text).toBe(outcomes[0].text);
  }, 120_000);

  it("refuses ungated preCommands without running them whether RKS_SKIP_PHASE_CHECK is unset or 1", async () => {
    const markerDir = makeTempDir("no-env-bypass-marker");
    cleanup.push(markerDir);
    const outcomes = [];
    for (const value of VALUES) {
      setVar("RKS_SKIP_PHASE_CHECK", value);
      const marker = path.join(markerDir, `ungated-${value ?? "unset"}.txt`);
      const root = makeRepo(`ungated-${value ?? "unset"}`, noteText({ phase: "executing", preCommands: ["node pre.mjs"] }), {
        "pre.mjs": markerScript(marker),
        ".routekit/command-policy.yaml": POLICY,
      });
      writePlan(root, [CREATE_STEP]);
      const { error } = await execOutcome();
      const text = refusalText(error);
      outcomes.push({
        value,
        refused: error !== null,
        prefixed: text.startsWith(UNGATED_PREFIX),
        text: withoutResetId(text),
        resetSubject: resetCommitSubject(root, text),
        markerWritten: fs.existsSync(marker),
        applied: exists(root, "applied.txt"),
      });
    }
    expect(outcomes).toHaveLength(2);
    expect(outcomes.map(({ text, ...rest }) => rest)).toEqual(
      VALUES.map((value) => ({ value, refused: true, prefixed: true, resetSubject: RESET_SUBJECT, markerWritten: false, applied: false })),
    );
    expect(outcomes[1].text).toBe(outcomes[0].text);
  }, 120_000);

  it("runs gated preCommands whether RKS_SKIP_PHASE_CHECK is unset or 1", async () => {
    const markerDir = makeTempDir("no-env-bypass-marker");
    cleanup.push(markerDir);
    const outcomes = [];
    for (const value of VALUES) {
      setVar("RKS_SKIP_PHASE_CHECK", value);
      const marker = path.join(markerDir, `gated-${value ?? "unset"}.txt`);
      const root = makeRepo(`gated-${value ?? "unset"}`, noteText({ phase: "executing", preCommands: ["node pre.mjs"], approved: true }), {
        "pre.mjs": markerScript(marker),
        ".routekit/command-policy.yaml": POLICY,
      });
      writePlan(root, [CREATE_STEP]);
      const { result, error } = await execOutcome();
      outcomes.push({ value, errorText: refusalText(error), ok: result?.ok ?? null, markerWritten: fs.existsSync(marker) });
    }
    expect(outcomes).toHaveLength(2);
    expect(outcomes).toEqual(VALUES.map((value) => ({ value, errorText: "", ok: true, markerWritten: true })));
  }, 120_000);

  it("returns static_analysis_failed and rolls back the weak test file whether RKS_SKIP_STATIC_ANALYSIS is unset or 1", async () => {
    vi.mocked(runQaAgentReview).mockClear();
    const outcomes = [];
    for (const value of VALUES) {
      setVar("RKS_SKIP_STATIC_ANALYSIS", value);
      const root = makeRepo(`static-${value ?? "unset"}`, noteText({ phase: "executing" }));
      writePlan(root, [CREATE_STEP, FAIL_STEP]);
      const { result, error } = await execOutcome();
      outcomes.push({
        value,
        errorText: refusalText(error),
        ok: result?.ok ?? null,
        status: result?.status ?? null,
        badTestLeft: exists(root, "tests/bad.test.mjs"),
      });
    }
    expect(outcomes).toHaveLength(2);
    expect(outcomes).toEqual(
      VALUES.map((value) => ({ value, errorText: "", ok: false, status: "static_analysis_failed", badTestLeft: false })),
    );
    // One QA review per run: a plan that creates a test file meets the QA review before the static
    // analysis gate, so each run reached that gate through the stub and not through a bypass.
    expect(vi.mocked(runQaAgentReview)).toHaveBeenCalledTimes(2);
  }, 120_000);
});
