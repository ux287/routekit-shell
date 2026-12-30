/**
 * backlog.fix.ship-gate-scoped-run-observes-every-path: witnesses that spawn a real vitest.
 *
 * Each fixture is a throwaway project under the shared test temp base, outside the repo. It holds
 * its own tier configs (each sets bail: 1 and fileParallelism: false), a copy of
 * scripts/vitest-runner.mjs and scripts/lib/spawn-managed.mjs, and a node_modules symlink to
 * this repo's, so runFullSuiteGate drives a real vitest the way a ship does. The failing file is
 * padded to be the largest file, because vitest's default sequencer runs larger files first and
 * the bail-on case needs the failure to come before the passing files.
 */
import { describe, it, expect, afterEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { makeTempDir } from "../helpers/tmp.mjs";
import { runFullSuiteGate } from "../../packages/mcp-rks/src/exec/full-suite-gate.mjs";
import { runProjectTests } from "../../packages/mcp-rks/src/exec/command-runner.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const SPAWN_TIMEOUT_MS = 120_000;
const TEST_TIMEOUT_MS = 300_000;

const PASS = 'import { it, expect } from "vitest";\nit("passes", () => { expect(1).toBe(1); });\n';
const FAIL = 'import { it, expect } from "vitest";\nit("fails", () => { expect(1).toBe(2); });\n'
  + "// padding so this file sorts first under the size-ordered sequencer\n".repeat(400);

const UNIT = ["tests/unit/**/*.test.mjs"];
const MOCK = ["tests/integration/**/*.test.mjs"];
const E2E = ["tests/e2e/**/*.test.mjs"];

const tierConfig = (include) =>
  `export default { test: { include: ${JSON.stringify(include)}, bail: 1, fileParallelism: false } };\n`;

const fixtures = [];
afterEach(() => {
  for (const dir of fixtures.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function makeFixture({ configs, files, gateTestPaths }) {
  const root = makeTempDir("gate-bail-");
  fixtures.push(root);
  fs.mkdirSync(path.join(root, "scripts", "lib"), { recursive: true });
  fs.mkdirSync(path.join(root, ".rks"), { recursive: true });
  fs.copyFileSync(path.join(REPO_ROOT, "scripts", "vitest-runner.mjs"), path.join(root, "scripts", "vitest-runner.mjs"));
  fs.copyFileSync(path.join(REPO_ROOT, "scripts", "lib", "spawn-managed.mjs"), path.join(root, "scripts", "lib", "spawn-managed.mjs"));
  fs.symlinkSync(path.join(REPO_ROOT, "node_modules"), path.join(root, "node_modules"), "dir");
  for (const [name, include] of Object.entries(configs)) fs.writeFileSync(path.join(root, name), tierConfig(include));
  for (const [rel, src] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), src);
  }
  if (gateTestPaths) {
    fs.writeFileSync(path.join(root, ".rks", "project.json"), JSON.stringify({ fullSuiteGate: { enabled: true, testPaths: gateTestPaths } }));
  }
  return root;
}

const FAIL_FIRST = {
  "tests/unit/a-fail.test.mjs": FAIL,
  "tests/unit/b-pass.test.mjs": PASS,
  "tests/unit/c-pass.test.mjs": PASS,
  "tests/unit/d-pass.test.mjs": PASS,
};
const FAIL_FIRST_PATHS = Object.keys(FAIL_FIRST);

function runRunner(root, extra, label) {
  const out = path.join(root, ".rks", `runner-${label}.json`);
  const r = spawnSync(
    "node",
    ["scripts/vitest-runner.mjs", "--config", "vitest.config.unit.mjs", "--timeout", "100000", "--json-output", out, ...extra],
    { cwd: root, encoding: "utf8", timeout: SPAWN_TIMEOUT_MS },
  );
  expect(r.error).toBeUndefined();
  return { ...JSON.parse(fs.readFileSync(out, "utf8")), exitStatus: r.status };
}

const withoutBail = (projectRoot, opts) =>
  runProjectTests(projectRoot, Object.fromEntries(Object.entries(opts).filter(([key]) => key !== "bail")));

describe("scripts/vitest-runner.mjs bail forwarding against a real vitest", () => {
  it("forwards --bail 0 and --bail=0 so a failing first file no longer cancels the rest, and keeps the config bail when not given", () => {
    const root = makeFixture({ configs: { "vitest.config.unit.mjs": UNIT }, files: FAIL_FIRST });
    const spaced = runRunner(root, ["--bail", "0"], "spaced");
    const joined = runRunner(root, ["--bail=0"], "joined");
    const absent = runRunner(root, [], "absent");
    expect([spaced.numPassedTests, spaced.numFailedTests]).toEqual([3, 1]);
    expect([joined.numPassedTests, joined.numFailedTests]).toEqual([3, 1]);
    expect(absent.numPassedTests).toBeLessThan(3);
  }, TEST_TIMEOUT_MS);

  it("with --bail 0 or --bail=0 a failing first file still makes the runner exit non-zero while every file runs", () => {
    // backlog.fix.ci-unit-tier-reports-every-failure AC 4: --bail=0 changes how many files run, not the exit status.
    const root = makeFixture({ configs: { "vitest.config.unit.mjs": UNIT }, files: FAIL_FIRST });
    const spaced = runRunner(root, ["--bail", "0"], "spaced");
    const joined = runRunner(root, ["--bail=0"], "joined");
    expect([spaced.numPassedTests, spaced.numFailedTests]).toEqual([3, 1]);
    expect([joined.numPassedTests, joined.numFailedTests]).toEqual([3, 1]);
    expect(spaced.exitStatus).toBeGreaterThan(0);
    expect(joined.exitStatus).toBeGreaterThan(0);
    // Positive control: the same runner and flag on an all-passing fixture exits 0, so the non-zero above is the failing test.
    const greenRoot = makeFixture({ configs: { "vitest.config.unit.mjs": UNIT }, files: { "tests/unit/b-pass.test.mjs": PASS } });
    const green = runRunner(greenRoot, ["--bail=0"], "green");
    expect([green.numPassedTests, green.numFailedTests]).toEqual([1, 0]);
    expect(green.exitStatus).toBe(0);
  }, TEST_TIMEOUT_MS);
});

describe("runFullSuiteGate scoped run against a real vitest", () => {
  it("with bail off a first-file failure leaves every path observed and blocks as new_failures", () => {
    const root = makeFixture({ configs: { "vitest.config.unit.mjs": UNIT }, files: FAIL_FIRST, gateTestPaths: FAIL_FIRST_PATHS });
    const g = runFullSuiteGate(root);
    expect(g.unobservedPaths).toEqual([]);
    expect(g.newFailures).toEqual([expect.stringContaining("tests/unit/a-fail.test.mjs")]);
    expect(g.reason).toBe("new_failures");
  }, TEST_TIMEOUT_MS);

  it("with bail left on the cancelled paths are unobserved and block as full_suite_gate_path_unobserved", () => {
    const root = makeFixture({ configs: { "vitest.config.unit.mjs": UNIT }, files: FAIL_FIRST, gateTestPaths: FAIL_FIRST_PATHS });
    const g = runFullSuiteGate(root, { runTests: withoutBail });
    expect(g.reason).toBe("full_suite_gate_path_unobserved");
    expect(g.unobservedPaths.length).toBeGreaterThan(0);
    expect(g.unobservedPaths).not.toContain("tests/unit/a-fail.test.mjs");
  }, TEST_TIMEOUT_MS);

  it("a tests/e2e path runs in an e2e partition under vitest.config.e2e.mjs and is observed", () => {
    const files = { "tests/unit/u-pass.test.mjs": PASS, "tests/e2e/e-pass.test.mjs": PASS };
    const root = makeFixture({
      configs: { "vitest.config.unit.mjs": UNIT, "vitest.config.mock.mjs": MOCK, "vitest.config.e2e.mjs": E2E },
      files,
      gateTestPaths: Object.keys(files),
    });
    const g = runFullSuiteGate(root);
    const e2e = (g.commands ?? []).find((c) => c.args.includes("vitest.config.e2e.mjs"));
    expect(e2e?.args).toContain("tests/e2e/e-pass.test.mjs");
    expect(g.unobservedPaths).toEqual([]);
    expect(g.reason).toBe("no_new_failures");
  }, TEST_TIMEOUT_MS);

  it("a path no tier config selects stays unobserved and blocks", () => {
    const files = { "tests/unit/u-pass.test.mjs": PASS, "tests/e2e/e-pass.test.mjs": PASS, "tests/fixtures/x.test.mjs": PASS };
    const root = makeFixture({
      configs: { "vitest.config.unit.mjs": UNIT, "vitest.config.mock.mjs": MOCK },
      files,
      gateTestPaths: Object.keys(files),
    });
    const g = runFullSuiteGate(root);
    expect(g.reason).toBe("full_suite_gate_path_unobserved");
    expect(g.unobservedPaths).toEqual(expect.arrayContaining(["tests/e2e/e-pass.test.mjs", "tests/fixtures/x.test.mjs"]));
    expect(g.unobservedPaths).not.toContain("tests/unit/u-pass.test.mjs");
  }, TEST_TIMEOUT_MS);
});
