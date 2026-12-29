/**
 * Witness for backlog.fix.dispatcher-holds-arch-skipped-approval (AC1-AC3).
 *
 * An ARCH stories[] entry carrying `skipped` (research unavailable) was never reviewed, so
 * no Dispatcher route may send it to Build. Files are named by literal path. Each section is
 * bounded by durable markers, the new statement is located by a durable token, and each
 * property is one explicit expect: no assertion runs inside a loop over files.
 */
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");

/** Text from startMarker up to the next endMarker after it (or end of file); "" when absent. */
function between(src, startMarker, endMarker) {
  const start = src.indexOf(startMarker);
  if (start === -1) return "";
  const end = src.indexOf(endMarker, start + startMarker.length);
  return src.slice(start, end === -1 ? undefined : end);
}

/** First line of text containing needle; "" when none, so every toMatch below fails closed. */
const firstLine = (text, needle) => text.split("\n").find((l) => l.includes(needle)) || "";

const SKIPPED = "`skipped`";
const NO_BUILD = /(launch(es)? no|(does not|do not|never|not) (launch|proceed))[^.;]*(\/build|Build|step 4)/i;
const RESEARCH_UNAVAILABLE = /research[^.;]*unavailable/i;
const WAITS_FOR_USER = /wait[^.;]*user/i;
const NO_AUTO_RERUN = /(not|never)[^.;]*(re-?run[^.;]*automatic|automatic[^.;]*re-?run)/i;

const CLAUDE_RETURN = between(read("CLAUDE.md"), "\n## On Governor return", "\n## ");
const ARCH_RETURN = between(read(".claude/skills/arch/SKILL.md"), "\n## On Return", "\n## ");
const PIPELINE_RETURN = between(read(".claude/skills/pipeline/SKILL.md"), "\n## On Return", "\n## ");
const BUILD = read(".claude/skills/build/SKILL.md");
const BUILD_STEP1 = between(BUILD, "1. Check the story phase", "2. QA Governor");
const BUILD_STEP3 = between(BUILD, "3. ARCH Governor", "4. Build Governor");

describe("CLAUDE.md On Governor return holds an ARCH entry carrying skipped", () => {
  const line = firstLine(CLAUDE_RETURN, SKIPPED);

  it("names an ARCH stories[] entry carrying skipped as not reviewed", () => {
    expect(line).toMatch(/ARCH/);
    expect(line).toMatch(/stories\[\]/);
    expect(line).toMatch(/not reviewed/i);
  });

  it("launches no /build for it even when its status is approved", () => {
    expect(line).toMatch(/`approved`/);
    expect(line).toMatch(NO_BUILD);
  });

  it("tells the user research was unavailable and waits for user direction", () => {
    expect(line).toMatch(RESEARCH_UNAVAILABLE);
    expect(line).toMatch(WAITS_FOR_USER);
  });

  it("does not re-run ARCH automatically", () => {
    expect(line).toMatch(NO_AUTO_RERUN);
  });

  it("keeps the needs-revision route for a needs-revision entry carrying skipped", () => {
    expect(line).toMatch(/`needs-revision`/);
  });

  it("is its own line after the approved entry, which carries no skipped text", () => {
    const approvedLine = firstLine(CLAUDE_RETURN, "entry is `approved`**");
    expect(approvedLine).not.toBe("");
    expect(approvedLine).not.toContain(SKIPPED);
    expect(CLAUDE_RETURN.indexOf(line)).toBeGreaterThan(CLAUDE_RETURN.indexOf(approvedLine));
  });
});

describe("the skills route an ARCH entry carrying skipped the same way", () => {
  it("arch SKILL.md On Return: not reviewed, no /build even when approved, user told research was unavailable, waits, no automatic re-run", () => {
    const line = firstLine(ARCH_RETURN, SKIPPED);
    expect(line).toMatch(/not reviewed/i);
    expect(line).toMatch(/`approved`/);
    expect(line).toMatch(NO_BUILD);
    expect(line).toMatch(RESEARCH_UNAVAILABLE);
    expect(line).toMatch(WAITS_FOR_USER);
    expect(line).toMatch(NO_AUTO_RERUN);
  });

  it("pipeline SKILL.md On Return: not reviewed, no Build even when approved, user told research was unavailable, waits, no automatic re-run", () => {
    const line = firstLine(PIPELINE_RETURN, SKIPPED);
    expect(line).toMatch(/not reviewed/i);
    expect(line).toMatch(/`approved`/);
    expect(line).toMatch(NO_BUILD);
    expect(line).toMatch(RESEARCH_UNAVAILABLE);
    expect(line).toMatch(WAITS_FOR_USER);
    expect(line).toMatch(NO_AUTO_RERUN);
  });

  it("build SKILL.md step 3: not reviewed, no step 4 even when approved, user told research was unavailable, waits, no automatic re-run", () => {
    const line = firstLine(BUILD_STEP3, SKIPPED);
    expect(line).toMatch(/not reviewed/i);
    expect(line).toMatch(/`approved`/);
    expect(line).toMatch(NO_BUILD);
    expect(line).toMatch(RESEARCH_UNAVAILABLE);
    expect(line).toMatch(WAITS_FOR_USER);
    expect(line).toMatch(NO_AUTO_RERUN);
  });
});

describe("build SKILL.md step 1 does not build an arch-approved story whose ARCH review was skipped", () => {
  const line = firstLine(BUILD_STEP1, "SKIPPED: RAG unavailable");

  it("an arch-approved story whose ARCH Guidance is SKIPPED: RAG unavailable is not built; the user is told and the Dispatcher waits", () => {
    expect(line).toMatch(/arch-approved/);
    expect(line).toMatch(/ARCH Guidance/);
    expect(line).toMatch(/not reviewed/i);
    expect(line).toMatch(NO_BUILD);
    expect(line).toMatch(WAITS_FOR_USER);
  });

  it("the new statement is its own line and the existing arch-approved line keeps its text", () => {
    expect(line).not.toBe("");
    expect(line).not.toContain("phase is `arch-approved`");
    expect(line).not.toMatch(/ARCH \(/);
    expect(BUILD_STEP1).toContain("   - If phase is `arch-approved`: Build (step 4) directly.");
  });
});
