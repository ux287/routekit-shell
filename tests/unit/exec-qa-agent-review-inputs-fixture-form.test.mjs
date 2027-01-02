/**
 * backlog.fix.exec-nondry-run-qareview-test-refused-on-staging
 *
 * The TEST_EDIT fixture in tests/integration/exec-qa-agent-review-inputs.test.mjs edits a seeded
 * test that sits on one line. Static analysis must still refuse the old line-comment form, where
 * the comment swallows the closing brace and paren, and must accept the block-comment form the
 * fixture now uses. No file under packages/mcp-rks/src/ is changed by this story.
 */
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { analyzeTestContent } from "../../packages/mcp-rks/src/server/test-static-analysis.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../..");
const INTEGRATION_REL = "tests/integration/exec-qa-agent-review-inputs.test.mjs";
const INTEGRATION_SRC = fs.readFileSync(path.join(REPO_ROOT, INTEGRATION_REL), "utf8");

const FILE = "tests/unit/example.test.js";
const UNRECOGNISED = "unrecognised_test_form";
const SEARCH = 'expect(value).toBe("before");';
const OLD_REPLACE = 'expect(value).toBe("after"); // TEST_EDIT_TEXT';
const NEW_REPLACE = 'expect(value).toBe("after"); /* TEST_EDIT_TEXT */';
const OLD_LINE = "const TEST_EDIT = { search: '" + SEARCH + "', replace: '" + OLD_REPLACE + "' };";
const NEW_LINE = "const TEST_EDIT = { search: '" + SEARCH + "', replace: '" + NEW_REPLACE + "' };";
const TEST_EDIT_RE = new RegExp("^const TEST_EDIT = \\{ search: '([^']*)', replace: '([^']*)' \\};$", "m");

/** The temp project's test file after exec applies the fixture edit, laid out as setupProject seeds it. */
function editedTestFile(replace) {
  return [
    'import { it, expect } from "vitest";',
    'import { value } from "../../src/example.js";',
    'it("has the value", () => { ' + replace + " });",
    "",
  ].join("\n");
}

describe("TEST_EDIT fixture form and exec static analysis", () => {
  it("the original line-comment fixture form is refused with unterminated_call", () => {
    const res = analyzeTestContent(editedTestFile(OLD_REPLACE), FILE);
    const found = res.issues.filter((i) => i.type === UNRECOGNISED);
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ line: 3, reason: "unterminated_call", blocksRegardlessOfChange: true });
    expect(res.ok).toBe(false);
  });

  it("the integration file TEST_EDIT uses the block comment form", () => {
    expect(INTEGRATION_SRC.split("\n")).toContain(NEW_LINE);
    expect(INTEGRATION_SRC).not.toContain(OLD_LINE);
    const match = INTEGRATION_SRC.match(TEST_EDIT_RE);
    expect(match).not.toBeNull();
    expect([match[1], match[2]]).toEqual([SEARCH, NEW_REPLACE]);
  });

  it("the seeded test with the integration file TEST_EDIT applied passes static analysis", () => {
    const match = INTEGRATION_SRC.match(TEST_EDIT_RE);
    expect(match).not.toBeNull();
    const res = analyzeTestContent(editedTestFile(match[2]), FILE);
    expect(res.issues.filter((i) => i.type === UNRECOGNISED)).toEqual([]);
    expect(res.ok).toBe(true);
    // Positive control: the edited test call was parsed, so single_assertion names it.
    expect(res.warnings.filter((w) => w.type === "single_assertion").map((w) => w.testName)).toEqual(["has the value"]);
  });
});
