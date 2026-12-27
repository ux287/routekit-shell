/**
 * backlog.fix.vitest-runner-json-output-flag-wins-over-env
 *
 * Real-spawn witness for the JSON report path precedence of scripts/vitest-runner.mjs:
 * an explicit --json-output value, then ROUTEKIT_VITEST_JSON_OUTPUT, then the generated
 * default under .rks/test-reports/. Each case runs a copy of the runner in a throwaway
 * fixture against a real vitest. Every subprocess is spawnSync with an explicit timeout.
 */
import { describe, it, expect, afterEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { makeTempDir } from "../helpers/tmp.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const RUNNER = path.join(REPO_ROOT, "scripts", "vitest-runner.mjs");
const SPAWN_TIMEOUT_MS = 120_000;
const TEST_TIMEOUT_MS = 180_000;
const ENV_KEY = "ROUTEKIT_VITEST_JSON_OUTPUT";
const PASS = 'import { it, expect } from "vitest";\nit("passes", () => { expect(1).toBe(1); });\n';

const fixtures = [];
afterEach(() => {
  for (const dir of fixtures.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function makeFixture() {
  const root = makeTempDir("runner-json-precedence-");
  fixtures.push(root);
  fs.mkdirSync(path.join(root, "scripts", "lib"), { recursive: true });
  fs.mkdirSync(path.join(root, "tests", "unit"), { recursive: true });
  fs.copyFileSync(RUNNER, path.join(root, "scripts", "vitest-runner.mjs"));
  fs.copyFileSync(path.join(REPO_ROOT, "scripts", "lib", "spawn-managed.mjs"), path.join(root, "scripts", "lib", "spawn-managed.mjs"));
  fs.symlinkSync(path.join(REPO_ROOT, "node_modules"), path.join(root, "node_modules"), "dir");
  fs.writeFileSync(path.join(root, "vitest.config.unit.mjs"), 'export default { test: { include: ["tests/unit/**/*.test.mjs"] } };\n');
  fs.writeFileSync(path.join(root, "tests", "unit", "p.test.mjs"), PASS);
  return root;
}

// envValue undefined => the env var is absent from the child's environment.
function runRunner(root, extraArgs, envValue) {
  const env = { ...process.env };
  delete env[ENV_KEY];
  if (envValue !== undefined) env[ENV_KEY] = envValue;
  const r = spawnSync(
    "node",
    ["scripts/vitest-runner.mjs", "--config", "vitest.config.unit.mjs", "--timeout", "100000", "tests/unit/p.test.mjs", ...extraArgs],
    { cwd: root, encoding: "utf8", env, timeout: SPAWN_TIMEOUT_MS },
  );
  expect(r.error).toBeUndefined();
  expect(r.status).toBe(0);
  return r;
}

const readReport = (file) => JSON.parse(fs.readFileSync(file, "utf8"));
const reportsDir = (root) => path.join(root, ".rks", "test-reports");
const reportsIn = (root) => (fs.existsSync(reportsDir(root)) ? fs.readdirSync(reportsDir(root)) : []);

describe("scripts/vitest-runner.mjs JSON report path precedence against a real vitest", () => {
  it("an explicit --json-output path wins over a different ROUTEKIT_VITEST_JSON_OUTPUT path", () => {
    const root = makeFixture();
    const flagPath = path.join(root, ".rks", "flag-report.json");
    const envRel = path.join(".rks", "test-reports", "vitest-unit-ci-shard2.json");
    runRunner(root, ["--json-output", flagPath], envRel);
    expect(readReport(flagPath).numPassedTests).toBe(1);
    expect(fs.existsSync(path.join(root, envRel))).toBe(false);
  }, TEST_TIMEOUT_MS);

  it("with only ROUTEKIT_VITEST_JSON_OUTPUT set the report is written to the env path", () => {
    const root = makeFixture();
    const envRel = path.join(".rks", "test-reports", "env-only.json");
    runRunner(root, [], envRel);
    expect(readReport(path.join(root, envRel)).numPassedTests).toBe(1);
  }, TEST_TIMEOUT_MS);

  it("a bare --json-output with the env var unset writes the generated default under .rks/test-reports", () => {
    const root = makeFixture();
    runRunner(root, ["--json-output"], undefined);
    const names = reportsIn(root);
    expect(names).toHaveLength(1);
    expect(names[0]).toMatch(/^vitest-unit-.+\.json$/);
    expect(readReport(path.join(reportsDir(root), names[0])).numPassedTests).toBe(1);
    expect(fs.existsSync(path.join(root, "true"))).toBe(false);
  }, TEST_TIMEOUT_MS);

  it("a bare --json-output with ROUTEKIT_VITEST_JSON_OUTPUT set still writes to the env path", () => {
    const root = makeFixture();
    const envRel = path.join(".rks", "test-reports", "env-with-bare-flag.json");
    runRunner(root, ["--json-output"], envRel);
    expect(readReport(path.join(root, envRel)).numPassedTests).toBe(1);
    expect(fs.existsSync(path.join(root, "true"))).toBe(false);
  }, TEST_TIMEOUT_MS);

  it("with neither the flag nor the env var set no JSON report is written", () => {
    const root = makeFixture();
    const r = runRunner(root, [], undefined);
    expect(r.stdout).toContain("p.test.mjs");
    expect(r.stdout).not.toContain("JSON report written to");
    expect(reportsIn(root)).toEqual([]);
  }, TEST_TIMEOUT_MS);

  it("the runner header comment states that an explicit --json-output value wins over ROUTEKIT_VITEST_JSON_OUTPUT", () => {
    const src = fs.readFileSync(RUNNER, "utf8");
    const header = src.slice(src.indexOf("/**"), src.indexOf("*/") + 2);
    expect(header).toMatch(/--json-output[^\n]*(wins over|takes precedence over)[\s\S]*ROUTEKIT_VITEST_JSON_OUTPUT/);
  });
});
