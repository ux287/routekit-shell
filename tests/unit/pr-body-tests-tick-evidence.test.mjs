// backlog.fix.pr-body-tests-tick-needs-evidence
// child_process is mocked: no git, gh or network process is ever started.
import { describe, it, expect, vi, beforeEach } from "vitest";
import fs from "node:fs";
import path from "node:path";

const state = vi.hoisted(() => ({ body: null }));

vi.mock("child_process", async (importOriginal) => ({
  ...(await importOriginal()),
  spawnSync: (cmd, args = []) => {
    if (cmd === "gh" && args[0] === "pr" && args[1] === "create") {
      state.body = args[args.indexOf("--body") + 1];
      return { status: 0, stdout: "https://example.test/pr/1\n", stderr: "" };
    }
    // runShip then stops at the PR lookup of runStagingMerge, after the body was sent.
    if (cmd === "gh") return { status: 1, stdout: "", stderr: "unexpected gh call" };
    const ok = (stdout = "") => ({ status: 0, stdout, stderr: "" });
    if (args[0] === "rev-parse") return ok("rks/x\n");
    if (args[0] === "rev-list") return ok("1\n");
    if (args[0] === "ls-remote") return ok("abc\trefs/heads/staging\n");
    if (args[0] === "remote") return ok("https://github.com/t/t.git\n");
    return ok();
  },
}));
vi.mock("../../packages/mcp-rks/src/server/git/git-utils.mjs", async (importOriginal) => ({
  ...(await importOriginal()),
  getCurrentBranch: () => "feature/test",
  isGuardrailsOffSession: () => true,
  updateBacklogStatus: () => ({ updated: false }),
}));

import { runGitPR } from "../../packages/mcp-rks/src/server/git/git-workflow.mjs";
import { loadTestResultsFromRun, runShip } from "../../packages/mcp-rks/src/server/git/git-ship.mjs";
import { makeTempDir } from "../helpers/tmp.mjs";

const STORY = "backlog.fix.example";
const OTHER = "backlog.fix.other";
const TICKED = "- [x] Tests pass locally";
const FAILED = "- [ ] Tests failed locally";
const SKIPPED = "- [ ] Tests skipped";
const NOT_RECORDED = "- [ ] Local test result not recorded";
const PASSING = { problemId: STORY, passed: true, passCount: 5, failCount: 0 };

let root;
beforeEach(() => {
  state.body = null;
  root = makeTempDir("pr-tick-evidence");
  // backlog.fix.ship-refuses-story-changed-since-arch (AC9): runGitPR (directly and through runShip)
  // refuses a linked story with no note, fail closed. The archived counterparts, with no ARCH approval,
  // pass the check; the mocked updateBacklogStatus keeps every later step as before.
  fs.mkdirSync(path.join(root, "notes"), { recursive: true });
  for (const id of ["fix.example", "fix.other"]) {
    fs.writeFileSync(path.join(root, "notes", `backlog.z_implemented.${id}.md`), `---\nid: "backlog.z_implemented.${id}"\n---\n\nbody\n`);
  }
});

async function render(opts) {
  const result = await runGitPR({ projectRoot: root, targetBranch: "staging", title: "t", ...opts });
  if (!result.ok || state.body === null) throw new Error(`PR body not captured: ${JSON.stringify(result)}`);
  return state.body;
}

// Every Test Plan line except the rks_exec line.
function planLines(body) {
  const lines = body.split("\n");
  const rest = lines.slice(lines.indexOf("## Test Plan") + 1);
  return rest.slice(0, rest.indexOf("")).filter((l) => l !== "- [x] Executed via rks_exec");
}

// The Test Results section up to the Test Plan heading, or null when there is none.
function section(body) {
  const lines = body.split("\n");
  const start = lines.indexOf("## Test Results");
  return start === -1 ? null : lines.slice(start, lines.indexOf("## Test Plan"));
}

const table = (status, tests, ...more) => ["## Test Results", "| Metric | Value |", "|--------|-------|", `| Status | ${status} |`, `| Tests | ${tests} |`, ...more, ""];
const SKIPPED_SECTION = ["## Test Results", "Tests skipped — paired test story.", ""];
const UNKNOWN = { passCount: null, failCount: null, countsUnavailableReason: "no_summary_line" };

async function shipBody(opts) {
  state.body = null;
  const result = await runShip({ projectRoot: root, message: "m", ...opts });
  if (state.body === null) throw new Error(`PR body not captured: ${JSON.stringify(result)}`);
  return state.body;
}

function writeRun(run) {
  const dir = path.join(root, ".rks", "runs", "20261201-000000_story");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "run.json"), JSON.stringify(run));
}

describe("runGitPR tests tick", () => {
  it("shows not recorded when there is no result", async () => {
    expect(planLines(await render({ problemId: STORY }))).toEqual([NOT_RECORDED]);
    expect(planLines(await render({ problemId: STORY, testResults: null }))).toEqual([NOT_RECORDED]);
  });

  it("ticks a passing result for the same story", async () => {
    expect(planLines(await render({ problemId: STORY, testResults: PASSING }))).toEqual([TICKED]);
    expect(planLines(await render({ problemId: STORY, testResults: { problemId: STORY, passCount: 5, failCount: 0 } }))).toEqual([TICKED]);
  });

  it("shows failed when passed is false, also with failCount 0 or unknown counts", async () => {
    expect(planLines(await render({ problemId: STORY, testResults: { ...PASSING, passed: false } }))).toEqual([FAILED]);
    expect(planLines(await render({ problemId: STORY, testResults: { ...PASSING, passed: false, passCount: null, failCount: null } }))).toEqual([FAILED]);
  });

  it("shows failed when failCount is above 0, also when passed is true or absent", async () => {
    expect(planLines(await render({ problemId: STORY, testResults: { ...PASSING, failCount: 2 } }))).toEqual([FAILED]);
    expect(planLines(await render({ problemId: STORY, testResults: { problemId: STORY, passCount: 5, failCount: 2 } }))).toEqual([FAILED]);
  });

  it("shows skipped for skipped tests, also when the record also says passed", async () => {
    expect(planLines(await render({ problemId: STORY, testResults: { problemId: STORY, testsSkipped: true } }))).toEqual([SKIPPED]);
    expect(planLines(await render({ problemId: STORY, testResults: { ...PASSING, testsSkipped: true } }))).toEqual([SKIPPED]);
  });

  it("does not tick unknown counts, also when passed is true", async () => {
    expect(planLines(await render({ problemId: STORY, testResults: { ...PASSING, passCount: null, failCount: null } }))).toEqual([NOT_RECORDED]);
    expect(planLines(await render({ problemId: STORY, testResults: { problemId: STORY, passed: true } }))).toEqual([NOT_RECORDED]);
    expect(planLines(await render({ problemId: STORY, testResults: { ...PASSING, failCount: null } }))).toEqual([NOT_RECORDED]);
  });

  it("does not tick zero tests, also when passed is true", async () => {
    expect(planLines(await render({ problemId: STORY, testResults: { ...PASSING, passCount: 0 } }))).toEqual([NOT_RECORDED]);
  });

  it("does not use a result from another story or from no named story", async () => {
    expect(planLines(await render({ problemId: STORY, testResults: { ...PASSING, problemId: OTHER } }))).toEqual([NOT_RECORDED]);
    expect(planLines(await render({ problemId: STORY, testResults: { passed: true, passCount: 5, failCount: 0 } }))).toEqual([NOT_RECORDED]);
    expect(planLines(await render({ problemId: STORY, testResults: { ...PASSING, problemId: OTHER, passed: false } }))).toEqual([NOT_RECORDED]);
  });

  it("never ticks a PR with no story", async () => {
    expect(planLines(await render({ reason: "hotfix", testResults: PASSING }))).toEqual([NOT_RECORDED]);
    expect(planLines(await render({ reason: "hotfix", testResults: { passed: true, passCount: 5, failCount: 0 } }))).toEqual([NOT_RECORDED]);
    expect(planLines(await render({ reason: "hotfix" }))).toEqual([NOT_RECORDED]);
  });

  it("changes no other body line", async () => {
    const body = (results, tick) => [
      "## Summary", `- Implements \`${STORY}\``, "", ...results,
      "## Test Plan", tick, "- [x] Executed via rks_exec", "", "🤖 Generated with RouteKit Shell",
    ].join("\n");
    expect(await render({ problemId: STORY, testResults: PASSING })).toBe(body(table("✅ Passed", "5 passed"), TICKED));
    expect(await render({ problemId: STORY, testResults: { ...PASSING, passed: false } })).toBe(body(table("❌ Failed", "5 passed"), FAILED));
    expect(await render({ problemId: STORY, testResults: { ...PASSING, problemId: OTHER } })).toBe(body([], NOT_RECORDED));
  });
});

describe("runGitPR results section", () => {
  it("shows Failed in the Status row when passed is false", async () => {
    const failed = { ...PASSING, passed: false };
    const { problemId: _id, ...noStory } = failed;
    expect(section(await render({ problemId: STORY, testResults: { ...failed, duration: "1.2s", runner: "vitest", attempts: 2 } })))
      .toEqual(table("❌ Failed", "5 passed", "| Duration | 1.2s |", "| Runner | vitest |", "| Attempts | 2 |"));
    expect(section(await render({ problemId: STORY, testResults: { ...failed, failCount: 2 } }))).toEqual(table("❌ Failed", "5 passed, 2 failed"));
    expect(section(await render({ problemId: STORY, testResults: { ...failed, ...UNKNOWN } }))).toEqual(table("❌ Failed", "counts unavailable (no_summary_line)"));
    expect(section(await render({ problemId: STORY, testResults: noStory }))).toEqual(table("❌ Failed", "5 passed"));
    expect(section(await render({ problemId: STORY, testResults: { ...noStory, ...UNKNOWN } }))).toEqual(table("❌ Failed", "counts unavailable (no_summary_line)"));
  });

  it("keeps today's table when passed is true or absent", async () => {
    const { passed: _passed, ...absent } = PASSING;
    expect(section(await render({ problemId: STORY, testResults: absent }))).toEqual(table("✅ Passed", "5 passed"));
    expect(section(await render({ problemId: STORY, testResults: { ...PASSING, failCount: 2 } }))).toEqual(table("❌ Failed", "5 passed, 2 failed"));
    expect(section(await render({ problemId: STORY, testResults: { ...absent, failCount: 2 } }))).toEqual(table("❌ Failed", "5 passed, 2 failed"));
    expect(section(await render({ problemId: STORY, testResults: { ...PASSING, passCount: 0 } }))).toEqual(table("✅ Passed", "0 passed"));
    expect(section(await render({ problemId: STORY, testResults: { ...PASSING, ...UNKNOWN } }))).toEqual(table("⚠️ Counts unavailable", "counts unavailable (no_summary_line)"));
    expect(section(await render({ problemId: STORY, testResults: { ...absent, ...UNKNOWN } }))).toEqual(table("⚠️ Counts unavailable", "counts unavailable (no_summary_line)"));
  });

  it("leaves out the section of another story's result", async () => {
    const passing = await render({ problemId: STORY, testResults: { ...PASSING, problemId: OTHER } });
    expect(passing).not.toContain("## Test Results");
    expect(passing).not.toContain("| Status |");
    const failed = await render({ problemId: STORY, testResults: { ...PASSING, problemId: OTHER, passed: false, failCount: 2 } });
    expect(failed).not.toContain("## Test Results");
    expect(failed).not.toContain("| Status |");
    const skipped = await render({ problemId: STORY, testResults: { problemId: OTHER, testsSkipped: true, skipReason: "paired test story" } });
    expect(skipped).not.toContain("## Test Results");
    expect(skipped).not.toContain("Tests skipped");
    expect(planLines(skipped)).toEqual([NOT_RECORDED]);
  });

  it("leaves out the section when the result names a story and the PR has none", async () => {
    const passing = await render({ reason: "hotfix", testResults: PASSING });
    expect(passing).not.toContain("## Test Results");
    expect(passing).not.toContain("| Status |");
    const skipped = await render({ reason: "hotfix", testResults: { problemId: STORY, testsSkipped: true, skipReason: "paired test story" } });
    expect(skipped).not.toContain("## Test Results");
    expect(skipped).not.toContain("Tests skipped");
    expect(planLines(skipped)).toEqual([NOT_RECORDED]);
  });

  it("keeps today's section for a result with no story named and does not tick it", async () => {
    const passing = await render({ problemId: STORY, testResults: { passCount: 5, failCount: 0 } });
    expect(section(passing)).toEqual(table("✅ Passed", "5 passed"));
    expect(planLines(passing)).toEqual([NOT_RECORDED]);
    const skipped = await render({ problemId: STORY, testResults: { testsSkipped: true, skipReason: "paired test story" } });
    expect(section(skipped)).toEqual(SKIPPED_SECTION);
    expect(planLines(skipped)).toEqual([NOT_RECORDED]);
    expect(section(await render({ reason: "hotfix", testResults: { passCount: 5, failCount: 0 } }))).toEqual(table("✅ Passed", "5 passed"));
  });

  it("shows only the skipped text for a skipped result that also says passed false", async () => {
    const body = await render({ problemId: STORY, testResults: { ...PASSING, passed: false, testsSkipped: true, skipReason: "paired test story" } });
    expect(section(body)).toEqual(SKIPPED_SECTION);
    expect(planLines(body)).toEqual([SKIPPED]);
  });
});

describe("runShip passes only the results of the PR story", () => {
  const verified = (over = {}) => ({ problemId: STORY, testsSkipped: false, testVerification: { passed: true, passCount: 5, failCount: 0, ...over } });

  it("shows and ticks a passing run of its own story", async () => {
    writeRun(verified());
    const body = await shipBody({ problemId: STORY });
    expect(section(body)).toEqual(table("✅ Passed", "5 passed", "| Attempts | 1 |"));
    expect(planLines(body)).toEqual([TICKED]);
  });

  it("shows the skipped text for a skipped run of its own story", async () => {
    writeRun({ problemId: STORY, testsSkipped: true, skipReason: "paired test story", testVerification: null });
    const body = await shipBody({ problemId: STORY });
    expect(section(body)).toEqual(SKIPPED_SECTION);
    expect(planLines(body)).toEqual([SKIPPED]);
  });

  it("shows Failed for a run of its own story with passed false", async () => {
    writeRun(verified({ passed: false }));
    const body = await shipBody({ problemId: STORY });
    expect(section(body)).toEqual(table("❌ Failed", "5 passed", "| Attempts | 1 |"));
    expect(planLines(body)).toEqual([FAILED]);
  });

  it("does not use a run of another story", async () => {
    writeRun({ ...verified(), problemId: OTHER });
    const passing = await shipBody({ problemId: STORY });
    expect(passing).not.toContain("## Test Results");
    expect(planLines(passing)).toEqual([NOT_RECORDED]);
    writeRun({ problemId: OTHER, testsSkipped: true, testVerification: null });
    const skipped = await shipBody({ problemId: STORY });
    expect(skipped).not.toContain("Tests skipped");
    expect(planLines(skipped)).toEqual([NOT_RECORDED]);
  });

  it("does not use a run with no story id", async () => {
    const { problemId: _id, ...noId } = verified();
    writeRun(noId);
    const passing = await shipBody({ problemId: STORY });
    expect(passing).not.toContain("## Test Results");
    expect(planLines(passing)).toEqual([NOT_RECORDED]);
    writeRun({ testsSkipped: true, testVerification: null });
    const skipped = await shipBody({ problemId: STORY });
    expect(skipped).not.toContain("## Test Results");
    expect(planLines(skipped)).toEqual([NOT_RECORDED]);
  });

  it("uses no run for a PR with no story", async () => {
    writeRun(verified());
    const named = await shipBody({});
    expect(named).not.toContain("## Test Results");
    expect(planLines(named)).toEqual([NOT_RECORDED]);
    const { problemId: _id, ...noId } = verified();
    writeRun(noId);
    const unnamed = await shipBody({});
    expect(unnamed).not.toContain("## Test Results");
    expect(planLines(unnamed)).toEqual([NOT_RECORDED]);
  });
});

describe("loadTestResultsFromRun evidence fields", () => {
  it("returns the story id and passed value of a verified run", () => {
    writeRun({ problemId: STORY, testsSkipped: false, testVerification: { passed: true, passCount: 5, failCount: 0 } });
    expect(loadTestResultsFromRun(root)).toMatchObject({ problemId: STORY, passed: true, passCount: 5, failCount: 0 });
    writeRun({ problemId: STORY, testsSkipped: false, testVerification: { passed: false, passCount: 5, failCount: 0 } });
    expect(loadTestResultsFromRun(root)).toMatchObject({ problemId: STORY, passed: false });
  });

  it("returns the story id of a skipped run and no passed value", () => {
    writeRun({ problemId: STORY, testsSkipped: true, testVerification: null });
    const r = loadTestResultsFromRun(root);
    expect(r).toMatchObject({ problemId: STORY, testsSkipped: true });
    expect("passed" in r).toBe(false);
  });

  it("returns neither field when the run file has neither", () => {
    writeRun({ testsSkipped: false, testVerification: { passCount: 5, failCount: 0 } });
    const absent = loadTestResultsFromRun(root);
    expect(absent.passCount).toBe(5);
    expect("problemId" in absent).toBe(false);
    expect("passed" in absent).toBe(false);
    writeRun({ problemId: null, testsSkipped: false, testVerification: { passed: null, passCount: 5, failCount: 0 } });
    const nulls = loadTestResultsFromRun(root);
    expect("problemId" in nulls).toBe(false);
    expect("passed" in nulls).toBe(false);
  });

  it("a run file feeds the tick only for its own story", async () => {
    writeRun({ problemId: STORY, testsSkipped: false, testVerification: { passed: true, passCount: 5, failCount: 0 } });
    const testResults = loadTestResultsFromRun(root);
    expect(planLines(await render({ problemId: STORY, testResults }))).toEqual([TICKED]);
    expect(planLines(await render({ problemId: OTHER, testResults }))).toEqual([NOT_RECORDED]);
    expect(planLines(await render({ reason: "hotfix", testResults }))).toEqual([NOT_RECORDED]);
  });
});
