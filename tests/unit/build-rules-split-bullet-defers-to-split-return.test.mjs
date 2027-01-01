/**
 * Witness for backlog.fix.build-rules-split-bullet-defers-to-split-return (AC5).
 *
 * Derived from the AC5 block QA authored for the split original
 * backlog.fix.decompose-return-contract-gaps, plus the branchRestored and
 * no-branch condition assertions added at build.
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

describe("Build Rules split bullet defers to Build Split Return (AC5)", () => {
  it("the Rules decompose bullet names branch: null and Build Split Return", () => {
    const rules = section(read(".rks/prompts/governor-build.md"), "## Rules");
    expect(rules).not.toBeNull();
    const bullet = rules.split("\n").find((l) => /status: ['"]?decompose\b/.test(l));
    expect(bullet).toBeDefined();
    expect(bullet).toContain("branch: null");
    expect(bullet).toContain("When no tool response in this session reported a branch");
    expect(bullet).toContain("branchRestored");
    expect(bullet).toContain("Build Split Return");
  });
});
