import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getStates } from "../../packages/mcp-rks/src/shared/governor-state.mjs";

/**
 * backlog.fix.refine-inapplicable-status — the CONSUMER side.
 *
 * A new status the Build prompt has no branch for is worse than no new status: the
 * Governor matches nothing and its behaviour is undefined, and the cases that used
 * to fall under the refine_noop STOP rule would silently stop being handled at all.
 * These pins are the consumer half of the contract.
 */

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROMPT = fs.readFileSync(
  path.join(__dirname, "../..", ".rks/prompts/governor-build.md"),
  "utf8",
);

describe("governor-build.md carries a distinct refine_inapplicable branch", () => {
  it("names the status", () => {
    expect(PROMPT).toContain("refine_inapplicable");
  });

  it("states it is NOT a stuck story and NOT a no-op", () => {
    expect(PROMPT).toMatch(/NOT a stuck story/);
    expect(PROMPT).toMatch(/NOT a no-op/);
  });

  it("forbids reporting it as reason: 'refine_noop'", () => {
    expect(PROMPT).toMatch(/do NOT report it as reason: 'refine_noop'/i);
  });

  it("tells the Governor not to abort on this result alone", () => {
    expect(PROMPT).toMatch(/Do NOT abort on this result alone/i);
  });

  it("keeps the refine_noop STOP rule scoped to refine_noop", () => {
    // The original rule must survive unchanged — this story adds a branch, it does
    // not soften the existing one.
    expect(PROMPT).toContain("## refine_noop — refine changed nothing. STOP. Do not re-plan.");
    expect(PROMPT).toMatch(/\{ status: 'failed', reason: 'refine_noop'/);
  });

  it("is additive — the forbidden replan phrase is still absent", () => {
    // governor-build-refinement-replan.test.mjs pins this absence; the new branch
    // must not reintroduce it by paraphrase.
    expect(PROMPT).not.toContain("Re-run rks_plan to retry");
  });

  it("introduces no duplicate numbered step marker", () => {
    // Each `N. **` marker within a section must be unique; a repeated one makes the
    // chain ambiguous to a Governor following it literally.
    const markers = PROMPT.split("\n").filter((l) => /^\d+\. \*\*/.test(l));
    expect(new Set(markers).size).toBe(markers.length);
  });
});

describe("the state machine admits the new result key", () => {
  // Asserted by DIRECT own-property inspection of the transition tables. Routing
  // this through transitionOnResult would be vacuous: an unmapped key and a mapped
  // self-loop both return currentState, so the assertion would pass before the edit
  // as well as after (the VACUITY PIN named in governor-state-refine-noop.test.mjs).
  const storyStates = getStates("story");

  it.each([
    ["refining", "refining"],
  ])("%s carries refine_apply.inapplicable as a self-loop", (stateName, expected) => {
    const table = storyStates[stateName].resultTransitions;
    expect(Object.prototype.hasOwnProperty.call(table, "refine_apply.inapplicable")).toBe(true);
    expect(table["refine_apply.inapplicable"]).toBe(expected);
  });

  it("leaves the existing no-op keys untouched", () => {
    expect(storyStates.refining.resultTransitions["refine_apply.noop"]).toBe("refining");
    expect(storyStates.refining.resultTransitions["refine_apply.noop_repeated"]).toBe("escalated");
  });
});

// backlog.fix.approved-story-refine-to-planner-note: the two new refusals refine and plan_ready can give
// on an approved story.
describe("governor-build.md handles approved-story refine refusals", () => {
  const lines = PROMPT.split("\n");
  const step35Start = lines.findIndex((l) => l.startsWith("3.5. "));
  const step4Start = lines.findIndex((l) => l.startsWith("4. "));
  const step35 = lines.slice(step35Start, step4Start);

  it("STOP on needs_po_arch and report the refused types", () => {
    const line = lines.find((l) => l.includes("status: 'needs_po_arch'"));
    expect(line).toBeDefined();
    expect(line).toMatch(/STOP/);
    expect(line).toContain("refused");
    expect(line).toMatch(/report the refused types to the user/);
    expect(line).toMatch(/Do NOT re-plan/);
  });

  // backlog.fix.planner-note-outdated-anchor-replaceable
  it("refine once then STOP on planner_note_anchor_outdated", () => {
    expect(step35Start).toBeGreaterThan(-1);
    expect(step4Start).toBeGreaterThan(step35Start);
    const outdatedAt = step35.map((l, i) => (l.includes("planner_note_anchor_outdated") ? i : -1)).filter((i) => i >= 0);
    expect(outdatedAt).toHaveLength(1);
    const line = step35[outdatedAt[0]];
    expect(line.startsWith("   → ")).toBe(true);
    expect(line).toContain("rks_refine_apply");
    expect(line).toContain("rks_plan_ready");
    expect(line).toMatch(/\bonce\b/i);
    expect(line).toMatch(/STOP/);
    expect(line).not.toContain(".prettierignore");
    const hookAt = step35.findIndex((l) => l.includes("planner_note_changed_by_hook"));
    expect(hookAt).toBeGreaterThan(outdatedAt[0]);
  });

  it("STOP on planner_note_changed_by_hook and relay the ignore line", () => {
    expect(step35Start).toBeGreaterThan(-1);
    expect(step4Start).toBeGreaterThan(step35Start);
    const generic = "   → If issues array contains blocking issues other than `multi_file_blocked`: STOP and return { status: 'failed', error: 'plan_ready_blocked', summary: '<blocking issues>' }.";
    const genericAt = step35.indexOf(generic);
    expect(genericAt).toBeGreaterThan(0);
    const hookLine = step35[genericAt - 1];
    expect(hookLine.startsWith("   → ")).toBe(true);
    expect(hookLine).toContain("planner_note_changed_by_hook");
    expect(hookLine).toMatch(/STOP/);
    expect(hookLine).toContain("ignoreLine");
    expect(hookLine).toMatch(/never add it to \.prettierignore yourself/);
    expect(hookLine).not.toMatch(/^\s*\d+(\.\d+)?\.\s/);
    expect(hookLine).not.toContain("story_changed_since_arch");
    expect(hookLine).not.toContain("restore_approved_story");
    expect(hookLine).not.toContain("\n4. mcp__rks__rks_plan(");
    const sinceArch = step35.find((l) => l.includes("story_changed_since_arch"));
    expect(sinceArch).toContain("error: 'story_amendment_required'");
  });
});
