/**
 * Witness for backlog.fix.po-return-routing-in-decompose-route (AC2, AC3).
 *
 * Derived from the AC2/AC3 blocks QA authored for the split original
 * backlog.fix.decompose-return-contract-gaps. QA final form: one test per skill
 * file (no assertion depends on iterating a file list), plus the Solution 3
 * shell-name guard on the arch skill. QA re-derivation (post-C1, @dc9206e68):
 * the PO-returns-needs-user and no-/qa predicates are tightened so that the
 * Build decompose parent bullet ("do not wait ... /qa", "launch PO ... `needs-user`")
 * cannot satisfy them, and a Solution 2a witness pins the po hand-off lines.
 */
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");

// Text from the line equal to `heading` up to the next line starting with "## " (null when absent).
function section(src, heading) {
  const lines = src.split("\n");
  const start = lines.findIndex((l) => l.trim() === heading);
  if (start === -1) return null;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (lines[i].startsWith("## ")) {
      end = i;
      break;
    }
  }
  return lines.slice(start, end).join("\n");
}

// A line naming the launched PO returning `needs-user` (e.g. "the launched PO returns `needs-user`").
const PO_RETURNS_NEEDS_USER = /\bPO\b[^.\n]*\breturns\s+`needs-user`/;
// An explicit no-/qa-launch clause: "no `/qa`" (also "launching no `/qa`") or "not/never launch ... /qa".
const NO_QA_LAUNCH = /\bno `?\/qa\b|\b(?:not|never) launch[^.\n]*\/qa\b/i;

// The line of `rel`'s "## On Return" section that routes a PO `needs-user` return to the
// scope table and a wait with no /qa launch (undefined when the section has no such line).
function poNeedsUserLine(rel) {
  const sec = section(read(rel), "## On Return");
  expect(sec, `${rel} has no "## On Return" section`).not.toBeNull();
  return sec
    .split("\n")
    .find((l) => PO_RETURNS_NEEDS_USER.test(l) && /scope table/i.test(l) && /\bwait/i.test(l) && NO_QA_LAUNCH.test(l));
}

describe("PO needs-user inside the decompose route (AC2)", () => {
  it("build SKILL.md On Return routes a PO needs-user return to the scope table and a wait with no /qa launch", () => {
    expect(poNeedsUserLine(".claude/skills/build/SKILL.md")).toBeDefined();
  });

  it("pipeline SKILL.md On Return routes a PO needs-user return to the scope table and a wait with no /qa launch", () => {
    expect(poNeedsUserLine(".claude/skills/pipeline/SKILL.md")).toBeDefined();
  });

  it("arch SKILL.md On Return routes a PO needs-user return to the scope table and a wait with no /qa launch", () => {
    expect(poNeedsUserLine(".claude/skills/arch/SKILL.md")).toBeDefined();
  });

  it("pipeline Step 1 On return line names needs-user", () => {
    const line = read(".claude/skills/pipeline/SKILL.md")
      .split("\n")
      .find((l) => l.startsWith("On return:"));
    expect(line).toBeDefined();
    expect(line).toMatch(/`needs-user`/);
  });
});

describe("PO skill return routing (AC3)", () => {
  const po = () => read(".claude/skills/po/SKILL.md").split("\n");

  it("po SKILL.md routes needs-user to the scope table and a wait with no /qa launch", () => {
    const line = po().find((l) => l.includes("`needs-user`") && /scope table/i.test(l));
    expect(line).toBeDefined();
    expect(line).toMatch(/\bwait/i);
    expect(line).toMatch(NO_QA_LAUNCH);
  });

  it("po SKILL.md routes review to /qa after user confirmation and names the scope-preserving split exception", () => {
    const lines = po();
    const review = lines.find((l) => l.includes("`review`") && l.includes("/qa"));
    expect(review).toBeDefined();
    expect(review).toMatch(/confirm/i);
    expect(lines.some((l) => /scope-preserving/i.test(l) && l.includes("/qa"))).toBe(true);
  });

  it("po SKILL.md hands off to QA only on a review return", () => {
    const lines = po();
    const handOff = lines.find((l) => l.includes("**Hand off**"));
    const next = lines.find((l) => l.includes("**Next Governor**"));
    expect(handOff).toBeDefined();
    expect(handOff).toContain("`review`");
    expect(next).toBeDefined();
    expect(next).toContain("`review`");
    const qaLines = lines.filter((l) => /\bQA\b|\/qa\b/.test(l));
    expect(qaLines.length).toBeGreaterThanOrEqual(3);
    expect(qaLines.filter((l) => !l.includes("`review`") && !NO_QA_LAUNCH.test(l))).toEqual([]);
  });
});

describe("Shell-only names (Solution 3)", () => {
  it("arch SKILL.md contains no routekit-shell project name", () => {
    expect(read(".claude/skills/arch/SKILL.md")).not.toContain("routekit-shell");
  });
});
