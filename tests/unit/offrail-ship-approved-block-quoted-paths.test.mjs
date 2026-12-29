// backlog.fix.offrail-ship-approved-block-check-reads-quoted-paths
// The off-rail ship's approved-block check reads the changed set from NUL-separated git output, compares every
// in-scope path the ship stages, and halts with approved_block_path_unresolvable on a staged path that is not a
// plain repo-relative path. Every spawned git process passes timeout: and a temp HOME (HOME, USERPROFILE and
// XDG_CONFIG_HOME under os.tmpdir(), applied after the process.env spread). process.env.HOME, USERPROFILE and
// XDG_CONFIG_HOME also point at a temp dir for the git calls guardrailsOn and guardrailsAbort make themselves,
// and are restored after each test. Each fixture repo sets core.quotePath true, so the quoting the old
// enumeration suffered from is present whatever the machine config says. The fence string is built at runtime.
// No assertion sits only inside a loop. child_process is a pass-through mock: every spawn is real unless h.fault
// returns a result for it, which only AC13 sets. A real spawn whose caller set no timeout gets 60_000 ms.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

const m = vi.hoisted(() => ({
  runGitPR: vi.fn(async () => ({ ok: true, url: "https://example.invalid/pr/1", number: 1 })),
  runStagingMerge: vi.fn(async () => ({ ok: true })),
  runCycleComplete: vi.fn(async () => ({ ok: true, branch: "staging" })),
  commitAndEmbed: vi.fn(async () => ({ commitId: "mockcommit123", ragEmbedWarning: null })),
}));

vi.mock("../../packages/mcp-rks/src/server/git-tools.mjs", () => ({
  runGitPR: m.runGitPR,
  runStagingMerge: m.runStagingMerge,
  runCycleComplete: m.runCycleComplete,
}));
vi.mock("../../packages/mcp-rks/src/shared/commit-and-embed.mjs", () => ({
  commitAndEmbed: m.commitAndEmbed,
}));

const h = vi.hoisted(() => ({ fault: null }));
const spawnMock = vi.hoisted(() => async (importOriginal) => {
  const real = await importOriginal();
  const spawnSync = (cmd, args, opts) => {
    const faked = h.fault ? h.fault(Array.isArray(args) ? args : []) : null;
    return faked ?? real.spawnSync(cmd, args, { ...(opts || {}), timeout: opts?.timeout ?? 60_000 });
  };
  return { ...real, spawnSync, default: { ...(real.default ?? real), spawnSync } };
});
vi.mock("node:child_process", spawnMock);
vi.mock("child_process", spawnMock);

const { guardrailsOff, guardrailsOn, guardrailsAbort, guardrailsReviewPreview, approvedBlockUnresolvablePaths } = await import(
  "../../packages/mcp-rks/src/server/guardrails-audit.mjs"
);

const FENCE = "`".repeat(3);
const STORY = "test-quoted-path-story";
const APPROVED = "line one\nline two\nline three\n";
const DIVERGED = "line one\nline TWO\nline three\n";
const CAFE = "dir/caf\u00e9.txt";
const NESTED = "templates/generic/.routekit/hooks/nested/";
const ENV_KEYS = ["HOME", "USERPROFILE", "XDG_CONFIG_HOME"];

let tmpHome = null;
let savedEnv = null;
let warnSpy = null;
const fixtureDirs = [];

function childEnv() {
  return {
    ...process.env,
    HOME: tmpHome,
    USERPROFILE: tmpHome,
    XDG_CONFIG_HOME: path.join(tmpHome, ".config"),
    GIT_AUTHOR_NAME: "qa",
    GIT_AUTHOR_EMAIL: "qa@example.invalid",
    GIT_COMMITTER_NAME: "qa",
    GIT_COMMITTER_EMAIL: "qa@example.invalid",
  };
}

function git(cwd, ...args) {
  return spawnSync("git", args, { cwd, encoding: "utf8", timeout: 15_000, env: childEnv() });
}

function put(dir, rel, text) {
  fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), text);
}

const headOf = (dir) => git(dir, "rev-parse", "HEAD").stdout.trim();
const offRailBranches = (dir) => git(dir, "branch", "--list", "off-rail/*").stdout.trim();
const stagedPaths = (dir) => git(dir, "diff", "--cached", "--name-only", "-z").stdout.split("\0").filter(Boolean);
const statusEntries = (dir) => git(dir, "status", "--porcelain", "-z", "-uall").stdout.split("\0").filter(Boolean);
const outsideRks = (list) => (list ?? []).filter((p) => !p.startsWith(".rks/"));
const divergentPaths = (res) => (res.divergentFiles ?? []).map((f) => f.path);
const ownerLease = () => ({ status: "held", holderKey: "offrail:fixture", store: "disk", offRail: true });
const noTests = () => ({ exitCode: 0, skipped: true, summary: null });

/** A 3-branch project (working dev, integration staging) with an arch-approved story; creates: [{ path, block }]. */
function makeProject(creates) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rks-quoted-path-"));
  fixtureDirs.push(dir);
  put(dir, ".routekit/hooks/enforce-plan-scope.mjs", "// hook");
  put(dir, ".routekit/hooks/enforce-read-provenance.mjs", "// hook");
  put(dir, ".routekit/hooks-manifest.json", JSON.stringify({
    "enforce-plan-scope": { tier: "write" },
    "enforce-read-provenance": { tier: "read" },
  }, null, 2));
  put(dir, ".rks/review-policy.yaml", "# Fixture: keep the off-rail enforcement gate from calling a live reviewer.\nenabled: false\n");
  put(dir, ".rks/project.json", JSON.stringify({
    branches: { working: "dev", integration: "staging", production: "main" },
    frameworkProject: true,
  }, null, 2));
  put(dir, ".gitignore", ".rks/telemetry/\n.rks/state/\n");
  git(dir, "init", "-q", "-b", "staging");
  git(dir, "config", "user.email", "qa@example.invalid");
  git(dir, "config", "user.name", "qa");
  git(dir, "config", "commit.gpgsign", "false");
  git(dir, "config", "core.quotePath", "true");
  put(dir, "README.md", "# test\n");
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "init");

  const blockLines = creates.flatMap((c) => [`### ${c.path}`, "", FENCE, c.block.replace(/\n$/, ""), FENCE, ""]);
  const note = [
    "---",
    `id: "${STORY}"`,
    'title: "quoted path fixture"',
    'phase: "arch-approved"',
    "targetFiles:",
    '  - path: "templates/fixture.md"',
    '    op: "edit"',
    ...creates.flatMap((c) => [`  - path: "${c.path}"`, '    op: "create"']),
    "---",
    "",
    "## Target Files",
    "",
    ...blockLines,
  ];
  put(dir, `notes/${STORY}.md`, note.join("\n"));
  git(dir, "add", "--", "notes");
  git(dir, "commit", "-q", "-m", "story note");
  git(dir, "checkout", "-q", "-b", "dev");
  return dir;
}

async function openSession(dir) {
  const off = await guardrailsOff(dir, "quoted-path-fixture", "all", STORY, "test-project");
  expect(off.ok, JSON.stringify(off)).toBe(true);
  return off;
}

async function preview(dir) {
  return guardrailsReviewPreview(
    dir,
    { projectId: "test-project", token: "tok" },
    { checkLease: ownerLease, runGate: vi.fn(async () => ({ steps: [], reviewVerdict: "pass" })), runTests: vi.fn(noTests) },
  );
}

/** An untracked nested git repository (one commit) under a ship-artifact prefix; git lists it as ONE entry. */
function addNestedRepo(dir) {
  const nested = path.join(dir, NESTED);
  fs.mkdirSync(nested, { recursive: true });
  git(nested, "init", "-q");
  git(nested, "config", "commit.gpgsign", "false");
  put(nested, "inner.txt", "inner\n");
  git(nested, "add", "-A");
  git(nested, "commit", "-q", "-m", "inner");
  return nested;
}

describe("off-rail ship approved-block check reads unquoted paths", () => {
  beforeEach(() => {
    savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "rks-quoted-path-home-"));
    process.env.HOME = tmpHome;
    process.env.USERPROFILE = tmpHome;
    process.env.XDG_CONFIG_HOME = path.join(tmpHome, ".config");
    m.runGitPR.mockClear();
    m.runStagingMerge.mockClear();
    m.runCycleComplete.mockClear();
    m.commitAndEmbed.mockClear();
    vi.stubEnv("DENDRON_VAULT_PATH", "");
    vi.stubEnv("ROUTEKIT_NOTES_DIR", "");
  });

  afterEach(() => {
    h.fault = null;
    if (warnSpy) {
      warnSpy.mockRestore();
      warnSpy = null;
    }
    for (const k of ENV_KEYS) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
    for (const d of fixtureDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
    fs.rmSync(tmpHome, { recursive: true, force: true });
    vi.unstubAllEnvs();
  });

  it("AC2 a non-ASCII create target diverging from its approved block halts with approved_block_divergence naming the unquoted path", async () => {
    const dir = makeProject([{ path: CAFE, block: APPROVED }]);
    await openSession(dir);
    const before = headOf(dir);
    put(dir, CAFE, DIVERGED);
    // Precondition: without -z git C-quotes this name, which is the form the old enumeration read.
    expect(git(dir, "ls-files", "--others", "--exclude-standard").stdout).toContain('"dir/caf\\303\\251.txt"');

    const res = await guardrailsOn(dir, {}, "test-project");

    expect(res.ok).toBe(true);
    expect(res.haltReason).toBe("approved_block_divergence");
    expect(res.shipOutcome).toBe("halted");
    expect(res.autoShipped).toBe(false);
    expect(divergentPaths(res)).toEqual([CAFE]);
    expect(headOf(dir)).toBe(before);
    expect(offRailBranches(dir)).toBe("");
    expect(stagedPaths(dir)).toEqual([]);
    expect(m.commitAndEmbed).not.toHaveBeenCalled();
    expect(m.runGitPR).not.toHaveBeenCalled();
    expect(m.runStagingMerge).not.toHaveBeenCalled();
  }, 30_000);

  it("AC3 the review preview and the ship report the same haltReason and paths for a non-ASCII create target, a staged-then-deleted create target and an unresolvable stage path", async () => {
    const sessions = [
      {
        name: "non-ASCII",
        creates: [{ path: CAFE, block: APPROVED }],
        act: (dir) => put(dir, CAFE, DIVERGED),
      },
      {
        name: "staged-then-deleted",
        creates: [{ path: "work.txt", block: APPROVED }, { path: "gone.txt", block: APPROVED }],
        act: (dir) => {
          put(dir, "work.txt", APPROVED);
          put(dir, "gone.txt", DIVERGED);
          git(dir, "add", "--", "gone.txt");
          fs.rmSync(path.join(dir, "gone.txt"));
        },
      },
      {
        name: "unresolvable",
        creates: [{ path: "work.txt", block: APPROVED }],
        act: (dir) => {
          put(dir, "work.txt", DIVERGED);
          addNestedRepo(dir);
        },
      },
    ];
    const outcome = (r) => [r.haltReason ?? null, divergentPaths(r), r.unresolvablePaths ?? null];
    const rows = [];
    for (const s of sessions) {
      const dir = makeProject(s.creates);
      // Opened without openSession, whose assertion would sit inside this loop; the result is asserted after it.
      const off = await guardrailsOff(dir, "quoted-path-fixture", "all", STORY, "test-project");
      s.act(dir);
      const pre = await preview(dir);
      const res = await guardrailsOn(dir, {}, "test-project");
      rows.push({ name: s.name, opened: off.ok === true, preview: outcome(pre), ship: outcome(res) });
    }

    expect(rows).toHaveLength(3);
    expect(rows.map((r) => [r.name, r.opened])).toEqual([["non-ASCII", true], ["staged-then-deleted", true], ["unresolvable", true]]);
    expect(rows.map((r) => [r.name, r.preview])).toEqual([
      ["non-ASCII", ["approved_block_divergence", [CAFE], null]],
      ["staged-then-deleted", ["approved_block_divergence", ["gone.txt"], null]],
      ["unresolvable", ["approved_block_path_unresolvable", [], [NESTED]]],
    ]);
    expect(rows.map((r) => [r.name, r.ship])).toEqual(rows.map((r) => [r.name, r.preview]));
  }, 90_000);

  it("AC4 the guardrailsAbort report carries unquoted names with non-ASCII, quote and space characters, leading and trailing spaces kept", async () => {
    const dir = makeProject([{ path: "work.txt", block: APPROVED }]);
    const tracked = 'dir/tracked caf\u00e9 "q".txt';
    put(dir, tracked, "before\n");
    git(dir, "add", "--", tracked);
    git(dir, "commit", "-q", "-m", "tracked file");
    await openSession(dir);
    const untracked = ['dir/new caf\u00e9 "q".txt', " lead.txt", "trail.txt "];
    put(dir, tracked, "after\n");
    for (const p of untracked) put(dir, p, "new\n");

    const res = await guardrailsAbort(dir, {}, "test-project");

    expect(res.ok, JSON.stringify(res)).toBe(true);
    expect(outsideRks(res.discardedFiles)).toEqual([tracked]);
    expect([...outsideRks(res.discardedNewFiles)].sort()).toEqual([...untracked].sort());
    expect(outsideRks(res.discardedNewFiles)).toHaveLength(3);
    expect(res.changesDiscarded).toBe(res.discardedFiles.length + res.discardedNewFiles.length);
  }, 30_000);

  it("AC5 a create target staged and then deleted from the worktree is compared and halts with approved_block_divergence", async () => {
    const dir = makeProject([{ path: "work.txt", block: APPROVED }, { path: "gone.txt", block: APPROVED }]);
    await openSession(dir);
    const before = headOf(dir);
    put(dir, "work.txt", APPROVED);
    put(dir, "gone.txt", DIVERGED);
    git(dir, "add", "--", "gone.txt");
    fs.rmSync(path.join(dir, "gone.txt"));
    // Preconditions: the stage-set listing holds gone.txt (status AD); the changed-set listings do not.
    expect(statusEntries(dir)).toContain("AD gone.txt");
    expect(git(dir, "diff", "--name-only", "-z", before).stdout.split("\0")).not.toContain("gone.txt");
    expect(git(dir, "ls-files", "--others", "--exclude-standard", "-z").stdout.split("\0")).not.toContain("gone.txt");

    const res = await guardrailsOn(dir, {}, "test-project");

    expect(res.haltReason).toBe("approved_block_divergence");
    expect(divergentPaths(res)).toContain("gone.txt");
    expect(divergentPaths(res)).not.toContain("work.txt");
    expect(offRailBranches(dir)).toBe("");
    expect(m.commitAndEmbed).not.toHaveBeenCalled();
  }, 30_000);

  it("AC6 approvedBlockUnresolvablePaths returns exactly the unresolvable inputs", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "rks-unresolvable-"));
    fixtureDirs.push(root);
    const bad = ["", 42, null, "a\u0000b", path.join(root, "abs.mjs"), "a/../b", "../x", "./a", "a//b", "a/", "a/."];
    const good = ["a.mjs", "dir/caf\u00e9.mjs", "dir/a b.mjs", 'dir/q"uote.mjs', " lead.mjs", "trail.mjs "];

    const mixed = approvedBlockUnresolvablePaths(root, [...good, ...bad]);
    const onlyGood = approvedBlockUnresolvablePaths(root, good);
    const notArray = approvedBlockUnresolvablePaths(root, "not-an-array");

    expect(mixed).toEqual(bad);
    expect(mixed).toHaveLength(11);
    expect(onlyGood).toEqual([]);
    expect(good).toHaveLength(6);
    expect(notArray).toEqual([]);
  });

  it("AC7 a staged nested repository halts with approved_block_path_unresolvable and discards nothing", async () => {
    const dir = makeProject([{ path: "work.txt", block: APPROVED }]);
    await openSession(dir);
    const before = headOf(dir);
    put(dir, "work.txt", DIVERGED);
    const nested = addNestedRepo(dir);
    // Precondition: git lists the nested repository as ONE entry ending in "/", even under -uall.
    expect(statusEntries(dir)).toContain(`?? ${NESTED}`);

    warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const res = await guardrailsOn(dir, {}, "test-project");
    const haltLines = warnSpy.mock.calls
      .map((c) => c.map(String).join(" "))
      .filter((l) => l.includes("approved_block_path_unresolvable"));

    expect(res.ok).toBe(true);
    expect(res.haltReason).toBe("approved_block_path_unresolvable");
    expect(res.shipOutcome).toBe("halted");
    expect(res.autoShipped).toBe(false);
    expect(res.unresolvablePaths).toEqual([NESTED]);
    expect(res.storyId).toBe(STORY);
    expect("abort" in res).toBe(false);
    expect(res.buildAborted).toBeUndefined();
    expect(res.routeTo).toBeUndefined();
    expect(res.divergentFiles).toBeUndefined();
    expect(haltLines).toHaveLength(1);
    expect(headOf(dir)).toBe(before);
    expect(offRailBranches(dir)).toBe("");
    expect(stagedPaths(dir)).toEqual([]);
    expect(m.commitAndEmbed).not.toHaveBeenCalled();
    expect(m.runGitPR).not.toHaveBeenCalled();
    expect(m.runStagingMerge).not.toHaveBeenCalled();
    expect(fs.readFileSync(path.join(dir, "work.txt"), "utf8")).toBe(DIVERGED);
    expect(fs.readFileSync(path.join(nested, "inner.txt"), "utf8")).toBe("inner\n");
  }, 30_000);

  it("AC8 a non-ASCII hook source file counts as touching the canonical hook source", async () => {
    const withHookSource = () => {
      const dir = makeProject([{ path: "work.txt", block: APPROVED }]);
      put(dir, "packages/hooks/write/base.mjs", "// base hook\n");
      git(dir, "add", "--", "packages/hooks");
      git(dir, "commit", "-q", "-m", "hook source");
      return dir;
    };
    const control = withHookSource();
    await openSession(control);
    put(control, "work.txt", APPROVED);
    const controlRes = await guardrailsOn(control, {}, "test-project");

    const hooked = withHookSource();
    await openSession(hooked);
    put(hooked, "work.txt", APPROVED);
    put(hooked, "packages/hooks/write/caf\u00e9.mjs", "// hook\n");
    const hookedRes = await guardrailsOn(hooked, {}, "test-project");

    expect(controlRes.hookDeploy?.skipped).toBe("session_did_not_touch_canonical_hooks");
    expect(hookedRes.hookDeploy?.skipped).not.toBe("session_did_not_touch_canonical_hooks");
    expect(hookedRes.hookDeploy?.skipped).not.toBe("no_canonical_hooks_source");
    expect(hookedRes.hookDeploy?.synced === true || typeof hookedRes.hookDeploy?.error === "string").toBe(true);
  }, 60_000);

  it("AC9 a case variant of a declared create path halts with out_of_scope_changes and is not shipped", async () => {
    const dir = makeProject([{ path: "foo.txt", block: APPROVED }]);
    await openSession(dir);
    put(dir, "Foo.txt", DIVERGED);

    const res = await guardrailsOn(dir, {}, "test-project");

    expect(res.haltReason).toBe("out_of_scope_changes");
    expect(res.unstagedOutOfScope).toContain("Foo.txt");
    expect(res.autoShipped).toBe(false);
    expect(offRailBranches(dir)).toBe("");
    expect(m.commitAndEmbed).not.toHaveBeenCalled();
    expect(fs.readFileSync(path.join(dir, "Foo.txt"), "utf8")).toBe(DIVERGED);
  }, 30_000);

  it("AC10 control plain ASCII create targets equal to their approved blocks ship and are counted", async () => {
    const dir = makeProject([{ path: "work.txt", block: APPROVED }, { path: "other.txt", block: APPROVED }]);
    await openSession(dir);
    put(dir, "work.txt", APPROVED);
    put(dir, "other.txt", APPROVED);

    const res = await guardrailsOn(dir, {}, "test-project");

    expect(res.haltReason ?? null).toBeNull();
    expect(res.divergentFiles ?? []).toEqual([]);
    expect(res.autoShipped).toBe(true);
    expect(res.changesDetected).toBe(2);
    expect([...res.newFiles].sort()).toEqual(["other.txt", "work.txt"]);
  }, 30_000);

  it("AC11 control guardrailsAbort counts a plain ASCII session as before", async () => {
    const dir = makeProject([{ path: "work.txt", block: APPROVED }]);
    await openSession(dir);
    put(dir, "README.md", "# changed\n");
    put(dir, "a.txt", "a\n");
    put(dir, "b.txt", "b\n");

    const res = await guardrailsAbort(dir, {}, "test-project");

    expect(res.ok, JSON.stringify(res)).toBe(true);
    expect(outsideRks(res.discardedFiles)).toEqual(["README.md"]);
    expect([...outsideRks(res.discardedNewFiles)].sort()).toEqual(["a.txt", "b.txt"]);
    expect(res.changesDiscarded).toBe(res.discardedFiles.length + res.discardedNewFiles.length);
  }, 30_000);

  it("AC12 control a session whose only out-of-scope staged path is a ship artifact still ships", async () => {
    const dir = makeProject([{ path: "work.txt", block: APPROVED }]);
    await openSession(dir);
    put(dir, "work.txt", APPROVED);
    put(dir, "templates/generic/.routekit/hooks/write/extra.mjs", "// extra\n");

    const res = await guardrailsOn(dir, {}, "test-project");

    expect(res.haltReason ?? null).toBeNull();
    expect(res.unresolvablePaths).toBeUndefined();
    expect(res.autoShipped).toBe(true);
    expect(res.unstagedOutOfScope).toEqual([]);
    expect(res.newFiles).toEqual(["work.txt"]);
  }, 30_000);

  it("AC13 the preview refuses with change_not_assembled when the ship stage set cannot be listed and runs no gate", async () => {
    const dir = makeProject([{ path: CAFE, block: APPROVED }]);
    await openSession(dir);
    put(dir, CAFE, DIVERGED);
    const runGate = vi.fn(async () => ({ steps: [], reviewVerdict: "pass" }));
    const runTests = vi.fn(noTests);
    // Only the ship's own listing (exactly git status --porcelain -z -uall) fails. The preview's change assembly
    // passes --no-renames, so it is not matched.
    const isShipListing = (a) => a.length === 4 && a[0] === "status" && a[1] === "--porcelain" && a[2] === "-z" && a[3] === "-uall";
    const faulted = [];
    h.fault = (a) => {
      if (!isShipListing(a)) return null;
      faulted.push(a.join(" "));
      return { status: 128, signal: null, stdout: "", stderr: "boom-from-git" };
    };

    const res = await guardrailsReviewPreview(dir, { projectId: "test-project", token: "tok" }, { checkLease: ownerLease, runGate, runTests });
    h.fault = null;

    expect(faulted).toHaveLength(1);
    expect(res.ok).toBe(false);
    expect(res.reason).toBe("change_not_assembled");
    expect(res.step).toBe("ship-listing");
    expect(res.error).toContain("boom-from-git");
    expect("reviewVerdict" in res).toBe(false);
    expect(runGate).not.toHaveBeenCalled();
    expect(runTests).not.toHaveBeenCalled();
  }, 30_000);

  it("AC15 a session whose only change is an unresolvable stage path outside allowedFiles previews the ship's halt, not no_changes", async () => {
    const dir = makeProject([{ path: "work.txt", block: APPROVED }]);
    await openSession(dir);
    const before = headOf(dir);
    const nested = addNestedRepo(dir);
    // Preconditions: git lists the nested repository as ONE entry ending in "/", and no allowedFiles path exists.
    expect(statusEntries(dir)).toContain(`?? ${NESTED}`);
    expect(fs.existsSync(path.join(dir, "work.txt"))).toBe(false);

    const pre = await preview(dir);
    warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const res = await guardrailsOn(dir, {}, "test-project");

    expect("reason" in pre).toBe(false);
    expect([pre.ok, pre.reviewVerdict, pre.haltReason, pre.unresolvablePaths]).toEqual([true, "block", "approved_block_path_unresolvable", [NESTED]]);
    expect([res.haltReason, res.unresolvablePaths, res.shipOutcome]).toEqual(["approved_block_path_unresolvable", [NESTED], "halted"]);
    expect(headOf(dir)).toBe(before);
    expect(offRailBranches(dir)).toBe("");
    expect(m.commitAndEmbed).not.toHaveBeenCalled();
    expect(fs.readFileSync(path.join(nested, "inner.txt"), "utf8")).toBe("inner\n");
  }, 30_000);

  it("AC16 the preview's stage-set listing leaves .git/index byte-identical when a tracked file has a stale stat", async () => {
    const dir = makeProject([{ path: "work.txt", block: APPROVED }]);
    put(dir, "stale.txt", "same\n");
    git(dir, "add", "--", "stale.txt");
    git(dir, "commit", "-q", "-m", "stale file");
    await openSession(dir);
    put(dir, "work.txt", APPROVED);
    // Same bytes, new mtime: a git status that takes optional locks refreshes this entry and rewrites the index.
    fs.utimesSync(path.join(dir, "stale.txt"), new Date(1e12), new Date(1e12));
    const readIndex = () => fs.readFileSync(path.join(dir, ".git", "index")).toString("hex");
    const before = readIndex();

    const res = await preview(dir);
    const after = readIndex();

    expect(res.ok).toBe(true);
    expect(res.haltReason ?? null).toBeNull();
    expect(after === before).toBe(true);
  }, 30_000);
});
