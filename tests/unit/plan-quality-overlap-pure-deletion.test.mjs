/**
 * Tests for backlog.fix.overlap-check-skips-pure-deletions.
 *
 * checkOverlappingEditRegions must keep an edit whose REPLACE is the empty string (a pure
 * deletion) in both overlap checks, at every caller: the direct call, findAuthoredEditOverlapIssues,
 * readPlanReadyGate (the gate rks_arch_verdict and rks_test_block_check run) and reviewPlan.
 * Every fixture lives in a temp dir under os.tmpdir created per test and removed in afterEach.
 * No process is spawned. No assertion sits only inside a loop. Block markers are built by
 * concatenation so this file holds no literal directive.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { checkOverlappingEditRegions, reviewPlan } from "../../packages/mcp-rks/src/server/plan-quality.mjs";
import { findAuthoredEditOverlapIssues } from "../../packages/mcp-rks/src/server/plan-ready.mjs";
import { extractExplicitEdits } from "../../packages/mcp-rks/src/llm/reviewer.mjs";
import { readPlanReadyGate } from "../../packages/mcp-rks/src/server/handlers/governance.mjs";

const DEL_FILE = "src/del-target.mjs";
const NL = "\n";
const CONTENT = ["const alpha = 1;", "const bravo = 2;", "const charlie = 3;", "const delta = 4;", "const echo = 5;", ""].join(NL);
const AT = "@" + "@";
const INJECTED = "export const injectedHelperValue = computeHelper();";
const BRAVO_CHARLIE = "const bravo = 2;" + NL + "const charlie = 3;";
const CHARLIE_DELTA = "const charlie = 3;" + NL + "const delta = 4;";
const CHARLIE_DELTA_EDITED = "const charlie = 30;" + NL + "const delta = 40;";
const FM = { targetFiles: [{ path: DEL_FILE, op: "edit" }] };
const NOTE_ID = "backlog.fix.fixture-overlap-deletion";

let root;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "rks-overlap-deletion-"));
  fs.mkdirSync(path.join(root, "src"), { recursive: true });
  fs.mkdirSync(path.join(root, "notes"), { recursive: true });
  fs.writeFileSync(path.join(root, DEL_FILE), CONTENT);
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

function step(order, title, edits) {
  return { order, title, action: "search_replace", path: DEL_FILE, edits };
}

function deletionLineRangePlan(firstReplace) {
  return {
    steps: [
      step(1, "Remove bravo and charlie", [{ search: BRAVO_CHARLIE, replace: firstReplace }]),
      step(2, "Edit charlie and delta", [{ search: CHARLIE_DELTA, replace: CHARLIE_DELTA_EDITED }]),
    ],
  };
}

function atBlock(search, replace) {
  const replaceLines = replace === "" ? [] : [replace];
  return ["#" + "## " + DEL_FILE, "", AT + "SEARCH", search, AT + "REPLACE", ...replaceLines, AT + "END", ""].join(NL);
}

const OVERLAP_BODY = ["## Problem", "body", "", atBlock(BRAVO_CHARLIE, ""), atBlock(CHARLIE_DELTA, CHARLIE_DELTA_EDITED)].join(NL);
const DISJOINT_BODY = ["## Problem", "body", "", atBlock("const alpha = 1;", ""), atBlock("const delta = 4;", "const delta = 40;")].join(NL);

function writeNote(body) {
  const fm = [
    "id: " + JSON.stringify(NOTE_ID),
    'title: "Fixture"',
    "created: 1",
    "updated: 2",
    'phase: "ready"',
    "targetFiles:",
    "  - " + JSON.stringify({ path: DEL_FILE, op: "edit" }),
  ].join(NL);
  const notePath = path.join(root, "notes", NOTE_ID + ".md");
  fs.writeFileSync(notePath, "-" + "--" + NL + fm + NL + "-" + "--" + NL + NL + body);
  return notePath;
}

describe("checkOverlappingEditRegions pure deletion line-range overlap", () => {
  it("a deletion overlapping a later edit by one line returns one overlapping edit regions issue", () => {
    const issues = checkOverlappingEditRegions(deletionLineRangePlan(""), root);
    expect(issues.length).toBe(1);
    expect(issues[0].check).toBe("overlapping_edit_regions");
    expect(issues[0].file).toBe(DEL_FILE);
    expect(issues[0].message).toContain("overlapping edit regions");
  });

  it("the same plan with a short non-empty REPLACE returns the same single issue", () => {
    const issues = checkOverlappingEditRegions(deletionLineRangePlan("const bravo = 22;"), root);
    expect(issues.length).toBe(1);
    expect(issues[0].check).toBe("overlapping_edit_regions");
    expect(issues[0].severity).toBe("error");
    expect(issues[0].file).toBe(DEL_FILE);
    expect(issues[0].message).toContain("overlapping edit regions");
  });
});

describe("checkOverlappingEditRegions dependent-output with a deletion as the later edit", () => {
  it("a later deletion of a 30+ character line an earlier REPLACE introduced returns one dependent edit regions issue", () => {
    const plan = {
      steps: [
        step(1, "Inject helper", [{ search: "const alpha = 1;", replace: "const alpha = 1;" + NL + INJECTED }]),
        step(2, "Delete helper", [{ search: INJECTED, replace: "" }]),
      ],
    };
    expect(INJECTED.length).toBeGreaterThanOrEqual(30);
    expect(fs.readFileSync(path.join(root, DEL_FILE), "utf8").includes(INJECTED)).toBe(false);
    const issues = checkOverlappingEditRegions(plan, root);
    expect(issues.length).toBe(1);
    expect(issues[0].check).toBe("overlapping_edit_regions");
    expect(issues[0].file).toBe(DEL_FILE);
    expect(issues[0].message).toContain("dependent edit regions");
  });
});

describe("checkOverlappingEditRegions deletions that do not overlap stay silent", () => {
  it("a pure deletion and a non-empty edit on disjoint lines return an empty array", () => {
    const plan = {
      steps: [
        step(1, "Remove alpha", [{ search: "const alpha = 1;", replace: "" }]),
        step(2, "Edit delta", [{ search: "const delta = 4;", replace: "const delta = 40;" }]),
      ],
    };
    expect(checkOverlappingEditRegions(plan, root)).toEqual([]);
  });

  it("two pure deletions on adjacent lines return an empty array", () => {
    const plan = {
      steps: [
        step(1, "Remove alpha and bravo", [{ search: "const alpha = 1;" + NL + "const bravo = 2;", replace: "" }]),
        step(2, "Remove charlie", [{ search: "const charlie = 3;", replace: "" }]),
      ],
    };
    expect(checkOverlappingEditRegions(plan, root)).toEqual([]);
  });
});

describe("checkOverlappingEditRegions non-string REPLACE and empty SEARCH are still skipped", () => {
  it("an edit with replace undefined paired with an overlapping valid edit returns an empty array and does not throw", () => {
    const plan = {
      steps: [
        step(1, "No replace", [{ search: BRAVO_CHARLIE }]),
        step(2, "Edit charlie and delta", [{ search: CHARLIE_DELTA, replace: CHARLIE_DELTA_EDITED }]),
      ],
    };
    expect(() => checkOverlappingEditRegions(plan, root)).not.toThrow();
    expect(checkOverlappingEditRegions(plan, root)).toEqual([]);
  });

  it("an edit with replace null and an edit with an empty SEARCH each return an empty array", () => {
    const nullPlan = {
      steps: [
        step(1, "Null replace", [{ search: BRAVO_CHARLIE, replace: null }]),
        step(2, "Edit charlie and delta", [{ search: CHARLIE_DELTA, replace: CHARLIE_DELTA_EDITED }]),
      ],
    };
    const emptySearchPlan = {
      steps: [
        step(1, "Empty search", [{ search: "", replace: "" }]),
        step(2, "Edit charlie and delta", [{ search: CHARLIE_DELTA, replace: CHARLIE_DELTA_EDITED }]),
      ],
    };
    expect(checkOverlappingEditRegions(nullPlan, root)).toEqual([]);
    expect(checkOverlappingEditRegions(emptySearchPlan, root)).toEqual([]);
  });
});

describe("findAuthoredEditOverlapIssues authored deletion block", () => {
  it("an authored block with an empty REPLACE section overlapping another by one line returns one authored_blocks_overlap issue", () => {
    const edits = extractExplicitEdits(OVERLAP_BODY, root, [DEL_FILE]);
    expect(edits.filter((e) => e.file === DEL_FILE && e.replace === "").length).toBe(1);
    const issues = findAuthoredEditOverlapIssues({ frontmatter: FM, body: OVERLAP_BODY, projectRoot: root });
    expect(issues.map((i) => i.check)).toEqual(["authored_blocks_overlap"]);
    expect(issues[0].file).toBe(DEL_FILE);
  });

  it("the same blocks on disjoint lines return an empty array", () => {
    expect(findAuthoredEditOverlapIssues({ frontmatter: FM, body: DISJOINT_BODY, projectRoot: root })).toEqual([]);
  });
});

describe("ARCH gate readPlanReadyGate with a deletion block", () => {
  it("the rks_test_block_check read path reports authored_blocks_overlap for an overlapping deletion block", () => {
    const gate = readPlanReadyGate({ projectRoot: root, notePath: writeNote(OVERLAP_BODY) });
    expect(gate.gateIssues.map((g) => g.check)).toEqual(["authored_blocks_overlap"]);
    expect(gate.gateIssues[0].file).toBe(DEL_FILE);
    const disjoint = readPlanReadyGate({ projectRoot: root, notePath: writeNote(DISJOINT_BODY) });
    expect(disjoint.gateIssues).toEqual([]);
  });

  it("the rks_arch_verdict parsed path reports the same gateIssues as the read path", () => {
    const fromRead = readPlanReadyGate({ projectRoot: root, notePath: writeNote(OVERLAP_BODY) });
    const fromParsed = readPlanReadyGate({ projectRoot: root, parsed: { data: FM, content: OVERLAP_BODY } });
    expect(fromParsed.gateIssues.map((g) => g.check)).toEqual(["authored_blocks_overlap"]);
    expect(JSON.stringify(fromParsed.gateIssues)).toBe(JSON.stringify(fromRead.gateIssues));
  });
});

describe("reviewPlan pure deletion overlap", () => {
  it("reviewPlan reports the deletion overlap as an error at the same severity as a non-deletion overlap", async () => {
    const deletion = await reviewPlan({ projectRoot: root, plan: deletionLineRangePlan(""), problemContent: null });
    const control = await reviewPlan({ projectRoot: root, plan: deletionLineRangePlan("const bravo = 22;"), problemContent: null });
    const deletionOverlap = deletion.errors.filter((e) => e.check === "overlapping_edit_regions");
    const controlOverlap = control.errors.filter((e) => e.check === "overlapping_edit_regions");
    expect(deletion.ok).toBe(false);
    expect(deletionOverlap.map((e) => e.severity)).toEqual(["error"]);
    expect(deletionOverlap.map((e) => e.severity)).toEqual(controlOverlap.map((e) => e.severity));
  });
});
