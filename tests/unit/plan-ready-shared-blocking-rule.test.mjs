// CREATE FILE: tests/unit/plan-ready-shared-blocking-rule.test.mjs
/**
 * backlog.fix.test-static-analysis-unrecognised-test-forms-fail-closed, AC10: there is one
 * blocking rule. test-static-analysis.mjs exports isBlocking, and plan-ready's
 * createTestBlockStaticAnalysisIssue builds its findings with that same function.
 *
 * plan-ready passes no changed-line set, so the real analyzer never hands it an issue whose
 * changedByThisRun is false. This file therefore controls the analysis result: it mocks
 * test-static-analysis.mjs with the REAL module spread in (isBlocking and every other export stay
 * real) and replaces only analyzeTestContent with a stub that delegates to the real analyzer
 * unless a test sets a result. The mock is module-wide, so it lives in its own file and touches
 * no other plan-ready test. Fixture test code lives in string literals.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const h = vi.hoisted(() => ({ result: null }));

vi.mock("../../packages/mcp-rks/src/server/test-static-analysis.mjs", async (importOriginal) => {
  const real = await importOriginal();
  return {
    ...real,
    analyzeTestContent: vi.fn((content, label, opts) => h.result ?? real.analyzeTestContent(content, label, opts)),
  };
});

import { analyzeTestContent, isBlocking } from "../../packages/mcp-rks/src/server/test-static-analysis.mjs";
import { createTestBlockStaticAnalysisIssue } from "../../packages/mcp-rks/src/server/plan-ready.mjs";

const TEST_PATH = "tests/unit/x.test.mjs";
const BLOCK = [
  'import { it, expect } from "vitest";',
  'it("adds", () => {',
  "  expect(1 + 1).toBe(2);",
  "  expect(2 + 2).toBe(4);",
  "});",
  "",
].join("\n");

/** plan-ready's finding shape for one analyzer issue. */
const asFinding = (i) => ({ type: i.type, line: i.line ?? null, message: i.message ?? "" });

beforeEach(() => {
  h.result = null;
  analyzeTestContent.mockClear();
});

describe("one blocking rule — the exported isBlocking", () => {
  it("isBlocking blocks an always-blocking issue whatever changedByThisRun says, and passes only changedByThisRun false without the flag", () => {
    const CASES = {
      alwaysUnchanged: { changedByThisRun: false, blocksRegardlessOfChange: true },
      alwaysChanged: { changedByThisRun: true, blocksRegardlessOfChange: true },
      alwaysUnmeasured: { changedByThisRun: null, blocksRegardlessOfChange: true },
      unmeasured: { changedByThisRun: null },
      changed: { changedByThisRun: true },
      flagAbsent: {},
      unchanged: { changedByThisRun: false },
    };
    expect(typeof isBlocking).toBe("function");
    const got = Object.fromEntries(Object.entries(CASES).map(([name, issue]) => [name, isBlocking(issue)]));
    expect(got).toEqual({
      alwaysUnchanged: true,
      alwaysChanged: true,
      alwaysUnmeasured: true,
      unmeasured: true,
      changed: true,
      flagAbsent: true,
      unchanged: false,
    });
  });
});

describe("one blocking rule — plan-ready's createTestBlockStaticAnalysisIssue", () => {
  it("keeps an always-blocking issue whose changedByThisRun is false, and its findings equal the issues the exported isBlocking keeps", () => {
    const ISSUES = [
      { type: "unrecognised_test_form", line: 2, changedByThisRun: false, blocksRegardlessOfChange: true, message: "always blocks" },
      { type: "float_exact_equality", line: 3, changedByThisRun: false, message: "outside the changed lines" },
      { type: "no_assertions", line: 4, changedByThisRun: null, message: "unmeasured" },
      { type: "iteration_only_assertion", line: 5, changedByThisRun: true, message: "changed" },
    ];
    h.result = { ok: false, issues: ISSUES, warnings: [] };
    const issue = createTestBlockStaticAnalysisIssue(new Map([[TEST_PATH, BLOCK]]), TEST_PATH);
    // Positive control: plan-ready consulted the controlled analysis for this very block.
    expect(analyzeTestContent).toHaveBeenCalledWith(BLOCK, TEST_PATH);
    expect(issue?.check).toBe("create_test_block_static_analysis");
    expect(issue?.findings).toEqual([
      { type: "unrecognised_test_form", line: 2, message: "always blocks" },
      { type: "no_assertions", line: 4, message: "unmeasured" },
      { type: "iteration_only_assertion", line: 5, message: "changed" },
    ]);
    expect(issue?.findings).toEqual(ISSUES.filter(isBlocking).map(asFinding));
  });
});
