/**
 * backlog.fix.create-block-cut-short-refused-before-build — a create block whose code holds a
 * three-backtick sequence is bound cut short by the create-block extractors. rks_plan_ready,
 * rks_test_block_check and rks_arch_verdict (through readPlanReadyGate) refuse it as
 * create_block_fence_cut_short before Build. Fences are built by concatenation, so this file
 * can itself sit in a story's fenced create block.
 */
import { describe, it, expect, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  runPlanReadyTool,
  buildCreateFileBlocks,
  fenceCutShortProblems,
  findCreateBlockFenceCutShortIssues,
  createBlockFenceCutShortIssue,
  boundCreateBlockScanTexts,
} from "../../packages/mcp-rks/src/server/plan-ready.mjs";
import { readPlanReadyGate } from "../../packages/mcp-rks/src/server/handlers/governance.mjs";
import { TOOL_DESCRIPTION } from "../../packages/mcp-rks/src/workflow/arch-verdict.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

const STORY = "backlog.test-cut-short";
const TARGET = "packages/x/cut-short.mjs";
const FENCE = "`" + "`" + "`";
const CHECK = "create_block_fence_cut_short";

const WELL_FORMED = ["export const ok = 1;"];
const MID_LINE = [
  "export function find(s3) {",
  "  const block = s3.match(/" + FENCE + "js([\\s\\S]*?)" + FENCE + "/);",
  "  return block;",
  "}",
];
const INFO_STRING_INSIDE = [
  "export const doc = [",
  FENCE + "md",
  '  "x",',
  "];",
];
const BARE_INSIDE = [
  "export const t = [",
  FENCE,
  "];",
];
const BARE_PAIR_INSIDE = [
  "export const t = [",
  FENCE,
  FENCE,
  "];",
];
const TARGET_B = "packages/x/second.mjs";
const TARGET_C = "packages/x/third.mjs";
const UNDECLARED = "packages/x/undeclared.mjs";
const DIRECTIVE = "// CREATE" + " FILE: ";
const SECOND = ["export const two = 2;"];

const roots = [];
afterEach(() => {
  for (const r of roots.splice(0)) {
    try { fs.rmSync(r, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

function makeRoot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "rks-cut-short-"));
  roots.push(root);
  fs.mkdirSync(path.join(root, "notes"), { recursive: true });
  return root;
}

function storyBody(blockLines, trailing = []) {
  return [
    "## Problem",
    "",
    "Something.",
    "",
    "### " + TARGET,
    "",
    FENCE + "js",
    ...blockLines,
    FENCE,
    ...trailing,
    "",
    "## Acceptance Criteria",
    "",
    "- [ ] Something works",
    "",
  ].join("\n");
}

const frontmatter = () => ({ id: STORY, phase: "ready", targetFiles: [{ path: TARGET, op: "create" }] });

function storyNote(blockLines) {
  return [
    "---",
    'id: "' + STORY + '"',
    'title: "Test Story"',
    'phase: "ready"',
    "targetFiles:",
    '  - path: "' + TARGET + '"',
    '    op: "create"',
    "testRequirements:",
    '  - "Test something"',
    "---",
    "",
    storyBody(blockLines),
  ].join("\n");
}

const issuesFor = (blockLines, trailing) =>
  findCreateBlockFenceCutShortIssues({ frontmatter: frontmatter(), body: storyBody(blockLines, trailing) });

const kindsOf = (issues) => issues.flatMap((i) => (i.problems || []).map((p) => p.kind));

// Several create directives under ONE heading, each followed by its own fenced block: the shape
// tests/integration/test-block-check-tool.test.mjs writeStory builds.
function multiBody(entries, trailing = []) {
  const blocks = entries.map(([file, lines]) => [DIRECTIVE + file, FENCE + "js", ...lines, FENCE, ""].join("\n"));
  return ["## Problem", "", "Something.", "", "### Create directive", "", ...blocks, ...trailing, "", "## Acceptance Criteria", "", "- [ ] Something works", ""].join("\n");
}

const multiFrontmatter = (paths) => ({ id: STORY, phase: "ready", targetFiles: paths.map((p) => ({ path: p, op: "create" })) });

const multiIssues = (paths, entries, trailing) =>
  findCreateBlockFenceCutShortIssues({ frontmatter: multiFrontmatter(paths), body: multiBody(entries, trailing) });

describe("create_block_fence_cut_short", () => {
  it("a well-formed fenced block has no fence problem", () => {
    expect(fenceCutShortProblems(storyBody(WELL_FORMED))).toEqual([]);
  });

  it("the extractor binds a mid-line block cut short (the premise)", () => {
    const blocks = buildCreateFileBlocks(storyBody(MID_LINE), new Set([TARGET]));
    expect(blocks.get(TARGET)).not.toContain("return block;");
  });

  it("a mid-line three-backtick sequence yields one issue quoting the offending line", () => {
    const issues = issuesFor(MID_LINE);
    expect(issues.map((i) => [i.check, i.file])).toEqual([[CHECK, TARGET]]);
    const inside = issues[0].problems.filter((p) => p.kind === "backticks_inside_fence");
    expect(inside.map((p) => p.text.includes("s3.match(/"))).toEqual([true]);
  });

  it("a fence line with a language tag inside the open fence is a problem", () => {
    expect(kindsOf(issuesFor(INFO_STRING_INSIDE))).toContain("backticks_inside_fence");
  });

  it("a bare fence line inside the code leaves the real closer unclosed", () => {
    expect(kindsOf(issuesFor(BARE_INSIDE))).toContain("unclosed_fence");
  });

  it("an even number of bare fence lines inside the code is still refused", () => {
    const blocks = buildCreateFileBlocks(storyBody(BARE_PAIR_INSIDE), new Set([TARGET]));
    expect(blocks.get(TARGET)).not.toContain("];");
    const issues = issuesFor(BARE_PAIR_INSIDE);
    expect(issues.map((i) => [i.check, i.file])).toEqual([[CHECK, TARGET]]);
    expect(kindsOf(issues)).toContain("fence_after_block");
  });

  it("a second fenced block after the create block in its section is refused", () => {
    const trailing = ["", FENCE + "js", "export const extra = 2;", FENCE];
    expect(kindsOf(issuesFor(WELL_FORMED, trailing))).toContain("fence_after_block");
  });

  it("a three-backtick sequence on a prose line after the block is a problem", () => {
    const trailing = ["", "This block holds no " + FENCE + " sequence."];
    expect(kindsOf(issuesFor(WELL_FORMED, trailing))).toContain("backticks_outside_fence_line");
  });

  it("a well-formed create block yields no issue", () => {
    expect(issuesFor(WELL_FORMED)).toEqual([]);
  });

  it("several create directives under one heading, each with its own block, raise no issue", () => {
    const entries = [[TARGET, WELL_FORMED], [TARGET_B, SECOND], [TARGET_C, WELL_FORMED]];
    const blocks = buildCreateFileBlocks(multiBody(entries), new Set([TARGET, TARGET_B, TARGET_C]));
    expect(blocks.get(TARGET_B)).toContain("export const two = 2;");
    expect(multiIssues([TARGET, TARGET_B, TARGET_C], entries)).toEqual([]);
  });

  it("byte-identical blocks are each checked at their own directive", () => {
    const trailing = ["", FENCE + "js", "export const extra = 2;", FENCE];
    const issues = multiIssues([TARGET, TARGET_C], [[TARGET, WELL_FORMED], [TARGET_C, WELL_FORMED]], trailing);
    expect(issues.map((i) => [i.check, i.file])).toEqual([[CHECK, TARGET_C]]);
    expect(kindsOf(issues)).toEqual(["fence_after_block"]);
  });

  it("a directive naming a path that is not a frontmatter create target does not end the scan", () => {
    const issues = multiIssues([TARGET], [[TARGET, WELL_FORMED], [UNDECLARED, SECOND]]);
    expect(kindsOf(issues.filter((i) => i.file === TARGET))).toContain("fence_after_block");
  });

  it("a create target already on disk is still checked", async () => {
    const root = makeRoot();
    fs.mkdirSync(path.join(root, "packages", "x"), { recursive: true });
    fs.writeFileSync(path.join(root, TARGET), "export const ok = 1;\n");
    fs.writeFileSync(path.join(root, "notes", STORY + ".md"), storyNote(MID_LINE));
    const res = await runPlanReadyTool({ projectId: "test", problemId: STORY, projectRoot: root });
    expect((res.issues || []).filter((i) => i.check === CHECK).map((i) => i.file)).toEqual([TARGET]);
  });

  it("rks_plan_ready is not ready for the cut-short story and raises no issue for the well-formed one", async () => {
    const bad = makeRoot();
    fs.writeFileSync(path.join(bad, "notes", STORY + ".md"), storyNote(MID_LINE));
    const badRes = await runPlanReadyTool({ projectId: "test", problemId: STORY, projectRoot: bad });
    expect(badRes.ready).toBe(false);
    expect((badRes.issues || []).filter((i) => i.check === CHECK).map((i) => i.file)).toEqual([TARGET]);

    const good = makeRoot();
    fs.writeFileSync(path.join(good, "notes", STORY + ".md"), storyNote(WELL_FORMED));
    const goodRes = await runPlanReadyTool({ projectId: "test", problemId: STORY, projectRoot: good });
    expect((goodRes.issues || []).map((i) => i.check)).not.toContain(CHECK);
  });

  it("readPlanReadyGate (rks_test_block_check and rks_arch_verdict) carries the issue in gateIssues", () => {
    const root = makeRoot();
    const bad = readPlanReadyGate({ projectRoot: root, parsed: { data: frontmatter(), content: storyBody(MID_LINE) } });
    expect(bad.gateIssues.filter((g) => g.check === CHECK).map((g) => g.file)).toEqual([TARGET]);
    const good = readPlanReadyGate({ projectRoot: root, parsed: { data: frontmatter(), content: storyBody(WELL_FORMED) } });
    expect(good.gateIssues.map((g) => g.check)).not.toContain(CHECK);
  });

  it("server.mjs imports the predicate and both tool descriptions name the check", () => {
    const serverSrc = fs.readFileSync(path.join(REPO_ROOT, "packages/mcp-rks/src/server.mjs"), "utf8");
    expect(serverSrc).toMatch(/import \{[^}]*\bfindCreateBlockFenceCutShortIssues\b[^}]*\} from "\.\/server\/plan-ready\.mjs";/);
    const start = serverSrc.indexOf('name: "rks_test_block_check"');
    expect(start).toBeGreaterThan(-1);
    const end = serverSrc.indexOf("inputSchema", start);
    expect(end).toBeGreaterThan(start);
    expect(serverSrc.slice(start, end)).toContain(CHECK);
    expect(serverSrc.slice(start, end)).not.toContain("rest of its ### section");
    expect(TOOL_DESCRIPTION).toContain(CHECK);
    expect(TOOL_DESCRIPTION).not.toContain("only plan_ready check");
    expect(TOOL_DESCRIPTION).not.toContain("rest of its ### section");
    const gov = fs.readFileSync(path.join(REPO_ROOT, "packages/mcp-rks/src/server/handlers/governance.mjs"), "utf8");
    const gateAt = gov.indexOf("const readPlanReadyGate");
    expect(gateAt).toBeGreaterThan(-1);
    const docStart = gov.lastIndexOf("/**", gateAt);
    expect(docStart).toBeGreaterThan(-1);
    expect(gov.slice(docStart, gateAt)).toContain(CHECK);
  });

  // backlog.fix.fence-cut-short-check-regex-too-large: occurrences are located by a literal scan,
  // so a large create block gets a verdict instead of a RegExp size error.
  const BIG = Array.from({ length: 10000 }, (_, i) => "export const v" + i + " = " + i + ";");
  const BIG_CUT = [...BIG.slice(0, 5000), 'export const inner = "' + FENCE + '";', ...BIG.slice(5000)];
  const META = ['export const re = "a.*+?^${}()|[]\\\\";'];

  function bodyWithOpener(opener, blockLines) {
    return [
      "## Problem",
      "",
      "Something.",
      "",
      "### " + TARGET,
      "",
      opener,
      ...blockLines,
      FENCE,
      "",
      "## Acceptance Criteria",
      "",
      "- [ ] Something works",
      "",
    ].join("\n");
  }

  it("boundCreateBlockScanTexts builds no RegExp from block text and escapeForCutShortRegExp is gone", () => {
    const src = fs.readFileSync(path.join(REPO_ROOT, "packages/mcp-rks/src/server/plan-ready.mjs"), "utf8");
    expect(src).not.toContain("escapeForCutShortRegExp");
    const start = src.indexOf("export function boundCreateBlockScanTexts(");
    const end = src.indexOf("export function createBlockFenceCutShortIssue(", start);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const fnBody = src.slice(start, end);
    const regexArgs = Array.from(fnBody.matchAll(/new RegExp\(([^,)]*)/g), (m) => m[1].trim());
    expect(regexArgs.filter((a) => a !== "CUT_SHORT_DIRECTIVE")).toEqual([]);
    expect(fnBody).toContain(".indexOf(");
  });

  it("a well-formed create block of at least 200000 characters yields no issue", () => {
    expect(BIG.join("\n").length).toBeGreaterThanOrEqual(200000);
    expect(issuesFor(BIG)).toEqual([]);
  });

  it("a create block of at least 200000 characters with an inner three-backtick line is refused", () => {
    expect(BIG_CUT.join("\n").length).toBeGreaterThanOrEqual(200000);
    const issues = issuesFor(BIG_CUT);
    expect(issues.map((i) => [i.check, i.file])).toEqual([[CHECK, TARGET]]);
    expect(kindsOf(issues)).toContain("backticks_inside_fence");
  });

  it("a well-formed block under an untagged opener is located", () => {
    const body = bodyWithOpener(FENCE, WELL_FORMED);
    expect(buildCreateFileBlocks(body, new Set([TARGET])).get(TARGET)).toContain("export const ok = 1;");
    expect(findCreateBlockFenceCutShortIssues({ frontmatter: frontmatter(), body })).toEqual([]);
  });

  it("a block under an opener that is not at line start is located", () => {
    const body = bodyWithOpener("Code: " + FENCE + "js", WELL_FORMED);
    expect(buildCreateFileBlocks(body, new Set([TARGET])).get(TARGET)).toContain("export const ok = 1;");
    const kinds = kindsOf(findCreateBlockFenceCutShortIssues({ frontmatter: frontmatter(), body }));
    expect(kinds).toContain("backticks_outside_fence_line");
    expect(kinds).not.toContain("block_not_located");
  });

  it("a block holding RegExp metacharacters is located literally", () => {
    const body = storyBody(META);
    expect(buildCreateFileBlocks(body, new Set([TARGET])).get(TARGET)).toContain("^${}()|[]");
    expect(issuesFor(META)).toEqual([]);
  });

  it("a block that cannot be located yields block_not_located, never a pass", () => {
    const body = storyBody(WELL_FORMED);
    const absent = "export const absent = 0;\n";
    expect(boundCreateBlockScanTexts(body, absent, TARGET, new Set([TARGET]))).toEqual([]);
    const issue = createBlockFenceCutShortIssue(new Map([[TARGET, absent]]), TARGET, body, new Set([TARGET]));
    expect(issue.check).toBe(CHECK);
    expect(issue.problems.map((p) => p.kind)).toEqual(["block_not_located"]);
  });

  it("readPlanReadyGate returns gateIssues for a create block of at least 200000 characters", () => {
    const root = makeRoot();
    const res = readPlanReadyGate({ projectRoot: root, parsed: { data: frontmatter(), content: storyBody(BIG) } });
    expect(Array.isArray(res.gateIssues)).toBe(true);
    expect(res.gateIssues.map((g) => g.check)).not.toContain(CHECK);
  });

  it("findCreateBlockFenceCutShortIssues has no try or catch and the locator reads no environment", () => {
    const src = fs.readFileSync(path.join(REPO_ROOT, "packages/mcp-rks/src/server/plan-ready.mjs"), "utf8");
    const findAt = src.indexOf("export function findCreateBlockFenceCutShortIssues(");
    const findEnd = src.indexOf("\n}\n", findAt);
    expect(findAt).toBeGreaterThan(-1);
    expect(findEnd).toBeGreaterThan(findAt);
    expect(src.slice(findAt, findEnd)).not.toMatch(/\btry\s*\{/);
    expect(src.slice(findAt, findEnd)).not.toMatch(/\bcatch\b/);
    const boundAt = src.indexOf("export function boundCreateBlockScanTexts(");
    const boundEnd = src.indexOf("\n}\n", boundAt);
    expect(boundAt).toBeGreaterThan(-1);
    expect(boundEnd).toBeGreaterThan(boundAt);
    expect(src.slice(boundAt, boundEnd)).not.toContain("process.env");
    const openerAt = src.indexOf("function cutShortOpenerStart(");
    const openerEnd = src.indexOf("\n}\n", openerAt);
    expect(openerAt).toBeGreaterThan(-1);
    expect(openerEnd).toBeGreaterThan(openerAt);
    expect(src.slice(openerAt, openerEnd)).not.toContain("process.env");
  });
});
