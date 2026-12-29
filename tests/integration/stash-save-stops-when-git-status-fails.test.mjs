// backlog.fix.stash-save-stops-when-git-status-fails: rks_stash save stops when the check for changed
// protected files cannot be done. Real temp git repos; child_process.spawnSync is a pass-through that,
// while `fault.on` is set, records the git calls and lets `fault.answer` stand in for git.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { makeTempDir, initGitRepo, writeFile } from "../helpers/tmp.mjs";

const fault = vi.hoisted(() => ({ on: false, calls: [], answer: null }));

vi.mock("child_process", async (importOriginal) => {
  const actual = await importOriginal();
  const faulty = (cmd, args, opts) => {
    if (fault.on && cmd === "git" && Array.isArray(args)) {
      fault.calls.push(args);
      const answer = fault.answer?.(args);
      if (answer) return answer;
    }
    return actual.spawnSync(cmd, args, opts);
  };
  return { ...actual, default: { ...actual, spawnSync: faulty }, spawnSync: faulty };
});

const { runGitStash } = await import("../../packages/mcp-rks/src/server/git/git-core.mjs");

const SETTINGS = ".claude/settings.json";
const APP = "src/app.mjs";
const ORIGINAL = "original\n";
const EDITED = "edited\n";

const answerOf = (over) => ({ status: null, signal: null, stdout: "", stderr: "", ...over });
const spawnError = (code) => Object.assign(new Error(`spawnSync git ${code}`), { code });
const EXITED = answerOf({ status: 128, stderr: "fatal: injected failure\n" });
const onStatus = (answer) => (args) => (args.includes("status") ? answer : null);

let dir;
let errSpy;

function git(args) {
  const r = spawnSync("git", args, { cwd: dir, encoding: "utf8", timeout: 15_000 });
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
  return r.stdout;
}

const edit = (rel) => writeFile(path.join(dir, rel), EDITED);
const read = (rel) => fs.readFileSync(path.join(dir, rel), "utf8");
const stashList = () => git(["stash", "list"]);
const pushCount = () => fault.calls.filter((args) => args.includes("stash") && args.includes("push")).length;

async function stash(action, answer, extra = {}) {
  fault.calls = [];
  fault.answer = answer;
  fault.on = true;
  try {
    return await runGitStash({ projectRoot: dir, action, ...extra });
  } finally {
    fault.on = false;
  }
}

beforeEach(() => {
  fault.on = false;
  errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  dir = fs.realpathSync(makeTempDir("stash-status-fails"));
  initGitRepo(dir, { branch: "staging" });
  git(["config", "user.email", "stash-status@example.com"]);
  git(["config", "user.name", "Stash Status"]);
  git(["config", "commit.gpgsign", "false"]);
  git(["config", "core.hooksPath", ".git/hooks"]);
  for (const rel of [SETTINGS, APP]) writeFile(path.join(dir, rel), ORIGINAL);
  git(["add", "-A"]);
  git(["commit", "-q", "-m", "init"]);
});

afterEach(() => {
  fault.on = false;
  errSpy.mockRestore();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("rks_stash save stops when the protected-file check fails", () => {
  it("stops when git status exits non-zero, with and without includeUntracked", async () => {
    edit(SETTINGS);
    const plain = await stash("save", onStatus(EXITED));
    expect(plain.ok).toBe(false);
    expect(pushCount()).toBe(0);
    const untracked = await stash("save", onStatus(EXITED), { includeUntracked: true });
    expect(untracked.ok).toBe(false);
    expect(pushCount()).toBe(0);
    expect(stashList()).toBe("");
    expect(read(SETTINGS)).toBe(EDITED);
  });

  it("stops when git status is killed, cannot start or prints too much", async () => {
    edit(SETTINGS);
    const failures = [
      ["SIGKILL", answerOf({ signal: "SIGKILL" })],
      ["ENOENT", answerOf({ error: spawnError("ENOENT") })],
      ["ENOBUFS", answerOf({ signal: "SIGTERM", stdout: "?? bulk/\0", error: spawnError("ENOBUFS") })],
    ];
    const outcomes = [];
    for (const [reason, answer] of failures) {
      const res = await stash("save", onStatus(answer));
      outcomes.push({ ok: res.ok, namesReason: String(res.error).includes(reason), pushes: pushCount() });
    }
    expect(outcomes).toEqual(failures.map(() => ({ ok: false, namesReason: true, pushes: 0 })));
    expect(stashList()).toBe("");
    expect(read(SETTINGS)).toBe(EDITED);
  });

  it("stops when git status prints too much but still exits with code 0", async () => {
    edit(SETTINGS);
    const answer = answerOf({ status: 0, stdout: "?? bulk/\0", error: spawnError("ENOBUFS") });
    const res = await stash("save", onStatus(answer));
    expect(res.ok).toBe(false);
    expect(res.error).toContain("ENOBUFS");
    expect(pushCount()).toBe(0);
    expect(read(SETTINGS)).toBe(EDITED);
  });

  it("stops when the repository root cannot be confirmed", async () => {
    edit(SETTINGS);
    // Only the first root check fails, so the later git calls of a save that goes on would succeed.
    let failed = false;
    const res = await stash("save", (args) => {
      if (failed || !args.includes("--show-toplevel")) return null;
      failed = true;
      return EXITED;
    });
    expect(failed).toBe(true);
    expect(res.ok).toBe(false);
    expect(res.error).toContain("injected failure");
    expect(pushCount()).toBe(0);
    expect(stashList()).toBe("");
    expect(read(SETTINGS)).toBe(EDITED);
  });

  it("says the check could not be done, why, and that nothing was stashed", async () => {
    edit(APP);
    const res = await stash("save", onStatus(EXITED));
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/protected/i);
    expect(res.error).toMatch(/could not/i);
    expect(res.error).toContain("fatal: injected failure");
    expect(res.error).toMatch(/nothing was stashed/i);
  });

  it("still runs list, apply, pop and drop while git status fails", async () => {
    edit(APP);
    git(["stash", "push", "-q"]);
    const listed = await stash("list", onStatus(EXITED));
    expect(listed.ok).toBe(true);
    expect(listed.stashes).toHaveLength(1);

    const applied = await stash("apply", onStatus(EXITED));
    expect(applied.ok).toBe(true);
    expect(read(APP)).toBe(EDITED);

    git(["checkout", "--", "."]);
    const popped = await stash("pop", onStatus(EXITED));
    expect(popped.ok).toBe(true);
    expect(read(APP)).toBe(EDITED);
    expect(stashList()).toBe("");

    git(["stash", "push", "-q"]);
    const dropped = await stash("drop", onStatus(EXITED));
    expect(dropped.ok).toBe(true);
    expect(stashList()).toBe("");
    expect(read(APP)).toBe(ORIGINAL);
  });
});
