import { describe, it, expect } from "vitest";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const promptPath = path.resolve(__dirname, "../../.rks/prompts/governor-arch.md");
const prompt = fs.readFileSync(promptPath, "utf8");

const ITEM_HEADING = /^[ \t]*\*\*Item \d+\b/;

// Section = from the **Item <n> heading to the next item heading, the next
// `## ` heading, or the first non-blank column-0 line, whichever comes first.
function extractItemSection(src, itemNumber) {
  const lines = src.split("\n");
  const start = lines.findIndex((l) => new RegExp(`^[ \\t]*\\*\\*Item ${itemNumber}\\b`).test(l));
  expect(start, `Item ${itemNumber} heading not found`).toBeGreaterThan(-1);
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    const line = lines[i];
    const isNextItem = ITEM_HEADING.test(line);
    const isNextHeading = /^## /.test(line);
    const isDedent = line.trim() !== "" && !/^[ \t]/.test(line);
    if (isNextItem || isNextHeading || isDedent) {
      end = i;
      break;
    }
  }
  return lines.slice(start, end).join("\n");
}

const item9 = extractItemSection(prompt, 9);
const item10 = extractItemSection(prompt, 10);

describe("governor-arch.md Item 9 bundled-concerns check", () => {
  it("Item 9 flags a single story that bundles two or more independent concerns", () => {
    expect(item9).toContain("BUNDLED CONCERNS");
    expect(item9).toMatch(/single story that bundles two or more independent concerns/i);
  });

  it("Item 9 requires a per-concern AC and targetFiles grouping and the independently-shippable test", () => {
    expect(item9).toMatch(/per-concern grouping of acceptance criteria and targetFiles/i);
    expect(item9).toMatch(/shipped alone/i);
    expect(item9).toMatch(/independently shippable/i);
  });

  it("Item 9 states that file count, AC count and diff size are not grounds", () => {
    expect(item9).toMatch(/target-file count, acceptance-criteria count and diff size are NOT grounds/i);
  });

  it("Item 9 treats same-concern propagation as one concern, not a bundle", () => {
    expect(item9).toMatch(/SAME concern to another caller or layer is one concern, not a bundle/i);
  });

  it("Item 9 returns decompose when the split passes the scope test and needs-user when it fails", () => {
    expect(item9).not.toMatch(/upstream PO re-scope/i);
    expect(item9).toMatch(/status: ['"]?decompose\b/);
    expect(item9).toMatch(/status: ['"]?needs-user\b/);
    expect(item9).toMatch(/scope table/i);
    expect(item9).toMatch(/follow-up story/i);
    expect(item9).toMatch(/not independent, the story stays one story/i);
    expect(item9).toMatch(/multi-step plan/i);
  });

  it("bundled-concerns text is scoped to Item 9 and the checklist keeps 11 items", () => {
    expect(item10).not.toContain("BUNDLED CONCERNS");
    expect(item9.split("\n")[0].trim()).toBe("**Item 9 — Vertical value coherence (story-sizing contract)**");
    const headings = prompt.split("\n").filter((l) => ITEM_HEADING.test(l));
    expect(headings).toHaveLength(11);
  });

  it("pinned Item 9 phrases and the 11-item checklist sentence are still present", () => {
    expect(prompt).toContain("Vertical value coherence");
    expect(prompt).toContain("design.story-sizing-contract.md");
    expect(prompt).toContain("horizontal stack-layer");
    expect(prompt).toContain("VERTICAL independent-value delivery");
    expect(prompt).toContain("11-item mechanical checklist");
  });
});
