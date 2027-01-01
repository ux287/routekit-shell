import { describe, it, expect } from "vitest";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROMPT = fs.readFileSync(
  path.join(__dirname, "../../.rks/prompts/governor-build.md"),
  "utf8",
);

const STEP5_MARKER = "\n5. POLL rks_plan_review";
const STEP6_MARKER = "\n6. mcp__rks__rks_exec(";
const ROUTE_PREFIX = "   → ";

function step5Lines() {
  const start = PROMPT.indexOf(STEP5_MARKER);
  const end = PROMPT.indexOf(STEP6_MARKER);
  return PROMPT.slice(start, end).split("\n");
}

function authoredRouteIndex(lines) {
  return lines.findIndex(
    (l) =>
      l.startsWith(ROUTE_PREFIX) &&
      l.includes("overlapping_edit_regions") &&
      l.includes("authored_block_shortfall") &&
      l.includes("anchored_location_unedited"),
  );
}

function branchAfter(lines, routeAt) {
  const rest = lines.slice(routeAt + 1);
  const next = rest.findIndex((l) => l.startsWith(ROUTE_PREFIX));
  return (next === -1 ? rest : rest.slice(0, next)).join("\n");
}

describe("governor-build.md step 5 plan-review routes", () => {
  it("step 5 and step 6 markers are present in order", () => {
    const start = PROMPT.indexOf(STEP5_MARKER);
    expect(start, "step 5 marker not found").toBeGreaterThan(-1);
    expect(PROMPT.indexOf(STEP6_MARKER), "step 6 marker not found").toBeGreaterThan(start);
  });

  it("routes a review failing only on the three authored-block checks into one bounded rks_refine with plan_rejected and a re-plan", () => {
    const lines = step5Lines();
    const routeAt = authoredRouteIndex(lines);
    expect(routeAt, "authored-block route line not found in step 5").toBeGreaterThan(-1);
    const routeLine = lines[routeAt];
    expect(routeLine).toContain("every error's check is");
    expect(routeLine).toContain("(max 1 retry)");
    const branch = branchAfter(lines, routeAt);
    expect(branch.split("mcp__rks__rks_refine({").length - 1).toBe(1);
    expect(branch).toContain("trigger: 'plan_rejected'");
    expect(branch).toContain("context: '<each plan review error verbatim");
    expect(branch).toContain("If refine returns suggestions, call mcp__rks__rks_refine_apply(");
    expect(branch).toContain("Re-plan: call rks_plan (step 4), then re-poll rks_plan_review (step 5).");
  });

  it("a second failure on the authored-block checks returns story_amendment_required with checks and is not retried", () => {
    const lines = step5Lines();
    const routeAt = authoredRouteIndex(lines);
    expect(routeAt).toBeGreaterThan(-1);
    const branch = branchAfter(lines, routeAt);
    expect(branch).toContain("If the second plan_review fails again with any of these checks, STOP and return");
    expect(branch).toContain("status: 'failed', error: 'story_amendment_required'");
    expect(branch).toContain("checks: <the failing check names>");
    expect(branch).toContain("summary: '<each error verbatim");
    expect(branch).toContain("Do NOT retry further.");
  });

  it("the generic STOP for any other failing check returns plan_validation_failed with checks", () => {
    const lines = step5Lines();
    const genericAt = lines.findIndex(
      (l) => l.startsWith(ROUTE_PREFIX) && l.includes("If ok: false with any other error"),
    );
    expect(genericAt, "generic STOP line not found in step 5").toBeGreaterThan(-1);
    const generic = lines[genericAt];
    expect(generic).toContain("destructive_edit");
    expect(generic).toContain("STOP immediately and return");
    expect(generic).toContain("status: 'failed', error: 'plan_validation_failed'");
    expect(generic).toContain("checks: <the failing check names>");
    expect(generic).toContain("summary: '<each error verbatim>'");
    expect(genericAt).toBeGreaterThan(authoredRouteIndex(lines));
    expect(lines.join("\n")).not.toContain("non-search-pattern errors (e.g. destructive_edit), STOP immediately.");
  });

  it("the search_pattern_not_found route keeps one plan_rejected refine and its plan_validation_failed return", () => {
    const lines = step5Lines();
    const spAt = lines.findIndex(
      (l) => l === "   → If ok: false with search_pattern_not_found errors (max 1 retry):",
    );
    expect(spAt, "search_pattern_not_found route line not found in step 5").toBeGreaterThan(-1);
    const spBranch = branchAfter(lines, spAt);
    expect(spBranch.split("mcp__rks__rks_refine({").length - 1).toBe(1);
    expect(spBranch).toContain("trigger: 'plan_rejected'");
    expect(spBranch).toContain("Re-plan: call rks_plan (step 4), then re-poll rks_plan_review (step 5).");
    expect(spBranch).toContain(
      "d. If second plan_review also fails, STOP and return { status: 'failed', error: 'plan_validation_failed', summary }.",
    );
    expect(authoredRouteIndex(lines)).toBeGreaterThan(spAt);
  });
});
