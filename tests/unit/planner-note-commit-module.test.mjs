/**
 * backlog.fix.planner-handler-helpers-move-out: the two restore helpers live in
 * server/planner-note-commit.mjs as top-level exported functions, and the planner
 * handler imports them instead of defining them.
 */
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const MODULE_ABS = path.join(REPO_ROOT, "packages/mcp-rks/src/server/planner-note-commit.mjs");
const HANDLER_ABS = path.join(REPO_ROOT, "packages/mcp-rks/src/server/handlers/planner.mjs");

describe("planner-note-commit module", () => {
  it("exports plannerNoteHookReadBack and commitRestoredStory as functions", async () => {
    const mod = await import("../../packages/mcp-rks/src/server/planner-note-commit.mjs");
    expect(typeof mod.plannerNoteHookReadBack).toBe("function");
    expect(typeof mod.commitRestoredStory).toBe("function");
  });

  it("declares both helpers as top-level export function statements, not arrow functions", () => {
    const src = fs.readFileSync(MODULE_ABS, "utf8");
    expect(src).toMatch(/^export function plannerNoteHookReadBack\(/m);
    expect(src).toMatch(/^export async function commitRestoredStory\(/m);
    expect(src).not.toMatch(/\b(?:const|let|var)\s+plannerNoteHookReadBack\b/);
    expect(src).not.toMatch(/\b(?:const|let|var)\s+commitRestoredStory\b/);
  });

  it("the planner handler imports both helpers from the new module and defines neither", () => {
    const src = fs.readFileSync(HANDLER_ABS, "utf8");
    const imp = src.match(/import\s*\{([^}]*)\}\s*from\s*"\.\.\/planner-note-commit\.mjs"/);
    expect(imp).not.toBeNull();
    const names = imp[1].split(",").map((s) => s.trim());
    expect(names).toContain("plannerNoteHookReadBack");
    expect(names).toContain("commitRestoredStory");
    expect(src).not.toMatch(/\bfunction\s+plannerNoteHookReadBack\s*\(/);
    expect(src).not.toMatch(/\bfunction\s+commitRestoredStory\s*\(/);
    expect(src).not.toMatch(/\b(?:const|let|var)\s+plannerNoteHookReadBack\s*=/);
    expect(src).not.toMatch(/\b(?:const|let|var)\s+commitRestoredStory\s*=/);
  });
});
