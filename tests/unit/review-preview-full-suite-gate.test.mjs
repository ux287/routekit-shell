// backlog.fix.review-preview-runs-full-suite-gate: rks_guardrails_review_preview runs the ship's full-suite gate.
// Git fixtures are temp repos; every spawnSync passes timeout:. The gate's runner is an injected stub, so no
// vitest process is spawned. runFullSuiteGate and loadStoryTestFiles are wrapped pass-through so a test can
// count calls and inject a throw.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
// Read deliberately: AC11 asserts the guardrails.review_preview event on this stub's emit calls
// (VERDICTS entry in telemetry-global-mock-triage).
import { ensureTelemetryStorage } from "@routekit/telemetry";
import { guardrailsReviewPreview, PREVIEW_FULL_SUITE_REPORT_NAME } from "../../packages/mcp-rks/src/server/guardrails-audit.mjs";
import { runFullSuiteGate } from "../../packages/mcp-rks/src/exec/full-suite-gate.mjs";
import { approvedEditBlocks } from "../helpers/approved-edit-block.mjs";

const fsg = vi.hoisted(() => ({ calls: [], results: [], throwGate: null, throwStoryRead: null }));

vi.mock("../../packages/mcp-rks/src/exec/full-suite-gate.mjs", async (importOriginal) => {
  const real = await importOriginal();
  return {
    ...real,
    runFullSuiteGate: (projectRoot, options) => {
      fsg.calls.push({ projectRoot, options });
      if (fsg.throwGate) throw new Error(fsg.throwGate);
      const result = real.runFullSuiteGate(projectRoot, options);
      fsg.results.push(result);
      return result;
    },
  };
});

vi.mock("../../packages/mcp-rks/src/shared/story-test-files.mjs", async (importOriginal) => {
  const real = await importOriginal();
  return {
    ...real,
    loadStoryTestFiles: (...args) => {
      if (fsg.throwStoryRead) throw new Error(fsg.throwStoryRead);
      return real.loadStoryTestFiles(...args);
    },
  };
});

const STORY = "backlog.fix.preview-full-suite-fixture";
const BASE = "base\n";
const WRITTEN = "approved edit\n";
const DIVERGED = "diverged edit\n";
const STORY_TEST = "tests/unit/story-own.test.mjs";
const NEW_FAILURE = "tests/unit/guard.test.mjs > guard > fails now";
const ENABLED = { fullSuiteGate: { enabled: true } };
const TODAY_MESSAGE =
  "PREVIEW ONLY — nothing was committed, recorded or changed. rks_guardrails_on runs its own review again at ship time and can differ (the reviewer is a model and the tree can change). Fix any notCovered criterion before shipping.";
const NO_TESTS_SENTENCE = "The preview's test runner was not called, so the preview ran no tests.";
const SUITE_FINDING = { haltReason: "full_suite_gate", reason: "new_failures", newFailures: [NEW_FAILURE] };
const GUARD_TEST = "tests/unit/guard.test.mjs";
const FIXTURE_TEST_SOURCE = "// fixture test file\n";
const SCOPED = { fullSuiteGate: { enabled: true, testPaths: [GUARD_TEST] } };
const NOTHING_STAGED = "When nothing is staged at ship time, rks_guardrails_on runs this gate without the story's testFiles.";
const NESTED = "templates/generic/.routekit/hooks/nested/";
const NO_GATE_SENTENCE = "No listed file has changed, so the gate was not called: nothing was reviewed and the preview ran no tests.";

const git = (cwd, ...args) =>
  spawnSync("git", ["-c", "user.email=qa@example.invalid", "-c", "user.name=qa", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8", timeout: 15_000 });
const put = (dir, rel, text) => {
  fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), text);
};

const dirs = [];

/**
 * An untracked nested git repository (one commit) under the ship-artifact prefix templates/generic/.routekit/hooks/.
 * git lists it as ONE entry ending in a slash, which approvedBlockUnresolvablePaths reports, so the preview has an
 * approved_block_path_unresolvable finding while no allowedFiles path changed.
 */
function addNestedRepo(dir) {
  const nested = path.join(dir, NESTED);
  fs.mkdirSync(nested, { recursive: true });
  git(nested, "init", "-q");
  put(nested, "inner.txt", "inner\n");
  git(nested, "add", "-A");
  git(nested, "commit", "-q", "-m", "inner");
  return nested;
}

/**
 * A temp repo with an open off-rail session over allowed.txt. The story note approves BASE -> WRITTEN for
 * allowed.txt. projectJson undefined writes no .rks/project.json; a string is written verbatim. written null
 * leaves allowed.txt unchanged; sessionProblemId null writes a session record with no problemId. files maps extra
 * repo-relative paths to their content, committed with the base.
 */
function makeFixture({ projectJson, sessionProblemId = STORY, written = WRITTEN, testFiles = null, files = {} } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "preview-full-suite-"));
  dirs.push(dir);
  git(dir, "init", "-q");
  put(dir, "allowed.txt", BASE);
  for (const [rel, text] of Object.entries(files)) put(dir, rel, text);
  if (projectJson !== undefined) {
    put(dir, ".rks/project.json", typeof projectJson === "string" ? projectJson : JSON.stringify(projectJson));
  }
  const tf = testFiles ? `testFiles:\n${testFiles.map((t) => `  - ${t}`).join("\n")}\n` : "";
  const approved = approvedEditBlocks([{ path: "allowed.txt", base: BASE, written: WRITTEN }]);
  put(dir, `notes/${STORY}.md`, `---\nid: "${STORY}"\ntitle: "fixture"\nphase: "arch-approved"\ntargetFiles:\n  - path: "allowed.txt"\n    op: "edit"\n${tf}---\n\n## Acceptance Criteria\n\n- AC1 does a thing\n\n${approved}`);
  git(dir, "add", "-f", ".");
  git(dir, "commit", "-q", "-m", "base");
  const headCommit = git(dir, "rev-parse", "HEAD").stdout.trim();
  put(dir, ".rks/active-scope.json", JSON.stringify({ writeMode: "scoped", problemId: STORY, allowedFiles: ["allowed.txt"] }) + "\n");
  const session = {
    sessionId: "sess-full-suite",
    startedAt: new Date().toISOString(),
    headCommit,
    branch: "main",
    reason: "fixture",
    ...(sessionProblemId ? { problemId: sessionProblemId } : {}),
  };
  put(dir, ".rks/guardrails-off-sessions.jsonl", JSON.stringify(session) + "\n");
  if (written !== null) put(dir, "allowed.txt", written);
  return dir;
}

const ownerLease = () => ({ status: "held", holderKey: "offrail:fixture", store: "disk", offRail: true });

/** A runProjectTests-shaped result of a whole-suite run whose failing node ids are `failed`. */
const suiteRun = (failed) => () => ({
  exitCode: failed.length > 0 ? 1 : 0,
  command: { cmd: "npx", args: ["vitest", "run"] },
  output: "",
  testResults: {
    available: true,
    source: "json",
    passed: ["tests/unit/guard.test.mjs > guard > passes"],
    failed,
    failing: [],
    error: [],
    skipped: [],
  },
});

/** A runProjectTests-shaped result of a scoped run over GUARD_TEST and STORY_TEST in which NEW_FAILURE fails. */
const scopedRun = () => ({
  exitCode: 1,
  command: { cmd: "npx", args: ["vitest", "run", GUARD_TEST, STORY_TEST] },
  output: "",
  testResults: {
    available: true,
    source: "json",
    passed: [`${STORY_TEST} > own > passes`],
    failed: [NEW_FAILURE],
    failing: [],
    error: [],
    skipped: [],
  },
});

const passingReview = () => ({ steps: [], reviewVerdict: "pass", reviewed: true, reviewFindings: [] });

const previewEvents = () =>
  ensureTelemetryStorage("/x").emit.mock.calls.filter((c) => c[0] === "guardrails.review_preview");

/** One preview call with a stubbed gate review and an injected runner; events are the ones this call emitted. */
async function preview(dir, { review = passingReview, runTests = vi.fn(suiteRun([NEW_FAILURE])) } = {}) {
  const runGate = vi.fn(async () => review());
  const before = previewEvents().length;
  const res = await guardrailsReviewPreview(dir, { projectId: "preview-full-suite", token: "tok" }, { checkLease: ownerLease, runGate, runTests });
  return { res, runGate, runTests, events: previewEvents().slice(before) };
}

beforeEach(() => {
  fsg.calls.length = 0;
  fsg.results.length = 0;
  fsg.throwGate = null;
  fsg.throwStoryRead = null;
});

afterEach(() => {
  fsg.throwGate = null;
  fsg.throwStoryRead = null;
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("review preview runs the ship full-suite gate", () => {
  it("AC1 calls runFullSuiteGate once with gate beta arguments, the preview runner and its own report name", async () => {
    const dir = makeFixture({ projectJson: ENABLED, testFiles: [STORY_TEST] });
    const { res, runTests } = await preview(dir);
    expect(PREVIEW_FULL_SUITE_REPORT_NAME).toBe("offrail-review-preview-full-suite-gate-results.json");
    expect(fsg.calls.length).toBe(1);
    expect(fsg.calls[0].projectRoot).toBe(dir);
    expect(fsg.calls[0].options.extraTestPaths).toEqual([STORY_TEST]);
    expect(fsg.calls[0].options.runTests).toBe(runTests);
    expect(fsg.calls[0].options.reportName).toBe(PREVIEW_FULL_SUITE_REPORT_NAME);
    expect(runTests.mock.calls.length).toBe(1);
    expect(runTests.mock.calls[0][1].collectTestResults).toEqual({ reportName: PREVIEW_FULL_SUITE_REPORT_NAME });
    expect(fsg.results.length).toBe(1);
    expect(res.fullSuiteGate).toEqual(fsg.results[0]);
  });

  it("AC2 a blocking full-suite result after a passing review blocks the preview with full_suite_gate", async () => {
    const dir = makeFixture({ projectJson: ENABLED });
    const { res } = await preview(dir);
    expect({
      ok: res.ok,
      reviewVerdict: res.reviewVerdict,
      haltReason: res.haltReason,
      newFailures: res.newFailures,
      gateReviewVerdict: res.gateReviewVerdict,
    }).toEqual({ ok: true, reviewVerdict: "block", haltReason: "full_suite_gate", newFailures: [NEW_FAILURE], gateReviewVerdict: "pass" });
    expect(res.message).toContain("rks_guardrails_on would halt with full_suite_gate (new_failures) if it reaches this gate with the same result");
    expect(res.message).toContain(JSON.stringify(NEW_FAILURE));
    expect(res.message).toContain("on the working tree (the whole suite) and it blocked.");
    expect(res.message).toContain("rks_guardrails_on reaches this gate only when no earlier ship stage ends the ship first.");
    expect(res.message).not.toContain("plus the story's testFiles");
  });

  it("AC2 a review block that carries no haltReason leaves the full-suite gate as the halt", async () => {
    const dir = makeFixture({ projectJson: ENABLED });
    const review = () => ({ steps: [], reviewVerdict: "block", haltReason: null, reviewed: true, reviewFindings: [] });
    const { res } = await preview(dir, { review });
    expect({
      reviewVerdict: res.reviewVerdict,
      haltReason: res.haltReason,
      newFailures: res.newFailures,
      gateReviewVerdict: res.gateReviewVerdict,
      alsoFound: res.alsoFound ?? null,
    }).toEqual({ reviewVerdict: "block", haltReason: "full_suite_gate", newFailures: [NEW_FAILURE], gateReviewVerdict: "block", alsoFound: null });
    expect(res.message).toContain("rks_guardrails_on would halt with full_suite_gate (new_failures) if it reaches this gate with the same result");
  });

  it("AC3 a review halt keeps the lead and the full-suite finding is reported in alsoFound", async () => {
    const dir = makeFixture({ projectJson: ENABLED });
    const review = () => ({ steps: [], reviewVerdict: "block", haltReason: "review_blocked", reviewed: true, reviewFindings: [] });
    const { res } = await preview(dir, { review });
    expect(res.reviewVerdict).toBe("block");
    expect(res.haltReason).toBe("review_blocked");
    expect(res.alsoFound).toContainEqual(SUITE_FINDING);
    expect(res.message).toContain("Also found: full_suite_gate (new_failures)");
    expect(res.message).toContain(JSON.stringify(NEW_FAILURE));
    expect(res.message).not.toContain("rks_guardrails_on would halt with full_suite_gate");
  });

  it("AC4 after an approved-block finding the full-suite finding ends alsoFound", async () => {
    const dir = makeFixture({ projectJson: ENABLED, written: DIVERGED });
    const { res } = await preview(dir);
    expect(res.reviewVerdict).toBe("block");
    expect(res.haltReason).toBe("approved_block_divergence");
    expect(res.alsoFound.at(-1)).toEqual(SUITE_FINDING);
    expect(res.fullSuiteGate.reason).toBe("new_failures");
    expect(res.message).toContain("rks_guardrails_on would halt with approved_block_divergence");
    expect(res.message).toContain("Also found: full_suite_gate (new_failures)");
    expect(res.message).toContain(JSON.stringify(NEW_FAILURE));
    expect(res.message).not.toContain("rks_guardrails_on would halt with full_suite_gate");
  });

  it("AC4 the full-suite finding ends alsoFound when the gate review throws after an approved-block finding", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const dir = makeFixture({ projectJson: ENABLED, written: DIVERGED });
    const review = () => {
      throw new Error("gate boom");
    };
    const { res } = await preview(dir, { review });
    expect(res.reviewVerdict).toBe("block");
    expect(res.haltReason).toBe("approved_block_divergence");
    expect(res.gateError).toBe("gate boom");
    expect(res.alsoFound.at(-1)).toEqual(SUITE_FINDING);
    expect(res.fullSuiteGate.reason).toBe("new_failures");
    expect(res.message).toContain("Also found: full_suite_gate (new_failures)");
    expect(res.message).toContain(JSON.stringify(NEW_FAILURE));
    expect(res.message).not.toContain("rks_guardrails_on would halt with full_suite_gate");
  });

  it("AC5 an absent key, an absent project.json, a disabled gate and an unparseable project.json add nothing", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const observe = async (projectJson) => {
      const dir = makeFixture({ projectJson });
      const { res, runTests } = await preview(dir, { runTests: vi.fn(suiteRun([NEW_FAILURE])) });
      return {
        runTestsCalls: runTests.mock.calls.length,
        hasKey: "fullSuiteGate" in res,
        alsoFound: res.alsoFound ?? null,
        reviewVerdict: res.reviewVerdict,
        haltReason: res.haltReason,
        message: res.message,
      };
    };
    const observed = [
      await observe({ id: "fixture" }),
      await observe(undefined),
      await observe({ fullSuiteGate: { enabled: false } }),
      await observe("{ nope"),
    ];
    const none = { runTestsCalls: 0, hasKey: false, alsoFound: null, reviewVerdict: "pass", haltReason: null, message: TODAY_MESSAGE };
    expect(observed).toEqual([none, none, none, none]);
  });

  it("AC6 a misconfigured fullSuiteGate blocks the preview", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const dir = makeFixture({ projectJson: { fullSuiteGate: { enabled: "yes" } } });
    const { res, runTests } = await preview(dir);
    expect(runTests.mock.calls.length).toBe(0);
    expect(res.reviewVerdict).toBe("block");
    expect(res.haltReason).toBe("full_suite_gate");
    expect(res.fullSuiteGate.reason).toBe("misconfigured");
    expect(res.fullSuiteGate.ran).toBe(false);
    expect(res.message).toContain("full_suite_gate (misconfigured)");
    expect(res.message).toContain("the ship's full-suite gate did not run");
    expect(res.message).toContain("a gate that could not run never passes");
    expect(res.message).not.toContain("on the working tree");
    expect(res.message).not.toContain("and it blocked");
  });

  it("AC6 a throw from runFullSuiteGate is a blocked run_threw result", async () => {
    fsg.throwGate = "suite boom";
    const dir = makeFixture({ projectJson: ENABLED });
    const { res } = await preview(dir);
    expect(fsg.calls.length).toBe(1);
    expect(res.fullSuiteGate).toMatchObject({ ran: false, blocked: true, reason: "run_threw", threwIn: "runFullSuiteGate", detail: "suite boom" });
    expect(res.reviewVerdict).toBe("block");
    expect(res.haltReason).toBe("full_suite_gate");
    expect(res.message).toContain("a gate that could not run never passes");
    expect(res.message).not.toContain("on the working tree");
    expect(res.message).not.toContain("and it blocked");
    expect(res.message).not.toContain("rks_guardrails_on would halt with full_suite_gate");
  });

  it("AC6 a throw from the story testFiles read is a blocked run_threw result", async () => {
    fsg.throwStoryRead = "read boom";
    const dir = makeFixture({ projectJson: ENABLED });
    const { res } = await preview(dir);
    expect(fsg.calls.length).toBe(0);
    expect(res.fullSuiteGate).toMatchObject({ ran: false, blocked: true, reason: "run_threw", threwIn: "loadStoryTestFiles", detail: "read boom" });
    expect(res.reviewVerdict).toBe("block");
    expect(res.haltReason).toBe("full_suite_gate");
    expect(res.message).toContain("never called the ship's full-suite gate");
    expect(res.message).toContain("a gate that could not run never passes");
    expect(res.message).not.toContain("on the working tree");
    expect(res.message).not.toContain("and it blocked");
    expect(res.message).not.toContain("rks_guardrails_on would halt with full_suite_gate");
  });

  it("AC7 no listed file changed gives no_changes and the gate is not called", async () => {
    const dir = makeFixture({ projectJson: ENABLED, written: null });
    const { res, runGate } = await preview(dir);
    expect({ ok: res.ok, reason: res.reason }).toEqual({ ok: false, reason: "no_changes" });
    expect(fsg.calls.length).toBe(0);
    expect(runGate.mock.calls.length).toBe(0);
  });

  it("AC7 a finding with no listed file changed gives the gate-less block and the gate is not called", async () => {
    const dir = makeFixture({ projectJson: ENABLED, written: null });
    addNestedRepo(dir);
    // Positive control: the outer repo lists the nested repository as one untracked entry, and allowed.txt is unchanged.
    expect(git(dir, "status", "--porcelain", "-uall").stdout).toContain(`?? ${NESTED}`);
    expect(fs.readFileSync(path.join(dir, "allowed.txt"), "utf8")).toBe(BASE);
    const { res, runGate, runTests } = await preview(dir);
    expect(res.ok).toBe(true);
    expect(res.reviewVerdict).toBe("block");
    expect(res.haltReason).toBe("approved_block_path_unresolvable");
    expect(res.unresolvablePaths).toEqual([NESTED]);
    expect("fullSuiteGate" in res).toBe(false);
    expect("alsoFound" in res).toBe(false);
    expect(res.message.endsWith(NO_GATE_SENTENCE)).toBe(true);
    expect(runTests.mock.calls.length).toBe(0);
    expect(fsg.calls.length).toBe(0);
    expect(runGate.mock.calls.length).toBe(0);
  });

  it("AC9 a full-suite gate that applies and does not block keeps the review verdict and adds a closing sentence", async () => {
    const dir = makeFixture({ projectJson: ENABLED });
    const { res } = await preview(dir, { runTests: vi.fn(suiteRun([])) });
    expect(res.reviewVerdict).toBe("pass");
    expect(res.haltReason).toBe(null);
    expect(res.fullSuiteGate.reason).toBe("no_new_failures");
    expect(res.message.endsWith("which reported no_new_failures. rks_guardrails_on runs that gate again at ship time only if no earlier ship stage ends the ship first.")).toBe(true);
  });

  it("AC10 blocked path where the full-suite gate ran does not say the preview ran no tests", async () => {
    const dir = makeFixture({ projectJson: ENABLED, written: DIVERGED });
    const { res } = await preview(dir, { runTests: vi.fn(suiteRun([])) });
    expect(res.haltReason).toBe("approved_block_divergence");
    expect(res.fullSuiteGate.ran).toBe(true);
    expect(res.message).not.toContain("so the preview ran no tests");
    expect(res.message).toContain("the only tests this preview ran were the full-suite gate's");
    expect(res.message).toContain("which reported no_new_failures.");
    expect(res.message).not.toContain("runs that gate again at ship time");
  });

  it("AC10 blocked path where no full-suite gate ran keeps the existing no-tests sentence", async () => {
    const dir = makeFixture({ written: DIVERGED });
    const { res } = await preview(dir);
    expect(res.haltReason).toBe("approved_block_divergence");
    expect("fullSuiteGate" in res).toBe(false);
    expect(res.message).toContain(NO_TESTS_SENTENCE);
  });

  it("AC13 the full-suite sentence names the run scope from the result scope field", async () => {
    const full = await preview(makeFixture({ projectJson: ENABLED, testFiles: [STORY_TEST] }));
    const scoped = await preview(
      makeFixture({
        projectJson: SCOPED,
        testFiles: [STORY_TEST],
        files: { [GUARD_TEST]: FIXTURE_TEST_SOURCE, [STORY_TEST]: FIXTURE_TEST_SOURCE },
      }),
      { runTests: vi.fn(scopedRun) },
    );
    expect([full.res.fullSuiteGate.scope, scoped.res.fullSuiteGate.scope]).toEqual(["full", "paths"]);
    expect([full.res.haltReason, scoped.res.haltReason]).toEqual(["full_suite_gate", "full_suite_gate"]);
    expect(full.res.message).toContain("on the working tree (the whole suite) and it blocked.");
    expect(full.res.message).not.toContain(NOTHING_STAGED);
    expect(scoped.res.message).toContain("on the working tree (its configured testPaths plus the story's testFiles) and it blocked.");
    expect(scoped.res.message).toContain(NOTHING_STAGED);
  });

  it("AC11 the clean-path event carries haltReason full_suite_gate when the gate blocks", async () => {
    const dir = makeFixture({ projectJson: ENABLED });
    const { events } = await preview(dir);
    expect(events.length).toBe(1);
    expect(events[0][2]).toEqual({ problemId: STORY, verdict: "block", suppressionReason: null, haltReason: "full_suite_gate" });
  });

  it("AC11 the clean-path event keeps its present keys when the gate does not block or does not apply", async () => {
    const clean = await preview(makeFixture({ projectJson: ENABLED }), { runTests: vi.fn(suiteRun([])) });
    const inert = await preview(makeFixture({}));
    const payloads = [...clean.events, ...inert.events].map((c) => c[2]);
    expect(payloads.map((p) => Object.keys(p).sort())).toEqual([
      ["problemId", "suppressionReason", "verdict"],
      ["problemId", "suppressionReason", "verdict"],
    ]);
    expect(payloads.map((p) => p.verdict)).toEqual(["pass", "pass"]);
  });
});

describe("runFullSuiteGate reportName option", () => {
  it("AC8 absent or empty reportName keeps full-suite-gate-results.json and a given name is passed through", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "fsg-report-name-"));
    dirs.push(root);
    put(root, ".rks/project.json", JSON.stringify(ENABLED));
    const runTests = vi.fn(suiteRun([]));
    runFullSuiteGate(root, { runTests });
    runFullSuiteGate(root, { runTests, reportName: "" });
    runFullSuiteGate(root, { runTests, reportName: "x.json" });
    const opts = runTests.mock.calls.map((c) => c[1]);
    expect(opts.map((o) => o.collectTestResults)).toEqual([
      { reportName: "full-suite-gate-results.json" },
      { reportName: "full-suite-gate-results.json" },
      { reportName: "x.json" },
    ]);
    const rest = opts.map(({ collectTestResults: _report, ...other }) => other);
    expect(rest[0]).toEqual({ testPaths: null, timeout: 300000, bail: 0, routeAllTiers: true });
    expect(rest[1]).toEqual(rest[0]);
    expect(rest[2]).toEqual(rest[0]);
  });
});
