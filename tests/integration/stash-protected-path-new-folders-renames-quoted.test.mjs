// backlog.fix.stash-protected-path-check-misses-collapsed-renamed-and-quoted-paths: rks_stash save
// refuses a protected file inside a new folder, behind a rename, or with a name git prints in quotes.
// Real temp git repos; child_process.spawnSync is a pass-through that records the git calls made while
// `seen.on` is set, and answers `git status` with `seen.status` when a test sets it.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { makeTempDir, initGitRepo, writeFile } from "../helpers/tmp.mjs";

const seen = vi.hoisted(() => ({ on: false, calls: [], status: null }));

vi.mock("child_process", async (importOriginal) => {
  const actual = await importOriginal();
  const recording = (cmd, args, opts) => {
    if (seen.on && cmd === "git" && Array.isArray(args)) {
      seen.calls.push({ args, opts });
      if (seen.status && args.includes("status")) return seen.status;
    }
    return actual.spawnSync(cmd, args, opts);
  };
  return { ...actual, default: { ...actual, spawnSync: recording }, spawnSync: recording };
});

const { runGitStash } = await import("../../packages/mcp-rks/src/server/git/git-core.mjs");

const SETTINGS = ".claude/settings.json";
const HOOK = ".routekit/hooks/guard.mjs";
const ENFORCEMENT = ".routekit/enforcement.yaml";
const PROTECTED = [SETTINGS, HOOK, ENFORCEMENT, ".routekit/git-policy.yaml", ".routekit/read-policy.yaml"];
const APP = "src/app.mjs";
const MOVED = "src/moved.json";
const REFUSED = "Cannot stash changes to protected paths";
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

const at = (rel) => path.join(dir, rel);
const edit = (rel) => writeFile(at(rel), EDITED);
const read = (rel) => fs.readFileSync(at(rel), "utf8");
const statusText = () => git(["status", "--porcelain"]);

function track(...rels) {
  for (const rel of rels) writeFile(at(rel), ORIGINAL);
  git(["add", "-A"]);
  git(["commit", "-q", "-m", "track"]);
}

async function save(extra = {}) {
  seen.on = true;
  try {
    return await runGitStash({ projectRoot: dir, action: "save", message: "demo", ...extra });
  } finally {
    seen.on = false;
  }
}

const pushes = () => seen.calls.filter((c) => c.args.includes("stash") && c.args.includes("push"));
// The whole text between "File: " and the change type, so quotes or "old -> new" would show up here.
const namedFile = (res) => /^File: (.*) \(\S+\)$/.exec(res.details ?? "")?.[1];

function expectRefused(res) {
  expect(res.ok).toBe(false);
  expect(res.error).toBe(REFUSED);
  expect(pushes()).toEqual([]);
  expect(git(["stash", "list"])).toBe("");
}

beforeEach(() => {
  seen.on = false;
  seen.calls = [];
  seen.status = null;
  errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  dir = fs.realpathSync(makeTempDir("stash-protected-paths"));
  initGitRepo(dir, { branch: "staging" });
  git(["config", "user.email", "stash-protected@example.com"]);
  git(["config", "user.name", "Stash Protected"]);
  git(["config", "commit.gpgsign", "false"]);
  git(["config", "core.hooksPath", ".git/hooks"]);
  // Pin the settings that shape the status output, whatever the user's global config says.
  git(["config", "core.quotePath", "true"]);
  git(["config", "status.renames", "true"]);
  git(["config", "status.showUntrackedFiles", "normal"]);
  git(["config", "core.excludesFile", "/dev/null"]);
  // No protected file is tracked here, so .claude/ and .routekit/ start out as new folders.
  track(APP);
});

afterEach(() => {
  seen.on = false;
  seen.status = null;
  errSpy.mockRestore();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("rks_stash save protected-path check matches every changed path", () => {
  it("refuses with includeUntracked when a protected file is inside a new folder", async () => {
    const named = [];
    for (const rel of PROTECTED) {
      const top = rel.split("/")[0];
      edit(rel);
      expect(statusText()).toBe(`?? ${top}/\n`);
      const res = await save({ includeUntracked: true });
      expectRefused(res);
      named.push(namedFile(res));
      expect(read(rel)).toBe(EDITED);
      fs.rmSync(at(top), { recursive: true, force: true });
    }
    expect(named).toEqual(PROTECTED);
  });

  it("names the hook and not its folder when a new hooks folder sits beside a tracked policy file", async () => {
    track(ENFORCEMENT);
    edit(HOOK);
    expect(statusText()).toBe("?? .routekit/hooks/\n");
    const res = await save({ includeUntracked: true });
    expectRefused(res);
    expect(namedFile(res)).toBe(HOOK);
    expect(read(HOOK)).toBe(EDITED);
  });

  it("refuses with includeUntracked when git status is configured to hide untracked files", async () => {
    git(["config", "status.showUntrackedFiles", "no"]);
    edit(SETTINGS);
    expect(statusText()).toBe("");
    const res = await save({ includeUntracked: true });
    expectRefused(res);
    expect(namedFile(res)).toBe(SETTINGS);
    expect(read(SETTINGS)).toBe(EDITED);
  });

  it("refuses with includeUntracked a new file whose name only starts with a protected path", async () => {
    const backup = `${SETTINGS}.bak`;
    edit(backup);
    expect(statusText()).toBe("?? .claude/\n");
    const inNewFolder = await save({ includeUntracked: true });
    expectRefused(inNewFolder);
    expect(namedFile(inNewFolder)).toBe(backup);

    fs.rmSync(at(backup));
    track(".claude/notes.md");
    edit(backup);
    expect(statusText()).toBe(`?? ${backup}\n`);
    const besideTracked = await save({ includeUntracked: true });
    expectRefused(besideTracked);
    expect(namedFile(besideTracked)).toBe(backup);
    expect(read(backup)).toBe(EDITED);
  });

  it("refuses a staged rename onto a protected path", async () => {
    track("drafts/settings.json", "drafts/guard.mjs");
    const renames = [["drafts/settings.json", SETTINGS], ["drafts/guard.mjs", HOOK]];
    const named = [];
    for (const [from, to] of renames) {
      fs.mkdirSync(path.dirname(at(to)), { recursive: true });
      git(["mv", from, to]);
      expect(statusText()).toBe(`R  ${from} -> ${to}\n`);
      const res = await save();
      expectRefused(res);
      named.push(namedFile(res));
      expect(read(to)).toBe(ORIGINAL);
      git(["reset", "--hard", "-q"]);
    }
    expect(named).toEqual([SETTINGS, HOOK]);
  });

  it("refuses a changed hook whose name git prints in quotes", async () => {
    const names = [".routekit/hooks/gärd.mjs", ".routekit/hooks/two words.mjs"];
    track(...names);
    const named = [];
    for (const rel of names) {
      edit(rel);
      expect(statusText().startsWith(' M "')).toBe(true);
      const res = await save();
      expectRefused(res);
      named.push(namedFile(res));
      expect(read(rel)).toBe(EDITED);
      git(["checkout", "--", "."]);
    }
    expect(named).toEqual(names);
  });

  it("saves with includeUntracked when a new folder holds no protected file", async () => {
    edit(".claude/notes.md");
    edit(".routekit/notes.md");
    const res = await save({ includeUntracked: true });
    expect(res.ok).toBe(true);
    expect(res.stashCreated).toBe(true);
    expect(pushes()).toHaveLength(1);
    expect(fs.existsSync(at(".claude/notes.md"))).toBe(false);
    expect(fs.existsSync(at(".routekit/notes.md"))).toBe(false);
  });

  it("saves without includeUntracked and leaves protected files in new folders in place", async () => {
    for (const rel of PROTECTED) edit(rel);
    edit(APP);
    const res = await save();
    expect(res.ok).toBe(true);
    expect(res.stashCreated).toBe(true);
    expect(pushes()).toHaveLength(1);
    expect(read(APP)).toBe(ORIGINAL);
    expect(PROTECTED.map(read)).toEqual(PROTECTED.map(() => EDITED));
  });

  it("still refuses a staged rename away from a protected path", async () => {
    track(SETTINGS);
    git(["mv", SETTINGS, MOVED]);
    expect(statusText()).toBe(`R  ${SETTINGS} -> ${MOVED}\n`);
    const res = await save();
    expectRefused(res);
    expect(res.details).toContain(SETTINGS);
  });

  it("still refuses an unstaged rename away from a protected path", async () => {
    track(SETTINGS);
    fs.renameSync(at(SETTINGS), at(MOVED));
    git(["add", "-N", MOVED]);
    expect(statusText()).toBe(` R ${SETTINGS} -> ${MOVED}\n`);
    const res = await save();
    expectRefused(res);
    expect(res.details).toContain(SETTINGS);
  });

  it("still refuses without includeUntracked an untracked path git lists under the hooks folder", async () => {
    track(ENFORCEMENT);
    edit(HOOK);
    expect(statusText()).toBe("?? .routekit/hooks/\n");
    const folder = await save();
    expectRefused(folder);
    expect(folder.details).toContain(".routekit/hooks/");

    track(HOOK);
    const added = ".routekit/hooks/new.mjs";
    edit(added);
    expect(statusText()).toBe(`?? ${added}\n`);
    const file = await save();
    expectRefused(file);
    expect(namedFile(file)).toBe(added);
  });

  it("saves an unprotected rename whose old path only looks protected without its first three characters", async () => {
    const old = `abc${SETTINGS}`;
    track(old);
    git(["mv", old, MOVED]);
    expect(statusText()).toBe(`R  ${old} -> ${MOVED}\n`);
    const res = await save();
    expect(res.ok).toBe(true);
    expect(res.stashCreated).toBe(true);
    expect(read(old)).toBe(ORIGINAL);
    expect(fs.existsSync(at(MOVED))).toBe(false);
  });

  it("still refuses a protected edit when the untracked file list is over one mebibyte", async () => {
    track(SETTINGS);
    edit(SETTINGS);
    const folder = `bulk/${"d".repeat(120)}`;
    fs.mkdirSync(at(folder), { recursive: true });
    let listed = 0;
    for (let i = 0; i < 5000; i++) {
      const rel = `${folder}/${"f".repeat(110)}${i}.txt`;
      fs.writeFileSync(at(rel), "");
      listed += rel.length;
    }
    expect(listed).toBeGreaterThan(1024 * 1024);
    const res = await save({ includeUntracked: true });
    expectRefused(res);
    expect(namedFile(res)).toBe(SETTINGS);
    expect(read(SETTINGS)).toBe(EDITED);
  }, 60_000);

  it("stops a save with includeUntracked when the status read times out", async () => {
    edit(SETTINGS);
    seen.status = {
      status: null,
      signal: "SIGTERM",
      stdout: "",
      stderr: "",
      error: Object.assign(new Error("spawnSync git ETIMEDOUT"), { code: "ETIMEDOUT" }),
    };
    const res = await save({ includeUntracked: true });
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/timed out/i);
    expect(pushes()).toEqual([]);
    expect(read(SETTINGS)).toBe(EDITED);
    const reads = seen.calls.filter((c) => c.args.includes("status"));
    expect(reads.length).toBeGreaterThan(0);
    expect(reads.every((c) => Number.isFinite(c.opts?.timeout) && c.opts.timeout > 0)).toBe(true);
  });
});
