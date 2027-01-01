// backlog.fix.ci-workflow-test-file-references-must-exist
import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import yaml from "js-yaml";
import { extractTestFileRefs, findMissingTestRefs } from "../../scripts/check-workflow-test-paths.mjs";

const ROOT = join(fileURLToPath(import.meta.url), "../../..");
const SCRIPT = join(ROOT, "scripts", "check-workflow-test-paths.mjs");
const ciText = readFileSync(join(ROOT, ".github", "workflows", "ci.yml"), "utf8");
const ci = yaml.load(ciText);

const temps = [];
function makeRepo(workflows, files = []) {
  const root = mkdtempSync(join(tmpdir(), "wf-test-paths-"));
  temps.push(root);
  mkdirSync(join(root, ".github", "workflows"), { recursive: true });
  for (const [name, text] of Object.entries(workflows)) {
    writeFileSync(join(root, ".github", "workflows", name), text);
  }
  for (const f of files) {
    mkdirSync(dirname(join(root, f)), { recursive: true });
    writeFileSync(join(root, f), "");
  }
  return root;
}
function runCli(cwd) {
  return spawnSync(process.execPath, [SCRIPT], { cwd, encoding: "utf8", timeout: 15_000 });
}
afterEach(() => {
  while (temps.length) rmSync(temps.pop(), { recursive: true, force: true });
});

describe("check-workflow-test-paths script", () => {
  it("reports a missing path-qualified reference with workflow, line and ref", () => {
    const root = makeRepo({ "ci.yml": "name: x\n# runs tests/unit/gone.test.mjs\n" });
    expect(findMissingTestRefs(root)).toEqual([
      { workflow: ".github/workflows/ci.yml", line: 2, ref: "tests/unit/gone.test.mjs" },
    ]);
  });

  it("CLI exits 1 and prints every missing reference", () => {
    const root = makeRepo({
      "a.yml": "run: npx vitest run tests/unit/one.test.mjs\nrun: npx vitest run tests/unit/two.test.mjs\n",
    });
    const res = runCli(root);
    expect(res.error).toBeUndefined();
    expect(res.status).toBe(1);
    expect(res.stderr).toContain(".github/workflows/a.yml:1: test file not found: tests/unit/one.test.mjs");
    expect(res.stderr).toContain(".github/workflows/a.yml:2: test file not found: tests/unit/two.test.mjs");
  });

  it("reports a bare filename that matches no file under tests/ or packages/", () => {
    const root = makeRepo(
      { "ci.yml": "# see nowhere.test.mjs:12\n# see elsewhere.test.mjs\n# see vendored.test.mjs\n" },
      ["other/elsewhere.test.mjs", "packages/x/node_modules/vendored.test.mjs", "tests/node_modules/vendored.test.mjs"],
    );
    expect(findMissingTestRefs(root).map((m) => m.ref)).toEqual([
      "nowhere.test.mjs",
      "elsewhere.test.mjs",
      "vendored.test.mjs",
    ]);
  });

  it("resolves a bare filename found in a nested tests/ or packages/ directory", () => {
    const root = makeRepo(
      { "ci.yml": "# a.test.mjs\n# b.spec.mjs\n" },
      ["tests/unit/deep/a.test.mjs", "packages/p/src/b.spec.mjs"],
    );
    expect(findMissingTestRefs(root)).toEqual([]);
  });

  it("strips a :N line suffix before resolving", () => {
    expect(extractTestFileRefs("# tests/unit/a.test.mjs:96\n")).toEqual([{ ref: "tests/unit/a.test.mjs", line: 1 }]);
    const root = makeRepo({ "ci.yml": "# tests/unit/a.test.mjs:96\n" }, ["tests/unit/a.test.mjs"]);
    expect(findMissingTestRefs(root)).toEqual([]);
  });

  it("skips glob references", () => {
    expect(extractTestFileRefs("run: npx vitest run tests/integration/*.test.mjs\n")).toEqual([]);
    const root = makeRepo({ "ci.yml": "run: npx vitest run tests/integration/*.test.mjs\n" });
    expect(findMissingTestRefs(root)).toEqual([]);
  });

  it("scans .yaml workflow files as well as .yml", () => {
    const root = makeRepo({
      "release.yaml": "# tests/unit/missing.spec.mjs\n",
      "notes.txt": "# tests/unit/ignored.test.mjs\n",
    });
    expect(findMissingTestRefs(root)).toEqual([
      { workflow: ".github/workflows/release.yaml", line: 1, ref: "tests/unit/missing.spec.mjs" },
    ]);
  });

  it("CLI exits 0 when every named test file exists", () => {
    const root = makeRepo({ "ci.yml": "run: npx vitest run tests/unit/here.test.mjs\n" }, ["tests/unit/here.test.mjs"]);
    const res = runCli(root);
    expect(res.error).toBeUndefined();
    expect(res.status).toBe(0);
  });

  it("the repository itself has no missing workflow test references", () => {
    expect(findMissingTestRefs(ROOT)).toEqual([]);
  });
});

describe("ci.yml workflow test-file references", () => {
  it("ci.yml no longer names the stale unit-tier path", () => {
    expect(ciText).not.toContain("tests/unit/off-rail-hook-loadability.test.mjs");
  });

  it("the unit-tests env comment names the integration path and the integration-tests job", () => {
    const lines = ciText.split("\n");
    const start = lines.findIndex((l) => l.includes("- name: Run unit tests (shard"));
    const end = lines.findIndex((l, i) => i > start && l.includes("ROUTEKIT_RAG_EMBEDDINGS_MODE: stub"));
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const comment = lines.slice(start, end).filter((l) => l.trim().startsWith("#")).join("\n");
    expect(comment).toContain("tests/integration/off-rail-hook-loadability.test.mjs");
    expect(comment).toContain("integration-tests");
    expect(ciText).not.toContain("ONLY unit-tier path");
  });

  it("ROUTEKIT_RAG_EMBEDDINGS_MODE stays stub in unit-tests, macOS and integration-tests", () => {
    const allSteps = Object.values(ci.jobs).flatMap((j) => j.steps ?? []);
    const unitStep = ci.jobs["unit-tests"].steps.find((s) => typeof s.run === "string" && s.run.includes("vitest-runner.mjs"));
    const macStep = allSteps.find((s) => typeof s.run === "string" && s.run.includes("claude-cli plan-worker"));
    expect(unitStep.env.ROUTEKIT_RAG_EMBEDDINGS_MODE).toBe("stub");
    expect(macStep.env.ROUTEKIT_RAG_EMBEDDINGS_MODE).toBe("stub");
    const integ = ci.jobs["integration-tests"];
    const integEnvs = [integ.env ?? {}, ...(integ.steps ?? []).map((s) => s.env ?? {})];
    expect(integEnvs.some((e) => e.ROUTEKIT_RAG_EMBEDDINGS_MODE === "stub")).toBe(true);
  });

  it("unit-tests runs the checker as its own step before the unit test step", () => {
    const steps = ci.jobs["unit-tests"].steps;
    const checkIdx = steps.findIndex((s) => s.run === "node scripts/check-workflow-test-paths.mjs");
    const unitIdx = steps.findIndex((s) => typeof s.run === "string" && s.run.includes("vitest-runner.mjs"));
    expect(checkIdx).toBeGreaterThan(-1);
    expect(checkIdx).toBeLessThan(unitIdx);
    expect(steps[checkIdx]).not.toHaveProperty("continue-on-error");
    expect(steps[checkIdx]).not.toHaveProperty("if");
  });
});
