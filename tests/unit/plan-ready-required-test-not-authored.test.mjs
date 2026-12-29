import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { findRequiredTestNotAuthoredIssues, runPlanReadyTool } from "../../packages/mcp-rks/src/server/plan-ready.mjs";
import { readPlanReadyGate } from "../../packages/mcp-rks/src/server/handlers/governance.mjs";
import { TOOL_DESCRIPTION } from "../../packages/mcp-rks/src/workflow/arch-verdict.mjs";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const FENCE = "\u0060".repeat(3);
const STORY = "backlog.fix.fixture-story";
const SAMPLE = "tests/fixture/sample.test.mjs";
const OTHER = "tests/fixture/other.test.mjs";
const NEW = "tests/fixture/new.test.mjs";
const CHECK = "required_test_not_authored";
const SAMPLE_SOURCE = [
  'import { describe, it } from "vitest";',
  "",
  'describe("existing suite", () => {',
  '  it("existing case", () => {});',
  '  it("x > y", () => {});',
  '  it("case " + 1, () => {});',
  "});",
  "",
].join("\n");

let root;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "rtna-"));
  fs.mkdirSync(path.join(root, "tests", "fixture"), { recursive: true });
  fs.writeFileSync(path.join(root, SAMPLE), SAMPLE_SOURCE);
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

function issuesFor({ targetFiles = [{ path: SAMPLE, op: "edit" }], requirementCoverage, body = "" }) {
  const frontmatter = { id: STORY, targetFiles };
  if (requirementCoverage !== undefined) frontmatter.requirementCoverage = requirementCoverage;
  return findRequiredTestNotAuthoredIssues({ frontmatter, body, projectRoot: root });
}

function entry(testFile, testPath) {
  return [{ index: 0, testFile, path: testPath }];
}

function editBlock(label) {
  return [
    "## Changes",
    "",
    "### " + label,
    "@@SEARCH",
    "});",
    "@@REPLACE",
    "});",
    "",
    'describe("added suite", () => {',
    '  it("added case", () => {});',
    "});",
    "@@END",
    "",
  ].join("\n");
}

function createBlock(target, suite, title) {
  return [
    "## Changes",
    "",
    "### " + target,
    FENCE + "js",
    'import { describe, it } from "vitest";',
    'describe("' + suite + '", () => {',
    '  it("' + title + '", () => {});',
    "});",
    FENCE,
    "",
  ].join("\n");
}

function storyNote(testPath) {
  return [
    "---",
    'id: "' + STORY + '"',
    'title: "Fixture story"',
    'phase: "ready"',
    "targetFiles: []",
    "testRequirements:",
    '  - "Fixture requirement"',
    "requirementCoverage:",
    "  - index: 0",
    '    testFile: "' + SAMPLE + '"',
    '    path: "' + testPath + '"',
    "---",
    "",
    "## Problem",
    "",
    "Fixture.",
    "",
  ].join("\n");
}

const readRepo = (rel) => fs.readFileSync(path.join(REPO, rel), "utf8");

describe("required test not authored gate", () => {
  it("raises no issue for a named test that exists in its testFile on disk", () => {
    expect(issuesFor({ requirementCoverage: entry(SAMPLE, "existing suite > existing case") })).toEqual([]);
  });

  it("refuses a named test that is neither on disk nor authored in the story", () => {
    const issues = issuesFor({ requirementCoverage: entry(SAMPLE, "existing suite > missing case") });
    expect(issues.map((i) => [i.check, i.file, i.index, i.path])).toEqual([[CHECK, SAMPLE, 0, "existing suite > missing case"]]);
    expect(issues[0].message).toContain(STORY);
    expect(issues[0].suggestion).toContain("through QA");
  });

  it("raises no issue for a test authored in a SEARCH/REPLACE block labelled with its testFile", () => {
    const issues = issuesFor({ requirementCoverage: entry(SAMPLE, "added suite > added case"), body: editBlock(SAMPLE) });
    expect(issues).toEqual([]);
  });

  it("refuses a test authored only in a block labelled with a different file", () => {
    const issues = issuesFor({ requirementCoverage: entry(SAMPLE, "added suite > added case"), body: editBlock(OTHER) });
    expect(issues.map((i) => [i.check, i.file])).toEqual([[CHECK, SAMPLE]]);
  });

  it("raises no issue for a test authored in the create block for a new testFile", () => {
    const issues = issuesFor({
      targetFiles: [{ path: NEW, op: "create" }],
      requirementCoverage: entry(NEW, "new suite > new case"),
      body: createBlock(NEW, "new suite", "new case"),
    });
    expect(issues).toEqual([]);
  });

  it("does not count the on-disk text of a testFile the story declares op create", () => {
    const issues = issuesFor({
      targetFiles: [{ path: SAMPLE, op: "create" }],
      requirementCoverage: entry(SAMPLE, "existing suite > existing case"),
      body: createBlock(SAMPLE, "replacement suite", "replacement case"),
    });
    expect(issues.map((i) => [i.check, i.file])).toEqual([[CHECK, SAMPLE]]);
  });

  it("refuses a title the source holds only as a computed expression", () => {
    const issues = issuesFor({ requirementCoverage: entry(SAMPLE, "existing suite > case 1") });
    expect(issues.map((i) => [i.check, i.path])).toEqual([[CHECK, "existing suite > case 1"]]);
  });

  it("locates a title containing the path separator by partitioning the path", () => {
    expect(issuesFor({ requirementCoverage: entry(SAMPLE, "existing suite > x > y") })).toEqual([]);
  });

  it("refuses an entry without a testFile and path", () => {
    const issues = issuesFor({ requirementCoverage: [{ index: 0 }] });
    expect(issues.map((i) => [i.check, i.file])).toEqual([[CHECK, "requirementCoverage"]]);
  });

  it("refuses a requirementCoverage that is not an array", () => {
    const issues = issuesFor({ requirementCoverage: "not an array" });
    expect(issues.map((i) => [i.check, i.file])).toEqual([[CHECK, "requirementCoverage"]]);
  });

  it("raises no issue for a story without requirementCoverage", () => {
    expect(issuesFor({})).toEqual([]);
  });

});

describe("required test not authored gate wiring", () => {
  it("readPlanReadyGate reports the issue in gateIssues as check, file and suggestion", () => {
    const frontmatterFor = (testPath) => ({ id: STORY, targetFiles: [], requirementCoverage: entry(SAMPLE, testPath) });
    const missing = readPlanReadyGate({ projectRoot: root, parsed: { data: frontmatterFor("existing suite > missing case"), content: "" } });
    const present = readPlanReadyGate({ projectRoot: root, parsed: { data: frontmatterFor("existing suite > existing case"), content: "" } });
    const mine = missing.gateIssues.filter((g) => g.check === CHECK);
    expect(mine.map((g) => [Object.keys(g).sort(), g.file])).toEqual([[["check", "file", "suggestion"], SAMPLE]]);
    expect(mine[0].suggestion).toContain("through QA");
    expect(present.gateIssues.filter((g) => g.check === CHECK)).toEqual([]);
  });

  it("rks_plan_ready reports the issue as blocking and returns not ready", async () => {
    const notePath = path.join(root, "notes", STORY + ".md");
    fs.mkdirSync(path.join(root, "notes"), { recursive: true });
    fs.writeFileSync(notePath, storyNote("existing suite > missing case"));
    const refused = await runPlanReadyTool({ projectId: "test", problemId: STORY, projectRoot: root });
    fs.writeFileSync(notePath, storyNote("existing suite > existing case"));
    const passed = await runPlanReadyTool({ projectId: "test", problemId: STORY, projectRoot: root });
    expect(refused.ready).toBe(false);
    expect((refused.issues || []).filter((i) => i.check === CHECK).map((i) => [i.file, i.index, i.path])).toEqual([[SAMPLE, 0, "existing suite > missing case"]]);
    expect((refused.warnings || []).filter((w) => w.check === CHECK)).toEqual([]);
    expect((passed.issues || []).filter((i) => i.check === CHECK)).toEqual([]);
  });

  it("governance.mjs composes the predicate once, as the last concat term after create_block_fence_cut_short and before the anchored-location push, and every other gate predicate keeps its order", () => {
    const gov = readRepo("packages/mcp-rks/src/server/handlers/governance.mjs");
    const start = gov.search(/\nconst readPlanReadyGate\s*=/);
    const gateBody = gov.slice(start, gov.indexOf("export { readPlanReadyGate", start));
    const calls = [
      "findCreateTargetNoAuthorableBlockIssues(input)",
      "findCreateTestBlockStaticAnalysisIssues(input)",
      "findAuthoredEditOverlapIssues(input)",
      "findAnchorOnlyEditTargetIssues(input)",
      "findCreateBlockFenceCutShortIssues(input)",
      "findRequiredTestNotAuthoredIssues(input)",
      "findAnchoredLocationUneditedIssues(input)",
    ];
    const counts = calls.map((c) => gov.split(c).length - 1);
    const positions = calls.map((c) => gateBody.indexOf(c));
    expect(start).toBeGreaterThan(-1);
    expect(counts).toEqual([1, 1, 1, 1, 1, 1, 1]);
    expect(gateBody).toContain("findCreateBlockFenceCutShortIssues(input), findRequiredTestNotAuthoredIssues(input));");
    expect(positions.filter((p) => p < 0)).toEqual([]);
    expect(positions).toEqual([...positions].sort((a, b) => a - b));
  });

  it("plan-ready.mjs pushes the predicate once in runPlanReadyTool, after the anchor-only push", () => {
    const src = readRepo("packages/mcp-rks/src/server/plan-ready.mjs");
    const runBody = src.slice(src.indexOf("export async function runPlanReadyTool("));
    const anchorOnly = "issues.push(...findAnchorOnlyEditTargetIssues({ frontmatter, body, projectRoot }));";
    const fence = "issues.push(...findCreateBlockFenceCutShortIssues({ frontmatter, body, projectRoot }));";
    const mine = "issues.push(...findRequiredTestNotAuthoredIssues({ frontmatter, body, projectRoot }));";
    expect([src.split(mine).length - 1, runBody.split(mine).length - 1]).toEqual([1, 1]);
    expect(runBody.indexOf(anchorOnly)).toBeGreaterThan(-1);
    expect(runBody.indexOf(fence)).toBeGreaterThan(runBody.indexOf(anchorOnly));
    expect(runBody.indexOf(mine)).toBeGreaterThan(runBody.indexOf(fence));
  });

  it("the rks_test_block_check and rks_arch_verdict descriptions name required_test_not_authored and the golden matches the source", () => {
    const PAREN = "(a test the story's requirementCoverage names that is neither in its testFile on disk nor authored in the story)";
    const golden = JSON.parse(readRepo("tests/integration/fixtures/mcp-surface.golden.json"));
    const desc = (name) => (golden.tools.find((t) => t.name === name) || {}).description || "";
    const server = readRepo("packages/mcp-rks/src/server.mjs");
    const at = server.indexOf('name: "rks_test_block_check",');
    const entrySrc = server.slice(at, server.indexOf("inputSchema:", at));
    expect(at).toBeGreaterThan(-1);
    expect(entrySrc).toContain("and required_test_not_authored ");
    expect(entrySrc).toContain(PAREN);
    expect(desc("rks_test_block_check")).toContain("required_test_not_authored " + PAREN);
    expect(TOOL_DESCRIPTION).toContain("required_test_not_authored predicate " + PAREN);
    expect(desc("rks_arch_verdict")).toBe(TOOL_DESCRIPTION);
    expect(TOOL_DESCRIPTION).not.toContain("only plan_ready check");
    const ordered = (s) => s.indexOf("create_block_fence_cut_short") > -1 && s.indexOf("required_test_not_authored") > s.indexOf("create_block_fence_cut_short");
    expect([entrySrc, desc("rks_test_block_check"), TOOL_DESCRIPTION, desc("rks_arch_verdict")].map(ordered)).toEqual([true, true, true, true]);
  });

  it("governor-qa.md step b2 requires every named test to be on disk or in the story and names the refusing check", () => {
    const qa = readRepo(".rks/prompts/governor-qa.md");
    const b2At = qa.indexOf("   b2. ");
    const b2 = qa.slice(b2At, qa.indexOf("   b3. ", b2At)).replace(/\s+/g, " ");
    expect(b2At).toBeGreaterThan(-1);
    expect(b2).toContain("every test named here must already exist in its testFile on disk or be written out in this story");
    expect(b2).toContain("required_test_not_authored");
    expect(b2).toContain("rks_test_block_check");
    expect(qa).not.toContain("Build must create each test under");
  });
});
