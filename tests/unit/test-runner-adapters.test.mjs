/**
 * backlog.feat.test-runner-adapters: one adapter per runner under packages/mcp-rks/src/test-runners/,
 * a normalized testResults record, and zero-selection text scoped to the runner that prints it.
 * spawnSync is mocked: no real subprocess is spawned.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

vi.mock("child_process", async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, spawnSync: vi.fn() };
});

import { spawnSync } from "child_process";
import { runProjectTests } from "../../packages/mcp-rks/src/exec/command-runner.mjs";
import { parsePytestSummary, parseVitestJsonReport, parseJestJsonReport, UNAVAILABLE } from "../../packages/mcp-rks/src/exec/test-results.mjs";
import {
  adapterFor,
  detectResultAdapter,
  EXIT_CODE_ONLY,
  normalizeResult,
  resultCollectionArgs,
  runnerIdOf,
} from "../../packages/mcp-rks/src/test-runners/index.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const SRC = path.join(REPO_ROOT, "packages/mcp-rks/src");
const LISTS = ["passed", "failed", "error", "failing", "xfailed", "xpassed", "skipped"];
const NO_FILES = "No test files found, exiting with code 1";
const spawnResult = (status, stdout = "") => ({ status, signal: null, stdout, stderr: "" });

const temps = [];
const mkProject = (testCommand) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "rks-runner-adapters-"));
  temps.push(root);
  fs.mkdirSync(path.join(root, ".rks"), { recursive: true });
  if (testCommand) fs.writeFileSync(path.join(root, ".rks", "project.json"), JSON.stringify({ testCommand }));
  return root;
};

/** Every way a testResults record departs from the normalized shape; [] when it conforms. */
const shapeProblems = (tr, label) => {
  if (!tr || typeof tr !== "object") return [`${label}: not an object`];
  if (tr.available === true) {
    const problems = LISTS.filter((k) => !Array.isArray(tr[k])).map((k) => `${label}: ${k} is not an array`);
    if (!Number.isFinite(tr.skippedCount)) problems.push(`${label}: skippedCount not finite`);
    if (!Number.isFinite(tr.deselectedCount)) problems.push(`${label}: deselectedCount not finite`);
    return problems;
  }
  const problems = tr.available === false ? [] : [`${label}: available is neither true nor false`];
  if (typeof tr.reason !== "string" || tr.reason === "") problems.push(`${label}: reason empty`);
  return problems;
};

const PYTEST_OUT = [
  "=========================== short test summary info ============================",
  "PASSED tests/test_a.py::test_ok",
  "===== 1 passed in 0.01s =====",
].join("\n");
const vitestReportFor = (root) => JSON.stringify({
  testResults: [{ name: path.join(root, "tests/v.test.mjs"), status: "passed", assertionResults: [{ ancestorTitles: [], title: "v", status: "passed" }] }],
});
const jestReportFor = (root) => JSON.stringify({
  numTotalTests: 1,
  success: true,
  wasInterrupted: false,
  testResults: [{ name: path.join(root, "tests/a.test.js"), status: "passed", message: "", assertionResults: [{ ancestorTitles: ["suite"], title: "works", status: "passed" }] }],
});
const writeReport = (file, report) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, report);
};
const writeReportAt = (prefix, report, stdout) => (_cmd, args) => {
  const flag = args.find((a) => String(a).startsWith(prefix));
  if (flag) writeReport(flag.slice(prefix.length), report);
  return spawnResult(0, stdout);
};
/** The built-in vitest runner takes `--json-output <path>`: write the report at the path after the flag. */
const writeBuiltinReport = (report, stdout) => (_cmd, args) => {
  const i = args.indexOf("--json-output");
  if (i >= 0) writeReport(args[i + 1], report);
  return spawnResult(0, stdout);
};

beforeEach(() => {
  spawnSync.mockReset();
  spawnSync.mockReturnValue(spawnResult(0, "ok"));
});

afterEach(() => {
  while (temps.length > 0) fs.rmSync(temps.pop(), { recursive: true, force: true });
});

describe("test-runners module layout", () => {
  it("the five adapter files exist under packages/mcp-rks/src/test-runners", () => {
    const files = ["index.mjs", "pytest.mjs", "vitest.mjs", "jest.mjs", "exit-code-only.mjs"];
    const missing = files.filter((f) => !fs.existsSync(path.join(SRC, "test-runners", f)));
    expect(missing).toEqual([]);
  });

  it("command-runner.mjs holds no runner-name comparison and no zero-selection regex literal", () => {
    const src = fs.readFileSync(path.join(SRC, "exec/command-runner.mjs"), "utf8");
    expect(src).not.toMatch(/===\s*["'](?:pytest|vitest|jest)["']/);
    expect(src).not.toContain("/No test files found/");
    expect(src).not.toContain("No tests found(?:");
  });

  it("only command-runner.mjs under exec imports test-runners, and test-results.mjs imports nothing from it", () => {
    const IMPORTS_TEST_RUNNERS = /(?:from\s+|import\s*\(\s*)["'][^"']*test-runners\//;
    const execDir = path.join(SRC, "exec");
    const files = fs.readdirSync(execDir, { recursive: true }).map(String).filter((f) => f.endsWith(".mjs"));
    expect(files).toContain("test-results.mjs");
    expect(files).toContain("command-runner.mjs");
    const importers = files.filter((f) => IMPORTS_TEST_RUNNERS.test(fs.readFileSync(path.join(execDir, f), "utf8")));
    expect(importers).toEqual(["command-runner.mjs"]);
  });
});

describe("runner registry", () => {
  it("detectResultAdapter from test-runners/index.mjs keeps today's argv contract", () => {
    const cases = [
      ["pytest", ["-q"], "pytest"],
      ["py.test", [], "pytest"],
      ["/usr/bin/pytest", [], "pytest"],
      ["python", ["-m", "pytest"], "pytest"],
      ["node", ["scripts/vitest-runner.mjs", "--config", "vitest.config.unit.mjs"], "vitest"],
      ["npx", ["vitest", "run"], "vitest"],
      ["jest", [], "jest"],
      ["npx", ["jest", "--ci"], "jest"],
      ["node", ["node_modules/.bin/jest"], "jest"],
      ["npx", ["jest", "--", "vitest"], "jest"],
      ["npx", ["vitest", "run", "jest"], "vitest"],
      ["npm", ["test"], null],
      ["sh", ["-c", "npm test"], null],
      ["make", ["check"], null],
    ];
    const got = cases.map(([cmd, args]) => [`${cmd} ${args.join(" ")}`, detectResultAdapter(cmd, args)]);
    expect(got).toEqual(cases.map(([cmd, args, want]) => [`${cmd} ${args.join(" ")}`, want]));
    expect(adapterFor("npm", ["test"])).toBe(EXIT_CODE_ONLY);
    expect(runnerIdOf(EXIT_CODE_ONLY)).toBeNull();
  });

  it("resultCollectionArgs from test-runners/index.mjs keeps today's per-adapter flags", () => {
    const rp = "/tmp/rks-report.json";
    expect(resultCollectionArgs("pytest", { builtin: false, reportPath: rp })).toEqual(["-rA", "--color=no"]);
    expect(resultCollectionArgs("vitest", { builtin: true, reportPath: rp })).toEqual(["--json-output", rp]);
    expect(resultCollectionArgs("vitest", { builtin: false, reportPath: rp })).toEqual(["--reporter=default", "--reporter=json", `--outputFile.json=${rp}`]);
    expect(resultCollectionArgs("jest", { builtin: false, reportPath: rp })).toEqual(["--json", `--outputFile=${rp}`]);
  });
});

describe("spawned argv is unchanged", () => {
  it("declared pytest, declared vitest, npx jest and a gate command override spawn today's argv with and without collectTestResults", () => {
    const paths = ["tests/t.py"];
    const cases = [
      { tc: { cmd: "pytest", args: ["-q"] }, plain: ["-q", "tests/t.py"], collect: () => ["-q", "-rA", "--color=no", "tests/t.py"] },
      { tc: { cmd: "npx", args: ["vitest", "run"] }, plain: ["vitest", "run", "tests/t.py"], collect: (rp) => ["vitest", "run", "--reporter=default", "--reporter=json", `--outputFile.json=${rp}`, "tests/t.py"] },
      { tc: { cmd: "npx", args: ["jest"] }, plain: ["jest", "tests/t.py"], collect: (rp) => ["jest", "--json", `--outputFile=${rp}`, "tests/t.py"] },
    ];
    for (const { tc, plain, collect } of cases) {
      const root = mkProject(tc);
      spawnSync.mockClear();
      runProjectTests(root, { testPaths: paths });
      expect(spawnSync.mock.calls[0][0], tc.cmd).toBe(tc.cmd);
      expect(spawnSync.mock.calls[0][1], tc.args.join(" ")).toEqual(plain);
      const reportDir = path.join(root, "out");
      spawnSync.mockClear();
      runProjectTests(root, { testPaths: paths, collectTestResults: { reportDir, reportName: "r.json" } });
      expect(spawnSync.mock.calls[0][1], `${tc.args.join(" ")} collect`).toEqual(collect(path.resolve(reportDir, "r.json")));
    }
    const gated = mkProject({ cmd: "pytest", args: ["-q"] });
    const command = { cmd: "npx", args: ["vitest", "run"] };
    spawnSync.mockClear();
    runProjectTests(gated, { command });
    expect(spawnSync.mock.calls[0][0]).toBe("npx");
    expect(spawnSync.mock.calls[0][1]).toEqual(["vitest", "run"]);
    const reportDir = path.join(gated, "out");
    spawnSync.mockClear();
    runProjectTests(gated, { command, collectTestResults: { reportDir, reportName: "r.json" } });
    expect(spawnSync.mock.calls[0][1]).toEqual(["vitest", "run", "--reporter=default", "--reporter=json", `--outputFile.json=${path.resolve(reportDir, "r.json")}`]);
  });
});

describe("zero-selection is scoped to each runner", () => {
  it("a pytest run with executed tests whose output contains No test files found passes and is not noTestsFound", () => {
    const root = mkProject({ cmd: "pytest", args: ["-q"] });
    spawnSync.mockReturnValue(spawnResult(0, "log: No test files found in the fixture dir\n===== 3 passed in 0.02s ====="));
    const r = runProjectTests(root, { testPaths: ["tests/test_a.py"] });
    expect(r.passed).toBe(true);
    expect(r.noTestsFound ?? false).toBe(false);
  });

  it("a jest run is noTestsFound only on jest's own message, not on the vitest text", () => {
    const root = mkProject({ cmd: "npx", args: ["jest"] });
    spawnSync.mockReturnValue(spawnResult(1, NO_FILES));
    const vitestText = runProjectTests(root, { testPaths: ["tests/a.test.js"] });
    expect(vitestText.noTestsFound ?? false).toBe(false);
    expect(vitestText).toMatchObject({ passed: false, summary: "tests failed" });
    spawnSync.mockReturnValue(spawnResult(1, "No tests found, exiting with code 1"));
    const jestText = runProjectTests(root, { testPaths: ["tests/a.test.js"] });
    expect(jestText).toMatchObject({ passed: false, noTestsFound: true, noTestsFoundPaths: ["tests/a.test.js"] });
  });

  it("a declared vitest run and an unrecognised command printing No test files found are still noTestsFound", () => {
    const want = { passed: false, noTestsFound: true, noTestsFoundPaths: ["tests/unit/foo.test.mjs"] };
    spawnSync.mockReturnValue(spawnResult(1, NO_FILES));
    const vitestRoot = mkProject({ cmd: "npx", args: ["vitest", "run"] });
    expect(runProjectTests(vitestRoot, { testPaths: ["tests/unit/foo.test.mjs"] })).toMatchObject(want);
    const makeRoot = mkProject({ cmd: "make", args: ["check"] });
    expect(runProjectTests(makeRoot, { testPaths: ["tests/unit/foo.test.mjs"] })).toMatchObject(want);
  });
});

describe("collected testResults", () => {
  it("pytest, vitest and jest results match their parser's output for the same output and report", () => {
    const py = mkProject({ cmd: "pytest", args: ["-q"] });
    spawnSync.mockReturnValue(spawnResult(0, PYTEST_OUT));
    const p = runProjectTests(py, { collectTestResults: { reportDir: path.join(py, "out") } });
    expect(p.testResults.available).toBe(true);
    expect(p.testResults).toMatchObject(parsePytestSummary(PYTEST_OUT));

    const vt = mkProject({ cmd: "npx", args: ["vitest", "run"] });
    const vtReport = vitestReportFor(vt);
    spawnSync.mockImplementation(writeReportAt("--outputFile.json=", vtReport, " Tests  1 passed (1)"));
    const v = runProjectTests(vt, { collectTestResults: { reportDir: path.join(vt, "out"), reportName: "r.json" } });
    expect(v.testResults.available).toBe(true);
    expect(v.testResults).toMatchObject(parseVitestJsonReport(vtReport, vt));

    const js = mkProject({ cmd: "npx", args: ["jest"] });
    const jsReport = jestReportFor(js);
    spawnSync.mockImplementation(writeReportAt("--outputFile=", jsReport, "Tests:       1 passed, 1 total"));
    const j = runProjectTests(js, { collectTestResults: { reportDir: path.join(js, "out"), reportName: "r.json" } });
    expect(j.testResults.available).toBe(true);
    expect(j.testResults).toMatchObject(parseJestJsonReport(jsReport, js));
  });

  it("an unrecognised command yields available false, reason runner_not_recognized, runner null", () => {
    const root = mkProject({ cmd: "make", args: ["check"] });
    const r = runProjectTests(root, { collectTestResults: { reportDir: path.join(root, "out") } });
    expect(r.testResults).toMatchObject({ available: false, reason: "runner_not_recognized", runner: null });
  });

  it("every collected testResults has the normalized shape", () => {
    const problems = [];

    const py = mkProject({ cmd: "pytest", args: ["-q"] });
    spawnSync.mockReturnValue(spawnResult(0, PYTEST_OUT));
    problems.push(...shapeProblems(runProjectTests(py, { collectTestResults: { reportDir: path.join(py, "out") } }).testResults, "pytest"));

    const vt = mkProject({ cmd: "npx", args: ["vitest", "run"] });
    spawnSync.mockImplementation(writeReportAt("--outputFile.json=", vitestReportFor(vt), " Tests  1 passed (1)"));
    problems.push(...shapeProblems(runProjectTests(vt, { collectTestResults: { reportDir: path.join(vt, "out"), reportName: "r.json" } }).testResults, "vitest"));

    const js = mkProject({ cmd: "npx", args: ["jest"] });
    spawnSync.mockReset();
    spawnSync.mockReturnValue(spawnResult(0, "Tests:       1 passed, 1 total"));
    problems.push(...shapeProblems(runProjectTests(js, { collectTestResults: { reportDir: path.join(js, "out") } }).testResults, "jest report missing"));

    const mk = mkProject({ cmd: "make", args: ["check"] });
    problems.push(...shapeProblems(runProjectTests(mk, { collectTestResults: { reportDir: path.join(mk, "out") } }).testResults, "unrecognised"));

    spawnSync.mockReturnValue({ status: null, signal: "SIGTERM", stdout: "", stderr: "" });
    problems.push(...shapeProblems(runProjectTests(py, { collectTestResults: { reportDir: path.join(py, "out") } }).testResults, "timeout"));

    expect(problems).toEqual([]);
  });

  it("a two-partition built-in vitest run's merged testResults has the normalized shape", () => {
    const root = mkProject(null);
    fs.writeFileSync(path.join(root, "vitest.config.mock.mjs"), "export default {};\n");
    const testPaths = ["tests/unit/v.test.mjs", "tests/integration/w.test.mjs"];
    spawnSync.mockImplementation(writeBuiltinReport(vitestReportFor(root), " Tests  1 passed (1)"));
    const r = runProjectTests(root, { testPaths, collectTestResults: { reportDir: path.join(root, "out"), reportName: "r.json" } });
    const runs = spawnSync.mock.calls.filter(([, args]) => Array.isArray(args) && args.includes("--json-output"));
    expect(runs.length).toBe(2);
    expect(shapeProblems(r.testResults, "merged")).toEqual([]);
    expect(r.testResults).toMatchObject({ available: true, runner: "vitest" });
  });

  it("a timeout record carries the runner id, and null for an unrecognised command", () => {
    spawnSync.mockReturnValue({ status: null, signal: "SIGTERM", stdout: "", stderr: "" });
    const py = mkProject({ cmd: "pytest", args: ["-q"] });
    const p = runProjectTests(py, { collectTestResults: { reportDir: path.join(py, "out") } });
    expect(p.testResults).toMatchObject({ available: false, reason: "timeout", runner: "pytest" });
    const mk = mkProject({ cmd: "make", args: ["check"] });
    const m = runProjectTests(mk, { collectTestResults: { reportDir: path.join(mk, "out") } });
    expect(m.testResults).toMatchObject({ available: false, reason: "timeout", runner: null });
  });
});

describe("normalizeResult", () => {
  it("an available record gets array lists and finite counts; skippedCount defaults to the skipped array length", () => {
    const n = normalizeResult({ available: true, passed: ["a"], skipped: ["s1", "s2"] }, "vitest");
    for (const k of LISTS) expect(Array.isArray(n[k]), k).toBe(true);
    expect(n.passed).toEqual(["a"]);
    expect(n.skippedCount).toBe(2);
    expect(n.deselectedCount).toBe(0);
    expect(n.runner).toBe("vitest");
  });

  it("a finite adapter-supplied skippedCount is kept", () => {
    const n = normalizeResult({ available: true, runner: "pytest", passed: [], skipped: [], skippedCount: 5, deselectedCount: 2 }, "pytest");
    expect(n.skippedCount).toBe(5);
    expect(n.deselectedCount).toBe(2);
    expect(n.skipped).toEqual([]);
  });

  it("an unavailable or malformed record is available false with a non-empty reason", () => {
    const raws = [null, undefined, 42, "x", { available: false, reason: "timeout" }, { available: false, reason: "" }, { available: false }, { available: "yes" }];
    const seen = raws.map((raw) => {
      const n = normalizeResult(raw, "jest");
      return [n.available, n.reason];
    });
    expect(seen).toEqual([
      [false, "result_malformed"],
      [false, "result_malformed"],
      [false, "result_malformed"],
      [false, "result_malformed"],
      [false, "timeout"],
      [false, "result_malformed"],
      [false, "result_malformed"],
      [false, "result_malformed"],
    ]);
  });

  it("an own runner key wins, an explicit null included; the second argument fills only a missing key", () => {
    expect(normalizeResult({ ...UNAVAILABLE("runner_not_recognized"), runner: null }, "exit-code-only").runner).toBeNull();
    expect(normalizeResult({ ...UNAVAILABLE("runner_not_recognized"), runner: null }, "exit-code-only").reason).toBe("runner_not_recognized");
    expect(normalizeResult({ available: true, runner: null, passed: [] }, "vitest").runner).toBeNull();
    expect(normalizeResult({ available: true, runner: "jest", passed: [] }, "vitest").runner).toBe("jest");
    expect(normalizeResult(UNAVAILABLE("timeout"), "pytest").runner).toBe("pytest");
    expect(normalizeResult(null, null).runner).toBeNull();
    expect(EXIT_CODE_ONLY.collect({ output: "", reportPath: null, projectRoot: "/" })).toMatchObject({ runner: null });
  });
});
