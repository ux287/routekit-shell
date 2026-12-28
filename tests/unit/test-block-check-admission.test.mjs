/**
 * Tests for backlog.feat.qa-test-block-static-analysis-check: admission, wiring and the agent and
 * prompt surface of rks_test_block_check. Module reads and source reads only; no server, no
 * subprocess.
 */
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getStates, checkStateAllowed } from "../../packages/mcp-rks/src/shared/governor-state.mjs";
import { READ_ONLY_EXEMPT_TOOL_NAMES } from "../../packages/mcp-rks/src/shared/admission-table.mjs";
import { REMOTE_LANE_TOOLS } from "../../packages/mcp-rks/src/shared/lane-policy.mjs";
import { TOOL_AGENTS } from "../../packages/mcp-rks/src/llm/claude-cli/subscription-status.mjs";
import { CHILD_RKS_ALLOW_TOOLS, CHILD_RKS_PROMPT_TOOLS } from "../../packages/cli/src/project/child-permissions.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");
const TOOL = "rks_test_block_check";
const QA_ADMITTED = ["researching", "qa_testing", "qa_assessing", "qa_reporting"];
const admittedStates = (flow, tool) =>
  Object.keys(getStates(flow)).filter((s) => checkStateAllowed(flow, s, tool).allowed === true);
const count = (src, needle) => src.split(needle).length - 1;
const indexesOf = (src, re) => [...src.matchAll(re)].map((m) => m.index);
const QA_PROMPT = ".rks/prompts/governor-qa.md";
const PROJECTION = "({ check, file, suggestion }) => ({ check, file, suggestion })";

function section(src, startMarker, endMarker) {
  const start = src.indexOf(startMarker);
  if (start === -1) return "";
  const end = src.indexOf(endMarker, start + startMarker.length);
  return src.slice(start, end === -1 ? src.length : end);
}

describe("rks_test_block_check admission", () => {
  it("is admitted in exactly researching, qa_testing, qa_assessing and qa_reporting of the qa flow", () => {
    expect(admittedStates("qa", TOOL)).toEqual(QA_ADMITTED);
  });

  it("is refused in qa init while rks_agent_research is admitted there", () => {
    expect(checkStateAllowed("qa", "init", TOOL).allowed).toBe(false);
    expect(checkStateAllowed("qa", "init", "rks_agent_research").allowed).toBe(true);
  });

  it("is admitted in no story-flow state", () => {
    expect(admittedStates("story", TOOL)).toEqual([]);
    expect(admittedStates("story", "rks_project_get").length).toBeGreaterThan(0);
  });

  it("is admitted in no open, ship or ops state", () => {
    const admitted = ["open", "ship", "ops"].flatMap((f) => admittedStates(f, TOOL).map((s) => `${f}/${s}`));
    expect(admitted).toEqual([]);
  });

  it("has no transition entry in any qa state", () => {
    const states = getStates("qa");
    const withTransition = Object.keys(states).filter((s) => Object.prototype.hasOwnProperty.call(states[s].transitions || {}, TOOL));
    expect(withTransition).toEqual([]);
    expect(Object.prototype.hasOwnProperty.call(states.researching.transitions || {}, "rks_agent_run")).toBe(true);
  });

  it("is not in READ_ONLY_EXEMPT_TOOL_NAMES", () => {
    expect([...READ_ONLY_EXEMPT_TOOL_NAMES]).not.toContain(TOOL);
    expect([...READ_ONLY_EXEMPT_TOOL_NAMES]).toContain("rks_git_state");
  });

  it("is not in the remote lane allowlist", () => {
    expect(REMOTE_LANE_TOOLS.has(TOOL)).toBe(false);
    expect(REMOTE_LANE_TOOLS.has("dendron_read_note")).toBe(true);
  });

  it("is classified as running no LLM agent and as an unprompted child tool", () => {
    expect(TOOL_AGENTS[TOOL]).toEqual([]);
    expect(CHILD_RKS_ALLOW_TOOLS).toContain(`mcp__rks__${TOOL}`);
    expect(Object.keys(CHILD_RKS_PROMPT_TOOLS)).not.toContain(`mcp__rks__${TOOL}`);
  });
});

describe("rks_test_block_check shared gate function", () => {
  it("rks_arch_verdict and rks_test_block_check both call readPlanReadyGate, and each predicate call and the projection exist once", () => {
    const src = read("packages/mcp-rks/src/server/handlers/governance.mjs");
    const arch = section(src, "registerHandler(ARCH_VERDICT_TOOL", "registerHandler(");
    const mine = section(src, 'registerHandler("rks_test_block_check"', "registerHandler(");
    expect(src).toMatch(/export (async )?function readPlanReadyGate\(|export \{[^}]*\breadPlanReadyGate\b/);
    expect(arch).toContain("archVerdictSchema.parse(");
    expect(arch).toContain("readPlanReadyGate(");
    expect(mine).toContain("readPlanReadyGate(");
    expect(arch).not.toContain("findCreateTargetNoAuthorableBlockIssues(");
    expect(arch).not.toContain("findCreateTestBlockStaticAnalysisIssues(");
    expect(count(src, "findCreateTargetNoAuthorableBlockIssues(")).toBe(1);
    expect(count(src, "findCreateTestBlockStaticAnalysisIssues(")).toBe(1);
    expect(count(src, PROJECTION)).toBe(1);
  });
});

describe("rks_test_block_check agent and prompt files", () => {
  it(".claude/agents/governor.md lists mcp__rks__rks_test_block_check", () => {
    const src = read(".claude/agents/governor.md");
    expect(src).toMatch(/^\s+- mcp__rks__rks_test_block_check\s*$/m);
    expect(src).toMatch(/^\s+- mcp__rks__rks_arch_verdict\s*$/m);
  });

  it(".rks/prompts/governor-qa.md step b3 writes a ### <path> block for each op: 'create' test-file target with dendron_edit_note and reads it back", () => {
    const path2 = section(read(QA_PROMPT), "## Path 2", "\n## ");
    const b3 = section(path2, "   b3.", "   b4.");
    expect(b3).toContain("mcp__rks__dendron_edit_note(");
    expect(b3).toContain("`### <path>`");
    expect(b3).toContain("read the note back");
    expect(b3).toContain("Do not go on to step b4 while any `op: 'create'` test-file target has no block");
  });

  it(".rks/prompts/governor-qa.md step b4 tells QA to run rks_test_block_check, fix the gateIssues and run it again before step c", () => {
    const path2 = section(read(QA_PROMPT), "## Path 2", "\n## ");
    const b4 = section(path2, "   b4.", "   c. ");
    expect(b4).toContain("mcp__rks__rks_test_block_check(");
    expect(b4).toContain("While `gateIssues` is non-empty");
    expect(b4).toContain("run rks_test_block_check again");
    expect(b4).toContain("Do not go on to step c while `gateIssues` is non-empty");
  });

  it(".rks/prompts/governor-qa.md step b4 names authored_blocks_overlap, sends such an entry to the story's author and keeps the pinned phrases", () => {
    const path2 = section(read(QA_PROMPT), "## Path 2", "\n## ");
    const b4 = section(path2, "   b4.", "   c. ");
    expect(b4).toContain("authored_blocks_overlap");
    expect(b4).toContain("An `authored_blocks_overlap` entry also belongs to the story's author");
    expect(b4).toContain("return `failed` with the entry");
    expect(b4).toContain("While `gateIssues` is non-empty");
    expect(b4).toContain("run rks_test_block_check again");
    expect(b4).toContain("Do not go on to step c while `gateIssues` is non-empty");
    expect(b4).toContain("An empty `gateIssues` means only");
  });

  it(".rks/prompts/governor-qa.md names rks_test_block_check in the Call ONLY rule and the Tool Allowlist", () => {
    const src = read(QA_PROMPT);
    const rule = src.split("\n").find((l) => l.startsWith("- Call ONLY the tools")) || "";
    expect(rule).toContain(TOOL);
    expect(section(src, "## Tool Allowlist", "NOT Allowed")).toContain("  - rks_test_block_check");
  });

  it(".rks/prompts/governor-qa.md places the step-5 dendron_edit_note call and every rks_test_block_check call between the requirementCoverage and phase writes, edit first", () => {
    const src = read(QA_PROMPT);
    const step5 = src.indexOf("5. Update the story note:");
    const coverage = src.indexOf("field: 'requirementCoverage'");
    const phase = src.indexOf("field: 'phase'", coverage);
    const checks = indexesOf(src, /mcp__rks__rks_test_block_check\(/g);
    const edits = indexesOf(src, /mcp__rks__dendron_edit_note\(/g);
    const misplaced = [...checks, ...edits].filter((i) => i < step5 || i < coverage || i > phase);
    expect(step5).toBeGreaterThan(-1);
    expect(coverage).toBeGreaterThan(step5);
    expect(phase).toBeGreaterThan(coverage);
    expect(checks.length).toBeGreaterThan(0);
    expect(edits.length).toBeGreaterThan(0);
    expect(misplaced).toEqual([]);
    expect(Math.min(...edits)).toBeLessThan(Math.min(...checks));
  });

  it(".rks/prompts/governor-qa.md b3 and b4 state the conditional meaning of an empty gateIssues and hold no phase write or no_search_pattern_for_modify", () => {
    const src = read(QA_PROMPT);
    const b3b4 = section(src, "   b3.", "   c. mcp__rks__dendron_update_field(");
    expect(b3b4).toContain("An empty `gateIssues` means only");
    expect(b3b4).not.toContain("field: 'phase'");
    expect(b3b4).not.toContain("no_search_pattern_for_modify");
    expect(src).not.toContain("so an empty `gateIssues` is a measured result rather than a skipped check");
  });
});
