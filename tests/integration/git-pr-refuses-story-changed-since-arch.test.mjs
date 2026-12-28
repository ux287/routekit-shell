/**
 * backlog.fix.ship-refuses-story-changed-since-arch (AC9): runGitPR, which rks_staging_pr and rks_ship
 * reach, re-checks the story against its ARCH approval before it marks the story implemented. Drives
 * the real runGitPR against a temp repo with no origin, so a refusal is observable as nothing marked,
 * archived or committed, and the unlinked path as reaching the push, which fails for want of an origin.
 */
import { describe, it, expect, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

import { runGitPR } from "../../packages/mcp-rks/src/server/git/git-workflow.mjs";
import { parseFrontmatter } from "../../packages/mcp-rks/src/shared/frontmatter.mjs";
import {
  ARCH_SUBJECT_VERSION,
  noteSubjectDigest,
  storyChangedSinceArchAtShip,
} from "../../packages/mcp-rks/src/workflow/arch-verdict.mjs";

const STORY_ID = "backlog.fix.fixture";
const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "test",
  GIT_AUTHOR_EMAIL: "test@test.com",
  GIT_COMMITTER_NAME: "test",
  GIT_COMMITTER_EMAIL: "test@test.com",
};
// An ARCH approval whose recorded arch_subject matches no digest of this note.
const STALE_SUBJECT_NOTE = [
  "---",
  `id: "${STORY_ID}"`,
  `phase: "executed"`,
  `arch_verdict: "approved"`,
  `arch_subject: "${"0".repeat(32)}"`,
  `arch_subject_version: "2"`,
  "---",
  "",
  "## Problem",
  "",
].join("\n");

/** Every subprocess spawn in this file carries an explicit timeout. */
function git(cwd, args) {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", timeout: 15_000, env: GIT_ENV });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
  return r.stdout.trim();
}

/** A repo on a feature branch with no origin. A null noteText leaves the story note out. */
function makeRepo(noteText) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rks-gitpr-arch-"));
  fs.mkdirSync(path.join(dir, "notes"), { recursive: true });
  fs.writeFileSync(path.join(dir, ".gitignore"), ".rks/\n.routekit/\n");
  fs.writeFileSync(path.join(dir, "README.md"), "# test\n");
  if (noteText !== null) fs.writeFileSync(path.join(dir, "notes", `${STORY_ID}.md`), noteText);
  git(dir, ["init", "-q", "-b", "staging"]);
  git(dir, ["config", "user.email", "test@test.com"]);
  git(dir, ["config", "user.name", "test"]);
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "-m", "init"]);
  git(dir, ["checkout", "-q", "-b", "rks/test-branch"]);
  fs.writeFileSync(path.join(dir, "feature.txt"), "feature\n");
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "-m", "feat: work"]);
  return dir;
}

const notePath = (dir) => path.join(dir, "notes", `${STORY_ID}.md`);
const archivedPath = (dir) => path.join(dir, "notes", "backlog.z_implemented.fix.fixture.md");

describe("runGitPR re-checks the story against its ARCH approval", () => {
  let dir;
  afterEach(() => {
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  it("refuses before marking the story implemented when its approved subject no longer matches", async () => {
    dir = makeRepo(STALE_SUBJECT_NOTE);
    const head = git(dir, ["rev-parse", "HEAD"]);

    const result = await runGitPR({ projectRoot: dir, targetBranch: "staging", problemId: STORY_ID, projectId: "test-project" });

    expect({ ok: result.ok, reason: result.reason }).toEqual({ ok: false, reason: "story_changed_since_arch" });
    expect(String(result.error)).toContain(STORY_ID);
    expect(fs.readFileSync(notePath(dir), "utf8")).toBe(STALE_SUBJECT_NOTE);
    expect(fs.existsSync(archivedPath(dir))).toBe(false);
    expect(git(dir, ["rev-parse", "HEAD"])).toBe(head);
    expect(git(dir, ["status", "--porcelain"])).toBe("");
  });

  it("refuses, fail closed, when the story note is missing", async () => {
    dir = makeRepo(null);
    const head = git(dir, ["rev-parse", "HEAD"]);

    const result = await runGitPR({ projectRoot: dir, targetBranch: "staging", problemId: STORY_ID, projectId: "test-project" });

    expect({ ok: result.ok, reason: result.reason }).toEqual({ ok: false, reason: "story_changed_since_arch" });
    expect(result.failedClosed).toBe(true);
    expect(fs.existsSync(archivedPath(dir))).toBe(false);
    expect(git(dir, ["rev-parse", "HEAD"])).toBe(head);
  });

  it("re-checks the archived counterpart when only it exists, refusing a stale approval", async () => {
    dir = makeRepo(null);
    fs.writeFileSync(archivedPath(dir), STALE_SUBJECT_NOTE);
    git(dir, ["add", "-A"]);
    git(dir, ["commit", "-q", "-m", "docs: stale approval on the archived note"]);
    const head = git(dir, ["rev-parse", "HEAD"]);

    const result = await runGitPR({ projectRoot: dir, targetBranch: "staging", problemId: STORY_ID, projectId: "test-project" });

    expect({ ok: result.ok, reason: result.reason, failedClosed: result.failedClosed })
      .toEqual({ ok: false, reason: "story_changed_since_arch", failedClosed: false });
    expect(String(result.error)).toContain(STORY_ID);
    expect(fs.readFileSync(archivedPath(dir), "utf8")).toBe(STALE_SUBJECT_NOTE);
    expect(git(dir, ["rev-parse", "HEAD"])).toBe(head);
  });

  it("passes an archived counterpart with no ARCH approval on to the existing handling, reaching the push", async () => {
    dir = makeRepo(null);
    fs.writeFileSync(archivedPath(dir), '---\nid: "backlog.z_implemented.fix.fixture"\n---\n\nbody\n');
    git(dir, ["add", "-A"]);
    git(dir, ["commit", "-q", "-m", "docs: archived note"]);

    const result = await runGitPR({ projectRoot: dir, targetBranch: "staging", problemId: STORY_ID, projectId: "test-project" });

    expect(result.reason).toBeUndefined();
    expect(String(result.error)).toMatch(/^Push failed/);
  });

  it("refuses, fail closed, when the story note frontmatter cannot be parsed", async () => {
    const unparseable = ["---", `id: "${STORY_ID}"`, "arch_verdict: [unclosed", "---", "", "## Problem", ""].join("\n");
    dir = makeRepo(unparseable);
    const head = git(dir, ["rev-parse", "HEAD"]);

    const result = await runGitPR({ projectRoot: dir, targetBranch: "staging", problemId: STORY_ID, projectId: "test-project" });

    expect({ ok: result.ok, reason: result.reason, failedClosed: result.failedClosed })
      .toEqual({ ok: false, reason: "story_changed_since_arch", failedClosed: true });
    expect(String(result.error)).toContain(STORY_ID);
    expect(fs.readFileSync(notePath(dir), "utf8")).toBe(unparseable);
    expect(fs.existsSync(archivedPath(dir))).toBe(false);
    expect(git(dir, ["rev-parse", "HEAD"])).toBe(head);
  });

  it("passes a live note whose approval still matches on to updateBacklogStatus, reaching the push", async () => {
    const lines = (extra) => ["---", `id: "${STORY_ID}"`, "status: ready", ...extra, "---", "", "## Problem", ""].join("\n");
    const digest = noteSubjectDigest(parseFrontmatter(lines([])));
    const approvedNote = lines([
      `arch_verdict: "approved"`,
      `arch_subject: "${digest}"`,
      `arch_subject_version: "${ARCH_SUBJECT_VERSION}"`,
    ]);
    // Precondition: the approval recorded on this note still matches it.
    expect(storyChangedSinceArchAtShip(parseFrontmatter(approvedNote), STORY_ID).changed).toBe(false);
    dir = makeRepo(approvedNote);

    const result = await runGitPR({ projectRoot: dir, targetBranch: "staging", problemId: STORY_ID, projectId: "test-project" });

    expect(result.reason).toBeUndefined();
    expect(String(result.error)).toMatch(/^Push failed/);
    // updateBacklogStatus ran: the live note was marked implemented and renamed to its archived counterpart.
    expect(fs.existsSync(notePath(dir))).toBe(false);
    expect(fs.existsSync(archivedPath(dir))).toBe(true);
  });

  it("leaves an unlinked PR unchanged, so with no problemId it reaches the push", async () => {
    dir = makeRepo(STALE_SUBJECT_NOTE);

    const result = await runGitPR({ projectRoot: dir, targetBranch: "staging", reason: "hotfix", projectId: "test-project" });

    expect(result.reason).toBeUndefined();
    expect(result.ok).toBe(false);
    expect(String(result.error)).toMatch(/^Push failed/);
    expect(fs.readFileSync(notePath(dir), "utf8")).toBe(STALE_SUBJECT_NOTE);
  });
});
