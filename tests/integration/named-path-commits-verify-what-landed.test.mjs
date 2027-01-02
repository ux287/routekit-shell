/**
 * backlog.fix.named-path-commits-verify-what-landed
 *
 * Real temp git repositories with real pre-commit and post-commit hooks. Each named-path commit
 * (the exec phase-reset commit, prepare_and_push and commitAndPushNote) either lands exactly the
 * paths it names in one commit, or refuses and puts the branch back. Repository hooks keep running.
 * HOME and XDG_CONFIG_HOME point at a temp dir and GIT_CONFIG_NOSYSTEM is set, so no user or
 * system git config reaches the fixtures. Every spawnSync carries timeout: GIT_TIMEOUT.
 */
import { describe, it, expect, vi, afterEach, afterAll } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

const HOME_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "rks-landed-home-"));
vi.stubEnv("HOME", HOME_DIR);
vi.stubEnv("USERPROFILE", HOME_DIR);
vi.stubEnv("XDG_CONFIG_HOME", path.join(HOME_DIR, ".config"));
vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");

const { verifyCommitLanded, restoreBranchTo } = await import("../../packages/mcp-rks/src/shared/commit-landed-paths.mjs");
const { commitPhaseResetNote } = await import("../../packages/mcp-rks/src/server/exec.mjs");
const { createShipAgent } = await import("../../packages/mcp-rks/src/agents/ship.mjs");
const { commitAndPushNote } = await import("../../packages/mcp-rks/src/server/guardrails-audit.mjs");

const GIT_TIMEOUT = 30_000;
const TEST_TIMEOUT = 90_000;
const STORY = "backlog.fix.landed-fixture";
const NOTE_REL = `notes/${STORY}.md`;
const BRANCH = "feature/landed";
const STAGE_EXTRA = ["echo hook > hook-extra.txt", "git add hook-extra.txt"];
const EXTRA_COMMIT = [
  "unset GIT_INDEX_FILE",
  "if [ ! -f .git/rks-extra-done ]; then",
  "  touch .git/rks-extra-done",
  "  echo extra > post-extra.txt",
  "  git add post-extra.txt",
  "  git commit -q -m extra-from-hook",
  "fi",
];

const dirs = [];
afterEach(() => {
  vi.restoreAllMocks();
  while (dirs.length) fs.rmSync(dirs.pop(), { recursive: true, force: true });
});
afterAll(() => {
  fs.rmSync(HOME_DIR, { recursive: true, force: true });
});

function git(cwd, args) {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", timeout: GIT_TIMEOUT });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr || r.error}`);
  return (r.stdout || "").trim();
}

function statusLines(cwd) {
  const r = spawnSync("git", ["status", "--porcelain", "--untracked-files=all"], { cwd, encoding: "utf8", timeout: GIT_TIMEOUT });
  return (r.stdout || "").split("\n").filter(Boolean);
}

function remoteHead(bare, branch) {
  const r = spawnSync("git", ["rev-parse", "--verify", "-q", `refs/heads/${branch}`], { cwd: bare, encoding: "utf8", timeout: GIT_TIMEOUT });
  return r.status === 0 ? (r.stdout || "").trim() : null;
}

const head = (root) => git(root, ["rev-parse", "HEAD"]);
const currentBranch = (root) => git(root, ["rev-parse", "--abbrev-ref", "HEAD"]);
const read = (root, rel) => fs.readFileSync(path.join(root, rel), "utf8");
const onDisk = (root, rel) => fs.existsSync(path.join(root, rel));

function write(root, rel, content) {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), content);
}

function hook(root, name, lines) {
  const p = path.join(root, ".git", "hooks", name);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, ["#!/bin/sh", ...lines, ""].join("\n"));
  fs.chmodSync(p, 0o755);
}

function makeRepo(tag, { remote = false } = {}) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `rks-landed-${tag}-`)));
  dirs.push(base);
  const root = path.join(base, "work");
  fs.mkdirSync(root);
  git(root, ["init", "-q", "-b", "staging"]);
  git(root, ["config", "user.email", "t@t"]);
  git(root, ["config", "user.name", "t"]);
  git(root, ["config", "commit.gpgsign", "false"]);
  git(root, ["config", "core.hooksPath", ".git/hooks"]);
  write(root, "README.md", "fixture\n");
  write(root, "a.txt", "a\n");
  git(root, ["add", "-A"]);
  git(root, ["commit", "-q", "-m", "baseline"]);
  let bare = null;
  if (remote) {
    bare = path.join(base, "origin.git");
    git(base, ["init", "-q", "--bare", "origin.git"]);
    git(root, ["remote", "add", "origin", bare]);
    git(root, ["push", "-q", "origin", "staging"]);
  }
  return { base, root, bare };
}

const note = (phase) => [
  "---",
  `id: "${STORY}"`,
  "title: \"fixture\"",
  `phase: "${phase}"`,
  "targetFiles:",
  "  - path: \"src/fixture.js\"",
  "    op: \"edit\"",
  "---",
  "",
  "body",
  "",
].join("\n");

// The note is committed at executing, then rewritten to arch-approved on disk: the state a failed exec leaves.
function makeNoteRepo(tag, opts = {}) {
  const repo = makeRepo(tag, opts);
  write(repo.root, NOTE_REL, note("executing"));
  git(repo.root, ["add", NOTE_REL]);
  git(repo.root, ["commit", "-q", "-m", "note at executing"]);
  if (repo.bare) git(repo.root, ["push", "-q", "origin", "staging"]);
  write(repo.root, NOTE_REL, note("arch-approved"));
  return repo;
}

const resetNote = (root) => commitPhaseResetNote({ projectRoot: root, storyId: STORY, phaseBefore: "executing", baseBranch: "staging" });
const prepare = (root, input) => createShipAgent({ projectId: "t", projectRoot: root, storyId: "backlog.t.s" })
  .tools.find((t) => t.name === "prepare_and_push")
  .execute({ branchName: BRANCH, commitMessage: "feat: landed", ...input });

describe("named-path commits verify what landed", () => {
  it("AC1: verifyCommitLanded returns ok for one commit holding only the intended path, given relative, absolute or below the repo root", () => {
    const { root } = makeRepo("verify-ok");
    const start = head(root);
    write(root, "a.txt", "a2\n");
    git(root, ["commit", "-q", "-m", "one path", "--", "a.txt"]);
    const rel = verifyCommitLanded({ projectRoot: root, headBefore: start, intendedPaths: ["a.txt"] });
    const abs = verifyCommitLanded({ projectRoot: root, headBefore: start, intendedPaths: [path.join(root, "a.txt")] });
    const sub = path.join(root, "pkg");
    write(root, "pkg/x.txt", "x\n");
    const subStart = head(root);
    git(sub, ["add", "x.txt"]);
    git(sub, ["commit", "-q", "-m", "below the root", "--", "x.txt"]);
    const below = verifyCommitLanded({ projectRoot: sub, headBefore: subStart, intendedPaths: ["x.txt"] });
    expect(rel).toMatchObject({ ok: true, reason: null, headBefore: start, parent: start, landedPaths: ["a.txt"], extraPaths: [] });
    expect(abs).toMatchObject({ ok: true, reason: null, landedPaths: ["a.txt"], extraPaths: [] });
    expect(below).toMatchObject({ ok: true, reason: null, intendedPaths: ["pkg/x.txt"], landedPaths: ["pkg/x.txt"], extraPaths: [] });
  }, TEST_TIMEOUT);

  it("AC1: verifyCommitLanded refuses with the observed reason and paths read from git", () => {
    const { root } = makeRepo("verify-refuse");
    const start = head(root);
    const still = verifyCommitLanded({ projectRoot: root, headBefore: start, intendedPaths: ["a.txt"] });
    write(root, "a.txt", "a2\n");
    write(root, "b.txt", "b\n");
    git(root, ["add", "a.txt", "b.txt"]);
    git(root, ["commit", "-q", "-m", "two paths"]);
    const mid = head(root);
    const extraPaths = verifyCommitLanded({ projectRoot: root, headBefore: start, intendedPaths: ["a.txt"] });
    write(root, "a.txt", "a3\n");
    git(root, ["commit", "-q", "-am", "second commit"]);
    const extraCommits = verifyCommitLanded({ projectRoot: root, headBefore: start, intendedPaths: ["a.txt", "b.txt"] });
    const unknown = verifyCommitLanded({ projectRoot: root, headBefore: null, intendedPaths: ["a.txt"] });
    expect(still).toMatchObject({ ok: false, reason: "head_did_not_move", landedPaths: null, extraPaths: null });
    expect(extraPaths).toMatchObject({ ok: false, reason: "landed_extra_paths", headAfter: mid, parent: start, landedPaths: ["a.txt", "b.txt"], extraPaths: ["b.txt"] });
    expect(extraCommits).toMatchObject({ ok: false, reason: "landed_extra_commits", parent: mid, landedPaths: ["a.txt", "b.txt"], extraPaths: [] });
    expect(unknown).toMatchObject({ ok: false, reason: "head_before_unknown", landedPaths: null, extraPaths: null });
  }, TEST_TIMEOUT);

  it("AC1: verifyCommitLanded never throws and reports landed_unreadable when git cannot be read", () => {
    const { root } = makeRepo("verify-unreadable");
    const thrower = () => {
      throw new Error("injected git failure");
    };
    let thrown = null;
    let res = null;
    try {
      res = verifyCommitLanded({ projectRoot: root, headBefore: head(root), intendedPaths: ["a.txt"], git: thrower });
    } catch (e) {
      thrown = e;
    }
    const bogus = verifyCommitLanded({ projectRoot: root, headBefore: "f".repeat(40), intendedPaths: ["a.txt"] });
    expect(thrown).toBeNull();
    expect(res).toMatchObject({ ok: false, reason: "landed_unreadable", landedPaths: null, extraPaths: null });
    expect(res.error).toContain("injected git failure");
    expect(bogus).toMatchObject({ ok: false, reason: "landed_unreadable", landedPaths: null });
  }, TEST_TIMEOUT);

  it("AC2: restoreBranchTo moves the branch back, keeps every worktree file and clears the listed index entries", () => {
    const { root } = makeRepo("restore");
    const start = head(root);
    write(root, "a.txt", "a2\n");
    write(root, "b.txt", "b\n");
    git(root, ["add", "a.txt", "b.txt"]);
    git(root, ["commit", "-q", "-m", "to undo"]);
    const res = restoreBranchTo({ projectRoot: root, headBefore: start, branch: "staging", paths: ["a.txt", "b.txt"] });
    expect(res).toMatchObject({ restored: true, restoreError: null, observedBranch: "staging", observedHead: start });
    expect(head(root)).toBe(start);
    expect(currentBranch(root)).toBe("staging");
    expect(read(root, "a.txt")).toBe("a2\n");
    expect(read(root, "b.txt")).toBe("b\n");
    expect(git(root, ["diff", "--cached", "--name-only", start])).toBe("");
    expect(statusLines(root)).toEqual([" M a.txt", "?? b.txt"]);
  }, TEST_TIMEOUT);

  it("AC2: restoreBranchTo changes nothing and reports restoreError when HEAD is not on the named branch", () => {
    const { root } = makeRepo("restore-wrong-branch");
    const start = head(root);
    write(root, "a.txt", "a2\n");
    git(root, ["commit", "-q", "-am", "on staging"]);
    const moved = head(root);
    git(root, ["checkout", "-q", "-b", "other"]);
    const res = restoreBranchTo({ projectRoot: root, headBefore: start, branch: "staging", paths: ["a.txt"] });
    expect(res.restored).toBe(false);
    expect(res.restoreError).toContain("nothing was reset");
    expect(res.observedBranch).toBe("other");
    expect(head(root)).toBe(moved);
    expect(git(root, ["rev-parse", "staging"])).toBe(moved);
  }, TEST_TIMEOUT);

  it("AC3: a pre-commit hook that stages a path refuses the exec phase-reset commit and restores the base branch", () => {
    const { root } = makeNoteRepo("reset-pre-commit");
    hook(root, "pre-commit", STAGE_EXTRA);
    const before = head(root);
    const out = resetNote(root);
    expect(out).toMatchObject({ attempted: true, committed: false, branch: "staging", step: "verify", reason: "landed_extra_paths", restored: true, commitsWith: "rks_plan" });
    expect(out.extraPaths).toEqual(["hook-extra.txt"]);
    expect(head(root)).toBe(before);
    expect(currentBranch(root)).toBe("staging");
    expect(read(root, NOTE_REL)).toContain("phase: \"arch-approved\"");
    expect(onDisk(root, "hook-extra.txt")).toBe(true);
  }, TEST_TIMEOUT);

  it("AC4: a post-commit hook extra commit refuses the exec phase-reset commit and restores the base branch", () => {
    const { root } = makeNoteRepo("reset-post-commit");
    hook(root, "post-commit", EXTRA_COMMIT);
    const before = head(root);
    const out = resetNote(root);
    expect(out).toMatchObject({ committed: false, step: "verify", reason: "landed_extra_commits", restored: true, commitsWith: "rks_plan" });
    expect(head(root)).toBe(before);
    expect(currentBranch(root)).toBe("staging");
    expect(onDisk(root, "post-extra.txt")).toBe(true);
  }, TEST_TIMEOUT);

  it("AC5: with no hook the exec phase-reset commit lands one commit holding only the note", () => {
    const { root } = makeNoteRepo("reset-no-hook");
    const before = head(root);
    const out = resetNote(root);
    expect(out).toMatchObject({ attempted: true, committed: true, branch: "staging", path: NOTE_REL });
    expect(out.commitId).toBe(head(root).slice(0, 7));
    expect(git(root, ["rev-parse", "HEAD^"])).toBe(before);
    expect(git(root, ["diff-tree", "--no-commit-id", "--name-only", "-r", "HEAD"])).toBe(NOTE_REL);
  }, TEST_TIMEOUT);

  it("AC6: a pre-commit hook that exits 1 still refuses all three commits", async () => {
    const reset = makeNoteRepo("refuse-reset");
    hook(reset.root, "pre-commit", ["exit 1"]);
    const resetBefore = head(reset.root);
    const resetOut = resetNote(reset.root);
    const ship = makeRepo("refuse-ship", { remote: true });
    hook(ship.root, "pre-commit", ["exit 1"]);
    const shipBefore = head(ship.root);
    write(ship.root, "a.txt", "a2\n");
    const shipOut = await prepare(ship.root, { files: ["a.txt"] });
    const noteRepo = makeNoteRepo("refuse-note", { remote: true });
    hook(noteRepo.root, "pre-commit", ["exit 1"]);
    const noteBefore = head(noteRepo.root);
    const noteOut = commitAndPushNote(noteRepo.root, NOTE_REL, "staging", "chore: note");
    expect(resetOut).toMatchObject({ committed: false, step: "commit" });
    expect(head(reset.root)).toBe(resetBefore);
    expect(shipOut.committed).not.toBe(true);
    expect(shipOut.error).toContain("Failed to commit");
    expect(head(ship.root)).toBe(shipBefore);
    expect(noteOut.ok).toBe(false);
    expect(noteOut.error).toContain("git commit of story note failed");
    expect(head(noteRepo.root)).toBe(noteBefore);
  }, TEST_TIMEOUT);

  it("AC7: a pre-commit hook that stages a path makes prepare_and_push refuse before any push and restore the branch", async () => {
    const { root, bare } = makeRepo("ship-pre-commit", { remote: true });
    hook(root, "pre-commit", STAGE_EXTRA);
    const before = head(root);
    write(root, "a.txt", "a2\n");
    const res = await prepare(root, { files: ["a.txt"] });
    expect(res.error).toContain("hook-extra.txt");
    expect(res).toMatchObject({ pushed: false, reason: "landed_extra_paths", restored: true });
    expect(res.committed).not.toBe(true);
    expect(remoteHead(bare, BRANCH)).toBeNull();
    expect(currentBranch(root)).toBe(BRANCH);
    expect(head(root)).toBe(before);
    expect(read(root, "a.txt")).toBe("a2\n");
    expect(onDisk(root, "hook-extra.txt")).toBe(true);
  }, TEST_TIMEOUT);

  it("AC8: a post-commit hook extra commit makes prepare_and_push refuse before any push", async () => {
    const { root, bare } = makeRepo("ship-post-commit", { remote: true });
    hook(root, "post-commit", EXTRA_COMMIT);
    const before = head(root);
    write(root, "a.txt", "a2\n");
    const res = await prepare(root, { files: ["a.txt"] });
    expect(typeof res.error).toBe("string");
    expect(res).toMatchObject({ pushed: false, reason: "landed_extra_commits" });
    expect(remoteHead(bare, BRANCH)).toBeNull();
    expect(head(root)).toBe(before);
  }, TEST_TIMEOUT);

  it("AC9: with no hook prepare_and_push commits and pushes as today, and skips the push for a local-only target", async () => {
    const remote = makeRepo("ship-remote", { remote: true });
    write(remote.root, "a.txt", "a2\n");
    const pushed = await prepare(remote.root, { files: ["a.txt"] });
    const local = makeRepo("ship-local");
    write(local.root, "a.txt", "a2\n");
    const localRes = await prepare(local.root, { files: ["a.txt"] });
    expect(pushed).toMatchObject({ branch: BRANCH, committed: true, pushed: true });
    expect(remoteHead(remote.bare, BRANCH)).toBe(head(remote.root));
    expect(localRes).toMatchObject({ branch: BRANCH, committed: true, pushed: false });
    expect(git(local.root, ["diff-tree", "--no-commit-id", "--name-only", "-r", "HEAD"])).toBe("a.txt");
  }, TEST_TIMEOUT);

  it("AC10: a pre-commit hook that stages a path makes commitAndPushNote refuse before any push", () => {
    const { root, bare } = makeNoteRepo("note-pre-commit", { remote: true });
    hook(root, "pre-commit", STAGE_EXTRA);
    const before = head(root);
    const remoteBefore = remoteHead(bare, "staging");
    const res = commitAndPushNote(root, NOTE_REL, "staging", "chore: note");
    expect(res).toMatchObject({ ok: false, pushed: false, reason: "landed_extra_paths" });
    expect(res.extraPaths).toEqual(["hook-extra.txt"]);
    expect(remoteHead(bare, "staging")).toBe(remoteBefore);
    expect(head(root)).toBe(before);
    expect(currentBranch(root)).toBe("staging");
  }, TEST_TIMEOUT);

  it("AC11: with no hook commitAndPushNote commits and pushes the note as today", () => {
    const { root, bare } = makeNoteRepo("note-no-hook", { remote: true });
    const before = head(root);
    const res = commitAndPushNote(root, NOTE_REL, "staging", "chore: note");
    expect(res.ok).toBe(true);
    expect(res.commitId).toBe(git(root, ["rev-parse", "--short", "HEAD"]));
    expect(git(root, ["rev-parse", "HEAD^"])).toBe(before);
    expect(remoteHead(bare, "staging")).toBe(head(root));
  }, TEST_TIMEOUT);

  it("AC12: each verify refusal writes exactly one console.error line naming the reason, the extra paths and restored=true", async () => {
    const reset = makeNoteRepo("log-reset");
    hook(reset.root, "pre-commit", STAGE_EXTRA);
    const ship = makeRepo("log-ship", { remote: true });
    hook(ship.root, "pre-commit", STAGE_EXTRA);
    write(ship.root, "a.txt", "a2\n");
    const noteRepo = makeNoteRepo("log-note", { remote: true });
    hook(noteRepo.root, "pre-commit", STAGE_EXTRA);
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const resetOut = resetNote(reset.root);
    const shipOut = await prepare(ship.root, { files: ["a.txt"] });
    const noteOut = commitAndPushNote(noteRepo.root, NOTE_REL, "staging", "chore: note");
    const lines = errSpy.mock.calls.map((c) => c.map(String).join(" "));
    errSpy.mockRestore();
    const execLines = lines.filter((l) => l.startsWith("[rks.exec]") && l.includes("refused at verify"));
    const shipLines = lines.filter((l) => l.startsWith("[rks.ship]") && l.includes("refused at verify"));
    const noteLines = lines.filter((l) => l.startsWith("[guardrails]") && l.includes("refused at verify"));
    expect(resetOut).toMatchObject({ committed: false, step: "verify", reason: "landed_extra_paths", restored: true });
    expect(shipOut).toMatchObject({ pushed: false, reason: "landed_extra_paths", restored: true });
    expect(noteOut).toMatchObject({ ok: false, reason: "landed_extra_paths", restored: true });
    expect(execLines).toHaveLength(1);
    expect(execLines[0]).toContain("reason=landed_extra_paths");
    expect(execLines[0]).toContain("hook-extra.txt");
    expect(execLines[0]).toContain("restored=true");
    expect(shipLines).toHaveLength(1);
    expect(shipLines[0]).toContain("reason=landed_extra_paths");
    expect(shipLines[0]).toContain("hook-extra.txt");
    expect(shipLines[0]).toContain("restored=true");
    expect(noteLines).toHaveLength(1);
    expect(noteLines[0]).toContain("reason=landed_extra_paths");
    expect(noteLines[0]).toContain("hook-extra.txt");
    expect(noteLines[0]).toContain("restored=true");
  }, TEST_TIMEOUT);

  it("AC12: a failed restore is logged with restored=false and the restoreError", async () => {
    // The post-commit hook leaves HEAD on another branch, so restoreBranchTo observes the wrong branch and resets nothing.
    const moveHead = ["git branch hook-moved", "git symbolic-ref HEAD refs/heads/hook-moved"];
    const reset = makeNoteRepo("unrestored-reset");
    hook(reset.root, "pre-commit", STAGE_EXTRA);
    hook(reset.root, "post-commit", moveHead);
    const ship = makeRepo("unrestored-ship", { remote: true });
    hook(ship.root, "pre-commit", STAGE_EXTRA);
    hook(ship.root, "post-commit", moveHead);
    write(ship.root, "a.txt", "a2\n");
    const noteRepo = makeNoteRepo("unrestored-note", { remote: true });
    hook(noteRepo.root, "pre-commit", STAGE_EXTRA);
    hook(noteRepo.root, "post-commit", moveHead);
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const resetOut = resetNote(reset.root);
    const shipOut = await prepare(ship.root, { files: ["a.txt"] });
    const noteOut = commitAndPushNote(noteRepo.root, NOTE_REL, "staging", "chore: note");
    const lines = errSpy.mock.calls.map((c) => c.map(String).join(" "));
    errSpy.mockRestore();
    const execLines = lines.filter((l) => l.startsWith("[rks.exec]") && l.includes("refused at verify"));
    const shipLines = lines.filter((l) => l.startsWith("[rks.ship]") && l.includes("refused at verify"));
    const noteLines = lines.filter((l) => l.startsWith("[guardrails]") && l.includes("refused at verify"));
    expect(resetOut).toMatchObject({ committed: false, step: "verify", reason: "landed_extra_paths", restored: false });
    expect(resetOut.restoreError).toContain("nothing was reset");
    expect(shipOut).toMatchObject({ pushed: false, reason: "landed_extra_paths", restored: false });
    expect(shipOut.restoreError).toContain("nothing was reset");
    expect(noteOut).toMatchObject({ ok: false, pushed: false, reason: "landed_extra_paths", restored: false });
    expect(noteOut.restoreError).toContain("nothing was reset");
    expect(execLines).toHaveLength(1);
    expect(execLines[0]).toContain("restored=false");
    expect(execLines[0]).toContain(resetOut.restoreError);
    expect(shipLines).toHaveLength(1);
    expect(shipLines[0]).toContain("restored=false");
    expect(shipLines[0]).toContain(shipOut.restoreError);
    expect(noteLines).toHaveLength(1);
    expect(noteLines[0]).toContain("restored=false");
    expect(noteLines[0]).toContain(noteOut.restoreError);
  }, TEST_TIMEOUT);

  it("AC12: with no hook none of the three commits writes a refused at verify line", async () => {
    const reset = makeNoteRepo("quiet-reset");
    const ship = makeRepo("quiet-ship", { remote: true });
    write(ship.root, "a.txt", "a2\n");
    const noteRepo = makeNoteRepo("quiet-note", { remote: true });
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const resetOut = resetNote(reset.root);
    const shipOut = await prepare(ship.root, { files: ["a.txt"] });
    const noteOut = commitAndPushNote(noteRepo.root, NOTE_REL, "staging", "chore: note");
    const lines = errSpy.mock.calls.map((c) => c.map(String).join(" "));
    errSpy.mockRestore();
    expect(resetOut.committed).toBe(true);
    expect(shipOut).toMatchObject({ committed: true, pushed: true });
    expect(noteOut.ok).toBe(true);
    expect(lines.filter((l) => l.includes("refused at verify"))).toEqual([]);
  }, TEST_TIMEOUT);
});
