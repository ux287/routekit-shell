// backlog.fix.offrail-abort-sweeps-every-issue
// An off-rail build keeps looking after the first issue. rks_guardrails_review_preview still runs the gate after a
// failed approved-block check and reports both, with the verdict kept at block; the out_of_scope_changes halt of
// rks_guardrails_on also runs the read-only approved-block check and reports it in alsoFound, with the halt
// unchanged; CLAUDE.md step 3 (and its Cursor render) tells the Dispatcher to sweep before it aborts.
// Every spawned git process passes timeout: and a temp HOME (HOME, USERPROFILE and XDG_CONFIG_HOME under
// os.tmpdir(), applied after the process.env spread). process.env.HOME, USERPROFILE and XDG_CONFIG_HOME also point
// at a temp dir for the git calls guardrailsOff and guardrailsOn make themselves, and are restored after each test.
// planner-utils' extractCreateFileBlocks is wrapped so one test can make the approved-block check throw; otherwise
// it calls the real function. The fence string is built at runtime, so this file holds no literal fence.
// Two AC21 tests spy on path.isAbsolute with a stack filter, so the ship's first approved-block input binding
// throws with no production override; the spy and Error.stackTraceLimit are restored in a finally and in afterEach.
// AC22 and AC23 spy on fs.lstatSync the same way, so one edit target's read fails inside the edit-target check, and
// wrap the edit block parser (llm/reviewer.mjs extractExplicitEdits) so the approved source can be made unavailable.
// The preview's block message is checked clause by clause against what the call observed (AC17), once through
// the REAL runOffRailEnforcementGate with the fixture's review policy disabled.
// No assertion sits only inside a loop: results are collected and asserted after.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { ensureTelemetryStorage } from "@routekit/telemetry";

const m = vi.hoisted(() => ({
  runGitPR: vi.fn(async () => ({ ok: true, url: "https://example.invalid/pr/1", number: 1 })),
  runStagingMerge: vi.fn(async () => ({ ok: true })),
  runCycleComplete: vi.fn(async () => ({ ok: true, branch: "staging" })),
  commitAndEmbed: vi.fn(async () => ({ commitId: "mockcommit123", ragEmbedWarning: null })),
  injected: "injected approved-block check failure",
  throwFor: null,
  seen: 0,
  thrown: 0,
  // AC22 and AC23: while editsError is a string, the edit block parser throws it for the approved-block check's call
  // (projectRoot null), so the approved source is unavailable with an observed error. editsThrown counts those throws.
  editsError: null,
  editsThrown: 0,
}));

vi.mock("../../packages/mcp-rks/src/server/git-tools.mjs", () => ({
  runGitPR: m.runGitPR,
  runStagingMerge: m.runStagingMerge,
  runCycleComplete: m.runCycleComplete,
}));
vi.mock("../../packages/mcp-rks/src/shared/commit-and-embed.mjs", () => ({
  commitAndEmbed: m.commitAndEmbed,
}));
vi.mock("../../packages/mcp-rks/src/server/planner-utils.mjs", async (importOriginal) => {
  const real = await importOriginal();
  return {
    ...real,
    extractCreateFileBlocks: (...args) => {
      const declared = Array.isArray(args[1]?.declaredCreatePaths) ? args[1].declaredCreatePaths : [];
      if (m.throwFor !== null && declared.includes(m.throwFor)) {
        m.thrown += 1;
        throw new Error(m.injected);
      }
      if (declared.length > 0) m.seen += 1;
      return real.extractCreateFileBlocks(...args);
    },
  };
});
// AC22 and AC23: the real SEARCH/REPLACE parser, except that while m.editsError is set it throws that message for the
// approved-block check's call (approvedEditBlocks passes projectRoot null). Every other call is the real parser.
vi.mock("../../packages/mcp-rks/src/llm/reviewer.mjs", async (importOriginal) => {
  const real = await importOriginal();
  return {
    ...real,
    extractExplicitEdits: (...args) => {
      if (m.editsError !== null && args[1] === null) {
        m.editsThrown += 1;
        throw new Error(m.editsError);
      }
      return real.extractExplicitEdits(...args);
    },
  };
});

const { guardrailsOff, guardrailsOn, guardrailsReviewPreview, PREVIEW_TESTS_REPORT_NAME } = await import(
  "../../packages/mcp-rks/src/server/guardrails-audit.mjs"
);
const { syncShellCursorRule, SHELL_CURSOR_RULE_REL } = await import("../../scripts/sync-cursor-rules.mjs");

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const CLAUDE_MD = fs.readFileSync(path.join(ROOT, "CLAUDE.md"), "utf8");
// AC21 also reads the shipped source of guardrails-audit.mjs: beside its two runtime tests, the placement of the
// ship's two approved-block bindings is checked as text.
const AUDIT_SRC = fs.readFileSync(path.join(ROOT, "packages", "mcp-rks", "src", "server", "guardrails-audit.mjs"), "utf8");
const FENCE = "`".repeat(3);
const STORY = "test-sweep-story";
const PROJECT = "test-project";
const WORK = "work.txt";
const ROGUE = "rogue.txt";
const ROGUE_TEXT = "outside the scope\n";
const APPROVED = "line one\nline two\nline three\n";
const DIVERGED = "line one\nline TWO\nline three\n";
const DIVERGENCE = "approved_block_divergence";
const OUT_OF_SCOPE = "out_of_scope_changes";
const UNRESOLVABLE = "approved_block_path_unresolvable";
const NESTED = "templates/generic/.routekit/hooks/nested/";
const GONE = "gone.txt";
const INNER = "inner\n";
const TOKEN = "tok";
// The reviewedRange end a preview reports, and the shipOutcome of a halted ship: one constant each.
const WORKING_TREE = "working-tree";
const HALTED = "halted";
// DIVERGED differs from APPROVED on line 2 only; every expected divergence names that line and both texts.
const DIFF_LINE = 2;
const APPROVED_LINE = APPROVED.split("\n")[DIFF_LINE - 1];
const SHIPPED_LINE = DIVERGED.split("\n")[DIFF_LINE - 1];
const DIVERGED_ENTRY = {
  haltReason: DIVERGENCE,
  divergentFiles: [expect.objectContaining({ path: WORK, firstDifferingLine: DIFF_LINE, approvedLine: APPROVED_LINE, shippedLine: SHIPPED_LINE })],
};
// The preview's block-message clauses. Each is derived from what that call observed (ARCH, story version 2,
// Item 10): whether the gate was called, the gate's reviewVerdict, reviewed flag and review-step reason, and the
// preview's own count of runner calls. None may claim a review or a test run that no field shows.
const NO_GATE = "No listed file has changed, so the gate was not called: nothing was reviewed and the preview ran no tests.";
const reviewedClause = (verdict) =>
  `The preview kept looking and called the gate, which reported a completed review (gateReviewVerdict ${verdict}).`;
const skippedClause = (reason) =>
  `The preview kept looking and called the gate, but the review was skipped (${reason}), so this change was NOT reviewed.`;
const unreviewedClause = (verdict) =>
  `The preview kept looking and called the gate, but the gate did not report a completed review (gateReviewVerdict ${verdict}), so this change was NOT reviewed.`;
// ARCH, story version 4, Item 10: a gate call that throws after an approved-block finding is reported, never lost.
const threwClause = (error) =>
  `The preview kept looking and called the gate, but the gate threw (${error}), so this change was NOT reviewed.`;
const NO_RUNNER = "The preview's test runner was not called, so the preview ran no tests.";
const runnerClause = (calls, skipped) =>
  `The preview's test runner was called ${calls} time(s)${skipped > 0 ? `, and ${skipped} of those run(s) reported skipped` : ""}.`;
// Claims the pre-amendment message made without observing them; no blocked-preview message may contain one.
const UNOBSERVED_CLAIMS = ["the story's tests and the review ran too", "the review ran", "tests ran"];
// Keys a blocked preview reports only when its gate reported a completed review (reviewedRange, reviewFindings), or
// never, because a blocked ship reaches no phase advance (ARCH, story version 3, Item 10(a)).
const UNREVIEWED_ABSENT_KEYS = ["reviewedRange", "reviewFindings", "phaseAdvanceSuppression", "phaseAdvanceNotice"];
// The stderr line written when the read-only approved-block check throws beside a halt (ARCH, story version 3,
// Item 10(b)). It names no halt reason.
const CHECK_THREW_LOG = "[rks] guardrails_on: the read-only approved-block conformance check threw";
// The stderr lines the preview writes for a caught throw (ARCH, story version 4, Items 10 and 2), and the line the
// ship writes when its two approved-block inputs cannot be computed. None names a halt reason.
const PREVIEW_GATE_THREW_LOG = "[rks] guardrails_review_preview: the gate threw";
const PREVIEW_CHECK_THREW_LOG = "[rks] guardrails_review_preview: the read-only approved-block conformance check threw";
const INPUTS_LOG = "the read-only approved-block inputs could not be computed";
const HALT_REASONS = [UNRESOLVABLE, OUT_OF_SCOPE, DIVERGENCE, "approved_block_source_unavailable"];
const GATE_THREW = "injected gate failure";
const rejectingGate = async () => {
  throw new Error(GATE_THREW);
};
// AC21: the ship's first approved-block binding and the rethrow of a caught binding error, as the source holds them.
const INPUT_BINDING = "approvedBlockUnresolvablePaths(projectRoot, shipScope.stagePaths)";
const INPUT_RETHROW = "if (approvedBlockInputError !== null) throw approvedBlockInputError;";
// AC21 runtime: the function the path.isAbsolute spy throws inside, and the error it throws there.
const INPUTS_FN = "approvedBlockUnresolvablePaths";
const INPUTS_INJECTED = "injected approved-block inputs failure";
const GATE_HALT = "review_block_fixture";
const FINDING = { severity: "major", file: WORK, message: "fixture finding", suggestion: "fixture suggestion" };
const AC_COVERAGE = { covered: ["AC1 does a thing"], notCovered: ["AC2 does another"], uncertain: [] };
const DIFF_TRUNCATION = { truncated: false, unseenFiles: [] };
const REVIEW_STEP = { step: "review", acCoverage: AC_COVERAGE, diffTruncation: DIFF_TRUNCATION };
// reviewed: true is what the real gate reports for a completed review (buildOffRailReviewNotice).
const GATE_PASS = { steps: [REVIEW_STEP], reviewVerdict: "pass", reviewed: true, reviewFindings: [FINDING] };
const GATE_BLOCK = { steps: [REVIEW_STEP], reviewVerdict: "block", haltReason: GATE_HALT, reviewed: true, reviewFindings: [FINDING] };
// The shape the real gate returns when its reviewer was unavailable: no completed review.
const UNAVAILABLE = "unavailable";
const GATE_UNAVAILABLE = {
  steps: [{ step: "review", ok: false, verdict: UNAVAILABLE, reviewerUnavailable: true, cause: "call_failed" }],
  reviewVerdict: UNAVAILABLE,
  reviewed: false,
  reviewFindings: [],
};
const OVERRIDE_ENV = ["RKS_SKIP_APPROVED_BLOCK_CHECK", "RKS_APPROVED_BLOCK_OVERRIDE", "RKS_OFFRAIL_OVERRIDE", "RKS_SKIP_ALSO_FOUND"];
const ENV_KEYS = ["HOME", "USERPROFILE", "XDG_CONFIG_HOME", ...OVERRIDE_ENV];
const PASS_PREVIEW_MESSAGE =
  "PREVIEW ONLY — nothing was committed, recorded or changed. rks_guardrails_on runs its own review again at ship time and can differ (the reviewer is a model and the tree can change). Fix any notCovered criterion before shipping.";
const HALT_PARAGRAPH =
  "On either halt, report it to the user with the listed paths and wait for direction. Do NOT retry with a wider scope: do not widen the story's `targetFiles`, re-open a session or ship the paths another way to get past the halt.";
const SWEEP_LEAD = "**When the build cannot be finished within the approved story, assume more than one issue.**";
const STEP3_PHRASES = [
  SWEEP_LEAD,
  "Issues are rarely alone",
  "Make no change outside `allowedFiles`",
  "Finish every in-scope change you can",
  "Existing tests that exercise this code",
  "`--bail=0` on every call",
  "call per tier",
  "set `bail: 1`",
  "`alsoFound` entry",
  "`unresolvablePaths`",
  "`rks_guardrails_review_preview`",
  "`rks_guardrails_abort`",
  "launch `/po` on the story",
  "quotes verbatim",
  "`haltReason`",
  "`divergentFiles`",
  "`notCovered` criterion",
  "`reviewFindings` entry",
  "observations only",
  "best effort, not a claim that nothing else is wrong",
  "never widens `allowedFiles`",
  "`vitest.config.e2e.mjs`",
  "whether the review completed or was skipped",
  "its own single synchronous call under rule 1",
  "a preview `reviewVerdict` of `block`",
  "whatever its `haltReason`, and also when it has none",
  "do not run `rks_guardrails_on` while the latest preview returns it",
  "A preview call that errors has given no verdict",
  "`gateError`",
  "`check` and `error`",
  "`gateReviewVerdict`",
  "`gateHaltReason`",
  "`approvedBlockSourceError`",
  "every preview response in full",
  "A preview that returns `ok: false` with any `reason` other than `no_changes` has given no verdict either",
];
const scopeHaltMessage = (paths) =>
  `Off-rail ship halted (${OUT_OF_SCOPE}): ${paths.length} changed path(s) fall outside the write scope of story ${STORY}: `
  + `${paths.join(", ")}. Nothing was staged, committed, merged or pushed, and every change is still in the worktree.`;
// AC25: the comparison's injected message as hoisted. beforeEach and afterEach restore it; the AC25 test sets it to "".
const CHECK_INJECTED = m.injected;
// AC25: what an Error with an empty message is reported as (String(new Error(""))).
const EMPTY_ERROR = "Error";
// AC22 and AC23: two edit targets beside the create target, under templates/ (the directory of the fixture's core target).
// differs.md is committed at the session start with one approved block and written diverging in the session.
// unreadable.md is written in the session, and the edit-target check's lstat of it is made to throw (failEditTargetRead).
// Block markers and headings are built at runtime, so no line of this file is a block marker or a heading.
const AT = "@".repeat(2);
const MARK = { search: `${AT}SEARCH`, replace: `${AT}REPLACE`, end: `${AT}END` };
const heading = (p) => ["#".repeat(3), p].join(" ");
const EDIT_DIFFERS = "templates/differs.md";
const EDIT_BASE = "edit one\nedit two\nedit three\n";
const EDIT_BLOCK = { search: "edit two", replace: "edit 2" };
const EDIT_DIVERGED = "edit one\nedit II\nedit three\n";
const EDIT_UNREADABLE = "templates/unreadable.md";
const EDIT_UNREADABLE_TEXT = "written in the session\n";
const EDIT_READ_INJECTED = "injected edit target read failure";
const EDIT_TARGETS = [{ path: EDIT_DIFFERS, base: EDIT_BASE, blocks: [EDIT_BLOCK] }, { path: EDIT_UNREADABLE, base: null, blocks: [] }];
// The divergentFiles of a session that changed all three: create entries first, then edit entries in targetFiles order.
const DIFFERS_ENTRY = { path: EDIT_DIFFERS, op: "edit", reason: "content_differs", firstDifferingLine: 2, approvedLine: "edit 2", shippedLine: "edit II" };
const UNREADABLE_ENTRY = {
  path: EDIT_UNREADABLE,
  op: "edit",
  reason: "worktree_unreadable",
  firstDifferingLine: null,
  approvedLine: null,
  shippedLine: null,
  error: EDIT_READ_INJECTED,
};
const THREE_ENTRIES = [DIVERGED_ENTRY.divergentFiles[0], DIFFERS_ENTRY, UNREADABLE_ENTRY];
// The three entries as approvedBlockLogEntry names them: the create entry by its first differing line, the content_differs
// edit entry by its reason and line (the stderr halt line's form, not the halt message's shorter "(line 2)"), and the
// unreadable edit entry by its reason and observed error.
const THREE_NAMED =
  `${WORK} (line ${DIFF_LINE}), ${EDIT_DIFFERS} (content_differs: line 2), ${EDIT_UNREADABLE} (worktree_unreadable: ${EDIT_READ_INJECTED})`;
// AC22 and AC23: an approved source that is unavailable with an observed error (the edit block parser threw, m.editsError).
const SOURCE_UNAVAILABLE = "approved_block_source_unavailable";
const EDIT_BLOCKS_CAUSE = "edit_blocks_unreadable";
const EDITS_INJECTED = "injected edit block parser failure";
const EDIT_BLOCKS_OBSERVED =
  "the story note at the session start commit was read, and the SEARCH/REPLACE block parser (extractExplicitEdits) threw on it";
const SOURCE_CLAUSE = `${SOURCE_UNAVAILABLE} (${EDIT_BLOCKS_CAUSE}: ${EDIT_BLOCKS_OBSERVED}: ${EDITS_INJECTED})`;
const sourceEntry = (head) => ({
  haltReason: SOURCE_UNAVAILABLE,
  approvedBlockSource: expect.objectContaining({ cause: EDIT_BLOCKS_CAUSE, commit: head }),
  approvedBlockSourceError: EDITS_INJECTED,
});
// The blocked preview message's parts (block P3).
const PREVIEW_PREFIX = "PREVIEW ONLY \u2014 nothing was staged, committed or discarded. ";
const abortLead = (haltReason) =>
  `rks_guardrails_on would halt with ${haltReason} and abort the build: the session's in-scope changes are saved to a patch `
  + "and restored to the session start commit, and its response carries routeTo po.";
const UNRESOLVABLE_LEAD =
  `rks_guardrails_on would halt with ${UNRESOLVABLE}: 1 staged path(s) are not a plain repo-relative path, so no approved `
  + `block can be compared for them: ${JSON.stringify(NESTED)}. That halt discards nothing: every change stays in the worktree.`;
// After a stub gate that reported a completed review and never called the preview's runner.
const completedTail = (verdict) =>
  `${reviewedClause(verdict)} Every notCovered criterion and reviewFindings entry reported here belongs in the same amendment. ${NO_RUNNER}`;
// The ship's approved_block_path_unresolvable halt message for the one NESTED path (block S2).
const UNRESOLVABLE_HALT_MESSAGE =
  `Off-rail ship halted (${UNRESOLVABLE}): 1 staged path(s) could not be resolved to a plain repo-relative path, so no `
  + `approved block was compared for them: ${JSON.stringify(NESTED)}. Nothing was staged, committed, merged or pushed, nothing `
  + "was discarded, and every change is still in the worktree.";
// AC24: the stderr halt lines guardrailsOn writes, as far as the alsoFound suffix.
const SCOPE_HALT_LOG = `[rks] guardrails_on: off-rail ship halted (${OUT_OF_SCOPE}) for story ${STORY}`;
const UNRESOLVABLE_HALT_LOG =
  `[rks] guardrails_on: off-rail ship halted (${UNRESOLVABLE}) for story ${STORY}; unresolvablePaths: ${JSON.stringify(NESTED)}`;
// The clauses of a message's "Also found" sentences, each without " Also found: " and the final ".".
const alsoFoundClauses = (message) => message.split(" Also found: ").slice(1).map((s) => s.replace(/\.$/, ""));

let tmpHome = null;
let savedEnv = null;
let warnSpy = null;
const fixtureDirs = [];
// AC21 runtime: guardrails-audit.mjs imports the default "path" object, the same builtin object as this file's
// node:path default, and approvedBlockUnresolvablePaths calls path.isAbsolute on it. path.isAbsolute has other
// callers in guardrails-audit.mjs, so the spy throws only when that function is on the stack, counts each throw
// (the positive control that the filter fired) and otherwise returns the real result. A call made while the spy is
// still reading a stack (a stack formatter that calls path.isAbsolute) returns the real result, so it can neither
// recurse nor be counted. Error.stackTraceLimit is raised to at least 100 while the spy is installed.
let isAbsoluteSpy = null;
let savedStackTraceLimit = null;
const inputsThrows = { count: 0 };

function failApprovedBlockInputs(message = INPUTS_INJECTED) {
  const realIsAbsolute = path.isAbsolute;
  let readingStack = false;
  savedStackTraceLimit = Error.stackTraceLimit;
  Error.stackTraceLimit = Math.max(Number(savedStackTraceLimit) || 0, 100);
  isAbsoluteSpy = vi.spyOn(path, "isAbsolute").mockImplementation((p) => {
    if (readingStack) return realIsAbsolute(p);
    readingStack = true;
    let stack = "";
    try {
      stack = String(new Error().stack);
    } finally {
      readingStack = false;
    }
    if (stack.includes(INPUTS_FN)) {
      inputsThrows.count += 1;
      // The injected message: INPUTS_INJECTED by default; AC25 passes an empty one.
      throw new Error(message);
    }
    return realIsAbsolute(p);
  });
}

function restoreApprovedBlockInputs() {
  if (isAbsoluteSpy) {
    isAbsoluteSpy.mockRestore();
    isAbsoluteSpy = null;
  }
  if (savedStackTraceLimit !== null) {
    Error.stackTraceLimit = savedStackTraceLimit;
    savedStackTraceLimit = null;
  }
}

// The console.warn lines naming the inputs could-not-be-computed text and the injected error. Named apart from the
// AC21 source test's local inputWarnLines, which reads source lines, not warn calls.
const injectedInputWarnLines = () =>
  warnSpy.mock.calls
    .map((c) => c.map(String).join(" "))
    .filter((l) => l.includes(INPUTS_LOG) && l.includes(INPUTS_INJECTED));

function childEnv() {
  return {
    ...process.env,
    HOME: tmpHome,
    USERPROFILE: tmpHome,
    XDG_CONFIG_HOME: path.join(tmpHome, ".config"),
    GIT_AUTHOR_NAME: "qa",
    GIT_AUTHOR_EMAIL: "qa@example.invalid",
    GIT_COMMITTER_NAME: "qa",
    GIT_COMMITTER_EMAIL: "qa@example.invalid",
  };
}

function git(cwd, ...args) {
  return spawnSync("git", args, { cwd, encoding: "utf8", timeout: 15_000, env: childEnv() });
}

function put(dir, rel, text) {
  fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), text);
}

// HEAD moves only through a real git commit. The ship's own commit goes through the mocked commitAndEmbed, so an
// unchanged HEAD is a guard against a raw commit, not evidence that the ship committed nothing; m.commitAndEmbed is.
const headOf = (dir) => git(dir, "rev-parse", "HEAD").stdout.trim();
const offRailBranches = (dir) => git(dir, "branch", "--list", "off-rail/*").stdout.trim();
const stagedPaths = (dir) => git(dir, "diff", "--cached", "--name-only").stdout.trim();
const statusEntries = (dir) => git(dir, "status", "--porcelain", "-z", "-uall").stdout.split("\0").filter(Boolean);
const ownerLease = () => ({ status: "held", holderKey: "offrail:fixture", store: "disk", offRail: true });
const noTests = () => ({ exitCode: 0, skipped: true, summary: null });
const previewEvents = () =>
  ensureTelemetryStorage("/x").emit.mock.calls.filter((c) => c[0] === "guardrails.review_preview");

/** Every abort patch anywhere under .rks/state, as absolute paths. */
function allAbortPatches(dir) {
  const found = [];
  const walk = (d) => {
    if (!fs.existsSync(d) || !fs.statSync(d).isDirectory()) return;
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith(".approved-block-abort.patch")) found.push(p);
    }
  };
  walk(path.join(dir, ".rks", "state"));
  return found;
}

/** Every file outside .git, plus the real index and HEAD, as raw bytes. */
function repoBytes(dir) {
  const bytes = {};
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (p === path.join(dir, ".git")) continue;
      if (e.isDirectory()) walk(p);
      else bytes[path.relative(dir, p)] = fs.readFileSync(p, "hex");
    }
  };
  walk(dir);
  for (const f of ["index", "HEAD"]) bytes[`.git/${f}`] = fs.readFileSync(path.join(dir, ".git", f), "hex");
  return JSON.stringify(bytes);
}

/**
 * A 3-branch project (working dev, integration staging) with an arch-approved story whose op create target
 * work.txt has an approved block equal to APPROVED. The note is committed before the working branch is cut, so
 * the approved block is readable at the session start commit.
 */
function makeProject({ projectExtra = {}, extraCreates = [], edits = [] } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rks-sweep-"));
  fixtureDirs.push(dir);
  put(dir, ".routekit/hooks/enforce-plan-scope.mjs", "// hook");
  put(dir, ".routekit/hooks/enforce-read-provenance.mjs", "// hook");
  put(dir, ".routekit/hooks-manifest.json", JSON.stringify({
    "enforce-plan-scope": { tier: "write" },
    "enforce-read-provenance": { tier: "read" },
  }, null, 2));
  put(dir, ".rks/review-policy.yaml", "# Fixture: keep the off-rail enforcement gate from calling a live reviewer.\nenabled: false\n");
  put(dir, ".rks/project.json", JSON.stringify({
    branches: { working: "dev", integration: "staging", production: "main" },
    frameworkProject: true,
    ...projectExtra,
  }, null, 2));
  put(dir, ".gitignore", ".rks/telemetry/\n.rks/state/\n");
  git(dir, "init", "-q", "-b", "staging");
  git(dir, "config", "user.email", "qa@example.invalid");
  git(dir, "config", "user.name", "qa");
  git(dir, "config", "commit.gpgsign", "false");
  put(dir, "README.md", "# test\n");
  // AC22 and AC23: an edit target's base bytes are committed before the session starts (base null commits none).
  for (const e of edits) if (typeof e.base === "string") put(dir, e.path, e.base);
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "init");
  const note = [
    "---",
    `id: "${STORY}"`,
    'title: "sweep fixture"',
    'phase: "arch-approved"',
    "targetFiles:",
    '  - path: "templates/fixture.md"',
    '    op: "edit"',
    `  - path: "${WORK}"`,
    '    op: "create"',
    ...extraCreates.flatMap((p) => [`  - path: "${p}"`, '    op: "create"']),
    ...edits.flatMap((e) => [`  - path: "${e.path}"`, '    op: "edit"']),
    "---",
    "",
    "## Target Files",
    "",
    // AC22 and AC23: each edit target's approved blocks, before the create blocks (the edit-target story's own fixture layout).
    ...edits.flatMap((e) => e.blocks.flatMap((b) => [heading(e.path), MARK.search, b.search, MARK.replace, b.replace, MARK.end, ""])),
    `### ${WORK}`,
    "",
    FENCE,
    APPROVED.replace(/\n$/, ""),
    FENCE,
    "",
    ...extraCreates.flatMap((p) => [`### ${p}`, "", FENCE, APPROVED.replace(/\n$/, ""), FENCE, ""]),
  ];
  put(dir, `notes/${STORY}.md`, note.join("\n"));
  git(dir, "add", "--", "notes");
  git(dir, "commit", "-q", "-m", "story note");
  git(dir, "checkout", "-q", "-b", "dev");
  return dir;
}

/** An untracked nested git repository (one commit) under a ship-artifact prefix; git lists it as ONE entry. */
function addNestedRepo(dir) {
  const nested = path.join(dir, NESTED);
  fs.mkdirSync(nested, { recursive: true });
  git(nested, "init", "-q");
  git(nested, "config", "commit.gpgsign", "false");
  put(nested, "inner.txt", INNER);
  git(nested, "add", "-A");
  git(nested, "commit", "-q", "-m", "inner");
  return nested;
}

async function openSession(dir) {
  const off = await guardrailsOff(dir, "sweep-fixture", "all", STORY, PROJECT);
  expect(off.ok, JSON.stringify(off)).toBe(true);
  return off;
}

/** One preview call with a stubbed gate returning `gateResult`, and the review_preview events that call alone emitted. */
async function previewWith(dir, gateResult, { checkLease = ownerLease, extra = {}, gate = null, tests = noTests } = {}) {
  const runGate = vi.fn(gate ?? (async () => gateResult));
  const runTests = vi.fn(tests);
  const before = previewEvents().length;
  const res = await guardrailsReviewPreview(dir, { projectId: PROJECT, token: TOKEN, ...extra }, { checkLease, runGate, runTests });
  return { res, runGate, runTests, events: previewEvents().slice(before) };
}

/** One preview call through the REAL runOffRailEnforcementGate (no runGate stub); runTests is still stubbed. */
async function previewThroughRealGate(dir) {
  const runTests = vi.fn(noTests);
  const before = previewEvents().length;
  const res = await guardrailsReviewPreview(dir, { projectId: PROJECT, token: TOKEN }, { checkLease: ownerLease, runTests });
  return { res, runTests, events: previewEvents().slice(before) };
}

/** The raw outcome of one preview call, for one toEqual over several calls. */
const outcome = ({ res, runGate, runTests, events }) => ({
  ok: res.ok,
  reason: res.reason,
  reviewVerdict: res.reviewVerdict,
  gateCalls: runGate.mock.calls.length,
  testRuns: runTests.mock.calls.length,
  events: events.length,
});
const refused = (reason) => ({ ok: false, reason, reviewVerdict: undefined, gateCalls: 0, testRuns: 0, events: 0 });

// AC22 and AC23: fs.lstatSync is spied so the edit-target check's lstat of EDIT_UNREADABLE throws an injected error with
// no code, which the check reports as worktree_unreadable carrying that error (an ENOENT would be file_missing).
// guardrails-audit.mjs uses the same fs default object as this file's node:fs default. Only a call for that path made
// while approvedEditDivergence is on the stack throws, and each throw is counted (the positive control that the filter
// fired); every other call returns the real result. Error.stackTraceLimit is raised to at least 100 while the spy is
// installed. Both are restored in a finally and in afterEach.
let lstatSpy = null;
let savedLstatTraceLimit = null;
const editReadThrows = { count: 0 };

function failEditTargetRead() {
  const realLstat = fs.lstatSync;
  const suffix = `${path.sep}${EDIT_UNREADABLE.split("/").join(path.sep)}`;
  savedLstatTraceLimit = Error.stackTraceLimit;
  Error.stackTraceLimit = Math.max(Number(savedLstatTraceLimit) || 0, 100);
  lstatSpy = vi.spyOn(fs, "lstatSync").mockImplementation((p, ...rest) => {
    if (String(p).endsWith(suffix) && String(new Error().stack).includes("approvedEditDivergence")) {
      editReadThrows.count += 1;
      throw new Error(EDIT_READ_INJECTED);
    }
    return realLstat(p, ...rest);
  });
}

function restoreEditTargetRead() {
  if (lstatSpy) {
    lstatSpy.mockRestore();
    lstatSpy = null;
  }
  if (savedLstatTraceLimit !== null) {
    Error.stackTraceLimit = savedLstatTraceLimit;
    savedLstatTraceLimit = null;
  }
}

/** A session on EDIT_TARGETS in which work.txt and differs.md diverge and unreadable.md is written for the lstat spy to
 * fail. nested adds an unresolvable stage path, rogue an out-of-scope path. */
async function threeEntrySession({ nested = false, rogue = false } = {}) {
  const dir = makeProject({ edits: EDIT_TARGETS });
  await openSession(dir);
  put(dir, WORK, DIVERGED);
  put(dir, EDIT_DIFFERS, EDIT_DIVERGED);
  put(dir, EDIT_UNREADABLE, EDIT_UNREADABLE_TEXT);
  if (nested) addNestedRepo(dir);
  if (rogue) put(dir, ROGUE, ROGUE_TEXT);
  return dir;
}

/** A session in which work.txt diverges, returned with its start commit. nested and rogue as above. */
async function divergedSession({ nested = false, rogue = false } = {}) {
  const dir = makeProject();
  await openSession(dir);
  const head = headOf(dir);
  put(dir, WORK, DIVERGED);
  if (nested) addNestedRepo(dir);
  if (rogue) put(dir, ROGUE, ROGUE_TEXT);
  return { dir, head };
}

/** The AC7 fixture: work.txt equals its approved block, beside an out-of-scope path. */
async function conformingScopeSession() {
  const dir = makeProject();
  await openSession(dir);
  put(dir, WORK, APPROVED);
  put(dir, ROGUE, ROGUE_TEXT);
  return dir;
}

/**
 * One rks_guardrails_on call and the console.warn lines that call alone wrote (warnSpy must be installed). editRead makes
 * the edit-target check's lstat of unreadable.md throw, editsError makes the edit block parser throw that message,
 * checkThrows makes the approved-block comparison throw m.injected, and inputsError makes the ship's first approved-block
 * input binding throw that message. Each is undone in a finally.
 */
async function onWith(dir, { editRead = false, editsError = null, checkThrows = false, inputsError = null } = {}) {
  const from = warnSpy.mock.calls.length;
  if (editRead) failEditTargetRead();
  if (inputsError !== null) failApprovedBlockInputs(inputsError);
  m.editsError = editsError;
  m.throwFor = checkThrows ? WORK : null;
  let res = null;
  try {
    res = await guardrailsOn(dir, {}, PROJECT);
  } finally {
    m.throwFor = null;
    m.editsError = null;
    restoreEditTargetRead();
    restoreApprovedBlockInputs();
  }
  return { res, lines: warnSpy.mock.calls.slice(from).map((c) => c.map(String).join(" ")) };
}

describe("an aborted off-rail build reports every issue it can find", () => {
  beforeEach(() => {
    savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "rks-sweep-home-"));
    process.env.HOME = tmpHome;
    process.env.USERPROFILE = tmpHome;
    process.env.XDG_CONFIG_HOME = path.join(tmpHome, ".config");
    m.runGitPR.mockClear();
    m.runStagingMerge.mockClear();
    m.runCycleComplete.mockClear();
    m.commitAndEmbed.mockClear();
    m.throwFor = null;
    m.seen = 0;
    m.thrown = 0;
    inputsThrows.count = 0;
    m.injected = CHECK_INJECTED;
    m.editsError = null;
    m.editsThrown = 0;
    editReadThrows.count = 0;
    // The note path is resolved from the project root, never from a vault configured on this machine.
    vi.stubEnv("DENDRON_VAULT_PATH", "");
    vi.stubEnv("ROUTEKIT_NOTES_DIR", "");
  });

  afterEach(() => {
    m.throwFor = null;
    m.injected = CHECK_INJECTED;
    m.editsError = null;
    restoreEditTargetRead();
    if (warnSpy) {
      warnSpy.mockRestore();
      warnSpy = null;
    }
    restoreApprovedBlockInputs();
    for (const k of ENV_KEYS) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
    for (const d of fixtureDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
    fs.rmSync(tmpHome, { recursive: true, force: true });
    vi.unstubAllEnvs();
  });

  it("AC1 a preview whose approved-block check fails still calls the gate once and reports what it found", async () => {
    const dir = makeProject();
    await openSession(dir);
    const head = headOf(dir);
    put(dir, WORK, DIVERGED);

    const { res, runGate } = await previewWith(dir, GATE_BLOCK);

    expect(runGate).toHaveBeenCalledTimes(1);
    expect(runGate.mock.calls[0][0]).toMatchObject({ gate: "preview", workingTreeReview: true, previewReview: true });
    expect(runGate.mock.calls[0][0].workingTreeChange.changedFiles).toContain(WORK);
    // The check's haltReason wins; the gate's own verdict and haltReason are reported beside it. toStrictEqual, not
    // toEqual: a forbidden key present with the value undefined still fails.
    expect(res).toStrictEqual({
      ok: true,
      preview: true,
      problemId: STORY,
      reviewVerdict: "block",
      haltReason: DIVERGENCE,
      divergentFiles: DIVERGED_ENTRY.divergentFiles,
      onShip: "abort",
      routeTo: "po",
      storyId: STORY,
      gateReviewVerdict: "block",
      gateHaltReason: GATE_HALT,
      // No phaseAdvanceSuppression or phaseAdvanceNotice key: the ship halts before any phase advance. The gate
      // reported reviewed: true, so reviewFindings and reviewedRange are reported.
      acCoverage: AC_COVERAGE,
      reviewFindings: [FINDING],
      diffTruncation: DIFF_TRUNCATION,
      reviewedRange: { from: head, to: WORKING_TREE },
      message: expect.any(String),
    });
    // Every gate clause is derived from the gate result and the preview's own runner count (AC17).
    expect(res.message).toContain(reviewedClause("block"));
    expect(res.message).toContain(NO_RUNNER);
  }, 30_000);

  it("AC2 a passing gate never turns a failed approved-block check into anything but block", async () => {
    const dir = makeProject();
    await openSession(dir);
    put(dir, WORK, APPROVED);
    const control = await previewWith(dir, GATE_PASS);
    put(dir, WORK, DIVERGED);
    const blocked = await previewWith(dir, GATE_PASS);

    // Positive control: the same passing gate on the conforming target reaches the response as pass.
    expect(control.runGate).toHaveBeenCalledTimes(1);
    expect(control.res.reviewVerdict).toBe("pass");
    expect(blocked.runGate).toHaveBeenCalledTimes(1);
    expect(blocked.res.gateReviewVerdict).toBe("pass");
    expect(blocked.res.gateHaltReason).toBeNull();
    expect(blocked.res.reviewVerdict).toBe("block");
    expect(blocked.res.haltReason).toBe(DIVERGENCE);
  }, 30_000);

  it("AC3 every preview call that is not refused emits exactly one guardrails.review_preview event", async () => {
    const dir = makeProject();
    await openSession(dir);
    put(dir, WORK, APPROVED);
    const passing = await previewWith(dir, GATE_PASS);
    put(dir, WORK, DIVERGED);
    const blocked = await previewWith(dir, GATE_PASS);

    expect(passing.events).toHaveLength(1);
    expect(passing.events[0][1]).toBe(PROJECT);
    expect(passing.events[0][2]).toEqual({ problemId: STORY, verdict: "pass", suppressionReason: null });
    expect(blocked.events).toHaveLength(1);
    expect(blocked.events[0][1]).toBe(PROJECT);
    expect(blocked.events[0][2]).toEqual({ problemId: STORY, verdict: "block", suppressionReason: null, haltReason: DIVERGENCE });
  }, 30_000);

  it("AC4 a blocked preview stages, commits and discards nothing, and its only file request is the preview test report", async () => {
    const dir = makeProject();
    await openSession(dir);
    put(dir, WORK, DIVERGED);
    const head = headOf(dir);
    const before = repoBytes(dir);
    const checkLease = vi.fn(ownerLease);
    // The gate is stubbed, but it calls the preview's REAL runner once, as runOffRailEnforcementGate does on its
    // reviewer path. The runner's runTests is stubbed and writes nothing, and ensureTelemetryStorage is the global
    // mock. The byte comparison below covers every file in the fixture repo outside .git, plus the index and HEAD;
    // it observes nothing outside the fixture repo. The two named exceptions are the telemetry event (AC3; in
    // production its directory is set by the first ensureTelemetryStorage call in the process that configured it)
    // and the test report a real run writes; the report is observed as the request the runner makes: its name,
    // and no reportDir, so a real run resolves its path under .rks/ in the root the gate passes to the runner.
    const reportRequests = [];
    const gate = async (opts) => {
      opts.runner(opts.projectRoot, { testPaths: [WORK], timeout: 1_000 });
      return GATE_PASS;
    };
    const tests = (root, opts) => {
      reportRequests.push(opts?.collectTestResults);
      return noTests();
    };

    const { res, runGate, runTests } = await previewWith(dir, GATE_PASS, { checkLease, gate, tests });

    // Got past the approved-block check to the gate, so this is the new path, not the old early return.
    expect(runGate).toHaveBeenCalledTimes(1);
    expect(runTests).toHaveBeenCalledTimes(1);
    expect(reportRequests).toEqual([{ reportName: PREVIEW_TESTS_REPORT_NAME }]);
    expect(PREVIEW_TESTS_REPORT_NAME).toBe("offrail-review-preview-test-results.json");
    expect(res.reviewVerdict).toBe("block");
    expect(res.haltReason).toBe(DIVERGENCE);
    // The runner count is the preview's own observation: one call, which the stub reported as skipped.
    expect(res.message).toContain(runnerClause(1, 1));
    expect(repoBytes(dir)).toBe(before);
    expect(allAbortPatches(dir)).toEqual([]);
    expect(fs.existsSync(path.join(dir, ".rks", "state", "offrail-halts", STORY))).toBe(false);
    expect(fs.readFileSync(path.join(dir, WORK), "utf8")).toBe(DIVERGED);
    expect(headOf(dir)).toBe(head);
    expect(stagedPaths(dir)).toBe("");
    expect(m.commitAndEmbed).not.toHaveBeenCalled();
    expect(checkLease).toHaveBeenCalledTimes(1);
    expect(checkLease.mock.calls[0][0]).toEqual({ projectRoot: dir, token: TOKEN });
  }, 30_000);

  it("AC5 a preview whose approved-block check passes returns the unchanged response", async () => {
    const dir = makeProject();
    await openSession(dir);
    const head = headOf(dir);
    put(dir, WORK, APPROVED);

    const { res, runGate } = await previewWith(dir, GATE_PASS);

    expect(runGate).toHaveBeenCalledTimes(1);
    expect(res).toStrictEqual({
      ok: true,
      preview: true,
      problemId: STORY,
      reviewVerdict: "pass",
      phaseAdvanceSuppression: null,
      phaseAdvanceNotice: null,
      haltReason: null,
      acCoverage: AC_COVERAGE,
      reviewFindings: [FINDING],
      diffTruncation: DIFF_TRUNCATION,
      reviewedRange: { from: head, to: WORKING_TREE },
      message: PASS_PREVIEW_MESSAGE,
      // backlog.feat.phase-repair-enforcement-approval-signed: the non-halted return reports enforcementApproval, null
      // when no review finding has category enforcement_modification (FINDING has no category).
      enforcementApproval: null,
    });
    expect(Object.keys(res).filter((k) => k.startsWith("gate"))).toEqual([]);
  }, 30_000);

  it("AC5b the session, owner, scope and no-change refusals call no gate and run no tests", async () => {
    const noSession = makeProject();
    put(noSession, WORK, DIVERGED);
    const noSessionCall = await previewWith(noSession, GATE_PASS);

    const owned = makeProject();
    await openSession(owned);
    put(owned, WORK, DIVERGED);
    const notOwnerCall = await previewWith(owned, GATE_PASS, { checkLease: () => ({ status: "none" }) });
    // Positive control: the same diverging session with the owner lease gets past every refusal to the gate.
    const control = await previewWith(owned, GATE_PASS);
    fs.rmSync(path.join(owned, ".rks", "active-scope.json"));
    const noScopeCall = await previewWith(owned, GATE_PASS);

    const unchanged = makeProject();
    await openSession(unchanged);
    const noChangesCall = await previewWith(unchanged, GATE_PASS);

    const refusals = [noSessionCall, notOwnerCall, noScopeCall, noChangesCall].map(outcome);

    expect(outcome(control)).toEqual({ ok: true, reason: undefined, reviewVerdict: "block", gateCalls: 1, testRuns: 0, events: 1 });
    expect(refusals).toEqual([
      refused("no_active_offrail_session"),
      refused("not_off_rail_owner"),
      refused("no_scope"),
      refused("no_changes"),
    ]);
  }, 60_000);

  it("AC6 an out_of_scope_changes halt also reports a diverging create target in alsoFound and changes nothing", async () => {
    const dir = makeProject();
    await openSession(dir);
    const head = headOf(dir);
    put(dir, WORK, DIVERGED);
    put(dir, ROGUE, ROGUE_TEXT);

    const res = await guardrailsOn(dir, {}, PROJECT);

    expect(res.ok).toBe(true);
    expect(res.haltReason).toBe(OUT_OF_SCOPE);
    expect(res.shipOutcome).toBe(HALTED);
    expect(res.autoShipped).toBe(false);
    expect(res.alsoFound).toEqual([DIVERGED_ENTRY]);
    expect(res.message).toBe(`${scopeHaltMessage([ROGUE])} Also found: ${DIVERGENCE} (${WORK} (line ${DIFF_LINE})).`);
    expect(res.abort).toBeUndefined();
    expect(res.buildAborted).toBeUndefined();
    expect(allAbortPatches(dir)).toEqual([]);
    expect(fs.readFileSync(path.join(dir, WORK), "utf8")).toBe(DIVERGED);
    expect(fs.readFileSync(path.join(dir, ROGUE), "utf8")).toBe(ROGUE_TEXT);
    expect(headOf(dir)).toBe(head);
    expect(stagedPaths(dir)).toBe("");
    expect(offRailBranches(dir)).toBe("");
    expect(m.commitAndEmbed).not.toHaveBeenCalled();
    // No PR or merge mock is asserted: guardrails-audit.mjs never calls either. No off-rail branch (above) shows the
    // ship never started, so nothing was merged or pushed.
  }, 30_000);

  it("AC7 an out_of_scope_changes halt whose approved-block check passes has no alsoFound key", async () => {
    const dir = makeProject();
    await openSession(dir);
    put(dir, WORK, APPROVED);
    put(dir, ROGUE, ROGUE_TEXT);
    m.seen = 0;

    const res = await guardrailsOn(dir, {}, PROJECT);
    const seen = m.seen;

    // The approved-block check ran at this halt (it read the approved blocks) and passed.
    expect(seen).toBeGreaterThan(0);
    expect(res.haltReason).toBe(OUT_OF_SCOPE);
    expect(res.autoShipped).toBe(false);
    expect(Object.keys(res)).not.toContain("alsoFound");
    expect(res.message).toBe(scopeHaltMessage([ROGUE]));
    // Invariant, not evidence: the target conforms, so no abort could rewrite it.
    expect(fs.readFileSync(path.join(dir, WORK), "utf8")).toBe(APPROVED);
    expect(stagedPaths(dir)).toBe("");
    expect(m.commitAndEmbed).not.toHaveBeenCalled();
  }, 30_000);

  it("AC7 a throwing approved-block check at the out_of_scope_changes halt is reported in alsoFound and the halt is unchanged", async () => {
    const dir = makeProject();
    await openSession(dir);
    const head = headOf(dir);
    put(dir, WORK, APPROVED);
    put(dir, ROGUE, ROGUE_TEXT);
    m.throwFor = WORK;

    warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const res = await guardrailsOn(dir, {}, PROJECT);
    m.throwFor = null;
    const thrown = m.thrown;
    const warnLines = warnSpy.mock.calls.map((c) => c.map(String).join(" "));
    const threwLines = warnLines.filter((l) => l.includes(CHECK_THREW_LOG) && l.includes(m.injected));

    // The check was reached and threw.
    expect(thrown).toBeGreaterThan(0);
    // R9: the caught failure is logged exactly once, and that line names no halt reason.
    expect(threwLines).toHaveLength(1);
    expect(threwLines[0]).toContain(STORY);
    expect([UNRESOLVABLE, OUT_OF_SCOPE, DIVERGENCE].filter((r) => threwLines[0].includes(r))).toEqual([]);
    expect(res.ok).toBe(true);
    expect(res.haltReason).toBe(OUT_OF_SCOPE);
    expect(res.autoShipped).toBe(false);
    expect(res.alsoFound).toEqual([{ check: "approved_block_conformance", error: m.injected }]);
    expect(res.message).toBe(`${scopeHaltMessage([ROGUE])} Also found: the approved-block check could not run (${m.injected}).`);
    // Invariants, not evidence: the target conforms, so no abort can run or rewrite it.
    expect(allAbortPatches(dir)).toEqual([]);
    expect(headOf(dir)).toBe(head);
    expect(stagedPaths(dir)).toBe("");
    expect(fs.readFileSync(path.join(dir, WORK), "utf8")).toBe(APPROVED);
    expect(m.commitAndEmbed).not.toHaveBeenCalled();
  }, 30_000);

  it("AC8 CLAUDE.md step 3 tells the Dispatcher to sweep for every issue before it aborts", () => {
    const seqAt = CLAUDE_MD.indexOf("**Off-rail build sequence**");
    const stepAt = seqAt === -1 ? -1 : CLAUDE_MD.indexOf("\n3. Read the story note", seqAt);
    const nextAt = stepAt === -1 ? -1 : CLAUDE_MD.indexOf("\n4. ", stepAt + 1);
    const step3 = nextAt === -1 ? "" : CLAUDE_MD.slice(stepAt, nextAt);
    const missing = STEP3_PHRASES.filter((p) => !step3.includes(p));

    expect(seqAt).toBeGreaterThan(-1);
    expect(step3.length).toBeGreaterThan(0);
    // Checks this file's own list against AC8's count; it is not evidence about CLAUDE.md.
    expect(STEP3_PHRASES).toHaveLength(35);
    expect(missing).toEqual([]);
    // ARCH round 1 Item 1: the tier configs set bail: 1, so the sweep must pass --bail=0, never run "without" it.
    expect(step3).not.toContain("without `--bail`");
    // ARCH, story version 2, Item 10: the preview does not always run the tests and the review, so step 3 must not
    // say it does.
    expect(step3).not.toContain("it still runs the tests and the review");
  });

  it("AC9 the CLAUDE.md halt paragraph is unchanged byte for byte", () => {
    const seqAt = CLAUDE_MD.indexOf("**Off-rail build sequence**");

    expect(CLAUDE_MD.split(`\n${HALT_PARAGRAPH}\n`).length - 1).toBe(1);
    expect(CLAUDE_MD.indexOf(HALT_PARAGRAPH)).toBeGreaterThan(seqAt);
    expect(seqAt).toBeGreaterThan(-1);
  });

  it("AC10 the Cursor rule is a fresh render of CLAUDE.md and carries the step 3 sweep", () => {
    const rule = fs.readFileSync(path.join(ROOT, SHELL_CURSOR_RULE_REL), "utf8");

    expect(syncShellCursorRule({ repoRoot: ROOT, check: true })).toEqual({ status: "unchanged" });
    expect(rule.slice(rule.length - CLAUDE_MD.length)).toBe(CLAUDE_MD);
    expect(rule).toContain(SWEEP_LEAD);
  });

  it("AC11 no option, environment variable or project.json key skips the added check or changes a decision", async () => {
    const dir = makeProject({
      projectExtra: { approvedBlockConformance: false, approvedBlockCheck: { enabled: false }, alsoFound: false },
    });
    await openSession(dir);
    for (const k of OVERRIDE_ENV) process.env[k] = "1";
    put(dir, WORK, DIVERGED);
    const pre = await previewWith(dir, GATE_PASS, { extra: { skipApprovedBlockCheck: true, allowDivergence: true, force: true } });
    put(dir, ROGUE, ROGUE_TEXT);

    const res = await guardrailsOn(dir, {
      skipApprovedBlockCheck: true,
      skipAlsoFound: true,
      allowDivergence: true,
      force: true,
    }, PROJECT);

    expect(pre.runGate).toHaveBeenCalledTimes(1);
    expect(pre.res.reviewVerdict).toBe("block");
    expect(pre.res.haltReason).toBe(DIVERGENCE);
    expect(res.haltReason).toBe(OUT_OF_SCOPE);
    expect(res.autoShipped).toBe(false);
    expect(res.alsoFound).toEqual([DIVERGED_ENTRY]);
    expect(allAbortPatches(dir)).toEqual([]);
    expect(m.commitAndEmbed).not.toHaveBeenCalled();
  }, 30_000);

  it("AC12 a preview keeps looking past an unresolvable stage path and reports the divergence in alsoFound", async () => {
    const dir = makeProject();
    await openSession(dir);
    const head = headOf(dir);
    put(dir, WORK, DIVERGED);
    const nested = addNestedRepo(dir);
    // Precondition: git lists the nested repository as ONE entry ending in "/".
    expect(statusEntries(dir)).toContain(`?? ${NESTED}`);

    const { res, runGate, events } = await previewWith(dir, GATE_PASS);

    expect(runGate).toHaveBeenCalledTimes(1);
    expect(res.ok).toBe(true);
    expect(res.reviewVerdict).toBe("block");
    expect(res.haltReason).toBe(UNRESOLVABLE);
    expect(res.unresolvablePaths).toEqual([NESTED]);
    expect(res.storyId).toBe(STORY);
    expect(res.alsoFound).toEqual([DIVERGED_ENTRY]);
    expect(["onShip", "routeTo", "divergentFiles"].filter((k) => k in res)).toEqual([]);
    expect(res.gateReviewVerdict).toBe("pass");
    expect(res.acCoverage).toEqual(AC_COVERAGE);
    expect(res.reviewFindings).toEqual([FINDING]);
    expect(res.reviewedRange).toEqual({ from: head, to: WORKING_TREE });
    expect(res.message).toContain(` Also found: ${DIVERGENCE} (${WORK} (line ${DIFF_LINE})).`);
    expect(events).toHaveLength(1);
    expect(events[0][2]).toEqual({ problemId: STORY, verdict: "block", suppressionReason: null, haltReason: UNRESOLVABLE });
    expect(fs.readFileSync(path.join(nested, "inner.txt"), "utf8")).toBe(INNER);
  }, 30_000);

  it("AC13 a block with no listed change is returned without the gate, and never as no_changes", async () => {
    const blocked = makeProject();
    await openSession(blocked);
    addNestedRepo(blocked);
    // Precondition: no allowedFiles path exists, so no listed file changed.
    expect(fs.existsSync(path.join(blocked, WORK))).toBe(false);
    const blockedCall = await previewWith(blocked, GATE_PASS);

    // Control: the same fixture with no unresolvable path and no change is the unchanged no_changes refusal.
    const unchanged = makeProject();
    await openSession(unchanged);
    const control = await previewWith(unchanged, GATE_PASS);

    expect(outcome(control)).toEqual(refused("no_changes"));
    expect(outcome(blockedCall)).toEqual({ ok: true, reason: undefined, reviewVerdict: "block", gateCalls: 0, testRuns: 0, events: 1 });
    expect(blockedCall.res.haltReason).toBe(UNRESOLVABLE);
    expect(blockedCall.res.unresolvablePaths).toEqual([NESTED]);
    expect("reason" in blockedCall.res).toBe(false);
    expect(blockedCall.res.message.slice(-NO_GATE.length)).toBe(NO_GATE);
    expect(Object.keys(blockedCall.res).filter((k) => k.startsWith("gate") || k === "acCoverage" || k === "diffTruncation" || UNREVIEWED_ABSENT_KEYS.includes(k))).toEqual([]);
  }, 60_000);

  it("AC14 the approved_block_path_unresolvable halt also reports a diverging create target in alsoFound and discards nothing", async () => {
    const dir = makeProject();
    await openSession(dir);
    const head = headOf(dir);
    put(dir, WORK, DIVERGED);
    const nested = addNestedRepo(dir);
    expect(statusEntries(dir)).toContain(`?? ${NESTED}`);

    warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const res = await guardrailsOn(dir, {}, PROJECT);
    const haltLines = warnSpy.mock.calls.map((c) => c.map(String).join(" ")).filter((l) => l.includes(UNRESOLVABLE));

    expect(res.ok).toBe(true);
    expect(res.haltReason).toBe(UNRESOLVABLE);
    expect(res.shipOutcome).toBe(HALTED);
    expect(res.autoShipped).toBe(false);
    expect(res.unresolvablePaths).toEqual([NESTED]);
    expect(res.alsoFound).toEqual([DIVERGED_ENTRY]);
    const alsoSentence = ` Also found: ${DIVERGENCE} (${WORK} (line ${DIFF_LINE})).`;
    expect(res.message.slice(-alsoSentence.length)).toBe(alsoSentence);
    expect("abort" in res).toBe(false);
    expect(res.buildAborted).toBeUndefined();
    expect(res.routeTo).toBeUndefined();
    expect(res.divergentFiles).toBeUndefined();
    expect(haltLines).toHaveLength(1);
    expect(allAbortPatches(dir)).toEqual([]);
    expect(headOf(dir)).toBe(head);
    expect(stagedPaths(dir)).toBe("");
    expect(offRailBranches(dir)).toBe("");
    expect(m.commitAndEmbed).not.toHaveBeenCalled();
    expect(fs.readFileSync(path.join(dir, WORK), "utf8")).toBe(DIVERGED);
    expect(fs.readFileSync(path.join(nested, "inner.txt"), "utf8")).toBe(INNER);
  }, 30_000);

  it("AC15 an out_of_scope_changes halt reports an unresolvable stage path and a diverging create target in the ship's order", async () => {
    const dir = makeProject();
    await openSession(dir);
    put(dir, WORK, DIVERGED);
    const nested = addNestedRepo(dir);
    put(dir, ROGUE, ROGUE_TEXT);

    const res = await guardrailsOn(dir, {}, PROJECT);

    expect(res.haltReason).toBe(OUT_OF_SCOPE);
    expect(res.autoShipped).toBe(false);
    expect(res.alsoFound).toEqual([
      { haltReason: UNRESOLVABLE, unresolvablePaths: [NESTED] },
      DIVERGED_ENTRY,
    ]);
    expect(res.message).toBe(
      `${scopeHaltMessage([ROGUE])} Also found: ${UNRESOLVABLE} (${JSON.stringify(NESTED)}). Also found: ${DIVERGENCE} (${WORK} (line ${DIFF_LINE})).`,
    );
    expect("abort" in res).toBe(false);
    expect(allAbortPatches(dir)).toEqual([]);
    expect(stagedPaths(dir)).toBe("");
    expect(fs.readFileSync(path.join(dir, WORK), "utf8")).toBe(DIVERGED);
    expect(fs.readFileSync(path.join(dir, ROGUE), "utf8")).toBe(ROGUE_TEXT);
    expect(fs.readFileSync(path.join(nested, "inner.txt"), "utf8")).toBe(INNER);
    expect(m.commitAndEmbed).not.toHaveBeenCalled();
  }, 30_000);

  it("AC16 the out_of_scope_changes halt compares the same input the ship halts on, a staged-then-deleted create target included", async () => {
    const dir = makeProject({ extraCreates: [GONE] });
    await openSession(dir);
    const head = headOf(dir);
    put(dir, WORK, APPROVED);
    put(dir, GONE, DIVERGED);
    git(dir, "add", "--", GONE);
    fs.rmSync(path.join(dir, GONE));
    put(dir, ROGUE, ROGUE_TEXT);
    // Preconditions: the stage-set listing holds gone.txt (status AD); the changed-set listing does not.
    expect(statusEntries(dir)).toContain(`AD ${GONE}`);
    expect(git(dir, "diff", "--name-only", "-z", head).stdout.split("\0")).not.toContain(GONE);

    const res = await guardrailsOn(dir, {}, PROJECT);
    const named = (res.alsoFound ?? []).flatMap((e) => (e.divergentFiles ?? []).map((d) => d.path));

    expect(res.haltReason).toBe(OUT_OF_SCOPE);
    expect(res.autoShipped).toBe(false);
    expect(res.alsoFound).toHaveLength(1);
    expect(res.alsoFound[0].haltReason).toBe(DIVERGENCE);
    expect(named).toEqual([GONE]);
    expect(allAbortPatches(dir)).toEqual([]);
    expect(m.commitAndEmbed).not.toHaveBeenCalled();
  }, 30_000);

  it("AC17 a blocked preview's message reports only what its gate and runner observed", async () => {
    const dir = makeProject();
    await openSession(dir);
    put(dir, WORK, DIVERGED);

    // The REAL runOffRailEnforcementGate: the fixture's review policy is enabled: false, so it skips the review
    // and calls no runner.
    const skipped = await previewThroughRealGate(dir);
    // A stubbed gate reporting no completed review (the reviewer-unavailable shape).
    const unavailable = await previewWith(dir, GATE_UNAVAILABLE);
    // A stubbed gate that rejects (ARCH, story version 4, Item 10): the block is kept and the message says the gate
    // threw. Its console.warn line is silenced here and counted under AC18.
    warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const threw = await previewWith(dir, null, { gate: rejectingGate });
    const claims = [skipped.res.message, unavailable.res.message, threw.res.message]
      .flatMap((msg) => UNOBSERVED_CLAIMS.filter((c) => msg.includes(c)));

    expect(skipped.res.ok).toBe(true);
    expect(skipped.res.reviewVerdict).toBe("block");
    expect(skipped.res.haltReason).toBe(DIVERGENCE);
    expect(skipped.res.gateReviewVerdict).toBe("skipped");
    // R1/R8: a skipped review reports no reviewedRange and no reviewFindings, and a blocked preview no phase-advance key.
    expect(UNREVIEWED_ABSENT_KEYS.filter((k) => k in skipped.res)).toEqual([]);
    expect(skipped.res.acCoverage).toBeNull();
    expect(skipped.res.message).toContain(skippedClause("policy_disabled"));
    expect(skipped.res.message).toContain(NO_RUNNER);
    expect(skipped.res.message).not.toContain("which reported a completed review");
    expect(skipped.runTests).not.toHaveBeenCalled();
    expect(skipped.events).toHaveLength(1);
    expect(unavailable.runGate).toHaveBeenCalledTimes(1);
    expect(unavailable.res.reviewVerdict).toBe("block");
    expect(unavailable.res.gateReviewVerdict).toBe(UNAVAILABLE);
    expect(UNREVIEWED_ABSENT_KEYS.filter((k) => k in unavailable.res)).toEqual([]);
    expect(unavailable.res.message).toContain(unreviewedClause(UNAVAILABLE));
    expect(unavailable.res.message).toContain(NO_RUNNER);
    expect(threw.runGate).toHaveBeenCalledTimes(1);
    expect(threw.res.reviewVerdict).toBe("block");
    expect(threw.res.gateError).toBe(GATE_THREW);
    expect(UNREVIEWED_ABSENT_KEYS.filter((k) => k in threw.res)).toEqual([]);
    expect(threw.res.message).toContain(threwClause(GATE_THREW));
    expect(threw.res.message).toContain(NO_RUNNER);
    expect(claims).toEqual([]);
  }, 30_000);

  it("AC18 a gate that throws after an approved-block finding still returns the block with gateError, and never a pass", async () => {
    const dir = makeProject();
    await openSession(dir);
    const head = headOf(dir);
    put(dir, WORK, DIVERGED);
    // Control: a conforming session has no finding, so the same rejecting gate is not caught and the preview call
    // rejects, as it does today. It never resolves to a pass.
    const control = makeProject();
    await openSession(control);
    put(control, WORK, APPROVED);
    const controlGate = vi.fn(rejectingGate);

    warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { res, runGate, runTests, events } = await previewWith(dir, null, { gate: rejectingGate });
    const controlCall = guardrailsReviewPreview(
      control,
      { projectId: PROJECT, token: TOKEN },
      { checkLease: ownerLease, runGate: controlGate, runTests: vi.fn(noTests) },
    );
    await expect(controlCall).rejects.toThrow(GATE_THREW);
    // Collected after both calls, so the count also shows the control wrote no gate-threw line.
    const threwLines = warnSpy.mock.calls
      .map((c) => c.map(String).join(" "))
      .filter((l) => l.includes(PREVIEW_GATE_THREW_LOG) && l.includes(GATE_THREW));

    expect(res).toStrictEqual({
      ok: true,
      preview: true,
      problemId: STORY,
      reviewVerdict: "block",
      haltReason: DIVERGENCE,
      divergentFiles: DIVERGED_ENTRY.divergentFiles,
      onShip: "abort",
      routeTo: "po",
      storyId: STORY,
      // No gate field: the gate threw, so no gate result exists to report.
      gateError: GATE_THREW,
      message: expect.any(String),
    });
    expect(runGate).toHaveBeenCalledTimes(1);
    expect(runTests).not.toHaveBeenCalled();
    expect(controlGate).toHaveBeenCalledTimes(1);
    expect(events).toHaveLength(1);
    expect(events[0][2]).toEqual({ problemId: STORY, verdict: "block", suppressionReason: null, haltReason: DIVERGENCE });
    expect(res.message).toContain(threwClause(GATE_THREW));
    expect(res.message).toContain(NO_RUNNER);
    expect(threwLines).toHaveLength(1);
    expect(threwLines[0]).toContain(STORY);
    expect(HALT_REASONS.filter((r) => threwLines[0].includes(r))).toEqual([]);
    expect(allAbortPatches(dir)).toEqual([]);
    expect(headOf(dir)).toBe(head);
    expect(stagedPaths(dir)).toBe("");
    expect(fs.readFileSync(path.join(dir, WORK), "utf8")).toBe(DIVERGED);
    expect(m.commitAndEmbed).not.toHaveBeenCalled();
  }, 60_000);

  it("AC19 a thrown comparison keeps the unresolvable finding and is reported in alsoFound", async () => {
    const dir = makeProject();
    await openSession(dir);
    put(dir, WORK, DIVERGED);
    addNestedRepo(dir);
    // Precondition: git lists the nested repository as ONE entry ending in "/".
    expect(statusEntries(dir)).toContain(`?? ${NESTED}`);
    m.throwFor = WORK;

    warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { res, runGate, events } = await previewWith(dir, GATE_PASS);
    m.throwFor = null;
    const thrown = m.thrown;
    const threwLines = warnSpy.mock.calls
      .map((c) => c.map(String).join(" "))
      .filter((l) => l.includes(PREVIEW_CHECK_THREW_LOG) && l.includes(m.injected));

    // The comparison was reached and threw.
    expect(thrown).toBeGreaterThan(0);
    expect(res.ok).toBe(true);
    expect(res.reviewVerdict).toBe("block");
    expect(res.haltReason).toBe(UNRESOLVABLE);
    expect(res.unresolvablePaths).toEqual([NESTED]);
    expect(res.storyId).toBe(STORY);
    expect(res.alsoFound).toEqual([{ check: "approved_block_conformance", error: m.injected }]);
    expect(["onShip", "routeTo", "divergentFiles"].filter((k) => k in res)).toEqual([]);
    expect(runGate).toHaveBeenCalledTimes(1);
    expect(events).toHaveLength(1);
    expect(events[0][2]).toEqual({ problemId: STORY, verdict: "block", suppressionReason: null, haltReason: UNRESOLVABLE });
    expect(res.message).toContain(` Also found: the approved-block check could not run (${m.injected}).`);
    expect(threwLines).toHaveLength(1);
    expect(threwLines[0]).toContain(STORY);
    expect(HALT_REASONS.filter((r) => threwLines[0].includes(r))).toEqual([]);
  }, 30_000);

  it("AC20 a thrown comparison with no other finding blocks the preview and never passes", async () => {
    const dir = makeProject();
    await openSession(dir);
    put(dir, WORK, DIVERGED);
    m.throwFor = WORK;

    warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { res, runGate, events } = await previewWith(dir, GATE_PASS);
    m.throwFor = null;
    const thrown = m.thrown;
    const threwLines = warnSpy.mock.calls
      .map((c) => c.map(String).join(" "))
      .filter((l) => l.includes(PREVIEW_CHECK_THREW_LOG) && l.includes(m.injected));
    const prefix = "PREVIEW ONLY \u2014 nothing was staged, committed or discarded. "
      + `The read-only approved-block conformance check threw (${m.injected}), so it is not known whether `
      + "rks_guardrails_on would halt on an approved block.";

    expect(thrown).toBeGreaterThan(0);
    expect(res.ok).toBe(true);
    // Fail closed: the passing gate does not turn a check that could not run into a pass.
    expect(res.reviewVerdict).toBe("block");
    expect(res.gateReviewVerdict).toBe("pass");
    expect(res.check).toBe("approved_block_conformance");
    expect(res.error).toBe(m.injected);
    expect(["haltReason", "onShip", "routeTo", "alsoFound", "reason"].filter((k) => k in res)).toEqual([]);
    expect(runGate).toHaveBeenCalledTimes(1);
    expect(events).toHaveLength(1);
    expect(events[0][2]).toEqual({ problemId: STORY, verdict: "block", suppressionReason: null, haltReason: null });
    expect(res.message.slice(0, prefix.length)).toBe(prefix);
    expect(threwLines).toHaveLength(1);
    expect(threwLines[0]).toContain(STORY);
    expect(HALT_REASONS.filter((r) => threwLines[0].includes(r))).toEqual([]);
  }, 30_000);

  it("AC21 the ship's two approved-block bindings are caught before the out_of_scope_changes halt and rethrown only after both halts", () => {
    // A source check beside the two runtime AC21 tests below: it pins where the bindings, their catch, the halts
    // and the rethrow sit in guardrailsOn; the runtime tests observe what happens when the first binding throws.
    const onAt = AUDIT_SRC.indexOf("export async function guardrailsOn");
    const onSrc = onAt === -1 ? "" : AUDIT_SRC.slice(onAt);
    const bindAt = onSrc.indexOf(INPUT_BINDING);
    const tryAt = bindAt === -1 ? -1 : onSrc.lastIndexOf("try {", bindAt);
    const catchAt = bindAt === -1 ? -1 : onSrc.indexOf("} catch (err) {", bindAt);
    const catchEnd = catchAt === -1 ? -1 : onSrc.indexOf("\n    }\n", catchAt);
    const scopeHaltAt = onSrc.indexOf(`response.haltReason = "${OUT_OF_SCOPE}"`);
    const unresolvableHaltAt = onSrc.indexOf(`response.haltReason = "${UNRESOLVABLE}"`);
    const rethrowAt = onSrc.indexOf(INPUT_RETHROW);
    const compareAt = onSrc.indexOf("const conformance = checkApprovedBlockConformance(");
    const catchBlock = catchAt === -1 || catchEnd === -1 ? "" : onSrc.slice(catchAt, catchEnd);
    const inputWarnLines = onSrc.split("\n").filter((l) => l.includes(INPUTS_LOG));
    const anchors = [onAt, bindAt, tryAt, catchAt, catchEnd, scopeHaltAt, unresolvableHaltAt, rethrowAt, compareAt];
    // conformanceAlsoFound reports an input error instead of comparing: the runtime tests cannot see this, because
    // the input is empty and the comparison would return before reading any approved block.
    const alsoFoundAt = onSrc.indexOf("const conformanceAlsoFound = () => {");
    const inputGuardAt = alsoFoundAt === -1 ? -1 : onSrc.indexOf("if (approvedBlockInputError !== null) {", alsoFoundAt);
    const inputsEntryAt = alsoFoundAt === -1 ? -1 : onSrc.indexOf('return { check: "approved_block_inputs"', alsoFoundAt);
    const alsoCompareAt = alsoFoundAt === -1 ? -1 : onSrc.indexOf("checkApprovedBlockConformance(", alsoFoundAt);

    expect(anchors.filter((i) => i === -1)).toEqual([]);
    expect(onSrc.split(INPUT_BINDING).length - 1).toBe(1);
    expect(onSrc.slice(tryAt + "try {".length, bindAt).trim()).toBe("unresolvablePaths =");
    expect(catchEnd).toBeLessThan(scopeHaltAt);
    expect(catchBlock.split("console.warn(").length - 1).toBe(1);
    expect(catchBlock).toContain(INPUTS_LOG);
    expect(inputWarnLines).toHaveLength(1);
    expect(HALT_REASONS.filter((r) => (inputWarnLines[0] ?? "").includes(r))).toEqual([]);
    expect(onSrc.split(INPUT_RETHROW).length - 1).toBe(1);
    expect(scopeHaltAt).toBeLessThan(unresolvableHaltAt);
    expect(unresolvableHaltAt).toBeLessThan(rethrowAt);
    expect(rethrowAt).toBeLessThan(compareAt);
    expect(onSrc.split("console.warn(approvedBlockHaltLogLine(").length - 1).toBe(1);
    expect([alsoFoundAt, inputGuardAt, inputsEntryAt, alsoCompareAt].filter((i) => i === -1)).toEqual([]);
    expect(onSrc.split("const conformanceAlsoFound = () => {").length - 1).toBe(1);
    expect(inputGuardAt).toBeLessThan(inputsEntryAt);
    expect(inputsEntryAt).toBeLessThan(alsoCompareAt);
  });

  it("AC21 a throwing approved-block input binding is reported at the out_of_scope_changes halt, which it never loses", async () => {
    const dir = makeProject();
    await openSession(dir);
    const head = headOf(dir);
    put(dir, WORK, APPROVED);
    put(dir, ROGUE, ROGUE_TEXT);

    warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    failApprovedBlockInputs();
    let res = null;
    try {
      res = await guardrailsOn(dir, {}, PROJECT);
    } finally {
      restoreApprovedBlockInputs();
    }
    const lines = injectedInputWarnLines();

    // Positive control: the stack filter fired inside approvedBlockUnresolvablePaths, exactly once.
    expect(inputsThrows.count).toBe(1);
    expect(res.ok).toBe(true);
    expect(res.haltReason).toBe(OUT_OF_SCOPE);
    expect(res.shipOutcome).toBe(HALTED);
    expect(res.autoShipped).toBe(false);
    expect(res.alsoFound).toEqual([{ check: "approved_block_inputs", error: INPUTS_INJECTED }]);
    expect(res.message).toBe(`${scopeHaltMessage([ROGUE])} Also found: the approved-block inputs could not be computed (${INPUTS_INJECTED}).`);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(STORY);
    expect(HALT_REASONS.filter((r) => lines[0].includes(r))).toEqual([]);
    // Invariants, not evidence for AC21: no abort can run on an empty or conforming input, and the file bytes and
    // HEAD cannot show whether the comparison ran. The evidence is alsoFound, the warn line, the staged paths, the
    // off-rail branch and commitAndEmbed.
    expect(allAbortPatches(dir)).toEqual([]);
    expect(headOf(dir)).toBe(head);
    expect(stagedPaths(dir)).toBe("");
    expect(offRailBranches(dir)).toBe("");
    expect(fs.readFileSync(path.join(dir, WORK), "utf8")).toBe(APPROVED);
    expect(fs.readFileSync(path.join(dir, ROGUE), "utf8")).toBe(ROGUE_TEXT);
    expect(m.commitAndEmbed).not.toHaveBeenCalled();
  }, 30_000);

  it("AC21 a throwing approved-block input binding with no halt to report it rejects the ship before anything is staged", async () => {
    const dir = makeProject();
    await openSession(dir);
    const head = headOf(dir);
    put(dir, WORK, APPROVED);

    warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    failApprovedBlockInputs();
    let rejection = null;
    try {
      await guardrailsOn(dir, {}, PROJECT);
    } catch (err) {
      rejection = err;
    } finally {
      restoreApprovedBlockInputs();
    }
    const lines = injectedInputWarnLines();

    // Positive control: the stack filter fired inside approvedBlockUnresolvablePaths, exactly once.
    expect(inputsThrows.count).toBe(1);
    expect(rejection).not.toBeNull();
    expect(rejection?.message).toBe(INPUTS_INJECTED);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(STORY);
    expect(HALT_REASONS.filter((r) => lines[0].includes(r))).toEqual([]);
    // Invariants, not evidence for AC21: no abort can run on an empty or conforming input, and the file bytes and
    // HEAD cannot show whether the comparison ran. The evidence is the rejection, the warn line, the staged paths,
    // the off-rail branch and commitAndEmbed.
    expect(allAbortPatches(dir)).toEqual([]);
    expect(headOf(dir)).toBe(head);
    expect(stagedPaths(dir)).toBe("");
    expect(offRailBranches(dir)).toBe("");
    expect(fs.readFileSync(path.join(dir, WORK), "utf8")).toBe(APPROVED);
    expect(m.commitAndEmbed).not.toHaveBeenCalled();
  }, 30_000);

  it("AC22 a blocked preview's approved-block lead states what the comparison observed for every entry", async () => {
    // A create entry, a content_differs edit entry, and an edit entry carrying a reason and an observed error.
    const threeDir = await threeEntrySession();
    failEditTargetRead();
    let divergence = null;
    try {
      divergence = await previewWith(threeDir, GATE_PASS);
    } finally {
      restoreEditTargetRead();
    }
    const readThrows = editReadThrows.count;
    // An approved source that is unavailable with an observed error: the edit block parser throws for the check's call.
    const { dir: sourceDir, head } = await divergedSession();
    m.editsError = EDITS_INJECTED;
    let source = null;
    try {
      source = await previewWith(sourceDir, GATE_PASS);
    } finally {
      m.editsError = null;
    }
    const editsThrown = m.editsThrown;

    // Positive controls: the lstat filter fired exactly once inside the edit-target check, and the parser was reached.
    expect(readThrows).toBe(1);
    expect(editsThrown).toBeGreaterThan(0);
    expect(divergence.runGate).toHaveBeenCalledTimes(1);
    expect(divergence.res.haltReason).toBe(DIVERGENCE);
    expect(divergence.res.divergentFiles).toEqual(THREE_ENTRIES);
    expect(divergence.res.message).toBe(
      `${PREVIEW_PREFIX}${abortLead(DIVERGENCE)} 3 target(s) differ from the approved blocks in story ${STORY} as committed at `
      + `the session start: ${THREE_NAMED}. ${completedTail("pass")}`,
    );
    expect(source.runGate).toHaveBeenCalledTimes(1);
    expect(source.res.haltReason).toBe(SOURCE_UNAVAILABLE);
    expect(source.res.approvedBlockSource).toEqual(expect.objectContaining({ cause: EDIT_BLOCKS_CAUSE, commit: head }));
    expect(source.res.approvedBlockSourceError).toBe(EDITS_INJECTED);
    expect([source.res.onShip, source.res.routeTo]).toEqual(["abort", "po"]);
    expect(source.res.message).toBe(
      `${PREVIEW_PREFIX}${abortLead(SOURCE_UNAVAILABLE)} The approved source of story ${STORY} is unavailable (${EDIT_BLOCKS_CAUSE}): `
      + `${EDIT_BLOCKS_OBSERVED}: ${EDITS_INJECTED}. ${completedTail("pass")}`,
    );
  }, 60_000);

  it("AC23 a blocked preview's Also found sentence states what was observed for each approved-block entry", async () => {
    // The same two findings, each reported in alsoFound beside an unresolvable stage path.
    const threeDir = await threeEntrySession({ nested: true });
    failEditTargetRead();
    let divergence = null;
    try {
      divergence = await previewWith(threeDir, GATE_PASS);
    } finally {
      restoreEditTargetRead();
    }
    const readThrows = editReadThrows.count;
    const { dir: sourceDir, head } = await divergedSession({ nested: true });
    m.editsError = EDITS_INJECTED;
    let source = null;
    try {
      source = await previewWith(sourceDir, GATE_PASS);
    } finally {
      m.editsError = null;
    }
    const editsThrown = m.editsThrown;

    expect(readThrows).toBe(1);
    expect(editsThrown).toBeGreaterThan(0);
    expect(divergence.res.haltReason).toBe(UNRESOLVABLE);
    expect(divergence.res.unresolvablePaths).toEqual([NESTED]);
    expect(divergence.res.alsoFound).toEqual([{ haltReason: DIVERGENCE, divergentFiles: THREE_ENTRIES }]);
    expect(divergence.res.message).toBe(`${PREVIEW_PREFIX}${UNRESOLVABLE_LEAD} Also found: ${DIVERGENCE} (${THREE_NAMED}). ${completedTail("pass")}`);
    expect(source.res.haltReason).toBe(UNRESOLVABLE);
    expect(source.res.alsoFound).toEqual([sourceEntry(head)]);
    expect(source.res.message).toBe(`${PREVIEW_PREFIX}${UNRESOLVABLE_LEAD} Also found: ${SOURCE_CLAUSE}. ${completedTail("pass")}`);
  }, 60_000);

  it("AC23 the out_of_scope_changes and approved_block_path_unresolvable halts state what was observed for each approved-block entry", async () => {
    warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const scopeThree = await onWith(await threeEntrySession({ rogue: true }), { editRead: true });
    const scopeThreeThrows = editReadThrows.count;
    const unresolvableThree = await onWith(await threeEntrySession({ nested: true }), { editRead: true });
    const bothThrows = editReadThrows.count;
    const scopeSource = await divergedSession({ rogue: true });
    const scopeSourceRun = await onWith(scopeSource.dir, { editsError: EDITS_INJECTED });
    const unresolvableSource = await divergedSession({ nested: true });
    const unresolvableSourceRun = await onWith(unresolvableSource.dir, { editsError: EDITS_INJECTED });
    const scopeLinesOf = (run) => run.lines.filter((l) => l.startsWith(SCOPE_HALT_LOG));
    const unresolvableLinesOf = (run) => run.lines.filter((l) => l.startsWith(UNRESOLVABLE_HALT_LOG));
    const runs = [scopeThree, unresolvableThree, scopeSourceRun, unresolvableSourceRun];

    // Positive controls: the lstat filter fired once in each edit-target session, and the parser was reached.
    expect([scopeThreeThrows, bothThrows]).toEqual([1, 2]);
    expect(m.editsThrown).toBeGreaterThan(0);
    expect(runs.map((r) => [r.res.haltReason, r.res.autoShipped, "abort" in r.res])).toEqual([
      [OUT_OF_SCOPE, false, false],
      [UNRESOLVABLE, false, false],
      [OUT_OF_SCOPE, false, false],
      [UNRESOLVABLE, false, false],
    ]);
    expect(scopeThree.res.alsoFound).toEqual([{ haltReason: DIVERGENCE, divergentFiles: THREE_ENTRIES }]);
    expect(scopeThree.res.message).toBe(`${scopeHaltMessage([ROGUE])} Also found: ${DIVERGENCE} (${THREE_NAMED}).`);
    expect(unresolvableThree.res.alsoFound).toEqual([{ haltReason: DIVERGENCE, divergentFiles: THREE_ENTRIES }]);
    expect(unresolvableThree.res.message).toBe(`${UNRESOLVABLE_HALT_MESSAGE} Also found: ${DIVERGENCE} (${THREE_NAMED}).`);
    expect(scopeSourceRun.res.alsoFound).toEqual([sourceEntry(scopeSource.head)]);
    expect(scopeSourceRun.res.message).toBe(`${scopeHaltMessage([ROGUE])} Also found: ${SOURCE_CLAUSE}.`);
    expect(unresolvableSourceRun.res.alsoFound).toEqual([sourceEntry(unresolvableSource.head)]);
    expect(unresolvableSourceRun.res.message).toBe(`${UNRESOLVABLE_HALT_MESSAGE} Also found: ${SOURCE_CLAUSE}.`);
    // AC24: each halt's one stderr line ends with the same clause.
    expect([
      scopeLinesOf(scopeThree),
      unresolvableLinesOf(unresolvableThree),
      scopeLinesOf(scopeSourceRun),
      unresolvableLinesOf(unresolvableSourceRun),
    ]).toEqual([
      [`${SCOPE_HALT_LOG}; alsoFound: ${DIVERGENCE} (${THREE_NAMED})`],
      [`${UNRESOLVABLE_HALT_LOG}; alsoFound: ${DIVERGENCE} (${THREE_NAMED})`],
      [`${SCOPE_HALT_LOG}; alsoFound: ${SOURCE_CLAUSE}`],
      [`${UNRESOLVABLE_HALT_LOG}; alsoFound: ${SOURCE_CLAUSE}`],
    ]);
  }, 120_000);

  it("AC24 an out_of_scope_changes halt writes one stderr line naming every alsoFound entry, and none without alsoFound", async () => {
    warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    // AC6: one divergence entry. AC15: an unresolvable entry, then a divergence entry.
    const one = await onWith((await divergedSession({ rogue: true })).dir);
    const two = await onWith((await divergedSession({ nested: true, rogue: true })).dir);
    // AC7 (throwing): the check entry. AC21 (a): the inputs entry.
    const throwing = await onWith(await conformingScopeSession(), { checkThrows: true });
    const inputs = await onWith(await conformingScopeSession(), { inputsError: INPUTS_INJECTED });
    const inputsFired = inputsThrows.count;
    // Control, the AC7 passing fixture: no alsoFound, so no scope-halt line.
    const control = await onWith(await conformingScopeSession());
    const scopeLinesOf = (run) => run.lines.filter((l) => l.startsWith(SCOPE_HALT_LOG));
    const reported = [one, two, throwing, inputs];

    expect(inputsFired).toBe(1);
    expect(m.thrown).toBeGreaterThan(0);
    expect(reported.map((r) => r.res.haltReason)).toEqual([OUT_OF_SCOPE, OUT_OF_SCOPE, OUT_OF_SCOPE, OUT_OF_SCOPE]);
    expect(reported.map(scopeLinesOf)).toEqual([
      [`${SCOPE_HALT_LOG}; alsoFound: ${DIVERGENCE} (${WORK} (line ${DIFF_LINE}))`],
      [`${SCOPE_HALT_LOG}; alsoFound: ${UNRESOLVABLE} (${JSON.stringify(NESTED)}); ${DIVERGENCE} (${WORK} (line ${DIFF_LINE}))`],
      [`${SCOPE_HALT_LOG}; alsoFound: the approved-block check could not run (${CHECK_INJECTED})`],
      [`${SCOPE_HALT_LOG}; alsoFound: the approved-block inputs could not be computed (${INPUTS_INJECTED})`],
    ]);
    // Each clause equals the matching Also found sentence of the same response, without " Also found: " and ".".
    expect(reported.map((r) => scopeLinesOf(r)[0])).toEqual(
      reported.map((r) => `${SCOPE_HALT_LOG}; alsoFound: ${alsoFoundClauses(r.res.message).join("; ")}`),
    );
    // The line names no out-of-scope path.
    expect(reported.flatMap(scopeLinesOf).filter((l) => l.includes(ROGUE))).toEqual([]);
    expect(control.res.haltReason).toBe(OUT_OF_SCOPE);
    expect("alsoFound" in control.res).toBe(false);
    expect(scopeLinesOf(control)).toEqual([]);
  }, 120_000);

  it("AC24 the approved_block_path_unresolvable halt line ends with every alsoFound entry, and is today's line without one", async () => {
    warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    // AC14: the halt with a diverging create target beside it.
    const diverged = await onWith((await divergedSession({ nested: true })).dir);
    // Control: the same halt with a conforming create target, so no alsoFound.
    const controlDir = makeProject();
    await openSession(controlDir);
    put(controlDir, WORK, APPROVED);
    addNestedRepo(controlDir);
    const control = await onWith(controlDir);
    const haltLinesOf = (run) => run.lines.filter((l) => l.startsWith(UNRESOLVABLE_HALT_LOG));

    expect(diverged.res.haltReason).toBe(UNRESOLVABLE);
    expect(diverged.res.alsoFound).toEqual([DIVERGED_ENTRY]);
    expect(haltLinesOf(diverged)).toEqual([`${UNRESOLVABLE_HALT_LOG}; alsoFound: ${DIVERGENCE} (${WORK} (line ${DIFF_LINE}))`]);
    // The clause equals the message's Also found sentence without " Also found: " and ".".
    expect(haltLinesOf(diverged)).toEqual([`${UNRESOLVABLE_HALT_LOG}; alsoFound: ${alsoFoundClauses(diverged.res.message).join("; ")}`]);
    // Still exactly one warn line names approved_block_path_unresolvable (AC14): the suffix is on that same line.
    expect(diverged.lines.filter((l) => l.includes(UNRESOLVABLE))).toHaveLength(1);
    expect(control.res.haltReason).toBe(UNRESOLVABLE);
    expect("alsoFound" in control.res).toBe(false);
    expect(haltLinesOf(control)).toEqual([UNRESOLVABLE_HALT_LOG]);
  }, 60_000);

  it("AC25 an Error with an empty message is reported as Error, never as an empty string", async () => {
    warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const warnedFrom = (from) => warnSpy.mock.calls.slice(from).map((c) => c.map(String).join(" "));
    // Every injected error below carries an empty message.
    m.injected = "";
    // AC20: the preview's thrown comparison with no other finding.
    const { dir: previewDir } = await divergedSession();
    const previewFrom = warnSpy.mock.calls.length;
    m.throwFor = WORK;
    let checked = null;
    try {
      checked = await previewWith(previewDir, GATE_PASS);
    } finally {
      m.throwFor = null;
    }
    const previewLines = warnedFrom(previewFrom).filter((l) => l.includes(PREVIEW_CHECK_THREW_LOG));
    // AC7 (throwing): the ship's read-only comparison at the out_of_scope_changes halt.
    const shipped = await onWith(await conformingScopeSession(), { checkThrows: true });
    // AC18: a stub gate that rejects after an approved-block finding.
    const { dir: gateDir } = await divergedSession();
    const gateFrom = warnSpy.mock.calls.length;
    const gated = await previewWith(gateDir, null, { gate: async () => { throw new Error(""); } });
    const gateLines = warnedFrom(gateFrom).filter((l) => l.includes(PREVIEW_GATE_THREW_LOG));
    // AC21 (a): the ship's first approved-block input binding.
    const inputs = await onWith(await conformingScopeSession(), { inputsError: "" });
    const thrown = m.thrown;
    const endsWithEmpty = (lines) => lines.map((l) => l.endsWith(`; error: ${EMPTY_ERROR}`));

    expect(thrown).toBeGreaterThan(0);
    expect(inputsThrows.count).toBe(1);
    expect([checked.res.reviewVerdict, checked.res.check, checked.res.error]).toEqual(["block", "approved_block_conformance", EMPTY_ERROR]);
    expect(endsWithEmpty(previewLines)).toEqual([true]);
    expect(shipped.res.haltReason).toBe(OUT_OF_SCOPE);
    expect(shipped.res.alsoFound).toEqual([{ check: "approved_block_conformance", error: EMPTY_ERROR }]);
    expect(shipped.res.message).toBe(`${scopeHaltMessage([ROGUE])} Also found: the approved-block check could not run (${EMPTY_ERROR}).`);
    expect(endsWithEmpty(shipped.lines.filter((l) => l.includes(CHECK_THREW_LOG)))).toEqual([true]);
    expect(gated.res.reviewVerdict).toBe("block");
    expect(gated.res.gateError).toBe(EMPTY_ERROR);
    expect(gated.res.message).toContain(threwClause(EMPTY_ERROR));
    expect(["gateReviewVerdict", "gateHaltReason", "acCoverage", "diffTruncation", ...UNREVIEWED_ABSENT_KEYS].filter((k) => k in gated.res)).toEqual([]);
    expect(endsWithEmpty(gateLines)).toEqual([true]);
    expect(inputs.res.haltReason).toBe(OUT_OF_SCOPE);
    expect(inputs.res.alsoFound).toEqual([{ check: "approved_block_inputs", error: EMPTY_ERROR }]);
    expect(inputs.res.message).toBe(`${scopeHaltMessage([ROGUE])} Also found: the approved-block inputs could not be computed (${EMPTY_ERROR}).`);
    expect(endsWithEmpty(inputs.lines.filter((l) => l.includes(INPUTS_LOG)))).toEqual([true]);
  }, 120_000);
});
