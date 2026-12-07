/**
 * backlog.fix.plan-ready-static-analysis-on-authored-test-blocks — rks_plan_ready runs
 * rks_exec's test static analysis (analyzeTestContent, whole-file) on an AUTHORED test-file
 * create block and reports a blocking create_test_block_static_analysis issue.
 *
 * Fixture test code lives in string literals; test-static-analysis masks literal interiors,
 * so it is not analysed as part of this file. Fences and CREATE FILE directives are built by
 * concatenation so this file can itself sit in a story's fenced create block.
 */
import { describe, it, expect, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import * as planReady from "../../packages/mcp-rks/src/server/plan-ready.mjs";
import { analyzeTestContent } from "../../packages/mcp-rks/src/server/test-static-analysis.mjs";

const { runPlanReadyTool, createTestBlockStaticAnalysisIssue, findCreateTestBlockStaticAnalysisIssues } = planReady;

const STORY = "backlog.test-story";
const TEST_PATH = "tests/unit/x.test.mjs";
const SRC_PATH = "packages/x/y.mjs";
const FENCE = "`" + "`" + "`";
const DIRECTIVE = "// CREATE" + " FILE: ";

const LOOP_ONLY = [
  'import { it, expect } from "vitest";',
  'it("every value is positive", () => {',
  "  for (const v of [1, 2, 3]) {",
  "    expect(v).toBeGreaterThan(0);",
  "  }",
  "});",
];
const COLLECTED = [
  'import { it, expect } from "vitest";',
  'it("every value is positive", () => {',
  "  const bad = [];",
  "  for (const v of [1, 2, 3]) {",
  "    if (v <= 0) bad.push(v);",
  "  }",
  "  expect(bad).toEqual([]);",
  "});",
];
const FLOAT = [
  'import { it, expect } from "vitest";',
  'it("ratio", () => {',
  "  const r = 1 / 3;",
  "  expect(r).toBe(0.33);",
  "});",
];

const roots = [];
afterEach(() => {
  for (const r of roots.splice(0)) {
    try { fs.rmSync(r, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

function makeRoot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "rks-test-block-sa-"));
  roots.push(root);
  fs.mkdirSync(path.join(root, "notes"), { recursive: true });
  return root;
}

function storyBody(target, blockLines) {
  const lines = ["## Problem", "", "Something.", "", "### Create directive", "", DIRECTIVE + target];
  if (blockLines) lines.push(FENCE + "js", ...blockLines, FENCE);
  lines.push("");
  return lines.join("\n");
}

function storyNote(target, blockLines) {
  return [
    "---",
    'id: "' + STORY + '"',
    'title: "Test Story"',
    'phase: "ready"',
    "targetFiles:",
    '  - path: "' + target + '"',
    '    op: "create"',
    "testRequirements:",
    '  - "Test something"',
    "---",
    "",
    storyBody(target, blockLines),
  ].join("\n");
}

async function planReadyOn(target, blockLines) {
  const root = makeRoot();
  fs.writeFileSync(path.join(root, "notes", STORY + ".md"), storyNote(target, blockLines));
  return runPlanReadyTool({ projectId: "test", problemId: STORY, projectRoot: root });
}

const checksFor = (res, file) => (res.issues || []).filter((i) => i.file === file).map((i) => i.check);

describe("plan-ready authored test-block static analysis", () => {
  it("plan-ready.mjs exports createTestBlockStaticAnalysisIssue and findCreateTestBlockStaticAnalysisIssues", () => {
    expect(typeof createTestBlockStaticAnalysisIssue).toBe("function");
    expect(typeof findCreateTestBlockStaticAnalysisIssues).toBe("function");
  });

  it("a loop-only assertion in an authored test-file create block makes plan_ready not ready with create_test_block_static_analysis", async () => {
    const res = await planReadyOn(TEST_PATH, LOOP_ONLY);
    expect(res.ready).toBe(false);
    const issue = (res.issues || []).find((i) => i.check === "create_test_block_static_analysis");
    expect(issue?.file).toBe(TEST_PATH);
    expect((issue?.findings || []).map((f) => f.type)).toContain("iteration_only_assertion");
  });

  it("the same story asserting on a collected array after the loop raises no create_test_block_static_analysis", async () => {
    const res = await planReadyOn(TEST_PATH, COLLECTED);
    expect(checksFor(res, TEST_PATH)).not.toContain("create_test_block_static_analysis");
    expect(checksFor(res, TEST_PATH)).not.toContain("create_target_no_authorable_block");
  });

  it("a non-test create target is never analysed, whatever its content", async () => {
    const res = await planReadyOn(SRC_PATH, LOOP_ONLY);
    expect((res.issues || []).map((i) => i.check)).not.toContain("create_test_block_static_analysis");
    expect(checksFor(res, SRC_PATH)).not.toContain("create_target_no_authorable_block");
  });

  it("a test-file create target with no authorable block yields create_target_no_authorable_block only", async () => {
    const res = await planReadyOn(TEST_PATH, null);
    expect(checksFor(res, TEST_PATH)).toContain("create_target_no_authorable_block");
    expect(checksFor(res, TEST_PATH)).not.toContain("create_test_block_static_analysis");
  });

  it("the issue's findings are exactly the blocking findings analyzeTestContent reports for the block", () => {
    const blocks = [LOOP_ONLY, FLOAT].map((lines) => lines.join("\n"));
    const got = blocks.map((b) => createTestBlockStaticAnalysisIssue(new Map([[TEST_PATH, b]]), TEST_PATH)?.findings ?? []);
    const want = blocks.map((b) => analyzeTestContent(b, TEST_PATH).issues
      .filter((i) => i.changedByThisRun !== false)
      .map((i) => ({ type: i.type, line: i.line ?? null, message: i.message ?? "" })));
    expect(want.map((w) => w.length)).toEqual([1, 1]);
    expect(want.flat().map((f) => f.type)).toEqual(["iteration_only_assertion", "float_exact_equality"]);
    expect(got).toEqual(want);
  });

  it("findCreateTestBlockStaticAnalysisIssues skips a test-file target that already exists on disk", () => {
    const root = makeRoot();
    const body = storyBody(TEST_PATH, LOOP_ONLY);
    const frontmatter = { targetFiles: [{ path: TEST_PATH, op: "create" }] };
    const absent = findCreateTestBlockStaticAnalysisIssues({ frontmatter, body, projectRoot: root });
    fs.mkdirSync(path.join(root, "tests", "unit"), { recursive: true });
    fs.writeFileSync(path.join(root, TEST_PATH), "export {};\n");
    const present = findCreateTestBlockStaticAnalysisIssues({ frontmatter, body, projectRoot: root });
    expect(absent.map((i) => i.check)).toEqual(["create_test_block_static_analysis"]);
    expect(present).toEqual([]);
  });
});
