/**
 * Witness for backlog.fix.dispatcher-acts-on-in-scope-governor-returns.
 *
 * Each assertion reads one bullet of the CLAUDE.md "On Governor return" section, located by
 * its durable bold label, and checks durable phrases on that single line. A missing bullet
 * yields "", so every toMatch fails closed. The second describe applies the same approach to
 * the Dispatcher skills (arch, pipeline, build, memory SKILL.md) that restate these routes.
 */
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const CLAUDE = fs.readFileSync(path.join(ROOT, "CLAUDE.md"), "utf8");

/** Text from startMarker up to the next endMarker after it (or end of file); "" when absent. */
function between(src, startMarker, endMarker) {
  const start = src.indexOf(startMarker);
  if (start === -1) return "";
  const end = src.indexOf(endMarker, start + startMarker.length);
  return src.slice(start, end === -1 ? undefined : end);
}

const SECTION = between(CLAUDE, "\n## On Governor return", "\n## ");
const bullet = (needle) => SECTION.split("\n").find((l) => l.startsWith("- ") && l.includes(needle)) || "";

const NEEDS_REVISION = bullet("entry is `needs-revision`**");
const COMPLETE = bullet("**Build Governor returns `complete`**");
const TESTS_FAILED = bullet("with `testsFailed: true`**");
const ANY_FAILED = bullet("**Any Governor returns `failed`**");
const INTERJECTION = bullet("while a story is mid-chain**");
const SPLITTING = bullet("queue order are not user questions");
const BUILD_APPROVAL = bullet("**Build approval.**");

describe("CLAUDE.md On Governor return acts on in-scope Governor returns", () => {
  it("ARCH needs-revision routes a goal-preserving revision back through PO with ARCH findings quoted, then QA and ARCH, without asking, and still forbids Build", () => {
    expect(NEEDS_REVISION).not.toBe("");
    expect(NEEDS_REVISION).toMatch(/Do NOT launch Build for it/);
    expect(NEEDS_REVISION).toMatch(/split or merge/);
    expect(NEEDS_REVISION).toMatch(/back through PO/);
    expect(NEEDS_REVISION).toMatch(/findings quoted/);
    expect(NEEDS_REVISION).toMatch(/then QA and ARCH, without asking/);
  });

  it("ARCH needs-revision waits for user direction only on a product or policy decision", () => {
    expect(NEEDS_REVISION).toMatch(/wait for user direction only when[^.]*product or policy decision/i);
    expect(NEEDS_REVISION).not.toContain("Surface all of its findings to the user with specific file/line details. Wait for user direction.");
  });

  it("Build complete still relays every reviewFindings entry with severity, file, message and suggestion", () => {
    expect(COMPLETE).not.toBe("");
    expect(COMPLETE).toContain("relay every entry of `reviewFindings`");
    expect(COMPLETE).toContain("severity");
    expect(COMPLETE).toContain("file");
    expect(COMPLETE).toContain("message");
    expect(COMPLETE).toContain("suggestion");
  });

  it("Build complete triages findings: prioritized ones are pipelined, ones that can wait are backlogged, valueless ones are dropped", () => {
    expect(COMPLETE).toMatch(/pipeline each finding that should be prioritized/);
    expect(COMPLETE).toMatch(/each finding that can wait to the backlog/);
    expect(COMPLETE).toMatch(/drop each finding that is truly not valuable/);
  });

  it("Build complete files a prioritized finding through PO, QA and ARCH without asking and defers the build decision to the build-approval rule", () => {
    expect(COMPLETE).toMatch(/through PO, then QA and ARCH, without asking/);
    expect(COMPLETE).toMatch(/build-approval rule/);
  });

  it("Build complete asks which findings to act on only for a product or policy decision or a permission-classifier block", () => {
    expect(COMPLETE).toMatch(/which findings to act on only when[^.]*product or policy decision/);
    expect(COMPLETE).toMatch(/permission classifier/);
    expect(COMPLETE).not.toContain("and ask the user which of them to act on");
  });

  it("Build failed with testsFailed takes a clear in-scope recommended fix without an option menu when the user asked for the build", () => {
    expect(TESTS_FAILED).not.toBe("");
    expect(TESTS_FAILED).toMatch(/user asked for this story to be built/);
    expect(TESTS_FAILED).toMatch(/clear in-scope fix/);
    expect(TESTS_FAILED).toMatch(/without presenting an option menu/);
  });

  it("Build failed with testsFailed waits only when no clear in-scope fix exists or the fix needs human sign-off", () => {
    expect(TESTS_FAILED).toMatch(/Wait for user direction only when no clear in-scope fix exists/);
    expect(TESTS_FAILED).toMatch(/human sign-off/);
    expect(TESTS_FAILED).toMatch(/enforcement_modification/);
    expect(TESTS_FAILED).not.toContain("Wait for user direction. Do NOT auto-retry at Dispatcher level.");
  });

  it("Build failed with testsFailed keeps the ban on re-creating the work under a new story name", () => {
    expect(TESTS_FAILED).toContain("Do NOT create a new story, rename the story, or launch a PO Governor to re-create the same work under a different name.");
  });

  it("any Governor failed takes a clear in-scope fix and reports afterward, otherwise waits, and keeps the replacement-story ban", () => {
    expect(ANY_FAILED).not.toBe("");
    expect(ANY_FAILED).toContain("Do NOT auto-create replacement stories");
    expect(ANY_FAILED).toMatch(/clear in-scope fix[^.]*take it and report afterward/);
    expect(ANY_FAILED).toMatch(/otherwise wait for user direction/);
    expect(ANY_FAILED).not.toContain("Do NOT auto-create replacement stories — wait for user direction.");
  });

  it("a mid-chain scope idea is filed through PO as a new backlog story while the in-flight story continues unchanged", () => {
    expect(INTERJECTION).not.toBe("");
    expect(INTERJECTION).toMatch(/through PO as a new backlog story/);
    expect(INTERJECTION).toMatch(/continues unchanged/);
    expect(INTERJECTION).toMatch(/pipelined after it/);
  });

  it("a mid-chain scope idea amends the in-flight story only on an explicit now and is asked in one line when unclear", () => {
    expect(INTERJECTION).toMatch(/only when the user explicitly says[^.]*now/);
    expect(INTERJECTION).toMatch(/ask in one line/);
  });

  it("splitting, merging and queue order are decided by PO, ARCH and the Dispatcher, not asked of the user", () => {
    expect(SPLITTING).not.toBe("");
    expect(SPLITTING).toMatch(/Splitting, merging and queue order are not user questions/);
    expect(SPLITTING).toMatch(/PO splits stories/);
    expect(SPLITTING).toMatch(/ARCH advises a split/);
    expect(SPLITTING).toMatch(/Order queued work yourself within the Singleton Rule/);
    expect(SPLITTING).toMatch(/tell the user what is running/);
  });

  it("build approval builds user-requested work, scope-preserving decompose children and in-scope hardening follow-ups without asking once ARCH approves", () => {
    expect(BUILD_APPROVAL).not.toBe("");
    expect(BUILD_APPROVAL).toMatch(/Once ARCH approves it, a story goes to `\/build` without asking/);
    expect(BUILD_APPROVAL).toMatch(/work the user asked to have built, with its amendments, re-ARCH and rebuilds/);
    expect(BUILD_APPROVAL).toMatch(/`decompose` split whose scope table shows nothing added and nothing dropped/);
    expect(BUILD_APPROVAL).toMatch(/hardens the originating story within its scope/);
    expect(BUILD_APPROVAL).toMatch(/missed edge case, a failure path or a test gap/);
  });

  it("build approval routes any other new story through PO, QA and ARCH and asks once, in one line, before Build", () => {
    expect(BUILD_APPROVAL).toMatch(/Any other new story[^.]*adds new behaviour or reaches into another area/);
    expect(BUILD_APPROVAL).toMatch(/goes through PO, QA and ARCH without asking/);
    expect(BUILD_APPROVAL).toMatch(/ask once, in one line, before building it/);
  });

  it("build approval does not waive diff review of CLAUDE.md, hooks, .claude/ or .rks/prompts/", () => {
    expect(BUILD_APPROVAL).toMatch(/does not waive diff review/);
    expect(BUILD_APPROVAL).toContain("`CLAUDE.md`");
    expect(BUILD_APPROVAL).toContain("a hook");
    expect(BUILD_APPROVAL).toContain("`.claude/`");
    expect(BUILD_APPROVAL).toContain("`.rks/prompts/`");
    expect(BUILD_APPROVAL).toContain("\"ship it\"");
  });

  it("build approval treats a follow-up whose fit within the originating story's scope is doubtful as any other new story", () => {
    expect(BUILD_APPROVAL).not.toBe("");
    expect(BUILD_APPROVAL).toMatch(/When it is doubtful whether a follow-up stays within the originating story's scope, it is not in this category: treat it as any other new story\./);
  });

  it("build approval places the scope-doubt tiebreaker after the hardening category and before the any-other-new-story routing", () => {
    expect(BUILD_APPROVAL).not.toBe("");
    expect(BUILD_APPROVAL).toMatch(/a test gap in the function that story shipped\)\. When it is doubtful whether a follow-up stays within the originating story's scope, it is not in this category: treat it as any other new story\. Any other new story, including a finding/);
  });

  it("only the build approval bullet in On Governor return carries the scope-doubt tiebreaker", () => {
    const hits = SECTION.split("\n").filter((l) => l.includes("doubtful whether a follow-up stays within"));
    expect(hits).toHaveLength(1);
    expect(hits[0]).toBe(BUILD_APPROVAL);
  });
});

const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");
const ARCH_SKILL = read(".claude/skills/arch/SKILL.md");
const PIPELINE_SKILL = read(".claude/skills/pipeline/SKILL.md");
const BUILD_SKILL = read(".claude/skills/build/SKILL.md");
const MEMORY_SKILL = read(".claude/skills/memory/SKILL.md");

/** The list item whose first line contains needle, joined with its more-indented continuation lines; "" when absent. */
function item(src, needle) {
  const lines = src.split("\n");
  const i = lines.findIndex((l) => /^\s*- /.test(l) && l.includes(needle));
  if (i === -1) return "";
  const indent = lines[i].match(/^\s*/)[0].length;
  const out = [lines[i]];
  for (let j = i + 1; j < lines.length; j++) {
    const l = lines[j];
    if (l.trim() === "" || /^\s*- /.test(l) || l.startsWith("#")) break;
    if (l.match(/^\s*/)[0].length <= indent) break;
    out.push(l.trim());
  }
  return out.join(" ");
}

const BACK_THROUGH_PO = /back through[^.]*\bPO\b[^.]*findings quoted[^.]*without asking/;
const WAITS_ONLY_ON_POLICY = /waits? for user direction only when[^.]*product or policy decision/i;

const ARCH_NEEDS_REVISION = item(ARCH_SKILL, "**`needs-revision`** (a story's");
const PIPELINE_NEEDS_REVISION = item(PIPELINE_SKILL, "entry is `needs-revision`:");
const BUILD_NEEDS_REVISION = item(BUILD_SKILL, "- `needs-revision`:");
const BUILD_TESTS_FAILED = item(BUILD_SKILL, "- `failed` with testsFailed");
const BUILD_FAILED = item(BUILD_SKILL, "- `failed`: Report error");
const DECOMPOSE_SUB = {
  "CLAUDE.md": item(CLAUDE, "- Build `decompose` only"),
  ".claude/skills/pipeline/SKILL.md": item(PIPELINE_SKILL, "- Build `decompose` only"),
  ".claude/skills/build/SKILL.md": item(BUILD_SKILL, "- Build `decompose` only"),
};

describe("Dispatcher skills mirror the CLAUDE.md On Governor return rule", () => {
  it("arch SKILL.md needs-revision routes a goal-preserving revision back through PO, QA and ARCH without asking and waits only on a product or policy decision", () => {
    expect(ARCH_NEEDS_REVISION).not.toBe("");
    expect(ARCH_NEEDS_REVISION).toMatch(/Do NOT launch Build for it until ARCH clears it/);
    expect(ARCH_NEEDS_REVISION).toMatch(/split or merge/);
    expect(ARCH_NEEDS_REVISION).toMatch(BACK_THROUGH_PO);
    expect(ARCH_NEEDS_REVISION).toMatch(/then QA and ARCH, without asking/);
    expect(ARCH_NEEDS_REVISION).toMatch(WAITS_ONLY_ON_POLICY);
    expect(ARCH_NEEDS_REVISION).not.toContain("waits for user direction before proceeding to Build");
  });

  it("pipeline SKILL.md needs-revision routes a goal-preserving revision back through PO, QA and ARCH without asking and keeps file/line, wait for user direction and the Build gate", () => {
    expect(PIPELINE_NEEDS_REVISION).not.toBe("");
    expect(PIPELINE_NEEDS_REVISION).toMatch(/split or merge/);
    expect(PIPELINE_NEEDS_REVISION).toMatch(BACK_THROUGH_PO);
    expect(PIPELINE_NEEDS_REVISION).toMatch(/\bQA\b[^.]*\bARCH\b[^.]*without asking/);
    expect(PIPELINE_NEEDS_REVISION).toMatch(/file\/line/);
    expect(PIPELINE_NEEDS_REVISION).toMatch(WAITS_ONLY_ON_POLICY);
    expect(PIPELINE_NEEDS_REVISION).toMatch(/Build is never launched before ARCH returns `approved` for that story/);
    expect(PIPELINE_NEEDS_REVISION).not.toContain("STOP for that story");
  });

  it("build SKILL.md step 3 needs-revision routes a goal-preserving revision back through /po, /qa and /arch without asking and still forbids Build", () => {
    expect(BUILD_NEEDS_REVISION).not.toBe("");
    expect(BUILD_NEEDS_REVISION).toMatch(/Do NOT launch Build/);
    expect(BUILD_NEEDS_REVISION).toMatch(/split or merge/);
    expect(BUILD_NEEDS_REVISION).toMatch(BACK_THROUGH_PO);
    expect(BUILD_NEEDS_REVISION).toMatch(/`\/qa` and `\/arch`, without asking/);
    expect(BUILD_NEEDS_REVISION).toMatch(WAITS_ONLY_ON_POLICY);
    expect(BUILD_NEEDS_REVISION).not.toContain("STOP. Surface every finding");
  });

  it("build SKILL.md On Return testsFailed takes a clear in-scope fix without an option menu and waits only when no clear fix exists or sign-off is needed", () => {
    expect(BUILD_TESTS_FAILED).not.toBe("");
    expect(BUILD_TESTS_FAILED).toMatch(/user asked for this story to be built/);
    expect(BUILD_TESTS_FAILED).toMatch(/clear in-scope fix/);
    expect(BUILD_TESTS_FAILED).toMatch(/without presenting an option menu/);
    expect(BUILD_TESTS_FAILED).toMatch(/Wait for user direction only when no clear in-scope fix exists/);
    expect(BUILD_TESTS_FAILED).toMatch(/human sign-off/);
    expect(BUILD_TESTS_FAILED).toMatch(/enforcement_modification/);
    expect(BUILD_TESTS_FAILED).not.toContain("Wait for user direction. Do NOT auto-retry.");
  });

  it("build SKILL.md On Return failed takes a clear in-scope fix and reports afterward, otherwise waits, and bans replacement stories", () => {
    expect(BUILD_FAILED).not.toBe("");
    expect(BUILD_FAILED).toContain("Do NOT auto-create replacement stories");
    expect(BUILD_FAILED).toMatch(/clear in-scope fix[^.]*take it and report afterward/);
    expect(BUILD_FAILED).toMatch(/otherwise wait for user direction/);
    expect(BUILD_FAILED).not.toMatch(/Suggest \/telemetry for diagnostics\. Wait for user direction\./);
  });

  it("the Build decompose sub-bullet in CLAUDE.md, pipeline and build SKILL.md states the new generic failed route on the decompose line", () => {
    const NEW_GENERIC_FAILED = /generic `failed` route: take a clear in-scope fix[^.]*otherwise wait for user direction/;
    const ON_ONE_LINE = /decompose[^\n]*story_amendment_required/;
    const failing = Object.entries(DECOMPOSE_SUB)
      .filter(([, sub]) => sub === "" || sub.includes("which already waits for the user") || !NEW_GENERIC_FAILED.test(sub) || !ON_ONE_LINE.test(sub))
      .map(([file]) => file);
    expect(Object.keys(DECOMPOSE_SUB)).toHaveLength(3);
    expect(failing).toEqual([]);
  });

  it("memory SKILL.md Step 3 worked example describes the needs-revision wait as past behavior and still names the memory", () => {
    expect(MEMORY_SKILL).toContain("memories.system-decides-sequencing-and-splitting");
    expect(MEMORY_SKILL).toMatch(/said to surface the findings to the user and wait \(until backlog\.fix\.dispatcher-acts-on-in-scope-governor-returns changed it\)/);
    expect(MEMORY_SKILL).toMatch(/disposition was `bug-signal`/);
    expect(MEMORY_SKILL).not.toContain("entry says to surface the findings to the user and wait");
  });
});
