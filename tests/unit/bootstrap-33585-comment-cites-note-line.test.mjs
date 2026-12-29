// backlog.fix.bootstrap-33585-comment-cites-note-line
// The AGENT_PROVENANCE_TOOLS comment in bootstrap.mjs cites the #33585 ruling-out note by
// repository path and line. Reads repository files only; spawns no process.
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AGENT_PROVENANCE_TOOLS } from "../../packages/cli/src/project/bootstrap.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const BOOTSTRAP = path.join(REPO_ROOT, "packages", "cli", "src", "project", "bootstrap.mjs");
const NOTE_REL = "notes/backlog.z_implemented.fix.extract-agent-result-harness-shape.md";
const CITATION = `${NOTE_REL}:74`;
const EXPORT_DECL = "export const AGENT_PROVENANCE_TOOLS";

function readBootstrap() {
  const src = fs.readFileSync(BOOTSTRAP, "utf8");
  const exportIdx = src.indexOf(EXPORT_DECL);
  return { src, exportIdx };
}

describe("bootstrap AGENT_PROVENANCE_TOOLS comment cites the #33585 ruling-out note", () => {
  it("cites the note by repository path and line before the export", () => {
    const { src, exportIdx } = readBootstrap();
    expect(exportIdx).toBeGreaterThan(-1);
    const citeIdx = src.indexOf(CITATION);
    expect(citeIdx).toBeGreaterThan(-1);
    expect(citeIdx).toBeLessThan(exportIdx);
  });

  it("drops the id-only citation line", () => {
    const { src } = readBootstrap();
    expect(src).not.toContain("// dead provenance minting (backlog.z_implemented.fix.extract-agent-result-harness-shape),");
  });

  it("keeps #33585, the research note and the no-re-collapse instruction before the export", () => {
    const { src, exportIdx } = readBootstrap();
    expect(exportIdx).toBeGreaterThan(-1);
    const phrases = ["#33585", "research.2026.12.19.hook-matcher-alternation", "Do NOT re-collapse"];
    const checked = [];
    const misplaced = [];
    for (const phrase of phrases) {
      checked.push(phrase);
      const idx = src.indexOf(phrase);
      if (idx < 0 || idx > exportIdx) misplaced.push(phrase);
    }
    expect(checked.length).toBe(3);
    expect(misplaced).toEqual([]);
  });

  it("keeps the same 12 tool names in the same order", () => {
    expect(AGENT_PROVENANCE_TOOLS).toEqual([
      "mcp__rks__rks_agent_run",
      "mcp__rks__rks_agent_research",
      "mcp__rks__rks_agent_validate_story",
      "mcp__rks__rks_agent_git",
      "mcp__rks__rks_agent_dendron",
      "mcp__rks__rks_agent_telemetry",
      "mcp__rks__rks_agent_external_research",
      "mcp__rks__rks_agent_ship",
      "mcp__rks__rks_agent_cycle_complete",
      "mcp__rks__rks_agent_story",
      "mcp__rks__rks_agent_delivery",
      "mcp__rks__rks_agent_recovery",
    ]);
    expect(AGENT_PROVENANCE_TOOLS.length).toBe(12);
  });

  it("the cited line 74 holds the ruling-out sentence", () => {
    const lines = fs.readFileSync(path.join(REPO_ROOT, NOTE_REL), "utf8").split(/\r?\n/);
    expect(lines.length).toBeGreaterThanOrEqual(74);
    expect(lines[73]).toContain("#33585 was never the cause");
  });
});
