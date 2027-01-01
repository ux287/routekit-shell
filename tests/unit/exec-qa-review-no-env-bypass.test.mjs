// CREATE FILE: tests/unit/exec-qa-review-no-env-bypass.test.mjs
/**
 * backlog.fix.exec-qa-review-no-env-bypass: rks_exec no longer has a QA-review skip variable.
 * Reads source and test files as text only: nothing is executed, spawned or evaluated, and no .env
 * file is read. The variable name and the removed reason are assembled from parts so this file does
 * not match its own scan.
 */
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const VAR_NAME = ["RKS", "SKIP", "QA", "REVIEW"].join("_");
const REMOVED_REASON = ["skipped", "by", "env"].join("_");
const SOURCE_FILE = /\.(?:c|m)?(?:j|t)s$/;
const SKIPPED_DIRS = new Set(["node_modules", "dist", "coverage"]);
const SRC = "packages/mcp-rks/src";
const TEST_SCOPES = ["tests", "packages/mcp-rks/__tests__"];
// One saves and restores the variable around its cases; the other proves the variable has no effect.
const ALLOWED_TEST_FILES = [
  "tests/integration/exec-checks-no-env-bypass.test.mjs",
  "tests/integration/exec-qa-agent-review-inputs.test.mjs",
];

/** Repo-relative paths of the source files under relDir. Dot-directories (.tmp, .rks) are not walked. */
function sourceFiles(relDir) {
  const found = [];
  const pending = [relDir];
  while (pending.length > 0) {
    const dir = pending.pop();
    for (const entry of fs.readdirSync(path.join(REPO_ROOT, dir), { withFileTypes: true })) {
      const rel = `${dir}/${entry.name}`;
      if (entry.isDirectory()) {
        if (!entry.name.startsWith(".") && !SKIPPED_DIRS.has(entry.name)) pending.push(rel);
      } else if (entry.isFile() && SOURCE_FILE.test(entry.name)) {
        found.push(rel);
      }
    }
  }
  return found;
}

function filesContaining(relDirs, needle) {
  return relDirs
    .flatMap(sourceFiles)
    .filter((rel) => fs.readFileSync(path.join(REPO_ROOT, rel), "utf8").includes(needle))
    .sort();
}

describe("exec QA review env bypass removed: source scan", () => {
  it("no file under packages/mcp-rks/src names the QA-review skip variable", () => {
    // Positive control: the walk reaches exec.mjs and reads its text.
    expect(filesContaining([SRC], "hasTestSteps")).toContain(`${SRC}/server/exec.mjs`);
    expect(filesContaining([SRC], VAR_NAME)).toEqual([]);
  });

  it("no file under packages/mcp-rks/src carries the removed skipped_by_env reason", () => {
    expect(filesContaining([SRC], "qa_review_failed")).toContain(`${SRC}/server/exec.mjs`);
    expect(filesContaining([SRC], REMOVED_REASON)).toEqual([]);
  });

  it("only the two allowlisted test files name the QA-review skip variable", () => {
    expect(filesContaining(TEST_SCOPES, "runExecTool")).toContain("tests/integration/exec-qa-agent-review-inputs.test.mjs");
    expect(filesContaining(TEST_SCOPES, VAR_NAME)).toEqual(ALLOWED_TEST_FILES);
  });
});
