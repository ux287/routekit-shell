// Witness for backlog.fix.planner-note-fresh-text-uses-shared-pair.
// freshPlannerNoteText in packages/mcp-rks/src/shared/planner-note.mjs built its "---" fence by
// hand. It must build the fresh note through joinNoteFrontmatter, and the bytes of a fresh
// planner note must not change.
import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../../packages/mcp-rks/src/shared/frontmatter.mjs", async (importOriginal) => {
  const real = await importOriginal();
  return { ...real, joinNoteFrontmatter: vi.fn(real.joinNoteFrontmatter) };
});

import {
  joinNoteFrontmatter,
  parseFrontmatter,
  splitNoteFrontmatter,
} from "../../packages/mcp-rks/src/shared/frontmatter.mjs";
import { buildPlannerNoteText } from "../../packages/mcp-rks/src/shared/planner-note.mjs";

const STORY = "backlog.fix.sample";
const ARCH_SUBJECT = "abc123";
const NOW = new Date("2026-01-02T03:04:05.000Z");

function freshNote() {
  return buildPlannerNoteText({
    storyId: STORY,
    archSubject: ARCH_SUBJECT,
    current: undefined,
    items: [{ kind: "context", path: "src/a.mjs", content: "export const a = 1;" }],
    sectionLabel: "run=t1",
    now: NOW,
  }).text;
}

// The head of a fresh planner note as the code wrote it before this story. Written out by
// hand, not computed, so any change to the frontmatter, the intro line or the blank lines fails.
const EXPECTED_HEAD =
  "---\n" +
  'id: "backlog.fix.sample.planner-note"\n' +
  'title: "Planner note for backlog.fix.sample"\n' +
  'desc: "Build-only refine data for an approved story. Not a story."\n' +
  'forStory: "backlog.fix.sample"\n' +
  'archSubject: "abc123"\n' +
  "---\n" +
  "\n" +
  "rks_refine_apply writes this note after ARCH approved backlog.fix.sample, so the story itself never changes. " +
  "The planner, plan_ready and plan review read it while archSubject matches the story's arch_subject.\n" +
  "\n" +
  "## Refinement 2026-01-02T03:04:05.000Z run=t1\n" +
  "\n";

describe("fresh planner note uses the shared frontmatter pair", () => {
  beforeEach(() => {
    joinNoteFrontmatter.mockClear();
  });

  it("builds the fresh note through joinNoteFrontmatter", () => {
    const text = freshNote();
    expect(joinNoteFrontmatter).toHaveBeenCalledWith(
      expect.stringMatching(/^id: "backlog\.fix\.sample\.planner-note"\n/),
      expect.stringMatching(/^\n\nrks_refine_apply writes this note after ARCH approved backlog\.fix\.sample, /),
    );
    expect(text.startsWith("---\nid: ")).toBe(true);
  });

  it("keeps the fresh note bytes unchanged", () => {
    const text = freshNote();
    expect(text.slice(0, EXPECTED_HEAD.length)).toBe(EXPECTED_HEAD);
    expect(text.length).toBeGreaterThan(EXPECTED_HEAD.length);
  });

  it("round-trips through splitNoteFrontmatter and joinNoteFrontmatter", () => {
    const text = freshNote();
    const { frontmatter, body } = splitNoteFrontmatter(text);
    expect(joinNoteFrontmatter(frontmatter, body)).toBe(text);
    expect(parseFrontmatter(text).data).toEqual({
      id: "backlog.fix.sample.planner-note",
      title: "Planner note for backlog.fix.sample",
      desc: "Build-only refine data for an approved story. Not a story.",
      forStory: "backlog.fix.sample",
      archSubject: "abc123",
    });
  });
});
