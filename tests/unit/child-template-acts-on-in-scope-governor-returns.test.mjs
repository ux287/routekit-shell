/**
 * Witness for backlog.fix.child-template-acts-on-in-scope-governor-returns.
 *
 * Each assertion reads one bullet of a child template's "On Governor return" section,
 * located by its durable bold label, and checks durable phrases on that single line.
 * A missing bullet yields "", so every toContain / toMatch fails closed.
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

function bulletsOf(rel) {
  const section = between(read(rel), "\n## On Governor return", "\n## ");
  return (needle) => section.split("\n").find((l) => l.startsWith("- ") && l.includes(needle)) || "";
}

const base = bulletsOf("templates/base/CLAUDE.md");
const generic = bulletsOf("templates/generic/CLAUDE.md");

describe("templates/base/CLAUDE.md On Governor return acts on in-scope returns", () => {
  const NEEDS_REVISION = base("**`/arch` returns `needs-revision`**");
  const COMPLETE = base("**`/build` returns `complete`**");
  const ANY_FAILED = base("**Any skill returns `failed`**");
  const INTERJECTION = base("while a story is mid-chain**");
  const SPLITTING = base("queue order are not user questions");
  const BUILD_APPROVAL = base("**Build approval.**");

  it("arch needs-revision sends a goal-preserving revision back to PO with ARCH findings quoted, then qa and arch, without asking, and still blocks Build", () => {
    expect(NEEDS_REVISION).toContain("Do NOT launch Build until ARCH clears");
    expect(NEEDS_REVISION).toContain("split or merge");
    expect(NEEDS_REVISION).toContain("back through PO (`/pipeline`)");
    expect(NEEDS_REVISION).toContain("ARCH's findings quoted verbatim");
    expect(NEEDS_REVISION).toContain("then `/qa` and `/arch`, without asking");
  });

  it("arch needs-revision waits for user direction only on a product or policy decision", () => {
    expect(NEEDS_REVISION).toMatch(/wait for user direction only when a finding is a product or policy decision/);
    expect(NEEDS_REVISION).not.toContain("Surface the findings to the user with specific file/line details. Do NOT launch Build until ARCH clears.");
  });

  it("build complete relays every reviewFindings entry with severity, file, message and suggestion", () => {
    expect(COMPLETE).toContain("relay every entry of `reviewFindings`");
    for (const word of ["severity", "file", "message", "suggestion"]) expect(COMPLETE, word).toContain(word);
    expect(COMPLETE).toContain("`rks_guardrails_on`");
  });

  it("build complete triages findings into pipelined, backlogged and dropped", () => {
    expect(COMPLETE).toContain("pipeline each finding that should be prioritized");
    expect(COMPLETE).toContain("each finding that can wait to the backlog");
    expect(COMPLETE).toContain("drop each finding that is truly not valuable");
  });

  it("build complete files a prioritized finding through PO, qa and arch without asking and defers to the build-approval rule", () => {
    expect(COMPLETE).toContain("filed through PO, then `/qa` and `/arch`, without asking");
    expect(COMPLETE).toContain("build-approval rule");
  });

  it("build complete asks which findings to act on only for a product or policy decision or a permission-classifier block", () => {
    expect(COMPLETE).toMatch(/which findings to act on only when[^.]*product or policy decision/);
    expect(COMPLETE).toContain("permission classifier");
  });

  it("any skill failed takes a clear in-scope fix and reports afterward, otherwise waits, and keeps the replacement-story ban", () => {
    expect(ANY_FAILED).toContain("Do NOT auto-create replacement stories");
    expect(ANY_FAILED).toContain("clear in-scope fix for work the user already asked for");
    expect(ANY_FAILED).toContain("take it and report afterward");
    expect(ANY_FAILED).toContain("otherwise wait for user direction");
    expect(ANY_FAILED).not.toContain("Do NOT auto-retry or auto-create replacement stories — wait for user direction.");
  });

  it("a mid-chain scope idea becomes a new backlog story through PO while the in-flight story continues unchanged", () => {
    expect(INTERJECTION).toContain("through PO as a new backlog story");
    expect(INTERJECTION).toContain("continues unchanged");
    expect(INTERJECTION).toContain("pipelined after it");
  });

  it("a mid-chain scope idea amends the in-flight story only on an explicit now and is asked in one line when unclear", () => {
    expect(INTERJECTION).toMatch(/only when the user explicitly says[^.]*now/);
    expect(INTERJECTION).toContain("ask in one line");
  });

  it("splitting, merging and queue order are decided by PO, ARCH and the Dispatcher, not asked of the user", () => {
    expect(SPLITTING).toContain("Splitting, merging and queue order are not user questions");
    expect(SPLITTING).toContain("PO splits stories");
    expect(SPLITTING).toContain("ARCH advises a split");
    expect(SPLITTING).toContain("Order queued work yourself");
    expect(SPLITTING).toContain("tell the user what is running");
  });

  it("build approval builds user-requested work, scope-preserving split children and in-scope hardening follow-ups without asking once ARCH approves", () => {
    expect(BUILD_APPROVAL).toContain("Once ARCH approves it, a story goes to `/build` without asking");
    expect(BUILD_APPROVAL).toContain("work the user asked to have built, with its amendments, re-ARCH and rebuilds");
    expect(BUILD_APPROVAL).toContain("split whose scope table shows nothing added and nothing dropped");
    expect(BUILD_APPROVAL).toContain("hardens the originating story within its scope");
    expect(BUILD_APPROVAL).toContain("missed edge case, a failure path or a test gap");
  });

  it("build approval routes any other new story through PO, qa and arch and asks once, in one line, before building", () => {
    expect(BUILD_APPROVAL).toMatch(/Any other new story[^.]*adds new behaviour or reaches into another area/);
    expect(BUILD_APPROVAL).toContain("goes through PO, `/qa` and `/arch` without asking");
    expect(BUILD_APPROVAL).toContain("ask once, in one line, before building it");
  });

  it("build approval does not waive diff review of CLAUDE.md, hooks, .claude/ or .rks/prompts/", () => {
    expect(BUILD_APPROVAL).toContain("does not waive diff review");
    for (const s of ["`CLAUDE.md`", "a hook", "`.claude/`", "`.rks/prompts/`", "\"ship it\""]) expect(BUILD_APPROVAL, s).toContain(s);
  });

  it("build approval treats a follow-up whose fit within the originating story's scope is doubtful as any other new story", () => {
    expect(BUILD_APPROVAL).toContain("When it is doubtful whether a follow-up stays within the originating story's scope, it is not in this category: treat it as any other new story.");
    expect(BUILD_APPROVAL).toContain("a test gap in the function that story shipped). When it is doubtful whether a follow-up stays within the originating story's scope, it is not in this category: treat it as any other new story. Any other new story, including a finding");
  });
});

describe("templates/generic/CLAUDE.md On Governor return acts on in-scope returns", () => {
  const COMPLETE = generic("**Build Governor returns `complete`**");
  const ANY_FAILED = generic("**Any Governor returns `failed`**");
  const INTERJECTION = generic("while a story is mid-chain**");
  const SPLITTING = generic("queue order are not user questions");
  const BUILD_APPROVAL = generic("**Build approval.**");

  it("build complete relays and triages findings and files a prioritized one through the PO Governor without asking", () => {
    expect(COMPLETE).toContain("relay every entry of `reviewFindings`");
    for (const word of ["severity", "file", "message", "suggestion"]) expect(COMPLETE, word).toContain(word);
    expect(COMPLETE).toContain("pipeline each finding that should be prioritized");
    expect(COMPLETE).toContain("each finding that can wait to the backlog");
    expect(COMPLETE).toContain("drop each finding that is truly not valuable");
    expect(COMPLETE).toContain("filed through the PO Governor without asking");
    expect(COMPLETE).toContain("build-approval rule");
  });

  it("build complete asks which findings to act on only for a product or policy decision or a permission-classifier block", () => {
    expect(COMPLETE).toMatch(/which findings to act on only when[^.]*product or policy decision/);
    expect(COMPLETE).toContain("permission classifier");
    expect(COMPLETE).toMatch(/which[^\n]*act on/i);
    expect(COMPLETE).not.toContain("and ask the user which of them to act on");
  });

  it("any Governor failed takes a clear in-scope fix and reports afterward, otherwise waits, and keeps the replacement-story ban", () => {
    expect(ANY_FAILED).toContain("`mcp__rks__rks_telemetry_report`");
    expect(ANY_FAILED).toContain("Do NOT auto-create replacement stories");
    expect(ANY_FAILED).toContain("clear in-scope fix for work the user already asked for");
    expect(ANY_FAILED).toContain("take it and report afterward");
    expect(ANY_FAILED).toContain("otherwise wait for user direction");
  });

  it("a mid-chain scope idea becomes a new backlog story through the PO Governor and amends the in-flight story only on an explicit now", () => {
    expect(INTERJECTION).toContain("through the PO Governor as a new backlog story");
    expect(INTERJECTION).toContain("continues unchanged");
    expect(INTERJECTION).toContain("built after it");
    expect(INTERJECTION).toMatch(/only when the user explicitly says[^.]*now/);
    expect(INTERJECTION).toContain("ask in one line");
  });

  it("splitting, merging and queue order are decided by the PO Governor and the Dispatcher, not asked of the user", () => {
    expect(SPLITTING).toContain("Splitting, merging and queue order are not user questions");
    expect(SPLITTING).toContain("The PO Governor splits stories");
    expect(SPLITTING).toContain("Order queued work yourself");
    expect(SPLITTING).toContain("tell the user what is running");
  });

  it("build approval builds the three without-asking categories and asks once, in one line, for any other new story", () => {
    expect(BUILD_APPROVAL).toContain("A story goes to the Build Governor without asking");
    expect(BUILD_APPROVAL).toContain("work the user asked to have built, with its amendments and rebuilds");
    expect(BUILD_APPROVAL).toContain("split whose scope table shows nothing added and nothing dropped");
    expect(BUILD_APPROVAL).toContain("hardens the originating story within its scope");
    expect(BUILD_APPROVAL).toMatch(/Any other new story[^.]*adds new behaviour or reaches into another area/);
    expect(BUILD_APPROVAL).toContain("goes through the PO Governor without asking");
    expect(BUILD_APPROVAL).toContain("ask once, in one line, before building it");
  });

  it("build approval does not waive diff review of CLAUDE.md, hooks, .claude/ or .rks/prompts/", () => {
    expect(BUILD_APPROVAL).toContain("does not waive diff review");
    for (const s of ["`CLAUDE.md`", "a hook", "`.claude/`", "`.rks/prompts/`", "\"ship it\""]) expect(BUILD_APPROVAL, s).toContain(s);
  });

  it("build approval treats a follow-up whose fit within the originating story's scope is doubtful as any other new story", () => {
    expect(BUILD_APPROVAL).toContain("When it is doubtful whether a follow-up stays within the originating story's scope, it is not in this category: treat it as any other new story.");
    expect(BUILD_APPROVAL).toContain("a test gap in the function that story shipped). When it is doubtful whether a follow-up stays within the originating story's scope, it is not in this category: treat it as any other new story. Any other new story, including a finding");
  });
});

describe("child template PO review bullets are unchanged", () => {
  it("both templates keep their PO review bullet verbatim", () => {
    expect(base("**`/pipeline` (PO) returns `review`**")).toBe(
      "- **`/pipeline` (PO) returns `review`**: Present the story summaries to the user. Wait for confirmation. Then run `/qa` for each story, then `/arch` with the full story list, then `/build` for each story in dependency order.",
    );
    expect(generic("**PO Governor returns `review`**")).toBe(
      "- **PO Governor returns `review`**: Present story summaries to the user. Wait for confirmation. Then launch Build Governor for each storyId in dependency order.",
    );
  });
});
