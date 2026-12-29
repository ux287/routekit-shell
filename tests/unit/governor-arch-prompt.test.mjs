import { describe, it, expect } from "vitest";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const promptPath = path.resolve(__dirname, "../../.rks/prompts/governor-arch.md");
const content = fs.readFileSync(promptPath, "utf8");

describe("governor-arch.md — structural requirements", () => {
  it("file exists at .rks/prompts/governor-arch.md", () => {
    expect(fs.existsSync(promptPath)).toBe(true);
  });

  it("contains __PROJECT_ID__ substitution variable", () => {
    expect(content).toContain("__PROJECT_ID__");
  });

  it("contains __STORY_IDS__ substitution variable", () => {
    expect(content).toContain("__STORY_IDS__");
  });

  it("does NOT contain __PROBLEM_ID__ (single-story var replaced by batch var)", () => {
    expect(content).not.toContain("__PROBLEM_ID__");
  });

  it("calls rks_governor_init with no problemId (open flow)", () => {
    expect(content).toMatch(/rks_governor_init\(\{[^}]*projectId[^}]*\}\)/);
    const initCall = content.match(/rks_governor_init\(\{[^}]*\}\)/)?.[0] ?? "";
    expect(initCall).not.toContain("problemId");
  });

  it("calls rks_agent_research for each storyId in the batch", () => {
    expect(content).toContain("rks_agent_research");
    expect(content).toContain("storyId");
  });

  it("includes every numbered ARCH checklist item title", () => {
    expect(content).toContain("Correct function/variable/condition");
    expect(content).toContain("Secondary firing paths");
    expect(content).toContain("Tests to delete vs. update");
    expect(content).toContain("Frontmatter consistency");
    expect(content).toContain("Left-side/right-side imbalance");
    expect(content).toContain("Wrong-phase validation");
    expect(content).toContain("Circular dogfood dependency");
    expect(content).toContain("Stale active/target scope");
    // Items 9-11. The title above claims completeness, so the body must cover every
    // numbered item — asserting 8 of 11 under this name would be a claim broader than
    // the comparison performed. Items 9 and 10 gained their first witness in this repo
    // here; only "Cross-story contradiction check" discriminates against the pre-fix prompt.
    expect(content).toContain("Vertical value coherence");
    expect(content).toContain("Evidence-bound reporting");
    expect(content).toContain("Cross-story contradiction check");
  });

  it("routes the verdict through rks_arch_verdict and writes no verdict field directly", () => {
    // Was: ARCH asserted its own verdict via dendron_update_field. That left the gate
    // with no pass condition — it re-reviewed the whole story every round, so a fix
    // that added surface added findings, and one story took two rounds whose finding
    // sets were entirely disjoint. The verdict is now COMPUTED server-side from a
    // frozen finding ledger and ARCH is not permitted to write it.
    // (arch_guidance stays banned for the original reason: a nested object passed to
    // dendron_update_field got JSON.stringify'd into frontmatter — one note hit 50KB.)
    expect(content).toContain("rks_arch_verdict");
    expect(content).toContain("arch_verdict");
    expect(content).toContain("arch_findings_count");
    expect(content).not.toContain("arch_guidance:");

    // These three fields belong to rks_arch_verdict alone. No surviving
    // dendron_update_field call may write any of them — including the one on the
    // Graceful Degradation path, which is the branch taken when RAG fails and so the
    // one least likely to be exercised before it ships.
    const updateCalls = content
      .split("\n")
      .filter((l) => l.includes("dendron_update_field({"));
    for (const call of updateCalls) {
      expect(call).not.toMatch(/field:\s*['"]arch_verdict['"]/);
      expect(call).not.toMatch(/field:\s*['"]arch_findings_count['"]/);
      expect(call).not.toMatch(/field:\s*['"]phase['"]/);
      // Value contract unchanged: string or flat array only, never an object literal.
      expect(call).not.toMatch(/value:\s*\{/);
      // Structured array fields (targetFiles, requirementCoverage) are written as a JSON
      // array on the token path; every other field stays scalar.
      if (!/field:\s*['"](targetFiles|requirementCoverage)['"]/.test(call)) {
        expect(call).not.toMatch(/value:\s*\[/);
      }
    }
  });

  it("states the ledger semantics, so ARCH knows late findings cannot block", () => {
    // Without this the prompt would mandate a call whose behaviour surprises the
    // caller: findings raised for the first time after round 1 come back deferred.
    expect(content).toMatch(/Round 1 freezes the ledger/);
    expect(content).toContain("deferred");
    expect(content).toMatch(/write NEITHER `arch_verdict` NOR `phase`/);
  });

  it("routes the narrative verdict into an ARCH Guidance body section", () => {
    expect(content).toContain("dendron_edit_note");
    expect(content).toContain("## ARCH Guidance");
    // dendron_edit_note is literal search/replace with no append mode and aborts
    // on search_not_found, so a replace-only instruction would silently lose the
    // verdict on a story's FIRST pass. Both branches must be specified.
    expect(content).toContain("search_not_found");
    expect(content).toMatch(/already contains `## ARCH Guidance`/);
    expect(content).toMatch(/does NOT contain `## ARCH Guidance`/);
    // Repeated ARCH passes must converge on exactly one section.
    expect(content).toMatch(/converge on exactly one/);
  });

  it("allows dendron_edit_note, which the narrative write requires", () => {
    const allowlist = content.slice(
      content.indexOf("Allowed:"),
      content.indexOf("NOT Allowed"),
    );
    expect(allowlist).toContain("dendron_edit_note");
    expect(allowlist).toContain("dendron_update_field");
    expect(allowlist).toContain("dendron_read_note");
    // The verdict write has no other path — without this the reworked prompt
    // mandates a call the allowlist forbids.
    expect(allowlist).toContain("rks_arch_verdict");
  });

  it("specifies approved return format with findings array", () => {
    expect(content).toContain("status: 'approved'");
    expect(content).toContain("findings");
  });

  it("specifies needs-revision return format with storyId/item/file/detail shape", () => {
    expect(content).toContain("needs-revision");
    expect(content).toContain("storyId");
    expect(content).toContain("item");
    expect(content).toContain("detail");
  });

  it("includes graceful degradation path for RAG unavailable", () => {
    expect(content).toContain("SKIPPED: RAG unavailable");
    expect(content).toContain("approved");
  });

  it("includes cross-story stale-snapshot hazard check", () => {
    // Was: `expect(content).toContain("stale-snapshot")` and nothing else. That could not
    // fail — the fix RETAINS the file-overlap sentence, so the assertion passed against the
    // defective prompt and would pass against the fixed one. A witness that cannot fail is
    // the defect class Item 11 exists to close, so it was living inside its own guard.
    // Retained sub-case: file overlap is still a real stale-snapshot hazard.
    expect(content).toContain("stale-snapshot");
    expect(content).toContain("target the same file");
    // Discriminating: the check is a numbered item and reaches disjoint pairs. Both absent
    // pre-fix, where the section read "**Cross-story check**" with no number and an
    // antecedent confined to stories targeting the same file.
    expect(content).toContain("Item 11 — Cross-story contradiction check");
    expect(content).toContain("share no target file");
  });
});

// backlog.fix.arch-verdict-enforces-plan-ready-create-gate: rks_arch_verdict refuses
// `approved` while plan_ready's create_target_no_authorable_block would block the story. The
// prompt must state that rule where ARCH reads it, and must not keep claiming the round cap or
// an empty findings array approves unconditionally.
describe("governor-arch.md guard review", () => {
  const guardStart = content.indexOf("__Guard review");
  const guardEnd = content.indexOf("__You may write NEITHER `arch_verdict` NOR `phase` yourself.__", guardStart);
  const guardPara = guardStart >= 0 && guardEnd > guardStart ? content.slice(guardStart, guardEnd) : "";

  it("tells ARCH to read and quote each guard file and to use cannot_tell when unsure", () => {
    expect(guardStart).toBeGreaterThan(-1);
    expect(guardEnd).toBeGreaterThan(guardStart);
    expect(guardPara).toContain("read the file as it is today");
    expect(guardPara).toContain("`guardReview` entry");
    expect(guardPara).toContain("whole lines");
    expect(guardPara).toContain("quoted from the file");
    expect(guardPara).toContain("Use `cannot_tell` when you are unsure.");
    expect(guardPara).toContain("Never copy `today` from the story: quote the file.");
  });

  it("says a guard story is not approved when research is unavailable", () => {
    const start = content.indexOf("\n## Graceful Degradation\n");
    const next = content.indexOf("\n## ", start + 1);
    expect(start).toBeGreaterThan(-1);
    expect(next).toBeGreaterThan(start);
    const gd = content.slice(start, next);
    expect(gd).toContain("A story that touches a guard is not approved on this path");
    expect(gd).toContain("returns `needs-revision`");
    expect(gd).toContain("Never write an entry for a guard file you could not read.");
  });

  it("the guard review is not a checklist item and the checklist stays at 11", () => {
    const items = content
      .split("\n")
      .map((l) => /^[ \t]*\*\*Item (\d+)/.exec(l))
      .filter(Boolean)
      .map((m) => Number(m[1]));
    expect(items).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
    const skill = fs.readFileSync(path.resolve(__dirname, "../../.claude/skills/arch/SKILL.md"), "utf8");
    expect(content.split("11-item mechanical checklist").length - 1).toBe(1);
    expect(skill.split("11-item mechanical checklist").length - 1).toBe(1);
    expect(guardPara.length).toBeGreaterThan(0);
    expect(guardPara.split("\n").filter((l) => /^\s*\*\*Item/.test(l))).toEqual([]);
    expect(guardPara).not.toContain("-item mechanical checklist");
  });
});

describe("governor-arch.md — plan-ready create gate", () => {
  /** Text from a level-2 heading to the next level-2 heading (or EOF). */
  function section(heading) {
    const start = content.indexOf(`\n## ${heading}\n`);
    expect(start, `missing ## ${heading}`).toBeGreaterThanOrEqual(0);
    const bodyStart = start + heading.length + 4;
    const next = content.indexOf("\n## ", bodyStart);
    return content.slice(bodyStart, next === -1 ? content.length : next);
  }

  it("the Rules section names rks_arch_verdict, gateIssues and the check, and states they are always blocking", () => {
    const rules = section("Rules");
    expect(rules).toContain("rks_arch_verdict");
    expect(rules).toContain("gateIssues");
    expect(rules).toContain("create_target_no_authorable_block");
    expect(rules).toMatch(/always blocking/i);
  });

  it("the round-cap paragraph (regardless of residue) names the gate exception", () => {
    const paragraphs = content.split(/\n\s*\n/);
    const capParas = paragraphs.filter((p) => p.includes("regardless of residue"));
    expect(capParas.length).toBeGreaterThan(0);
    for (const p of capParas) {
      expect(
        p.includes("create_target_no_authorable_block") || p.includes("gateIssues"),
      ).toBe(true);
    }
  });

  it("the Graceful Degradation section names gateIssues and states the story does not advance when the gate refuses", () => {
    const gd = section("Graceful Degradation");
    expect(gd).toContain("gateIssues");
    expect(gd).toMatch(/does not advance/i);
  });

  it("the Rules section names authored_blocks_overlap and the prompt gains no @@SEARCH literal", () => {
    const rules = section("Rules");
    const atSearch = "@@" + "SEARCH";
    expect(rules).toContain("authored_blocks_overlap");
    expect(content).not.toContain(atSearch);
    expect(content).not.toContain("no_search_pattern_for_modify");
  });

  it("the round-cap paragraph (regardless of residue) names authored_blocks_overlap and create_test_block_static_analysis as gate exceptions", () => {
    const capParas = content.split(/\n\s*\n/).filter((p) => p.includes("regardless of residue"));
    const incomplete = capParas.filter(
      (p) =>
        !p.includes("authored_blocks_overlap") ||
        !p.includes("create_test_block_static_analysis") ||
        !p.includes("create_target_no_authorable_block"),
    );
    expect(capParas.length).toBeGreaterThan(0);
    expect(incomplete).toEqual([]);
  });

  it("the Graceful Degradation section names authored_blocks_overlap and create_test_block_static_analysis as gate checks that keep the story from advancing", () => {
    const gd = section("Graceful Degradation");
    expect(gd).toContain("authored_blocks_overlap");
    expect(gd).toContain("create_test_block_static_analysis");
    expect(gd).toContain("create_target_no_authorable_block");
    expect(gd).toContain("gateIssues");
    expect(gd).toMatch(/does not advance/i);
  });

  it("still lists rks_plan_ready after the NOT Allowed (Build phase) heading", () => {
    const idx = content.indexOf("NOT Allowed (Build phase):");
    expect(idx).toBeGreaterThanOrEqual(0);
    expect(content.slice(idx)).toContain("rks_plan_ready");
  });

  // backlog.fix.identity-anchor-gate-verdicts-disagree: anchored_location_unedited is a gate check like the
  // others, named in the Rules section, the round-cap paragraph and Graceful Degradation.
  it("the Rules section names anchored_location_unedited as a gateIssues check", () => {
    const rules = section("Rules");
    const bullets = rules.split("\n- ").filter((b) => b.includes("anchored_location_unedited"));
    expect(bullets.length).toBeGreaterThan(0);
    expect(bullets.filter((b) => !b.includes("gateIssues") || !/always blocking/i.test(b))).toEqual([]);
  });

  it("the round-cap paragraph (regardless of residue) names anchored_location_unedited as a gate exception", () => {
    const capParas = content.split(/\n\s*\n/).filter((p) => p.includes("regardless of residue"));
    expect(capParas.length).toBeGreaterThan(0);
    expect(capParas.filter((p) => !p.includes("anchored_location_unedited") || !p.includes("create_target_no_authorable_block"))).toEqual([]);
  });

  it("the Graceful Degradation section names anchored_location_unedited as a gate check that keeps the story from advancing", () => {
    const gd = section("Graceful Degradation");
    expect(gd).toContain("anchored_location_unedited");
    expect(gd).toContain("gateIssues");
    expect(gd).toMatch(/does not advance/i);
  });
});
