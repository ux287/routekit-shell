/**
 * Witness for backlog.fix.arch-research-skipped-story-status (AC4, AC5).
 *
 * governor-arch.md `## Graceful Degradation` must say which stories[] status a story
 * skipped because research was unavailable receives (whatever rks_arch_verdict
 * returned: `approved`, or `needs-revision` when gateIssues blocks), every status it
 * names must be a per-story entry in `## Rules`, and the entry must carry the
 * machine-readable skip marker `skipped: 'rag_unavailable'`. AC5: the `## Rules`
 * stories[] entry shape carries an optional `skipped` key, stated as present only on a
 * research-skipped entry with value 'rag_unavailable'. QA-confirmed form: every
 * assertion runs unconditionally; none lives only inside a loop body.
 */
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const PROMPT = fs.readFileSync(path.join(ROOT, ".rks/prompts/governor-arch.md"), "utf8");

// Text from the line equal to `heading` up to the next line starting with "## " ("" when absent).
function section(src, heading) {
  const lines = src.split("\n");
  const start = lines.findIndex((l) => l.trim() === heading);
  if (start === -1) return "";
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (lines[i].startsWith("## ")) {
      end = i;
      break;
    }
  }
  return lines.slice(start, end).join("\n");
}

// Sentences of `text`, with hard line wraps joined first.
const sentences = (text) => text.replace(/\s*\n\s*/g, " ").split(/\.\s+/);

const GD = section(PROMPT, "## Graceful Degradation");
const RULES = section(PROMPT, "## Rules");
// Graceful Degradation sentences that speak about the stories[] entry.
const ENTRY_SENTENCES = sentences(GD).filter((s) => s.includes("stories[]"));
// Every backticked per-story status those sentences name, deduplicated.
const NAMED = [
  ...new Set(
    ENTRY_SENTENCES.flatMap((s) =>
      [...s.matchAll(/`(approved|needs-revision|needs-user|decompose)`/g)].map((m) => m[1]),
    ),
  ),
];

describe("ARCH research-skipped story status (AC4)", () => {
  it("Graceful Degradation states a skipped story stories[] status is whatever rks_arch_verdict returned, approved or needs-revision", () => {
    expect(GD).toContain("## Graceful Degradation");
    expect(ENTRY_SENTENCES.join(" ")).toContain("rks_arch_verdict");
    expect(NAMED).toContain("approved");
    expect(NAMED).toContain("needs-revision");
  });

  it("every status Graceful Degradation names for a skipped story has a per-story entry in Rules", () => {
    expect(RULES).toContain("## Rules");
    expect(NAMED.length).toBeGreaterThan(0);
    const entries = RULES.split("\n").map((l) => l.trim());
    const missing = NAMED.filter((status) => !entries.some((l) => l.startsWith(`- \`${status}\``)));
    expect(missing).toEqual([]);
  });

  it("Graceful Degradation requires the rag_unavailable skip marker on the skipped story entry", () => {
    const marked = sentences(GD).filter((s) => s.includes("skipped: 'rag_unavailable'"));
    expect(marked.length).toBeGreaterThan(0);
    expect(marked.filter((s) => /stories\[\]|\bentry\b/.test(s)).length).toBeGreaterThan(0);
  });

  it("Rules stories[] entry shape carries the optional skipped key, present only on a research-skipped entry with value rag_unavailable", () => {
    expect(RULES).toContain("## Rules");
    const shapeLine = RULES.split("\n").find((l) => l.includes("`stories: [{")) || "";
    expect(shapeLine).not.toBe("");
    const shape = (shapeLine.match(/`stories: \[\{[^`]*\}\]`/) || [""])[0];
    expect(shape).not.toBe("");
    expect(shape).toMatch(/\bskipped\b/);
    const prose = shapeLine.replace(shape, "");
    expect(prose).toMatch(/`skipped`[^.]*\boptional\b/);
    expect(prose).toMatch(/\bonly\b[^.]*unavailable/);
    expect(prose).toContain("'rag_unavailable'");
  });
});
