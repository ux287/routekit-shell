/**
 * backlog.fix.review-security-pattern-refused-before-build: findReviewSecurityPatternIssues runs the review's own
 * runPatternChecks, with the project's loadReviewPolicy securityPatterns, over the lines a story authors, and
 * readPlanReadyGate and runPlanReadyTool compose it. Every fixture is a temp directory under os.tmpdir(). No source
 * line of this file matches a block-tier pattern: every line that must match is assembled at runtime from parts.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { findReviewSecurityPatternIssues, buildCreateFileBlocks, runPlanReadyTool } from "../../packages/mcp-rks/src/server/plan-ready.mjs";
import { readPlanReadyGate } from "../../packages/mcp-rks/src/server/handlers/governance.mjs";
import { TOOL_DESCRIPTION } from "../../packages/mcp-rks/src/workflow/arch-verdict.mjs";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const FENCE = "\u0060".repeat(3);
const Q = String.fromCharCode(34);
const STORY = "backlog.fix.fixture-review-scan";
const CHECK = "review_security_pattern";
const MARK = "qa-forbidden-token";
const TAIL = "unique-tail-7f3e";
const HIT = "export const marker = " + Q + MARK + " " + TAIL + Q + ";";
const CLEAN = "export const marker = " + Q + "harmless " + TAIL + Q + ";";
const SRC_CREATE = "src/made.mjs";
const SRC_EDIT = "src/held.mjs";
const TEST_CREATE = "tests/unit/made.test.mjs";
const KW = ["sec", "ret"].join("");

let root;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "rspg-"));
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

function writePolicy(policy) {
  fs.mkdirSync(path.join(root, ".rks"), { recursive: true });
  fs.writeFileSync(path.join(root, ".rks", "review-policy.yaml"), JSON.stringify(policy));
}

function markerPolicy(extra = {}) {
  writePolicy({ securityPatterns: [MARK], ...extra });
}

function createBody(target, lines) {
  return ["## Changes", "", "### " + target, FENCE + "js", ...lines, FENCE, ""].join("\n");
}

function editBody(target, pairs) {
  const out = ["## Changes", "", "### " + target];
  pairs.forEach(([search, replace]) => out.push("@@SEARCH", ...search, "@@REPLACE", ...replace, "@@END", ""));
  return out.join("\n");
}

function createInput(target, lines) {
  return { frontmatter: { id: STORY, targetFiles: [{ path: target, op: "create" }] }, body: createBody(target, lines), projectRoot: root };
}

function editInput(target, onDisk, pairs) {
  fs.mkdirSync(path.dirname(path.join(root, target)), { recursive: true });
  fs.writeFileSync(path.join(root, target), onDisk.join("\n") + "\n");
  return { frontmatter: { id: STORY, targetFiles: [{ path: target, op: "edit" }] }, body: editBody(target, pairs), projectRoot: root };
}

const mine = (issues) => (issues || []).filter((i) => i.check === CHECK);

function storyNote(line) {
  return [
    "---",
    "id: " + Q + STORY + Q,
    "title: " + Q + "Fixture story" + Q,
    "phase: " + Q + "ready" + Q,
    "targetFiles:",
    "  - path: " + Q + SRC_CREATE + Q,
    "    op: " + Q + "create" + Q,
    "testRequirements:",
    "  - " + Q + "Fixture requirement" + Q,
    "---",
    "",
    createBody(SRC_CREATE, ["export const first = 1;", line]),
  ].join("\n");
}

const readRepo = (rel) => fs.readFileSync(path.join(REPO, rel), "utf8");

describe("review security pattern gate predicate", () => {
  it("AC1 reports one issue per matching create-block line with the review message and no copy of the line", () => {
    markerPolicy();
    const input = createInput(SRC_CREATE, ["export const first = 1;", HIT]);
    const issues = findReviewSecurityPatternIssues(input);
    const content = buildCreateFileBlocks(input.body, new Set([SRC_CREATE])).get(SRC_CREATE);
    const expectedLine = String(content).split("\n").indexOf(HIT) + 1;
    expect(typeof findReviewSecurityPatternIssues).toBe("function");
    expect(expectedLine).toBeGreaterThan(0);
    expect(issues.map((i) => Object.keys(i).sort())).toEqual([["blockKind", "blockLine", "check", "file", "message", "reviewSeverity", "suggestion"]]);
    expect(issues.map((i) => [i.check, i.file, i.blockKind, i.blockLine, i.reviewSeverity])).toEqual([[CHECK, SRC_CREATE, "create", expectedLine, "block"]]);
    expect(issues[0].message).toContain("Potential security issue: pattern " + Q + MARK + Q + " found");
    expect(issues[0].suggestion).toContain(STORY);
    expect(JSON.stringify(issues)).not.toContain(TAIL);
  });

  it("AC1 raises no issue when no authored line matches", () => {
    markerPolicy();
    expect(findReviewSecurityPatternIssues(createInput(SRC_CREATE, ["export const first = 1;", CLEAN]))).toEqual([]);
  });

  it("AC1 reports a REPLACE line its SEARCH does not hold with the 1-based ordinal of its edit", () => {
    markerPolicy();
    const input = editInput(SRC_EDIT, ["export const a = 1;", "export const b = 2;"], [
      [["export const a = 1;"], ["export const a = 10;"]],
      [["export const b = 2;"], ["export const b = 2;", HIT]],
    ]);
    const issues = findReviewSecurityPatternIssues(input);
    expect(issues.map((i) => [i.check, i.file, i.blockKind, i.blockIndex, i.blockLine, i.reviewSeverity])).toEqual([[CHECK, SRC_EDIT, "replace", 2, 2, "block"]]);
    expect(JSON.stringify(issues)).not.toContain(TAIL);
  });

  it("AC2 reports a test-path match and a non-test match both with reviewSeverity block", () => {
    markerPolicy();
    const inTest = findReviewSecurityPatternIssues(createInput(TEST_CREATE, ["import { it } from " + Q + "vitest" + Q + ";", HIT]));
    const inSrc = findReviewSecurityPatternIssues(createInput(SRC_CREATE, ["export const first = 1;", HIT]));
    // backlog.fix.review-pattern-scan-file-attribution: the review keeps a block-tier match at block on every path.
    expect(inTest.map((i) => [i.check, i.file, i.reviewSeverity])).toEqual([[CHECK, TEST_CREATE, "block"]]);
    expect(inSrc.map((i) => [i.check, i.file, i.reviewSeverity])).toEqual([[CHECK, SRC_CREATE, "block"]]);
  });

  it("AC3 does not report a REPLACE line its SEARCH holds and reports the same line added again", () => {
    markerPolicy();
    const held = findReviewSecurityPatternIssues(editInput(SRC_EDIT, [HIT, "export const a = 1;"], [[[HIT], [HIT, "export const b = 2;"]]]));
    const twice = findReviewSecurityPatternIssues(editInput(SRC_EDIT, [HIT, "export const a = 1;"], [[[HIT], [HIT, HIT]]]));
    expect(held).toEqual([]);
    expect(twice.map((i) => [i.check, i.blockKind, i.blockIndex, i.blockLine])).toEqual([[CHECK, "replace", 1, 2]]);
  });

  it("AC4 is inert with no projectRoot, a disabled or skipped review, security_issue not blocking, or no patterns", () => {
    const input = () => createInput(SRC_CREATE, ["export const first = 1;", HIT]);
    markerPolicy();
    const control = findReviewSecurityPatternIssues(input());
    const noRoot = [findReviewSecurityPatternIssues({ ...input(), projectRoot: "" }), findReviewSecurityPatternIssues({ ...input(), projectRoot: undefined })];
    markerPolicy({ enabled: false });
    const disabled = findReviewSecurityPatternIssues(input());
    markerPolicy({ verdictMode: "skip" });
    const skipped = findReviewSecurityPatternIssues(input());
    markerPolicy({ blockCategories: ["enforcement_modification"] });
    const notBlocking = findReviewSecurityPatternIssues(input());
    writePolicy({ securityPatterns: [] });
    const noPatterns = findReviewSecurityPatternIssues(input());
    expect(mine(control)).toHaveLength(1);
    expect(noRoot).toEqual([[], []]);
    expect([disabled, skipped, notBlocking, noPatterns]).toEqual([[], [], [], []]);
  });

  it("AC5 reports a keyword identifier assigned a quoted literal under the policy file and not once renamed, and applies the defaults with no policy file", () => {
    const bad = "const TAIL_" + KW.toUpperCase() + " = " + Q + "abc-123" + Q + ";";
    const renamed = "const TAIL_AFTER_CUT_LINE = " + Q + "abc-123" + Q + ";";
    const loose = "const " + KW + "Name = String(" + Q + "x" + Q + ");";
    const count = (line) => mine(findReviewSecurityPatternIssues(createInput(SRC_CREATE, [line]))).length;
    fs.mkdirSync(path.join(root, ".rks"), { recursive: true });
    fs.copyFileSync(path.join(REPO, ".rks", "review-policy.yaml"), path.join(root, ".rks", "review-policy.yaml"));
    const withPolicy = [bad, renamed, loose].map(count);
    fs.rmSync(path.join(root, ".rks"), { recursive: true, force: true });
    const withDefaults = [bad, renamed, loose].map(count);
    expect(withPolicy).toEqual([1, 0, 0]);
    expect(withDefaults).toEqual([1, 0, 1]);
  });
});

describe("review security pattern gate wiring", () => {
  it("AC6 readPlanReadyGate reports the issue in gateIssues as check, file and suggestion", () => {
    markerPolicy();
    const hit = createInput(SRC_CREATE, ["export const first = 1;", HIT]);
    const clean = createInput(SRC_CREATE, ["export const first = 1;", CLEAN]);
    const refused = readPlanReadyGate({ projectRoot: root, parsed: { data: hit.frontmatter, content: hit.body } });
    const passed = readPlanReadyGate({ projectRoot: root, parsed: { data: clean.frontmatter, content: clean.body } });
    const gated = refused.gateIssues.filter((g) => g.check === CHECK);
    expect(gated.map((g) => [Object.keys(g).sort(), g.file])).toEqual([[["check", "file", "suggestion"], SRC_CREATE]]);
    expect(gated[0].suggestion).toContain(STORY);
    expect(mine(refused.issues).map((i) => [i.file, i.blockKind])).toEqual([[SRC_CREATE, "create"]]);
    expect(passed.gateIssues.filter((g) => g.check === CHECK)).toEqual([]);
  });

  it("AC6 rks_plan_ready reports the issue as blocking and returns not ready", async () => {
    markerPolicy();
    const notePath = path.join(root, "notes", STORY + ".md");
    fs.mkdirSync(path.join(root, "notes"), { recursive: true });
    fs.writeFileSync(notePath, storyNote(HIT));
    const refused = await runPlanReadyTool({ projectId: "test", problemId: STORY, projectRoot: root });
    fs.writeFileSync(notePath, storyNote(CLEAN));
    const passed = await runPlanReadyTool({ projectId: "test", problemId: STORY, projectRoot: root });
    expect(refused.ready).toBe(false);
    expect(mine(refused.issues).map((i) => [i.file, i.blockKind])).toEqual([[SRC_CREATE, "create"]]);
    expect(mine(refused.warnings)).toEqual([]);
    expect(mine(passed.issues)).toEqual([]);
  });

  it("AC6 governance.mjs pushes the predicate once in readPlanReadyGate after the authoring guards and before the projection", () => {
    const gov = readRepo("packages/mcp-rks/src/server/handlers/governance.mjs");
    const start = gov.search(/\nconst readPlanReadyGate\s*=/);
    const gateBody = gov.slice(start, gov.indexOf("export { readPlanReadyGate", start));
    const guards = gateBody.indexOf("issues.push(...findAuthoringGuardIssues(input));");
    const unobservable = gateBody.indexOf("issues.push(...findTestFileUnobservableIssues(input));");
    const call = gateBody.indexOf("issues.push(...findReviewSecurityPatternIssues(input));");
    const projection = gateBody.indexOf("const gateIssues = issues.map(");
    expect(start).toBeGreaterThan(-1);
    expect(gov.split("findReviewSecurityPatternIssues(input)").length - 1).toBe(1);
    expect(guards).toBeGreaterThan(-1);
    expect(unobservable).toBeGreaterThan(guards);
    expect(call).toBeGreaterThan(unobservable);
    expect(projection).toBeGreaterThan(call);
  });

  it("AC6 plan-ready.mjs pushes the predicate once in runPlanReadyTool after the authoring-guard push", () => {
    const src = readRepo("packages/mcp-rks/src/server/plan-ready.mjs");
    const runBody = src.slice(src.indexOf("export async function runPlanReadyTool("));
    const guards = "issues.push(...findAuthoringGuardIssues({ frontmatter, body, projectRoot }));";
    const unobservable = "issues.push(...findTestFileUnobservableIssues({ frontmatter, projectRoot }));";
    const push = "issues.push(...findReviewSecurityPatternIssues({ frontmatter, body, projectRoot }));";
    expect([src.split(push).length - 1, runBody.split(push).length - 1]).toEqual([1, 1]);
    expect(runBody.indexOf(guards)).toBeGreaterThan(-1);
    expect(runBody.indexOf(unobservable)).toBeGreaterThan(runBody.indexOf(guards));
    expect(runBody.indexOf(push)).toBeGreaterThan(runBody.indexOf(unobservable));
  });

  it("AC7 server.mjs imports the predicate from ./server/plan-ready.mjs beside the other gate predicates", () => {
    const server = readRepo("packages/mcp-rks/src/server.mjs");
    const tail = "from " + Q + "./server/plan-ready.mjs" + Q + ";";
    const lines = server.split("\n").filter((l) => l.startsWith("import { runPlanReadyTool,") && l.endsWith(tail));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("findAuthoringGuardIssues, findTestFileUnobservableIssues, findReviewSecurityPatternIssues }");
  });

  it("AC7 the rks_test_block_check and rks_arch_verdict descriptions name review_security_pattern and the golden matches the source", () => {
    const PAREN = "(an authored create-block line, or a REPLACE line its SEARCH does not hold, that the review policy's block-tier securityPatterns match: the scan rks_guardrails_review_preview and the ship review run on the built change)";
    const golden = JSON.parse(readRepo("tests/integration/fixtures/mcp-surface.golden.json"));
    const desc = (name) => (golden.tools.find((t) => t.name === name) || {}).description || "";
    const server = readRepo("packages/mcp-rks/src/server.mjs");
    const at = server.indexOf("name: " + Q + "rks_test_block_check" + Q + ",");
    const entrySrc = server.slice(at, server.indexOf("inputSchema:", at));
    expect(at).toBeGreaterThan(-1);
    expect(entrySrc).toContain("and review_security_pattern ");
    expect(desc("rks_test_block_check")).toContain("authoring_guard_incomplete), and review_security_pattern " + PAREN + ". Returns");
    expect(TOOL_DESCRIPTION).toContain("Plan-ready review-security gate: the handler also runs rks_plan_ready's own review_security_pattern predicate " + PAREN + " and treats its issues the same way.");
    expect(desc("rks_arch_verdict")).toBe(TOOL_DESCRIPTION);
  });
});
