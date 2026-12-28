// backlog.fix.rungit-and-backup-git-spawns-unbounded (AC7, AC10, AC11): what the callers of the
// git-utils runGit do when one of their reads times out, each beside its non-timeout counterpart.
// child_process.spawnSync is mocked; git-utils itself is real. No real git or gh process is started.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";

const m = vi.hoisted(() => ({
  spawn: vi.fn(() => ({ status: 0, signal: null, stdout: "", stderr: "" })),
  advancePhase: vi.fn(async () => ({ ok: true })),
  commitAndEmbed: vi.fn(async () => ({})),
}));

vi.mock("child_process", async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, default: { ...actual, spawnSync: m.spawn }, spawnSync: m.spawn };
});
vi.mock("../../packages/mcp-rks/src/server/gh-tools.mjs", async (importOriginal) => ({
  ...(await importOriginal()),
  ghPrView: () => ({ ok: true, pr: { checks: [], allChecksPassed: true } }),
}));
vi.mock("../../packages/mcp-rks/src/workflow/auto-phase.mjs", async (importOriginal) => ({
  ...(await importOriginal()),
  advancePhase: m.advancePhase,
}));
vi.mock("../../packages/mcp-rks/src/shared/commit-and-embed.mjs", async (importOriginal) => ({
  ...(await importOriginal()),
  commitAndEmbed: m.commitAndEmbed,
}));

const { runCycleComplete } = await import("../../packages/mcp-rks/src/server/git/git-ship.mjs");
const { runGitPR } = await import("../../packages/mcp-rks/src/server/git/git-workflow.mjs");
const { runStagingMerge } = await import("../../packages/mcp-rks/src/server/git/git-release.mjs");

const TIMEOUT_RE = /timed? ?out/i;
// Node's own spawn error text also matches TIMEOUT_RE, so it is removed before matching.
const RAW_NODE = "spawnSync git ETIMEDOUT";
const own = (text) => String(text).split(RAW_NODE).join("");
const SHA = "0123456789abcdef0123456789abcdef01234567";
const UNCOUNTED = /could not be counted/i;

const ok = (stdout = "") => ({ status: 0, signal: null, stdout, stderr: "" });
const fail = (stderr) => ({ status: 128, signal: null, stdout: "", stderr });
const timedOut = () => ({
  status: null,
  signal: "SIGTERM",
  stdout: "",
  stderr: "",
  error: Object.assign(new Error(RAW_NODE), { code: "ETIMEDOUT" }),
});

let root;
let errSpy;
let warnSpy;

const gitArgs = () => m.spawn.mock.calls.filter((c) => c[0] === "git").map((c) => c[1]);
const ghArgs = () => m.spawn.mock.calls.filter((c) => c[0] === "gh").map((c) => c[1]);
const spawned = (...prefix) => gitArgs().filter((a) => prefix.every((p, i) => a[i] === p));
const isBranchDelete = (a) => a[0] === "branch" && (a[1] === "-D" || a[1] === "-d");
const destructive = () => gitArgs().filter((a) => a[0] === "reset" || a[0] === "merge" || isBranchDelete(a));
const moving = () => gitArgs().filter((a) => ["fetch", "checkout", "reset", "merge"].includes(a[0]) || isBranchDelete(a));

/** overrides: { "<args joined by one space, or a prefix of it>": () => spawnResult } */
function route(overrides = {}) {
  m.spawn.mockImplementation((cmd, args = []) => {
    const line = args.join(" ");
    if (cmd === "git" && line === "rev-parse --show-toplevel") return ok(`${root}\n`);
    for (const [prefix, answer] of Object.entries(overrides)) {
      if (`${cmd} ${line}`.startsWith(prefix)) return answer();
    }
    if (cmd === "gh") return ok(args[1] === "view" ? JSON.stringify({ commits: [] }) : "https://example.invalid/pr/7\n");
    if (line === "branch --show-current" || line === "rev-parse --abbrev-ref HEAD") return ok("rks/feature\n");
    if (line === "rev-parse --short HEAD") return ok("0123456\n");
    if (line === "rev-parse HEAD") return ok(`${SHA}\n`);
    if (args[0] === "ls-remote") return ok(`${SHA}\trefs/heads/staging\n`);
    if (args[0] === "rev-list") return ok("0\t0\n");
    return ok("");
  });
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "rks-git-caller-"));
  m.spawn.mockClear();
  m.advancePhase.mockClear();
  m.commitAndEmbed.mockClear();
  errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  errSpy.mockRestore();
  warnSpy.mockRestore();
  fs.rmSync(root, { recursive: true, force: true });
});

describe("runCycleComplete never resets on an ahead count it did not measure", () => {
  const run = (extra = {}) => runCycleComplete({ projectRoot: root, ...extra });

  it("control: a measured zero count completes and the branch-delete filter sees the delete", async () => {
    route();
    const result = await run();
    expect(result.ok).toBe(true);
    expect(spawned("rev-list", "--left-right", "--count")).toHaveLength(1);
    expect(spawned("reset")).toEqual([]);
    expect(destructive()).toContainEqual(["branch", "-D", "rks/feature"]);
  });

  it("a timed-out rev-list refuses without consent", async () => {
    route({ "git rev-list": timedOut });
    const result = await run();
    expect(result.ok).toBe(false);
    expect(own(result.error)).toMatch(TIMEOUT_RE);
    expect(result.error).toContain("rev-list");
    expect(destructive()).toEqual([]);
  });

  it("a timed-out rev-list refuses even with discardLocalCommits true", async () => {
    route({ "git rev-list": timedOut });
    const result = await run({ discardLocalCommits: true, discardUncommitted: true });
    expect(result.ok).toBe(false);
    expect(own(result.error)).toMatch(TIMEOUT_RE);
    expect(result.error).toContain("rev-list");
    expect(destructive()).toEqual([]);
  });

  it("a non-timeout failure or an unparseable count refuses without consent", async () => {
    const outcomes = [];
    for (const answer of [() => fail("fatal: bad revision"), () => ok("garbage\n"), () => ok("1\n"), () => ok("")]) {
      m.spawn.mockClear();
      route({ "git rev-list": answer });
      const result = await run();
      outcomes.push([result.ok, UNCOUNTED.test(String(result.error)), TIMEOUT_RE.test(String(result.error)), destructive().length]);
    }
    expect(outcomes).toEqual([
      [false, true, false, 0],
      [false, true, false, 0],
      [false, true, false, 0],
      [false, true, false, 0],
    ]);
  });

  it("a non-timeout failure or an unparseable count still resets with discardLocalCommits true", async () => {
    const outcomes = [];
    for (const answer of [() => fail("fatal: bad revision"), () => ok("garbage\n")]) {
      m.spawn.mockClear();
      route({ "git rev-list": answer });
      const result = await run({ discardLocalCommits: true });
      outcomes.push([result.ok, spawned("reset", "--hard", "origin/staging").length]);
    }
    expect(outcomes).toEqual([
      [true, 1],
      [true, 1],
    ]);
  });

  it("a timed-out opening read returns ok false before anything moves", async () => {
    const outcomes = [];
    for (const [key, sub] of [["git branch --show-current", "branch"], ["git rev-parse HEAD", "rev-parse"]]) {
      m.spawn.mockClear();
      route({ [key]: timedOut });
      const result = await run().catch((err) => ({ threw: err.message }));
      outcomes.push([result.ok, TIMEOUT_RE.test(own(result.error)), String(result.error).includes(sub), moving().length]);
    }
    expect(outcomes).toEqual([
      [false, true, true, 0],
      [false, true, true, 0],
    ]);
  });

  it("a non-timeout failure of an opening read throws as today", async () => {
    route({ "git branch --show-current": () => fail("boom opening read") });
    await expect(run()).rejects.toThrow("boom opening read");
    route({ "git rev-parse HEAD": () => fail("boom head read") });
    await expect(run()).rejects.toThrow("boom head read");
    expect(moving()).toEqual([]);
  });
});

describe("runGitPR stops when the current-branch read times out", () => {
  const ID = "backlog.fix.demo";
  const NOTE = `---\nid: "${ID}"\ntitle: "demo"\nphase: "executed"\n---\n\nbody\n`;

  it("returns ok false with the note unchanged and nothing committed or pushed", async () => {
    const notes = path.join(root, "notes");
    fs.mkdirSync(notes);
    fs.writeFileSync(path.join(notes, `${ID}.md`), NOTE);
    route({ "git rev-parse --abbrev-ref HEAD": timedOut });
    const result = await runGitPR({ projectRoot: root, problemId: ID });
    expect(result.ok).toBe(false);
    expect(own(result.error)).toMatch(TIMEOUT_RE);
    expect(result.error).toContain("rev-parse");
    expect(fs.readdirSync(notes)).toEqual([`${ID}.md`]);
    expect(fs.readFileSync(path.join(notes, `${ID}.md`), "utf8")).toBe(NOTE);
    expect(m.commitAndEmbed).not.toHaveBeenCalled();
    expect(gitArgs().filter((a) => ["add", "commit", "push"].includes(a[0]))).toEqual([]);
    expect(ghArgs()).toEqual([]);
  });

  it("falls through to validation on a non-timeout failure", async () => {
    route({ "git rev-parse --abbrev-ref HEAD": () => fail("fatal: not a git repository") });
    const result = await runGitPR({ projectRoot: root });
    expect(result.ok).toBe(false);
    expect(result.error).toBe("Either problemId or reason is required");
  });
});

describe("runStagingMerge keeps an observed merge when the commit-id read times out", () => {
  const run = () => runStagingMerge({ projectRoot: root, prNumber: 7, problemId: "backlog.fix.demo", projectId: "demo" });
  const merges = () => ghArgs().filter((a) => a[0] === "pr" && a[1] === "merge");

  it("returns merged true with commitId null, a postMergeTimeouts entry and the phase advance", async () => {
    route({ "git rev-parse --short HEAD": timedOut });
    const result = await run();
    expect(merges()).toHaveLength(1);
    expect(result.ok).toBe(true);
    expect(result.merged).toBe(true);
    expect(result.commitId).toBeNull();
    expect(result.postMergeTimeouts).toHaveLength(1);
    expect(own(result.postMergeTimeouts[0].error)).toMatch(TIMEOUT_RE);
    expect(result.postMergeTimeouts[0].error).toContain("rev-parse");
    expect(m.advancePhase).toHaveBeenCalledTimes(1);
    expect(m.advancePhase.mock.calls[0][2]).toBe("ship");
    expect(result.phaseUpdated).toBe(true);
  });

  it("reports the commit id and no postMergeTimeouts when the read succeeds", async () => {
    route();
    const result = await run();
    expect(result.ok).toBe(true);
    expect(result.commitId).toBe("0123456");
    expect(result.postMergeTimeouts).toBeUndefined();
  });

  it("keeps today's ok false on a non-timeout failure of the read", async () => {
    route({ "git rev-parse --short HEAD": () => fail("boom commit id") });
    const result = await run();
    expect(merges()).toHaveLength(1);
    expect(result.ok).toBe(false);
    expect(result.error).toContain("boom commit id");
    expect(result.error).not.toMatch(TIMEOUT_RE);
  });
});
