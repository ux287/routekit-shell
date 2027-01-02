// CREATE FILE: tests/unit/planner-checks-no-env-bypass.test.mjs
/**
 * backlog.fix.plan-exec-checks-no-env-bypass: RKS_SKIP_STATIC_ANALYSIS does not switch off the
 * split-story test analysis in checkDecomposedChildTestCoverage, and no source file under
 * packages/mcp-rks/src reads RKS_SKIP_PHASE_CHECK, RKS_SKIP_READINESS or RKS_SKIP_STATIC_ANALYSIS.
 * No subprocess, no network, no LLM. Fixtures live under os.tmpdir().
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

// The same three stubs as tests/unit/planner-static-analysis-refusal-names-issue.test.mjs, so importing
// planner.mjs loads no embedding model and no native LanceDB package.
vi.mock("@routekit/rag/tools", () => ({
  runRagEmbed: vi.fn().mockResolvedValue({ ok: true, addedEmbeddings: 0, removedCount: 0 }),
  getLastEmbedTime: vi.fn().mockResolvedValue(0),
  ensureRagIndex: vi.fn().mockResolvedValue({ ok: true }),
}));
vi.mock("@xenova/transformers", () => ({ pipeline: vi.fn() }));
vi.mock("@lancedb/lancedb", () => ({ connect: vi.fn() }));

const { checkDecomposedChildTestCoverage } = await import("../../packages/mcp-rks/src/server/planner.mjs");
const { analyzeTestQuality } = await import("../../packages/mcp-rks/src/server/test-static-analysis.mjs");

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "../..");
const SRC_DIR = path.join(ROOT, "packages", "mcp-rks", "src");
const FIXTURE_TEST_FILE = "tests/child-fixture.test.mjs";
// Fixture test source lives only inside this string literal, written to the tmp root.
const ASSERTION_FREE_SOURCE =
  'import { it } from "vitest";\n' +
  'it("does nothing useful", () => {\n' +
  "  const value = 1 + 1;\n" +
  "});\n";
const READ_PATTERN = /process\.env(?:\.|\[\s*["'`])RKS_SKIP_(?:PHASE_CHECK|READINESS|STATIC_ANALYSIS)\b/;
const NAME_PATTERN = /RKS_SKIP_(?:PHASE_CHECK|READINESS|STATIC_ANALYSIS)\b/;
const COMMENT_NAME_PATTERN = /RKS_SKIP_(?:READINESS|STATIC_ANALYSIS)\b/;

function listSourceFiles(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listSourceFiles(full));
    else if (/\.(?:mjs|cjs|js)$/.test(entry.name)) out.push(full);
  }
  return out;
}

function stripComments(text) {
  return text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:\\])\/\/.*$/gm, "$1");
}

const SOURCE_FILES = listSourceFiles(SRC_DIR);
const relSource = (f) => path.relative(ROOT, f).split(path.sep).join("/");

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

describe("checkDecomposedChildTestCoverage ignores RKS_SKIP_STATIC_ANALYSIS", () => {
  let tmpRoot = null;
  let saved;

  beforeEach(() => {
    saved = process.env.RKS_SKIP_STATIC_ANALYSIS;
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "rks-no-env-bypass-"));
  });

  afterEach(() => {
    if (saved === undefined) delete process.env.RKS_SKIP_STATIC_ANALYSIS;
    else process.env.RKS_SKIP_STATIC_ANALYSIS = saved;
    if (tmpRoot) fs.rmSync(tmpRoot, { recursive: true, force: true });
    tmpRoot = null;
  });

  it("still refuses an assertion-free child test file with RKS_SKIP_STATIC_ANALYSIS unset, 1, true and 0", async () => {
    const full = path.join(tmpRoot, FIXTURE_TEST_FILE);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, ASSERTION_FREE_SOURCE, "utf8");
    const expected = analyzeTestQuality(tmpRoot, [FIXTURE_TEST_FILE]);
    const values = [null, "1", "true", "0"];
    const outcomes = [];
    for (const value of values) {
      if (value === null) delete process.env.RKS_SKIP_STATIC_ANALYSIS;
      else process.env.RKS_SKIP_STATIC_ANALYSIS = value;
      const result = await checkDecomposedChildTestCoverage(tmpRoot, childStory());
      const message = String(result?.message ?? "");
      outcomes.push({
        value,
        ok: result?.ok,
        error: result?.error,
        namesEveryIssue: expected.issues.every((issue) => message.includes(issue.message)),
      });
    }
    expect(expected.issues.length).toBeGreaterThan(0);
    expect(outcomes).toHaveLength(4);
    expect(outcomes).toEqual(values.map((value) => ({ value, ok: false, error: "deferred_test_coverage", namesEveryIssue: true })));
  });
});

describe("no source under packages/mcp-rks/src reads the three variables", () => {
  it("the scan reaches the planner and exec sources and its pattern matches the old reads", () => {
    const rel = SOURCE_FILES.map((f) => path.relative(SRC_DIR, f).split(path.sep).join("/"));
    expect(SOURCE_FILES.length).toBeGreaterThan(50);
    expect(rel).toContain("server/exec.mjs");
    expect(rel).toContain("server/planner.mjs");
    expect(rel).toContain("server/handlers/planner.mjs");
    const oldReads = [
      "if (problemId && !process.env.RKS_SKIP_PHASE_CHECK) {",
      'if (input.problemId && process.env.RKS_SKIP_READINESS !== "1") {',
      "if (testFiles.length > 0 && !process.env.RKS_SKIP_STATIC_ANALYSIS) {",
      'const skip = process.env["RKS_SKIP_READINESS"];',
    ];
    expect(oldReads.filter((line) => READ_PATTERN.test(line))).toEqual(oldReads);
    expect(NAME_PATTERN.test(stripComments("const a = 1; // RKS_SKIP_PHASE_CHECK block above"))).toBe(false);
    expect(NAME_PATTERN.test(stripComments("const v = process.env.RKS_SKIP_READINESS;"))).toBe(true);
  });

  it("no file reads RKS_SKIP_PHASE_CHECK, RKS_SKIP_READINESS or RKS_SKIP_STATIC_ANALYSIS", () => {
    const readers = SOURCE_FILES.filter((f) => READ_PATTERN.test(fs.readFileSync(f, "utf8"))).map(relSource);
    const named = SOURCE_FILES.filter((f) => NAME_PATTERN.test(stripComments(fs.readFileSync(f, "utf8")))).map(relSource);
    expect(SOURCE_FILES.length).toBeGreaterThan(50);
    expect(readers).toEqual([]);
    expect(named).toEqual([]);
  });

  it("no file names RKS_SKIP_READINESS or RKS_SKIP_STATIC_ANALYSIS, in code or comment", () => {
    const offenders = SOURCE_FILES.filter((f) => COMMENT_NAME_PATTERN.test(fs.readFileSync(f, "utf8"))).map(relSource);
    expect(SOURCE_FILES.length).toBeGreaterThan(50);
    expect(offenders).toEqual([]);
  });
});
