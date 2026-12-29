// backlog.fix.stash-protected-path-check-misreads-first-status-line: the protected-path check behind
// rks_stash save reads the first `git status --porcelain` line in full. Real temp git repos;
// child_process.spawnSync is a pass-through that records the git calls made while `seen.on` is set.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { makeTempDir, initGitRepo, writeFile } from "../helpers/tmp.mjs";

const seen = vi.hoisted(() => ({ on: false, calls: [] }));

vi.mock("child_process", async (importOriginal) => {
  const actual = await importOriginal();
  const recording = (cmd, args, opts) => {
    if (seen.on && cmd === "git" && Array.isArray(args)) seen.calls.push({ args, opts });
    return actual.spawnSync(cmd, args, opts);
  };
  return { ...actual, default: { ...actual, spawnSync: recording }, spawnSync: recording };
});

const { runGit, hasProtectedPathChanges } = await import("../../packages/mcp-rks/src/server/git/git-utils.mjs");
const { runGitStash } = await import("../../packages/mcp-rks/src/server/git/git-core.mjs");

const SETTINGS = ".claude/settings.json";
const HOOK = ".routekit/hooks/guard.mjs";
const PROTECTED = [
  SETTINGS,
  ".routekit/enforcement.yaml",
  ".routekit/git-policy.yaml",
  HOOK,
  ".routekit/read-policy.yaml",
];
// Sorts before every protected path, so its status line comes first.
const EARLIER = ".aaa.txt";
const APP = "src/app.mjs";
// Unprotected, but losing its first character would turn it into a protected path.
const LOOKALIKE = "x.claude/settings.json";
const ORIGINAL = "original\n";
const EDITED = "edited\n";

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

async function save(extra = {}) {
  seen.on = true;
  try {
    return await runGitStash({ projectRoot: dir, action: "save", message: "demo", ...extra });
  } finally {
    seen.on = false;
  }
}

const pushes = () => seen.calls.filter((c) => c.args.includes("stash") && c.args.includes("push"));

beforeEach(() => {
  seen.on = false;
  seen.calls = [];
  errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  dir = fs.realpathSync(makeTempDir("stash-protected-first-line"));
  initGitRepo(dir, { branch: "staging" });
  git(["config", "user.email", "stash-protected@example.com"]);
  git(["config", "user.name", "Stash Protected"]);
  git(["config", "commit.gpgsign", "false"]);
  git(["config", "core.hooksPath", ".git/hooks"]);
  for (const rel of [...PROTECTED, EARLIER, APP, LOOKALIKE]) writeFile(path.join(dir, rel), ORIGINAL);
  git(["add", "-A"]);
  git(["commit", "-q", "-m", "init"]);
});

afterEach(() => {
  seen.on = false;
  errSpy.mockRestore();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("rks_stash save protected-path check reads the first status line", () => {
  it("refuses an unstaged edit that is the only change and runs no stash push", async () => {
    edit(SETTINGS);
    const res = await save();
    expect(res.ok).toBe(false);
    expect(res.error).toBe("Cannot stash changes to protected paths");
    expect(res.details).toBe(`File: ${SETTINGS} (M)`);
    expect(pushes()).toEqual([]);
    expect(git(["stash", "list"])).toBe("");
    expect(read(SETTINGS)).toBe(EDITED);
  });

  it("refuses an unstaged deletion that is the only change and runs no stash push", async () => {
    fs.rmSync(path.join(dir, SETTINGS));
    const res = await save();
    expect(res.ok).toBe(false);
    expect(res.details).toBe(`File: ${SETTINGS} (D)`);
    expect(pushes()).toEqual([]);
    expect(git(["stash", "list"])).toBe("");
    expect(fs.existsSync(path.join(dir, SETTINGS))).toBe(false);
  });

  it("reports the full path and change type for each protected path edited alone", () => {
    const results = PROTECTED.map((rel) => {
      edit(rel);
      const result = hasProtectedPathChanges(dir);
      git(["checkout", "--", "."]);
      return result;
    });
    expect(results).toEqual(PROTECTED.map((file) => ({ hasChanges: true, file, type: "M" })));
    expect(hasProtectedPathChanges(dir)).toEqual({ hasChanges: false });
  });

  it("refuses a protected first line that is followed by unprotected changes", async () => {
    edit(SETTINGS);
    edit(APP);
    const res = await save();
    expect(res.ok).toBe(false);
    expect(res.details).toBe(`File: ${SETTINGS} (M)`);
    expect(pushes()).toEqual([]);
    expect(read(APP)).toBe(EDITED);
  });

  it("still refuses a staged protected edit", async () => {
    edit(SETTINGS);
    git(["add", SETTINGS]);
    const res = await save();
    expect(res.ok).toBe(false);
    expect(res.details).toBe(`File: ${SETTINGS} (M)`);
    expect(pushes()).toEqual([]);
  });

  it("still refuses an untracked file in the hooks directory", async () => {
    edit(".routekit/hooks/new.mjs");
    const res = await save({ includeUntracked: true });
    expect(res.ok).toBe(false);
    expect(res.details).toBe("File: .routekit/hooks/new.mjs (??)");
    expect(pushes()).toEqual([]);
  });

  it("still refuses a protected edit on a later status line", async () => {
    edit(EARLIER);
    edit(HOOK);
    const res = await save();
    expect(res.ok).toBe(false);
    expect(res.details).toBe(`File: ${HOOK} (M)`);
    expect(pushes()).toEqual([]);
  });

  it("saves when no protected file has changed", async () => {
    edit(APP);
    const res = await save();
    expect(res.ok).toBe(true);
    expect(res.stashCreated).toBe(true);
    expect(pushes()).toHaveLength(1);
    expect(read(APP)).toBe(ORIGINAL);
  });

  it("saves an unprotected file whose path only looks protected without its first character", async () => {
    edit(LOOKALIKE);
    const res = await save();
    expect(res.ok).toBe(true);
    expect(res.stashCreated).toBe(true);
    expect(read(LOOKALIKE)).toBe(ORIGINAL);
  });

  it("bounds the status read in time", async () => {
    edit(APP);
    await save();
    const reads = seen.calls.filter((c) => c.args.includes("status"));
    expect(reads.length).toBeGreaterThan(0);
    expect(reads.every((c) => Number.isFinite(c.opts?.timeout) && c.opts.timeout > 0)).toBe(true);
  });

  it("leaves runGit output trimmed for its other callers", () => {
    edit(SETTINGS);
    expect(git(["status", "--porcelain"])).toBe(` M ${SETTINGS}\n`);
    expect(runGit(dir, ["status", "--porcelain"])).toBe(`M ${SETTINGS}`);
    expect(runGit(dir, ["rev-parse", "--abbrev-ref", "HEAD"])).toBe("staging");
  });
});
