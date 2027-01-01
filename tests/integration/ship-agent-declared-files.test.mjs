/**
 * backlog.fix.agent-ship-commits-only-declared-files - prepare_and_push stages and commits only the
 * declared files, and refuses a dirty tree with no files before any branch is created.
 * Mock tier: real git in os.tmpdir() repos with a local bare origin; HOME is a temp dir.
 * Run: npx vitest run --config vitest.config.mock.mjs tests/integration/ship-agent-declared-files.test.mjs
 */
import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Every git call the ship agent makes gets a timeout, so a hung git cannot hold a fork slot.
vi.mock("child_process", async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    spawnSync: (cmd, args = [], opts = {}) => actual.spawnSync(cmd, args, { timeout: 120_000, ...opts }),
  };
});

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const HOME_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "rks-ship-declared-home-"));
vi.stubEnv("HOME", HOME_DIR);
vi.stubEnv("USERPROFILE", HOME_DIR);
vi.stubEnv("XDG_CONFIG_HOME", path.join(HOME_DIR, ".config"));
vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");

const { spawnSync: realSpawn } = await vi.importActual("child_process");
const { createShipAgent } = await import("../../packages/mcp-rks/src/agents/ship.mjs");

const BRANCH = "feature/declared";

function git(cwd, ...args) {
  const r = realSpawn("git", ["-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8", timeout: 120_000 });
  if (r.status !== 0) throw new Error("git " + args.join(" ") + ": " + r.stderr);
  return r.stdout;
}
const lines = (text) => text.split("\n").map((l) => l.trim()).filter(Boolean);

let base;
let work;
function makeRepo() {
  base = fs.mkdtempSync(path.join(os.tmpdir(), "rks-ship-declared-"));
  expect(fs.realpathSync(base).startsWith(fs.realpathSync(REPO_ROOT))).toBe(false);
  const origin = path.join(base, "origin.git");
  work = path.join(base, "work");
  git(base, "init", "-q", "--bare", origin);
  git(base, "clone", "-q", origin, work);
  // Repo-local identity: the ship agent commits through its own git calls.
  git(work, "config", "user.name", "t");
  git(work, "config", "user.email", "t@t");
  git(work, "config", "commit.gpgsign", "false");
  git(work, "checkout", "-q", "-b", "staging");
  for (const name of ["a.txt", "b.txt", "c.txt", "d.txt"]) fs.writeFileSync(path.join(work, name), name + "\n");
  git(work, "add", "--", "a.txt", "b.txt", "c.txt", "d.txt");
  git(work, "commit", "-q", "-m", "init");
  git(work, "push", "-q", "origin", "staging");
}

const agent = () => createShipAgent({ projectId: "t", projectRoot: work, storyId: "backlog.t.s" });
const prepare = (input) => agent().tools.find((t) => t.name === "prepare_and_push")
  .execute({ branchName: BRANCH, commitMessage: "feat: declared", ...input });
const currentBranch = () => git(work, "rev-parse", "--abbrev-ref", "HEAD").trim();
const headSha = () => git(work, "rev-parse", "HEAD").trim();
const committedNames = () => lines(git(work, "show", "--name-only", "--format=", "HEAD"));
const stagedNames = () => lines(git(work, "diff", "--cached", "--name-only"));
const unstagedNames = () => lines(git(work, "diff", "--name-only"));
const branchExists = () => realSpawn("git", ["rev-parse", "--verify", "--quiet", "refs/heads/" + BRANCH],
  { cwd: work, encoding: "utf8", timeout: 120_000 }).status === 0;
const write = (name, text) => fs.writeFileSync(path.join(work, name), text);

beforeEach(() => { makeRepo(); });
afterEach(() => { fs.rmSync(base, { recursive: true, force: true }); });
afterAll(() => {
  vi.unstubAllEnvs();
  fs.rmSync(HOME_DIR, { recursive: true, force: true });
});

describe("prepare_and_push stages and commits only the declared files", () => {
  it("commits only the declared file and leaves an unrelated modified file uncommitted", async () => {
    write("a.txt", "a2\n");
    write("b.txt", "b2\n");
    const res = await prepare({ files: ["a.txt"] });
    expect(res.committed).toBe(true);
    expect(currentBranch()).toBe(BRANCH);
    expect(committedNames()).toEqual(["a.txt"]);
    expect(unstagedNames()).toEqual(["b.txt"]);
    expect(fs.readFileSync(path.join(work, "b.txt"), "utf8")).toBe("b2\n");
  });

  it("leaves a file staged before the call staged and out of the commit", async () => {
    write("a.txt", "a2\n");
    write("c.txt", "c2\n");
    git(work, "add", "--", "c.txt");
    const res = await prepare({ files: ["a.txt"] });
    expect(res.committed).toBe(true);
    expect(committedNames()).toEqual(["a.txt"]);
    expect(stagedNames()).toEqual(["c.txt"]);
  });

  it("commits a declared tracked file deleted from the worktree as a deletion", async () => {
    fs.rmSync(path.join(work, "d.txt"));
    const res = await prepare({ files: ["d.txt"] });
    expect(res.committed).toBe(true);
    expect(lines(git(work, "show", "--name-status", "--format=", "HEAD"))).toEqual(["D\td.txt"]);
    expect(lines(git(work, "ls-tree", "--name-only", "HEAD"))).not.toContain("d.txt");
  });
});

describe("prepare_and_push refuses before any branch is created or anything is staged", () => {
  it("refuses a dirty tree when files is absent or empty, naming files", async () => {
    write("a.txt", "a2\n");
    const before = headSha();
    const rows = [];
    for (const input of [{}, { files: [] }]) {
      const res = await prepare(input);
      const error = String(res.error);
      rows.push([JSON.stringify(input), res.ok, /\bfiles\b/.test(error), error.includes("zero files changed"), branchExists(), currentBranch(), stagedNames(), headSha() === before]);
    }
    expect(rows).toEqual([
      ["{}", false, true, false, false, "staging", [], true],
      [JSON.stringify({ files: [] }), false, true, false, false, "staging", [], true],
    ]);
    expect(fs.readFileSync(path.join(work, "a.txt"), "utf8")).toBe("a2\n");
  });

  it("refuses an absolute path or a dot-dot segment in files, naming the entry", async () => {
    write("a.txt", "a2\n");
    const before = headSha();
    const entries = [path.join(work, "a.txt"), "../a.txt", "sub/../a.txt"];
    const rows = [];
    for (const entry of entries) {
      const res = await prepare({ files: [entry] });
      rows.push([entry, res.ok, String(res.error).includes(entry), branchExists(), currentBranch(), stagedNames(), headSha() === before]);
    }
    expect(rows).toEqual(entries.map((entry) => [entry, false, true, false, "staging", [], true]));
  });
});

describe("the ship agent is told to pass the files it ships", () => {
  it("the prepare_and_push description and the system prompt name files and no longer say stage all changes", () => {
    const cfg = agent();
    const tool = cfg.tools.find((t) => t.name === "prepare_and_push");
    expect(tool.description).not.toMatch(/stage all changes/i);
    expect(tool.description).toMatch(/\bfiles\b/);
    expect(Object.keys(tool.inputSchema.shape)).toContain("files");
    expect(cfg.prompt).not.toMatch(/stage all changes/i);
    expect(cfg.prompt).toMatch(/prepare_and_push with files/);
  });
});
