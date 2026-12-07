import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import * as storyTestFiles from "../../packages/mcp-rks/src/shared/story-test-files.mjs";

const { loadStoryExistingTestFiles, loadStoryTestFiles } = storyTestFiles;
const STORY_ID = "backlog.fix.some-story";
const SECTION = "## Existing tests that exercise this code (for QA)";
let root;

function writeNote(id, fm, body) {
  fs.mkdirSync(path.join(root, "notes"), { recursive: true });
  fs.writeFileSync(path.join(root, "notes", `${id}.md`), `---\nid: "${id}"\n${fm}---\n\n${body}\n`);
}

function touch(rel) {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), "// fixture\n");
}

beforeEach(() => {
  // resolveNotesDir prefers DENDRON_VAULT_PATH / ROUTEKIT_NOTES_DIR over <root>/notes; clear both.
  vi.stubEnv("DENDRON_VAULT_PATH", "");
  vi.stubEnv("ROUTEKIT_NOTES_DIR", "");
  root = fs.mkdtempSync(path.join(os.tmpdir(), "story-existing-tests-"));
});

afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(root, { recursive: true, force: true });
});

describe("loadStoryExistingTestFiles", () => {
  it("is exported from shared/story-test-files.mjs", () => {
    expect(typeof storyTestFiles.loadStoryExistingTestFiles).toBe("function");
    expect(typeof storyTestFiles.loadStoryTestFiles).toBe("function");
  });

  it("collects only relative, existing test paths from the section", () => {
    touch("tests/unit/a.test.mjs");
    touch("packages/x/y.mjs");
    writeNote(STORY_ID, "", [
      SECTION,
      "",
      "- `tests/unit/a.test.mjs` exists",
      "- `tests/unit/missing.test.mjs` is absent",
      "- `../outside.test.mjs` escapes the root",
      "- `packages/x/y.mjs` is not a test file",
      "- `tests/unit/a.test.mjs` listed twice",
    ].join("\n"));
    const out = loadStoryExistingTestFiles(root, STORY_ID);
    expect(out).toEqual(["tests/unit/a.test.mjs"]);
    expect(out).not.toContain("packages/x/y.mjs");
  });

  it("stops at the next heading of the same or higher level", () => {
    touch("tests/unit/a.test.mjs");
    touch("tests/unit/b.test.mjs");
    touch("tests/unit/c.test.mjs");
    writeNote(STORY_ID, "", [
      SECTION,
      "",
      "- `tests/unit/a.test.mjs`",
      "",
      "### Detail",
      "",
      "- `tests/unit/b.test.mjs`",
      "",
      "## Follow-ups",
      "",
      "- `tests/unit/c.test.mjs`",
    ].join("\n"));
    const out = loadStoryExistingTestFiles(root, STORY_ID);
    expect(out).toEqual(["tests/unit/a.test.mjs", "tests/unit/b.test.mjs"]);
    expect(out).not.toContain("tests/unit/c.test.mjs");
  });

  it("returns [] for a null problemId, a missing note, and a note without the section", () => {
    touch("tests/unit/a.test.mjs");
    writeNote("backlog.feat.nosection", "testFiles:\n  - tests/unit/a.test.mjs\n", "## Problem\n\n- `tests/unit/a.test.mjs`");
    expect(loadStoryExistingTestFiles(root, null)).toEqual([]);
    expect(loadStoryExistingTestFiles(root, "backlog.feat.absent")).toEqual([]);
    expect(loadStoryExistingTestFiles(root, "backlog.feat.nosection")).toEqual([]);
  });
});

describe("loadStoryTestFiles (unchanged)", () => {
  it("still returns only frontmatter testFiles and null when absent", () => {
    touch("tests/unit/old.test.mjs");
    writeNote(STORY_ID, "testFiles:\n  - tests/unit/new.test.mjs\n", `${SECTION}\n\n- \`tests/unit/old.test.mjs\``);
    expect(loadStoryTestFiles(root, STORY_ID)).toEqual(["tests/unit/new.test.mjs"]);
    expect(loadStoryTestFiles(root, "backlog.feat.absent")).toBeNull();
    expect(loadStoryTestFiles(root, undefined)).toBeNull();
  });
});
