import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

vi.mock("child_process", async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, spawnSync: vi.fn() };
});

// Pass-through wrappers so one test can make detection throw once (ARCH Item 10).
vi.mock("../../packages/mcp-rks/src/shared/test-runner-detection.mjs", async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, detectTestRunners: vi.fn(actual.detectTestRunners), loadRunnerSigns: vi.fn(actual.loadRunnerSigns) };
});

import { spawnSync } from "child_process";
import { runProjectTests, testsRanFromVerification } from "../../packages/mcp-rks/src/exec/command-runner.mjs";
import { runFullSuiteGate } from "../../packages/mcp-rks/src/exec/full-suite-gate.mjs";
import { detectTestRunners, loadRunnerSigns } from "../../packages/mcp-rks/src/shared/test-runner-detection.mjs";

const REPO_ROOT = path.join(fileURLToPath(import.meta.url), "../../..");
const PATHS = ["tests/unit/foo.test.mjs"];
const PY_PATHS = ["tests/test_a.py"];
const builtinArgv = (paths) => ["node", "scripts/vitest-runner.mjs", "--config", "vitest.config.unit.mjs", "--timeout", "295000", ...paths];
const BUILTIN_ARGV = builtinArgv(PATHS);
const temps = [];
let errSpy;

/** A tmp root holding `files` ({ name: object | string }); objects are written as JSON. */
function mkRoot(files = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rks-detected-runner-"));
  temps.push(dir);
  Object.entries(files).map(([name, value]) =>
    fs.writeFileSync(path.join(dir, name), typeof value === "string" ? value : JSON.stringify(value)));
  return dir;
}

function writeProjectJson(dir, value) {
  fs.mkdirSync(path.join(dir, ".rks"), { recursive: true });
  fs.writeFileSync(path.join(dir, ".rks", "project.json"), JSON.stringify(value));
}

const argvOf = (i = 0) => [spawnSync.mock.calls[i][0], ...spawnSync.mock.calls[i][1]];

/** Run in a fresh root: the result, the spawn count, the first spawned argv (or null) and the console.error text. */
function run(files, options = {}) {
  spawnSync.mockClear();
  errSpy.mockClear();
  const root = mkRoot(files);
  const result = runProjectTests(root, options);
  const spawns = spawnSync.mock.calls.length;
  const log = errSpy.mock.calls.map((c) => String(c[0])).join("\n");
  return { root, result, spawns, argv: spawns > 0 ? argvOf() : null, log };
}

const rootFolderOf = (dir) => detectTestRunners(dir, { maxDepth: 0, rksVersion: null }).folders.find((f) => f.folder === ".");

const pkg = (body) => ({ "package.json": { name: "x", ...body } });
const JEST_ONLY = pkg({ devDependencies: { jest: "29.7.0" } });
const JEST_WITH_TEST_SCRIPT = pkg({ scripts: { test: "jest --ci" }, devDependencies: { jest: "29.7.0" } });
const VITEST_UNIT = pkg({ scripts: { "test:unit": "vitest run" }, devDependencies: { vitest: "2.1.4" } });
const VITEST_TEST_SCRIPT = pkg({ scripts: { test: "vitest run" }, devDependencies: { vitest: "2.1.4" } });
const VITEST_DEP_ONLY = pkg({ devDependencies: { vitest: "2.1.4" } });
const VITEST_CONFIG_ONLY = { "vitest.config.ts": "export default {};\n" };
const VITEST_PLAIN_SCRIPT = pkg({ scripts: { test: "node scripts/run-tests.mjs" }, devDependencies: { vitest: "2.1.4" } });
const PYTEST_ONLY = { "requirements.txt": "pytest==8.3.3\n" };
const MOCHA_ONLY = pkg({ devDependencies: { mocha: "10.0.0" } });
const SEVERAL = pkg({ devDependencies: { jest: "29.7.0", vitest: "2.1.4" } });
const BROKEN = { "package.json": "{ not json" };
const JS_NO_RUNNER = pkg({});
const SCRIPT_NO_SIGN = pkg({ scripts: { test: "x" } });
const PY_NO_RUNNER = { "requirements.txt": "requests==2.32.3\n" };
const BOTH_NO_RUNNER = { ...JS_NO_RUNNER, ...PY_NO_RUNNER };
const JEST_CONFIG_ONLY = { "jest.config.js": "module.exports = {};\n" };
const JEST_AND_PLAYWRIGHT = pkg({ devDependencies: { jest: "29.7.0", "@playwright/test": "1.48.0" } });
const VITEST_AND_PLAYWRIGHT = pkg({ scripts: { test: "vitest run" }, devDependencies: { vitest: "2.1.4", "@playwright/test": "1.48.0" } });
const VITEST_AND_PLAYWRIGHT_CONFIG = { ...VITEST_DEP_ONLY, "playwright.config.ts": "export default {};\n" };
const SEEDED = { "vitest.config.unit.mjs": "export default {};\n" };
const SEEDED_AND_PLAYWRIGHT = { ...SEEDED, ...pkg({ scripts: { test: "playwright test" }, devDependencies: { "@playwright/test": "1.48.0" } }) };
const SEVERAL_CONFIGS = { "jest.config.js": "module.exports = {};\n", "vitest.config.ts": "export default {};\n" };
const MOCHA_SCRIPT = pkg({ scripts: { test: "mocha" }, devDependencies: { mocha: "10.0.0" } });
const NODE_TEST_SCRIPT = pkg({ scripts: { test: "node --test" } });

beforeEach(() => {
  spawnSync.mockReset();
  spawnSync.mockReturnValue({ status: 0, signal: null, stdout: "ok\n", stderr: "" });
  errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  errSpy.mockRestore();
  temps.splice(0).map((dir) => fs.rmSync(dir, { recursive: true, force: true }));
});

describe("runProjectTests uses the detected test runner", () => {
  it("an explicit testCommand wins over a several-runner detection", () => {
    const root = mkRoot(SEVERAL);
    writeProjectJson(root, { testCommand: { cmd: "pytest", args: ["-q"] } });
    runProjectTests(root, { testPaths: PY_PATHS });
    expect(spawnSync).toHaveBeenCalledTimes(1);
    expect(argvOf()).toEqual(["pytest", "-q", ...PY_PATHS]);
  });

  it("jest with named test files runs npx jest with the files and never vitest", () => {
    const bare = run(JEST_ONLY, { testPaths: PATHS });
    const scripted = run(JEST_WITH_TEST_SCRIPT, { testPaths: PATHS });
    expect(bare.argv).toEqual(["npx", "jest", ...PATHS]);
    expect(scripted.argv).toEqual(["npx", "jest", ...PATHS]);
    expect(JSON.stringify([bare.argv, scripted.argv])).not.toContain("vitest");
  });

  it("jest without named test files runs the package script when there is one, else npx jest", () => {
    const bare = run(JEST_ONLY, {});
    const scripted = run(JEST_WITH_TEST_SCRIPT, {});
    expect(bare.argv).toEqual(["npx", "jest"]);
    expect(scripted.argv).toEqual(["npm", "test"]);
  });

  it("vitest with named test files starts the same built-in command as before", () => {
    const r = run(VITEST_UNIT, { testPaths: PATHS });
    expect(r.spawns).toBe(1);
    expect(r.argv).toEqual(BUILTIN_ARGV);
  });

  it("vitest without named test files runs test:unit, then test, then npx vitest run", () => {
    const argvs = [VITEST_UNIT, VITEST_TEST_SCRIPT, VITEST_DEP_ONLY, VITEST_CONFIG_ONLY].map((files) => run(files, {}).argv);
    expect(argvs).toEqual([
      ["npm", "run", "test:unit"],
      ["npm", "test"],
      ["npx", "vitest", "run"],
      ["npx", "vitest", "run"],
    ]);
  });

  it("pytest runs pytest with the named files, and pytest alone without them", () => {
    const withFiles = run(PYTEST_ONLY, { testPaths: PY_PATHS });
    const bare = run(PYTEST_ONLY, {});
    expect(withFiles.argv).toEqual(["pytest", ...PY_PATHS]);
    expect(bare.argv).toEqual(["pytest"]);
  });

  it("a package script that names no runner runs when the signs show one supported runner", () => {
    const r = run(VITEST_PLAIN_SCRIPT, {});
    expect(r.argv).toEqual(["npm", "test"]);
    expect(r.result.skipped).not.toBe(true);
  });

  it("collectTestResults adapter args go after the runner args and before the files", () => {
    const jest = run(JEST_ONLY, { testPaths: PATHS, collectTestResults: {} });
    const py = run(PYTEST_ONLY, { testPaths: PY_PATHS, collectTestResults: {} });
    expect(jest.argv.slice(0, 3)).toEqual(["npx", "jest", "--json"]);
    expect(jest.argv[3]).toMatch(/^--outputFile=/);
    expect(jest.argv.slice(4)).toEqual(PATHS);
    expect(py.argv).toEqual(["pytest", "-rA", "--color=no", ...PY_PATHS]);
  });

  it("one supported runner beside an unsupported one is run: jest with @playwright/test runs npx jest", () => {
    const withFiles = run(JEST_AND_PLAYWRIGHT, { testPaths: PATHS });
    const bare = run(JEST_AND_PLAYWRIGHT, {});
    expect(withFiles.argv).toEqual(["npx", "jest", ...PATHS]);
    expect(bare.argv).toEqual(["npx", "jest"]);
  });

  it("today's command still runs: vitest with @playwright/test or a playwright config runs vitest as before", () => {
    const scripted = [run(VITEST_AND_PLAYWRIGHT, { testPaths: PATHS }), run(VITEST_AND_PLAYWRIGHT, {})];
    const configured = [run(VITEST_AND_PLAYWRIGHT_CONFIG, { testPaths: PATHS }), run(VITEST_AND_PLAYWRIGHT_CONFIG, {})];
    expect(scripted.map((r) => r.argv)).toEqual([BUILTIN_ARGV, ["npm", "test"]]);
    expect(configured.map((r) => r.argv)).toEqual([BUILTIN_ARGV, ["npx", "vitest", "run"]]);
    expect([...scripted, ...configured].map((r) => r.result.notTested ?? false)).toEqual([false, false, false, false]);
  });

  it("today's command still runs: an rks-seeded vitest config beside @playwright/test runs as before", () => {
    const withFiles = run(SEEDED_AND_PLAYWRIGHT, { testPaths: PATHS });
    const bare = run(SEEDED_AND_PLAYWRIGHT, {});
    expect(withFiles.argv).toEqual(BUILTIN_ARGV);
    expect(bare.argv).toEqual(["npm", "test"]);
    expect([withFiles.result.notTested ?? false, bare.result.notTested ?? false]).toEqual([false, false]);
  });

  it("today's command still runs: jest beside vitest runs the built-in argv with files and npx vitest run without, and logs why", () => {
    const withFiles = run(SEVERAL, { testPaths: PATHS });
    const bare = run(SEVERAL, {});
    expect(withFiles.argv).toEqual(BUILTIN_ARGV);
    expect(bare.argv).toEqual(["npx", "vitest", "run"]);
    expect([withFiles.result.notTested ?? false, bare.result.notTested ?? false]).toEqual([false, false]);
    expect(withFiles.log).toContain("no test runner chosen");
    expect(withFiles.log).toContain("jest");
    expect(withFiles.log).toContain("vitest");
    expect(`${withFiles.log}\n${bare.log}`).not.toContain("testCommand");
  });

  it("today's command still runs: a mocha test script runs npm test without files and the built-in argv with files", () => {
    const bare = run(MOCHA_SCRIPT, {});
    const withFiles = run(MOCHA_SCRIPT, { testPaths: PATHS });
    expect(bare.argv).toEqual(["npm", "test"]);
    expect(withFiles.argv).toEqual(BUILTIN_ARGV);
    expect([bare.result.notTested ?? false, withFiles.result.notTested ?? false]).toEqual([false, false]);
    expect(bare.log).toContain("mocha");
  });

  it("today's command still runs: a node --test script runs npm test without files and the built-in argv with files", () => {
    const bare = run(NODE_TEST_SCRIPT, {});
    const withFiles = run(NODE_TEST_SCRIPT, { testPaths: PATHS });
    expect(rootFolderOf(bare.root).runners.map((r) => r.name)).toEqual(["node:test"]);
    expect(bare.argv).toEqual(["npm", "test"]);
    expect(withFiles.argv).toEqual(BUILTIN_ARGV);
    expect([bare.result.notTested ?? false, withFiles.result.notTested ?? false]).toEqual([false, false]);
    expect(bare.log).toContain("node:test");
  });

  it("today's command still runs: a broken package.json runs the built-in argv with files and is not tested without", () => {
    const withFiles = run(BROKEN, { testPaths: PATHS });
    const bare = run(BROKEN, {});
    expect(withFiles.argv).toEqual(BUILTIN_ARGV);
    expect(withFiles.result.notTested ?? false).toBe(false);
    expect(withFiles.log).toContain("package.json");
    expect(bare.spawns).toBe(0);
    expect(bare.result).toMatchObject({ skipped: true, passed: false, notTested: true });
    expect(bare.result.reason).toContain("not tested");
    expect(bare.result.reason).toContain("package.json");
  });

  it("no runner and no named test files is not tested, never passed, with no offer", () => {
    const results = [run({}, {}), run(JS_NO_RUNNER, {}), run(SCRIPT_NO_SIGN, {})];
    expect(results.map((r) => r.spawns)).toEqual([0, 0, 0]);
    expect(results.map((r) => [r.result.skipped, r.result.passed, r.result.offer ?? null])).toEqual([
      [true, false, null],
      [true, false, null],
      [true, false, null],
    ]);
    expect(results.every((r) => r.result.reason.includes("not tested"))).toBe(true);
  });

  it("no runner in a JavaScript root with named files runs the built-in argv as before and offers the JavaScript default", () => {
    const r = run(JS_NO_RUNNER, { testPaths: PATHS });
    const pkgAfter = JSON.parse(fs.readFileSync(path.join(r.root, "package.json"), "utf8"));
    expect(r.argv).toEqual(BUILTIN_ARGV);
    expect(r.result.notTested ?? false).toBe(false);
    expect(r.result.offer).toMatchObject({ runner: "vitest", ecosystem: "javascript", install: "npm install --save-dev vitest", isDefault: true });
    expect(r.result.offer.text).toContain("default");
    expect(pkgAfter).toEqual({ name: "x" });
    expect(fs.existsSync(path.join(r.root, "node_modules"))).toBe(false);
  });

  it("no runner in a Python root with named files runs the built-in argv as before and offers the Python default", () => {
    const py = run(PY_NO_RUNNER, { testPaths: PY_PATHS });
    const js = run(JS_NO_RUNNER, { testPaths: PATHS });
    expect(py.argv).toEqual(builtinArgv(PY_PATHS));
    expect(py.result.offer).toMatchObject({ runner: "pytest", ecosystem: "python", install: "pip install pytest", isDefault: true });
    expect(py.result.offer.runner).not.toBe(js.result.offer.runner);
  });

  it("no runner with named files and no manifest, or manifests of both ecosystems, runs as before and names no default", () => {
    const empty = run({}, { testPaths: PATHS });
    const both = run(BOTH_NO_RUNNER, { testPaths: PATHS });
    expect([empty.argv, both.argv]).toEqual([BUILTIN_ARGV, BUILTIN_ARGV]);
    expect([empty.result.offer ?? null, both.result.offer ?? null]).toEqual([null, null]);
    expect(empty.log).toContain("no runner setup is offered");
    expect(both.log).toContain("requirements.txt");
  });

  it("the full-suite gate blocks a not-tested run with no_test_runner", () => {
    const root = mkRoot(JS_NO_RUNNER);
    writeProjectJson(root, { fullSuiteGate: { enabled: true } });
    const g = runFullSuiteGate(root);
    expect(spawnSync).not.toHaveBeenCalled();
    expect(g).toMatchObject({ blocked: true, reason: "no_test_runner" });
    expect(g.passed).not.toBe(true);
  });

  it("testsRanFromVerification is false for every not-tested result", () => {
    const verdicts = [MOCHA_ONLY, SEVERAL_CONFIGS, BROKEN, JS_NO_RUNNER, {}, SCRIPT_NO_SIGN].map((files) => {
      const { result } = run(files, {});
      return [result.notTested, result.skipped, testsRanFromVerification(result)];
    });
    expect(verdicts).toEqual([
      [true, true, false],
      [true, true, false],
      [true, true, false],
      [true, true, false],
      [true, true, false],
      [true, true, false],
    ]);
  });

  it("this repository's root has vitest as its only supported runner and its scoped run keeps the built-in argv", () => {
    const rootFolder = rootFolderOf(REPO_ROOT);
    expect(rootFolder.outcome).not.toBe("broken");
    expect(rootFolder.runners.filter((r) => r.supported).map((r) => r.name)).toEqual(["vitest"]);
    spawnSync.mockClear();
    runProjectTests(REPO_ROOT, { testPaths: PATHS });
    expect(argvOf()).toEqual(BUILTIN_ARGV);
  });

  it("an rks-seeded vitest config with no other runner sign keeps today's run and detection still reports none", () => {
    const withFiles = run(SEEDED, { testPaths: PATHS });
    const bare = run(SEEDED, {});
    const scripted = run({ ...SEEDED, ...SCRIPT_NO_SIGN }, {});
    const withJest = run({ ...SEEDED, ...JEST_ONLY }, { testPaths: PATHS });
    const rootFolder = detectTestRunners(withFiles.root, { maxDepth: 0, rksVersion: null }).folders.find((f) => f.folder === ".");
    expect(withFiles.argv).toEqual(BUILTIN_ARGV);
    expect(bare.spawns).toBe(0);
    expect(bare.result).toMatchObject({ skipped: true, passed: false });
    expect(bare.result.reason).toContain("not tested");
    expect(scripted.argv).toEqual(["npm", "test"]);
    expect(withJest.argv).toEqual(["npx", "jest", ...PATHS]);
    expect(rootFolder.outcome).toBe("none");
  });

  it("a detection error runs today's command, and is not tested only where today's run is the no-runner skip", () => {
    detectTestRunners.mockImplementationOnce(() => { throw new Error("EACCES: permission denied, stat 'jest.config.js'"); });
    const withFiles = run(JEST_ONLY, { testPaths: PATHS });
    detectTestRunners.mockImplementationOnce(() => { throw new Error("EACCES: permission denied, stat 'jest.config.js'"); });
    const other = run(JEST_CONFIG_ONLY, {});
    loadRunnerSigns.mockImplementationOnce(() => { throw new Error("Unexpected token in JSON at position 0"); });
    const signsFile = run(JEST_CONFIG_ONLY, {});
    expect(withFiles.argv).toEqual(BUILTIN_ARGV);
    expect(withFiles.log).toContain("detection failed");
    expect([other.spawns, signsFile.spawns]).toEqual([0, 0]);
    expect(other.result).toMatchObject({ skipped: true, passed: false, notTested: true });
    expect(other.result.reason).toContain("not tested");
    expect(other.result.reason).toContain("EACCES");
    expect(other.result.reason).not.toContain("test-runner-signs.json");
    expect(signsFile.result).toMatchObject({ skipped: true, passed: false, notTested: true });
    expect(signsFile.result.reason).toContain("test-runner-signs.json");
  });

  it("one supported runner beside an unsupported one is run: pytest with @playwright/test runs pytest", () => {
    const files = { ...PYTEST_ONLY, ...pkg({ devDependencies: { "@playwright/test": "1.48.0" } }) };
    const withFiles = run(files, { testPaths: PY_PATHS });
    const bare = run(files, {});
    expect(rootFolderOf(withFiles.root).runners.map((r) => [r.name, r.supported]).sort()).toEqual([["playwright", false], ["pytest", true]]);
    expect(withFiles.argv).toEqual(["pytest", ...PY_PATHS]);
    expect(bare.argv).toEqual(["pytest"]);
  });

  it("collectTestResults adapter args stay in place when the one supported runner sits beside an unsupported one", () => {
    const jest = run(JEST_AND_PLAYWRIGHT, { testPaths: PATHS, collectTestResults: {} });
    const py = run({ ...PYTEST_ONLY, ...pkg({ devDependencies: { "@playwright/test": "1.48.0" } }) }, { testPaths: PY_PATHS, collectTestResults: {} });
    expect(jest.argv.slice(0, 3)).toEqual(["npx", "jest", "--json"]);
    expect(jest.argv[3]).toMatch(/^--outputFile=/);
    expect(jest.argv.slice(4)).toEqual(PATHS);
    expect(py.argv).toEqual(["pytest", "-rA", "--color=no", ...PY_PATHS]);
  });

  it("no console.error line on any logged fallback path contains testCommand", () => {
    const fail = () => { throw new Error("EACCES: permission denied, stat 'jest.config.js'"); };
    const logs = [
      run(BROKEN, { testPaths: PATHS }).log,
      run(BROKEN, {}).log,
      run({}, { testPaths: PATHS }).log,
      run(BOTH_NO_RUNNER, { testPaths: PATHS }).log,
      run(SEVERAL, {}).log,
      run(MOCHA_SCRIPT, { testPaths: PATHS }).log,
      run(SEEDED, {}).log,
    ];
    detectTestRunners.mockImplementationOnce(fail);
    logs.push(run(JEST_ONLY, { testPaths: PATHS }).log);
    detectTestRunners.mockImplementationOnce(fail);
    logs.push(run(JEST_CONFIG_ONLY, {}).log);
    loadRunnerSigns.mockImplementationOnce(() => { throw new Error("Unexpected token in JSON at position 0"); });
    logs.push(run(JEST_CONFIG_ONLY, {}).log);
    const logged = logs.map((l) => l.length > 0);
    const withTestCommand = logs.filter((l) => l.includes("testCommand"));
    expect(logged.slice(0, 6).concat(logged.slice(7))).toEqual(Array(9).fill(true));
    expect(withTestCommand).toEqual([]);
  });

  it("an rks-seeded config with no package script is not tested with a reason naming the seeded config", () => {
    const unit = run(SEEDED, {});
    const baseCfg = run({ "vitest.config.base.mjs": "export default {};\n" }, {});
    expect([unit.spawns, baseCfg.spawns]).toEqual([0, 0]);
    expect(unit.result).toMatchObject({ skipped: true, passed: false, notTested: true });
    expect(unit.result.reason).toContain("not tested");
    expect(unit.result.reason).toContain("vitest.config.unit.mjs");
    expect(baseCfg.result.reason).toContain("vitest.config.base.mjs");
  });
});
