// backlog.fix.rungit-and-backup-git-spawns-unbounded: every git spawn in the shared helpers and in
// exec/backup.mjs is bounded in time, and a timed-out child is reported as a named failure.
// child_process.spawnSync is mocked; no real git process is started by this file.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";

const spawnSyncMock = vi.hoisted(() => vi.fn(() => ({ status: 0, signal: null, stdout: "", stderr: "" })));

vi.mock("child_process", async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, default: { ...actual, spawnSync: spawnSyncMock }, spawnSync: spawnSyncMock };
});

const gitUtils = await import("../../packages/mcp-rks/src/server/git/git-utils.mjs");
const utilsGit = await import("../../packages/mcp-rks/src/utils/git.mjs");
const backup = await import("../../packages/mcp-rks/src/exec/backup.mjs");
const gitCore = await import("../../packages/mcp-rks/src/server/git/git-core.mjs");

const TIMEOUT_RE = /timed? ?out/i;
// Node's own spawn error text also matches TIMEOUT_RE. It is removed before matching, so a message
// that only forwards it does not count as naming the timeout.
const RAW_NODE = "spawnSync git ETIMEDOUT";
const own = (text) => String(text).split(RAW_NODE).join("");
let root;

const ok = (stdout = "") => ({ status: 0, signal: null, stdout, stderr: "" });
const fail = (stderr) => ({ status: 1, signal: null, stdout: "", stderr });
const absent = () => ({ status: 1, signal: null, stdout: "", stderr: "" });
const timedOut = () => ({
  status: null,
  signal: "SIGTERM",
  stdout: "",
  stderr: "",
  error: Object.assign(new Error(RAW_NODE), { code: "ETIMEDOUT" }),
});
const killed = () => ({ status: null, signal: "SIGKILL", stdout: "", stderr: "" });

const isBounded = (opts) => Boolean(opts) && typeof opts.timeout === "number" && Number.isFinite(opts.timeout) && opts.timeout > 0;
const gitCalls = () => spawnSyncMock.mock.calls.filter((c) => c[0] === "git");
const callWith = (...prefix) => gitCalls().find((c) => prefix.every((p, i) => (c[1] || [])[i] === p));

function thrown(fn) {
  try {
    fn();
  } catch (err) {
    return err;
  }
  return null;
}

// The repo-root probe of both git helpers is answered with the temp root so the binding passes.
function route(handler) {
  spawnSyncMock.mockImplementation((cmd, args = [], opts = {}) => {
    if (cmd === "git" && args[0] === "rev-parse" && args[1] === "--show-toplevel") return ok(`${root}\n`);
    return handler(args, opts);
  });
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "rks-git-bound-"));
  spawnSyncMock.mockClear();
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe("git-utils runGit time bound", () => {
  it("passes a positive timeout to spawnSync", () => {
    route(() => ok("main\n"));
    expect(gitUtils.runGit(root, ["rev-parse", "--abbrev-ref", "HEAD"])).toBe("main");
    const call = callWith("rev-parse", "--abbrev-ref");
    expect(call).toBeDefined();
    expect(isBounded(call[2])).toBe(true);
  });

  it("names the timeout and subcommand when git times out", () => {
    route(() => timedOut());
    const err = thrown(() => gitUtils.runGit(root, ["stash", "list"]));
    expect(err).toBeInstanceOf(Error);
    expect(own(err.message)).toMatch(TIMEOUT_RE);
    expect(err.message).toContain("stash");
    expect(err.message).not.toContain("git command failed");
  });

  it("returns stdout and keeps error text within the bound", () => {
    route(() => ok("  abc123  \n"));
    expect(gitUtils.runGit(root, ["rev-parse", "HEAD"])).toBe("abc123");
    route(() => fail("boom from git\n"));
    const err = thrown(() => gitUtils.runGit(root, ["status"]));
    expect(err).toBeInstanceOf(Error);
    expect(err.message).toContain("boom from git");
    expect(err.message).not.toMatch(TIMEOUT_RE);
  });
});

describe("utils/git boundSpawnGit time bound", () => {
  it("bounds runGit, runCheckedGit and isWorkingTreeClean spawns", () => {
    route(() => ok(""));
    utilsGit.runGit(root, ["rev-parse", "HEAD"]);
    utilsGit.runCheckedGit(root, ["log", "-1"]);
    expect(utilsGit.isWorkingTreeClean(root)).toBe(true);
    const calls = [callWith("rev-parse", "HEAD"), callWith("log", "-1"), callWith("status", "--porcelain")];
    expect(calls.map((c) => Boolean(c))).toEqual([true, true, true]);
    expect(calls.map((c) => isBounded(c[2]))).toEqual([true, true, true]);
  });

  it("runCheckedGit names the timeout", () => {
    route(() => timedOut());
    const err = thrown(() => utilsGit.runCheckedGit(root, ["rev-parse", "HEAD"]));
    expect(err).toBeInstanceOf(Error);
    expect(own(err.message)).toMatch(TIMEOUT_RE);
    expect(err.message).toContain("rev-parse");
  });

  it("runGit names the timeout", () => {
    route(() => timedOut());
    const err = thrown(() => utilsGit.runGit(root, ["push", "origin", "staging"]));
    expect(err).toBeInstanceOf(Error);
    expect(own(err.message)).toMatch(TIMEOUT_RE);
    expect(err.message).toContain("push");
  });

  it("keeps stdout and error text within the bound", () => {
    route(() => ok(" sha1 \n"));
    expect(utilsGit.runGit(root, ["rev-parse", "HEAD"])).toBe("sha1");
    expect(utilsGit.runCheckedGit(root, ["rev-parse", "HEAD"])).toBe("sha1");
    route(() => fail("bad ref"));
    expect(() => utilsGit.runGit(root, ["show", "x"])).toThrow("git show x failed: bad ref");
    expect(() => utilsGit.runCheckedGit(root, ["show", "x"])).toThrow("bad ref");
  });
});

describe("utils/git status consumers name a timeout", () => {
  const unknown = { synced: true, aheadBy: 0, behindBy: 0, diverged: false };
  const healthy = (args) => (args[0] === "rev-list" ? ok("0\t0\n") : ok(args[0] === "rev-parse" ? "main\n" : ""));

  it("bounds getUncommittedFiles and getStagingSyncStatus spawns", () => {
    route(healthy);
    expect(utilsGit.getUncommittedFiles(root)).toEqual([]);
    expect(utilsGit.getStagingSyncStatus(root).synced).toBe(true);
    const calls = [
      callWith("status", "--porcelain"),
      callWith("fetch", "origin"),
      callWith("rev-parse", "--abbrev-ref"),
      callWith("rev-list", "--left-right"),
    ];
    expect(calls.map((c) => Boolean(c) && isBounded(c[2]))).toEqual([true, true, true, true]);
  });

  it("getUncommittedFiles throws on a timeout and names it", () => {
    route(() => timedOut());
    const err = thrown(() => utilsGit.getUncommittedFiles(root));
    expect(err).toBeInstanceOf(Error);
    expect(own(err.message)).toMatch(TIMEOUT_RE);
    expect(err.message).toContain("status");
  });

  it("getUncommittedFiles throws on a non-zero exit and gives git's message", () => {
    route(() => fail("fatal: injected index failure\n"));
    const err = thrown(() => utilsGit.getUncommittedFiles(root));
    expect(err).toBeInstanceOf(Error);
    expect(err.message).toContain("status");
    expect(err.message).toContain("injected index failure");
    // An exit code with no message from git still names the command.
    route(() => absent());
    const silent = thrown(() => utilsGit.getUncommittedFiles(root));
    expect(silent).toBeInstanceOf(Error);
    expect(silent.message).toContain("status");
  });

  it("getUncommittedFiles throws on a signal kill and does not call it a timeout", () => {
    route(() => killed());
    const err = thrown(() => utilsGit.getUncommittedFiles(root));
    expect(err).toBeInstanceOf(Error);
    expect(err.message).toContain("status");
    expect(err.message).toContain("SIGKILL");
    expect(err.message).not.toMatch(TIMEOUT_RE);
  });

  it("getUncommittedFiles throws when git cannot start or its output is too large", () => {
    const spawnError = (code, rest) => ({ signal: null, stdout: "", stderr: "", ...rest, error: Object.assign(new Error(`spawnSync git ${code}`), { code }) });
    const messageFor = (answer) => {
      route(() => answer);
      return thrown(() => utilsGit.getUncommittedFiles(root))?.message;
    };
    const notStarted = messageFor(spawnError("ENOENT", { status: null, stdout: null, stderr: null }));
    expect(notStarted).toContain("status");
    expect(notStarted).toContain("ENOENT");
    const tooLarge = messageFor(spawnError("ENOBUFS", { status: null, signal: "SIGTERM", stdout: "?? bulk/\n" }));
    expect(tooLarge).toContain("status");
    expect(tooLarge).toContain("ENOBUFS");
    // The child can exit 0 before the kill lands; the output is truncated all the same.
    const tooLargeExitZero = messageFor(spawnError("ENOBUFS", { status: 0, stdout: " M big.txt\n" }));
    expect(tooLargeExitZero).toContain("status");
    expect(tooLargeExitZero).toContain("ENOBUFS");
  });

  it("assertCleanWorkingTree throws the status failure, not a dirty-tree message", () => {
    route(() => fail("fatal: injected index failure\n"));
    const exited = thrown(() => utilsGit.assertCleanWorkingTree(root));
    expect(exited).toBeInstanceOf(Error);
    expect(exited.message).toContain("injected index failure");
    expect(exited.message).not.toContain("working tree is not clean");
    route(() => killed());
    const signalled = thrown(() => utilsGit.assertCleanWorkingTree(root));
    expect(signalled).toBeInstanceOf(Error);
    expect(signalled.message).toContain("SIGKILL");
    route(() => ({ status: null, signal: null, stdout: null, stderr: null, error: Object.assign(new Error("spawnSync git ENOENT"), { code: "ENOENT" }) }));
    const notStarted = thrown(() => utilsGit.assertCleanWorkingTree(root));
    expect(notStarted).toBeInstanceOf(Error);
    expect(notStarted.message).toContain("ENOENT");
  });

  it("getUncommittedFiles returns the same list when git status succeeds", () => {
    route(() => ok(" M a.txt\n?? b.txt\n?? .rks/state.json\n"));
    expect(utilsGit.getUncommittedFiles(root)).toEqual(["a.txt", "b.txt"]);
    expect(utilsGit.getUncommittedFiles(root, { filterRks: false })).toEqual(["a.txt", "b.txt", ".rks/state.json"]);
    route(() => ok(""));
    expect(utilsGit.getUncommittedFiles(root)).toEqual([]);
  });

  it("isWorkingTreeClean names the timeout when throwing and returns false otherwise", () => {
    route(() => timedOut());
    const err = thrown(() => utilsGit.isWorkingTreeClean(root, { throwOnError: true }));
    expect(err).toBeInstanceOf(Error);
    expect(own(err.message)).toMatch(TIMEOUT_RE);
    expect(err.message).toContain("status");
    expect(err.message).not.toContain("git status failed");
    expect(utilsGit.isWorkingTreeClean(root, { throwOnError: false })).toBe(false);
  });

  it("getStagingSyncStatus throws when any of its spawns times out", () => {
    const outcomes = [];
    for (const sub of ["fetch", "rev-parse", "rev-list"]) {
      route((args) => (args[0] === sub ? timedOut() : healthy(args)));
      const err = thrown(() => utilsGit.getStagingSyncStatus(root));
      const text = String(err && err.message);
      outcomes.push([sub, err instanceof Error, TIMEOUT_RE.test(own(text)) && text.includes(sub)]);
    }
    expect(outcomes).toEqual([
      ["fetch", true, true],
      ["rev-parse", true, true],
      ["rev-list", true, true],
    ]);
  });

  it("getStagingSyncStatus keeps its non-timeout results", () => {
    route((args) => (args[0] === "rev-parse" ? fail("no head") : healthy(args)));
    expect(utilsGit.getStagingSyncStatus(root)).toEqual(unknown);
    route((args) => (args[0] === "rev-list" ? fail("no upstream") : healthy(args)));
    expect(utilsGit.getStagingSyncStatus(root)).toEqual(unknown);
  });
});

describe("repo-root probes keep their bound", () => {
  it("both show-toplevel probes pass a positive timeout", () => {
    route(() => ok("x"));
    gitUtils.runGit(root, ["rev-parse", "HEAD"]);
    utilsGit.runGit(root, ["rev-parse", "HEAD"]);
    const probes = gitCalls().filter((c) => c[1][0] === "rev-parse" && c[1][1] === "--show-toplevel");
    expect(probes.length).toBeGreaterThanOrEqual(2);
    expect(probes.every((c) => isBounded(c[2]))).toBe(true);
  });
});

describe("a timeout is recognisable without matching message text", () => {
  it("every throwing helper sets timedOut true on a timeout", () => {
    route(() => timedOut());
    const errors = [
      thrown(() => gitUtils.runGit(root, ["status"])),
      thrown(() => utilsGit.runGit(root, ["status"])),
      thrown(() => utilsGit.runCheckedGit(root, ["status"])),
      thrown(() => utilsGit.getUncommittedFiles(root)),
      thrown(() => utilsGit.isWorkingTreeClean(root, { throwOnError: true })),
      thrown(() => utilsGit.getStagingSyncStatus(root)),
    ];
    expect(errors.map((e) => e instanceof Error)).toEqual([true, true, true, true, true, true]);
    expect(errors.map((e) => e.timedOut)).toEqual([true, true, true, true, true, true]);
  });

  it("no helper sets timedOut on a non-zero exit", () => {
    route(() => fail("boom from git"));
    const errors = [
      thrown(() => gitUtils.runGit(root, ["status"])),
      thrown(() => utilsGit.runGit(root, ["status"])),
      thrown(() => utilsGit.runCheckedGit(root, ["status"])),
      thrown(() => utilsGit.isWorkingTreeClean(root, { throwOnError: true })),
    ];
    expect(errors.map((e) => e instanceof Error)).toEqual([true, true, true, true]);
    expect(errors.map((e) => e.timedOut === true)).toEqual([false, false, false, false]);
  });

  it("a child killed by a signal without ETIMEDOUT is named by its signal", () => {
    route(() => killed());
    const errors = [
      thrown(() => gitUtils.runGit(root, ["status"])),
      thrown(() => utilsGit.runGit(root, ["status"])),
      thrown(() => utilsGit.runCheckedGit(root, ["status"])),
    ];
    expect(errors.map((e) => e instanceof Error)).toEqual([true, true, true]);
    expect(errors.map((e) => e.message.includes("SIGKILL"))).toEqual([true, true, true]);
    expect(errors.map((e) => TIMEOUT_RE.test(e.message))).toEqual([false, false, false]);
    expect(errors.map((e) => e.timedOut === true)).toEqual([false, false, false]);
  });
});

describe("a failed protected-path check stops a stash save", () => {
  const saveRoute = (status) =>
    route((args) => {
      if (args[0] === "status") return status();
      if (args.includes("refs/stash")) return absent();
      return ok("");
    });
  const save = () => gitCore.runGitStash({ projectRoot: root, action: "save", message: "demo" });

  it("hasProtectedPathChanges throws on a timed-out status", () => {
    saveRoute(timedOut);
    const err = thrown(() => gitUtils.hasProtectedPathChanges(root));
    expect(err).toBeInstanceOf(Error);
    expect(own(err.message)).toMatch(TIMEOUT_RE);
    expect(err.message).toContain("status");
  });

  it("hasProtectedPathChanges throws git's reason on a non-timeout failure", () => {
    saveRoute(() => fail("boom from git"));
    const err = thrown(() => gitUtils.hasProtectedPathChanges(root));
    expect(err).toBeInstanceOf(Error);
    expect(err.message).toContain("boom from git");
    expect(err.message).not.toMatch(TIMEOUT_RE);
  });

  it("runGitStash save returns ok false and spawns no stash push", async () => {
    saveRoute(timedOut);
    const result = await save();
    expect(result.ok).toBe(false);
    expect(own(result.error)).toMatch(TIMEOUT_RE);
    expect(callWith("stash", "push")).toBeUndefined();
  });

  it("runGitStash save spawns no stash push after a non-timeout status failure", async () => {
    saveRoute(() => fail("boom from git"));
    const result = await save();
    expect(result.ok).toBe(false);
    expect(result.error).toContain("boom from git");
    expect(callWith("stash", "push")).toBeUndefined();
  });
});

describe("exec/backup git spawn time bound", () => {
  const meta = { type: "git-stash", stashCreated: true, stashSha: "abc123" };

  beforeEach(() => {
    fs.mkdirSync(path.join(root, ".git"));
  });

  function backupRoute(overrides = {}) {
    route((args) => {
      const key = args.slice(0, 2).join(" ");
      if (overrides[key]) return overrides[key](args);
      if (args[0] === "rev-parse" && args.includes("refs/stash")) return absent();
      if (args[0] === "check-ignore") return absent();
      return ok("");
    });
  }

  it("createBackup bounds every git spawn", () => {
    backupRoute({ "stash push": () => ok("Saved working directory") });
    const first = backup.createBackup(root, "backlog.fix.demo");
    expect(first.type).toBe("git-stash");
    expect(callWith("stash", "push")).toBeDefined();
    expect(gitCalls().length).toBeGreaterThan(2);
    expect(gitCalls().every((c) => isBounded(c[2]))).toBe(true);

    const stashRunner = vi.fn(() => ok("Saved working directory"));
    backup.createBackup(root, "backlog.fix.demo", { stashRunner });
    expect(stashRunner).toHaveBeenCalledTimes(1);
    expect(isBounded(stashRunner.mock.calls[0][2])).toBe(true);
  });

  it("createBackup reports a timed-out stash push as failure", () => {
    backupRoute({ "stash push": () => timedOut() });
    const result = backup.createBackup(root, "backlog.fix.demo");
    expect(result.success).toBe(false);
    expect(own(result.stashSpawnError)).toMatch(TIMEOUT_RE);
    expect(String(result.stashSpawnError)).toContain("stash");
    expect(result.stashPushTimedOut).toBe(true);
  });

  it("createBackup marks stashPushTimedOut beside an unreadable refs/stash", () => {
    let pushed = false;
    route((args) => {
      if (args[0] === "stash" && args[1] === "push") {
        pushed = true;
        return timedOut();
      }
      if (args.includes("refs/stash")) return pushed ? fail("unreadable ref") : absent();
      if (args[0] === "check-ignore") return absent();
      return ok("");
    });
    const result = backup.createBackup(root, "backlog.fix.demo");
    expect(result.success).toBe(false);
    expect(result.stashPushTimedOut).toBe(true);
    expect(result.stashRefReadError.stage).toBe("after");
  });

  it("createBackup leaves stashPushTimedOut off when the push succeeds or fails without a timeout", () => {
    backupRoute({ "stash push": () => fail("boom from git") });
    const failed = backup.createBackup(root, "backlog.fix.demo");
    backupRoute({ "stash push": () => ok("No local changes to save") });
    const succeeded = backup.createBackup(root, "backlog.fix.demo");
    expect(failed.success).toBe(false);
    expect(succeeded.success).toBe(true);
    expect("stashPushTimedOut" in failed).toBe(false);
    expect("stashPushTimedOut" in succeeded).toBe(false);
  });

  it("restoreBackup bounds stash apply and reports a timeout", () => {
    backupRoute({ "stash apply": () => timedOut() });
    const result = backup.restoreBackup(root, meta);
    expect(isBounded(callWith("stash", "apply")[2])).toBe(true);
    expect(result.restored).toBe(false);
    expect(own(result.error)).toMatch(TIMEOUT_RE);
    expect(String(result.error)).toContain("stash");
  });

  it("dropBackupStash bounds list and drop and reports a timeout", () => {
    backupRoute({ "stash list": () => timedOut() });
    const listResult = backup.dropBackupStash(root, meta);
    expect(isBounded(callWith("stash", "list")[2])).toBe(true);
    expect(listResult.dropped).toBe(false);
    expect(own(listResult.error)).toMatch(TIMEOUT_RE);
    expect(String(listResult.error)).toContain("stash");

    spawnSyncMock.mockClear();
    backupRoute({ "stash list": () => ok("stash@{0} abc123\n"), "stash drop": () => timedOut() });
    const dropResult = backup.dropBackupStash(root, meta);
    expect(isBounded(callWith("stash", "drop")[2])).toBe(true);
    expect(dropResult.dropped).toBe(false);
    expect(own(dropResult.error)).toMatch(TIMEOUT_RE);
    expect(String(dropResult.error)).toContain("stash");
  });

  it("capturePartialDiff bounds its spawns and reports a timeout", () => {
    backupRoute();
    const good = backup.capturePartialDiff(root, path.join(root, "run"));
    expect(good.captured).toBe(true);
    const calls = [callWith("diff"), callWith("diff", "--cached"), callWith("status", "--short")];
    expect(calls.map((c) => Boolean(c) && isBounded(c[2]))).toEqual([true, true, true]);

    backupRoute({ "diff --cached": () => timedOut() });
    const bad = backup.capturePartialDiff(root, path.join(root, "run"));
    expect(bad.captured).toBe(false);
    expect(own(bad.error)).toMatch(TIMEOUT_RE);
    expect(String(bad.error)).toContain("diff");
  });

  it("cleanupWorkingTree bounds checkout and clean and reports a timeout", () => {
    backupRoute();
    const good = backup.cleanupWorkingTree(root);
    expect(good.cleaned).toBe(true);
    expect([callWith("checkout"), callWith("clean")].map((c) => Boolean(c) && isBounded(c[2]))).toEqual([true, true]);

    backupRoute({ "checkout --": () => timedOut() });
    const checkoutResult = backup.cleanupWorkingTree(root);
    expect(checkoutResult.cleaned).toBe(false);
    expect(own(checkoutResult.error)).toMatch(TIMEOUT_RE);
    expect(String(checkoutResult.error)).toContain("checkout");

    backupRoute({ "clean -fd": () => timedOut() });
    const cleanResult = backup.cleanupWorkingTree(root);
    expect(cleanResult.cleaned).toBe(false);
    expect(own(cleanResult.error)).toMatch(TIMEOUT_RE);
    expect(String(cleanResult.error)).toContain("clean");
  });

  it("behaves as before within the bound", () => {
    backupRoute({ "stash apply": () => fail("conflict") });
    const restored = backup.restoreBackup(root, meta);
    expect(restored.restored).toBe(false);
    expect(restored.error).toBe("conflict");

    backupRoute({ "stash list": () => ok("stash@{0} abc123\n") });
    expect(backup.dropBackupStash(root, meta)).toEqual({ dropped: true, ref: "stash@{0}" });

    backupRoute();
    expect(backup.cleanupWorkingTree(root).cleaned).toBe(true);
  });
});
