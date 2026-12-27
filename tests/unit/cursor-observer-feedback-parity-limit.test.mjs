import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const NOTE = fs.readFileSync(
  path.join(ROOT, "notes/research.2026.12.08.cursor-local-hook-port.md"),
  "utf8",
);
const LINES = NOTE.split(/\r?\n/);
const HEADING = "## Known parity limits";

function section() {
  const start = LINES.findIndex((l) => l.trim() === HEADING);
  if (start < 0) return "";
  let end = LINES.length;
  for (let i = start + 1; i < LINES.length; i++) {
    if (/^## /.test(LINES[i])) {
      end = i;
      break;
    }
  }
  return LINES.slice(start, end).join("\n");
}

function subsection(heading) {
  const lines = section().split("\n");
  const start = lines.findIndex((l) => l.trim() === heading);
  if (start < 0) return "";
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (/^### /.test(lines[i])) {
      end = i;
      break;
    }
  }
  return lines.slice(start, end).join("\n");
}

describe("cursor observer feedback parity limit", () => {
  it("has a Known parity limits heading before Next steps", () => {
    const known = LINES.findIndex((l) => l.trim() === HEADING);
    const next = LINES.findIndex((l) => l.trim() === "## Next steps");
    expect(known).toBeGreaterThanOrEqual(0);
    expect(next).toBeGreaterThanOrEqual(0);
    expect(known).toBeLessThan(next);
  });

  it("names the observer feedback loss and cites observer() in the adapter", () => {
    const s = section();
    expect(s).toMatch(/feedback/i);
    expect(s).toContain("observer()");
    expect(s).toContain("packages/hooks/lib/cursor-hook-adapter.mjs");
  });

  it("cites AC6 of the archived native hook registration story", () => {
    const s = section();
    expect(s).toContain("AC6");
    expect(s).toContain("backlog.z_implemented.feat.cursor-native-hook-registration");
  });

  it("names both observer events", () => {
    const s = section();
    expect(s).toContain("postToolUse");
    expect(s).toContain("afterMCPExecution");
  });

  it("states the child-project PostToolUse set in its own subsection", () => {
    const s = subsection("### Child-project PostToolUse set");
    expect(s).not.toBe("");
    expect(s).toContain("rks_exhaustive_search");
    expect(s).toContain("buildHookRegistration");
    expect(s).toContain("packages/cli/src/project/bootstrap.mjs");
    expect(s).toMatch(/feedback/i);
    for (const hook of [
      "track-agent-provenance.mjs",
      "monitor-context.mjs",
      "track-write-telemetry.mjs",
      "check-docs-sync.mjs",
    ]) {
      expect(s).toContain(hook);
    }
  });

  it("states the shell PostToolUse set in its own subsection", () => {
    const s = subsection("### Shell PostToolUse set");
    expect(s).not.toBe("");
    expect(s).toContain("rks_exhaustive_search");
    expect(s).toContain(".claude/settings.json");
    expect(s).toMatch(/feedback/i);
    expect(s).toMatch(/shell-only/i);
    for (const hook of [
      "track-rag-results.mjs",
      "track-agent-provenance.mjs",
      "rag-embed-on-commit.mjs",
      "monitor-context.mjs",
      "check-docs-sync.mjs",
      "track-write-telemetry.mjs",
      "capture-plan-to-backlog.mjs",
    ]) {
      expect(s).toContain(hook);
    }
  });

  it("cites S-EXT-OFFICIAL and states closability", () => {
    const s = section();
    expect(s).toContain("S-EXT-OFFICIAL");
    expect(s).toMatch(/closable/i);
  });
});

function block(lead) {
  const lines = section().split("\n");
  const start = lines.findIndex((l) => l.trim().startsWith(lead));
  if (start < 0) return "";
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (/^#{2,3} /.test(lines[i]) || /^\*\*/.test(lines[i])) {
      end = i;
      break;
    }
  }
  return lines.slice(start, end).join("\n");
}

function sourceLine(heading) {
  return subsection(heading).split("\n").find((l) => l.trim().startsWith("Source:")) ?? "";
}

const CLOSABLE = "**Is the limit closable?**";

describe("cursor observer feedback parity verdict", () => {
  it("quotes Claude Code exit-0 and exit-2 PostToolUse stderr handling with URL and fetch date", () => {
    const s = section();
    const urlLines = s.split("\n").filter((l) => l.includes("https://code.claude.com/docs/en/hooks.md"));
    expect(urlLines.length).toBeGreaterThan(0);
    expect(urlLines.some((l) => /\d{4}-\d{2}-\d{2}/.test(l))).toBe(true);
    expect(s).toContain("Claude never sees stderr from a hook that exits 0");
    expect(s).toMatch(/exit(s|ing)? (code )?2\b/i);
    expect(s).toContain("Shows stderr to Claude; the tool already ran");
  });

  it("no longer calls the Claude Code cost unverified", () => {
    const offending = section()
      .split("\n")
      .filter((l) => /unverified/i.test(l) && /cost/i.test(l));
    expect(offending).toEqual([]);
  });

  it("gives a definite closability answer quoting the official Cursor page", () => {
    const b = block(CLOSABLE);
    expect(b).not.toBe("");
    expect(b).not.toContain("Not established");
    expect(b).not.toMatch(/may be/i);
    expect(b).toContain("https://docs.grok.com/build/agents-window/hooks.md");
    expect(b).toContain("additional_context");
    expect(b).toContain("updated_mcp_tool_output");
  });

  it("gives exactly one closability verdict for postToolUse", () => {
    const hits = block(CLOSABLE)
      .split("\n")
      .filter((l) => l.trim().startsWith("- **`postToolUse`"));
    expect(hits).toHaveLength(1);
    expect(hits[0]).toMatch(/closable/i);
    expect(hits[0]).not.toMatch(/not closable/i);
  });

  it("gives exactly one closability verdict for afterMCPExecution", () => {
    const hits = block(CLOSABLE)
      .split("\n")
      .filter((l) => l.trim().startsWith("- **`afterMCPExecution`"));
    expect(hits).toHaveLength(1);
    expect(hits[0]).toMatch(/not closable/i);
  });

  it("cites every emission channel with a positive control and the exhaustive flag", () => {
    const s = section();
    for (const p of ["process.exitCode", "additionalContext", "systemMessage", "decision"]) {
      expect(s).toContain(p);
    }
    expect(s).toMatch(/positive control/i);
    expect(s).toMatch(/\bexhaustive\b/);
  });

  it("cites pattern, anchor, match count and exhaustive flag for the child-project set", () => {
    const line = sourceLine("### Child-project PostToolUse set");
    expect(line).not.toBe("");
    expect(line).not.toContain("the PO measurement");
    expect(line).toMatch(/pattern/i);
    expect(line).toMatch(/@[0-9a-f]{7,}/);
    expect(line).toMatch(/\b\d+ match(es)?\b|matchCount/i);
    expect(line).toMatch(/\bexhaustive\b/);
  });

  it("cites pattern, anchor, match count and exhaustive flag for the shell set", () => {
    const line = sourceLine("### Shell PostToolUse set");
    expect(line).not.toBe("");
    expect(line).not.toContain("the PO measurement");
    expect(line).toMatch(/pattern/i);
    expect(line).toMatch(/@[0-9a-f]{7,}/);
    expect(line).toMatch(/\b\d+ match(es)?\b|matchCount/i);
    expect(line).toMatch(/\bexhaustive\b/);
  });

  it("lists no shell-only hook in the child-project set", () => {
    const s = subsection("### Child-project PostToolUse set");
    expect(s).not.toBe("");
    for (const hook of [
      "track-rag-results.mjs",
      "rag-embed-on-commit.mjs",
      "capture-plan-to-backlog.mjs",
    ]) {
      expect(s).not.toContain(hook);
    }
  });

  it("names the parity cost per observer event", () => {
    const b = block("**Parity cost per event");
    expect(b).not.toBe("");
    expect(b).toContain("postToolUse");
    expect(b).toContain("afterMCPExecution");
    expect(b).toMatch(/\.mjs|\bnone\b|\bnothing\b/i);
  });
});
