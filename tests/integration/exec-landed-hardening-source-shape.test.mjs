/**
 * backlog.fix.exec-landed-commit-hardening: source shape of the null-base-commit comment at the post-commit undo
 * (AC7), the single plan-archive serialization (AC8) and readProtectedResidue's baseline exclusion rule (AC5).
 * Reads source text only; spawns nothing.
 */
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");
const EXEC_SRC = fs.readFileSync(path.join(REPO_ROOT, "packages/mcp-rks/src/server/exec.mjs"), "utf8");
const UNDO_LINE = "const postCommitUndo = undoExecCommits(projectRoot, { baseCommit: ctx.execBaseCommit, branchName });";
const REFUSAL_IF = "if (landed.error || postCommitProtected.length > 0) {";
const SERIALIZATION = 'JSON.stringify(planArchiveValue, null, 2) + "\\n"';
const RECORD_CALL = "recordRunWrite(runDir, path.join(projectRoot, planArchiveRel), planArchiveBytes);";

describe("post-commit hardening source shape", () => {
  it("AC7 a comment directly above the post-commit undo documents why the exec base commit is not null, and no throw is added", () => {
    const lines = EXEC_SRC.split("\n");
    const undoIdx = lines.findIndex((l) => l.includes(UNDO_LINE));
    expect(undoIdx).toBeGreaterThan(0);
    const comment = [];
    for (let j = undoIdx - 1; j >= 0 && lines[j].trim().startsWith("//"); j--) comment.unshift(lines[j].trim().replace(/^\/\/\s?/, ""));
    const text = comment.join(" ");
    expect(text).toContain("ctx.execBaseCommit is not null here");
    expect(text).toContain("commit-boundary gate");
    expect(text).toContain("fail closed");
    expect(text).toContain("nothing was undone");
    const ifAt = EXEC_SRC.indexOf(REFUSAL_IF);
    const undoAt = EXEC_SRC.indexOf(UNDO_LINE);
    expect(ifAt).toBeGreaterThan(-1);
    expect(undoAt).toBeGreaterThan(ifAt);
    const code = EXEC_SRC.slice(ifAt, undoAt).split("\n").filter((l) => !l.trim().startsWith("//")).join("\n");
    expect(code).not.toMatch(/\bthrow\b/);
    expect(code).not.toMatch(/\bassert\w*\(/);
  });

  it("AC8 the plan-archive bytes are serialized once and passed to recordRunWrite", () => {
    expect(EXEC_SRC.split(SERIALIZATION).length - 1).toBe(1);
    const line = EXEC_SRC.split("\n").find((l) => l.includes(SERIALIZATION));
    expect(line.trim()).toBe(`planArchiveBytes = ${SERIALIZATION};`);
    const recordAt = EXEC_SRC.indexOf(RECORD_CALL);
    expect(recordAt).toBeGreaterThan(EXEC_SRC.indexOf(SERIALIZATION));
    expect(EXEC_SRC).not.toContain("recordRunWrite(runDir, path.join(projectRoot, planArchiveRel), JSON.stringify(");
  });

  it("AC5 readProtectedResidue excludes baseline-dirty paths only when the baseline is present and error-free", () => {
    const start = EXEC_SRC.indexOf("function readProtectedResidue(projectRoot, { baseCommit, paths, baseline }) {");
    const end = EXEC_SRC.indexOf("function archiveBlobMatchesRecorded(", start);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const body = EXEC_SRC.slice(start, end);
    expect(body).toContain("baseline && !baseline.error && baseline.dirty");
    expect(body).toContain("Object.prototype.hasOwnProperty.call(dirty, p)");
    expect(EXEC_SRC).toContain("readProtectedResidue(projectRoot, { baseCommit: ctx.execBaseCommit, paths: postCommitProtected, baseline: ctx.guardBaseline })");
  });
});
