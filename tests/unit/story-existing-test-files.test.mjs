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

describe("extractTestPathsFromText", () => {
  const { extractTestPathsFromText } = storyTestFiles;

  it("returns backticked and bare test paths named in one string", () => {
    expect(typeof extractTestPathsFromText).toBe("function");
    expect(extractTestPathsFromText("Every test in `tests/unit/a.test.mjs` and tests/unit/b.spec.mjs passes"))
      .toEqual(["tests/unit/a.test.mjs", "tests/unit/b.spec.mjs"]);
  });

  it("returns [] for no test path, non-string input, parent-escaping and absolute paths", () => {
    expect(extractTestPathsFromText("no test files are named here, only src/x.mjs")).toEqual([]);
    const results = [null, undefined, 42, { a: 1 }].map((v) => extractTestPathsFromText(v));
    expect(results).toEqual([[], [], [], []]);
    expect(extractTestPathsFromText("see ../x.test.mjs")).toEqual([]);
    expect(extractTestPathsFromText("see /abs/x.test.mjs")).toEqual([]);
  });
});

describe("loadStoryExistingTestFiles process-requirement witnesses", () => {
  const q = (s) => JSON.stringify(s);

  it("returns paths named in a [process] testRequirement when the note has no Existing tests section", () => {
    touch("tests/unit/w1.test.mjs");
    touch("tests/unit/w2.test.mjs");
    writeNote(STORY_ID, `testRequirements:\n  - ${q("[process] Every pre-existing test in tests/unit/w1.test.mjs and tests/unit/w2.test.mjs passes")}\n`, "## Problem\n\nbody");
    expect(loadStoryExistingTestFiles(root, STORY_ID)).toEqual(["tests/unit/w1.test.mjs", "tests/unit/w2.test.mjs"]);
  });

  it("ignores a testRequirements entry that does not start with [process]", () => {
    touch("tests/unit/w1.test.mjs");
    writeNote(STORY_ID, `testRequirements:\n  - ${q("The witness tests/unit/w1.test.mjs passes [process]")}\n`, "## Problem\n\nbody");
    expect(loadStoryExistingTestFiles(root, STORY_ID)).toEqual([]);
  });

  it("drops a [process]-named path that does not exist under projectRoot", () => {
    touch("tests/unit/w1.test.mjs");
    writeNote(STORY_ID, `testRequirements:\n  - ${q("  [process] tests/unit/w1.test.mjs and tests/unit/gone.test.mjs pass")}\n`, "## Problem\n\nbody");
    expect(loadStoryExistingTestFiles(root, STORY_ID)).toEqual(["tests/unit/w1.test.mjs"]);
  });

  it("collects bare list-line paths from the Existing tests section alongside backticked ones", () => {
    touch("tests/unit/w3.test.mjs");
    touch("tests/unit/a.test.mjs");
    writeNote(STORY_ID, "", [SECTION, "", "- tests/unit/w3.test.mjs (note)", "- `tests/unit/a.test.mjs` backticked"].join("\n"));
    expect(loadStoryExistingTestFiles(root, STORY_ID)).toEqual(["tests/unit/w3.test.mjs", "tests/unit/a.test.mjs"]);
  });

  it("de-duplicates and orders body-section paths before process-requirement paths", () => {
    touch("tests/unit/body.test.mjs");
    touch("tests/unit/both.test.mjs");
    touch("tests/unit/req.test.mjs");
    writeNote(
      STORY_ID,
      `testRequirements:\n  - ${q("[process] tests/unit/req.test.mjs and tests/unit/both.test.mjs pass")}\n`,
      [SECTION, "", "- `tests/unit/body.test.mjs`", "- tests/unit/both.test.mjs"].join("\n"),
    );
    expect(loadStoryExistingTestFiles(root, STORY_ID)).toEqual(["tests/unit/body.test.mjs", "tests/unit/both.test.mjs", "tests/unit/req.test.mjs"]);
  });

  it("returns [] for a note whose frontmatter cannot be parsed", () => {
    touch("tests/unit/w1.test.mjs");
    writeNote(STORY_ID, `testRequirements: [unclosed\n  - ${q("[process] tests/unit/w1.test.mjs passes")}\n`, `${SECTION}\n\n- tests/unit/w1.test.mjs`);
    let out;
    expect(() => { out = loadStoryExistingTestFiles(root, STORY_ID); }).not.toThrow();
    expect(out).toEqual([]);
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
