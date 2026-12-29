/**
 * backlog.feat.junit-xml-test-results: the generic junit adapter reads a JUnit XML report at a
 * project-configured path, read-only. spawnSync is mocked: no real subprocess is spawned.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

vi.mock("child_process", async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, spawnSync: vi.fn() };
});

import { spawnSync } from "child_process";
import { runProjectTests } from "../../packages/mcp-rks/src/exec/command-runner.mjs";
import { evaluateRequirementCoverage } from "../../packages/mcp-rks/src/exec/test-results.mjs";
import * as registry from "../../packages/mcp-rks/src/test-runners/index.mjs";
import junit, { MAX_REPORT_BYTES, MAX_REPORT_DEPTH, REASONS } from "../../packages/mcp-rks/src/test-runners/junit.mjs";

const COMMAND = { cmd: "node", args: ["run-tests.mjs"] };
const REPORT = "out/junit.xml";
const TEST_PATH = "tests/a.test.js";
const spawnResult = (status, stdout = "") => ({ status, signal: null, stdout, stderr: "" });

const temps = [];
const mkTemp = (prefix) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  temps.push(dir);
  return dir;
};
const mkProject = (config) => {
  const root = mkTemp("rks-junit-");
  fs.mkdirSync(path.join(root, ".rks"), { recursive: true });
  fs.writeFileSync(path.join(root, ".rks", "project.json"), JSON.stringify(config));
  return root;
};
// The ONE place the report-path setting's shape appears.
const junitSetting = (reportPath) => ({ testResults: { junitReport: reportPath } });
const mkJunitProject = (reportPath = REPORT) => mkProject({ testCommand: COMMAND, ...junitSetting(reportPath) });

const writeFile = (file, text) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};
const writesReport = (file, xml) => () => {
  writeFile(file, xml);
  return spawnResult(0, "done");
};
const collectOpts = (root) => ({ reportDir: path.join(root, ".rks-out"), reportName: "r.json" });
const run = (root, extra = {}) => runProjectTests(root, { testPaths: [TEST_PATH], collectTestResults: collectOpts(root), ...extra });
const runWith = (root, xml) => {
  spawnSync.mockImplementation(writesReport(path.join(root, REPORT), xml));
  return run(root);
};
const idOf = (name) => `${TEST_PATH} > ${name}`;
const shape = (tr) => ({ available: tr.available, reason: tr.reason, passed: tr.passed });
const refusedWith = (reason) => ({ available: false, reason, passed: [] });

const MIXED = [
  '<?xml version="1.0" encoding="UTF-8"?>',
  "<testsuites>",
  '  <testsuite name="a" tests="4" failures="1" errors="1" skipped="1">',
  '    <testcase file="tests/a.test.js" classname="a" name="adds"/>',
  '    <testcase file="tests/a.test.js" classname="a" name="subtracts"><failure message="x">boom</failure></testcase>',
  '    <testcase file="tests/a.test.js" classname="a" name="divides"><error message="y">crash</error></testcase>',
  '    <testcase file="tests/a.test.js" classname="a" name="later"><skipped/></testcase>',
  "  </testsuite>",
  "</testsuites>",
  "",
].join("\n");

const DUPLICATE = [
  '<?xml version="1.0" encoding="UTF-8"?>',
  "<testsuites>",
  '  <testsuite name="a" tests="2" failures="1" errors="0" skipped="0">',
  '    <testcase file="tests/a.test.js" classname="a" name="twice"/>',
  '    <testcase file="tests/a.test.js" classname="a" name="twice"><failure message="x">boom</failure></testcase>',
  "  </testsuite>",
  "</testsuites>",
  "",
].join("\n");

// console.error is spied (original output kept) so a refusal's log line and its order are observable.
let errSpy;
/**
 * The invocation order of the outside-path refusal log for `setting`, or -1 when it was not logged.
 * Compared with spawnSync.mock.invocationCallOrder, it shows the refusal came before the spawn.
 */
const refusalLogOrder = (setting) => {
  const line = `[rks.exec] runProjectTests - junit report refused (${REASONS.outside}): ${setting}`;
  const idx = errSpy.mock.calls.findIndex((c) => String(c[0]) === line);
  return idx === -1 ? -1 : errSpy.mock.invocationCallOrder[idx];
};

beforeEach(() => {
  spawnSync.mockReset();
  spawnSync.mockReturnValue(spawnResult(0, "ok"));
  errSpy = vi.spyOn(console, "error");
});

afterEach(() => {
  errSpy.mockRestore();
  while (temps.length) fs.rmSync(temps.pop(), { recursive: true, force: true });
});

describe("junit adapter collect", () => {
  it("a fresh report yields observed passed, failed and skipped ids with runner junit", () => {
    const tr = runWith(mkJunitProject(), MIXED).testResults;
    expect(tr).toMatchObject({ available: true, runner: "junit" });
    expect(tr.passed).toEqual([idOf("adds")]);
    expect([...tr.failed].sort()).toEqual([idOf("divides"), idOf("subtracts")]);
    expect(tr.skipped).toEqual([idOf("later")]);
  });

  it("the junit adapter is exported from the registry and never selected by argv", () => {
    expect(Object.values(registry).flat().includes(junit)).toBe(true);
    expect(registry.RUNNER_ADAPTERS.includes(junit)).toBe(false);
    const cases = [
      ["npx", ["vitest", "run"]],
      ["pytest", ["-q"]],
      ["npx", ["jest"]],
      ["npm", ["test"]],
      ["node", ["run-tests.mjs"]],
    ];
    const picked = cases.map(([cmd, args]) => registry.adapterFor(cmd, args));
    expect(picked.includes(junit)).toBe(false);
    expect(cases.map(([cmd, args]) => registry.detectResultAdapter(cmd, args))).toEqual(["vitest", "pytest", "jest", null, null]);
  });

  it("a pre-existing report that this run rewrites is read as fresh", () => {
    const root = mkJunitProject();
    // An earlier run's report of a different size: this run's rewrite changes size, so the snapshot sees it.
    writeFile(path.join(root, REPORT), DUPLICATE);
    const tr = runWith(root, MIXED).testResults;
    expect(tr).toMatchObject({ available: true, runner: "junit" });
    expect(tr.passed).toEqual([idOf("adds")]);
  });

  it("a same-size rewrite with a new modification time is read as fresh", () => {
    const root = mkJunitProject();
    const file = path.join(root, REPORT);
    // An earlier run's report with identical content (same size), its mtime an hour in the past.
    writeFile(file, MIXED);
    const old = Date.now() / 1000 - 3600;
    fs.utimesSync(file, old, old);
    const before = fs.statSync(file);
    const tr = runWith(root, MIXED).testResults;
    const after = fs.statSync(file);
    // Only the modification time changed: same size and same inode (writeFileSync rewrites in place).
    expect({ size: after.size, ino: after.ino }).toEqual({ size: before.size, ino: before.ino });
    expect(after.mtimeMs).not.toBe(before.mtimeMs);
    expect(tr).toMatchObject({ available: true, runner: "junit" });
    expect(tr.passed).toEqual([idOf("adds")]);
  });
});

describe("junit setting in runProjectTests", () => {
  it("a configured report is read via the junit adapter and adds no runner flags", () => {
    const root = mkJunitProject();
    const r = runWith(root, MIXED);
    expect(spawnSync.mock.calls[0][0]).toBe(COMMAND.cmd);
    expect(spawnSync.mock.calls[0][1]).toEqual([...COMMAND.args, TEST_PATH]);
    expect(r.testResults).toMatchObject({ available: true, runner: "junit" });
  });

  it("a command override also reads the configured report and adds no runner flags", () => {
    const root = mkProject({ testCommand: { cmd: "pytest", args: ["-q"] }, ...junitSetting(REPORT) });
    spawnSync.mockImplementation(writesReport(path.join(root, REPORT), MIXED));
    const r = run(root, { command: COMMAND });
    expect(spawnSync.mock.calls[0][0]).toBe(COMMAND.cmd);
    expect(spawnSync.mock.calls[0][1]).toEqual([...COMMAND.args, TEST_PATH]);
    expect(r.testResults).toMatchObject({ available: true, runner: "junit" });
  });

  it("a report path outside the project is refused", () => {
    const outside = path.join(mkTemp("rks-junit-outside-"), "junit.xml");
    writeFile(outside, MIXED);
    const absolute = run(mkJunitProject(outside)).testResults;
    // Project roots are created directly under os.tmpdir(), so "../<rel from tmpdir>" escapes the root.
    const dotdotSetting = "../" + path.relative(os.tmpdir(), outside);
    const dotdot = run(mkJunitProject(dotdotSetting)).testResults;
    expect(shape(absolute)).toEqual(refusedWith(REASONS.outside));
    expect(shape(dotdot)).toEqual(refusedWith(REASONS.outside));
    expect(JSON.stringify([absolute, dotdot])).not.toContain("subtracts");
    // Each refusal is logged before its own spawn.
    const [spawnAbsolute, spawnDotdot] = spawnSync.mock.invocationCallOrder;
    const logAbsolute = refusalLogOrder(outside);
    const logDotdot = refusalLogOrder(dotdotSetting);
    expect(logAbsolute).toBeGreaterThan(0);
    expect(logAbsolute).toBeLessThan(spawnAbsolute);
    expect(logDotdot).toBeGreaterThan(spawnAbsolute);
    expect(logDotdot).toBeLessThan(spawnDotdot);
    // The refusal happens before spawn and rks never deletes the report: the outside file is untouched.
    expect(fs.readFileSync(outside, "utf8")).toBe(MIXED);
    // A refused report path never stops the test command itself from running.
    expect(spawnSync).toHaveBeenCalledTimes(2);
  });

  it("a symlink inside the project that points outside is refused", () => {
    const outsideDir = mkTemp("rks-junit-outside-");
    const outside = path.join(outsideDir, "junit.xml");
    writeFile(outside, MIXED);
    const root = mkJunitProject("linked/junit.xml");
    fs.symlinkSync(outsideDir, path.join(root, "linked"), "dir");
    const tr = run(root).testResults;
    expect(shape(tr)).toEqual(refusedWith(REASONS.outside));
    expect(JSON.stringify(tr)).not.toContain("subtracts");
    const logged = refusalLogOrder("linked/junit.xml");
    expect(logged).toBeGreaterThan(0);
    expect(logged).toBeLessThan(spawnSync.mock.invocationCallOrder[0]);
    expect(fs.readFileSync(outside, "utf8")).toBe(MIXED);
    expect(spawnSync).toHaveBeenCalledTimes(1);
  });

  it("a dangling symlink inside the project that points outside is refused before the spawn", () => {
    const outsideDir = mkTemp("rks-junit-outside-");
    const outsideTarget = path.join(outsideDir, "junit.xml");
    const root = mkJunitProject(REPORT);
    fs.mkdirSync(path.join(root, "out"), { recursive: true });
    // The leaf is a symlink to an outside file that does not exist yet (dangling).
    fs.symlinkSync(outsideTarget, path.join(root, REPORT), "file");
    expect(fs.existsSync(outsideTarget)).toBe(false);
    const tr = run(root).testResults;
    expect(shape(tr)).toEqual(refusedWith(REASONS.outside));
    const logged = refusalLogOrder(REPORT);
    expect(logged).toBeGreaterThan(0);
    expect(logged).toBeLessThan(spawnSync.mock.invocationCallOrder[0]);
    // The test command still ran, and rks created nothing at the outside target.
    expect(spawnSync).toHaveBeenCalledTimes(1);
    expect(fs.existsSync(outsideTarget)).toBe(false);
  });

  it("detected and built-in runs ignore the setting", () => {
    const root = mkProject(junitSetting(REPORT));
    fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ scripts: { test: "vitest run" }, devDependencies: { vitest: "*" } }));
    spawnSync.mockImplementation(writesReport(path.join(root, REPORT), MIXED));
    const noPaths = runProjectTests(root, { collectTestResults: collectOpts(root) });
    const withPaths = run(root);
    // One spawn per run: the setting never stops either run from spawning the test command.
    expect(spawnSync).toHaveBeenCalledTimes(2);
    expect(noPaths.testResults?.runner ?? null).not.toBe("junit");
    expect(withPaths.testResults?.runner ?? null).not.toBe("junit");
    expect(JSON.stringify([noPaths.testResults ?? null, withPaths.testResults ?? null])).not.toContain("subtracts");
  });

  it("with the setting a run that selected no tests is still noTestsFound", () => {
    const VITEST = { cmd: "npx", args: ["vitest", "run"] };
    const configured = mkProject({ testCommand: VITEST, ...junitSetting(REPORT) });
    const overridden = mkProject({ testCommand: COMMAND, ...junitSetting(REPORT) });
    spawnSync.mockReturnValue(spawnResult(0, "No test files found, exiting with code 1"));
    const viaConfig = run(configured);
    const viaOverride = run(overridden, { command: VITEST });
    expect(spawnSync).toHaveBeenCalledTimes(2);
    // The command-line (vitest) adapter still decides zero-selection on both junit branches.
    expect({ noTestsFound: viaConfig.noTestsFound, passed: viaConfig.passed }).toEqual({ noTestsFound: true, passed: false });
    expect({ noTestsFound: viaOverride.noTestsFound, passed: viaOverride.passed }).toEqual({ noTestsFound: true, passed: false });
  });

  it("without the setting pytest, vitest and jest results are unchanged", () => {
    const cases = [
      [{ cmd: "pytest", args: ["-q"] }, "pytest"],
      [{ cmd: "npx", args: ["vitest", "run"] }, "vitest"],
      [{ cmd: "npx", args: ["jest"] }, "jest"],
    ];
    const seen = cases.map(([testCommand, id]) => {
      const root = mkProject({ testCommand });
      spawnSync.mockClear();
      const r = run(root);
      const reportPath = path.resolve(root, ".rks-out", "r.json");
      const want = [...testCommand.args, ...registry.resultCollectionArgs(id, { builtin: false, reportPath }), TEST_PATH];
      return { argv: spawnSync.mock.calls[0][1], want, runner: r.testResults.runner };
    });
    expect(seen.map((s) => s.argv)).toEqual(seen.map((s) => s.want));
    expect(seen.map((s) => s.runner)).toEqual(["pytest", "vitest", "jest"]);
  });
});

describe("junit report rejection", () => {
  it("a missing report is unavailable with a named reason", () => {
    const root = mkJunitProject();
    expect(shape(run(root).testResults)).toEqual(refusedWith(REASONS.missing));
    // rks never creates the configured report or its directory.
    expect(fs.existsSync(path.join(root, "out"))).toBe(false);
  });

  it("a report older than this run is unavailable with a named reason", () => {
    const root = mkJunitProject();
    const file = path.join(root, REPORT);
    writeFile(file, MIXED);
    const old = Date.now() / 1000 - 3600;
    fs.utimesSync(file, old, old);
    expect(shape(run(root).testResults)).toEqual(refusedWith(REASONS.stale));
    // Freshness comes from a pre-spawn snapshot, not a pre-spawn delete: the report is still there.
    expect(fs.readFileSync(file, "utf8")).toBe(MIXED);
  });

  it("a report an earlier run left moments ago is stale when this run does not rewrite it", () => {
    const root = mkJunitProject();
    const file = path.join(root, REPORT);
    writeFile(file, MIXED);
    // Written just now, so a time window would accept it; only the pre-spawn snapshot can call it stale.
    expect(Date.now() - fs.statSync(file).mtimeMs).toBeLessThan(2000);
    expect(shape(run(root).testResults)).toEqual(refusedWith(REASONS.stale));
    expect(fs.readFileSync(file, "utf8")).toBe(MIXED);
  });

  it("a broken or cut-off report is unavailable with a named reason", () => {
    const broken = '<testsuites><testsuite name="a" tests="1"><testcase name="x"></testsuite></testsuites>';
    const cutOff = MIXED.slice(0, Math.floor(MIXED.length / 2));
    expect(shape(runWith(mkJunitProject(), broken).testResults)).toEqual(refusedWith(REASONS.unparseable));
    expect(shape(runWith(mkJunitProject(), cutOff).testResults)).toEqual(refusedWith(REASONS.unparseable));
  });

  it("an oversized or too-deep report is unavailable with a named reason", () => {
    expect(Number.isFinite(MAX_REPORT_BYTES)).toBe(true);
    expect(Number.isFinite(MAX_REPORT_DEPTH)).toBe(true);
    const oversized = MIXED.replace("</testsuites>", `<!-- ${"x".repeat(MAX_REPORT_BYTES)} --></testsuites>`);
    const nest = MAX_REPORT_DEPTH + 1;
    const deep = `<testsuites>${'<testsuite name="d">'.repeat(nest)}${"</testsuite>".repeat(nest)}</testsuites>`;
    expect(shape(runWith(mkJunitProject(), oversized).testResults)).toEqual(refusedWith(REASONS.tooLarge));
    expect(shape(runWith(mkJunitProject(), deep).testResults)).toEqual(refusedWith(REASONS.tooDeep));
  });

  it("an inconsistent report is unavailable with a named reason", () => {
    const xml = MIXED.replace('tests="4"', 'tests="9"');
    expect(shape(runWith(mkJunitProject(), xml).testResults)).toEqual(refusedWith(REASONS.inconsistent));
  });

  it("an external entity is never read or expanded", () => {
    const sentinel = path.join(mkTemp("rks-junit-sentinel-"), "secret.txt");
    writeFile(sentinel, "SENTINEL-7f3a");
    const xml = [
      '<?xml version="1.0" encoding="UTF-8"?>',
      `<!DOCTYPE testsuites [<!ENTITY leak SYSTEM "file://${sentinel}">]>`,
      '<testsuites><testsuite name="a" tests="1" failures="0" errors="0" skipped="0">',
      '<testcase file="tests/a.test.js" classname="a" name="&leak;"/>',
      "</testsuite></testsuites>",
    ].join("\n");
    const tr = runWith(mkJunitProject(), xml).testResults;
    expect(shape(tr)).toEqual(refusedWith(REASONS.doctype));
    expect(JSON.stringify(tr)).not.toContain("SENTINEL-7f3a");
  });
});

describe("junit requirement coverage", () => {
  it("a mapped requirement on a passing testcase is recorded as observed", () => {
    const tr = runWith(mkJunitProject(), MIXED).testResults;
    const id = idOf("adds");
    expect(tr.passed).toContain(id);
    const ev = evaluateRequirementCoverage({
      testRequirements: ["adds works"],
      requirementCoverage: [{ index: 0, testFile: TEST_PATH, path: "adds" }],
      results: tr,
    });
    expect(ev).toMatchObject({ ok: true, outcome: "covered", verification: "observed" });
    expect(ev.entries[0].observedId).toBe(id);
  });

  it("duplicate ids with different results do not count as covered", () => {
    const tr = runWith(mkJunitProject(), DUPLICATE).testResults;
    // The raw per-testcase list keeps both outcomes, so observationsOf sees two candidates (ambiguous).
    const statuses = (tr.assertions || []).filter((a) => a.id === idOf("twice")).map((a) => a.status).sort();
    expect(statuses).toEqual(["failed", "passed"]);
    const ev = evaluateRequirementCoverage({
      testRequirements: ["twice works"],
      requirementCoverage: [{ index: 0, testFile: TEST_PATH, path: "twice" }],
      results: tr,
    });
    expect(ev.ok).toBe(false);
    expect(ev.outcome).not.toBe("covered");
  });
});
