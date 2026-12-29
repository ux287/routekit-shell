// backlog.fix.offrail-session-refuses-unreadable-git-state: rks_guardrails_off does not open a session
// when the commit, the branch or git status cannot be read. Real temp git repos. child_process is a
// pass-through that, while `fault.root` is set, fails the git commands `fault.match` selects there.
import { describe, it, expect, vi, afterEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { makeTempDir, initGitRepo, writeFile } from "../helpers/tmp.mjs";
import { approvedEditBlocks } from "../helpers/approved-edit-block.mjs";

const fault = vi.hoisted(() => ({ root: null, match: null, answer: null, hits: 0 }));

vi.mock("child_process", async (importOriginal) => {
  const actual = await importOriginal();
  const { realpathSync } = await import("node:fs");
  const real = (p) => { try { return realpathSync(p); } catch { return p; } };
  const intercept = (line, opts) => {
    if (!fault.root || !opts?.cwd || real(opts.cwd) !== fault.root || !fault.match(line)) return null;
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
    spawnSync: (cmd, args, opts) => intercept(lineOf(cmd, args), opts) ?? actual.spawnSync(cmd, args, opts),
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

const { guardrailsOff } = await import("../../packages/mcp-rks/src/server/guardrails-audit.mjs");

const TEST_TIMEOUT = 120_000;
const STORY_ID = "backlog.fix.fixture";
// backlog.feat.guard-change-refused-before-build: the fixture target moved off packages/mcp-rks/, which is
// rks-owned in a child fixture (AC43, guard_change_in_child), to a path in neither guard list.
const IN_SCOPE = "packages/app/src/example.mjs";
const REASON = "git_state_unreadable";
const SCOPE_FILE = ".rks/active-scope.json";
const STATE_FILE = ".rks/guardrails-state.json";
const LOG_FILE = ".rks/guardrails-off-sessions.jsonl";

const COMMIT = (line) => line === "git rev-parse HEAD";
const BRANCH = (line) => line === "git branch --show-current";
const STATUS = (line) => /^git status\b/.test(line);

// How git fails, and the cause the message must carry.
const CAUSE = "injected git failure";
const EXIT = { answer: { status: 128, stderr: `fatal: ${CAUSE}\n` }, cause: CAUSE };
const KILLED = { answer: { signal: "SIGKILL" }, cause: "SIGKILL" };
const NOT_STARTED = { answer: { error: Object.assign(new Error("spawnSync git ENOENT"), { code: "ENOENT" }) }, cause: "ENOENT" };

const dirs = [];

function git(cwd, args) {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", timeout: 15_000 });
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
  return r.stdout.trim();
}

/** A project folder with a hook tree and an ARCH-approved story. `repo`: "committed", "empty" or "none". */
function makeProject({ repo = "committed", framework = false } = {}) {
  const dir = fs.realpathSync(makeTempDir("offrail-open-git-state"));
  dirs.push(dir);
  const put = (rel, body) => writeFile(path.join(dir, rel), body);
  put(".gitignore", ".rks/\n.routekit/hooks.bak/\n");
  put(".routekit/hooks/write/w.mjs", "export default {};\n");
  put(".routekit/hooks/read/r.mjs", "export default {};\n");
  put(".routekit/hooks/system/s.mjs", "export default {};\n");
  put(".routekit/hooks-manifest.json", JSON.stringify({
    hooks: [{ name: "w", tier: "write" }, { name: "r", tier: "read" }, { name: "s", tier: "system" }],
  }));
  if (framework) put(".rks/project.json", JSON.stringify({ frameworkProject: true }));
  put(IN_SCOPE, "original\n");
  put("README.md", "original\n");
  put(`notes/${STORY_ID}.md`, [
    "---", `id: "${STORY_ID}"`, 'phase: "arch-approved"', "targetFiles:", `  - path: "${IN_SCOPE}"`, '    op: "edit"', "---", "", "## Problem", "",
    // backlog.fix.anchor-only-edit-story-reaches-build: IN_SCOPE exists, so the note approves a change to it and every
    // row reaches the refusal it asserts.
    approvedEditBlocks([{ path: IN_SCOPE, base: "original\n", written: "changed\n" }]),
  ].join("\n"));
  if (repo === "none") return { dir, base: null };
  initGitRepo(dir, { branch: "staging" });
  if (repo === "empty") return { dir, base: null };
  git(dir, ["config", "user.email", "fixture@example.com"]);
  git(dir, ["config", "user.name", "Fixture"]);
  git(dir, ["config", "commit.gpgsign", "false"]);
  git(dir, ["config", "core.hooksPath", ".git/hooks"]);
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "-m", "baseline"]);
  return { dir, base: git(dir, ["rev-parse", "HEAD"]) };
}

const open = (dir, { scope = "all", storyId = STORY_ID } = {}) => guardrailsOff(dir, "t", scope, storyId, "test-project");

async function withFault(dir, match, kind, run) {
  Object.assign(fault, { root: dir, match, answer: kind.answer, hits: 0 });
  try {
    return await run();
  } finally {
    fault.root = null;
  }
}

const readOrNull = (dir, rel) => {
  const file = path.join(dir, rel);
  return fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null;
};

/** Every path under .routekit with its content, and the three files a session writes. */
function guardFiles(dir) {
  const root = path.join(dir, ".routekit");
  const hooks = fs.readdirSync(root, { recursive: true }).map(String).sort().map((rel) => {
    const file = path.join(root, rel);
    return [rel, fs.statSync(file).isFile() ? fs.readFileSync(file, "utf8") : "dir"];
  });
  return { hooks, files: [SCOPE_FILE, STATE_FILE, LOG_FILE].map((rel) => readOrNull(dir, rel)) };
}

const logEntries = (dir) => (readOrNull(dir, LOG_FILE) ?? "").split("\n").filter(Boolean).map((l) => JSON.parse(l));

/** One failing open, in the shape of refused(label). */
async function attempt(label, match, kind, { storyId, ...project } = {}) {
  const { dir } = makeProject(project);
  const res = await withFault(dir, match, kind, () => open(dir, { storyId }));
  const message = String(res.message);
  return {
    label,
    faulted: fault.hits > 0,
    ok: res.ok,
    reason: res.reason,
    namesCheck: /git state/i.test(message),
    namesCause: message.includes(kind.cause),
  };
}
const refused = (label) => ({ label, faulted: true, ok: false, reason: REASON, namesCheck: true, namesCause: true });

afterEach(() => {
  fault.root = null;
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

describe("rks_guardrails_off does not open a session when git cannot be read", () => {
  it("refuses when the commit, branch or status read exits with an error", async () => {
    const rows = [
      await attempt("commit", COMMIT, EXIT),
      await attempt("branch", BRANCH, EXIT),
      await attempt("status", STATUS, EXIT),
      await attempt("status, framework project without a story", STATUS, EXIT, { framework: true, storyId: null }),
    ];
    // backlog.feat.guard-change-refused-before-build (AC23): the framework project without a story is now
    // refused before git is read, with problemId_required, so that row no longer names the git-state check.
    // It still refuses (ok false). This expects more refusing, not less.
    const framework = rows.pop();
    expect(rows).toEqual(["commit", "branch", "status"].map(refused));
    expect(framework).toMatchObject({ label: "status, framework project without a story", ok: false, reason: "problemId_required" });
  }, TEST_TIMEOUT);

  it("refuses when a read is killed or git cannot start", async () => {
    const rows = [
      await attempt("commit, killed", COMMIT, KILLED),
      await attempt("status, killed", STATUS, KILLED),
      await attempt("commit, not started", COMMIT, NOT_STARTED),
      await attempt("status, not started", STATUS, NOT_STARTED),
    ];
    expect(rows).toEqual(["commit, killed", "status, killed", "commit, not started", "status, not started"].map(refused));
  }, TEST_TIMEOUT);

  it("refuses in a folder without a git repo and in a repo without a commit", async () => {
    const rows = [];
    for (const repo of ["none", "empty"]) {
      const { dir } = makeProject({ repo });
      const before = guardFiles(dir);
      const res = await open(dir);
      rows.push({
        repo,
        ok: res.ok,
        reason: res.reason,
        namesCommand: String(res.message).includes("git rev-parse HEAD"),
        saysRetry: /then retry/i.test(String(res.message)),
        saysCommitNeeded: /at least one commit/i.test(String(res.message)),
        untouched: JSON.stringify(guardFiles(dir)) === JSON.stringify(before),
      });
    }
    expect(rows).toEqual(["none", "empty"].map((repo) => ({
      repo, ok: false, reason: REASON, namesCommand: true, saysRetry: true, saysCommitNeeded: true, untouched: true,
    })));
  }, TEST_TIMEOUT);

  it("leaves the hooks, guard state, scope file and session log as they were", async () => {
    const rows = [];
    for (const [read, match] of [["commit", COMMIT], ["branch", BRANCH], ["status", STATUS]]) {
      for (const usedBefore of [false, true]) {
        const { dir } = makeProject();
        if (usedBefore) {
          writeFile(path.join(dir, STATE_FILE), '{"active":true}\n');
          writeFile(path.join(dir, LOG_FILE), '{"sessionId":"earlier"}\n');
        }
        const before = guardFiles(dir);
        const res = await withFault(dir, match, EXIT, () => open(dir));
        rows.push({ read, usedBefore, reason: res.reason, untouched: JSON.stringify(guardFiles(dir)) === JSON.stringify(before) });
      }
    }
    expect(rows).toEqual([
      { read: "commit", usedBefore: false, reason: REASON, untouched: true },
      { read: "commit", usedBefore: true, reason: REASON, untouched: true },
      { read: "branch", usedBefore: false, reason: REASON, untouched: true },
      { read: "branch", usedBefore: true, reason: REASON, untouched: true },
      { read: "status", usedBefore: false, reason: REASON, untouched: true },
      { read: "status", usedBefore: true, reason: REASON, untouched: true },
    ]);
  }, TEST_TIMEOUT);

  it("records no session for the refused call, and a true one once git can be read", async () => {
    const { dir, base } = makeProject();
    writeFile(path.join(dir, "README.md"), "written before the session\n");
    const refusal = await withFault(dir, STATUS, EXIT, () => open(dir));
    expect(refusal.ok).toBe(false);
    expect(logEntries(dir)).toEqual([]);
    const res = await open(dir);
    expect(res.ok).toBe(true);
    expect(logEntries(dir)).toMatchObject([
      { sessionId: res.sessionId, headCommit: base, branch: "staging", dirtyAtStart: true, preExistingDirty: ["README.md"] },
    ]);
  }, TEST_TIMEOUT);

  it("leaves the refusals that come before the git read as they were", async () => {
    const cases = [
      ["invalid scope", /Invalid scope/, () => {}, { scope: "bogus" }],
      ["no story", /problemId_required/, () => {}, { storyId: null }],
      ["story note missing", /story_note_not_on_branch/, () => {}, { storyId: "backlog.fix.absent" }],
      ["hooks missing", /hooks directory missing/, (dir) => fs.rmSync(path.join(dir, ".routekit/hooks"), { recursive: true }), {}],
      ["already off", /already off/, (dir) => open(dir), {}],
    ];
    const rows = [];
    const healthyResults = [];
    const faultedResults = [];
    for (const [label, expected, prepare, options] of cases) {
      const { dir } = makeProject();
      await prepare(dir);
      const healthy = await open(dir, options);
      const faulted = await withFault(dir, STATUS, EXIT, () => open(dir, options));
      rows.push({ label, ok: healthy.ok, expectedRefusal: expected.test(String(healthy.reason ?? healthy.error)), statusReads: fault.hits });
      healthyResults.push({ label, result: healthy });
      faultedResults.push({ label, result: faulted });
    }
    expect(rows).toEqual([
      { label: "invalid scope", ok: false, expectedRefusal: true, statusReads: 0 },
      { label: "no story", ok: false, expectedRefusal: true, statusReads: 0 },
      { label: "story note missing", ok: false, expectedRefusal: true, statusReads: 0 },
      { label: "hooks missing", ok: false, expectedRefusal: true, statusReads: 0 },
      { label: "already off", ok: false, expectedRefusal: true, statusReads: 0 },
    ]);
    expect(faultedResults).toEqual(healthyResults);
  }, TEST_TIMEOUT);

  it("opens on a clean tree and on one with uncommitted changes when git can be read", async () => {
    const rows = [];
    for (const dirty of [[], ["README.md", "notes/pre-existing.md"]]) {
      const { dir, base } = makeProject();
      for (const rel of dirty) writeFile(path.join(dir, rel), "written before the session\n");
      const res = await open(dir);
      const entries = logEntries(dir);
      const [entry] = entries;
      rows.push({
        ok: res.ok,
        returnsRealCommit: res.headCommit === base,
        returnsBranch: res.branch,
        allowedFiles: res.allowedFiles,
        entryCount: entries.length,
        logsSameSession: entry.sessionId === res.sessionId,
        logsRealCommit: entry.headCommit === base,
        logsBranch: entry.branch,
        dirtyAtStart: entry.dirtyAtStart,
        preExistingDirty: [...entry.preExistingDirty].sort(),
        writeHookLive: readOrNull(dir, ".routekit/hooks/write/w.mjs") !== null,
        writeHookMoved: readOrNull(dir, ".routekit/hooks.bak/write/w.mjs") !== null,
        guardActive: JSON.parse(readOrNull(dir, STATE_FILE)).active,
        scopeFileWritten: readOrNull(dir, SCOPE_FILE) !== null,
      });
    }
    const opened = {
      ok: true,
      returnsRealCommit: true,
      returnsBranch: "staging",
      allowedFiles: [IN_SCOPE],
      entryCount: 1,
      logsSameSession: true,
      logsRealCommit: true,
      logsBranch: "staging",
      writeHookLive: false,
      writeHookMoved: true,
      guardActive: false,
      scopeFileWritten: true,
    };
    expect(rows).toEqual([
      { ...opened, dirtyAtStart: false, preExistingDirty: [] },
      { ...opened, dirtyAtStart: true, preExistingDirty: ["README.md", "notes/pre-existing.md"] },
    ]);
  }, TEST_TIMEOUT);
});
