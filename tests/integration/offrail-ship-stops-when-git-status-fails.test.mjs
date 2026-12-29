// backlog.fix.offrail-ship-stops-when-git-status-fails: rks_guardrails_on does not ship when it could
// not list the files to ship or read the git state. Real temp git repos with a bare origin.
// child_process is a pass-through that, while `fault.root` is set, records the git commands run in the
// fixture and fails the ones `fault.match` selects. Every fixture spawn is bounded.
import { describe, it, expect, vi, afterEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { makeTempDir, initGitRepo, writeFile } from "../helpers/tmp.mjs";
import { approvedEditBlocks } from "../helpers/approved-edit-block.mjs";

const fault = vi.hoisted(() => ({ root: null, match: null, answer: null, hits: 0, seen: [] }));

vi.mock("child_process", async (importOriginal) => {
  const actual = await importOriginal();
  const { realpathSync } = await import("node:fs");
  const real = (p) => { try { return realpathSync(p); } catch { return p; } };
  const intercept = (line, opts) => {
    if (!fault.root || !opts?.cwd || real(opts.cwd) !== fault.root || !line.startsWith("git ")) return null;
    fault.seen.push(line);
    if (!fault.match(line)) return null;
    fault.hits += 1;
    return { status: null, signal: null, stdout: "", stderr: "", ...fault.answer };
  };
  // The shape Node gives a failed execSync: stderr is in the message, a signal is only a property.
  const failure = (line, a) => a.error ?? Object.assign(
    new Error(`Command failed: ${line}${a.stderr ? `\n${a.stderr}` : ""}`),
    { status: a.status, signal: a.signal, stdout: a.stdout, stderr: a.stderr },
  );
  const lineOf = (cmd, args) => [cmd, ...(Array.isArray(args) ? args : [])].join(" ");
  const over = {
    spawnSync: (cmd, args, opts) =>
      intercept(lineOf(cmd, args), opts) ?? actual.spawnSync(cmd, args, opts),
    execSync: (cmd, opts) => {
      const a = intercept(String(cmd), opts);
      if (a) throw failure(String(cmd), a);
      return actual.execSync(cmd, { timeout: 60_000, ...opts });
    },
    execFileSync: (cmd, args, opts) => {
      const a = intercept(lineOf(cmd, args), opts);
      if (a) throw failure(lineOf(cmd, args), a);
      return actual.execFileSync(cmd, args, opts);
    },
  };
  return { ...actual, ...over, default: { ...actual, ...over } };
});

const { guardrailsOff, guardrailsOn, guardrailsAbort } = await import("../../packages/mcp-rks/src/server/guardrails-audit.mjs");

const TEST_TIMEOUT = 120_000;
const STORY_ID = "backlog.fix.fixture";
// backlog.feat.guard-change-refused-before-build: the fixture target moved off packages/mcp-rks/, which is
// rks-owned in a child fixture (AC43, guard_change_in_child), to a path in neither guard list.
const IN_SCOPE = "packages/app/src/example.mjs";
const TRACKED = "README.md";
const UNTRACKED = "notes/pre-existing.md";
const ORIGINAL = "original\n";
const EDITED = "edited in the session\n";
const EARLIER = "written before the session\n";
const CAUSE = "injected git failure";

// Which command fails. Only the file listing passes -uall.
const LISTING = (line) => /^git status\b/.test(line) && /(^| )-uall\b/.test(line);
const STATUS = (line) => /^git status\b/.test(line) && !LISTING(line);
const COMMIT = (line) => line === "git rev-parse HEAD";
const BRANCH = (line) => line === "git branch --show-current";
const ANY_STATUS = (line) => /^git status\b/.test(line);

// How it fails, and the cause the message must carry.
const spawnError = (code) => Object.assign(new Error(`spawnSync git ${code}`), { code });
const EXIT = { answer: { status: 128, stderr: `fatal: ${CAUSE}\n` }, cause: CAUSE };
const KILLED = { answer: { signal: "SIGKILL" }, cause: "SIGKILL" };
const NOT_STARTED = { answer: { error: spawnError("ENOENT") }, cause: "ENOENT" };
const TIMED_OUT = { answer: { signal: "SIGTERM", error: spawnError("ETIMEDOUT") }, cause: "ETIMEDOUT" };

const LISTING_NAME = /files to ship/i;
const STATE_NAME = /git state/i;
const WORK_IS_SAFE = /still in the (work(ing )?)?tree/i;
const CHANGING = /^git (add|commit|checkout|switch|merge|push|reset|stash|clean|branch -[dDmM])( |$)/;

function git(cwd, args) {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", timeout: 15_000 });
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
  return r.stdout.trim();
}

const dirs = [];
const read = (repo, rel) => fs.readFileSync(path.join(repo.dir, rel), "utf8");
const exists = (repo, rel) => fs.existsSync(path.join(repo.dir, rel));

function tempDir(tag) {
  const dir = fs.realpathSync(makeTempDir(tag));
  dirs.push(dir);
  return dir;
}

/** A repo on staging with a bare origin, a hook tree and an ARCH-approved story. */
function makeRepo({ targetFiles = [IN_SCOPE], posture = "advisory" } = {}) {
  const dir = tempDir("offrail-ship-status-fails");
  const bare = tempDir("offrail-ship-status-fails-origin");
  const put = (rel, body) => writeFile(path.join(dir, rel), body);
  put(".gitignore", ".rks/\n.routekit/hooks.bak/\n");
  put(".routekit/hooks/write/w.mjs", "export default {};\n");
  put(".routekit/hooks/read/r.mjs", "export default {};\n");
  put(".routekit/hooks/system/s.mjs", "export default {};\n");
  put(".routekit/hooks-manifest.json", JSON.stringify({
    hooks: [{ name: "w", tier: "write" }, { name: "r", tier: "read" }, { name: "s", tier: "system" }],
  }));
  put(".rks/review-policy.yaml", `enabled: false\noffRail: ${posture}\n`);
  put(IN_SCOPE, ORIGINAL);
  put(TRACKED, ORIGINAL);
  const targets = targetFiles.flatMap((t) => [`  - path: "${t}"`, '    op: "edit"']);
  put(`notes/${STORY_ID}.md`, [
    "---", `id: "${STORY_ID}"`, 'phase: "arch-approved"', ...(targets.length ? ["targetFiles:", ...targets] : []), "---", "", "## Problem", "",
    // backlog.fix.offrail-fixture-approved-blocks-integration: the session writes EDITED over ORIGINAL; the note
    // approves exactly that whenever IN_SCOPE is a target.
    ...(targetFiles.includes(IN_SCOPE) ? [approvedEditBlocks([{ path: IN_SCOPE, base: ORIGINAL, written: EDITED }])] : []),
  ].join("\n"));
  initGitRepo(bare, { branch: "staging", bare: true });
  initGitRepo(dir, { branch: "staging" });
  git(dir, ["config", "user.email", "fixture@example.com"]);
  git(dir, ["config", "user.name", "Fixture"]);
  git(dir, ["config", "commit.gpgsign", "false"]);
  git(dir, ["config", "core.hooksPath", ".git/hooks"]);
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "-m", "baseline"]);
  git(dir, ["remote", "add", "origin", bare]);
  git(dir, ["push", "-q", "-u", "origin", "staging"]);
  return { dir, bare, base: git(dir, ["rev-parse", "HEAD"]) };
}

/** An open off-rail session with one in-scope edit, on top of work left from before the session. */
async function openSession({ earlierWork = true, ...opts } = {}) {
  const repo = makeRepo(opts);
  if (earlierWork) {
    writeFile(path.join(repo.dir, TRACKED), EARLIER);
    writeFile(path.join(repo.dir, UNTRACKED), EARLIER);
  }
  const off = await guardrailsOff(repo.dir, "t", "all", STORY_ID, "test-project");
  if (!off.ok) throw new Error(`fixture could not open a session: ${JSON.stringify(off)}`);
  writeFile(path.join(repo.dir, IN_SCOPE), EDITED);
  return repo;
}

async function withFault(repo, match, answer, run) {
  Object.assign(fault, { root: repo.dir, match, answer, hits: 0, seen: [] });
  try {
    return await run();
  } finally {
    fault.root = null;
  }
}

const turnOn = (repo, match, kind, options = {}) =>
  withFault(repo, match, kind.answer, () => guardrailsOn(repo.dir, options, "test-project"));

/** What the call left behind, read back from git and from disk. */
const leftBehind = (repo) => ({
  changing: fault.seen.filter((line) => CHANGING.test(line)),
  branches: git(repo.dir, ["branch", "--format=%(refname:short)"]),
  headMoved: git(repo.dir, ["rev-parse", "HEAD"]) !== repo.base,
  originMoved: git(repo.bare, ["rev-parse", "staging"]) !== repo.base,
  staged: git(repo.dir, ["diff", "--cached", "--name-only"]),
  files: [IN_SCOPE, TRACKED, UNTRACKED].map((rel) => read(repo, rel)),
});
const NOTHING_SHIPPED = {
  changing: [], branches: "staging", headMoved: false, originMoved: false, staged: "", files: [EDITED, EARLIER, EARLIER],
};

/** Runs one failing ship and reports it in the shape of refused(label). */
async function attempt(label, match, kind, name, opts = {}) {
  const repo = await openSession(opts);
  const res = await turnOn(repo, match, kind);
  const message = String(res.message);
  return {
    label,
    faulted: fault.hits > 0,
    outcome: res.shipOutcome,
    autoShipped: res.autoShipped,
    namesCheck: name.test(message),
    namesCause: message.includes(kind.cause),
    saysWorkIsSafe: WORK_IS_SAFE.test(message),
    ...leftBehind(repo),
  };
}
const refused = (label) => ({
  label, faulted: true, outcome: "failed", autoShipped: false, namesCheck: true, namesCause: true, saysWorkIsSafe: true, ...NOTHING_SHIPPED,
});

afterEach(() => {
  fault.root = null;
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

describe("rks_guardrails_on does not ship when git cannot be read", () => {
  it("refuses when listing the files to ship fails, however it fails", async () => {
    const rows = [
      await attempt("exit", LISTING, EXIT, LISTING_NAME),
      await attempt("killed", LISTING, KILLED, LISTING_NAME),
      await attempt("not started", LISTING, NOT_STARTED, LISTING_NAME),
      await attempt("timed out", LISTING, TIMED_OUT, LISTING_NAME),
    ];
    expect(rows).toEqual(["exit", "killed", "not started", "timed out"].map(refused));
  }, TEST_TIMEOUT);

  it("refuses when the commit, branch or status read fails", async () => {
    const rows = [
      await attempt("commit", COMMIT, EXIT, STATE_NAME),
      await attempt("branch", BRANCH, EXIT, STATE_NAME),
      await attempt("status", STATUS, EXIT, STATE_NAME),
    ];
    expect(rows).toEqual(["commit", "branch", "status"].map(refused));
    // backlog.feat.guard-change-refused-before-build (AC4): a story without target files can no longer
    // open a session at all, so its ship row is replaced by the refusal at guardrails_off. This expects
    // more refusing, not less.
    const noTargets = makeRepo({ targetFiles: [] });
    const off = await guardrailsOff(noTargets.dir, "t", "all", STORY_ID, "test-project");
    expect(off.ok).toBe(false);
    expect(off.reason).toBe("guard_targets_unreadable");
  }, TEST_TIMEOUT);

  it("refuses when the git state read is killed or cannot start", async () => {
    const rows = [
      await attempt("killed", STATUS, KILLED, STATE_NAME),
      await attempt("not started", STATUS, NOT_STARTED, STATE_NAME),
    ];
    expect(rows).toEqual(["killed", "not started"].map(refused));
  }, TEST_TIMEOUT);

  it("refuses when every git status fails", async () => {
    const row = await attempt("all", ANY_STATUS, EXIT, /files to ship|git state/i);
    expect(row).toEqual(refused("all"));
  }, TEST_TIMEOUT);

  it("refuses under offRail block and offRail advisory", async () => {
    const rows = [
      await attempt("block, listing", LISTING, EXIT, LISTING_NAME, { posture: "block" }),
      await attempt("block, state", STATUS, EXIT, STATE_NAME, { posture: "block" }),
      await attempt("advisory, listing", LISTING, EXIT, LISTING_NAME, { posture: "advisory" }),
      await attempt("advisory, state", STATUS, EXIT, STATE_NAME, { posture: "advisory" }),
    ];
    expect(rows).toEqual(["block, listing", "block, state", "advisory, listing", "advisory, state"].map(refused));
  }, TEST_TIMEOUT);

  it("records the failure in the session log", async () => {
    const recorded = [];
    for (const match of [LISTING, STATUS]) {
      const repo = await openSession();
      const res = await turnOn(repo, match, EXIT);
      const entries = read(repo, ".rks/guardrails-off-sessions.jsonl").split("\n").filter(Boolean).map((l) => JSON.parse(l));
      const end = entries.filter((e) => e.sessionId === res.sessionId && e.endedAt && "changesDetected" in e);
      recorded.push([end.length, JSON.stringify(end).includes(CAUSE)]);
    }
    expect(recorded).toEqual([[1, true], [1, true]]);
  }, TEST_TIMEOUT);

  it("restores the hooks, turns the guard on and removes the scope file", async () => {
    const states = [];
    for (const match of [LISTING, STATUS]) {
      const repo = await openSession();
      const before = [exists(repo, ".routekit/hooks/write/w.mjs"), exists(repo, ".rks/active-scope.json")];
      const res = await turnOn(repo, match, EXIT);
      states.push({
        before,
        outcome: res.shipOutcome,
        hooksRestored: res.hooksRestored,
        write: exists(repo, ".routekit/hooks/write/w.mjs"),
        read: exists(repo, ".routekit/hooks/read/r.mjs"),
        backup: exists(repo, ".routekit/hooks.bak"),
        guardActive: JSON.parse(read(repo, ".rks/guardrails-state.json")).active,
        scopeFile: exists(repo, ".rks/active-scope.json"),
      });
    }
    const restored = {
      before: [false, true], outcome: "failed", hooksRestored: true, write: true, read: true, backup: false, guardActive: true, scopeFile: false,
    };
    expect(states).toEqual([restored, restored]);
  }, TEST_TIMEOUT);

  it("keeps the change-count message when the change count fails as well", async () => {
    const repo = await openSession();
    const res = await turnOn(repo, (line) => ANY_STATUS(line) || /^git diff --name-only\b/.test(line), EXIT);
    expect(res.shipOutcome).toBe("failed");
    expect(res.autoShipped).toBe(false);
    expect(res.changeCountError).toContain(CAUSE);
    expect(res.message).toMatch(/^Change detection FAILED \(/);
    expect(leftBehind(repo)).toEqual(NOTHING_SHIPPED);
  }, TEST_TIMEOUT);

  it("leaves a suppressed ship as it was", async () => {
    const rows = [];
    for (const match of [LISTING, STATUS]) {
      const repo = await openSession();
      const res = await turnOn(repo, match, EXIT, { skipAutoShip: true });
      rows.push({ ok: res.ok, outcome: res.shipOutcome, suppressed: res.autoShipSuppressed, shipError: res.shipError, ...leftBehind(repo) });
    }
    const skipped = { ok: true, outcome: "skipped", suppressed: true, shipError: undefined, ...NOTHING_SHIPPED };
    expect(rows).toEqual([skipped, skipped]);
  }, TEST_TIMEOUT);

  it("still aborts a session when the git state cannot be read", async () => {
    const repo = await openSession({ earlierWork: false });
    const res = await withFault(repo, BRANCH, EXIT.answer, () => guardrailsAbort(repo.dir, {}, "test-project"));
    expect(fault.hits).toBeGreaterThan(0);
    expect(res.ok).toBe(true);
    expect(res.aborted).toBe(true);
    expect(read(repo, IN_SCOPE)).toBe(ORIGINAL);
  }, TEST_TIMEOUT);

  // backlog.feat.offrail-scope-enforced-both-ends (AC4): the earlier out-of-scope work now halts the
  // ship, so the shipping control opens without it, and the halt is its own case below.
  it("control: the same fixture ships only the story's file when git works", async () => {
    const repo = await openSession({ earlierWork: false });
    const res = await turnOn(repo, () => false, EXIT);
    expect(res.autoShipped).toBe(true);
    expect(res.shipError).toBeUndefined();
    expect(res.haltReason).toBeUndefined();
    expect(res.unstagedOutOfScope).toEqual([]);
    expect(git(repo.bare, ["show", `staging:${IN_SCOPE}`])).toBe(EDITED.trim());
    expect(git(repo.bare, ["show", `staging:${TRACKED}`])).toBe(ORIGINAL.trim());
    expect(read(repo, TRACKED)).toBe(ORIGINAL);
    expect(exists(repo, UNTRACKED)).toBe(false);
  }, TEST_TIMEOUT);

  it("the same fixture with earlier out-of-scope work halts and ships nothing when git works", async () => {
    const repo = await openSession();
    const res = await turnOn(repo, () => false, EXIT);
    expect(res.haltReason).toBe("out_of_scope_changes");
    expect(res.shipOutcome).toBe("halted");
    expect(res.autoShipped).toBe(false);
    expect(res.shipError).toBeUndefined();
    expect([...res.unstagedOutOfScope].sort()).toEqual(["README.md", "notes/pre-existing.md"]);
    expect(leftBehind(repo)).toEqual(NOTHING_SHIPPED);
  }, TEST_TIMEOUT);
});
