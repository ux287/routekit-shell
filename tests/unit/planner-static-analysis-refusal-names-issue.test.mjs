/**
 * backlog.fix.planner-static-analysis-refusal-names-issue
 * The deferred_test_coverage static-analysis refusal in checkDecomposedChildTestCoverage names
 * each analyzer issue (type, file, line, message), never renders a missing field as undefined,
 * carries the analyzer issues as structured data, and still refuses for any issue shape.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { fileURLToPath } from "url";

// Hoisted module mocks. vi.mock is hoisted above the imports and survives vi.resetModules, so
// every import of planner.mjs in this file gets these stubs in place of the real modules:
// - "@routekit/rag/tools": the convention at tests/unit/planner-decomposed-gate.test.mjs:18-21.
//   It replaces packages/rag/src/tools.mjs only.
// - "@xenova/transformers": planner.mjs imports the "@routekit/rag" barrel, which re-exports
//   embedding-pipeline.mjs, which imports pipeline from this package. The stub keeps that import
//   from evaluating the real package and the onnxruntime-node package it depends on.
// - "@lancedb/lancedb": planner.mjs imports ../rag-context.mjs, which imports connect from this
//   native package. The stub keeps that import from loading the real package.
// These stubs cover these three specifiers only; they say nothing about any other module.
vi.mock("@routekit/rag/tools", () => ({
  runRagEmbed: vi.fn().mockResolvedValue({ ok: true, addedEmbeddings: 0, removedCount: 0 }),
  getLastEmbedTime: vi.fn().mockResolvedValue(0),
  ensureRagIndex: vi.fn().mockResolvedValue({ ok: true }),
}));
vi.mock("@xenova/transformers", () => ({ pipeline: vi.fn() }));
vi.mock("@lancedb/lancedb", () => ({ connect: vi.fn() }));

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "../..");
const PLANNER_PATH = path.join(ROOT, "packages/mcp-rks/src/server/planner.mjs");
const ANALYZER_PATH = path.join(ROOT, "packages/mcp-rks/src/server/test-static-analysis.mjs");

const FIXTURE_TEST_FILE = "tests/child-fixture.test.mjs";

// Fixture test sources live only inside string literals written to the tmp root.
const ASSERTION_FREE_SOURCE =
  'import { it } from "vitest";\n' +
  'it("does nothing useful", () => {\n' +
  '  const value = 1 + 1;\n' +
  '});\n';

const TWO_ASSERTION_SOURCE =
  'import { it, expect } from "vitest";\n' +
  'it("adds numbers", () => {\n' +
  '  expect(1 + 1).toBe(2);\n' +
  '  expect(2 + 2).toBe(4);\n' +
  '});\n';

function childStory() {
  return {
    id: "backlog.feat.parent-story.child-slice",
    parent: "backlog.feat.parent-story",
    testRequirements: ["AC1: the child slice works"],
    targetFiles: [
      { path: "src/child-slice.mjs", op: "edit" },
      { path: FIXTURE_TEST_FILE, op: "create" },
    ],
  };
}

function pickIssueFields(issue) {
  return {
    type: issue.type,
    file: issue.file,
    line: issue.line,
    severity: issue.severity,
    message: issue.message,
  };
}

describe("checkDecomposedChildTestCoverage static-analysis refusal", () => {
  let tmpRoot = null;
  let hadSkip = false;
  let savedSkip;

  beforeEach(() => {
    hadSkip = Object.prototype.hasOwnProperty.call(process.env, "RKS_SKIP_STATIC_ANALYSIS");
    savedSkip = process.env.RKS_SKIP_STATIC_ANALYSIS;
    delete process.env.RKS_SKIP_STATIC_ANALYSIS;
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "rks-refusal-names-issue-"));
  });

  afterEach(() => {
    vi.doUnmock(ANALYZER_PATH);
    vi.resetModules();
    if (hadSkip) process.env.RKS_SKIP_STATIC_ANALYSIS = savedSkip;
    else delete process.env.RKS_SKIP_STATIC_ANALYSIS;
    if (tmpRoot) fs.rmSync(tmpRoot, { recursive: true, force: true });
    tmpRoot = null;
  });

  function writeFixture(source) {
    const full = path.join(tmpRoot, FIXTURE_TEST_FILE);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, source, "utf8");
  }

  async function loadRealModules() {
    vi.resetModules();
    const planner = await import(PLANNER_PATH);
    const analyzer = await import(ANALYZER_PATH);
    return { planner, analyzer };
  }

  async function loadPlannerWithStub(stubResult) {
    vi.resetModules();
    vi.doMock(ANALYZER_PATH, async (importOriginal) => {
      const real = await importOriginal();
      return { ...real, analyzeTestQuality: () => stubResult };
    });
    return import(PLANNER_PATH);
  }

  it("message names each analyzer issue's type, file, line and message", async () => {
    writeFixture(ASSERTION_FREE_SOURCE);
    const { planner, analyzer } = await loadRealModules();
    const expected = analyzer.analyzeTestQuality(tmpRoot, [FIXTURE_TEST_FILE]);
    const result = await planner.checkDecomposedChildTestCoverage(tmpRoot, childStory());
    const missing = [];
    for (const issue of expected.issues) {
      for (const part of [issue.type, issue.file, String(issue.line), issue.message]) {
        if (!String(result.message).includes(part)) missing.push(part);
      }
    }
    expect(expected.issues.length).toBeGreaterThan(0);
    expect(result.ok).toBe(false);
    expect(result.error).toBe("deferred_test_coverage");
    expect(result.deferredFiles).toEqual([FIXTURE_TEST_FILE]);
    expect(missing).toEqual([]);
  });

  it("message for a real fixture never contains undefined", async () => {
    writeFixture(ASSERTION_FREE_SOURCE);
    const { planner } = await loadRealModules();
    const result = await planner.checkDecomposedChildTestCoverage(tmpRoot, childStory());
    expect(result.ok).toBe(false);
    expect(typeof result.message).toBe("string");
    expect(result.message).not.toContain("undefined");
  });

  it("result carries the analyzer issues as structured data", async () => {
    writeFixture(ASSERTION_FREE_SOURCE);
    const { planner, analyzer } = await loadRealModules();
    const expected = analyzer.analyzeTestQuality(tmpRoot, [FIXTURE_TEST_FILE]);
    const result = await planner.checkDecomposedChildTestCoverage(tmpRoot, childStory());
    expect(Array.isArray(result.issues)).toBe(true);
    expect(result.issues.length).toBe(expected.issues.length);
    expect(result.issues.map(pickIssueFields)).toEqual(expected.issues.map(pickIssueFields));
  });

  it("an unrecognised_test_form issue renders its type, file, line and message", async () => {
    const issue = {
      type: "unrecognised_test_form",
      file: FIXTURE_TEST_FILE,
      line: 7,
      severity: "critical",
      message: "Test declared in a form the analyzer cannot read",
    };
    const planner = await loadPlannerWithStub({ ok: false, issues: [issue], warnings: [] });
    const result = await planner.checkDecomposedChildTestCoverage(tmpRoot, childStory());
    expect(result.ok).toBe(false);
    expect(result.error).toBe("deferred_test_coverage");
    expect(result.message).toContain("unrecognised_test_form");
    expect(result.message).toContain(FIXTURE_TEST_FILE);
    expect(result.message).toContain("7");
    expect(result.message).toContain("Test declared in a form the analyzer cannot read");
  });

  it("an issue carrying only file still refuses without rendering undefined", async () => {
    const planner = await loadPlannerWithStub({ ok: false, issues: [{ file: FIXTURE_TEST_FILE }], warnings: [] });
    const result = await planner.checkDecomposedChildTestCoverage(tmpRoot, childStory());
    expect(result.ok).toBe(false);
    expect(result.error).toBe("deferred_test_coverage");
    expect(typeof result.message).toBe("string");
    expect(result.message.length).toBeGreaterThan(0);
    expect(result.message).not.toContain("undefined");
  });

  it("ok false with an empty issues array still refuses", async () => {
    const planner = await loadPlannerWithStub({ ok: false, issues: [], warnings: [] });
    const result = await planner.checkDecomposedChildTestCoverage(tmpRoot, childStory());
    expect(result.ok).toBe(false);
    expect(result.error).toBe("deferred_test_coverage");
    expect(result.deferredFiles).toEqual([FIXTURE_TEST_FILE]);
    expect(result.message).toContain("insufficient assertions");
    expect(result.message).not.toContain("no usable verdict");
  });

  it("a fixture with two assertions is not refused", async () => {
    writeFixture(TWO_ASSERTION_SOURCE);
    const { planner, analyzer } = await loadRealModules();
    const control = analyzer.analyzeTestQuality(tmpRoot, [FIXTURE_TEST_FILE]);
    const result = await planner.checkDecomposedChildTestCoverage(tmpRoot, childStory());
    expect(control.ok).toBe(true);
    expect(result.ok).toBe(true);
    expect(result.error).toBeUndefined();
  });

  it("ok false with a non-array issues value still refuses with an empty issues array", async () => {
    const planner = await loadPlannerWithStub({ ok: false, issues: "not-an-array", warnings: [] });
    const result = await planner.checkDecomposedChildTestCoverage(tmpRoot, childStory());
    expect(result.ok).toBe(false);
    expect(result.error).toBe("deferred_test_coverage");
    expect(result.deferredFiles).toEqual([FIXTURE_TEST_FILE]);
    expect(result.issues).toEqual([]);
    expect(typeof result.message).toBe("string");
    expect(result.message).not.toContain("undefined");
  });

  it("ok false with no issues field still refuses with an empty issues array", async () => {
    const planner = await loadPlannerWithStub({ ok: false });
    const result = await planner.checkDecomposedChildTestCoverage(tmpRoot, childStory());
    expect(result.ok).toBe(false);
    expect(result.error).toBe("deferred_test_coverage");
    expect(result.deferredFiles).toEqual([FIXTURE_TEST_FILE]);
    expect(result.issues).toEqual([]);
    expect(typeof result.message).toBe("string");
    expect(result.message).not.toContain("undefined");
  });

  it("a null analyzer result refuses instead of being allowed", async () => {
    const planner = await loadPlannerWithStub(null);
    const result = await planner.checkDecomposedChildTestCoverage(tmpRoot, childStory());
    expect(result.ok).toBe(false);
    expect(result.error).toBe("deferred_test_coverage");
    expect(result.deferredFiles).toEqual([FIXTURE_TEST_FILE]);
    expect(result.issues).toEqual([]);
    expect(typeof result.message).toBe("string");
    expect(result.message).toContain("no usable verdict");
    expect(result.message).not.toContain("insufficient assertions");
    expect(result.message).not.toContain("the analyzer reported a failure");
    expect(result.message).not.toContain("undefined");
  });

  it("a non-boolean ok value refuses instead of being allowed", async () => {
    const planner = await loadPlannerWithStub({ ok: "yes", issues: [], warnings: [] });
    const result = await planner.checkDecomposedChildTestCoverage(tmpRoot, childStory());
    expect(result.ok).toBe(false);
    expect(result.error).toBe("deferred_test_coverage");
    expect(result.deferredFiles).toEqual([FIXTURE_TEST_FILE]);
    expect(typeof result.message).toBe("string");
    expect(result.message).toContain("no usable verdict");
    expect(result.message).not.toContain("insufficient assertions");
    expect(result.message).not.toContain("the analyzer reported a failure");
    expect(result.message).not.toContain("undefined");
  });

  it("an issue whose type getter throws still refuses without rendering undefined", async () => {
    const issue = {
      get type() {
        throw new Error("type getter failed");
      },
      file: FIXTURE_TEST_FILE,
      line: 3,
      severity: "critical",
      message: "Getter fixture issue message",
    };
    const planner = await loadPlannerWithStub({ ok: false, issues: [issue], warnings: [] });
    const result = await planner.checkDecomposedChildTestCoverage(tmpRoot, childStory());
    expect(result.ok).toBe(false);
    expect(result.error).toBe("deferred_test_coverage");
    expect(typeof result.message).toBe("string");
    expect(result.message).toContain(FIXTURE_TEST_FILE);
    expect(result.message).toContain("Getter fixture issue message");
    expect(result.message).not.toContain("undefined");
  });

  it("an issue whose type is a Symbol still refuses without rendering undefined", async () => {
    const issue = {
      type: Symbol("rule"),
      file: FIXTURE_TEST_FILE,
      line: 5,
      severity: "critical",
      message: "Symbol fixture issue message",
    };
    const planner = await loadPlannerWithStub({ ok: false, issues: [issue], warnings: [] });
    const result = await planner.checkDecomposedChildTestCoverage(tmpRoot, childStory());
    expect(result.ok).toBe(false);
    expect(result.error).toBe("deferred_test_coverage");
    expect(typeof result.message).toBe("string");
    expect(result.message).toContain(FIXTURE_TEST_FILE);
    expect(result.message).toContain("Symbol fixture issue message");
    expect(result.message).not.toContain("undefined");
  });

  it("a result whose ok getter throws refuses with the no-usable-verdict message", async () => {
    const stub = {
      get ok() {
        throw new Error("ok getter failed");
      },
      issues: [],
      warnings: [],
    };
    const planner = await loadPlannerWithStub(stub);
    const result = await planner.checkDecomposedChildTestCoverage(tmpRoot, childStory());
    expect(result.ok).toBe(false);
    expect(result.error).toBe("deferred_test_coverage");
    expect(result.deferredFiles).toEqual([FIXTURE_TEST_FILE]);
    expect(result.issues).toEqual([]);
    expect(typeof result.message).toBe("string");
    expect(result.message).toContain("no usable verdict");
    expect(result.message).not.toContain("insufficient assertions");
    expect(result.message).not.toContain("undefined");
  });

  it("an Array-subclass issues value with a hostile species still refuses and names the issue", async () => {
    class HostileJoinResult {
      join() {
        return {
          toString() {
            throw new Error("joined value is not text");
          },
        };
      }
    }
    class SpeciesArray extends Array {
      static get [Symbol.species]() {
        return HostileJoinResult;
      }
    }
    const issues = new SpeciesArray();
    issues.push({
      type: "unrecognised_test_form",
      file: FIXTURE_TEST_FILE,
      line: 9,
      severity: "critical",
      message: "Species fixture issue message",
    });
    const planner = await loadPlannerWithStub({ ok: false, issues, warnings: [] });
    const result = await planner.checkDecomposedChildTestCoverage(tmpRoot, childStory());
    expect(result.ok).toBe(false);
    expect(result.error).toBe("deferred_test_coverage");
    expect(result.deferredFiles).toEqual([FIXTURE_TEST_FILE]);
    expect(Array.isArray(result.issues)).toBe(true);
    expect(Object.getPrototypeOf(result.issues)).toBe(Array.prototype);
    expect(result.issues.length).toBe(1);
    expect(typeof result.message).toBe("string");
    expect(result.message).toContain("insufficient assertions");
    expect(result.message).toContain(FIXTURE_TEST_FILE);
    expect(result.message).toContain("Species fixture issue message");
    expect(result.message).not.toContain("undefined");
  });
});
