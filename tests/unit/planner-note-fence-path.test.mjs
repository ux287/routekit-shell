// backlog.fix.planner-note-survives-prettier: the item path rides in the tagged fence info
// string, where a markdown formatter does not rewrite it. The heading is still written for people.
import { describe, expect, it } from "vitest";
import {
  buildPlannerNoteText,
  comparePlannerNoteTexts,
  parsePlannerNoteItems,
  renderPlannerNoteItem,
} from "../../packages/mcp-rks/src/shared/planner-note.mjs";
import { splitNoteFrontmatter } from "../../packages/mcp-rks/src/shared/frontmatter.mjs";

const TICKS = "`".repeat(3);
const FRONTMATTER = ["---", 'id: "backlog.fix.fixture.planner-note"', 'forStory: "backlog.fix.fixture"', "---", ""].join("\n");

function oldFormatItem(kind, itemPath, tag, content) {
  return ["### " + kind + ": " + itemPath, "", TICKS + tag, content, TICKS].join("\n");
}

function fenceOpenLine(rendered) {
  return rendered.split("\n").find((line) => /^`{3,}rks-[a-z]+/.test(line));
}

const triples = (items) => items.map((i) => [i.kind, i.path, i.content]);

// The `current` argument buildPlannerNoteText takes: a readPlannerNote result for a fresh note.
const currentNote = (text) => ({ exists: true, stale: false, text, items: parsePlannerNoteItems(splitNoteFrontmatter(text).body).items });

const AWKWARD_PATHS = [
  "src/__tests__/target.test.mjs",
  "src/dir with spaces/a b.mjs",
  "src/**/star*.mjs",
  "src/a&b.mjs",
  "src\\win\\path.mjs",
  "src/back`tick.mjs",
];

describe("planner note fence path", () => {
  it("the info string for any path holds no whitespace, backtick, backslash or ampersand after the separator and parses back to the exact path", () => {
    // Collect one observation per path, then assert once on the whole set (no assertion in a loop).
    const observed = AWKWARD_PATHS.map((itemPath) => {
      const rendered = renderPlannerNoteItem({ kind: "anchor", path: itemPath, content: "export const t = 1;" });
      const info = fenceOpenLine(rendered).replace(/^`{3,}/, "");
      const parsed = parsePlannerNoteItems(rendered);
      return {
        itemPath,
        tagged: info.startsWith("rks-anchor "),
        forbidden: info.slice("rks-anchor ".length).match(/[\s`\\&]/g) ?? [],
        orphanFences: parsed.orphanFences,
        items: triples(parsed.items),
      };
    });
    expect(observed).toHaveLength(6);
    expect(observed).toEqual(
      AWKWARD_PATHS.map((itemPath) => ({
        itemPath,
        tagged: true,
        forbidden: [],
        orphanFences: [],
        items: [["anchor", itemPath, "export const t = 1;"]],
      })),
    );
  });

  it("a new-format item whose heading path was changed still parses with the path from the fence info string", () => {
    const written = renderPlannerNoteItem({ kind: "anchor", path: "src/__tests__/target.test.mjs", content: "export const t = 1;" });
    const reformatted = written.replace("### anchor: src/__tests__/target.test.mjs", "### anchor: src/**tests**/target.test.mjs");
    expect(reformatted).not.toBe(written);
    const parsed = parsePlannerNoteItems(reformatted);
    expect(parsed.orphanFences).toEqual([]);
    expect(triples(parsed.items)).toEqual([["anchor", "src/__tests__/target.test.mjs", "export const t = 1;"]]);
  });

  it("a new-format fence whose path value does not decode is reported as an orphan fence", () => {
    // An undecodable value, an empty value, a value with a space inside and a value with trailing
    // text: none makes an item, and each opening line is reported as one orphan fence (body line 3).
    const openings = ["rks-anchor path=%E0%A4%A", "rks-anchor path=", "rks-anchor path=src/a b.mjs", "rks-anchor path=src%2Fa.mjs extra"];
    const observed = openings.map((info) => {
      const text = ["### anchor: src/a.mjs", "", TICKS + info, "export const a = 1;", TICKS].join("\n");
      return parsePlannerNoteItems(text);
    });
    expect(observed).toEqual(openings.map(() => ({ items: [], orphanFences: [3] })));
  });

  it("renderPlannerNoteItem names the item when its path cannot be encoded", () => {
    const lone = "src/" + String.fromCharCode(0xd800) + ".mjs";
    expect(() => renderPlannerNoteItem({ kind: "context", path: lone, content: "x" })).toThrow(/planner-note item "context: src\/.*cannot be encoded/);
  });

  it("an old-format note without path= parses with the path from the heading", () => {
    const text = [
      oldFormatItem("anchor", "src/target.mjs", "rks-anchor", "export const t = 1;"),
      oldFormatItem("context", "src/other.mjs", "rks-context", "src/other.mjs"),
    ].join("\n\n");
    const parsed = parsePlannerNoteItems(text);
    expect(parsed.orphanFences).toEqual([]);
    expect(triples(parsed.items)).toEqual([
      ["anchor", "src/target.mjs", "export const t = 1;"],
      ["context", "src/other.mjs", "src/other.mjs"],
    ]);
  });

  it("comparePlannerNoteTexts counts an old-format and a new-format item with the same kind, path and content as one item", () => {
    const item = { kind: "anchor", path: "src/target.mjs", content: "export const t = 1;" };
    const written = FRONTMATTER + "\n" + oldFormatItem(item.kind, item.path, "rks-anchor", item.content) + "\n";
    const committed = FRONTMATTER + "\n" + renderPlannerNoteItem(item) + "\n";
    expect(committed).not.toBe(written);
    const result = comparePlannerNoteTexts({ written, committed });
    expect(result.itemsMatch).toBe(true);
    expect(result.changedItems).toEqual([]);
  });

  it("buildPlannerNoteText does not add an item already present in the old format", () => {
    const item = { kind: "anchor", path: "src/target.mjs", content: "export const t = 1;" };
    const args = { storyId: "backlog.fix.fixture", archSubject: "fixture-subject", sectionLabel: "session=none", now: new Date(0) };
    const first = buildPlannerNoteText({ ...args, current: null, items: [item] });
    const oldText = first.text.replace(/^(`{3,}rks-anchor) path=\S+$/m, "$1");
    expect(oldText).not.toBe(first.text);
    const second = buildPlannerNoteText({ ...args, current: currentNote(oldText), items: [item] });
    expect(second.added).toEqual([]);
    expect(second.text).toBe(oldText);
  });
});
