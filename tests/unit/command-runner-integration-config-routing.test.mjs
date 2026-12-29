/**
 * backlog.fix.exec-scoped-tests-integration-config-routing — runProjectTests scoped branch.
 *
 * Integration-tier testPaths run under vitest.config.mock.mjs only when that config exists at
 * projectRoot; mixed tiers are partitioned per config with distinct report paths and merged
 * results; vitest "No test files found" is flagged as noTestsFound and never a pass.
 *
 * spawnSync is mocked: no real subprocess is spawned. Result assertions are per-field or
 * toMatchObject (never a whole-object toEqual) — result fields are additive.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

vi.mock("child_process", async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, spawnSync: vi.fn() };
});
import { spawnSync } from "child_process";
import { runProjectTests, isScopedRunnableTestPath } from "../../packages/mcp-rks/src/exec/command-runner.mjs";

const ROOT = join(fileURLToPath(import.meta.url), "../../..");
const spawnResult = (status, stdout = "") => ({ status, signal: null, stdout, stderr: "" });
const NO_FILES = "No test files found, exiting with code 1";
const UNIT_ARGV = ["scripts/vitest-runner.mjs", "--config", "vitest.config.unit.mjs", "--timeout", "295000"];
const MOCK_ARGV = ["scripts/vitest-runner.mjs", "--config", "vitest.config.mock.mjs", "--timeout", "295000"];

const temps = [];
const mkTemp = (prefix, { mockConfig = false } = {}) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temps.push(dir);
  if (mockConfig) writeFileSync(join(dir, "vitest.config.mock.mjs"), "export default {};\n");
  return dir;
};

/** A vitest JSON report with one assertion per [file, title, status]. */
const vitestReport = (entries) => JSON.stringify({
  testResults: entries.map(([name, title, status]) => ({
    name,
    status: status === "failed" ? "failed" : "passed",
    assertionResults: [{ ancestorTitles: [], title, status }],
  })),
});

/** Make the mocked runner write `reportFor(config)` to the --json-output path it was handed. */
const writeReports = (reportFor, statusFor = () => 0) => {
  spawnSync.mockImplementation((_cmd, args) => {
    const config = args[args.indexOf("--config") + 1];
    const i = args.indexOf("--json-output");
    const report = reportFor(config);
    if (i > -1 && report !== null) writeFileSync(args[i + 1], report);
    return spawnResult(statusFor(config), `ran ${config}`);
  });
};

const configOf = (call) => call[1][call[1].indexOf("--config") + 1];
const pathsOf = (call) => call[1].filter((a) => /^tests\//.test(String(a)));

beforeEach(() => {
  spawnSync.mockReset();
  spawnSync.mockReturnValue(spawnResult(0, "ok"));
});

afterEach(() => {
  while (temps.length > 0) rmSync(temps.pop(), { recursive: true, force: true });
});

describe("runProjectTests scoped config routing", () => {
  it("integration-only paths run under vitest.config.mock.mjs when it exists at projectRoot", () => {
    const paths = ["tests/integration/a.test.mjs"];
    runProjectTests(ROOT, { testPaths: paths });
    expect(spawnSync).toHaveBeenCalledTimes(1);
    expect(spawnSync.mock.calls[0][0]).toBe("node");
    expect(spawnSync.mock.calls[0][1]).toEqual([...MOCK_ARGV, ...paths]);
  });

  it("integration paths keep the unit argv when projectRoot has no vitest.config.mock.mjs (child projects)", () => {
    const tmp = mkTemp("rks-no-mock-");
    runProjectTests(tmp, { testPaths: ["tests/integration/a.test.mjs"] });
    expect(spawnSync).toHaveBeenCalledTimes(1);
    expect(spawnSync.mock.calls[0][1]).toEqual([...UNIT_ARGV, "tests/integration/a.test.mjs"]);
  });

  it("unit-tier paths (tests/unit and root-level tests/) keep the unchanged unit argv", () => {
    const paths = ["tests/unit/foo.test.mjs", "tests/foo.test.mjs"];
    runProjectTests(ROOT, { testPaths: paths });
    expect(spawnSync).toHaveBeenCalledTimes(1);
    expect(spawnSync.mock.calls[0][1]).toEqual([...UNIT_ARGV, ...paths]);
  });

  it("mixed tiers spawn once per tier, each with only its own paths under its matching config", () => {
    runProjectTests(ROOT, { testPaths: ["tests/unit/foo.test.mjs", "tests/integration/a.test.mjs", "tests/foo.test.mjs"] });
    expect(spawnSync).toHaveBeenCalledTimes(2);
    const byConfig = Object.fromEntries(spawnSync.mock.calls.map((c) => [configOf(c), pathsOf(c)]));
    expect(byConfig["vitest.config.unit.mjs"]).toEqual(["tests/unit/foo.test.mjs", "tests/foo.test.mjs"]);
    expect(byConfig["vitest.config.mock.mjs"]).toEqual(["tests/integration/a.test.mjs"]);
  });

  it("mixed-tier passed is true when both partitions exit 0", () => {
    const r = runProjectTests(ROOT, { testPaths: ["tests/unit/foo.test.mjs", "tests/integration/a.test.mjs"] });
    expect(r.passed).toBe(true);
    expect(r.exitCode).toBe(0);
  });

  it.each([["vitest.config.unit.mjs"], ["vitest.config.mock.mjs"]])("mixed-tier passed is false when the %s partition exits non-zero", (failing) => {
    spawnSync.mockImplementation((_cmd, args) => spawnResult(args.includes(failing) ? 1 : 0, "x"));
    const r = runProjectTests(ROOT, { testPaths: ["tests/unit/foo.test.mjs", "tests/integration/a.test.mjs"] });
    expect(r.passed).toBe(false);
    expect(r.exitCode).toBe(1);
  });

  it("no-tests-found output is flagged, never passed, and its summary differs from tests failed", () => {
    spawnSync.mockReturnValue(spawnResult(1, NO_FILES));
    const r = runProjectTests(ROOT, { testPaths: ["tests/unit/foo.test.mjs"] });
    expect(r.noTestsFound).toBe(true);
    expect(r.passed).toBe(false);
    expect(r.summary).not.toBe("tests failed");
    expect(r.noTestsFoundPaths).toEqual(["tests/unit/foo.test.mjs"]);
  });

  it("no-tests-found is never passed even when the process exits 0", () => {
    spawnSync.mockReturnValue(spawnResult(0, NO_FILES));
    const r = runProjectTests(ROOT, { testPaths: ["tests/unit/foo.test.mjs"] });
    expect(r.noTestsFound).toBe(true);
    expect(r.passed).toBe(false);
  });

  it("ordinary failure keeps its fields (field checks, never whole-object toEqual)", () => {
    spawnSync.mockReturnValue(spawnResult(1, "1 failed"));
    const r = runProjectTests(ROOT, { testPaths: ["tests/unit/foo.test.mjs"] });
    expect(r).toMatchObject({ passed: false, summary: "tests failed", exitCode: 1 });
    expect(r.noTestsFound ?? false).toBe(false);
  });

  it("a configured testCommand gets integration paths appended unchanged and no vitest --config", () => {
    const tmp = mkTemp("rks-testcmd-", { mockConfig: true });
    mkdirSync(join(tmp, ".rks"), { recursive: true });
    writeFileSync(join(tmp, ".rks", "project.json"), JSON.stringify({ testCommand: { cmd: "pytest", args: ["-q"] } }));
    runProjectTests(tmp, { testPaths: ["tests/integration/a.test.mjs"] });
    expect(spawnSync).toHaveBeenCalledTimes(1);
    expect(spawnSync.mock.calls[0][0]).toBe("pytest");
    expect(spawnSync.mock.calls[0][1]).toEqual(["-q", "tests/integration/a.test.mjs"]);
    expect(spawnSync.mock.calls[0][1]).not.toContain("--config");
  });
});

// ── Jest (backlog.feat.jest-first-class-runner) ─────────────────────
const JEST_NO_TESTS = "No tests found, exiting with code 1\nRun with `--passWithNoTests` to exit with code 0";

/** A jest JSON report (measured shape: absolute names, numTotalTests) for [relFile, title, status] rows. */
const jestReport = (root, rows) => JSON.stringify({
  numTotalTests: rows.length,
  success: rows.every(([, , st]) => st !== "failed"),
  wasInterrupted: false,
  testResults: rows.map(([rel, title, status]) => ({
    name: join(root, rel),
    status: status === "failed" ? "failed" : "passed",
    message: "",
    assertionResults: [{ ancestorTitles: ["suite"], title, status }],
  })),
});

/** Make the mocked runner write `report` to the --outputFile=<path> it was handed (jest's flag form). */
const writeJestReport = (report, status = 0, stdout = "Tests:       1 passed, 1 total") => {
  spawnSync.mockImplementation((_cmd, args) => {
    const flag = args.find((a) => String(a).startsWith("--outputFile="));
    if (flag && report !== null) writeFileSync(flag.slice("--outputFile=".length), report);
    return spawnResult(status, stdout);
  });
};

const withTestCommand = (prefix, testCommand) => {
  const tmp = mkTemp(prefix);
  mkdirSync(join(tmp, ".rks"), { recursive: true });
  writeFileSync(join(tmp, ".rks", "project.json"), JSON.stringify({ testCommand }));
  return tmp;
};

describe("runProjectTests e2e and workflow tier routing", () => {
  const U = "tests/unit/foo.test.mjs";
  const I = "tests/integration/a.test.mjs";
  const W = "tests/integration/a.workflow.test.mjs";
  const E = "tests/e2e/a.test.mjs";
  const R = "tests/foo.test.mjs";
  const withConfigs = (prefix, names, { mockConfig = true } = {}) => {
    const root = mkTemp(prefix, { mockConfig });
    for (const name of names) writeFileSync(join(root, name), "export default {};\n");
    return root;
  };
  const configOf = (args) => args[args.indexOf("--config") + 1];
  const routed = () => Object.fromEntries(spawnSync.mock.calls.map(([, args]) => [configOf(args), args.filter((a) => a.startsWith("tests/"))]));

  it("routes tests/e2e to the e2e config and workflow files to the workflow config when both configs exist", () => {
    const root = withConfigs("rks-tiers-all-", ["vitest.config.e2e.mjs", "vitest.config.workflow.mjs"]);
    runProjectTests(root, { testPaths: [U, I, W, E, R], routeAllTiers: true });
    expect(routed()).toEqual({
      "vitest.config.unit.mjs": [U, R],
      "vitest.config.mock.mjs": [I],
      "vitest.config.workflow.mjs": [W],
      "vitest.config.e2e.mjs": [E],
    });
  });

  it("routes e2e and workflow paths as today when their configs are absent", () => {
    const root = withConfigs("rks-tiers-none-", []);
    runProjectTests(root, { testPaths: [U, I, W, E, R], routeAllTiers: true });
    expect(routed()).toEqual({
      "vitest.config.unit.mjs": [U, E, R],
      "vitest.config.mock.mjs": [I, W],
    });
  });

  it("without routeAllTiers routes e2e and workflow paths as today even when both configs exist", () => {
    const root = withConfigs("rks-tiers-default-", ["vitest.config.e2e.mjs", "vitest.config.workflow.mjs"]);
    runProjectTests(root, { testPaths: [U, I, W, E, R] });
    expect(routed()).toEqual({
      "vitest.config.unit.mjs": [U, E, R],
      "vitest.config.mock.mjs": [I, W],
    });
  });

  it("without vitest.config.mock.mjs every path goes to the single unit partition", () => {
    const root = withConfigs("rks-tiers-nomock-", ["vitest.config.e2e.mjs", "vitest.config.workflow.mjs"], { mockConfig: false });
    runProjectTests(root, { testPaths: [U, I, W, E, R], routeAllTiers: true });
    expect(spawnSync.mock.calls).toHaveLength(1);
    expect(spawnSync.mock.calls[0][1]).toEqual([...UNIT_ARGV, U, I, W, E, R]);
  });

  it("bail 0 puts --bail 0 before the paths in every built-in partition argv", () => {
    const root = withConfigs("rks-tiers-bail-", ["vitest.config.e2e.mjs", "vitest.config.workflow.mjs"]);
    runProjectTests(root, { testPaths: [U, I, W, E], bail: 0, routeAllTiers: true });
    expect(spawnSync.mock.calls).toHaveLength(4);
    for (const [, args] of spawnSync.mock.calls) {
      const at = args.indexOf("--bail");
      expect(at).toBeGreaterThan(-1);
      expect(args[at + 1]).toBe("0");
      expect(at + 1).toBeLessThan(args.findIndex((a) => a.startsWith("tests/")));
    }
  });

  it("without bail every partition argv is byte-identical to today", () => {
    const root = mkTemp("rks-tiers-nobail-", { mockConfig: true });
    runProjectTests(root, { testPaths: [U, I] });
    expect(spawnSync.mock.calls.map(([, args]) => args)).toEqual([[...UNIT_ARGV, U], [...MOCK_ARGV, I]]);
  });

  it("a command override and a configured testCommand receive no bail argument", () => {
    runProjectTests(ROOT, { command: { cmd: "npx", args: ["vitest", "run"] }, testPaths: [U], bail: 0 });
    expect(spawnSync.mock.calls[0][1]).toEqual(["vitest", "run", U]);
    spawnSync.mockClear();
    const tmp = mkTemp("rks-tiers-testcmd-", { mockConfig: true });
    mkdirSync(join(tmp, ".rks"), { recursive: true });
    writeFileSync(join(tmp, ".rks", "project.json"), JSON.stringify({ testCommand: { cmd: "pytest", args: ["-q"] } }));
    runProjectTests(tmp, { testPaths: [I], bail: 0 });
    expect(spawnSync.mock.calls[0][1]).toEqual(["-q", I]);
  });

  it("names routeAllTiers only in command-runner.mjs and full-suite-gate.mjs under packages/mcp-rks/src", () => {
    const src = join(ROOT, "packages", "mcp-rks", "src");
    const hits = readdirSync(src, { recursive: true })
      .map((rel) => String(rel).replace(/\\/g, "/"))
      .filter((rel) => /\.(?:mjs|js|cjs)$/.test(rel))
      .filter((rel) => readFileSync(join(src, rel), "utf8").includes("routeAllTiers"))
      .sort();
    expect(hits).toEqual(["exec/command-runner.mjs", "exec/full-suite-gate.mjs"]);
  });
});

describe("isScopedRunnableTestPath", () => {
  const verdicts = (root, paths) => Object.fromEntries(paths.map((p) => [p, isScopedRunnableTestPath(root, p)]));

  it("matches the unit and mock config include sets when vitest.config.mock.mjs exists", () => {
    expect(typeof isScopedRunnableTestPath).toBe("function");
    const root = mkTemp("runnable-mock-", { mockConfig: true });
    expect(verdicts(root, [
      "tests/unit/x.test.mjs", "tests/x.test.mjs", "tests/integration/x.test.mjs",
      "tests/integration/x.workflow.test.mjs", "tests/e2e/x.test.mjs", "src/x.test.mjs",
    ])).toEqual({
      "tests/unit/x.test.mjs": true,
      "tests/x.test.mjs": true,
      "tests/integration/x.test.mjs": true,
      "tests/integration/x.workflow.test.mjs": false,
      "tests/e2e/x.test.mjs": false,
      "src/x.test.mjs": false,
    });
    expect(spawnSync).not.toHaveBeenCalled();
  });

  it("treats any test path under tests/ as runnable when vitest.config.mock.mjs is absent", () => {
    const root = mkTemp("runnable-nomock-");
    expect(verdicts(root, ["tests/integration/x.test.mjs", "tests/e2e/x.test.mjs", "src/x.test.mjs"])).toEqual({
      "tests/integration/x.test.mjs": true,
      "tests/e2e/x.test.mjs": true,
      "src/x.test.mjs": false,
    });
  });

  it("keeps today's verdicts when the e2e and workflow configs exist", () => {
    const root = mkTemp("runnable-tiers-", { mockConfig: true });
    writeFileSync(join(root, "vitest.config.e2e.mjs"), "export default {};\n");
    writeFileSync(join(root, "vitest.config.workflow.mjs"), "export default {};\n");
    expect(verdicts(root, [
      "tests/unit/x.test.mjs", "tests/x.test.mjs", "tests/integration/x.test.mjs",
      "tests/integration/x.workflow.test.mjs", "tests/e2e/x.test.mjs", "tests/fixtures/x.test.mjs", "src/x.test.mjs",
    ])).toEqual({
      "tests/unit/x.test.mjs": true,
      "tests/x.test.mjs": true,
      "tests/integration/x.test.mjs": true,
      "tests/integration/x.workflow.test.mjs": false,
      "tests/e2e/x.test.mjs": false,
      "tests/fixtures/x.test.mjs": false,
      "src/x.test.mjs": false,
    });
  });

  it("returns false without throwing for non-string and non-test paths", () => {
    const root = mkTemp("runnable-bad-", { mockConfig: true });
    const results = [null, undefined, 7, "tests/unit/helper.mjs"].map((p) => isScopedRunnableTestPath(root, p));
    expect(results).toEqual([false, false, false, false]);
  });
});

describe("runProjectTests with a Jest testCommand", () => {
  it("runs the Jest testCommand with the jest collection args and reads its report as jest results", () => {
    const tmp = withTestCommand("rks-jest-cmd-", { cmd: "npx", args: ["jest", "--ci"] });
    const reportDir = join(tmp, "out");
    writeJestReport(jestReport(tmp, [["tests/a.test.js", "works", "passed"], ["tests/a.test.js", "breaks", "failed"]]), 1);
    const r = runProjectTests(tmp, { testPaths: ["tests/a.test.js"], collectTestResults: { reportDir, reportName: "r.json" } });
    const reportPath = join(reportDir, "r.json");
    expect(spawnSync).toHaveBeenCalledTimes(1);
    expect(spawnSync.mock.calls[0][0]).toBe("npx");
    expect(spawnSync.mock.calls[0][1]).toEqual(["jest", "--ci", "--json", `--outputFile=${reportPath}`, "tests/a.test.js"]);
    expect(r.command).toEqual({ cmd: "npx", args: ["jest", "--ci", "--json", `--outputFile=${reportPath}`, "tests/a.test.js"] });
    expect(r.testResults).toMatchObject({ available: true, runner: "jest", source: "jest_json" });
    expect(r.testResults.passed).toEqual(["tests/a.test.js > suite > works"]);
    expect(r.testResults.failing).toEqual(["tests/a.test.js > suite > breaks"]);
    expect(r.passed).toBe(false);
  });

  it("a Jest run that writes no report is unavailable with a reason, never a pass", () => {
    const tmp = withTestCommand("rks-jest-noreport-", { cmd: "npx", args: ["jest"] });
    writeJestReport(null, 0);
    const r = runProjectTests(tmp, { collectTestResults: { reportDir: join(tmp, "out") } });
    expect(r.testResults).toMatchObject({ available: false, reason: "report_missing", runner: "jest" });
    expect(r.testResults.passed).toEqual([]);
  });

  it("Jest No tests found gives the same noTestsFound result as vitest", () => {
    const pick = (r) => ({ passed: r.passed, skipped: r.skipped, summary: r.summary, noTestsFound: r.noTestsFound, noTestsFoundPaths: r.noTestsFoundPaths, exitCode: r.exitCode });
    const tmp = withTestCommand("rks-jest-none-", { cmd: "npx", args: ["jest"] });
    spawnSync.mockReturnValue(spawnResult(1, JEST_NO_TESTS));
    const jest = pick(runProjectTests(tmp, { testPaths: ["tests/unit/foo.test.mjs"] }));
    spawnSync.mockReturnValue(spawnResult(1, NO_FILES));
    const vitest = pick(runProjectTests(ROOT, { testPaths: ["tests/unit/foo.test.mjs"] }));
    expect(jest).toEqual(vitest);
    expect(jest).toMatchObject({ passed: false, noTestsFound: true, noTestsFoundPaths: ["tests/unit/foo.test.mjs"] });
    spawnSync.mockReturnValue(spawnResult(0, JEST_NO_TESTS.replace("code 1", "code 0")));
    expect(pick(runProjectTests(tmp, { testPaths: ["tests/unit/foo.test.mjs"] }))).toMatchObject({ passed: false, noTestsFound: true });
  });

  it("a non-jest run that prints No tests found is not noTestsFound", () => {
    const py = withTestCommand("rks-pytest-nojest-", { cmd: "pytest", args: ["-q"] });
    spawnSync.mockReturnValue(spawnResult(1, "No tests found, exiting with code 1\n===== 1 failed in 0.01s ====="));
    const p = runProjectTests(py, {});
    expect(p.noTestsFound ?? false).toBe(false);
    expect(p).toMatchObject({ passed: false, summary: "tests failed", exitCode: 1 });
    const custom = withTestCommand("rks-custom-nojest-", { cmd: "make", args: ["check"] });
    spawnSync.mockReturnValue(spawnResult(1, "No tests found, exiting with code 1"));
    const c = runProjectTests(custom, {});
    expect(c.noTestsFound ?? false).toBe(false);
    expect(c.summary).toBe("tests failed");
  });

  it("a vitest or pytest command keeps its own adapter", () => {
    const vt = withTestCommand("rks-vitest-cmd-", { cmd: "npx", args: ["vitest", "run"] });
    const vtReport = join(vt, "out", "r.json");
    spawnSync.mockImplementation((_cmd, args) => {
      const flag = args.find((a) => String(a).startsWith("--outputFile.json="));
      if (flag) writeFileSync(flag.slice("--outputFile.json=".length), vitestReport([[join(vt, "tests/v.test.mjs"), "v", "passed"]]));
      return spawnResult(0, " Tests  1 passed (1)");
    });
    const v = runProjectTests(vt, { collectTestResults: { reportDir: join(vt, "out"), reportName: "r.json" } });
    expect(spawnSync.mock.calls[0][1]).toEqual(["vitest", "run", "--reporter=default", "--reporter=json", `--outputFile.json=${vtReport}`]);
    expect(v.testResults).toMatchObject({ available: true, runner: "vitest", source: "vitest_json", passed: ["tests/v.test.mjs > v"] });

    spawnSync.mockReset();
    const py = withTestCommand("rks-pytest-cmd-", { cmd: "pytest", args: ["-q"] });
    spawnSync.mockReturnValue(spawnResult(0, ["=========================== short test summary info ============================", "PASSED tests/test_a.py::test_ok", "===== 1 passed in 0.01s ====="].join("\n")));
    const pr = runProjectTests(py, { collectTestResults: { reportDir: join(py, "out") } });
    expect(spawnSync.mock.calls[0][1]).toEqual(["-q", "-rA", "--color=no"]);
    expect(pr.testResults).toMatchObject({ available: true, runner: "pytest", passed: ["tests/test_a.py::test_ok"] });
  });
});

describe("runProjectTests with detected Jest", () => {
  it("a devDependencies-only Jest project's npx jest run is read as jest results and npm test stays runner_not_recognized", () => {
    const tmp = mkTemp("rks-detected-jest-");
    writeFileSync(join(tmp, "package.json"), JSON.stringify({ name: "x", devDependencies: { jest: "29.7.0" } }));
    const reportPath = join(tmp, ".rks", "test-results.json");
    writeJestReport(jestReport(tmp, [["tests/a.test.js", "works", "passed"]]));
    const r = runProjectTests(tmp, { collectTestResults: {} });
    expect(spawnSync.mock.calls[0][0]).toBe("npx");
    expect(spawnSync.mock.calls[0][1]).toEqual(["jest", "--json", `--outputFile=${reportPath}`]);
    expect(r.testResults).toMatchObject({ available: true, runner: "jest", source: "jest_json", passed: ["tests/a.test.js > suite > works"] });

    spawnSync.mockReset();
    const npm = mkTemp("rks-detected-npm-");
    writeFileSync(join(npm, "package.json"), JSON.stringify({ name: "x", scripts: { test: "jest" }, devDependencies: { jest: "29.7.0" } }));
    spawnSync.mockReturnValue(spawnResult(0, "Tests:       1 passed, 1 total"));
    const n = runProjectTests(npm, { collectTestResults: {} });
    expect(spawnSync.mock.calls[0][0]).toBe("npm");
    expect(spawnSync.mock.calls[0][1]).toEqual(["test"]);
    expect(n.testResults).toMatchObject({ available: false, reason: "runner_not_recognized", runner: null });
  });
});

describe("runProjectTests mixed-tier merged results", () => {
  const MIXED = ["tests/unit/foo.test.mjs", "tests/integration/a.test.mjs"];

  it("collectTestResults uses a distinct report path per partition", () => {
    const reportDir = mkTemp("rks-reports-");
    runProjectTests(ROOT, { testPaths: MIXED, collectTestResults: { reportDir, reportName: "r.json" } });
    expect(spawnSync).toHaveBeenCalledTimes(2);
    const outFile = (args) => args.find((a) => String(a).includes(reportDir));
    const [a, b] = spawnSync.mock.calls.map((c) => outFile(c[1]));
    expect(a).toBeTruthy();
    expect(b).toBeTruthy();
    expect(a).not.toBe(b);
  });

  it("merges failing, passed and skipped across partitions and keeps available, runner, source", () => {
    const root = mkTemp("rks-mixed-", { mockConfig: true });
    writeReports((config) => (config === "vitest.config.unit.mjs"
      ? vitestReport([["tests/unit/foo.test.mjs", "u-pass", "passed"], ["tests/unit/foo.test.mjs", "u-skip", "skipped"]])
      : vitestReport([["tests/integration/a.test.mjs", "i-fail", "failed"], ["tests/integration/a.test.mjs", "i-pass", "passed"]])),
    (config) => (config === "vitest.config.mock.mjs" ? 1 : 0));
    const r = runProjectTests(root, { testPaths: MIXED, collectTestResults: { reportDir: join(root, "out"), reportName: "r.json" } });
    expect(r.passed).toBe(false);
    expect(r.exitCode).toBe(1);
    expect(r.testResults).toMatchObject({ available: true, runner: "vitest", source: "vitest_json" });
    expect(r.testResults.passed).toEqual(expect.arrayContaining(["tests/unit/foo.test.mjs > u-pass", "tests/integration/a.test.mjs > i-pass"]));
    expect(r.testResults.failing).toEqual(["tests/integration/a.test.mjs > i-fail"]);
    expect(r.testResults.failed).toEqual(["tests/integration/a.test.mjs > i-fail"]);
    expect(r.testResults.skipped).toEqual(["tests/unit/foo.test.mjs > u-skip"]);
  });

  it("is unavailable with the failing partition's reason when any partition's results are unavailable", () => {
    const root = mkTemp("rks-mixed-", { mockConfig: true });
    writeReports((config) => (config === "vitest.config.unit.mjs" ? vitestReport([["tests/unit/foo.test.mjs", "u", "passed"]]) : null));
    const r = runProjectTests(root, { testPaths: MIXED, collectTestResults: { reportDir: join(root, "out"), reportName: "r.json" } });
    expect(r.testResults.available).toBe(false);
    expect(r.testResults.reason).toBe("report_missing");
  });

  it("concatenates output and takes exitCode from the first non-zero partition (0 only when all are 0)", () => {
    spawnSync.mockImplementation((_cmd, args) => (args.includes("vitest.config.unit.mjs")
      ? spawnResult(2, "UNIT-OUT")
      : spawnResult(1, "MOCK-OUT")));
    const r = runProjectTests(ROOT, { testPaths: MIXED });
    expect(r.output).toContain("UNIT-OUT");
    expect(r.output).toContain("MOCK-OUT");
    expect(r.exitCode).toBe(2);
    spawnSync.mockImplementation((_cmd, args) => (args.includes("vitest.config.unit.mjs") ? spawnResult(0, "u") : spawnResult(3, "m")));
    expect(runProjectTests(ROOT, { testPaths: MIXED }).exitCode).toBe(3);
  });

  it("noTestsFound is true when any partition reports it, naming that partition's paths", () => {
    spawnSync.mockImplementation((_cmd, args) => (args.includes("vitest.config.mock.mjs")
      ? spawnResult(1, NO_FILES)
      : spawnResult(0, "ok")));
    const r = runProjectTests(ROOT, { testPaths: MIXED });
    expect(r.noTestsFound).toBe(true);
    expect(r.passed).toBe(false);
    expect(r.noTestsFoundPaths).toEqual(["tests/integration/a.test.mjs"]);
  });
});
