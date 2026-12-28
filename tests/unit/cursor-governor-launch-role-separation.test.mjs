import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const NOTE = fs.readFileSync(
  path.join(ROOT, "notes/research.2026.12.08.cursor-local-hook-port.md"),
  "utf8",
);
const LINES = NOTE.split("\n");
const HEADING = "## Governor launch on Cursor";

function sectionLines() {
  const start = LINES.findIndex((l) => l.trim() === HEADING);
  if (start === -1) return [];
  let end = LINES.length;
  for (let i = start + 1; i < LINES.length; i++) {
    if (/^## /.test(LINES[i])) {
      end = i;
      break;
    }
  }
  return LINES.slice(start, end);
}

function subsection(headingRe) {
  const sec = sectionLines();
  const start = sec.findIndex((l) => headingRe.test(l));
  if (start === -1) return "";
  let end = sec.length;
  for (let i = start + 1; i < sec.length; i++) {
    if (/^##+ /.test(sec[i])) {
      end = i;
      break;
    }
  }
  return sec.slice(start, end).join("\n");
}

const VERDICT_RE = /\bverdict:\s*\**\s*(yes|no|unknown)\b/i;
const SETTLE_RE = /would settle/i;
const SOURCE_RE = /https:\/\/|payload capture/i;

function questionBlock(n) {
  return subsection(new RegExp("^### Q" + n + "\\b"));
}

describe("Governor launch on Cursor section", () => {
  it("has a Governor launch on Cursor heading before Next steps", () => {
    const gov = LINES.findIndex((l) => l.trim() === HEADING);
    const next = LINES.findIndex((l) => l.trim() === "## Next steps");
    expect(gov).toBeGreaterThan(-1);
    expect(next).toBeGreaterThan(gov);
  });

  it("cites the official subagents doc URL and sha256", () => {
    const text = sectionLines().join("\n");
    expect(text).toContain("https://cursor.com/docs/subagents.md");
    expect(text).toContain("d4fdb358a0ffe8bbc18e4a385881cb8fa22557786e1e96d9d5db865ef2bdfbf8");
  });

  it("quotes the official field list and the readonly definition", () => {
    const text = sectionLines().join("\n");
    for (const field of ["name", "description", "model", "readonly", "is_background"]) {
      expect(text).toContain("`" + field + "`");
    }
    expect(text).toContain("restricted write permissions (no file edits, no state-changing shell commands)");
  });

  it("gives each of questions 1-4 a yes, no or unknown verdict", () => {
    const failures = [];
    for (const n of [1, 2, 3, 4]) {
      const block = questionBlock(n);
      if (block === "") {
        failures.push("Q" + n + ": missing subsection");
      } else if (!VERDICT_RE.test(block)) {
        failures.push("Q" + n + ": no verdict line");
      }
    }
    expect(failures).toEqual([]);
  });

  it("backs each yes or no verdict with a source and each unknown with a settling measurement", () => {
    const failures = [];
    for (const n of [1, 2, 3, 4]) {
      const block = questionBlock(n);
      const m = block.match(VERDICT_RE);
      if (!m) {
        failures.push("Q" + n + ": no verdict");
        continue;
      }
      const verdict = m[1].toLowerCase();
      if (verdict === "unknown") {
        if (!SETTLE_RE.test(block)) failures.push("Q" + n + ": unknown without a settling measurement");
      } else if (!SOURCE_RE.test(block)) {
        failures.push("Q" + n + ": " + verdict + " without a source");
      }
    }
    expect(failures).toEqual([]);
  });

  it("names one recommended launch rail that blocks shell and file edits", () => {
    const sec = sectionLines();
    const railHeadings = sec.filter((l) => /^### Recommended launch rail/.test(l));
    expect(railHeadings).toHaveLength(1);
    const rail = subsection(/^### Recommended launch rail/);
    expect(rail).toMatch(/shell/i);
    expect(rail).toMatch(/edit/i);
  });

  it("states inline Dispatcher-as-Governor is not the sanctioned path", () => {
    const hits = sectionLines().filter(
      (l) => l.includes("Dispatcher-as-Governor") && /\bnot\b/i.test(l),
    );
    expect(hits.length).toBeGreaterThan(0);
  });
});
