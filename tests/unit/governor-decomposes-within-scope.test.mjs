import { describe, it, expect } from "vitest";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "../..");
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");

// The three prompts that may propose a split. QA proposes none (amended 2026-12-05).
const PROMPTS = [
  ".rks/prompts/governor-po.md",
  ".rks/prompts/governor-arch.md",
  ".rks/prompts/governor-build.md",
];
const QA_PROMPT = ".rks/prompts/governor-qa.md";

// Text from a line equal to `heading` up to the next line starting with "## ".
function section(src, heading) {
  const lines = src.split("\n");
  const start = lines.findIndex((l) => l.trim() === heading);
  if (start === -1) return null;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (lines[i].startsWith("## ")) { end = i; break; }
  }
  return lines.slice(start, end).join("\n").trimEnd();
}

// Item 9 of governor-arch.md: from the "**Item 9 —" line up to the "**Item 10" line.
function item9Of(src) {
  const lines = src.split("\n");
  const start = lines.findIndex((l) => l.trim().startsWith("**Item 9 —"));
  if (start === -1) return null;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (lines[i].trim().startsWith("**Item 10")) { end = i; break; }
  }
  return lines.slice(start, end).join("\n");
}

const DECOMPOSE = /status: ['"]?decompose\b/;
const NEEDS_USER = /status: ['"]?needs-user\b/;

// Blank-line separated paragraphs of `src` that match `re`.
const paragraphsWith = (src, re) => src.split(/\n\s*\n/).filter((p) => re.test(p));
// YAML frontmatter body of a markdown file ("" when absent).
const frontmatterOf = (src) => (src.match(/^---\n([\s\S]*?)\n---/) || [null, ""])[1];

describe("Split Scope Test shared by the three splitting governor prompts", () => {
  it("each prompt has an identical Split Scope Test section", () => {
    const sections = PROMPTS.map((p) => section(read(p), "## Split Scope Test"));
    expect(PROMPTS.filter((p, i) => sections[i] === null)).toEqual([]);
    expect(new Set(sections).size).toBe(1);
    expect(section(read(QA_PROMPT), "## Split Scope Test")).toBeNull();
  });

  it("the section states the three conditions and the added and dropped lists", () => {
    const s = section(read(PROMPTS[0]), "## Split Scope Test");
    expect(s).toMatch(/exactly one child/i);
    expect(s).toMatch(/word for word/i);
    expect(s).toMatch(/no child (adds|has)/i);
    expect(s).toMatch(/targetFiles/);
    expect(s).toMatch(/added/i);
    expect(s).toMatch(/dropped/i);
  });

  it("the section records a duplicated criterion and passes only when all three conditions hold and both lists are empty", () => {
    const s = section(read(PROMPTS[0]), "## Split Scope Test");
    expect(s).toMatch(/more than one child \(a duplicate\)/i);
    expect(s).toMatch(/added list records[^\n]*more than one child/i);
    expect(s).toMatch(/passes only when all three conditions hold and both lists are empty/i);
    expect(s).not.toMatch(/Empty added and dropped lists mean the test passed/i);
  });

  it("each prompt retires the original only through an allowed phase move and reports a draft original", () => {
    const missingMove = PROMPTS.filter((p) => !/allowed phase move/i.test(read(p)));
    const missingDraft = PROMPTS.filter((p) => !/draft[`'"]? original/i.test(read(p)));
    expect(missingMove).toEqual([]);
    expect(missingDraft).toEqual([]);
  });
});

describe("Governor split returns", () => {
  it("governor-po.md puts the scope table in the review report and returns needs-user without creating children", () => {
    const src = read(".rks/prompts/governor-po.md");
    expect(src).toMatch(/scope table/i);
    expect(src).toMatch(NEEDS_USER);
    expect(src).toMatch(/needs-user[^\n]*creat|creat[^\n]*needs-user/i);
  });

  it("governor-build.md still never splits a story and returns decompose or needs-user with the scope table", () => {
    const src = read(".rks/prompts/governor-build.md");
    expect(src).toContain("Build never splits a story");
    expect(src).toMatch(DECOMPOSE);
    expect(src).toMatch(NEEDS_USER);
    expect(src).toMatch(/scope table/i);
    expect(src).toMatch(/decompose[^\n]*story_amendment_required|story_amendment_required[^\n]*decompose/);
    expect(src).toMatch(/\brare/i);
    const item9 = paragraphsWith(src, /Item 9/);
    expect(item9.length).toBeGreaterThan(0);
    expect(item9.filter((p) => !p.includes("governor-arch.md"))).toEqual([]);
  });

  it("governor-qa.md carries the two-axis rule, proposes no split and records a second concern for ARCH Item 9", () => {
    const src = read(QA_PROMPT);
    expect(src).toMatch(/value coherence/i);
    expect(src).toMatch(/plan tractability/i);
    expect(src).toMatch(/never proposes a split/i);
    expect(src).not.toMatch(DECOMPOSE);
    expect(src).not.toMatch(NEEDS_USER);
    const item9 = paragraphsWith(src, /Item 9/);
    expect(item9.length).toBeGreaterThan(0);
    expect(item9.filter((p) => !p.includes("governor-arch.md"))).toEqual([]);
    expect(item9.join("\n")).toMatch(/second concern/i);
    expect(item9.join("\n")).toMatch(/review/);
  });

  it("governor-arch.md Rules define a per-story return with an aggregate top-level status", () => {
    const rules = section(read(".rks/prompts/governor-arch.md"), "## Rules");
    expect(rules).not.toBeNull();
    expect(rules).toMatch(/stories/);
    expect(rules).toMatch(/storyId/);
    expect(rules).toMatch(/split/);
    expect(rules).toMatch(/only blocking finding/i);
    expect(rules).toMatch(/rks_arch_verdict[^\n]*needs-revision/);
    const aggregate = rules.split("\n").find((l) => /aggregate/i.test(l));
    expect(aggregate).toBeDefined();
    expect(aggregate).toMatch(/needs-revision[\s\S]*needs-user[\s\S]*decompose[\s\S]*approved/);
  });

  it("governor-arch.md Rules limit decompose and needs-user to a story whose only blocking finding is the bundling finding", () => {
    const rules = section(read(".rks/prompts/governor-arch.md"), "## Rules");
    const entry = (status) => rules.split("\n").find((l) => l.trim().startsWith(`- \`${status}\``));
    expect(entry("decompose")).toMatch(/only blocking finding/i);
    expect(entry("needs-user")).toMatch(/only blocking finding/i);
    expect(entry("needs-revision")).toMatch(/any other blocking finding[^\n]*passes or fails the scope test/i);
    const item9 = item9Of(read(".rks/prompts/governor-arch.md"));
    expect(item9).toMatch(/needs-user[^\n]*only blocking finding/i);
    expect(item9).toMatch(/any other blocking finding[^\n]*needs-revision/i);
  });

  it("every governor-arch.md return shape in Rules carries stories", () => {
    const rules = section(read(".rks/prompts/governor-arch.md"), "## Rules");
    const shapes = rules.split("\n").filter((l) => /→ Return \{ status/.test(l) && !/status: 'failed'/.test(l));
    expect(shapes.length).toBeGreaterThanOrEqual(3);
    expect(shapes.filter((l) => !/\bstories\b/.test(l))).toEqual([]);
  });

  it("governor-arch.md Item 9 and governor-build.md tie decompose to an independent concern and never to size", () => {
    const ties = /decompose[^\n]*independent[- ]concern|independent[- ]concern[^\n]*decompose/i;
    const item9 = item9Of(read(".rks/prompts/governor-arch.md"));
    expect(item9).not.toBeNull();
    expect(item9).toMatch(ties);
    expect(item9).toMatch(/too large for one build/i);
    const build = read(".rks/prompts/governor-build.md");
    expect(build).toMatch(ties);
    expect(build).toMatch(/per-concern grouping/i);
    expect(build).toMatch(/too large for one build/i);
    expect(build).toMatch(/target-file count/i);
    expect(build).toMatch(/acceptance-criteria count/i);
    expect(build).toMatch(/diff size/i);
  });
});

describe("Dispatcher handling of decompose and needs-user", () => {
  it("CLAUDE.md On Governor return has decompose and needs-user entries", () => {
    const s = section(read("CLAUDE.md"), "## On Governor return");
    expect(s).not.toBeNull();
    expect(s).toMatch(/`decompose`/);
    expect(s).toMatch(/`needs-user`/);
    expect(s).toMatch(/added/i);
    expect(s).toMatch(/dropped/i);
    expect(s).toMatch(/do not wait|without waiting|no user wait/i);
  });

  it("CLAUDE.md On Governor return and qa SKILL.md treat a QA split-like return as a QA defect, never a route to PO", () => {
    const s = section(read("CLAUDE.md"), "## On Governor return");
    expect(s).not.toBeNull();
    const line = s.split("\n").find((l) => /QA defect/i.test(l));
    expect(line).toBeDefined();
    expect(line).toMatch(/`passed`/);
    expect(line).toMatch(/`failed`/);
    expect(line).toMatch(/`review`/);
    expect(line).toMatch(/`decompose`/);
    // D7 destination (backlog.feat.governor-transition-schema): re-run QA once, then wait for the user.
    expect(line).toMatch(/re-?run/i);
    expect(line).toMatch(/\bonce\b/i);
    expect(line).toMatch(/wait[s]? for the user/i);
    expect(line).toMatch(/(never|not)[^.;]*\bPO\b/i);
    expect(line).toMatch(/[Oo]nly[^.;]*ARCH[^.;]*Build[^.;]*`decompose`/);
    expect(line).not.toContain("/arch");
    const qa = read(".claude/skills/qa/SKILL.md");
    const onReturn = qa.slice(qa.indexOf("## On Return"));
    const qaLine = onReturn.split("\n").find((l) => /QA defect/i.test(l));
    expect(qaLine).toBeDefined();
    expect(qaLine).toMatch(/`passed`/);
    expect(qaLine).toMatch(/`failed`/);
    expect(qaLine).toMatch(/`review`/);
    expect(qaLine).toMatch(/re-?run/i);
    expect(qaLine).toMatch(/wait[s]? for the user/i);
    expect(qaLine).toMatch(/(never|not)[^.;]*\bPO\b/i);
    expect(qaLine).not.toContain("/arch");
  });

  it("arch, build and pipeline SKILL.md have matching decompose and needs-user handling", () => {
    const files = [".claude/skills/arch/SKILL.md", ".claude/skills/build/SKILL.md", ".claude/skills/pipeline/SKILL.md"];
    const lacking = (re) => files.filter((f) => !re.test(read(f)));
    expect(lacking(/`decompose`/)).toEqual([]);
    expect(lacking(/`needs-user`/)).toEqual([]);
    expect(lacking(/added/i)).toEqual([]);
    expect(lacking(/dropped/i)).toEqual([]);
    expect(lacking(/do not wait|without waiting|no user wait/i)).toEqual([]);
  });

  it("CLAUDE.md and the arch, build and pipeline skills route each story by its own stories[] entry", () => {
    const texts = {
      "CLAUDE.md": section(read("CLAUDE.md"), "## On Governor return") || "",
      ".claude/skills/arch/SKILL.md": read(".claude/skills/arch/SKILL.md"),
      ".claude/skills/build/SKILL.md": read(".claude/skills/build/SKILL.md"),
      ".claude/skills/pipeline/SKILL.md": read(".claude/skills/pipeline/SKILL.md"),
    };
    const lacking = (re) => Object.keys(texts).filter((k) => !re.test(texts[k]));
    expect(lacking(/stories\[\]/)).toEqual([]);
    expect(lacking(/never by the aggregate/i)).toEqual([]);
    expect(lacking(/dependsOn[^\n]*wait/)).toEqual([]);
  });

  it("arch SKILL.md frontmatter description names the per-story returns", () => {
    const fm = frontmatterOf(read(".claude/skills/arch/SKILL.md"));
    expect(fm).not.toContain("Returns approved (proceed to Build) or needs-revision (surface findings, hold Build).");
    expect(fm).toMatch(/decompose/);
    expect(fm).toMatch(/needs-user/);
    expect(fm).toMatch(/per[- ]story|each story/i);
  });
});
