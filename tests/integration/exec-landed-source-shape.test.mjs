/**
 * backlog.fix.exec-verifies-what-its-commits-landed, part 5 of 5: source shape. readLandedPaths and its two call
 * sites, the post-commit re-check between exec's commit and ctx.finalized, the note-commit check after
 * commitExecEndNote, both post-commit refusals undoing exec's commit before rollback, and no --no-verify or
 * core.hooksPath override on exec's commit path. Reads source text only; spawns nothing.
 */
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");
const EXEC_SRC = fs.readFileSync(path.join(REPO_ROOT, "packages/mcp-rks/src/server/exec.mjs"), "utf8");
const GIT_TOOLS_SRC = fs.readFileSync(path.join(REPO_ROOT, "packages/mcp-rks/src/server/git-tools.mjs"), "utf8");
const GIT_WORKFLOW_SRC = fs.readFileSync(path.join(REPO_ROOT, "packages/mcp-rks/src/server/git/git-workflow.mjs"), "utf8");
const COMMIT_EMBED_SRC = fs.readFileSync(path.join(REPO_ROOT, "packages/mcp-rks/src/shared/commit-and-embed.mjs"), "utf8");

describe("source shape", () => {
  it("readLandedPaths reads the net diff, each commit's own paths and the index with renames off, and the boundary uses it", () => {
    const start = EXEC_SRC.indexOf("function readLandedPaths(projectRoot, baseCommit) {");
    const end = EXEC_SRC.indexOf("function verifyNoteCommit(", start);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const body = EXEC_SRC.slice(start, end);
    expect(body).toContain('["diff", "--no-renames", "--name-only", "-z", baseCommit, "HEAD"]');
    expect(body).toContain('["log", "--no-renames", "--name-only", "--format=", "-z", `${baseCommit}..HEAD`]');
    expect(body).toContain('["diff", "--no-renames", "--cached", "--name-only", "-z"]');
    const calls = [...EXEC_SRC.matchAll(/readLandedPaths\(projectRoot, ctx\.execBaseCommit\)/g)].map((m) => m.index);
    expect(calls).toHaveLength(2);
    expect(calls[0]).toBeLessThan(EXEC_SRC.indexOf('status: "protected_path_in_commit"'));
    expect(EXEC_SRC).not.toContain('const committed = splitZ(runGit(projectRoot, ["diff", "--no-renames", "--name-only", "-z", ctx.execBaseCommit, "HEAD"]));');
  });

  it("the post-commit re-check sits after exec's commit and before ctx.finalized, and the note-commit check follows commitExecEndNote", () => {
    const commitAt = EXEC_SRC.indexOf("commitResult = await runGitCommit({");
    const finalizedAt = EXEC_SRC.indexOf("ctx.finalized = true;");
    const pointAt = EXEC_SRC.indexOf('point: "post_commit"');
    const statusAt = EXEC_SRC.indexOf('status: "protected_path_after_commit"');
    const noteAt = EXEC_SRC.indexOf("await commitExecEndNote({");
    const verifyAt = EXEC_SRC.indexOf("= verifyNoteCommit(projectRoot,");
    expect([commitAt, finalizedAt, pointAt, statusAt, noteAt, verifyAt].filter((i) => i < 0)).toEqual([]);
    const calls = [...EXEC_SRC.matchAll(/readLandedPaths\(projectRoot, ctx\.execBaseCommit\)/g)].map((m) => m.index);
    expect(calls.filter((i) => i > commitAt && i < finalizedAt)).toHaveLength(1);
    expect(pointAt).toBeGreaterThan(commitAt);
    expect(pointAt).toBeLessThan(finalizedAt);
    expect(statusAt).toBeGreaterThan(commitAt);
    expect(statusAt).toBeLessThan(finalizedAt);
    expect(EXEC_SRC.split('status: "protected_path_after_commit"').length - 1).toBe(1);
    expect(verifyAt).toBeGreaterThan(noteAt);
    // ARCH round 2, finding 3: the note-commit override follows the pending_ship status key, which occurs once.
    const shipAt = EXEC_SRC.indexOf("status: 'pending_ship',");
    const overrideAt = EXEC_SRC.indexOf('status: "note_commit_unverified"');
    expect(shipAt).toBeGreaterThan(-1);
    expect(overrideAt).toBeGreaterThan(shipAt);
    expect(EXEC_SRC.split("status: 'pending_ship',").length - 1).toBe(1);
    // Both post-commit refusals undo exec's commit before rollback.
    expect(EXEC_SRC).toContain("beforeRollback: async () => undoExecCommits(projectRoot, { baseCommit: ctx.execBaseCommit, branchName }),");
    const undoAt = EXEC_SRC.indexOf("const postCommitUndo = undoExecCommits(projectRoot, { baseCommit: ctx.execBaseCommit, branchName });");
    expect(undoAt).toBeGreaterThan(commitAt);
    expect(undoAt).toBeLessThan(EXEC_SRC.indexOf("postCommitRb = await rollback("));
    // QA round 3 criterion: the AC54 completion-point comment names the post_commit point; the old sentence is gone.
    expect(EXEC_SRC).not.toContain("A run whose commit landed was already checked at the final point.");
    const ac54At = EXEC_SRC.indexOf("// post_commit point above, after exec's commit and the repository git hooks it ran");
    expect(ac54At).toBeGreaterThan(pointAt);
  });

  it("exec passes no --no-verify on its commits", () => {
    const commitPath = [EXEC_SRC, GIT_TOOLS_SRC, GIT_WORKFLOW_SRC, COMMIT_EMBED_SRC];
    expect(commitPath.map((src) => src.length > 0)).toEqual([true, true, true, true]);
    expect(commitPath.filter((src) => src.includes('"--no-verify"'))).toHaveLength(0);
    expect(commitPath.filter((src) => src.includes("core.hooksPath="))).toHaveLength(0);
  });
});
