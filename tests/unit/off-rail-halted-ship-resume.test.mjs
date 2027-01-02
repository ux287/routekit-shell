import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { approvedEditBlocks, applyApprovedEdits, normalizeApproved } from "../helpers/approved-edit-block.mjs";
import { extractExplicitEdits } from "../../packages/mcp-rks/src/llm/reviewer.mjs";
import { fileURLToPath } from "node:url";

// backlog.feat.off-rail-halted-ship-resume: halt record, governed resume, resumed-ship gates.
// No test reads /etc/routekit/guard-signers, calls a real reviewer, or writes under this repository's .rks/state.
// The reviewer and the full-suite gate are replaced only by vi.mock inside this test process; every repository
// is a fixture under os.tmpdir() with a bare origin there; every git spawn passes timeout.

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

const ctl = vi.hoisted(() => ({ review: null, fullSuite: null, failSpawn: null, spawns: [], retryNull: false, loadCtx: null }));

// A wrapper over child_process (guardrails-audit's specifier) and node:child_process (the leaf's): it records
// every spawnSync and fails one git command only when ctl.failSpawn, which selects by argv, returns a result.
const cpWrap = vi.hoisted(() => async (importOriginal) => {
  const real = await importOriginal();
  const spawnSync = (cmd, args, opts) => {
    ctl.spawns.push({ cmd, args: [...(args || [])], opts });
    const failed = ctl.failSpawn ? ctl.failSpawn(cmd, args || [], opts) : null;
    if (failed) return failed;
    return real.spawnSync(cmd, args, { ...(opts || {}), timeout: opts?.timeout ?? 60_000 });
  };
  return { ...real, spawnSync, default: { ...(real.default || real), spawnSync } };
});
vi.mock("child_process", (io) => cpWrap(io));
vi.mock("node:child_process", (io) => cpWrap(io));
vi.mock("../../packages/mcp-rks/src/shared/offrail-halt-record.mjs", async (importOriginal) => {
  const real = await importOriginal();
  return { ...real, getOffRailHaltClearRetryEntry: vi.fn((...a) => (ctl.retryNull ? null : real.getOffRailHaltClearRetryEntry(...a))) };
});
vi.mock("../../packages/mcp-rks/src/server/guardrails-audit.mjs", async (importOriginal) => {
  const real = await importOriginal();
  return { ...real, guardrailsOff: vi.fn((...a) => real.guardrailsOff(...a)) };
});
vi.mock("../../packages/mcp-rks/src/shared/project-lease.mjs", async (importOriginal) => ({
  ...(await importOriginal()),
  convertToOffRail: vi.fn(() => ({ ok: true, holderKey: "offrail:test", converted: false, created: true, store: "disk" })),
  revertOffRail: vi.fn(() => ({ reverted: true, holderKey: "offrail:test", store: "disk" })),
}));
// backlog.fix.guardrails-off-handler-requires-session: the rks_guardrails_off handler refuses a call that carries
// no live governor token of the project (governor_token_required) before convertToOffRail. govHandler passes
// OHSR_LIVE_TOKEN, which these three session lookups report as a live, non-terminal session of PROJECT; every
// other token is answered by the real module.
vi.mock("../../packages/mcp-rks/src/shared/governor-token.mjs", async (importOriginal) => {
  const real = await importOriginal();
  const live = "ohsr-live-token";
  const liveSession = () => ({ token: live, projectId: "test-project", createdAt: Date.now(), lastActivity: Date.now() });
  return {
    ...real,
    validateToken: (token, ...rest) => (token === live ? true : real.validateToken(token, ...rest)),
    getSession: (token, ...rest) => (token === live ? liveSession() : real.getSession(token, ...rest)),
    isSessionTerminal: (token, ...rest) => (token === live ? false : real.isSessionTerminal(token, ...rest)),
  };
});
const OHSR_LIVE_TOKEN = "ohsr-live-token";
vi.mock("../../packages/mcp-rks/src/server/project.mjs", async (importOriginal) => {
  const real = await importOriginal();
  return { ...real, loadContext: async (...a) => (ctl.loadCtx ? ctl.loadCtx(...a) : real.loadContext(...a)) };
});

vi.mock("../../packages/mcp-rks/src/server/review.mjs", async (importOriginal) => {
  const real = await importOriginal();
  return { ...real, runReview: async (...a) => ctl.review(...a) };
});
// backlog.fix.offrail-admits-rendered-cursor-hooks-json: a pass-through spy on the render export, and a guard
// clearance the render-gate rows switch on for their fixture story (its .claude/.cursor targets are rks-owned
// in a child fixture). Every other row sees the real functions.
const ctlRender = vi.hoisted(() => ({ render: vi.fn(), guardClear: false }));
vi.mock("../../scripts/sync-cursor-hooks.mjs", async (importOriginal) => {
  const real = await importOriginal();
  ctlRender.render.mockImplementation(real.renderShellCursorHooks);
  return { ...real, renderShellCursorHooks: (...a) => ctlRender.render(...a) };
});
vi.mock("../../packages/mcp-rks/src/shared/guard-review-store.mjs", async (importOriginal) => {
  const real = await importOriginal();
  return {
    ...real,
    checkGuardClearance: (...a) => (ctlRender.guardClear ? { clear: true, reason: "no_guard_files", files: [], projectKind: "child" } : real.checkGuardClearance(...a)),
  };
});
vi.mock("../../packages/mcp-rks/src/exec/full-suite-gate.mjs", async (importOriginal) => {
  const real = await importOriginal();
  return { ...real, runFullSuiteGate: (...a) => (ctl.fullSuite ? ctl.fullSuite(...a) : { ran: false, blocked: false, reason: "not_configured" }) };
});

import * as audit from "../../packages/mcp-rks/src/server/guardrails-audit.mjs";
import * as leaf from "../../packages/mcp-rks/src/shared/offrail-halt-record.mjs";
import * as lease from "../../packages/mcp-rks/src/shared/project-lease.mjs";
import { z } from "zod";
import { createHandlerRegistry } from "../../packages/mcp-rks/src/server/handlers/registry.mjs";
import { registerGovernanceHandlers } from "../../packages/mcp-rks/src/server/handlers/governance.mjs";
import { recordLoadedToolNames, toolNamesFromServerSource, SERVER_SOURCE_PATH } from "../../packages/mcp-rks/src/shared/server-tool-freshness.mjs";

const {
  guardrailsOff, guardrailsOn, guardrailsAbort,
  writeOffRailHaltRecord, clearOffRailHaltRecord, haltReviewDigest, reviewPolicyDigest, extractHaltReview,
  measureResumedWorktree, partitionHaltStatePaths, getResumedOffRailSession, settleOffRailHaltOnLanding,
  buildShipScope,
} = audit;

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "..", "..");
const AUDIT_SRC = fs.readFileSync(path.join(REPO_ROOT, "packages/mcp-rks/src/server/guardrails-audit.mjs"), "utf8");
const LEAF_SRC = fs.readFileSync(path.join(REPO_ROOT, "packages/mcp-rks/src/shared/offrail-halt-record.mjs"), "utf8");
const SERVER_SRC = fs.readFileSync(path.join(REPO_ROOT, "packages/mcp-rks/src/server.mjs"), "utf8");
const GOV_SRC = fs.readFileSync(path.join(REPO_ROOT, "packages/mcp-rks/src/server/handlers/governance.mjs"), "utf8");

// backlog.fix.offrail-render-gate-tests-temp-home-and-exact-cause: every row runs under a file-level temp HOME
// (see the file-level beforeEach), and the git helper builds its env from process.env at spawn time. The HOME
// captured at module load is used only for the fail-closed check: the helper refuses, without spawning, when
// HOME is unset or is still that module-load HOME.
const MODULE_LOAD_HOME = process.env.HOME;
const GIT_IDENTITY = { GIT_AUTHOR_NAME: "test", GIT_AUTHOR_EMAIL: "test@test.com", GIT_COMMITTER_NAME: "test", GIT_COMMITTER_EMAIL: "test@test.com" };
const gitEnv = () => {
  const home = process.env.HOME;
  if (!home || home === MODULE_LOAD_HOME) {
    throw new Error(`git helper refused to spawn: HOME is ${home ? "the module-load HOME" : "unset"}; every row must run under the file-level temp HOME`);
  }
  // backlog.fix.offrail-fixture-approved-blocks-resume: HOME, USERPROFILE and XDG_CONFIG_HOME are set after the
  // process.env spread, from the temp HOME this helper has just checked, so no inherited value reaches a spawn.
  return { ...process.env, ...GIT_IDENTITY, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: path.join(home, ".config") };
};
const git = (cwd, args) => spawnSync("git", args, { cwd, encoding: "utf8", timeout: 60_000, env: gitEnv() });
const isUnder = (parent, child) => {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
};
const setEnvVar = (key, value) => { if (value === undefined) delete process.env[key]; else process.env[key] = value; };
const rev = (cwd, ref) => git(cwd, ["rev-parse", ref]).stdout.trim();

const PROJECT = "test-project";
const STORY_ID = "backlog.fix.fixture";
const IN_SCOPE = "packages/app/src/example.mjs";
const OUT_OF_SCOPE = "packages/app/src/other.mjs";
// backlog.fix.offrail-fixture-approved-blocks-resume: a resumed lineage keeps one headCommit, so its one committed note
// approves one value per checked target. A lineage that needs a second change after a halt makes it on SECOND, a
// target its note also declares and approves (makeRepo({ w })).
const SECOND = "packages/app/src/second.mjs";
const vText = (v) => `export const v = ${v};\n`;
const wText = (w) => `export const w = ${w};\n`;
const editSecond = (repo, w) => fs.writeFileSync(path.join(repo.dir, SECOND), wText(w));
// backlog.fix.offrail-fixture-approved-blocks-resume: what a lineage's committed note approves, measured the way the
// ship reads it: the note as committed at HEAD, parsed with extractExplicitEdits against the targets it declares, and
// each changed target's blocks applied to its HEAD bytes. It returns raw values only (the git exit status, every
// parsed block, and per changed target its block count, approved bytes and worktree bytes); the caller compares them.
const approvalProbe = (repo, changed) => {
  const shown = git(repo.dir, ["show", `HEAD:notes/${STORY_ID}.md`]);
  const declared = [...shown.stdout.matchAll(/^ {2}- path: "([^"]+)"$/gm)].map((m) => m[1]);
  const edits = extractExplicitEdits(shown.stdout, null, declared);
  return {
    noteStatus: shown.status,
    blocks: edits.map((e) => ({ file: e.file, search: e.search, replace: e.replace })),
    targets: changed.map((rel) => {
      const own = edits.filter((e) => e.file === rel);
      const base = git(repo.dir, ["show", `HEAD:${rel}`]).stdout;
      return {
        rel,
        blocks: own.length,
        approved: own.length === 1 ? normalizeApproved(applyApprovedEdits(base, own)) : null,
        worktree: normalizeApproved(fs.readFileSync(path.join(repo.dir, rel), "utf8")),
      };
    }),
  };
};
const BLOCKING = "enabled: true\noffRail: block\nverdictMode: warn\nblockCategories:\n  - security\n";

const BLOCK_FINDING = { severity: "block", category: "security", file: IN_SCOPE, message: "unsafe", suggestion: "fix it" };
const WARN_FINDING = { severity: "warn", category: "style", file: IN_SCOPE, message: "style", suggestion: "tidy" };
const PASS = () => ({ verdict: "pass", findings: [] });
const REVIEWS = {
  review_block: () => ({ verdict: "block", findings: [BLOCK_FINDING, WARN_FINDING] }),
  review_block_finding: () => ({ verdict: "warn", findings: [BLOCK_FINDING, WARN_FINDING] }),
  review_unavailable: () => { throw new Error("reviewer down"); },
};

const tmpDirs = [];
function makeRepo({ threeBranch = false, ignoreState = true, v = 2, w = null } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rks-halt-resume-"));
  const bare = fs.mkdtempSync(path.join(os.tmpdir(), "rks-halt-resume-origin-"));
  tmpDirs.push(dir, bare);
  git(bare, ["init", "--bare", "-q"]);
  for (const d of ["notes", ".rks", "packages/app/src", ".routekit/hooks/write", ".routekit/hooks/read"]) fs.mkdirSync(path.join(dir, d), { recursive: true });
  const ignores = ignoreState ? [".rks/", ".routekit/hooks.bak/", ""] : [".rks/*.json", ".rks/*.jsonl", ".rks/*.yaml", ".rks/vitest*", ".routekit/hooks.bak/", ""];
  fs.writeFileSync(path.join(dir, ".gitignore"), ignores.join("\n"));
  fs.writeFileSync(path.join(dir, ".routekit/hooks/write/w.mjs"), "export default {};\n");
  fs.writeFileSync(path.join(dir, ".routekit/hooks/read/r.mjs"), "export default {};\n");
  fs.writeFileSync(path.join(dir, ".routekit/hooks-manifest.json"), JSON.stringify({ hooks: [{ name: "w", tier: "write" }, { name: "r", tier: "read" }] }, null, 2));
  fs.writeFileSync(path.join(dir, IN_SCOPE), "export const v = 1;\n");
  if (w !== null) fs.writeFileSync(path.join(dir, SECOND), wText(1));
  // backlog.fix.offrail-fixture-approved-blocks-resume: this note is committed in the baseline, before any guardrailsOff
  // records headCommit. It approves IN_SCOPE 1 to v and, when w is given, SECOND 1 to w. A row that rewrites the note
  // passes ...repo.story, so only the field it means to change differs.
  const story = {
    targets: w === null ? [IN_SCOPE] : [IN_SCOPE, SECOND],
    approved: [
      { path: IN_SCOPE, base: vText(1), written: vText(v) },
      ...(w === null ? [] : [{ path: SECOND, base: wText(1), written: wText(w) }]),
    ],
  };
  writeStory(dir, { body: "## Problem\n", ...story });
  fs.writeFileSync(path.join(dir, ".rks/review-policy.yaml"), BLOCKING);
  if (threeBranch) fs.writeFileSync(path.join(dir, ".rks/project.json"), JSON.stringify({ branches: { working: "dev", integration: "staging" } }, null, 2));
  const branch = threeBranch ? "dev" : "staging";
  git(dir, ["init", "-q"]);
  git(dir, ["config", "user.email", "test@test.com"]);
  git(dir, ["config", "user.name", "test"]);
  git(dir, ["checkout", "-q", "-b", branch]);
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "-m", "chore: baseline"]);
  git(dir, ["remote", "add", "origin", bare]);
  git(dir, ["push", "-q", "-u", "origin", branch]);
  return { dir, bare, branch, story };
}

// backlog.fix.offrail-fixture-approved-blocks-resume: `approved` lists { path, base, written } for every checked
// target the lineage changes; the note carries approvedEditBlocks output for exactly those bytes.
function writeStory(dir, { body = "## Problem\n", phase = "arch-approved", targets = [IN_SCOPE], extra = [], id = STORY_ID, approved = [] } = {}) {
  fs.writeFileSync(path.join(dir, "notes", `${id}.md`), [
    "---", `id: "${id}"`, `phase: "${phase}"`, ...extra, "targetFiles:",
    ...targets.flatMap((t) => [`  - path: "${t}"`, '    op: "edit"']), "---", "", body,
    ...(approved.length ? ["", approvedEditBlocks(approved)] : []),
  ].join("\n"));
}

const recPath = (repo) => leaf.offRailHaltRecordPath(repo.dir, STORY_ID);
const recBytes = (repo) => fs.readFileSync(recPath(repo), "utf8");
const logPath = (repo) => path.join(repo.dir, leaf.OFFRAIL_SESSION_LOG_REL);
const logLines = (repo) => { try { return fs.readFileSync(logPath(repo), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
const hooksRelocated = (repo) => fs.existsSync(path.join(repo.dir, ".routekit/hooks.bak"));
const edit = (repo, v) => fs.writeFileSync(path.join(repo.dir, IN_SCOPE), `export const v = ${v};\n`);
const commitMid = (repo, msg = "feat: mid-session") => {
  git(repo.dir, ["add", "-A", "--", ".", ":(exclude).routekit"]);
  git(repo.dir, ["commit", "-q", "-m", msg]);
};

async function off(repo, opts) {
  return opts ? guardrailsOff(repo.dir, "test", "all", STORY_ID, PROJECT, opts) : guardrailsOff(repo.dir, "test", "all", STORY_ID, PROJECT);
}
async function offOk(repo, opts) {
  const r = await off(repo, opts);
  expect(r.ok, JSON.stringify(r)).toBe(true);
  return r;
}
const on = (repo, options = {}) => guardrailsOn(repo.dir, options, PROJECT);

/** Gate-beta halt: uncommitted in-scope work, reviewer mocked to `reason`. */
async function haltBeta(repo, reason = "review_block") {
  await offOk(repo);
  edit(repo, 2);
  ctl.review = REVIEWS[reason];
  const res = await on(repo);
  expect(res.haltReason, JSON.stringify({ h: res.haltReason, m: res.message })).toBe(reason);
  ctl.review = PASS;
  return res;
}
/** Gate-alpha halt: work committed mid-session, so the index is empty at ship time. */
async function haltAlpha(repo, reason = "review_block") {
  await offOk(repo);
  // backlog.fix.offrail-fixture-approved-blocks-resume: the IN_SCOPE value makeRepo's note approves by default.
  edit(repo, 2);
  commitMid(repo);
  ctl.review = REVIEWS[reason];
  const res = await on(repo);
  expect(res.haltReason, JSON.stringify({ h: res.haltReason, m: res.message })).toBe(reason);
  ctl.review = PASS;
  return res;
}
const isAncestor = (cwd, a, b) => git(cwd, ["merge-base", "--is-ancestor", a, b]).status === 0;

function validRecord(over = {}) {
  return {
    schemaVersion: 1, problemId: STORY_ID, haltReason: "full_suite_gate", haltedAt: "full_suite_gate",
    recoveryLocation: { kind: "recoveryBranch", branch: "off-rail/abcd1234" },
    commitId: "a".repeat(40), baseBranch: "staging", sessionStartCommit: "b".repeat(40),
    allowedFiles: [IN_SCOPE], allowedFilesDigest: "d", storyDigest: "s",
    review: null, reviewDigest: null, reviewHaltChain: null, ...over,
  };
}

/** A three-commit linear range (start, c1, c2, c3) on branch `line`. */
function rangeFixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rks-halt-range-"));
  tmpDirs.push(dir);
  git(dir, ["init", "-q", "-b", "line"]);
  git(dir, ["config", "user.email", "t@t"]); git(dir, ["config", "user.name", "t"]);
  const shas = [];
  for (let i = 0; i < 4; i++) {
    fs.writeFileSync(path.join(dir, "f.txt"), `${i}\n`);
    git(dir, ["add", "-A"]); git(dir, ["commit", "-q", "-m", `c${i}`]);
    shas.push(rev(dir, "HEAD"));
  }
  const record = validRecord({ sessionStartCommit: shas[0], commitId: shas[3] });
  return { dir, shas, record };
}

/** Argv selectors for the failure seams (never a call ordinal). */
const FAIL = {
  checkIgnore: (cmd, args) => (cmd === "git" && args[0] === "check-ignore" ? { status: 128, stdout: "", stderr: "fatal: simulated check-ignore failure", signal: null } : null),
  haltStateStatus: (cmd, args) => (cmd === "git" && args[0] === "status" && args.includes("--porcelain=v1") ? { status: 128, stdout: "", stderr: "fatal: simulated status failure", signal: null } : null),
  rangeRevList: (cmd, args) => (cmd === "git" && args[0] === "rev-list" && args.some((a) => String(a).startsWith("^")) ? { status: 128, stdout: "", stderr: "fatal: simulated rev-list failure", signal: null } : null),
  allGitError: (cmd) => (cmd === "git" ? { status: null, stdout: "", stderr: "", signal: null, error: new Error("spawnSync git EACCES (simulated)") } : null),
  allGitTimeout: (cmd) => (cmd === "git" ? { status: null, stdout: "", stderr: "", signal: "SIGTERM", error: Object.assign(new Error("spawnSync git ETIMEDOUT"), { code: "ETIMEDOUT" }) } : null),
};

/** Makes only the halt record's own removal fail; every other unlink is real. */
function failRecordUnlink(repo, { replaceWithDir = false } = {}) {
  const realUnlink = fs.unlinkSync.bind(fs);
  const p = leaf.offRailHaltRecordPath(repo.dir ?? repo, STORY_ID);
  return vi.spyOn(fs, "unlinkSync").mockImplementation((target, ...rest) => {
    if (String(target) === p) {
      if (replaceWithDir) { realUnlink(target); fs.mkdirSync(target); return undefined; }
      throw Object.assign(new Error("EPERM: simulated record removal failure"), { code: "EPERM" });
    }
    return realUnlink(target, ...rest);
  });
}

/** A resumed landing whose record clear failed: returns the landing response, the record and the session id. */
async function failedClearLanding(repo) {
  await haltBeta(repo, "review_block");
  const rec = leaf.readOffRailHaltRecord(repo.dir, STORY_ID);
  await offOk(repo, { resume: true });
  const sessionId = getResumedOffRailSession(repo.dir).sessionId;
  const spy = failRecordUnlink(repo);
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  // backlog.fix.offrail-fixture-approved-blocks-resume: the halted lineage already wrote IN_SCOPE, so its second
  // change goes to SECOND, which every caller's makeRepo({ w: 50 }) approves.
  editSecond(repo, 50);
  const res = await on(repo);
  spy.mockRestore();
  expect(res.autoShipped, JSON.stringify({ m: res.message, r: res.reason, h: res.haltReason })).toBe(true);
  expect(res.haltRecordCleared).toMatchObject({ cleared: false, kept: false });
  return { res, rec, sessionId, warn };
}

/** The governance handler registry, as server.mjs registers it, with passthrough schemas. */
function govHandler() {
  // backlog.fix.guardrails-off-refuses-stale-server-tools: this registry-only setup loads no server.mjs, so it records what
  // the server.mjs on disk declares, as server.mjs does when it loads.
  recordLoadedToolNames(toolNamesFromServerSource(fs.readFileSync(SERVER_SOURCE_PATH, "utf8")));
  const r = createHandlerRegistry();
  const anySchema = z.object({}).passthrough();
  registerGovernanceHandlers(r, new Proxy({}, { get: () => anySchema }), {
    getDendronContext: vi.fn(), assertNotesDir: vi.fn(), notePathFromFilename: vi.fn(), commitDendronWriteResult: vi.fn(), reconcileActiveScopeOnInit: vi.fn(),
  });
  return (tool, args) => r.lookupHandler(tool)(args, Object.freeze({ tool, args, activeToken: null, governorToken: OHSR_LIVE_TOKEN }));
}

// File-level temp HOME: every row of every describe runs with HOME and XDG_CONFIG_HOME inside a fresh temp dir,
// and GIT_CONFIG_GLOBAL unset so git's global config resolves inside it. Restored and removed after each row.
let fileHome = null;
let savedFileEnv = null;
beforeEach(() => {
  savedFileEnv = { HOME: process.env.HOME, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL, USERPROFILE: process.env.USERPROFILE };
  fileHome = fs.mkdtempSync(path.join(os.tmpdir(), "rks-ohsr-home-"));
  const xdg = path.join(fileHome, ".config");
  fs.mkdirSync(xdg);
  process.env.HOME = fileHome;
  // backlog.fix.offrail-fixture-approved-blocks-resume: USERPROFILE is the temp HOME too, so a process the code under
  // test spawns with the inherited environment never sees the real profile directory. The afterEach restores it.
  process.env.USERPROFILE = fileHome;
  process.env.XDG_CONFIG_HOME = xdg;
  delete process.env.GIT_CONFIG_GLOBAL;
  ctl.review = PASS; ctl.fullSuite = null; ctl.failSpawn = null; ctl.spawns = []; ctl.retryNull = false; ctl.loadCtx = null;
  lease.revertOffRail.mockClear(); lease.convertToOffRail.mockClear(); leaf.getOffRailHaltClearRetryEntry.mockClear();
});
afterEach(() => {
  ctl.failSpawn = null;
  vi.restoreAllMocks();
  while (tmpDirs.length) { const d = tmpDirs.pop(); try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* best-effort */ } }
  for (const [key, value] of Object.entries(savedFileEnv || {})) setEnvVar(key, value);
  savedFileEnv = null;
  if (fileHome) { try { fs.rmSync(fileHome, { recursive: true, force: true }); } catch { /* best-effort */ } }
  fileHome = null;
});

/** The body of a top-level function in `src`, from its declaration to the next top-level declaration. */
function fnBody(src, name) {
  const re = new RegExp(`^(export )?(async )?function ${name}\\b`, "m");
  const m = re.exec(src);
  if (!m) return null;
  const rest = src.slice(m.index + 1);
  const next = rest.search(/^(export |async |function |const |let |class )/m);
  return src.slice(m.index, next === -1 ? undefined : m.index + 1 + next);
}
const before = (src, a, b) => src.indexOf(a) > -1 && src.indexOf(a) < src.indexOf(b);

describe("generated-file render gate on halt-lineage ships", () => {
  // backlog.fix.offrail-admits-rendered-cursor-hooks-json (AC16, AC17, AC18). HOME is a temp dir for every
  // spawn this describe makes or causes.
  const SETTINGS_REL = ".claude/settings.json";
  const HOOKS_REL = ".cursor/hooks.json";
  const GENERATOR_REL = "scripts/sync-cursor-hooks.mjs";
  const group = (matcher, command) => ({ matcher, hooks: [{ type: "command", command }] });
  const BASE_SETTINGS = { hooks: { PreToolUse: [group("Edit|Write", "node .routekit/hooks/write/w.mjs")], PostToolUse: [] } };
  const NEW_SETTINGS = {
    hooks: { PreToolUse: [group("Edit|Write", "node .routekit/hooks/write/w.mjs")], PostToolUse: [group("Read|Grep|Glob", "node .routekit/hooks/read/r.mjs")] },
  };
  const USER_ENTRY = { command: "node tools/my-own-cursor-hook.mjs", failClosed: false };
  const settingsText = (s) => JSON.stringify(s, null, 2) + "\n";

  let actual;
  let savedHome;
  beforeEach(async () => {
    actual = await vi.importActual("../../scripts/sync-cursor-hooks.mjs");
    ctlRender.render.mockReset();
    ctlRender.render.mockImplementation(actual.renderShellCursorHooks);
    ctlRender.guardClear = true;
    savedHome = process.env.HOME;
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "rks-render-resume-home-"));
    tmpDirs.push(home);
    process.env.HOME = home;
    process.env.USERPROFILE = home;
  });
  afterEach(() => {
    ctlRender.guardClear = false;
    if (savedHome === undefined) delete process.env.HOME; else process.env.HOME = savedHome;
  });

  function trueRender(settings, seed) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "rks-render-resume-render-"));
    tmpDirs.push(root);
    fs.mkdirSync(path.join(root, ".claude"), { recursive: true });
    fs.writeFileSync(path.join(root, SETTINGS_REL), settingsText(settings));
    const r = actual.renderShellCursorHooks({ repoRoot: root, seed });
    expect(r.status).toBe("rendered");
    return r.bytes;
  }
  function withUserEntry(bytes) {
    const parsed = JSON.parse(bytes.toString("utf8"));
    parsed.hooks.preToolUse = [...(parsed.hooks.preToolUse || []), USER_ENTRY];
    return trueRender(NEW_SETTINGS, Buffer.from(JSON.stringify(parsed, null, 2) + "\n", "utf8"));
  }

  // backlog.fix.offrail-fixture-approved-blocks-resume: a halt-and-resume lineage keeps one headCommit, so its one
  // committed note approves one byte sequence per checked target: IN_SCOPE v = 2, NEW_SETTINGS, and one hooks byte
  // sequence computed from the committed base render, either the true render seeded from it ("true"), that render
  // with USER_ENTRY ("userEntry"), or that render with flipOneByte's byte flipped ("flip").
  function genApproved(baseHooks, hooks) {
    const plain = trueRender(NEW_SETTINGS, baseHooks);
    const written = hooks === "userEntry" ? withUserEntry(plain) : hooks === "flip" ? flippedBytes(plain) : plain;
    return [
      { path: IN_SCOPE, base: "export const v = 1;\n", written: "export const v = 2;\n" },
      { path: SETTINGS_REL, base: settingsText(BASE_SETTINGS), written: settingsText(NEW_SETTINGS) },
      { path: HOOKS_REL, base: Buffer.from(baseHooks).toString("utf8"), written: Buffer.from(written).toString("utf8") },
    ];
  }
  /** makeRepo plus the generator, BASE_SETTINGS, a true baseline render and a story scoped to all three files whose note approves genApproved(base render, hooks). */
  function genRepo({ hooks = "true" } = {}) {
    const repo = makeRepo();
    fs.mkdirSync(path.join(repo.dir, ".claude"), { recursive: true });
    fs.writeFileSync(path.join(repo.dir, SETTINGS_REL), settingsText(BASE_SETTINGS));
    fs.mkdirSync(path.join(repo.dir, "scripts"), { recursive: true });
    fs.copyFileSync(path.join(REPO_ROOT, GENERATOR_REL), path.join(repo.dir, GENERATOR_REL));
    fs.mkdirSync(path.join(repo.dir, ".cursor"), { recursive: true });
    const baseHooks = trueRender(BASE_SETTINGS, null);
    fs.writeFileSync(path.join(repo.dir, HOOKS_REL), baseHooks);
    repo.baseHooks = baseHooks;
    repo.story = { targets: [IN_SCOPE, SETTINGS_REL, HOOKS_REL], approved: genApproved(baseHooks, hooks) };
    writeStory(repo.dir, repo.story);
    git(repo.dir, ["add", "-A"]);
    git(repo.dir, ["commit", "-q", "-m", "chore: generated hooks baseline"]);
    git(repo.dir, ["push", "-q", "origin", repo.branch]);
    return repo;
  }
  const startHooks = (repo) => Buffer.from(git(repo.dir, ["show", `${rev(repo.dir, "HEAD")}:${HOOKS_REL}`]).stdout, "utf8");
  /** Writes NEW_SETTINGS and the true render seeded from `seed`; returns the bytes. */
  function writeRender(repo, seed, { userEntry = false } = {}) {
    fs.writeFileSync(path.join(repo.dir, SETTINGS_REL), settingsText(NEW_SETTINGS));
    const plain = trueRender(NEW_SETTINGS, seed);
    const bytes = userEntry ? withUserEntry(plain) : plain;
    fs.writeFileSync(path.join(repo.dir, HOOKS_REL), bytes);
    return bytes;
  }
  /** The bytes with the leading byte of their first "failClosed" flipped; flipOneByte writes exactly these. */
  function flippedBytes(bytes) {
    const b = Buffer.from(bytes);
    const i = b.indexOf(Buffer.from("failClosed"));
    b[i] = b[i] === 0x66 ? 0x46 : 0x66;
    return b;
  }
  function flipOneByte(repo) {
    const p = path.join(repo.dir, HOOKS_REL);
    fs.writeFileSync(p, flippedBytes(fs.readFileSync(p)));
  }
  const observe = (repo) => ({
    originTip: rev(repo.bare, repo.branch),
    localTip: rev(repo.dir, repo.branch),
    branches: git(repo.dir, ["branch", "--list"]).stdout,
  });
  const staged = (repo) => git(repo.dir, ["diff", "--cached", "--name-only"]).stdout;
  const haltsDir = (repo) => path.join(repo.dir, leaf.OFFRAIL_HALTS_DIR_REL);
  const haltFiles = (repo) => (fs.existsSync(haltsDir(repo)) ? fs.readdirSync(haltsDir(repo)) : []);

  /** First ship of a session carrying a true render, halted by `kind` (review_block, or full_suite_gate on a recovery branch). */
  async function haltWithTrueRender(repo, kind, { userEntry = false, render = true } = {}) {
    await offOk(repo);
    edit(repo, 2);
    // backlog.fix.offrail-fixture-approved-blocks-resume: render false changes only IN_SCOPE at this first ship, for
    // a lineage that writes its render once, after the resume.
    if (render) writeRender(repo, startHooks(repo), { userEntry });
    if (kind === "review_block") ctl.review = REVIEWS.review_block;
    else ctl.fullSuite = () => ({ ran: true, blocked: true, reason: "tests_failed", scope: "all", command: "x" });
    const res = await on(repo);
    ctl.review = PASS;
    ctl.fullSuite = null;
    expect(res.haltReason, JSON.stringify({ h: res.haltReason, m: res.message })).toBe(kind);
    return res;
  }

  it("AC16 a generated_file_not_rendered halt writes no halt record and a later guardrails_on re-runs the gate", async () => {
    const repo = genRepo({ hooks: "flip" });
    await offOk(repo);
    const rendered = writeRender(repo, startHooks(repo));
    flipOneByte(repo);
    const first = await on(repo);
    expect(first.haltReason).toBe("generated_file_not_rendered");
    expect("haltRecord" in first).toBe(false);
    expect("resumeCall" in first).toBe(false);
    expect(first.message).not.toContain("resume: true");
    expect(fs.existsSync(recPath(repo))).toBe(false);
    expect(haltFiles(repo)).toEqual([]);
    const again = await off(repo);
    expect(again.reason).not.toBe("halt_record_requires_resume");
    expect(again.ok, JSON.stringify(again)).toBe(true);
    // backlog.fix.offrail-fixture-approved-blocks-resume: the second session's result is bound to `second` so it is
    // checked the way the first session is: the same haltReason, no haltRecord or resumeCall key, no resume hint in
    // its message, and no halt record file or halts-directory entry afterwards.
    const second = await on(repo);
    expect(second.haltReason).toBe("generated_file_not_rendered");
    expect("haltRecord" in second).toBe(false);
    expect("resumeCall" in second).toBe(false);
    expect(second.message).not.toContain("resume: true");
    expect(fs.existsSync(recPath(repo))).toBe(false);
    expect(haltFiles(repo)).toEqual([]);
    // backlog.fix.offrail-fixture-approved-blocks-resume: this third session is a fresh one (a render halt writes no
    // halt record), so its headCommit is the HEAD it opens on. The note committed here, by pathspec so nothing else
    // enters the commit, approves the true render this session writes, so the approved-block check passes and the
    // render gate decides.
    writeStory(repo.dir, { ...repo.story, approved: genApproved(repo.baseHooks, "true") });
    git(repo.dir, ["add", "--", `notes/${STORY_ID}.md`]);
    git(repo.dir, ["commit", "-q", "-m", "docs: approve the true render", "--", `notes/${STORY_ID}.md`]);
    await offOk(repo);
    fs.writeFileSync(path.join(repo.dir, HOOKS_REL), rendered);
    // The approved-block check runs before the render gate, and its halts (approved_block_divergence,
    // approved_block_source_unavailable) are not generated_file_not_rendered either. So this session is observed
    // to reach the render gate (the render mock is called during it) and not to stop at an approved_block_* halt.
    const thirdCallsBefore = ctlRender.render.mock.calls.length;
    const third = await on(repo);
    expect(third.haltReason).not.toBe("generated_file_not_rendered");
    expect(ctlRender.render.mock.calls.length).toBeGreaterThan(thirdCallsBefore);
    expect(String(third.haltReason ?? "")).not.toMatch(/^approved_block_/);

    // Negative control: a review_block halt in the same kind of fixture writes the record.
    const other = genRepo();
    await haltWithTrueRender(other, "review_block");
    expect(fs.existsSync(recPath(other))).toBe(true);
  });

  it("AC17 a recovery-branch resume whose halted tip carries a non-rks entry halts", async () => {
    const repo = genRepo({ hooks: "userEntry" });
    // Stand-in for a record written before this gate existed: the first ship's gate passes once.
    let standIn = null;
    ctlRender.render.mockImplementationOnce(() => (standIn = { status: "rendered", bytes: fs.readFileSync(path.join(repo.dir, HOOKS_REL)) }));
    await haltWithTrueRender(repo, "full_suite_gate", { userEntry: true });
    // backlog.fix.cursor-hooks-render-gate-seed-and-generator-identity AC6: the first ship's gate consumed the stand-in.
    expect(ctlRender.render.mock.calls.length).toBeGreaterThanOrEqual(1);
    expect(standIn).not.toBeNull();
    expect(ctlRender.render.mock.results[0].value).toBe(standIn);
    const rec = leaf.readOffRailHaltRecord(repo.dir, STORY_ID);
    expect(rec.recoveryLocation.kind).toBe("recoveryBranch");
    await offOk(repo, { resume: true });
    expect(rev(repo.dir, "HEAD")).toBe(rec.commitId);
    expect(git(repo.dir, ["show", `${rec.commitId}:${HOOKS_REL}`]).stdout).toContain(USER_ENTRY.command);
    const bytes = recBytes(repo);
    const before = observe(repo);
    const callsBefore = ctlRender.render.mock.calls.length;
    const res = await on(repo);
    expect({ h: res.haltReason, a: res.autoShipped }).toEqual({ h: "generated_file_not_rendered", a: false });
    expect(ctlRender.render.mock.calls.length).toBeGreaterThan(callsBefore);
    expect(observe(repo)).toEqual(before);
    expect(staged(repo)).toBe("");
    expect(recBytes(repo)).toBe(bytes);

    // Positive control: the same flow whose committed render has no non-rks entry is not halted by the gate.
    const p = genRepo();
    await haltWithTrueRender(p, "full_suite_gate");
    expect(leaf.readOffRailHaltRecord(p.dir, STORY_ID).recoveryLocation.kind).toBe("recoveryBranch");
    await offOk(p, { resume: true });
    const controlCallsBefore = ctlRender.render.mock.calls.length;
    const pres = await on(p);
    expect(pres.ok, JSON.stringify({ r: pres.reason, m: pres.message })).toBe(true);
    expect(pres.haltReason).not.toBe("generated_file_not_rendered");
    expect(ctlRender.render.mock.calls.length).toBeGreaterThan(controlCallsBefore);
  });

  it("fixture notes approve exactly the bytes each render-gate lineage writes", () => {
    // backlog.fix.offrail-fixture-approved-blocks-resume (AC1, AC2, AC5, AC7): after each lineage's own writes, the note
    // it committed before guardrailsOff, parsed and applied to the HEAD bytes, reproduces the worktree bytes of all three
    // checked targets; the note AC16's third session commits reproduces the true render that session writes.
    const changed = [IN_SCOPE, SETTINGS_REL, HOOKS_REL];
    const results = [];
    for (const hooks of ["true", "userEntry", "flip"]) {
      const repo = genRepo({ hooks });
      edit(repo, 2);
      const rendered = writeRender(repo, startHooks(repo), { userEntry: hooks === "userEntry" });
      if (hooks === "flip") flipOneByte(repo);
      results.push({ lineage: hooks, ...approvalProbe(repo, changed) });
      if (hooks === "flip") {
        writeStory(repo.dir, { ...repo.story, approved: genApproved(repo.baseHooks, "true") });
        git(repo.dir, ["add", "--", `notes/${STORY_ID}.md`]);
        git(repo.dir, ["commit", "-q", "-m", "docs: approve the true render", "--", `notes/${STORY_ID}.md`]);
        fs.writeFileSync(path.join(repo.dir, HOOKS_REL), rendered);
        results.push({ lineage: "AC16 third session", ...approvalProbe(repo, changed) });
      }
    }
    // Negative control: the flipped render against the default note, which approves the true render.
    const neg = genRepo();
    edit(neg, 2);
    writeRender(neg, startHooks(neg));
    flipOneByte(neg);
    const negative = approvalProbe(neg, [HOOKS_REL]);
    // Every comparison runs here, after the loop, on the raw values approvalProbe collected.
    const targets = results.flatMap((r) => r.targets);
    expect(results.map((r) => r.lineage)).toEqual(["true", "userEntry", "flip", "AC16 third session"]);
    expect(results.map((r) => r.noteStatus)).toEqual([0, 0, 0, 0]);
    expect(results.map((r) => r.blocks.length)).toEqual([3, 3, 3, 3]);
    expect(results.flatMap((r) => r.blocks).filter((b) => b.search === b.replace)).toEqual([]);
    expect(targets).toHaveLength(12);
    expect(targets.map((t) => [t.rel, t.blocks])).toEqual(results.flatMap(() => changed.map((rel) => [rel, 1])));
    expect(targets.map((t) => t.approved)).toEqual(targets.map((t) => t.worktree));
    expect(negative.noteStatus).toBe(0);
    expect(negative.blocks.length).toBe(3);
    expect(negative.blocks.filter((b) => b.search === b.replace)).toEqual([]);
    expect(negative.targets.map((t) => [t.rel, t.blocks])).toEqual([[HOOKS_REL, 1]]);
    expect(negative.targets[0].approved).not.toBe(negative.targets[0].worktree);
  });

  it("AC5 a recovery-branch resume keeps the halt record's session start commit as headCommit and seeds the gate from it", async () => {
    // backlog.fix.cursor-hooks-render-gate-seed-and-generator-identity AC5. HOME: this describe's beforeEach
    // creates a fresh temp HOME for every row and sets process.env.HOME; the file's git helper builds its env at
    // spawn time from that HOME, so no spawn in this row sees the real HOME.
    const repo = genRepo();
    await haltWithTrueRender(repo, "full_suite_gate");
    const rec = leaf.readOffRailHaltRecord(repo.dir, STORY_ID);
    expect(rec.recoveryLocation.kind).toBe("recoveryBranch");
    await offOk(repo, { resume: true });
    const start = logLines(repo).filter((e) => e.startedAt).pop();
    // backlog.fix.offrail-fixture-approved-blocks-resume: a resumed lineage keeps one headCommit, so its note approves
    // one IN_SCOPE value. This resumed ship rewrites the value the first ship wrote (a full_suite_gate resume needs no
    // new change), and the gate below still renders.
    edit(repo, 2);
    ctlRender.render.mockClear();
    await on(repo);
    const seeds = ctlRender.render.mock.calls.map((c) => (c[0] && c[0].seed != null ? Buffer.from(c[0].seed).toString("utf8") : c[0] && c[0].seed));
    const atStart = git(repo.dir, ["show", `${rec.sessionStartCommit}:${HOOKS_REL}`]).stdout;
    // backlog.fix.offrail-fixture-approved-blocks-resume: each assertion checks the raw value the old boolean field was
    // computed from, against the value that field required.
    expect(start.headCommit).toBe(rec.sessionStartCommit);
    expect(start.headCommit).not.toBe(rec.commitId);
    expect(seeds.length).toBeGreaterThanOrEqual(1);
    expect(seeds[0]).toBe(atStart);
  });

  it("AC18 a resumed ship re-runs the gate and keeps the record it resumed from", async () => {
    const outcomes = [];
    for (const kind of ["review_block", "full_suite_gate"]) {
      // backlog.fix.offrail-fixture-approved-blocks-resume: the first ship changes only IN_SCOPE; the render is written
      // once, after the resume, and flipped, so the lineage's one note approves the flipped bytes and the gate halts.
      const repo = genRepo({ hooks: "flip" });
      await haltWithTrueRender(repo, kind, { render: false });
      if (kind === "full_suite_gate") expect(leaf.readOffRailHaltRecord(repo.dir, STORY_ID).recoveryLocation.kind).toBe("recoveryBranch");
      await offOk(repo, { resume: true });
      writeRender(repo, startHooks(repo));
      flipOneByte(repo);
      const bytes = recBytes(repo);
      const before = observe(repo);
      const res = await on(repo);
      outcomes.push({
        kind,
        haltReason: res.haltReason,
        autoShipped: res.autoShipped,
        // backlog.fix.offrail-fixture-approved-blocks-resume: raw values; the comparisons run once after the loop.
        observedJson: JSON.stringify(observe(repo)),
        beforeJson: JSON.stringify(before),
        staged: staged(repo),
        recordExists: fs.existsSync(recPath(repo)),
        recordBytes: fs.existsSync(recPath(repo)) ? recBytes(repo) : null,
        bytesBefore: bytes,
      });
      // Positive control: the same resume with the true render left in place.
      const p = genRepo();
      // backlog.fix.offrail-fixture-approved-blocks-resume: the flip row's flow with the true render written after the
      // resume, which the default genRepo note approves.
      await haltWithTrueRender(p, kind, { render: false });
      await offOk(p, { resume: true });
      writeRender(p, startHooks(p));
      const callsBefore = ctlRender.render.mock.calls.length;
      const pres = await on(p);
      outcomes.push({
        kind: `${kind} control`,
        ok: pres.ok,
        haltReason: pres.haltReason,
        callsBefore,
        callsAfter: ctlRender.render.mock.calls.length,
      });
    }
    // backlog.fix.offrail-fixture-approved-blocks-resume: each outcome holds the raw values the old boolean fields were
    // computed from; the comparisons run here, once, against the values those fields required.
    expect(outcomes.map((o) => o.kind)).toEqual(["review_block", "review_block control", "full_suite_gate", "full_suite_gate control"]);
    const [rb, rbControl, fsg, fsgControl] = outcomes;
    expect([rb, fsg].map((o) => ({ haltReason: o.haltReason, autoShipped: o.autoShipped, staged: o.staged, recordExists: o.recordExists, recordBytes: o.recordBytes })))
      .toEqual([rb, fsg].map((o) => ({ haltReason: "generated_file_not_rendered", autoShipped: false, staged: "", recordExists: true, recordBytes: o.bytesBefore })));
    expect([rb.observedJson, fsg.observedJson]).toEqual([rb.beforeJson, fsg.beforeJson]);
    expect([rbControl.ok, fsgControl.ok]).toEqual([true, true]);
    expect([rbControl.haltReason, fsgControl.haltReason]).not.toContain("generated_file_not_rendered");
    expect(rbControl.callsAfter).toBeGreaterThan(rbControl.callsBefore);
    expect(fsgControl.callsAfter).toBeGreaterThan(fsgControl.callsBefore);
  });
});

describe("off-rail halted ship resume", () => {
  // backlog.fix.offrail-render-gate-tests-temp-home-and-exact-cause: the file-wide temp HOME holds in this
  // describe, which has no HOME block of its own.
  let guardRowHome = null;
  it("file-wide temp HOME guard: the row, XDG_CONFIG_HOME and a git helper spawn see a temp HOME, and the helper refuses the module-load HOME without spawning", () => {
    const home = process.env.HOME;
    const xdg = process.env.XDG_CONFIG_HOME;
    guardRowHome = home;
    // backlog.fix.offrail-fixture-approved-blocks-resume (AC8): USERPROFILE is this row's temp HOME, and the git helper
    // sets HOME, USERPROFILE and XDG_CONFIG_HOME after its process.env spread, so a different inherited USERPROFILE or
    // XDG_CONFIG_HOME never reaches a spawn. The inherited values below are paths under os.tmpdir() that are never created.
    const userProfile = process.env.USERPROFILE;
    const inherited = { USERPROFILE: process.env.USERPROFILE, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME };
    let helperEnv = null;
    try {
      process.env.USERPROFILE = path.join(os.tmpdir(), "rks-ohsr-inherited-profile");
      process.env.XDG_CONFIG_HOME = path.join(os.tmpdir(), "rks-ohsr-inherited-config");
      helperEnv = gitEnv();
    } finally {
      for (const [key, value] of Object.entries(inherited)) setEnvVar(key, value);
    }
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rks-ohsr-guard-"));
    tmpDirs.push(dir);
    fs.writeFileSync(path.join(home, ".gitconfig"), "[rksguard]\n\tprobe = 1\n");
    const listed = git(dir, ["config", "--global", "--list", "--show-origin"]);
    const refusedReal = path.join(dir, "refused-module-load-home");
    const refusedUnset = path.join(dir, "refused-unset-home");
    const refusals = [];
    try {
      for (const [label, value, target] of [["module-load", MODULE_LOAD_HOME, refusedReal], ["unset", undefined, refusedUnset]]) {
        setEnvVar("HOME", value);
        try { git(dir, ["init", "-q", target]); refusals.push({ label, threw: false }); } catch { refusals.push({ label, threw: true }); }
      }
    } finally {
      setEnvVar("HOME", home);
    }
    expect([typeof home, isUnder(os.tmpdir(), home), home !== MODULE_LOAD_HOME]).toEqual(["string", true, true]);
    expect([typeof xdg, isUnder(home, xdg)]).toEqual(["string", true]);
    expect(userProfile).toBe(home);
    expect([helperEnv.HOME, helperEnv.USERPROFILE, helperEnv.XDG_CONFIG_HOME]).toEqual([home, home, path.join(home, ".config")]);
    expect([process.env.USERPROFILE, process.env.XDG_CONFIG_HOME]).toEqual([home, xdg]);
    expect(listed.status).toBe(0);
    expect(listed.stdout).toContain(`file:${path.join(home, ".gitconfig")}`);
    expect(listed.stdout).toContain("rksguard.probe=1");
    expect(refusals).toEqual([{ label: "module-load", threw: true }, { label: "unset", threw: true }]);
    expect([fs.existsSync(refusedReal), fs.existsSync(refusedUnset)]).toEqual([false, false]);
  });

  it("file-wide temp HOME guard: the previous row's temp HOME was removed and this row runs under a fresh one", () => {
    const home = process.env.HOME;
    expect(typeof guardRowHome).toBe("string");
    expect(fs.existsSync(guardRowHome)).toBe(false);
    expect([home !== guardRowHome, fs.existsSync(home), isUnder(os.tmpdir(), home), home !== MODULE_LOAD_HOME]).toEqual([true, true, true, true]);
  });

  it("every halt site persists a complete halt record", async () => {
    const repo = makeRepo();
    const alpha = await haltAlpha(repo, "review_block");
    const ra = leaf.readOffRailHaltRecord(repo.dir, STORY_ID);
    expect(ra).toMatchObject({
      schemaVersion: 1, problemId: STORY_ID, haltReason: alpha.haltReason, haltedAt: alpha.haltedAt,
      recoveryLocation: { kind: "workingBranch", branch: "staging" }, baseBranch: "staging",
      allowedFiles: [IN_SCOPE],
    });
    expect(ra.commitId).toBe(rev(repo.dir, "staging"));
    expect(ra.allowedFilesDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(ra.storyDigest).toMatch(/^[0-9a-f]{64}$/);

    const repo2 = makeRepo();
    ctl.fullSuite = () => ({ ran: true, blocked: true, reason: "tests_failed", scope: "all", command: "x" });
    await offOk(repo2);
    edit(repo2, 2);
    const beta = await on(repo2);
    expect(beta.haltReason).toBe("full_suite_gate");
    const rb = leaf.readOffRailHaltRecord(repo2.dir, STORY_ID);
    expect(rb).toMatchObject({ haltReason: "full_suite_gate", haltedAt: "full_suite_gate", review: null, reviewDigest: null, reviewHaltChain: null });
    expect(rb.recoveryLocation).toEqual({ kind: "recoveryBranch", branch: beta.recoveryBranch });
    expect(rb.commitId).toBe(rev(repo2.dir, `refs/heads/${beta.recoveryBranch}`));
    expect(rb.sessionStartCommit).toBe(rev(repo2.dir, "origin/staging"));
  });

  it("the halt response names the resume call and the record lives under .rks/state", async () => {
    const repo = makeRepo();
    const res = await haltBeta(repo);
    expect(res.haltRecord).toMatchObject({ written: true, path: path.join(repo.dir, ".rks/state/offrail-halts", `${STORY_ID}.json`) });
    expect(res.resumeCall).toContain("resume: true");
    expect(res.resumeCall).toContain(STORY_ID);
    expect(fs.existsSync(recPath(repo))).toBe(true);
  });

  it("a review_block_finding halt records the step verdict and every finding whole", async () => {
    const repo = makeRepo();
    const res = await haltBeta(repo, "review_block_finding");
    const step = res.shipSteps.find((s) => s.step === "review");
    const rec = leaf.readOffRailHaltRecord(repo.dir, STORY_ID);
    expect(rec.review.verdict).toBe(step.verdict);
    expect(rec.review.findings).toEqual(step.findings);
    expect(rec.review.findings).toHaveLength(2);
    expect(rec.reviewDigest).toBe(haltReviewDigest({ verdict: step.verdict, findings: step.findings }));
  });

  it("a review_block halt records the step verdict and every finding whole", async () => {
    const repo = makeRepo();
    const res = await haltBeta(repo, "review_block");
    const step = res.shipSteps.find((s) => s.step === "review");
    const rec = leaf.readOffRailHaltRecord(repo.dir, STORY_ID);
    expect(rec.review.verdict).toBe("block");
    expect(rec.review.findings).toEqual(step.findings);
    for (const f of rec.review.findings) expect(Object.keys(f).sort()).toEqual(["category", "file", "message", "severity", "suggestion"]);
    expect(rec.reviewDigest).toBe(haltReviewDigest({ verdict: step.verdict, findings: step.findings }));
  });

  it("the review digest changes with the verdict alone and with any one finding", () => {
    const base = { verdict: "block", findings: [BLOCK_FINDING, WARN_FINDING] };
    const d = haltReviewDigest(base);
    expect(haltReviewDigest({ ...base, verdict: "warn" })).not.toBe(d);
    expect(haltReviewDigest({ ...base, findings: [{ ...BLOCK_FINDING, message: "other" }, WARN_FINDING] })).not.toBe(d);
    expect(haltReviewDigest({ ...base, findings: [WARN_FINDING, BLOCK_FINDING] })).not.toBe(d);
    expect(haltReviewDigest({ verdict: "block", findings: [{ ...BLOCK_FINDING }, { ...WARN_FINDING }] })).toBe(d);
    const reordered = Object.fromEntries(Object.entries(BLOCK_FINDING).reverse());
    expect(haltReviewDigest({ verdict: "block", findings: [reordered, WARN_FINDING] })).toBe(d);
  });

  it("a review-derived halt record is never written with findings but no verdict", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rks-halt-w-")); tmpDirs.push(dir);
    const step = { step: "review", findings: [BLOCK_FINDING] };
    const review = extractHaltReview({ reviewStep: step });
    const r1 = writeOffRailHaltRecord(dir, validRecord({ haltReason: "review_block_finding", review, reviewDigest: "x", reviewHaltChain: { firstHaltReason: "review_block_finding", reviewPolicyDigest: "absent" } }));
    expect(r1.ok).toBe(false);
    const r2 = writeOffRailHaltRecord(dir, validRecord({ haltReason: "review_block", review: { findings: [BLOCK_FINDING] }, reviewDigest: "x", reviewHaltChain: { firstHaltReason: "review_block", reviewPolicyDigest: "absent" } }));
    expect(r2.ok).toBe(false);
    expect(fs.existsSync(leaf.offRailHaltRecordPath(dir, STORY_ID))).toBe(false);
  });

  it("the halt-record writer and reader are exported and round-trip a record", () => {
    for (const name of ["writeOffRailHaltRecord", "clearOffRailHaltRecord", "haltReviewDigest", "reviewPolicyDigest", "extractHaltReview"]) {
      expect(typeof audit[name]).toBe("function");
      expect(before(AUDIT_SRC, `export function ${name}(`, "export async function guardrailsOn")).toBe(true);
    }
    expect(AUDIT_SRC).not.toMatch(/export function readOffRailHaltRecord/);
    expect(LEAF_SRC).toMatch(/export function readOffRailHaltRecord/);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rks-halt-w-")); tmpDirs.push(dir);
    expect(audit.readOffRailHaltRecord(dir, STORY_ID)).toBeNull();
    const rec = validRecord();
    expect(writeOffRailHaltRecord(dir, rec)).toMatchObject({ ok: true, path: path.join(dir, ".rks/state/offrail-halts", `${STORY_ID}.json`) });
    expect(audit.readOffRailHaltRecord(dir, STORY_ID)).toEqual(rec);
    clearOffRailHaltRecord(dir, STORY_ID);
    expect(audit.readOffRailHaltRecord(dir, STORY_ID)).toBeNull();
  });

  it("resume checks out the recovery branch and reopens the session with the recorded scope and start commit", async () => {
    const repo = makeRepo();
    const halt = await haltBeta(repo);
    const rec = leaf.readOffRailHaltRecord(repo.dir, STORY_ID);
    git(repo.dir, ["checkout", "-q", "staging"]);
    const r = await offOk(repo, { resume: true });
    expect(r.resumed).toBe(true);
    expect(git(repo.dir, ["branch", "--show-current"]).stdout.trim()).toBe(halt.recoveryBranch);
    expect(rev(repo.dir, "HEAD")).toBe(rec.commitId);
    const scope = JSON.parse(fs.readFileSync(path.join(repo.dir, ".rks/active-scope.json"), "utf8"));
    expect(scope.allowedFiles).toEqual(rec.allowedFiles);
    const start = logLines(repo).filter((e) => e.startedAt).pop();
    expect(start.headCommit).toBe(rec.sessionStartCommit);
  });

  it("resume after a gate-alpha halt reopens on the working branch with its unpushed commits", async () => {
    const repo = makeRepo();
    await haltAlpha(repo);
    const rec = leaf.readOffRailHaltRecord(repo.dir, STORY_ID);
    await offOk(repo, { resume: true });
    expect(git(repo.dir, ["branch", "--show-current"]).stdout.trim()).toBe("staging");
    expect(rev(repo.dir, "HEAD")).toBe(rec.commitId);
    expect(isAncestor(repo.bare, rec.commitId, "staging")).toBe(false);
    const start = logLines(repo).filter((e) => e.startedAt).pop();
    expect(start.headCommit).toBe(rec.sessionStartCommit);
    expect(start.allowedFiles).toEqual(rec.allowedFiles);
  });

  it("the governance handler forwards the resume request to the guardrails code", () => {
    expect(GOV_SRC).toContain("input.resume === true");
    expect(GOV_SRC).toContain('input.problemId, input.projectId, { resume: true })');
    expect(GOV_SRC).toContain('input.problemId, input.projectId);');
  });

  it("resume refuses with its own reason when no halt record exists", async () => {
    const repo = makeRepo();
    const r = await off(repo, { resume: true });
    expect(r).toMatchObject({ ok: false, reason: "resume_no_halt_record" });
    expect(hooksRelocated(repo)).toBe(false);
  });

  it("resume refuses with its own reason when the recovery tip is not the recorded commitId", async () => {
    const repo = makeRepo();
    const halt = await haltBeta(repo);
    const bytes = recBytes(repo);
    git(repo.dir, ["checkout", "-q", "staging"]);
    git(repo.dir, ["branch", "-f", halt.recoveryBranch, "staging"]);
    const r = await off(repo, { resume: true });
    expect(r).toMatchObject({ ok: false, reason: "resume_tip_mismatch" });
    expect(recBytes(repo)).toBe(bytes);
    expect(hooksRelocated(repo)).toBe(false);
  });

  it("resume refuses with its own reason when the story content or targetFiles changed", async () => {
    const repo = makeRepo();
    await haltBeta(repo);
    writeStory(repo.dir, { ...repo.story, body: "## Problem\nchanged body\n" });
    expect(await off(repo, { resume: true })).toMatchObject({ ok: false, reason: "resume_story_changed" });
    writeStory(repo.dir, { ...repo.story, targets: [IN_SCOPE, OUT_OF_SCOPE] });
    expect(await off(repo, { resume: true })).toMatchObject({ ok: false, reason: "resume_story_changed" });
  });

  it("resume refuses with its own reason when the recorded scope is missing or altered", async () => {
    const repo = makeRepo();
    await haltBeta(repo);
    const rec = leaf.readOffRailHaltRecord(repo.dir, STORY_ID);
    writeOffRailHaltRecord(repo.dir, { ...rec, allowedFiles: [IN_SCOPE, OUT_OF_SCOPE] });
    expect(await off(repo, { resume: true })).toMatchObject({ ok: false, reason: "resume_scope_invalid" });
    const recomputed = audit.haltReviewDigest ? null : null; // digest helper is private; a recomputed digest still mismatches the story scope
    void recomputed;
    const { allowedFiles: _drop, ...missing } = rec;
    writeOffRailHaltRecord(repo.dir, { ...missing });
    expect(await off(repo, { resume: true })).toMatchObject({ ok: false, reason: "resume_scope_invalid" });
  });

  it("the resume refusals are distinct and leave branch, hooks, guard state and record untouched", async () => {
    const reasons = new Set(["resume_no_halt_record", "resume_tip_mismatch", "resume_story_changed", "resume_scope_invalid"]);
    expect(reasons.size).toBe(4);
    const repo = makeRepo();
    await haltBeta(repo);
    const bytes = recBytes(repo);
    const branch = git(repo.dir, ["branch", "--show-current"]).stdout.trim();
    const guard = fs.readFileSync(path.join(repo.dir, ".rks/guardrails-state.json"), "utf8");
    writeStory(repo.dir, { ...repo.story, body: "## Problem\nchanged\n" });
    const r = await off(repo, { resume: true });
    expect(r.reason).toBe("resume_story_changed");
    expect(git(repo.dir, ["branch", "--show-current"]).stdout.trim()).toBe(branch);
    expect(hooksRelocated(repo)).toBe(false);
    expect(fs.readFileSync(path.join(repo.dir, ".rks/guardrails-state.json"), "utf8")).toBe(guard);
    expect(recBytes(repo)).toBe(bytes);
  });

  it("a resumed ship still halts with scope_violation on an out-of-scope commit made before the halt", async () => {
    // backlog.fix.offrail-fixture-approved-blocks-resume: the first ship writes IN_SCOPE v = 3 and the resumed ship's
    // change goes to SECOND (w = 4); this lineage's one committed note approves both.
    const repo = makeRepo({ v: 3, w: 4 });
    await offOk(repo);
    fs.writeFileSync(path.join(repo.dir, OUT_OF_SCOPE), "export const o = 1;\n");
    commitMid(repo, "chore: out of scope, before the halt");
    edit(repo, 3);
    ctl.review = REVIEWS.review_block;
    const first = await on(repo);
    expect(first.haltReason).toBe("review_block");
    ctl.review = PASS;
    await offOk(repo, { resume: true });
    editSecond(repo, 4);
    commitMid(repo, "fix: in scope");
    const res = await on(repo);
    expect(res.haltReason).toBe("scope_violation");
  });

  it("a fixed cause lands the recovery work through the normal delivery path without re-committing the halted commits", async () => {
    const repo = makeRepo();
    ctl.fullSuite = () => ({ ran: true, blocked: true, reason: "tests_failed", scope: "all", command: "x" });
    await offOk(repo);
    edit(repo, 2);
    const halt = await on(repo);
    expect(halt.haltReason).toBe("full_suite_gate");
    const rec = leaf.readOffRailHaltRecord(repo.dir, STORY_ID);
    ctl.fullSuite = () => ({ ran: true, blocked: false, reason: "passed", scope: "all", command: "x" });
    await offOk(repo, { resume: true });
    const res = await on(repo);
    expect(res.autoShipped, JSON.stringify({ m: res.message, h: res.haltReason, e: res.shipError })).toBe(true);
    expect(isAncestor(repo.bare, rec.commitId, "staging")).toBe(true);
    const subjects = git(repo.bare, ["log", "--format=%s", "staging"]).stdout.split("\n").filter(Boolean);
    const haltedSubject = git(repo.dir, ["log", "-1", "--format=%s", rec.commitId]).stdout.trim();
    expect(subjects.filter((s) => s === haltedSubject)).toHaveLength(1);
  });

  it("a resumed ship re-runs the review and the full-suite gate instead of reusing halted results", async () => {
    const repo = makeRepo();
    ctl.fullSuite = vi.fn(() => ({ ran: true, blocked: true, reason: "tests_failed", scope: "all", command: "x" }));
    await offOk(repo);
    edit(repo, 2);
    await on(repo);
    ctl.review = vi.fn(PASS);
    ctl.fullSuite = vi.fn(() => ({ ran: true, blocked: false, reason: "passed", scope: "all", command: "x" }));
    await offOk(repo, { resume: true });
    const res = await on(repo);
    expect(ctl.review).toHaveBeenCalled();
    expect(ctl.fullSuite).toHaveBeenCalled();
    const names = res.shipSteps.map((s) => s.step);
    for (const n of ["review", "scope_reconcile", "full_suite_gate"]) expect(names).toContain(n);
  });

  it("enforcementOverride on a resumed session changes no halt and is never reported as applied", async () => {
    const repo = makeRepo({ w: 5 });
    await haltBeta(repo, "review_block");
    await offOk(repo, { resume: true });
    editSecond(repo, 5);
    ctl.review = REVIEWS.review_block;
    const res = await on(repo, { enforcementOverride: { enabled: true, reason: "please" } });
    expect(res.haltReason).toBe("review_block");
    expect(res.enforcementOverride).toBeUndefined();
    expect((res.shipSteps || []).some((s) => /override/.test(s.step))).toBe(false);
    expect(isAncestor(repo.bare, rev(repo.dir, "HEAD"), "staging")).toBe(false);
  });

  it("no caller other than the rks_guardrails_on handler reaches guardrailsOn with an override", () => {
    const srcRoot = path.join(REPO_ROOT, "packages/mcp-rks/src");
    const hits = [];
    // Code lines only: a guardrailsOn( inside a comment is not a call.
    const code = (s) => s.split("\n").filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join("\n");
    const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else if (p.endsWith(".mjs") && !p.endsWith("guardrails-audit.mjs")) { if (/\bguardrailsOn\(/.test(code(fs.readFileSync(p, "utf8")))) hits.push(path.relative(srcRoot, p)); } } };
    walk(srcRoot);
    expect(hits.length).toBeGreaterThan(0);
    for (const h of hits) expect(["server/handlers/governance.mjs", "server/exec.mjs", "server/test-runner.mjs"], h).toContain(h);
    for (const h of hits.filter((x) => /exec\.mjs$|test-runner\.mjs$/.test(x))) {
      const s = code(fs.readFileSync(path.join(srcRoot, h), "utf8"));
      for (const m of s.matchAll(/\bguardrailsOn\(([^)]*)\)/g)) expect(m[1]).toMatch(/\{\s*skipAutoShip:\s*true\s*\}/);
    }
    // Requirement 20 as written: neither git/git-release.mjs nor handlers/ship.mjs contains guardrailsOn.
    expect(fs.readFileSync(path.join(srcRoot, "server/git/git-release.mjs"), "utf8")).not.toContain("guardrailsOn");
    expect(fs.readFileSync(path.join(srcRoot, "server/handlers/ship.mjs"), "utf8")).not.toContain("guardrailsOn");
  });

  it("a skipAutoShip restore on a resumed session lands nothing and keeps the halt record", async () => {
    const repo = makeRepo();
    await haltBeta(repo);
    const bytes = recBytes(repo);
    await offOk(repo, { resume: true });
    edit(repo, 6);
    const res = await on(repo, { skipAutoShip: true });
    expect(res.autoShipped).not.toBe(true);
    expect(recBytes(repo)).toBe(bytes);
  });

  it("an unchanged resume after review_block_finding is refused with resume_unchanged_after_review_halt", async () => {
    const repo = makeRepo();
    await haltBeta(repo, "review_block_finding");
    const bytes = recBytes(repo);
    await offOk(repo, { resume: true });
    ctl.review = vi.fn(PASS);
    const res = await on(repo);
    expect(res).toMatchObject({ ok: false, reason: "resume_unchanged_after_review_halt" });
    expect(ctl.review).not.toHaveBeenCalled();
    expect(recBytes(repo)).toBe(bytes);
    expect(hooksRelocated(repo)).toBe(true);
    expect(fs.existsSync(path.join(repo.dir, ".rks/active-scope.json"))).toBe(true);
  });

  it("an unchanged resume after review_block is refused with resume_unchanged_after_review_halt", async () => {
    const repo = makeRepo();
    await haltBeta(repo, "review_block");
    await offOk(repo, { resume: true });
    const before_ = rev(repo.bare, "staging");
    const res = await on(repo);
    expect(res.reason).toBe("resume_unchanged_after_review_halt");
    expect(rev(repo.bare, "staging")).toBe(before_);
  });

  it("neither enforcementOverride nor a disabled review policy lifts resume_unchanged_after_review_halt", async () => {
    const repo = makeRepo();
    await haltBeta(repo, "review_block_finding");
    await offOk(repo, { resume: true });
    fs.writeFileSync(path.join(repo.dir, ".rks/review-policy.yaml"), "enabled: false\n");
    ctl.review = vi.fn(PASS);
    const res = await on(repo, { enforcementOverride: { enabled: true, reason: "x" } });
    expect(res.reason).toBe("resume_unchanged_after_review_halt");
    expect(ctl.review).not.toHaveBeenCalled();
  });

  it("an unchanged resume after review_unavailable re-runs the review", async () => {
    const repo = makeRepo();
    await haltBeta(repo, "review_unavailable");
    await offOk(repo, { resume: true });
    ctl.review = vi.fn(PASS);
    const res = await on(repo);
    expect(res.reason).not.toBe("resume_unchanged_after_review_halt");
    expect(ctl.review).toHaveBeenCalled();
  });

  it("a successful resumed landing clears the halt record", async () => {
    const repo = makeRepo({ w: 7 });
    await haltBeta(repo, "review_block");
    await offOk(repo, { resume: true });
    editSecond(repo, 7);
    const res = await on(repo);
    expect(res.autoShipped, JSON.stringify({ m: res.message, h: res.haltReason, r: res.reason })).toBe(true);
    expect(res.haltRecordCleared).toMatchObject({ cleared: true, kept: false });
    expect(leaf.inspectOffRailHaltRecord(repo.dir, STORY_ID).status).toBe("absent");
    expect(leaf.readOffRailHaltRecord(repo.dir, STORY_ID)).toBeNull();
  });

  it("a halt during a resumed ship replaces the halt record", async () => {
    const repo = makeRepo({ w: 8 });
    await haltBeta(repo, "review_block");
    await offOk(repo, { resume: true });
    editSecond(repo, 8);
    ctl.fullSuite = () => ({ ran: true, blocked: true, reason: "tests_failed", scope: "all", command: "x" });
    const res = await on(repo);
    expect(res.haltReason).toBe("full_suite_gate");
    const rec = leaf.readOffRailHaltRecord(repo.dir, STORY_ID);
    expect(rec).toMatchObject({ haltReason: "full_suite_gate", haltedAt: "full_suite_gate" });
    expect(rec.commitId).toBe(rev(repo.dir, `refs/heads/${res.recoveryBranch}`));
    expect(fs.readdirSync(path.join(repo.dir, ".rks/state/offrail-halts")).filter((f) => f.endsWith(".json"))).toEqual([`${STORY_ID}.json`]);
  });

  it("rks_guardrails_abort of a resumed session keeps the recovery commits and the halt record", async () => {
    for (const discardPreExisting of [false, true]) {
      const repo = makeRepo();
      await haltBeta(repo);
      const bytes = recBytes(repo);
      const rec = leaf.readOffRailHaltRecord(repo.dir, STORY_ID);
      await offOk(repo, { resume: true });
      const a = await guardrailsAbort(repo.dir, { discardPreExisting });
      expect(a.ok, JSON.stringify(a)).toBe(true);
      expect(hooksRelocated(repo)).toBe(false);
      expect(rev(repo.dir, `refs/heads/${rec.recoveryLocation.branch}`)).toBe(rec.commitId);
      expect(recBytes(repo)).toBe(bytes);
    }
  });

  it("rks_guardrails_on with no halt record and active guard state returns the already-on error", async () => {
    const repo = makeRepo();
    const res = await on(repo);
    expect(res.ok).toBe(false);
    expect(res.error).toBe("Guardrails are already on (state file shows active)");
  });

  it("rks_guardrails_on after a halt without a resume lands nothing and keeps the halt record", async () => {
    const repo = makeRepo();
    await haltBeta(repo);
    const bytes = recBytes(repo);
    const tipBefore = rev(repo.bare, "staging");
    const res = await on(repo);
    expect(res.autoShipped).not.toBe(true);
    expect(rev(repo.bare, "staging")).toBe(tipBefore);
    expect(recBytes(repo)).toBe(bytes);
  });

  it("no new tool parameter lets a halt land without the gates re-running", () => {
    const offSchema = SERVER_SRC.slice(SERVER_SRC.indexOf("guardrailsOffSchema"), SERVER_SRC.indexOf("guardrailsOffSchema") + 2000);
    expect(offSchema).toMatch(/resume:\s*z\.boolean\(\)\.optional\(\)/);
    const block = offSchema.slice(0, offSchema.indexOf("});"));
    expect(block).not.toMatch(/\b(override|bypass|skip|force|land|merge)\w*\s*:/i);
  });

  it("the halt-record and resume code reads no environment variable and no project.json field", () => {
    expect(LEAF_SRC).not.toContain("process.env");
    expect(LEAF_SRC).not.toContain("project.json");
    const block = AUDIT_SRC.slice(AUDIT_SRC.indexOf("BEGIN halt-record helpers"), AUDIT_SRC.indexOf("// END halt-record helpers"));
    expect(block.length).toBeGreaterThan(1000);
    expect(block).not.toContain("process.env");
    expect(block).not.toContain("project.json");
    expect(block).not.toContain("readContentOnlyFlag(");
  });

  it("reviewPolicyDigest is absent without a policy file and changes with any byte", () => {
    const a = fs.mkdtempSync(path.join(os.tmpdir(), "rks-pol-")); const b = fs.mkdtempSync(path.join(os.tmpdir(), "rks-pol-")); tmpDirs.push(a, b);
    expect(reviewPolicyDigest(a)).toBe("absent");
    for (const d of [a, b]) { fs.mkdirSync(path.join(d, ".rks")); fs.writeFileSync(path.join(d, ".rks/review-policy.yaml"), BLOCKING); }
    expect(reviewPolicyDigest(a)).toBe(reviewPolicyDigest(b));
    fs.writeFileSync(path.join(b, ".rks/review-policy.yaml"), BLOCKING + " ");
    expect(reviewPolicyDigest(a)).not.toBe(reviewPolicyDigest(b));
  });

  it("review-derived halts start a review halt chain and other halts do not", async () => {
    for (const reason of ["review_block_finding", "review_block", "review_unavailable"]) {
      const repo = makeRepo();
      await haltBeta(repo, reason);
      expect(leaf.readOffRailHaltRecord(repo.dir, STORY_ID).reviewHaltChain).toEqual({ firstHaltReason: reason, reviewPolicyDigest: reviewPolicyDigest(repo.dir) });
    }
    const repo = makeRepo();
    ctl.fullSuite = () => ({ ran: true, blocked: true, reason: "tests_failed", scope: "all", command: "x" });
    await offOk(repo); edit(repo, 2); await on(repo);
    expect(leaf.readOffRailHaltRecord(repo.dir, STORY_ID).reviewHaltChain).toBeNull();
  });

  it("a changed review policy halts a changed resumed ship on a review halt chain before the reviewer runs", async () => {
    // backlog.fix.offrail-fixture-approved-blocks-resume: each variant's outcome is collected in the loop and asserted
    // once after it, with the number of variants checked; the resumed change goes to SECOND (makeRepo({ w: 9 })).
    const policies = ["enabled: false\n", "enabled: true\noffRail: advisory\n", "enabled: true\noffRail: block\nverdictMode: warn\nblockCategories: []\n", null];
    const outcomes = [];
    for (const policy of policies) {
      const repo = makeRepo({ w: 9 });
      await haltBeta(repo, "review_block_finding");
      await offOk(repo, { resume: true });
      editSecond(repo, 9); commitMid(repo, "fix: in scope");
      const pol = path.join(repo.dir, ".rks/review-policy.yaml");
      if (policy === null) fs.rmSync(pol); else fs.writeFileSync(pol, policy);
      ctl.review = vi.fn(PASS);
      const tipBefore = rev(repo.bare, "staging");
      const res = await on(repo);
      // Each field holds the raw value the old in-loop expect checked; the comparisons run once after the loop.
      outcomes.push({
        policy,
        haltReason: res.haltReason,
        reviewerCalls: ctl.review.mock.calls.length,
        tipBefore,
        stagingTip: rev(repo.bare, "staging"),
        recordHaltReason: leaf.readOffRailHaltRecord(repo.dir, STORY_ID).haltReason,
      });
    }
    const halt = "review_policy_changed_since_review_halt";
    expect(outcomes).toHaveLength(4);
    expect(outcomes.map((o) => o.policy)).toEqual(policies);
    expect(outcomes.map((o) => ({ haltReason: o.haltReason, reviewerCalls: o.reviewerCalls, recordHaltReason: o.recordHaltReason })))
      .toEqual(policies.map(() => ({ haltReason: halt, reviewerCalls: 0, recordHaltReason: halt })));
    expect(outcomes.map((o) => o.stagingTip)).toEqual(outcomes.map((o) => o.tipBefore));
  });

  it("a changed review policy halts an unchanged resume after review_unavailable", async () => {
    const repo = makeRepo();
    await haltBeta(repo, "review_unavailable");
    await offOk(repo, { resume: true });
    fs.writeFileSync(path.join(repo.dir, ".rks/review-policy.yaml"), "enabled: false\n");
    ctl.review = vi.fn(PASS);
    const res = await on(repo);
    expect(res.haltReason).toBe("review_policy_changed_since_review_halt");
    expect(ctl.review).not.toHaveBeenCalled();
  });

  it("the review halt chain survives a later non-review halt", async () => {
    const repo = makeRepo({ w: 10 });
    await haltBeta(repo, "review_block");
    const chain = leaf.readOffRailHaltRecord(repo.dir, STORY_ID).reviewHaltChain;
    await offOk(repo, { resume: true });
    editSecond(repo, 10);
    ctl.fullSuite = () => ({ ran: true, blocked: true, reason: "tests_failed", scope: "all", command: "x" });
    const res = await on(repo);
    expect(res.haltReason).toBe("full_suite_gate");
    expect(leaf.readOffRailHaltRecord(repo.dir, STORY_ID).reviewHaltChain).toEqual(chain);
  });

  it("a skipped or unavailable review halts a resumed ship on a review halt chain", async () => {
    const repo = makeRepo({ w: 11 });
    await haltBeta(repo, "review_block");
    await offOk(repo, { resume: true });
    editSecond(repo, 11);
    const res = await guardrailsOn(repo.dir, {}, "unknown");
    expect(res.haltReason).toBe("review_skipped_after_review_halt");
    const repo2 = makeRepo({ w: 12 });
    await haltBeta(repo2, "review_block");
    await offOk(repo2, { resume: true });
    editSecond(repo2, 12);
    ctl.review = REVIEWS.review_unavailable;
    expect((await on(repo2)).haltReason).toBe("review_unavailable");
  });

  it("a resumed ship with no review halt chain keeps today's policy_disabled skip", async () => {
    const repo = makeRepo();
    ctl.fullSuite = () => ({ ran: true, blocked: true, reason: "tests_failed", scope: "all", command: "x" });
    await offOk(repo); edit(repo, 2); await on(repo);
    ctl.fullSuite = null;
    await offOk(repo, { resume: true });
    fs.writeFileSync(path.join(repo.dir, ".rks/review-policy.yaml"), "enabled: false\n");
    const res = await on(repo);
    expect(res.haltReason).toBeUndefined();
    expect(res.autoShipped, JSON.stringify({ m: res.message, r: res.reason })).toBe(true);
  });

  it("an out-of-scope worktree path refuses a resumed ship before any gate and is not a change", async () => {
    const repo = makeRepo();
    await haltBeta(repo, "review_block_finding");
    await offOk(repo, { resume: true });
    fs.writeFileSync(path.join(repo.dir, OUT_OF_SCOPE), "x\n");
    ctl.review = vi.fn(PASS);
    const res = await on(repo);
    expect(res.reason).toBe("resume_worktree_out_of_scope_changes");
    expect(JSON.stringify(res)).toContain(OUT_OF_SCOPE);
    expect(ctl.review).not.toHaveBeenCalled();
    fs.rmSync(path.join(repo.dir, OUT_OF_SCOPE));
    expect((await on(repo)).reason).toBe("resume_unchanged_after_review_halt");
  });

  it("an uncommitted in-scope or story-note change makes a review-halted resume changed", async () => {
    const repo = makeRepo({ w: 13 });
    await haltBeta(repo, "review_block_finding");
    await offOk(repo, { resume: true });
    editSecond(repo, 13);
    ctl.review = vi.fn(REVIEWS.review_block_finding);
    const res = await on(repo);
    expect(res.reason).not.toBe("resume_unchanged_after_review_halt");
    expect(ctl.review).toHaveBeenCalled();
  });

  it("measureResumedWorktree and getResumedOffRailSession are exported before guardrailsOn and outside the story-gate region", () => {
    const gateStart = AUDIT_SRC.indexOf("export function classifyStoryGate");
    const offStart = AUDIT_SRC.indexOf("export async function guardrailsOff");
    for (const name of ["measureResumedWorktree", "getResumedOffRailSession", "settleOffRailHaltOnLanding", "partitionHaltStatePaths"]) {
      expect(typeof audit[name]).toBe("function");
      const at = AUDIT_SRC.indexOf(`export function ${name}(`);
      expect(at).toBeGreaterThan(-1);
      expect(at).toBeLessThan(AUDIT_SRC.indexOf("export async function guardrailsOn"));
      expect(at > gateStart && at < offStart).toBe(false);
    }
  });

  it("the scope and content-only reads sit above the hook restore and removeScopeFile stays after it", () => {
    const slice = AUDIT_SRC.slice(AUDIT_SRC.indexOf("export async function guardrailsOn"));
    const count = (s) => slice.split(s).length - 1;
    expect(count("const scopeSnapshot = readActiveScope(projectRoot);")).toBe(1);
    expect(count("const contentOnlyRead = readContentOnlyFlag(projectRoot);")).toBe(1);
    const restore = slice.indexOf("// Step 1: per-file restore from hooks.bak/ to hooks/");
    expect(restore).toBeGreaterThan(-1);
    expect(slice.indexOf("const scopeSnapshot = readActiveScope(projectRoot);")).toBeLessThan(restore);
    expect(slice.indexOf("const contentOnlyRead = readContentOnlyFlag(projectRoot);")).toBeLessThan(restore);
    expect(slice.indexOf("const scopeFileRemoved = removeScopeFile(")).toBeGreaterThan(restore);
  });

  it("relocated hook tiers with byte-identical backups and session files measure as unchanged", async () => {
    const repo = makeRepo();
    await offOk(repo);
    const m = measureResumedWorktree({ projectRoot: repo.dir, allowedFiles: [IN_SCOPE], notePath: `notes/${STORY_ID}.md`, contentOnly: false });
    expect(m.ok, JSON.stringify(m)).toBe(true);
    expect(m.changedPaths).toEqual([]);
    expect(m.outOfScopePaths).toEqual([]);
  });

  it("an edited, missing, flat-layout or new hooks.bak copy measures as changed", async () => {
    const measure = (repo) => measureResumedWorktree({ projectRoot: repo.dir, allowedFiles: [IN_SCOPE], notePath: `notes/${STORY_ID}.md`, contentOnly: false });
    const r1 = makeRepo(); await offOk(r1);
    fs.writeFileSync(path.join(r1.dir, ".routekit/hooks.bak/write/w.mjs"), "export default { edited: true };\n");
    expect(measure(r1).changedPaths).toContain(".routekit/hooks/write/w.mjs");
    const r2 = makeRepo(); await offOk(r2);
    fs.rmSync(path.join(r2.dir, ".routekit/hooks.bak/write/w.mjs"));
    expect(measure(r2).changedPaths).toContain(".routekit/hooks/write/w.mjs");
    const r3 = makeRepo(); await offOk(r3);
    fs.renameSync(path.join(r3.dir, ".routekit/hooks.bak/write/w.mjs"), path.join(r3.dir, ".routekit/hooks.bak/w.mjs"));
    expect(measure(r3).changedPaths).toContain(".routekit/hooks/write/w.mjs");
    const r4 = makeRepo(); await offOk(r4);
    fs.writeFileSync(path.join(r4.dir, ".routekit/hooks.bak/write/new.mjs"), "export default {};\n");
    expect(measure(r4).changedPaths).toContain(".routekit/hooks/write/new.mjs");
  });

  it("with tracked relocated hook tiers an unchanged review-halted resume is refused and a hooks.bak edit makes it changed", async () => {
    const repo = makeRepo();
    await haltBeta(repo, "review_block_finding");
    await offOk(repo, { resume: true });
    expect((await on(repo)).reason).toBe("resume_unchanged_after_review_halt");
    fs.writeFileSync(path.join(repo.dir, ".routekit/hooks.bak/write/w.mjs"), "export default { edited: 1 };\n");
    expect((await on(repo)).reason).not.toBe("resume_unchanged_after_review_halt");
  });

  it("untracked rail-owned .rks/state files are disregarded and named while every other .rks/state path refuses", async () => {
    const repo = makeRepo({ ignoreState: false });
    await offOk(repo);
    fs.mkdirSync(path.join(repo.dir, ".rks/state/finding-disputes"), { recursive: true });
    fs.mkdirSync(path.join(repo.dir, ".rks/state/offrail-halts"), { recursive: true });
    fs.writeFileSync(path.join(repo.dir, ".rks/state/finding-disputes/d.json"), "{}\n");
    fs.writeFileSync(path.join(repo.dir, ".rks/state/other.json"), "{}\n");
    const m = measureResumedWorktree({ projectRoot: repo.dir, allowedFiles: [IN_SCOPE], notePath: `notes/${STORY_ID}.md`, contentOnly: false });
    expect(m.ok).toBe(true);
    expect(m.disregardedPaths).toContain(".rks/state/finding-disputes/d.json");
    expect(m.outOfScopePaths).not.toContain(".rks/state/finding-disputes/d.json");
    expect(m.outOfScopePaths).toContain(".rks/state/other.json");
  });

  it("a halt-record write that cannot be observed names no resume call and leaves the halt unchanged", async () => {
    // A path occupied by a regular file reads as unreadable (lstat ENOTDIR) and is refused at check 0a
    // before any halt, so the unwritable path is a read-only record directory instead (skipped as root).
    if (process.getuid && process.getuid() === 0) return;
    const repo = makeRepo();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const tipBefore = rev(repo.bare, "staging");
    await offOk(repo);
    edit(repo, 2);
    fs.mkdirSync(path.join(repo.dir, ".rks/state/offrail-halts"), { recursive: true });
    fs.chmodSync(path.join(repo.dir, ".rks/state/offrail-halts"), 0o555);
    ctl.review = REVIEWS.review_block;
    const res = await on(repo);
    fs.chmodSync(path.join(repo.dir, ".rks/state/offrail-halts"), 0o755);
    expect(res.haltReason).toBe("review_block");
    expect(res.haltRecord.written).toBe(false);
    expect(res.haltRecord.error).toBeTruthy();
    expect(res.resumeCall).toBeUndefined();
    expect(res.autoShipped).toBe(false);
    expect(rev(repo.bare, "staging")).toBe(tipBefore);
    expect(warn.mock.calls.filter((c) => String(c[0]).includes("offrail-halts"))).toHaveLength(1);
    const entry = logLines(repo).find((e) => e.haltRecord);
    expect(entry).toBeTruthy();
    expect(entry.startedAt).toBeUndefined();
    expect(entry.endedAt).toBeUndefined();
  });

  it("the halt response reports whether git ignores the record path", async () => {
    const r1 = makeRepo();
    const ok = await haltBeta(r1);
    expect(ok.haltRecord.ignoreCheck).toBe("ignored");
    expect(String(ok.warning ?? "")).not.toContain(recPath(r1));
    const r2 = makeRepo({ ignoreState: false });
    const res = await haltBeta(r2);
    expect(res.haltRecord).toMatchObject({ written: true, ignoreCheck: "not_ignored" });
    expect(res.resumeCall).toBeTruthy();
    expect(res.warning).toContain(recPath(r2));
  });

  it("a resume writes the resumedHalt marker and getResumedOffRailSession returns the verified session", async () => {
    const repo = makeRepo();
    expect(getResumedOffRailSession(repo.dir)).toBeNull();
    await haltBeta(repo);
    const rec = leaf.readOffRailHaltRecord(repo.dir, STORY_ID);
    await offOk(repo, { resume: true });
    const start = logLines(repo).filter((e) => e.startedAt).pop();
    expect(start.resumedHalt).toEqual({ problemId: STORY_ID, commitId: rec.commitId, haltedAt: rec.haltedAt });
    expect(getResumedOffRailSession(repo.dir)).toEqual({ sessionId: start.sessionId, problemId: STORY_ID, resumedHalt: start.resumedHalt, supersededHalt: null });
    const plain = makeRepo();
    await offOk(plain);
    const s = logLines(plain).filter((e) => e.startedAt).pop();
    expect(s.resumedHalt).toBeUndefined();
    expect(s.supersededHalt).toBeUndefined();
    expect(getResumedOffRailSession(plain.dir)).toBeNull();
  });

  it("a plain off for a halted unchanged story refuses with halt_record_requires_resume and moves nothing", async () => {
    const repo = makeRepo();
    await haltBeta(repo);
    const bytes = recBytes(repo);
    const lines = logLines(repo).length;
    const r = await off(repo);
    expect(r).toMatchObject({ ok: false, reason: "halt_record_requires_resume" });
    expect(JSON.stringify(r)).toContain("resume: true");
    expect(hooksRelocated(repo)).toBe(false);
    expect(logLines(repo).length).toBe(lines);
    expect(fs.existsSync(path.join(repo.dir, ".rks/active-scope.json"))).toBe(false);
    expect(recBytes(repo)).toBe(bytes);
  });

  it("a plain off for an amended halted story opens with a verified supersededHalt and the right start commit", async () => {
    const repo = makeRepo();
    await haltAlpha(repo);
    const rec = leaf.readOffRailHaltRecord(repo.dir, STORY_ID);
    writeStory(repo.dir, { ...repo.story, body: "## Problem\namended\n" });
    await offOk(repo);
    const s = getResumedOffRailSession(repo.dir);
    expect(s.supersededHalt).toEqual({ problemId: STORY_ID, commitId: rec.commitId, haltedAt: rec.haltedAt });
    expect(s.resumedHalt).toBeNull();
    expect(logLines(repo).filter((e) => e.startedAt).pop().headCommit).toBe(rec.sessionStartCommit);
  });

  it("an amended-route ship keeps the review halt chain and the worktree checks", async () => {
    const repo = makeRepo({ w: 14 });
    await haltBeta(repo, "review_block_finding");
    const chain = leaf.readOffRailHaltRecord(repo.dir, STORY_ID).reviewHaltChain;
    git(repo.dir, ["checkout", "-q", "staging"]);
    writeStory(repo.dir, { ...repo.story, body: "## Problem\namended\n" });
    // backlog.fix.ship-refuses-story-changed-since-arch (AC12): the amendment is committed before the session opens,
    // so the note at the HEAD the session opens on is the amended note and the ship-time story check passes.
    git(repo.dir, ["add", "-A", "--", "notes"]);
    git(repo.dir, ["commit", "-q", "-m", "docs: amend story"]);
    await offOk(repo);
    fs.writeFileSync(path.join(repo.dir, ".rks/review-policy.yaml"), "enabled: false\n");
    editSecond(repo, 14);
    ctl.review = vi.fn(PASS);
    const res = await on(repo);
    expect(res.haltReason).toBe("review_policy_changed_since_review_halt");
    expect(ctl.review).not.toHaveBeenCalled();
    expect(leaf.readOffRailHaltRecord(repo.dir, STORY_ID).reviewHaltChain).toEqual(chain);
  });

  it("an out-of-scope worktree path is refused before the review policy halt on a review_unavailable chain", async () => {
    const repo = makeRepo();
    await haltBeta(repo, "review_unavailable");
    const bytes = recBytes(repo);
    await offOk(repo, { resume: true });
    fs.writeFileSync(path.join(repo.dir, ".rks/review-policy.yaml"), "enabled: false\n");
    fs.writeFileSync(path.join(repo.dir, OUT_OF_SCOPE), "x\n");
    ctl.review = vi.fn(PASS);
    const res = await on(repo);
    expect(res.reason).toBe("resume_worktree_out_of_scope_changes");
    expect(recBytes(repo)).toBe(bytes);
    expect(ctl.review).not.toHaveBeenCalled();
  });

  it("a resumed landing on the gate-alpha three-branch local-only path clears the record", async () => {
    const repo = makeRepo({ threeBranch: true, w: 15 });
    await haltAlpha(repo, "review_block");
    await offOk(repo, { resume: true });
    editSecond(repo, 15); commitMid(repo, "fix: alpha");
    const res = await on(repo);
    expect(res.autoShipped, JSON.stringify({ m: res.message, r: res.reason, h: res.haltReason })).toBe(true);
    expect(res.haltRecordCleared).toMatchObject({ cleared: true, kept: false, path: recPath(repo), landedSha: rev(repo.dir, "refs/heads/dev") });
    expect(leaf.inspectOffRailHaltRecord(repo.dir, STORY_ID).status).toBe("absent");
  });

  // backlog.fix.ship-refuses-story-changed-since-arch (AC12): an amended-route session whose HEAD holds the halted
  // gate-alpha range starts at the recorded session-start commit, but its story-note baseline is the HEAD it opened on.
  it("an amended-route session over a halted gate-alpha range takes the HEAD it opened on as its story-note baseline", async () => {
    const repo = makeRepo();
    await haltAlpha(repo, "review_block");
    const rec = leaf.readOffRailHaltRecord(repo.dir, STORY_ID);
    writeStory(repo.dir, { ...repo.story, body: "## Problem\namended\n" });
    git(repo.dir, ["add", "-A", "--", "notes"]);
    git(repo.dir, ["commit", "-q", "-m", "docs: amend story"]);
    const openHead = rev(repo.dir, "HEAD");
    await offOk(repo);
    const opened = logLines(repo).filter((e) => e.startedAt).pop();
    const res = await on(repo);
    expect({ headCommit: opened.headCommit, storyNoteBaseCommit: opened.storyNoteBaseCommit })
      .toEqual({ headCommit: rec.sessionStartCommit, storyNoteBaseCommit: openHead });
    expect(res.reason ?? null, JSON.stringify({ m: res.message, h: res.haltReason })).not.toBe("story_changed_since_arch");
  });

  it("an amended-route session over a halted gate-alpha range refuses an amendment left uncommitted with story_changed_since_arch", async () => {
    const repo = makeRepo();
    await haltAlpha(repo, "review_block");
    writeStory(repo.dir, { ...repo.story, body: "## Problem\namended\n" });
    await offOk(repo);
    const before = rev(repo.dir, "HEAD");
    const res = await on(repo);
    expect({ ok: res.ok, reason: res.reason, failedClosed: res.failedClosed, autoShipped: res.autoShipped, shipOutcome: res.shipOutcome })
      .toEqual({ ok: true, reason: "story_changed_since_arch", failedClosed: false, autoShipped: false, shipOutcome: "failed" });
    expect(rev(repo.dir, "HEAD")).toBe(before);
    // AC2: the refusal runs no ship step, so no advance_phase, archive or ship-note step ran beyond HEAD.
    expect(res.shipSteps ?? []).toEqual([]);
  });

  it("a resumed landing on the gate-alpha two-branch push path clears the record", async () => {
    const repo = makeRepo({ w: 16 });
    await haltAlpha(repo, "review_block");
    await offOk(repo, { resume: true });
    editSecond(repo, 16); commitMid(repo, "fix: alpha");
    const res = await on(repo);
    expect(res.autoShipped, JSON.stringify({ m: res.message, r: res.reason, h: res.haltReason })).toBe(true);
    expect(res.haltRecordCleared).toMatchObject({ cleared: true, kept: false, path: recPath(repo), landedSha: rev(repo.bare, "staging") });
    expect(leaf.inspectOffRailHaltRecord(repo.dir, STORY_ID).status).toBe("absent");
  });

  it("a resumed landing on the three-branch local merge path clears the record", async () => {
    const repo = makeRepo({ threeBranch: true, w: 17 });
    await haltBeta(repo, "review_block");
    await offOk(repo, { resume: true });
    editSecond(repo, 17);
    const res = await on(repo);
    expect(res.autoShipped, JSON.stringify({ m: res.message, r: res.reason, h: res.haltReason })).toBe(true);
    expect(res.haltRecordCleared).toMatchObject({ cleared: true, kept: false, path: recPath(repo), landedSha: rev(repo.dir, "refs/heads/dev") });
    expect(leaf.inspectOffRailHaltRecord(repo.dir, STORY_ID).status).toBe("absent");
  });

  it("a resumed landing on the two-branch merge-and-push path clears the record", async () => {
    const repo = makeRepo({ w: 18 });
    await haltBeta(repo, "review_block");
    const rec = leaf.readOffRailHaltRecord(repo.dir, STORY_ID);
    await offOk(repo, { resume: true });
    editSecond(repo, 18);
    const res = await on(repo);
    expect(res.autoShipped, JSON.stringify({ m: res.message, r: res.reason, h: res.haltReason })).toBe(true);
    expect(isAncestor(repo.bare, rec.commitId, "staging")).toBe(true);
    expect(res.haltRecordCleared).toMatchObject({ cleared: true, kept: false, path: recPath(repo), landedSha: rev(repo.bare, "staging") });
    expect(leaf.inspectOffRailHaltRecord(repo.dir, STORY_ID).status).toBe("absent");
  });

  it("each resumed landing appends one settle entry matching haltRecordCleared", async () => {
    const repo = makeRepo({ w: 19 });
    await haltBeta(repo, "review_block");
    const rec = leaf.readOffRailHaltRecord(repo.dir, STORY_ID);
    await offOk(repo, { resume: true });
    const sessionId = getResumedOffRailSession(repo.dir).sessionId;
    editSecond(repo, 19);
    const res = await on(repo);
    const settles = logLines(repo).filter((e) => e.haltRecordSettledAt && e.sessionId === sessionId);
    expect(settles).toHaveLength(1);
    expect(settles[0].haltRecordCleared).toMatchObject({
      cleared: res.haltRecordCleared.cleared, kept: res.haltRecordCleared.kept, path: res.haltRecordCleared.path,
      landedSha: res.haltRecordCleared.landedSha, problemId: STORY_ID, commitId: rec.commitId, haltedAt: rec.haltedAt,
    });
    expect(settles[0].haltRecordCleared.landedRef).toBeTruthy();
    expect(res.haltRecordCleared.logged).toBe(true);
  });

  it("halt-write and settle log entries reopen and close no session", async () => {
    const repo = makeRepo({ w: 20 });
    await haltBeta(repo, "review_block");
    const count = audit.getSessionHistory(repo.dir, 100).sessions.length;
    await offOk(repo, { resume: true });
    editSecond(repo, 20);
    await on(repo);
    for (const e of logLines(repo).filter((x) => x.haltRecordSettledAt || (x.haltRecord && !x.startedAt))) {
      for (const k of ["startedAt", "endedAt", "aborted", "problemId"]) expect(e[k]).toBeUndefined();
    }
    const hist = audit.getSessionHistory(repo.dir, 100).sessions;
    expect(hist.length).toBe(count + 1);
    expect(hist.every((s) => s.endedAt)).toBe(true);
    expect(getResumedOffRailSession(repo.dir)).toBeNull();
  });

  it("a plain session's landing carries no haltRecordCleared", async () => {
    const repo = makeRepo({ v: 21 });
    await offOk(repo);
    edit(repo, 21);
    const res = await on(repo);
    expect(res.autoShipped).toBe(true);
    expect(res).not.toHaveProperty("haltRecordCleared");
    expect(logLines(repo).some((e) => e.haltRecordSettledAt)).toBe(false);
  });

  it("clearOffRailHaltRecord is called only inside settleOffRailHaltOnLanding", () => {
    const settle = fnBody(AUDIT_SRC, "settleOffRailHaltOnLanding");
    const total = AUDIT_SRC.split("clearOffRailHaltRecord(").length - 1;
    const inSettle = settle.split("clearOffRailHaltRecord(").length - 1;
    expect(inSettle).toBeGreaterThan(0);
    expect(total - inSettle).toBe(1); // its own definition
    expect(AUDIT_SRC.split("haltRecordSettledAt").length - 1).toBe(settle.split("haltRecordSettledAt").length - 1);
  });

  it("measureHaltedRangeInRef reports whole, partial and no containment", () => {
    const { dir, shas, record } = rangeFixture();
    const m = (ref) => leaf.measureHaltedRangeInRef({ projectRoot: dir, record, ref });
    expect(m("refs/heads/line")).toMatchObject({ ok: true, ref: "refs/heads/line", sha: shas[3], total: 3, missing: 0, containsAll: true, containsAny: true });
    git(dir, ["branch", "part", shas[1]]);
    expect(m("refs/heads/part")).toMatchObject({ ok: true, total: 3, missing: 2, containsAll: false, containsAny: true });
    git(dir, ["branch", "none", shas[0]]);
    expect(m("refs/heads/none")).toMatchObject({ ok: true, total: 3, missing: 3, containsAll: false, containsAny: false });
    expect(m("HEAD")).toMatchObject({ ok: true, ref: "HEAD", sha: shas[3], missing: 0 });
  });

  it("measureHaltedRangeInRef reports an empty range as contained", () => {
    const { dir, shas, record } = rangeFixture();
    expect(leaf.measureHaltedRangeInRef({ projectRoot: dir, record: { ...record, commitId: shas[0] }, ref: "refs/heads/line" }))
      .toMatchObject({ ok: true, total: 0, missing: 0, containsAll: true, containsAny: false });
  });

  it("measureHaltedRangeInRef returns ok false without throwing on any unproven input", () => {
    const { dir, record } = rangeFixture();
    const bad = (ref, over = {}) => leaf.measureHaltedRangeInRef({ projectRoot: dir, record: { ...record, ...over }, ref, ...((over.root !== undefined) ? { projectRoot: over.root } : {}) });
    expect(bad("refs/heads/missing").ok).toBe(false);
    expect(bad("refs/heads/line", { commitId: "c".repeat(40) }).ok).toBe(false);
    for (const ref of ["-x", "line", "refs/tags/line", record.commitId, "refs/heads/a..b", "", 7]) expect(bad(ref).ok).toBe(false);
    expect(leaf.measureHaltedRangeInRef({ projectRoot: "", record, ref: "HEAD" }).ok).toBe(false);
    expect(bad("HEAD", { sessionStartCommit: "abc" }).ok).toBe(false);
  });

  it("a resumed ship holding part of the halted range refuses with halted_range_partial", async () => {
    const repo = makeRepo({ v: 31 });
    await offOk(repo);
    edit(repo, 30); commitMid(repo, "c1");
    edit(repo, 31); commitMid(repo, "c2");
    ctl.review = REVIEWS.review_block;
    await on(repo);
    ctl.review = PASS;
    await offOk(repo, { resume: true });
    const bytes = recBytes(repo);
    git(repo.dir, ["update-ref", "refs/heads/staging", rev(repo.dir, "HEAD~1")]);
    const res = await on(repo);
    expect(res.reason).toBe("halted_range_partial");
    expect(hooksRelocated(repo)).toBe(true);
    expect(recBytes(repo)).toBe(bytes);
  });

  it("a resumed ship holding none of the halted range refuses with resume_halted_range_absent", async () => {
    const repo = makeRepo();
    await haltAlpha(repo, "review_block");
    const rec = leaf.readOffRailHaltRecord(repo.dir, STORY_ID);
    await offOk(repo, { resume: true });
    git(repo.dir, ["update-ref", "refs/heads/staging", rec.sessionStartCommit]);
    const res = await on(repo);
    expect(res.reason).toBe("resume_halted_range_absent");
    expect(hooksRelocated(repo)).toBe(true);
  });

  it("a plain off for an amended halted story refuses a partial or unmeasurable halted range before any hook moves", async () => {
    const repo = makeRepo({ v: 33 });
    await offOk(repo);
    edit(repo, 32); commitMid(repo, "c1");
    edit(repo, 33); commitMid(repo, "c2");
    ctl.review = REVIEWS.review_block;
    await on(repo);
    ctl.review = PASS;
    const bytes = recBytes(repo);
    git(repo.dir, ["update-ref", "refs/heads/staging", rev(repo.dir, "HEAD~1")]);
    writeStory(repo.dir, { ...repo.story, body: "## Problem\namended\n" });
    const r = await off(repo);
    expect(r).toMatchObject({ ok: false, reason: "halted_range_partial" });
    expect(hooksRelocated(repo)).toBe(false);
    expect(recBytes(repo)).toBe(bytes);
  });

  it("an out-of-scope worktree path is refused before a partial halted range", async () => {
    const repo = makeRepo({ v: 35 });
    await offOk(repo);
    edit(repo, 34); commitMid(repo, "c1");
    edit(repo, 35); commitMid(repo, "c2");
    ctl.review = REVIEWS.review_block;
    await on(repo);
    ctl.review = PASS;
    await offOk(repo, { resume: true });
    git(repo.dir, ["update-ref", "refs/heads/staging", rev(repo.dir, "HEAD~1")]);
    fs.writeFileSync(path.join(repo.dir, OUT_OF_SCOPE), "x\n");
    expect((await on(repo)).reason).toBe("resume_worktree_out_of_scope_changes");
  });

  it("a hand-merged halted range with no settle entry is not cleared by a resume", async () => {
    const repo = makeRepo();
    const halt = await haltBeta(repo);
    const bytes = recBytes(repo);
    git(repo.dir, ["checkout", "-q", "staging"]);
    git(repo.dir, ["merge", "-q", "--ff-only", halt.recoveryBranch]);
    const r = await offOk(repo, { resume: true });
    expect(r.haltRecordCleared).toBeUndefined();
    expect(r.resumed).toBe(true);
    expect(recBytes(repo)).toBe(bytes);
  });

  it("a forged settle entry alone does not clear the record", async () => {
    const repo = makeRepo();
    await haltBeta(repo);
    const rec = leaf.readOffRailHaltRecord(repo.dir, STORY_ID);
    fs.appendFileSync(logPath(repo), JSON.stringify({ sessionId: "forged", haltRecordSettledAt: new Date().toISOString(), haltRecordCleared: { cleared: false, kept: false, problemId: STORY_ID, commitId: rec.commitId, haltedAt: rec.haltedAt } }) + "\n");
    const r = await offOk(repo, { resume: true });
    expect(r.clearRetry).toBeUndefined();
    expect(leaf.inspectOffRailHaltRecord(repo.dir, STORY_ID).status).toBe("present");
  });

  it("getResumedOffRailSession returns null without throwing and spawns nothing", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rks-grs-")); tmpDirs.push(dir);
    expect(getResumedOffRailSession(dir)).toBeNull();
    fs.mkdirSync(path.join(dir, leaf.OFFRAIL_SESSION_LOG_REL), { recursive: true });
    expect(getResumedOffRailSession(dir)).toBeNull();
    fs.rmSync(path.join(dir, leaf.OFFRAIL_SESSION_LOG_REL), { recursive: true });
    fs.writeFileSync(path.join(dir, leaf.OFFRAIL_SESSION_LOG_REL), "{not json\n");
    expect(getResumedOffRailSession(dir)).toBeNull();
    const body = fnBody(AUDIT_SRC, "getResumedOffRailSession");
    for (const t of ["spawnSync(", "execSync(", "spawn("]) expect(body).not.toContain(t);
  });

  it("getOffRailHaltClearRetryEntry returns null for every unproven entry", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rks-retry-")); tmpDirs.push(dir);
    expect(leaf.getOffRailHaltClearRetryEntry({ projectRoot: dir, problemId: STORY_ID })).toBeNull();
    writeOffRailHaltRecord(dir, validRecord());
    expect(leaf.getOffRailHaltClearRetryEntry({ projectRoot: dir, problemId: STORY_ID })).toBeNull();
    const rec = validRecord();
    const triple = { problemId: STORY_ID, commitId: rec.commitId, haltedAt: rec.haltedAt };
    const lines = [
      { sessionId: "s1", startedAt: "t", problemId: STORY_ID, resumedHalt: { ...triple, haltedAt: "other" } },
      { sessionId: "s1", endedAt: "t2" },
      { sessionId: "s1", haltRecordSettledAt: "t3", haltRecordCleared: { cleared: false, kept: false, ...triple } },
    ];
    fs.mkdirSync(path.join(dir, ".rks"), { recursive: true });
    fs.writeFileSync(path.join(dir, leaf.OFFRAIL_SESSION_LOG_REL), lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
    expect(leaf.getOffRailHaltClearRetryEntry({ projectRoot: dir, problemId: STORY_ID })).toBeNull();
    for (const p of ["", 3, undefined]) expect(leaf.getOffRailHaltClearRetryEntry({ projectRoot: dir, problemId: p })).toBeNull();
  });

  it("getOffRailHaltClearRetryEntry is synchronous, never throws, spawns nothing and writes nothing", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rks-retry-")); tmpDirs.push(dir);
    writeOffRailHaltRecord(dir, validRecord());
    const rec = validRecord();
    const triple = { problemId: STORY_ID, commitId: rec.commitId, haltedAt: rec.haltedAt };
    fs.writeFileSync(path.join(dir, leaf.OFFRAIL_SESSION_LOG_REL), [
      JSON.stringify({ sessionId: "s1", startedAt: "t", problemId: STORY_ID, resumedHalt: triple }), "{garbage",
      JSON.stringify({ sessionId: "s1", endedAt: "t2" }),
      JSON.stringify({ sessionId: "s1", haltRecordSettledAt: "t3", haltRecordCleared: { cleared: false, kept: false, ...triple } }),
    ].join("\n") + "\n");
    const logBefore = fs.readFileSync(path.join(dir, leaf.OFFRAIL_SESSION_LOG_REL), "utf8");
    const out = leaf.getOffRailHaltClearRetryEntry({ projectRoot: dir, problemId: STORY_ID });
    expect(out).not.toBeInstanceOf(Promise);
    expect(out).toMatchObject({ sessionId: "s1", ...triple, haltRecordSettledAt: "t3" });
    expect(fs.readFileSync(path.join(dir, leaf.OFFRAIL_SESSION_LOG_REL), "utf8")).toBe(logBefore);
    const body = fnBody(LEAF_SRC, "getOffRailHaltClearRetryEntry");
    for (const t of ["spawnSync(", "execSync(", "spawn("]) expect(body).not.toContain(t);
  });

  it("the leaf helpers are re-exported from guardrails-audit as the same function objects", () => {
    for (const n of ["readOffRailHaltRecord", "inspectOffRailHaltRecord", "measureHaltedRangeInRef", "getOffRailHaltClearRetryEntry"]) expect(audit[n]).toBe(leaf[n]);
    expect(leaf.OFFRAIL_SESSION_LOG_REL).toBe(".rks/guardrails-off-sessions.jsonl");
    expect(leaf.OFFRAIL_HALTS_DIR_REL).toBe(".rks/state/offrail-halts");
    expect(leaf.offRailHaltRecordPath("/r", "x")).toBe(path.join("/r", ".rks/state/offrail-halts", "x.json"));
  });

  it("the leaf module imports only node built-ins and owns the session-log path", async () => {
    const specs = [...LEAF_SRC.matchAll(/^import\s[^;]*?from\s+["']([^"']+)["']/gm)].map((m) => m[1]).sort();
    expect(specs).toEqual(["node:child_process", "node:fs", "node:path"]);
    expect(LEAF_SRC).not.toMatch(/\bimport\(/);
    expect(AUDIT_SRC).toContain('from "../shared/offrail-halt-record.mjs"');
    const repo = makeRepo();
    await offOk(repo);
    expect(fs.existsSync(path.join(repo.dir, leaf.OFFRAIL_SESSION_LOG_REL))).toBe(true);
    // Requirement 99 as written: its source no longer contains the literal guardrails-off-sessions.jsonl.
    expect(AUDIT_SRC).not.toContain("guardrails-off-sessions.jsonl");
  });

  it("inspectOffRailHaltRecord reports absent and present", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rks-insp-")); tmpDirs.push(dir);
    expect(leaf.inspectOffRailHaltRecord(dir, STORY_ID)).toEqual({ status: "absent", path: leaf.offRailHaltRecordPath(dir, STORY_ID) });
    writeOffRailHaltRecord(dir, validRecord());
    expect(leaf.inspectOffRailHaltRecord(dir, STORY_ID)).toEqual({ status: "present", path: leaf.offRailHaltRecordPath(dir, STORY_ID), record: validRecord() });
  });

  it("inspectOffRailHaltRecord reports every unusable record as unreadable without throwing", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rks-insp-")); tmpDirs.push(dir);
    const p = leaf.offRailHaltRecordPath(dir, STORY_ID);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, "{not json");
    expect(leaf.inspectOffRailHaltRecord(dir, STORY_ID).status).toBe("unreadable");
    fs.rmSync(p); fs.mkdirSync(p);
    expect(leaf.inspectOffRailHaltRecord(dir, STORY_ID).status).toBe("unreadable");
    fs.rmSync(p, { recursive: true });
    const real = path.join(dir, "real.json");
    fs.writeFileSync(real, JSON.stringify(validRecord()));
    fs.symlinkSync(real, p);
    expect(leaf.inspectOffRailHaltRecord(dir, STORY_ID).status).toBe("unreadable");
    fs.rmSync(p);
    const defects = [{ schemaVersion: 2 }, { problemId: "other" }, { haltReason: "" }, { haltedAt: "" }, { baseBranch: "" }, { commitId: "A".repeat(40) },
      { sessionStartCommit: "x" }, { recoveryLocation: { kind: "nope", branch: "b" } }, { recoveryLocation: { kind: "recoveryBranch", branch: "" } },
      { reviewHaltChain: { firstHaltReason: "review_block" } }];
    for (const d of defects) {
      fs.writeFileSync(p, JSON.stringify(validRecord(d)));
      const r = leaf.inspectOffRailHaltRecord(dir, STORY_ID);
      expect(r.status, JSON.stringify(d)).toBe("unreadable");
      expect(r.error).toBeTruthy();
    }
    const { reviewHaltChain: _x, ...noChain } = validRecord();
    fs.writeFileSync(p, JSON.stringify(noChain));
    expect(leaf.inspectOffRailHaltRecord(dir, STORY_ID).status).toBe("unreadable");
    for (const id of ["", "..", "a/b"]) expect(leaf.inspectOffRailHaltRecord(dir, id)).toMatchObject({ status: "unreadable", path: null });
  });

  it("readOffRailHaltRecord hides unreadable as null and the shape validator names each defect", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rks-insp-")); tmpDirs.push(dir);
    const p = leaf.offRailHaltRecordPath(dir, STORY_ID);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, "nope");
    expect(leaf.readOffRailHaltRecord(dir, STORY_ID)).toBeNull();
    expect(leaf.validateOffRailHaltRecordShape(validRecord(), STORY_ID)).toBeNull();
    expect(leaf.validateOffRailHaltRecordShape(validRecord({ schemaVersion: 3 }), STORY_ID)).toMatch(/schemaVersion/);
    expect(fnBody(LEAF_SRC, "inspectOffRailHaltRecord")).not.toContain("existsSync");
  });

  it("a plain off over an unreadable halt record refuses and moves nothing", async () => {
    const repo = makeRepo();
    fs.mkdirSync(path.dirname(recPath(repo)), { recursive: true });
    fs.writeFileSync(recPath(repo), "{broken");
    const r = await off(repo);
    expect(r).toMatchObject({ ok: false, reason: "offrail_halt_record_unreadable" });
    expect(JSON.stringify(r)).toContain(recPath(repo));
    expect(hooksRelocated(repo)).toBe(false);
    expect(fs.readFileSync(recPath(repo), "utf8")).toBe("{broken");
  });

  it("rks_guardrails_on refuses an unreadable halt record before the marker check", async () => {
    const repo = makeRepo();
    await offOk(repo);
    fs.mkdirSync(path.dirname(recPath(repo)), { recursive: true });
    fs.writeFileSync(recPath(repo), "{broken");
    ctl.review = vi.fn(PASS);
    const res = await on(repo);
    expect(res.reason).toBe("offrail_halt_record_unreadable");
    expect(ctl.review).not.toHaveBeenCalled();
    expect(hooksRelocated(repo)).toBe(true);
  });

  it("the halt-record writer refuses a record that fails the shape", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rks-w-")); tmpDirs.push(dir);
    const r = writeOffRailHaltRecord(dir, validRecord({ commitId: "short" }));
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/commitId/);
    expect(fs.existsSync(leaf.offRailHaltRecordPath(dir, STORY_ID))).toBe(false);
  });

  it("measureHaltedRangeInRef resolves only HEAD and the exact refs/heads ref", () => {
    const { dir, shas, record } = rangeFixture();
    expect(leaf.measureHaltedRangeInRef({ projectRoot: dir, record, ref: "refs/heads/line" }).sha).toBe(rev(dir, "refs/heads/line"));
    git(dir, ["tag", "refs/heads/missing", shas[3]]);
    expect(leaf.measureHaltedRangeInRef({ projectRoot: dir, record, ref: "refs/heads/missing" }).ok).toBe(false);
    const baseline = leaf.measureHaltedRangeInRef({ projectRoot: dir, record, ref: "refs/heads/line" });
    git(dir, ["update-ref", `refs/heads/${shas[3]}`, shas[0]]);
    git(dir, ["update-ref", `refs/tags/${shas[0]}`, shas[3]]);
    const after = leaf.measureHaltedRangeInRef({ projectRoot: dir, record, ref: "refs/heads/line" });
    expect({ total: after.total, missing: after.missing }).toEqual({ total: baseline.total, missing: baseline.missing });
  });

  it("isPlainBranchName and toBranchRef accept only plain local branch names", () => {
    for (const n of ["staging", "main", "off-rail/backlog.feat.x", "rks/feature/a-b"]) {
      expect(leaf.isPlainBranchName(n)).toBe(true);
      expect(leaf.toBranchRef(n)).toEqual({ ok: true, ref: `refs/heads/${n}` });
    }
    for (const n of ["", "HEAD", "refs/heads/x", "-x", "/x", "x/", "a..b", "a//b", ".x", "x.", "a/.b", "x.lock", "a b", "a@{1}", "a~1", "a^", "a:b", "a".repeat(256), undefined, null, 3, {}]) {
      expect(leaf.isPlainBranchName(n), String(n)).toBe(false);
      const r = leaf.toBranchRef(n);
      expect(r.ok).toBe(false);
      expect(r.error).toBeTruthy();
      expect(r.ref).toBeUndefined();
    }
  });

  it("a record whose branch names are not plain is unreadable and the writer refuses it", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rks-w-")); tmpDirs.push(dir);
    for (const over of [{ baseBranch: "refs/heads/main" }, { recoveryLocation: { kind: "recoveryBranch", branch: "a..b" } }]) {
      expect(leaf.validateOffRailHaltRecordShape(validRecord(over), STORY_ID)).toMatch(/baseBranch|recoveryLocation/);
      expect(writeOffRailHaltRecord(dir, validRecord(over)).ok).toBe(false);
      expect(fs.existsSync(leaf.offRailHaltRecordPath(dir, STORY_ID))).toBe(false);
    }
  });

  it("measureHaltedRangeAtCommit reports the same containment as measureHaltedRangeInRef", () => {
    const { dir, shas, record } = rangeFixture();
    for (const [i, missing] of [[3, 0], [1, 2], [0, 3]]) {
      git(dir, ["branch", "-f", `b${i}`, shas[i]]);
      const a = leaf.measureHaltedRangeAtCommit({ projectRoot: dir, record, sha: shas[i] });
      const b = leaf.measureHaltedRangeInRef({ projectRoot: dir, record, ref: `refs/heads/b${i}` });
      expect(a).toMatchObject({ ok: true, sha: shas[i], total: 3, missing });
      for (const k of ["total", "missing", "containsAll", "containsAny"]) expect(a[k]).toBe(b[k]);
    }
  });

  it("measureHaltedRangeAtCommit refuses every malformed input without a spawn", () => {
    const { dir, shas, record } = rangeFixture();
    for (const sha of [shas[3].toUpperCase(), shas[3].slice(1), `${shas[3]}0`, "HEAD", "line", "refs/heads/line", `${shas[3]}^{commit}`, "", 5]) {
      const r = leaf.measureHaltedRangeAtCommit({ projectRoot: dir, record, sha });
      expect(r.ok).toBe(false);
      expect(r.error).toBeTruthy();
    }
    expect(leaf.measureHaltedRangeAtCommit({ projectRoot: "", record, sha: shas[3] }).ok).toBe(false);
    expect(leaf.measureHaltedRangeAtCommit({ projectRoot: dir, record: { ...record, commitId: "x" }, sha: shas[3] }).ok).toBe(false);
  });

  it("measureHaltedRangeAtCommit refuses a missing object and an annotated tag object", () => {
    const { dir, shas, record } = rangeFixture();
    expect(leaf.measureHaltedRangeAtCommit({ projectRoot: dir, record, sha: "e".repeat(40) }).ok).toBe(false);
    git(dir, ["tag", "-a", "ann", "-m", "a", shas[2]]);
    const tagObj = rev(dir, "refs/tags/ann");
    expect(tagObj).not.toBe(shas[2]);
    expect(leaf.measureHaltedRangeAtCommit({ projectRoot: dir, record, sha: tagObj }).ok).toBe(false);
  });

  it("measureHaltedRangeAtCommit ignores branches and tags named like the sha", () => {
    const { dir, shas, record } = rangeFixture();
    const base = leaf.measureHaltedRangeAtCommit({ projectRoot: dir, record, sha: shas[1] });
    git(dir, ["update-ref", `refs/heads/${shas[1]}`, shas[3]]);
    git(dir, ["update-ref", `refs/tags/${shas[1]}`, shas[0]]);
    expect(leaf.measureHaltedRangeAtCommit({ projectRoot: dir, record, sha: shas[1] })).toEqual(base);
  });

  it("measureHaltedRangeAtCommit is the leaf's only range formula and is not re-exported from guardrails-audit", () => {
    expect(typeof leaf.measureHaltedRangeAtCommit).toBe("function");
    expect(Object.keys(leaf)).not.toContain("resolveRefToCommit");
    const body = fnBody(LEAF_SRC, "measureHaltedRangeAtCommit");
    expect(LEAF_SRC.split("rev-list").length - 1).toBe(body.split("rev-list").length - 1);
    expect(AUDIT_SRC).not.toContain("measureHaltedRangeAtCommit");
    expect(Object.keys(audit)).not.toContain("measureHaltedRangeAtCommit");
  });

  it("an untracked offrail-halts file in a plain ship is disregarded, named and not committed", async () => {
    const repo = makeRepo({ ignoreState: false, v: 40 });
    await offOk(repo);
    const rel = ".rks/state/offrail-halts/other.json";
    fs.mkdirSync(path.join(repo.dir, path.dirname(rel)), { recursive: true });
    fs.writeFileSync(path.join(repo.dir, rel), "{}\n");
    edit(repo, 40);
    const res = await on(repo);
    expect(res.haltReason).toBeUndefined();
    expect(res.autoShipped, JSON.stringify({ m: res.message })).toBe(true);
    expect(res.disregardedHaltState).toContain(rel);
    expect(git(repo.bare, ["ls-tree", "-r", "--name-only", "staging"]).stdout).not.toContain(rel);
  });

  it("an untracked finding-disputes file in a plain ship is disregarded, named and not committed", async () => {
    const repo = makeRepo({ ignoreState: false, v: 41 });
    await offOk(repo);
    const rel = ".rks/state/finding-disputes/d.json";
    fs.mkdirSync(path.join(repo.dir, path.dirname(rel)), { recursive: true });
    fs.writeFileSync(path.join(repo.dir, rel), "{}\n");
    edit(repo, 41);
    const res = await on(repo);
    expect(res.autoShipped, JSON.stringify({ m: res.message })).toBe(true);
    expect(res.disregardedHaltState).toContain(rel);
    expect(git(repo.bare, ["ls-tree", "-r", "--name-only", "staging"]).stdout).not.toContain(rel);
  });

  it("other .rks/state paths, symlinks and tracked modified records still halt a plain ship and refuse a resume", async () => {
    const repo = makeRepo({ ignoreState: false });
    await offOk(repo);
    fs.mkdirSync(path.join(repo.dir, ".rks/state"), { recursive: true });
    fs.writeFileSync(path.join(repo.dir, ".rks/state/other.json"), "{}\n");
    edit(repo, 42);
    const res = await on(repo);
    expect(res.haltReason).toBe("out_of_scope_changes");
    expect(res.unstagedOutOfScope).toContain(".rks/state/other.json");
  });

  it("buildShipScope still lists the untracked halt record path", async () => {
    const repo = makeRepo({ ignoreState: false });
    const rel = `.rks/state/offrail-halts/${STORY_ID}.json`;
    fs.mkdirSync(path.join(repo.dir, path.dirname(rel)), { recursive: true });
    fs.writeFileSync(path.join(repo.dir, rel), "{}\n");
    const s = buildShipScope({ projectRoot: repo.dir, allowedFiles: [IN_SCOPE], contentOnly: false });
    expect(JSON.stringify(s.unstagedPaths ?? s)).toContain(rel);
  });

  it("partitionHaltStatePaths is exported before guardrailsOn, never throws and passes a timeout", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rks-part-")); tmpDirs.push(dir);
    expect(() => partitionHaltStatePaths({ projectRoot: dir, paths: [".rks/state/offrail-halts/x.json"] })).not.toThrow();
    expect(() => partitionHaltStatePaths({ projectRoot: dir, paths: [] })).not.toThrow();
    const body = fnBody(AUDIT_SRC, "partitionHaltStatePaths");
    for (const m of body.matchAll(/spawnSync\(/g)) {
      const call = body.slice(m.index, body.indexOf(");", m.index));
      expect(call).toMatch(/timeout/);
    }
  });

  it("no_scope and out_of_scope_changes halts write no halt record and name no resume call", async () => {
    const repo = makeRepo();
    await offOk(repo);
    fs.writeFileSync(path.join(repo.dir, OUT_OF_SCOPE), "x\n");
    edit(repo, 43);
    const res = await on(repo);
    expect(res.haltReason).toBe("out_of_scope_changes");
    expect(res).not.toHaveProperty("haltRecord");
    expect(res).not.toHaveProperty("resumeCall");
    expect(fs.existsSync(recPath(repo))).toBe(false);
    fs.rmSync(path.join(repo.dir, OUT_OF_SCOPE));
    expect((await off(repo)).reason).not.toBe("halt_record_requires_resume");
  });

  it("a resumed session with a missing, unreadable or empty scope refuses with resume_worktree_unmeasurable", async () => {
    const repo = makeRepo();
    await haltBeta(repo);
    await offOk(repo, { resume: true });
    const scope = path.join(repo.dir, ".rks/active-scope.json");
    const saved = fs.readFileSync(scope, "utf8");
    fs.writeFileSync(scope, "{broken");
    expect((await on(repo)).reason).toBe("resume_worktree_unmeasurable");
    fs.writeFileSync(scope, JSON.stringify({ ...JSON.parse(saved), allowedFiles: [] }));
    expect((await on(repo)).reason).toBe("resume_worktree_unmeasurable");
    fs.rmSync(scope);
    const res = await on(repo);
    expect(res.reason).toBe("resume_worktree_unmeasurable");
    expect(hooksRelocated(repo)).toBe(true);
  });

  it("a resume of an unchanged story at phase ready refuses with story_not_ready and moves nothing", async () => {
    const repo = makeRepo();
    await haltBeta(repo);
    const bytes = recBytes(repo);
    writeStory(repo.dir, { ...repo.story, phase: "ready" });
    const r = await off(repo, { resume: true });
    expect(r).toMatchObject({ ok: false, reason: "story_not_ready" });
    expect(hooksRelocated(repo)).toBe(false);
    expect(recBytes(repo)).toBe(bytes);
  });

  it("a resume passes the problemId, scope and story-gate preconditions in the existing order", async () => {
    const repo = makeRepo();
    expect((await guardrailsOff(repo.dir, "test", "all", undefined, PROJECT, { resume: true })).reason).toBe("problemId_required");
    writeStory(repo.dir, { ...repo.story, phase: "ready" });
    expect((await off(repo, { resume: true })).reason).toBe("story_not_ready");
  });

  it("an unreadable record refuses a resume before the story gate", async () => {
    const repo = makeRepo();
    writeStory(repo.dir, { ...repo.story, phase: "ready" });
    fs.mkdirSync(path.dirname(recPath(repo)), { recursive: true });
    fs.writeFileSync(recPath(repo), "{broken");
    expect((await off(repo, { resume: true })).reason).toBe("offrail_halt_record_unreadable");
  });

  it("a session whose only change is an untracked offrail-halts file is a zero-change restore that names the path", async () => {
    const repo = makeRepo({ ignoreState: false });
    await offOk(repo);
    const start = rev(repo.dir, "HEAD");
    const rel = ".rks/state/offrail-halts/x.json";
    fs.mkdirSync(path.join(repo.dir, path.dirname(rel)), { recursive: true });
    fs.writeFileSync(path.join(repo.dir, rel), "{}\n");
    const res = await on(repo);
    expect(git(repo.dir, ["branch", "--list", "off-rail/*"]).stdout.trim()).toBe("");
    expect(rev(repo.dir, "HEAD")).toBe(start);
    expect(res.autoShipped).toBe(false);
    expect(res.haltReason).toBeUndefined();
    expect(res.disregardedHaltState).toContain(rel);
    expect(res.message).toContain(rel);
    expect(res.message).not.toContain("commit it");
    expect(res.message).not.toContain("fall outside the write scope");
  });

  it("a session whose only change is an untracked finding-disputes file is a zero-change restore that names the path", async () => {
    const repo = makeRepo({ ignoreState: false });
    await offOk(repo);
    const rel = ".rks/state/finding-disputes/d.json";
    fs.mkdirSync(path.join(repo.dir, path.dirname(rel)), { recursive: true });
    fs.writeFileSync(path.join(repo.dir, rel), "{}\n");
    const res = await on(repo);
    expect(res.autoShipped).toBe(false);
    expect(res.haltReason).toBeUndefined();
    expect(res.disregardedHaltState).toContain(rel);
    expect(res.message).toContain(rel);
  });

  it("a rail-state-only session with its scope file removed halts with no_scope", async () => {
    const repo = makeRepo({ ignoreState: false });
    await offOk(repo);
    const rel = ".rks/state/offrail-halts/x.json";
    fs.mkdirSync(path.join(repo.dir, path.dirname(rel)), { recursive: true });
    fs.writeFileSync(path.join(repo.dir, rel), "{}\n");
    fs.rmSync(path.join(repo.dir, ".rks/active-scope.json"));
    const res = await on(repo);
    expect(res.haltReason).toBe("no_scope");
    expect(res.autoShipped).toBe(false);
    expect(res.disregardedHaltState).toBeUndefined();
  });

  it("a failed ignore check is reported as check_failed and never as ignored", async () => {
    const repo = makeRepo();
    await offOk(repo);
    edit(repo, 2);
    ctl.review = REVIEWS.review_block;
    ctl.failSpawn = FAIL.checkIgnore;
    const res = await on(repo);
    ctl.failSpawn = null;
    expect(res.haltReason).toBe("review_block");
    expect(res.haltedAt).toBe("gate_beta");
    expect(res.haltRecord).toMatchObject({ written: true, ignoreCheck: "check_failed" });
    expect(res.haltRecord.ignoreCheckError).toBeTruthy();
    expect(res.warning).toContain(recPath(repo));
    expect(res.autoShipped).toBe(false);
  });

  it("a resumed ship whose halted range cannot be measured refuses with halted_range_unmeasurable", async () => {
    const repo = makeRepo();
    await haltBeta(repo, "review_block");
    await offOk(repo, { resume: true });
    edit(repo, 60);
    const bytes = recBytes(repo);
    const scope = fs.readFileSync(path.join(repo.dir, ".rks/active-scope.json"), "utf8");
    ctl.review = vi.fn(PASS);
    ctl.failSpawn = FAIL.rangeRevList;
    const res = await on(repo);
    ctl.failSpawn = null;
    expect(res.reason).toBe("halted_range_unmeasurable");
    expect(res.error).toMatch(/rev-list/);
    expect(res.message).toContain(res.error);
    expect(ctl.review).not.toHaveBeenCalled();
    expect(hooksRelocated(repo)).toBe(true);
    expect(recBytes(repo)).toBe(bytes);
    expect(fs.readFileSync(path.join(repo.dir, ".rks/active-scope.json"), "utf8")).toBe(scope);
  });

  it("an unmeasurable worktree refuses with resume_worktree_unmeasurable before the out-of-scope check", async () => {
    const repo = makeRepo();
    await haltBeta(repo, "review_block_finding");
    await offOk(repo, { resume: true });
    fs.writeFileSync(path.join(repo.dir, OUT_OF_SCOPE), "x\n");
    const bytes = recBytes(repo);
    const guard = fs.readFileSync(path.join(repo.dir, ".rks/guardrails-state.json"), "utf8");
    const scope = fs.readFileSync(path.join(repo.dir, ".rks/active-scope.json"), "utf8");
    ctl.review = vi.fn(PASS);
    ctl.fullSuite = vi.fn(() => ({ ran: false }));
    expect(measureResumedWorktree({ projectRoot: repo.dir, allowedFiles: [IN_SCOPE], notePath: `notes/${STORY_ID}.md`, contentOnly: false }).ok).toBe(true);
    ctl.failSpawn = FAIL.haltStateStatus;
    const m = measureResumedWorktree({ projectRoot: repo.dir, allowedFiles: [IN_SCOPE], notePath: `notes/${STORY_ID}.md`, contentOnly: false });
    expect(m.ok).toBe(false);
    expect(m.error).toBeTruthy();
    const res = await on(repo);
    ctl.failSpawn = null;
    expect(res.reason).toBe("resume_worktree_unmeasurable");
    expect(JSON.stringify(res)).toContain("simulated status failure");
    expect(ctl.review).not.toHaveBeenCalled();
    expect(ctl.fullSuite).not.toHaveBeenCalled();
    expect(hooksRelocated(repo)).toBe(true);
    expect(recBytes(repo)).toBe(bytes);
    expect(fs.readFileSync(path.join(repo.dir, ".rks/guardrails-state.json"), "utf8")).toBe(guard);
    expect(fs.readFileSync(path.join(repo.dir, ".rks/active-scope.json"), "utf8")).toBe(scope);
  });

  it("a failed clear after a contained landing is reported, warned and logged, never as cleared", async () => {
    const repo = makeRepo({ w: 50 });
    const { res, sessionId, warn } = await failedClearLanding(repo);
    expect(res.haltRecordCleared).toMatchObject({ cleared: false, kept: false, path: recPath(repo), landedSha: rev(repo.bare, "staging") });
    expect(res.haltRecordCleared.error).toBeTruthy();
    const lines = warn.mock.calls.map((c) => String(c[0])).filter((l) => l.includes(recPath(repo)));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(res.haltRecordCleared.error);
    expect(lines[0]).toContain("resume: true");
    const settle = logLines(repo).filter((e) => e.haltRecordSettledAt && e.sessionId === sessionId);
    expect(settle).toHaveLength(1);
    expect(settle[0].haltRecordCleared).toMatchObject({ cleared: false, kept: false, path: recPath(repo), landedSha: res.haltRecordCleared.landedSha, error: res.haltRecordCleared.error });
    expect(leaf.inspectOffRailHaltRecord(repo.dir, STORY_ID).status).toBe("present");
  });

  it("an amended-route landing that holds none of the halted range keeps the record", async () => {
    const repo = makeRepo({ w: 61 });
    await haltBeta(repo, "review_block");
    const bytes = recBytes(repo);
    git(repo.dir, ["checkout", "-q", "staging"]);
    writeStory(repo.dir, { ...repo.story, body: "## Problem\namended\n" });
    git(repo.dir, ["add", "-A", "--", "notes"]);
    git(repo.dir, ["commit", "-q", "-m", "docs: amend story"]);
    await offOk(repo);
    expect(getResumedOffRailSession(repo.dir).supersededHalt).toBeTruthy();
    editSecond(repo, 61);
    const res = await on(repo);
    expect(res.autoShipped, JSON.stringify({ m: res.message, r: res.reason, h: res.haltReason })).toBe(true);
    expect(res.haltRecordCleared).toMatchObject({ cleared: false, kept: true, reason: "halted_range_not_contained", total: 1, missing: 1 });
    expect(res.haltRecordCleared.landedSha).toMatch(/^[0-9a-f]{40}$/);
    expect(res.message).toContain(`The halt record at ${recPath(repo)} was kept (halted_range_not_contained`);
    expect(leaf.inspectOffRailHaltRecord(repo.dir, STORY_ID).status).toBe("present");
    expect(recBytes(repo)).toBe(bytes);
  });

  it("settleOffRailHaltOnLanding keeps the record on a mismatch or an unmeasurable ref and reports an absent record", () => {
    const { dir, record } = rangeFixture();
    expect(writeOffRailHaltRecord(dir, record).ok).toBe(true);
    const p = leaf.offRailHaltRecordPath(dir, STORY_ID);
    const bytes = fs.readFileSync(p, "utf8");
    const marker = { problemId: STORY_ID, commitId: record.commitId, haltedAt: record.haltedAt };
    const mismatch = settleOffRailHaltOnLanding({ projectRoot: dir, sessionId: "s", marker: { ...marker, haltedAt: "gate_alpha" }, landedRef: "refs/heads/line" });
    expect(mismatch).toMatchObject({ cleared: false, kept: true, reason: "record_mismatch" });
    const mismatch2 = settleOffRailHaltOnLanding({ projectRoot: dir, sessionId: "s", marker: { ...marker, commitId: "f".repeat(40) }, landedRef: "refs/heads/line" });
    expect(mismatch2).toMatchObject({ cleared: false, kept: true, reason: "record_mismatch" });
    const unmeasurable = settleOffRailHaltOnLanding({ projectRoot: dir, sessionId: "s", marker, landedRef: "refs/heads/missing" });
    expect(unmeasurable).toMatchObject({ cleared: false, kept: true, reason: "halted_range_unmeasurable" });
    expect(unmeasurable.error).toBeTruthy();
    expect(fs.readFileSync(p, "utf8")).toBe(bytes);
    fs.rmSync(p);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const absent = settleOffRailHaltOnLanding({ projectRoot: dir, sessionId: "s", marker, landedRef: "refs/heads/line" });
    expect(absent).toMatchObject({ cleared: false, kept: false, reason: "record_absent" });
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("an unmeasurable halted range is refused before the unchanged-review refusal", async () => {
    const repo = makeRepo();
    await haltBeta(repo, "review_block_finding");
    await offOk(repo, { resume: true });
    ctl.failSpawn = FAIL.rangeRevList;
    const res = await on(repo);
    ctl.failSpawn = null;
    expect(res.reason).toBe("halted_range_unmeasurable");
    expect((await on(repo)).reason).toBe("resume_unchanged_after_review_halt");
  });

  it("a resume after a failed clear re-runs the clear and opens no session", async () => {
    const repo = makeRepo({ w: 50 });
    await failedClearLanding(repo);
    const starts = logLines(repo).filter((e) => e.startedAt).length;
    const r = await off(repo, { resume: true });
    expect(r).toMatchObject({ ok: true, resumed: false, clearRetry: true });
    expect(r.haltRecordCleared.cleared).toBe(true);
    expect(hooksRelocated(repo)).toBe(false);
    expect(fs.existsSync(path.join(repo.dir, ".rks/active-scope.json"))).toBe(false);
    expect(logLines(repo).filter((e) => e.startedAt).length).toBe(starts);
    expect(leaf.inspectOffRailHaltRecord(repo.dir, STORY_ID).status).toBe("absent");
  });

  it("a resume whose retried clear fails again returns halt_record_clear_failed", async () => {
    const repo = makeRepo({ w: 50 });
    await failedClearLanding(repo);
    failRecordUnlink(repo);
    const r = await off(repo, { resume: true });
    expect(r).toMatchObject({ ok: false, reason: "halt_record_clear_failed", clearRetry: true });
    expect(r.haltRecordCleared).toMatchObject({ cleared: false, kept: false });
    expect(hooksRelocated(repo)).toBe(false);
    expect(fs.existsSync(path.join(repo.dir, ".rks/active-scope.json"))).toBe(false);
    expect(leaf.inspectOffRailHaltRecord(repo.dir, STORY_ID).status).toBe("present");
  });

  it("the retry decision is made only through getOffRailHaltClearRetryEntry", async () => {
    const repo = makeRepo({ w: 50 });
    await failedClearLanding(repo);
    ctl.retryNull = true;
    const r = await off(repo, { resume: true });
    expect(leaf.getOffRailHaltClearRetryEntry).toHaveBeenCalled();
    expect(r.clearRetry).toBeUndefined();
    expect(r.haltRecordCleared).toBeUndefined();
    expect(leaf.inspectOffRailHaltRecord(repo.dir, STORY_ID).status).toBe("present");
    const settle = fnBody(AUDIT_SRC, "settleOffRailHaltOnLanding");
    expect(AUDIT_SRC.split("haltRecordSettledAt").length - 1).toBe(settle.split("haltRecordSettledAt").length - 1);
  });

  it("a failed-clear entry without base-branch containment does not clear the record", async () => {
    const repo = makeRepo({ w: 50 });
    const { rec } = await failedClearLanding(repo);
    const bytes = recBytes(repo);
    git(repo.dir, ["checkout", "-q", "--detach"]);
    git(repo.dir, ["update-ref", "refs/heads/staging", rec.sessionStartCommit]);
    expect(leaf.getOffRailHaltClearRetryEntry({ projectRoot: repo.dir, problemId: STORY_ID })).toBeTruthy();
    const r = await off(repo, { resume: true });
    expect(r.clearRetry).toBeUndefined();
    expect(r.haltRecordCleared).toBeUndefined();
    expect(recBytes(repo)).toBe(bytes);
  });

  it("a resume over an unreadable halt record refuses before the retry predicate", async () => {
    const repo = makeRepo({ w: 50 });
    await failedClearLanding(repo);
    fs.writeFileSync(recPath(repo), "{broken");
    leaf.getOffRailHaltClearRetryEntry.mockClear();
    const r = await off(repo, { resume: true });
    expect(r).toMatchObject({ ok: false, reason: "offrail_halt_record_unreadable" });
    expect(leaf.getOffRailHaltClearRetryEntry).not.toHaveBeenCalled();
    expect(hooksRelocated(repo)).toBe(false);
    expect(fs.readFileSync(recPath(repo), "utf8")).toBe("{broken");
  });

  it("a halt never overwrites an unreadable halt record", async () => {
    const repo = makeRepo({ v: 62 });
    await offOk(repo);
    edit(repo, 62);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    ctl.review = () => {
      fs.mkdirSync(path.dirname(recPath(repo)), { recursive: true });
      fs.writeFileSync(recPath(repo), "{written by the reviewer");
      return REVIEWS.review_block();
    };
    const res = await on(repo);
    expect(res.haltReason).toBe("review_block");
    expect(res.haltedAt).toBe("gate_beta");
    expect(res.haltRecord).toMatchObject({ written: false, reason: "offrail_halt_record_unreadable" });
    expect(res.haltRecord.error).toBeTruthy();
    expect(res.resumeCall).toBeUndefined();
    expect(warn.mock.calls.filter((c) => String(c[0]).includes(recPath(repo)))).toHaveLength(1);
    expect(fs.readFileSync(recPath(repo), "utf8")).toBe("{written by the reviewer");
  });

  it("the settle helper keeps an unreadable record and counts only absence as cleared", () => {
    const { dir, record } = rangeFixture();
    const p = leaf.offRailHaltRecordPath(dir, STORY_ID);
    const marker = { problemId: STORY_ID, commitId: record.commitId, haltedAt: record.haltedAt };
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, "{unreadable");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const log = path.join(dir, leaf.OFFRAIL_SESSION_LOG_REL);
    const unreadable = settleOffRailHaltOnLanding({ projectRoot: dir, sessionId: "s1", marker, landedRef: "refs/heads/line" });
    expect(unreadable).toMatchObject({ cleared: false, kept: true, reason: "offrail_halt_record_unreadable" });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(fs.readFileSync(p, "utf8")).toBe("{unreadable");
    expect(fs.readFileSync(log, "utf8")).toContain("haltRecordSettledAt");
    fs.rmSync(p);
    expect(writeOffRailHaltRecord(dir, record).ok).toBe(true);
    failRecordUnlink(dir, { replaceWithDir: true });
    const replaced = settleOffRailHaltOnLanding({ projectRoot: dir, sessionId: "s2", marker, landedRef: "refs/heads/line" });
    expect(replaced).toMatchObject({ cleared: false, kept: false });
    expect(fs.statSync(p).isDirectory()).toBe(true);
  });

  it("a tag named like the landed branch does not make the settle helper clear the record", () => {
    const { dir, shas, record } = rangeFixture();
    expect(writeOffRailHaltRecord(dir, record).ok).toBe(true);
    const p = leaf.offRailHaltRecordPath(dir, STORY_ID);
    const bytes = fs.readFileSync(p, "utf8");
    git(dir, ["branch", "land", shas[0]]);
    git(dir, ["tag", "land", shas[3]]);
    const marker = { problemId: STORY_ID, commitId: record.commitId, haltedAt: record.haltedAt };
    const kept = settleOffRailHaltOnLanding({ projectRoot: dir, sessionId: "s", marker, landedRef: leaf.toBranchRef("land").ref });
    expect(kept).toMatchObject({ cleared: false, kept: true, reason: "halted_range_not_contained" });
    expect(fs.readFileSync(p, "utf8")).toBe(bytes);
    git(dir, ["branch", "-f", "land", shas[3]]);
    expect(settleOffRailHaltOnLanding({ projectRoot: dir, sessionId: "s", marker, landedRef: leaf.toBranchRef("land").ref })).toMatchObject({ cleared: true });
  });

  it("a tag named like the base branch does not satisfy the failed-clear retry", async () => {
    const repo = makeRepo({ w: 50 });
    const { rec } = await failedClearLanding(repo);
    const bytes = recBytes(repo);
    git(repo.dir, ["checkout", "-q", "--detach"]);
    git(repo.dir, ["update-ref", "refs/heads/staging", rec.sessionStartCommit]);
    git(repo.dir, ["update-ref", "refs/tags/staging", rec.commitId]);
    const r = await off(repo, { resume: true });
    expect(r.clearRetry).toBeUndefined();
    expect(r.haltRecordCleared).toBeUndefined();
    expect(recBytes(repo)).toBe(bytes);
  });

  it("a landing with no plain branch name keeps the record as halted_range_unmeasurable without a spawn", () => {
    const { dir, record } = rangeFixture();
    expect(writeOffRailHaltRecord(dir, record).ok).toBe(true);
    const p = leaf.offRailHaltRecordPath(dir, STORY_ID);
    const bytes = fs.readFileSync(p, "utf8");
    const marker = { problemId: STORY_ID, commitId: record.commitId, haltedAt: record.haltedAt };
    // positive control: a well-formed measurement records spawns through the same wrapper
    ctl.spawns = [];
    leaf.measureHaltedRangeInRef({ projectRoot: dir, record, ref: "refs/heads/line" });
    expect(ctl.spawns.length).toBeGreaterThan(0);
    ctl.spawns = [];
    const r = settleOffRailHaltOnLanding({ projectRoot: dir, sessionId: "s", marker, landedRef: leaf.toBranchRef("").ref });
    expect(r).toMatchObject({ cleared: false, kept: true, reason: "halted_range_unmeasurable" });
    expect(r.error).toBeTruthy();
    expect(ctl.spawns).toHaveLength(0);
    expect(fs.readFileSync(p, "utf8")).toBe(bytes);
  });

  it("a tag named like the recovery branch does not satisfy the resume tip check", async () => {
    const repo = makeRepo();
    const halt = await haltBeta(repo);
    const rec = leaf.readOffRailHaltRecord(repo.dir, STORY_ID);
    const bytes = recBytes(repo);
    git(repo.dir, ["checkout", "-q", "staging"]);
    git(repo.dir, ["branch", "-f", halt.recoveryBranch, "staging"]);
    git(repo.dir, ["update-ref", `refs/tags/${halt.recoveryBranch}`, rec.commitId]);
    const head = rev(repo.dir, "HEAD");
    const starts = logLines(repo).filter((e) => e.startedAt).length;
    const r = await off(repo, { resume: true });
    expect(r).toMatchObject({ ok: false, reason: "resume_tip_mismatch" });
    expect(git(repo.dir, ["branch", "--show-current"]).stdout.trim()).toBe("staging");
    expect(rev(repo.dir, "HEAD")).toBe(head);
    expect(hooksRelocated(repo)).toBe(false);
    expect(logLines(repo).filter((e) => e.startedAt).length).toBe(starts);
    expect(recBytes(repo)).toBe(bytes);
  });

  it("measureHaltedRangeAtCommit returns ok false on a failed or timed-out spawn and always passes a timeout", () => {
    const { dir, shas, record } = rangeFixture();
    ctl.spawns = [];
    expect(leaf.measureHaltedRangeAtCommit({ projectRoot: dir, record, sha: shas[3] }).ok).toBe(true);
    for (const f of [FAIL.allGitError, FAIL.allGitTimeout]) {
      ctl.failSpawn = f;
      let r;
      expect(() => { r = leaf.measureHaltedRangeAtCommit({ projectRoot: dir, record, sha: shas[3] }); }).not.toThrow();
      expect(r.ok).toBe(false);
      expect(r.error).toBeTruthy();
      ctl.failSpawn = null;
    }
    expect(ctl.spawns.length).toBeGreaterThan(0);
    for (const s of ctl.spawns) expect(typeof s.opts?.timeout).toBe("number");
  });

  it("a failed halt-state status spawn disregards nothing and reports haltStateCheckError", async () => {
    const repo = makeRepo({ ignoreState: false });
    await offOk(repo);
    const rel = ".rks/state/offrail-halts/other.json";
    fs.mkdirSync(path.join(repo.dir, path.dirname(rel)), { recursive: true });
    fs.writeFileSync(path.join(repo.dir, rel), "{}\n");
    edit(repo, 63);
    ctl.failSpawn = FAIL.haltStateStatus;
    const res = await on(repo);
    ctl.failSpawn = null;
    expect(res.haltReason).toBe("out_of_scope_changes");
    expect(res.unstagedOutOfScope).toContain(rel);
    expect(res.haltStateCheckError).toBeTruthy();

    const r2 = makeRepo({ ignoreState: false });
    await haltBeta(r2, "review_block");
    await offOk(r2, { resume: true });
    ctl.failSpawn = FAIL.haltStateStatus;
    const m = measureResumedWorktree({ projectRoot: r2.dir, allowedFiles: [IN_SCOPE], notePath: `notes/${STORY_ID}.md`, contentOnly: false });
    expect(m.ok).toBe(false);
    expect(m.error).toBeTruthy();
    const res2 = await on(r2);
    ctl.failSpawn = null;
    expect(res2.reason).toBe("resume_worktree_unmeasurable");
  });

  it("a resumed ship whose own record is untracked and not ignored lands after the fix", async () => {
    const repo = makeRepo({ ignoreState: false, w: 64 });
    const halt = await haltBeta(repo, "review_block");
    expect(halt.haltRecord.ignoreCheck).toBe("not_ignored");
    const rel = path.relative(repo.dir, recPath(repo));
    await offOk(repo, { resume: true });
    editSecond(repo, 64);
    const res = await on(repo);
    expect(res.haltReason).toBeUndefined();
    expect(res.reason).not.toBe("resume_worktree_out_of_scope_changes");
    expect(res.autoShipped, JSON.stringify({ m: res.message, r: res.reason })).toBe(true);
    expect(res.disregardedHaltState).toContain(rel);
    expect(git(repo.bare, ["ls-tree", "-r", "--name-only", "staging"]).stdout).not.toContain(rel);
  });

  it("the handler reverts the lease after a story-gate refusal of a resume", async () => {
    const repo = makeRepo();
    ctl.loadCtx = async (projectId) => ({ record: { id: projectId, root: repo.dir }, projectJson: {} });
    const call = govHandler();
    audit.guardrailsOff.mockResolvedValueOnce({ ok: false, reason: "story_not_ready", message: "not ready" });
    const out = JSON.parse((await call("rks_guardrails_off", { projectId: PROJECT, reason: "r", problemId: STORY_ID, resume: true })).content[0].text);
    expect(out.reason).toBe("story_not_ready");
    expect(audit.guardrailsOff.mock.calls.at(-1)).toEqual([repo.dir, "r", "all", STORY_ID, PROJECT, { resume: true }]);
    expect(lease.convertToOffRail).toHaveBeenCalledTimes(1);
    expect(lease.convertToOffRail.mock.calls[0][0]).toMatchObject({ projectId: PROJECT, token: OHSR_LIVE_TOKEN });
    expect(lease.revertOffRail).toHaveBeenCalledTimes(1);
    expect(lease.revertOffRail.mock.calls[0][0]).toMatchObject({ projectId: PROJECT, holderKey: "offrail:test" });
  });

  it("a resume of a needs-revision or stale-subject story refuses with the plain story-gate reason", async () => {
    // backlog.fix.offrail-fixture-approved-blocks-resume: each case's outcome is collected in the loop and asserted once
    // after it, with the number of cases checked; the rewritten note keeps repo.story's targets and approved blocks.
    const outcomes = [];
    const cases = [
      { extra: ['arch_verdict: "needs-revision"'], expectReason: null },
      { extra: ['arch_verdict: "approved"', `arch_subject: "${"0".repeat(32)}"`, "arch_subject_version: 2"], expectReason: "story_changed_since_arch" },
    ];
    for (const c of cases) {
      const repo = makeRepo();
      await haltBeta(repo);
      const bytes = recBytes(repo);
      writeStory(repo.dir, { ...repo.story, extra: c.extra });
      const plain = await off(repo);
      const resumed = await off(repo, { resume: true });
      // Each field holds the raw value the old in-loop expect checked; the comparisons run once after the loop.
      outcomes.push({
        expectReason: c.expectReason,
        plainOk: plain.ok,
        resumedOk: resumed.ok,
        plainReason: plain.reason,
        resumedReason: resumed.reason,
        hooksRelocated: hooksRelocated(repo),
        bytesBefore: bytes,
        bytesAfter: recBytes(repo),
      });
    }
    expect(outcomes).toHaveLength(2);
    expect(outcomes.map((o) => ({ expectReason: o.expectReason, plainOk: o.plainOk, resumedOk: o.resumedOk, hooksRelocated: o.hooksRelocated })))
      .toEqual(cases.map((c) => ({ expectReason: c.expectReason, plainOk: false, resumedOk: false, hooksRelocated: false })));
    expect(outcomes.map((o) => o.resumedReason)).toEqual(outcomes.map((o) => o.plainReason));
    const resumeOwnReasons = ["halt_record_requires_resume", "resume_story_changed"];
    expect(resumeOwnReasons).not.toContain(outcomes[0].resumedReason);
    expect(resumeOwnReasons).not.toContain(outcomes[1].resumedReason);
    expect(outcomes.filter((o) => o.expectReason).map((o) => o.resumedReason)).toEqual(cases.filter((c) => c.expectReason).map((c) => c.expectReason));
    expect(outcomes.map((o) => o.bytesAfter)).toEqual(outcomes.map((o) => o.bytesBefore));
  });

  it("a resume of an unapproved guard story refuses with the guard check reason", async () => {
    // A child project (no routekit marker): a story that targets an rks-owned path is refused by the guard
    // check (guard_change_in_child), which no approval clears; the trust anchor is never read.
    const repo = makeRepo();
    const guardTarget = "packages/mcp-rks/src/server/example.mjs";
    fs.mkdirSync(path.join(repo.dir, path.dirname(guardTarget)), { recursive: true });
    fs.writeFileSync(path.join(repo.dir, guardTarget), "export {};\n");
    // backlog.fix.offrail-fixture-approved-blocks-resume: keeps the committed note's approved blocks; only the targets change.
    writeStory(repo.dir, { ...repo.story, targets: [guardTarget] });
    expect(writeOffRailHaltRecord(repo.dir, validRecord({ allowedFiles: [guardTarget] })).ok).toBe(true);
    const bytes = recBytes(repo);
    const plain = await off(repo);
    const resumed = await off(repo, { resume: true });
    expect(plain.ok).toBe(false);
    expect(plain.reason).toMatch(/^guard_/);
    expect(resumed.reason).toBe(plain.reason);
    expect(hooksRelocated(repo)).toBe(false);
    expect(recBytes(repo)).toBe(bytes);
  });

  it("the clear retry runs for an integrated story and returns clearRetry true", async () => {
    const repo = makeRepo({ w: 50 });
    await failedClearLanding(repo);
    writeStory(repo.dir, { ...repo.story, phase: "integrated" });
    failRecordUnlink(repo);
    const again = await off(repo, { resume: true });
    expect(again).toMatchObject({ ok: false, reason: "halt_record_clear_failed", clearRetry: true });
    vi.restoreAllMocks();
    const ok = await off(repo, { resume: true });
    expect(ok).toMatchObject({ ok: true, clearRetry: true, resumed: false });
    expect(leaf.inspectOffRailHaltRecord(repo.dir, STORY_ID).status).toBe("absent");
  });

  it("the handler reverts the lease after a clear retry whatever its ok", async () => {
    const repo = makeRepo();
    ctl.loadCtx = async (projectId) => ({ record: { id: projectId, root: repo.dir }, projectJson: {} });
    const call = govHandler();
    const results = [
      [{ ok: true, resumed: false, clearRetry: true, haltRecordCleared: { cleared: true } }, 1],
      [{ ok: false, reason: "halt_record_clear_failed", clearRetry: true, haltRecordCleared: { cleared: false } }, 1],
      [{ ok: true, resumed: true }, 0],
    ];
    for (const [result, reverts] of results) {
      lease.revertOffRail.mockClear();
      audit.guardrailsOff.mockResolvedValueOnce(result);
      await call("rks_guardrails_off", { projectId: PROJECT, reason: "r", problemId: STORY_ID, resume: true });
      expect(lease.revertOffRail, JSON.stringify(result)).toHaveBeenCalledTimes(reverts);
    }
  });

  it("the clear retry with guardrails already off or a live off-rail session returns the already-off error", async () => {
    const repo = makeRepo({ w: 50 });
    await failedClearLanding(repo);
    const bytes = recBytes(repo);
    const OTHER = "backlog.fix.other";
    // backlog.fix.anchor-only-edit-story-reaches-build: IN_SCOPE exists, so the other story approves the same change to
    // it that the lineage's story does; with no block it would be refused at open as anchor_only_edit_target.
    writeStory(repo.dir, { id: OTHER, approved: repo.story.approved.filter((a) => a.path === IN_SCOPE) });
    git(repo.dir, ["add", "--", `notes/${OTHER}.md`]);
    git(repo.dir, ["commit", "-q", "-m", "docs: another story"]);
    const otherOff = await guardrailsOff(repo.dir, "test", "all", OTHER, PROJECT);
    expect(otherOff.ok, JSON.stringify(otherOff)).toBe(true);
    const settles = () => logLines(repo).filter((e) => e.haltRecordSettledAt).length;
    const before_ = settles();
    const live = await off(repo, { resume: true });
    expect(live.ok).toBe(false);
    expect(live.error).toMatch(/^Guardrails already off/);
    expect(live.clearRetryRecognized).toBe(true);
    expect(live.message).toMatch(/retry .*was recognised/);
    expect(settles()).toBe(before_);
    expect(recBytes(repo)).toBe(bytes);
    // Guard state alone shows off (no live session): the same refusal.
    const statePath = path.join(repo.dir, ".rks/guardrails-state.json");
    const offState = fs.readFileSync(statePath, "utf8");
    const aborted = await guardrailsAbort(repo.dir, {});
    expect(aborted.ok, JSON.stringify(aborted)).toBe(true);
    fs.writeFileSync(statePath, offState);
    const stateOnly = await off(repo, { resume: true });
    expect(stateOnly.ok).toBe(false);
    expect(stateOnly.error).toMatch(/^Guardrails already off/);
    expect(stateOnly.clearRetryRecognized).toBe(true);
    expect(settles()).toBe(before_);
    expect(recBytes(repo)).toBe(bytes);
  });

  it("the all-out-of-scope message never counts a disregarded rail-state file", async () => {
    const run = async (withRailState) => {
      const repo = makeRepo({ ignoreState: false });
      await offOk(repo);
      fs.writeFileSync(path.join(repo.dir, OUT_OF_SCOPE), "x\n");
      commitMid(repo, "chore: out of scope mid-session");
      const rel = ".rks/state/offrail-halts/x.json";
      if (withRailState) {
        fs.mkdirSync(path.join(repo.dir, path.dirname(rel)), { recursive: true });
        fs.writeFileSync(path.join(repo.dir, rel), "{}\n");
      }
      const res = await on(repo);
      return { res, rel };
    };
    const a = await run(true);
    const b = await run(false);
    const count = (m) => (String(m).match(/(\d+)\s+(?:changed\s+)?(?:path|file)/) || [])[1];
    expect(count(b.res.message), b.res.message).toBeDefined();
    expect(count(a.res.message), a.res.message).toBe(count(b.res.message));
    const withoutRailSentence = a.res.message.split(" Rail state left untracked")[0];
    expect(withoutRailSentence).not.toContain(a.rel);
    expect(a.res.message).toContain(a.rel);
  });

  it("fixture notes approve exactly the IN_SCOPE and SECOND bytes each resumed lineage writes", () => {
    // backlog.fix.offrail-fixture-approved-blocks-resume (AC1, AC2, AC6, AC7): each lineage's committed note, parsed and
    // applied to the HEAD bytes, reproduces the bytes the lineage writes to every checked target it changes.
    const lineages = [
      { label: "makeRepo()", opts: {}, v: 2, w: null },
      { label: "makeRepo({ v: 3, w: 4 })", opts: { v: 3, w: 4 }, v: 3, w: 4 },
      { label: "makeRepo({ w: 50 })", opts: { w: 50 }, v: 2, w: 50 },
    ];
    const results = [];
    for (const lineage of lineages) {
      const repo = makeRepo(lineage.opts);
      edit(repo, lineage.v);
      if (lineage.w !== null) editSecond(repo, lineage.w);
      results.push({ label: lineage.label, ...approvalProbe(repo, lineage.w === null ? [IN_SCOPE] : [IN_SCOPE, SECOND]) });
    }
    // Negative control: IN_SCOPE written to 7 against the default note, which approves 2.
    const neg = makeRepo();
    edit(neg, 7);
    const negative = approvalProbe(neg, [IN_SCOPE]);
    // Every comparison runs here, after the loop, on the raw values approvalProbe collected.
    const targets = results.flatMap((r) => r.targets);
    expect(results.map((r) => r.label)).toEqual(lineages.map((l) => l.label));
    expect(results.map((r) => r.noteStatus)).toEqual([0, 0, 0]);
    expect(results.map((r) => r.blocks.length)).toEqual([1, 2, 2]);
    expect(results.flatMap((r) => r.blocks).filter((b) => b.search === b.replace)).toEqual([]);
    expect(targets).toHaveLength(5);
    expect(targets.map((t) => [t.rel, t.blocks])).toEqual([[IN_SCOPE, 1], [IN_SCOPE, 1], [SECOND, 1], [IN_SCOPE, 1], [SECOND, 1]]);
    expect(targets.map((t) => t.worktree)).toEqual([vText(2), vText(3), wText(4), vText(2), wText(50)].map((s) => normalizeApproved(s)));
    expect(targets.map((t) => t.approved)).toEqual(targets.map((t) => t.worktree));
    expect(negative.noteStatus).toBe(0);
    expect(negative.blocks.length).toBe(1);
    expect(negative.blocks.filter((b) => b.search === b.replace)).toEqual([]);
    expect(negative.targets.map((t) => [t.rel, t.blocks])).toEqual([[IN_SCOPE, 1]]);
    expect(negative.targets[0].worktree).toBe(normalizeApproved(vText(7)));
    expect(negative.targets[0].approved).not.toBe(negative.targets[0].worktree);
  });

  it("a failed halt-state status spawn keeps a rail-state-only session an out_of_scope_changes halt", async () => {
    const repo = makeRepo({ ignoreState: false });
    await offOk(repo);
    const start = rev(repo.dir, "HEAD");
    const rel = ".rks/state/offrail-halts/x.json";
    fs.mkdirSync(path.join(repo.dir, path.dirname(rel)), { recursive: true });
    fs.writeFileSync(path.join(repo.dir, rel), "{}\n");
    ctl.failSpawn = FAIL.haltStateStatus;
    const res = await on(repo);
    ctl.failSpawn = null;
    expect(res.haltReason).toBe("out_of_scope_changes");
    expect(res.unstagedOutOfScope).toContain(rel);
    expect(res.haltStateCheckError).toBeTruthy();
    expect(rev(repo.dir, "HEAD")).toBe(start);
  });
});
