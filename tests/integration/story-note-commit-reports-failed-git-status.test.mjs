// backlog.fix.story-note-commit-reports-failed-git-status: when the note commit's own git status fails,
// commitAndPushNote, the off-rail ship and rks_phase_repair say so. Real temp git repos with a bare
// origin. child_process is a pass-through that, while `fault.root` is set, records the git commands run
// in the fixture and fails only the note commit's git status. Every fixture spawn is bounded.
import { describe, it, expect, vi, afterEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { z } from "zod";
import { makeTempDir, initGitRepo, writeFile } from "../helpers/tmp.mjs";
import { approvedEditBlocks } from "../helpers/approved-edit-block.mjs";

const fault = vi.hoisted(() => ({ root: null, answer: null, hits: 0, seen: [] }));
const repairProject = vi.hoisted(() => ({ root: null }));

vi.mock("child_process", async (importOriginal) => {
  const actual = await importOriginal();
  // Only the note commit limits git status to paths, so no other git status matches.
  const NOTE_STATUS = /^git status --porcelain (-z --untracked-files=all )?-- /;
  const spawn = (cmd, args, opts) => {
    if (!fault.root || cmd !== "git" || opts?.cwd !== fault.root) return actual.spawnSync(cmd, args, opts);
    const line = [cmd, ...args].join(" ");
    fault.seen.push(line);
    if (!fault.answer || !NOTE_STATUS.test(line)) return actual.spawnSync(cmd, args, opts);
    fault.hits += 1;
    return { status: null, signal: null, stdout: "", stderr: "", ...fault.answer };
  };
  return { ...actual, spawnSync: spawn, default: { ...actual, spawnSync: spawn } };
});

// rks_phase_repair finds its project through the registry. Every other caller gets the real function.
vi.mock("../../packages/mcp-rks/src/server/project.mjs", async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    loadContext: async (id) => (repairProject.root
      ? { record: { id, root: repairProject.root }, projectJson: { branches: { integration: "staging" } } }
      : actual.loadContext(id)),
  };
});

const { commitAndPushNote, guardrailsOff, guardrailsOn, writeTruncatedReviewRecord } = await import("../../packages/mcp-rks/src/server/guardrails-audit.mjs");
const { createHandlerRegistry } = await import("../../packages/mcp-rks/src/server/handlers/registry.mjs");
const { registerGovernanceHandlers } = await import("../../packages/mcp-rks/src/server/handlers/governance.mjs");

const TEST_TIMEOUT = 120_000;
const STORY_ID = "backlog.fix.fixture";
const LIVE = `notes/${STORY_ID}.md`;
const ARCHIVED = "notes/backlog.z_implemented.fix.fixture.md";
const RECORD = `.rks/state/truncated-review/${STORY_ID}.json`;
// backlog.feat.guard-change-refused-before-build: the fixture target moved off packages/mcp-rks/, which is
// rks-owned in a child fixture (AC43, guard_change_in_child), to a path in neither guard list.
const IN_SCOPE = "packages/app/src/example.mjs";
const EDITED = "edited in the session\n";
const CAUSE = "injected git failure";
const CHANGING = /^git (add|commit|push)( |$)/;

const spawnError = (code) => Object.assign(new Error(`spawnSync git ${code}`), { code });
const EXIT = { label: "exit", answer: { status: 128, stderr: `fatal: ${CAUSE}\n` }, cause: CAUSE };
const SILENT_EXIT = { label: "exit without output", answer: { status: 128 }, cause: "128" };
const KILLED = { label: "killed", answer: { signal: "SIGKILL" }, cause: "SIGKILL" };
const TIMED_OUT = { label: "timed out", answer: { signal: "SIGTERM", error: spawnError("ETIMEDOUT") }, cause: "ETIMEDOUT" };
const NOT_STARTED = { label: "not started", answer: { error: spawnError("ENOENT") }, cause: "ENOENT" };
const FAILURES = [EXIT, SILENT_EXIT, KILLED, TIMED_OUT, NOT_STARTED];
// git can print part of its answer before it fails.
const PARTIAL = [EXIT, TIMED_OUT].map((kind) => ({ ...kind, answer: { ...kind.answer, stdout: ` M ${LIVE}\n` } }));

function git(cwd, args) {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", timeout: 15_000 });
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
  return r.stdout.trim();
}

const dirs = [];
function tempDir(tag) {
  const dir = fs.realpathSync(makeTempDir(tag));
  dirs.push(dir);
  return dir;
}

const at = (repo, rel) => path.join(repo.dir, rel);
const read = (repo, rel) => fs.readFileSync(at(repo, rel), "utf8");

/** A repo on staging with a bare origin and one ARCH-approved story. `lastMessage` adds a second commit. */
function makeRepo({ files = {}, lastMessage = null } = {}) {
  const dir = tempDir("note-commit-status");
  const bare = tempDir("note-commit-status-origin");
  const put = (rel, body) => writeFile(path.join(dir, rel), body);
  put(".gitignore", ".rks/\n.routekit/hooks.bak/\n");
  put(LIVE, [
    "---", `id: "${STORY_ID}"`, 'title: "T"', 'phase: "arch-approved"',
    "targetFiles:", `  - path: "${IN_SCOPE}"`, '    op: "edit"', "---", "", "## Problem", "",
    // backlog.fix.offrail-fixture-approved-blocks-integration: ship() commits IN_SCOPE and then writes EDITED;
    // the note approves exactly that. Callers that commit no IN_SCOPE carry no block.
    ...(typeof files[IN_SCOPE] === "string" ? [approvedEditBlocks([{ path: IN_SCOPE, base: files[IN_SCOPE], written: EDITED }])] : []),
  ].join("\n"));
  for (const [rel, body] of Object.entries(files)) put(rel, body);
  initGitRepo(bare, { branch: "staging", bare: true });
  initGitRepo(dir, { branch: "staging" });
  git(dir, ["config", "user.email", "fixture@example.com"]);
  git(dir, ["config", "user.name", "Fixture"]);
  git(dir, ["config", "commit.gpgsign", "false"]);
  git(dir, ["config", "core.hooksPath", ".git/hooks"]);
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "-m", "baseline"]);
  if (lastMessage) {
    put("work.txt", "work\n");
    git(dir, ["add", "-A"]);
    git(dir, ["commit", "-q", "-m", lastMessage]);
  }
  git(dir, ["remote", "add", "origin", bare]);
  git(dir, ["push", "-q", "-u", "origin", "staging"]);
  return { dir, bare, base: git(dir, ["rev-parse", "HEAD"]) };
}

/** Runs `run` while the note commit's git status gives `answer`. A null answer only records. */
async function withFault(repo, answer, run) {
  Object.assign(fault, { root: repo.dir, answer, hits: 0, seen: [] });
  try {
    return await run();
  } finally {
    fault.root = null;
  }
}

/** What the call left behind, read back from git. */
const leftBehind = (repo) => ({
  changing: fault.seen.filter((line) => CHANGING.test(line)),
  headMoved: git(repo.dir, ["rev-parse", "HEAD"]) !== repo.base,
  originMoved: git(repo.bare, ["rev-parse", "staging"]) !== repo.base,
  staged: git(repo.dir, ["diff", "--cached", "--name-only"]),
  dirty: git(repo.dir, ["status", "--porcelain"]) !== "",
});

/** Changes the note as its caller would: in place for one path, moved to z_implemented for a list. */
function changeNote(repo, list) {
  fs.writeFileSync(at(repo, LIVE), read(repo, LIVE).replace("arch-approved", "integrated"));
  if (list) fs.renameSync(at(repo, LIVE), at(repo, ARCHIVED));
}

const commitNote = (repo, answer, list) => withFault(repo, answer, () => commitAndPushNote(
  repo.dir, list ? [at(repo, LIVE), at(repo, ARCHIVED)] : at(repo, LIVE), "staging", "chore: advance the note",
));

/** Runs one failing note commit and reports it in the shape of refused(kind). */
async function attempt(kind, list) {
  const repo = makeRepo();
  changeNote(repo, list);
  const res = await commitNote(repo, kind.answer, list);
  return {
    label: kind.label,
    hits: fault.hits,
    ok: res.ok,
    skipped: res.skipped === true,
    saysNotDirty: JSON.stringify(res).includes("not dirty"),
    commitId: res.commitId ?? null,
    namesStatus: String(res.error).includes("git status"),
    namesCause: String(res.error).includes(kind.cause),
    ...leftBehind(repo),
  };
}
const refused = (kind) => ({
  label: kind.label, hits: 1, ok: false, skipped: false, saysNotDirty: false, commitId: null, namesStatus: true, namesCause: true,
  changing: [], headMoved: false, originMoved: false, staged: "", dirty: true,
});

/** Opens an off-rail session, edits the story's file and ships it. */
async function ship(answer) {
  const repo = makeRepo({
    files: {
      ".routekit/hooks/write/w.mjs": "export default {};\n",
      ".routekit/hooks/read/r.mjs": "export default {};\n",
      ".routekit/hooks/system/s.mjs": "export default {};\n",
      ".routekit/hooks-manifest.json": JSON.stringify({
        hooks: [{ name: "w", tier: "write" }, { name: "r", tier: "read" }, { name: "s", tier: "system" }],
      }),
      ".rks/review-policy.yaml": "enabled: false\noffRail: advisory\n",
      [IN_SCOPE]: "original\n",
    },
  });
  const off = await guardrailsOff(repo.dir, "t", "all", STORY_ID, "test-project");
  if (!off.ok) throw new Error(`fixture could not open a session: ${JSON.stringify(off)}`);
  fs.writeFileSync(at(repo, IN_SCOPE), EDITED);
  const res = await withFault(repo, answer, () => guardrailsOn(repo.dir, {}, "test-project"));
  return { repo, res, noteSteps: (res.shipSteps || []).filter((s) => s.step === "ship-note") };
}

/** Runs rks_phase_repair on a shipped story whose review left a record. */
async function repair(answer) {
  const repo = makeRepo({ lastMessage: `feat(off-rail): work\n\nSession: abc\nStory: ${STORY_ID}` });
  const written = writeTruncatedReviewRecord(repo.dir, STORY_ID, { reason: "ac_coverage_truncated_diff", unseenFiles: ["src/unseen.mjs"] });
  if (!written.ok) throw new Error(`fixture could not write the review record: ${written.error}`);
  const record = read(repo, RECORD);
  const registry = createHandlerRegistry();
  const any = () => z.object({}).passthrough();
  const unused = () => { throw new Error("rks_phase_repair does not use this helper"); };
  registerGovernanceHandlers(
    registry,
    {
      guardrailsOffSchema: any(), guardrailsOnSchema: any(), guardrailsAbortSchema: any(), guardrailsStatusSchema: any(),
      phaseRepairSchema: any(), archVerdictSchema: any(), governorInitSchema: any(), governorEndSchema: any(),
    },
    {
      getDendronContext: unused, assertNotesDir: unused, notePathFromFilename: unused,
      commitDendronWriteResult: unused, reconcileActiveScopeOnInit: unused,
    },
  );
  const args = { projectId: "repair-fixture", storyId: STORY_ID };
  repairProject.root = repo.dir;
  const out = await withFault(repo, answer, () => registry.lookupHandler("rks_phase_repair")(args, Object.freeze({ tool: "rks_phase_repair", args })));
  return { repo, record, res: JSON.parse(out.content[0].text) };
}

afterEach(() => {
  fault.root = null;
  repairProject.root = null;
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

describe("the story note commit reports a failed git status", () => {
  it("returns an error for one note path, however git status fails", async () => {
    const rows = [];
    for (const kind of FAILURES) rows.push(await attempt(kind, false));
    expect(rows).toEqual(FAILURES.map(refused));
  }, TEST_TIMEOUT);

  it("returns an error for a list of paths, however git status fails", async () => {
    const rows = [];
    for (const kind of FAILURES) rows.push(await attempt(kind, true));
    expect(rows).toEqual(FAILURES.map(refused));
  }, TEST_TIMEOUT);

  it("commits nothing when git status printed a change and then failed", async () => {
    const rows = [];
    for (const kind of PARTIAL) rows.push(await attempt(kind, false));
    expect(rows).toEqual(PARTIAL.map(refused));
  }, TEST_TIMEOUT);

  it("an off-rail ship reports a failed ship-note step and shipped_with_failures", async () => {
    const { repo, res, noteSteps } = await ship(EXIT.answer);
    expect(fault.hits).toBe(1);
    expect(noteSteps).toEqual([{ step: "ship-note", ok: false, error: expect.stringContaining("git status") }]);
    expect(noteSteps[0].error).toContain(CAUSE);
    expect(res.failedShipSteps).toContain("ship-note");
    expect(res.shipOutcome).toBe("shipped_with_failures");
    // The code did ship, so this is not a failed ship.
    expect(res.autoShipped).toBe(true);
    expect(res.shipError).toBeUndefined();
    expect(git(repo.bare, ["show", `staging:${IN_SCOPE}`])).toBe(EDITED.trim());
    // The archived note is on disk and not committed.
    expect(git(repo.dir, ["status", "--porcelain", "--untracked-files=all", "--", ARCHIVED])).toBe(`?? ${ARCHIVED}`);
  }, TEST_TIMEOUT);

  it("rks_phase_repair returns the error and keeps the review record file", async () => {
    const { repo, record, res } = await repair(EXIT.answer);
    expect(fault.hits).toBe(1);
    expect(res.repaired).toBe(true);
    expect(res.note.ok).toBe(false);
    expect(res.note.skipped).toBeUndefined();
    expect(res.note.error).toContain("git status");
    expect(res.note.error).toContain(CAUSE);
    // The record was written to the note, so only the failed commit keeps the file.
    expect(res.reviewRecordWrite.ok).toBe(true);
    expect(res.reviewRecordCleared).toBeUndefined();
    expect(read(repo, RECORD)).toBe(record);
    expect(leftBehind(repo)).toEqual({ changing: [], headMoved: false, originMoved: false, staged: "", dirty: true });
  }, TEST_TIMEOUT);

  it("control: an unchanged note is still skipped as not dirty", async () => {
    const rows = [];
    for (const list of [false, true]) {
      const repo = makeRepo();
      rows.push({ res: await commitNote(repo, null, list), ...leftBehind(repo) });
    }
    const skipped = {
      res: { ok: true, skipped: true, reason: "note not dirty" }, changing: [], headMoved: false, originMoved: false, staged: "", dirty: false,
    };
    expect(rows).toEqual([skipped, skipped]);
  }, TEST_TIMEOUT);

  it("control: a changed note is still committed and pushed", async () => {
    const rows = [];
    for (const list of [false, true]) {
      const repo = makeRepo();
      changeNote(repo, list);
      const res = await commitNote(repo, null, list);
      rows.push({
        ok: res.ok,
        isHead: res.commitId === git(repo.dir, ["rev-parse", "--short", "HEAD"]),
        parentIsBase: git(repo.dir, ["rev-parse", "HEAD~1"]) === repo.base,
        pushed: git(repo.bare, ["rev-parse", "staging"]) === git(repo.dir, ["rev-parse", "HEAD"]),
        dirty: leftBehind(repo).dirty,
      });
    }
    const committed = { ok: true, isHead: true, parentIsBase: true, pushed: true, dirty: false };
    expect(rows).toEqual([committed, committed]);
  }, TEST_TIMEOUT);

  it("control: the same off-rail ship commits and pushes the note when git works", async () => {
    const { repo, res, noteSteps } = await ship(null);
    expect(noteSteps).toEqual([{ step: "ship-note", ok: true, commitId: expect.any(String) }]);
    expect(res.failedShipSteps ?? []).not.toContain("ship-note");
    expect(git(repo.bare, ["show", `staging:${ARCHIVED}`])).toContain("integrated");
    expect(git(repo.dir, ["status", "--porcelain", "--", LIVE, ARCHIVED])).toBe("");
  }, TEST_TIMEOUT);

  it("control: the same phase repair commits the note and deletes the record when git works", async () => {
    const { repo, res } = await repair(null);
    expect(res.repaired).toBe(true);
    expect(res.note.ok).toBe(true);
    expect(res.note.commitId).toBe(git(repo.dir, ["rev-parse", "--short", "HEAD"]));
    expect(git(repo.bare, ["show", `staging:${ARCHIVED}`])).toContain("integrated");
    expect(fs.existsSync(at(repo, RECORD))).toBe(false);
  }, TEST_TIMEOUT);
});
