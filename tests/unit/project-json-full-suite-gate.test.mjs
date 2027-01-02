/**
 * backlog.chore.enable-repo-guard-ship-gate
 *
 * The repo's own .rks/project.json enables the scoped ship gate (fullSuiteGate.testPaths)
 * with the repo-wide guard tests, and every listed path ships to the rks-public mirror.
 * No subprocesses are spawned.
 */
import { describe, it, expect } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { fileURLToPath } from "url";
import yaml from "js-yaml";
import { applyExclude } from "../../packages/mcp-rks/src/server/publish.mjs";
import { resolveFullSuiteGateConfig, runFullSuiteGate } from "../../packages/mcp-rks/src/exec/full-suite-gate.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const pj = JSON.parse(fs.readFileSync(path.join(repoRoot, ".rks", "project.json"), "utf8"));
const gate = pj.fullSuiteGate;
const testPaths = (gate && Array.isArray(gate.testPaths)) ? gate.testPaths : [];
const TRIAGE = "tests/unit/telemetry-global-mock-triage.test.mjs";
const SELF = "tests/unit/project-json-full-suite-gate.test.mjs";

describe("repo fullSuiteGate config", () => {
  it("declares enabled true, no command, and testPaths including the triage guard", () => {
    expect(typeof gate).toBe("object");
    expect(gate).not.toBeNull();
    expect(Array.isArray(gate)).toBe(false);
    expect(gate.enabled).toBe(true);
    expect(Object.prototype.hasOwnProperty.call(gate, "command")).toBe(false);
    expect(Array.isArray(gate.testPaths)).toBe(true);
    expect(gate.testPaths.length).toBeGreaterThan(0);
    expect(gate.testPaths).toContain(TRIAGE);
  });

  it("every testPaths entry is a repo-relative existing file", () => {
    expect(testPaths.length).toBeGreaterThan(0);
    for (const entry of testPaths) {
      expect(typeof entry, String(entry)).toBe("string");
      expect(path.isAbsolute(entry), entry).toBe(false);
      expect(entry.split(/[\\/]/).includes(".."), entry).toBe(false);
      const abs = path.join(repoRoot, entry);
      expect(fs.existsSync(abs) && fs.statSync(abs).isFile(), entry).toBe(true);
    }
  });

  it("resolveFullSuiteGateConfig on the repo root returns the enabled scoped config", () => {
    const cfg = resolveFullSuiteGateConfig(repoRoot);
    expect(cfg.enabled).toBe(true);
    expect(cfg.misconfigured).toBeUndefined();
    expect(cfg.testPaths).toEqual([...new Set(testPaths)]);
  });

  it("testPaths holds no duplicate entry", () => {
    expect(testPaths.length).toBeGreaterThan(0);
    const duplicates = testPaths.filter((entry, i) => testPaths.indexOf(entry) !== i);
    expect(duplicates).toEqual([]);
  });

  it("fullSuiteGate is the last top-level key, immediately after onboarder", () => {
    const keys = Object.keys(pj);
    expect(keys[keys.length - 1]).toBe("fullSuiteGate");
    expect(keys[keys.length - 2]).toBe("onboarder");
  });

  const DRIFT_GUARD = "tests/unit/sync-cursor-rules.test.mjs";
  const DRIFT_NODE = `${DRIFT_GUARD} > committed shell Cursor rule (drift guard) > matches a fresh render of root CLAUDE.md`;
  const EXISTING_GUARDS = [
    TRIAGE,
    "tests/unit/exec-unscoped-commit-landmine.test.mjs",
    "tests/unit/rag/retire-legacy-rag-benchmark.test.mjs",
    "tests/unit/reports-outcome-derivation.test.mjs",
  ];

  it("testPaths includes the three tier-convention guards and knownFailing does not baseline them", () => {
    const TIER_GUARDS = [
      "tests/unit/unit-tier-purity.test.mjs",
      "tests/unit/subprocess-timeout-convention.test.mjs",
      "tests/unit/integration-suite-convention.test.mjs",
    ];
    const knownFailing = Array.isArray(gate.knownFailing) ? gate.knownFailing : [];
    expect(gate.testPaths).toEqual(expect.arrayContaining(TIER_GUARDS));
    expect(resolveFullSuiteGateConfig(repoRoot).testPaths).toEqual(expect.arrayContaining(TIER_GUARDS));
    expect(knownFailing.filter((id) => typeof id === "string" && TIER_GUARDS.some((g) => id.startsWith(g)))).toEqual([]);
  });

  it("adding the tier-convention guards keeps enabled, authoringGuards and the five existing entries unchanged", () => {
    expect(gate.enabled).toBe(true);
    expect(Object.prototype.hasOwnProperty.call(gate, "command")).toBe(false);
    expect(gate.authoringGuards).toEqual([{ id: "telemetry-mock-triage", module: "tests/_helpers/telemetry-mock-triage.mjs" }]);
    expect(gate.testPaths.slice(0, 5)).toEqual([
      TRIAGE,
      "tests/unit/exec-unscoped-commit-landmine.test.mjs",
      "tests/unit/rag/retire-legacy-rag-benchmark.test.mjs",
      "tests/unit/reports-outcome-derivation.test.mjs",
      DRIFT_GUARD,
    ]);
  });

  it("testPaths includes the Cursor rule drift guard alongside the four existing guards and knownFailing does not baseline it", () => {
    expect(gate.enabled).toBe(true);
    expect(gate.testPaths).toContain(DRIFT_GUARD);
    expect(gate.testPaths).toEqual(expect.arrayContaining(EXISTING_GUARDS));
    expect(resolveFullSuiteGateConfig(repoRoot).testPaths).toContain(DRIFT_GUARD);
    const knownFailing = Array.isArray(gate.knownFailing) ? gate.knownFailing : [];
    expect(knownFailing.filter((id) => typeof id === "string" && id.startsWith(DRIFT_GUARD))).toEqual([]);
  });

  it("a drifted Cursor rule blocks the repo gate even when the story testFiles omit the drift guard", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "rks-fsg-cursor-drift-"));
    try {
      const STORY_ONLY = "tests/unit/story-only-fixture.test.mjs";
      const fixtureGate = JSON.parse(JSON.stringify(gate));
      fs.mkdirSync(path.join(root, ".rks"), { recursive: true });
      fs.writeFileSync(path.join(root, ".rks", "project.json"), JSON.stringify({ fullSuiteGate: fixtureGate }, null, 2));
      for (const rel of [...testPaths, STORY_ONLY]) {
        fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
        fs.writeFileSync(path.join(root, rel), "");
      }
      const calls = [];
      const runTests = (projectRoot, opts) => {
        const paths = Array.isArray(opts && opts.testPaths) ? [...opts.testPaths] : [];
        calls.push({ projectRoot, testPaths: paths });
        return {
          exitCode: 1,
          output: "",
          command: { cmd: "npx", args: ["vitest", "run", ...paths] },
          testResults: {
            available: true,
            source: "stub",
            passed: paths.filter((p) => p !== DRIFT_GUARD).map((p) => `${p} > stub > passes`),
            failed: [DRIFT_NODE],
            failing: [],
            error: [],
            skipped: [],
          },
        };
      };

      const absent = runFullSuiteGate(root, { runTests });
      const withStory = runFullSuiteGate(root, { runTests, extraTestPaths: [STORY_ONLY] });

      expect(calls.length).toBe(2);
      expect(calls[0].projectRoot).toBe(root);
      expect(calls[0].testPaths).toContain(DRIFT_GUARD);
      expect(calls[0].testPaths).not.toContain(STORY_ONLY);
      expect(calls[1].testPaths).toContain(DRIFT_GUARD);
      expect(calls[1].testPaths).toContain(STORY_ONLY);
      expect(absent.blocked).toBe(true);
      expect(absent.reason).toBe("new_failures");
      expect(absent.newFailures).toContain(DRIFT_NODE);
      expect(withStory.blocked).toBe(true);
      expect(withStory.reason).toBe("new_failures");
      expect(withStory.newFailures).toContain(DRIFT_NODE);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("repo fullSuiteGate public mirror", () => {
  const profiles = yaml.load(fs.readFileSync(path.join(repoRoot, ".routekit", "publish-profiles.yaml"), "utf8"));
  const rksPublic = profiles.profiles["rks-public"];

  it("every testPaths entry survives the rks-public exclude list", () => {
    expect(testPaths.length).toBeGreaterThan(0);
    expect(applyExclude([...testPaths], rksPublic.exclude)).toEqual([...testPaths]);
  });

  it("this test file survives the rks-public exclude list", () => {
    expect(applyExclude([SELF], rksPublic.exclude)).toEqual([SELF]);
  });
});
