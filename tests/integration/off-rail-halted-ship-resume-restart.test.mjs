import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { approvedEditBlocks, applyApprovedEdits, normalizeApproved } from "../helpers/approved-edit-block.mjs";
import { extractExplicitEdits } from "../../packages/mcp-rks/src/llm/reviewer.mjs";

// backlog.feat.off-rail-halted-ship-resume: restart simulations (vi.resetModules + a fresh import of
// guardrails-audit.mjs, emptying the in-process resume-marker registry). Moved out of tests/unit/ by
// ARCH ruling 2(a); no // timeout-opt-out: exemption is used. Self-contained: no environment variable,
// no prebuilt state; every repository is a fixture under os.tmpdir() with a bare origin there.

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

const ctl = vi.hoisted(() => ({ review: null }));
vi.mock("../../packages/mcp-rks/src/server/review.mjs", async (importOriginal) => {
  const real = await importOriginal();
  return { ...real, runReview: async (...a) => ctl.review(...a) };
});
vi.mock("../../packages/mcp-rks/src/exec/full-suite-gate.mjs", async (importOriginal) => {
  const real = await importOriginal();
  return { ...real, runFullSuiteGate: () => ({ ran: false, blocked: false, reason: "not_configured" }) };
});

const AUDIT = "../../packages/mcp-rks/src/server/guardrails-audit.mjs";
const LEAF = "../../packages/mcp-rks/src/shared/offrail-halt-record.mjs";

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
const editSecond = (repo, w) => fs.writeFileSync(path.join(repo.dir, SECOND), `export const w = ${w};\n`);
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
const PASS = () => ({ verdict: "pass", findings: [] });
const BLOCK = () => ({ verdict: "block", findings: [{ severity: "block", category: "security", file: IN_SCOPE, message: "m", suggestion: "s" }] });

const tmpDirs = [];
function makeRepo({ w = null } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rks-halt-restart-"));
  const bare = fs.mkdtempSync(path.join(os.tmpdir(), "rks-halt-restart-origin-"));
  tmpDirs.push(dir, bare);
  git(bare, ["init", "--bare", "-q"]);
  for (const d of ["notes", ".rks", "packages/app/src", ".routekit/hooks/write", ".routekit/hooks/read"]) fs.mkdirSync(path.join(dir, d), { recursive: true });
  fs.writeFileSync(path.join(dir, ".gitignore"), ".rks/\n.routekit/hooks.bak/\n");
  fs.writeFileSync(path.join(dir, ".routekit/hooks/write/w.mjs"), "export default {};\n");
  fs.writeFileSync(path.join(dir, ".routekit/hooks/read/r.mjs"), "export default {};\n");
  fs.writeFileSync(path.join(dir, ".routekit/hooks-manifest.json"), JSON.stringify({ hooks: [{ name: "w", tier: "write" }, { name: "r", tier: "read" }] }, null, 2));
  fs.writeFileSync(path.join(dir, IN_SCOPE), "export const v = 1;\n");
  if (w !== null) fs.writeFileSync(path.join(dir, SECOND), "export const w = 1;\n");
  // backlog.fix.offrail-fixture-approved-blocks-resume: committed in the baseline, before any guardrailsOff records
  // headCommit. Every lineage built here writes IN_SCOPE v = 2 at each ship that reaches the off-rail approved-block
  // check, and a lineage that resumes and changes more writes SECOND w; the note approves exactly those bytes.
  const targets = w === null ? [IN_SCOPE] : [IN_SCOPE, SECOND];
  fs.writeFileSync(path.join(dir, "notes", `${STORY_ID}.md`), ["---", `id: "${STORY_ID}"`, 'phase: "arch-approved"', "targetFiles:",
    ...targets.flatMap((t) => [`  - path: "${t}"`, '    op: "edit"']), "---", "", "## Problem", "",
    approvedEditBlocks([
      { path: IN_SCOPE, base: "export const v = 1;\n", written: "export const v = 2;\n" },
      ...(w === null ? [] : [{ path: SECOND, base: "export const w = 1;\n", written: `export const w = ${w};\n` }]),
    ])].join("\n"));
  fs.writeFileSync(path.join(dir, ".rks/review-policy.yaml"), BLOCKING);
  git(dir, ["init", "-q"]);
  git(dir, ["config", "user.email", "test@test.com"]);
  git(dir, ["config", "user.name", "test"]);
  git(dir, ["checkout", "-q", "-b", "staging"]);
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "-m", "chore: baseline"]);
  git(dir, ["remote", "add", "origin", bare]);
  git(dir, ["push", "-q", "-u", "origin", "staging"]);
  return { dir, bare };
}

const edit = (repo, v) => fs.writeFileSync(path.join(repo.dir, IN_SCOPE), `export const v = ${v};\n`);
const logPath = (repo) => path.join(repo.dir, ".rks/guardrails-off-sessions.jsonl");
const logLines = (repo) => fs.readFileSync(logPath(repo), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
const hooksRelocated = (repo) => fs.existsSync(path.join(repo.dir, ".routekit/hooks.bak"));
const freshAudit = async () => { vi.resetModules(); return import(AUDIT); };

async function haltThenResume(audit, repo) {
  expect((await audit.guardrailsOff(repo.dir, "test", "all", STORY_ID, PROJECT)).ok).toBe(true);
  edit(repo, 2);
  ctl.review = BLOCK;
  const halt = await audit.guardrailsOn(repo.dir, {}, PROJECT);
  expect(halt.haltReason).toBe("review_block");
  ctl.review = PASS;
  const r = await audit.guardrailsOff(repo.dir, "test", "all", STORY_ID, PROJECT, { resume: true });
  expect(r.ok, JSON.stringify(r)).toBe(true);
  return halt;
}

// File-level temp HOME: every row of every describe runs with HOME and XDG_CONFIG_HOME inside a fresh temp dir,
// and GIT_CONFIG_GLOBAL unset so git's global config resolves inside it. Restored and removed after each row.
let fileHome = null;
let savedFileEnv = null;
beforeEach(() => {
  savedFileEnv = { HOME: process.env.HOME, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL, USERPROFILE: process.env.USERPROFILE };
  fileHome = fs.mkdtempSync(path.join(os.tmpdir(), "rks-ohsr-restart-home-"));
  const xdg = path.join(fileHome, ".config");
  fs.mkdirSync(xdg);
  process.env.HOME = fileHome;
  // backlog.fix.offrail-fixture-approved-blocks-resume: USERPROFILE is the temp HOME too, so a process the code under
  // test spawns with the inherited environment never sees the real profile directory. The afterEach restores it.
  process.env.USERPROFILE = fileHome;
  process.env.XDG_CONFIG_HOME = xdg;
  delete process.env.GIT_CONFIG_GLOBAL;
  ctl.review = PASS;
});
afterEach(() => {
  vi.restoreAllMocks();
  while (tmpDirs.length) { const d = tmpDirs.pop(); try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* best-effort */ } }
  for (const [key, value] of Object.entries(savedFileEnv || {})) setEnvVar(key, value);
  savedFileEnv = null;
  if (fileHome) { try { fs.rmSync(fileHome, { recursive: true, force: true }); } catch { /* best-effort */ } }
  fileHome = null;
});

describe("generated-file render gate after a restart", () => {
  // backlog.fix.offrail-admits-rendered-cursor-hooks-json (AC18). HOME is a temp dir for every spawn this row
  // makes or causes.
  const SETTINGS_REL = ".claude/settings.json";
  const HOOKS_REL = ".cursor/hooks.json";
  const GENERATOR_REL = "scripts/sync-cursor-hooks.mjs";
  const REPO_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..", "..");
  const group = (matcher, command) => ({ matcher, hooks: [{ type: "command", command }] });
  const BASE_SETTINGS = { hooks: { PreToolUse: [group("Edit|Write", "node .routekit/hooks/write/w.mjs")], PostToolUse: [] } };
  const NEW_SETTINGS = {
    hooks: { PreToolUse: [group("Edit|Write", "node .routekit/hooks/write/w.mjs")], PostToolUse: [group("Read|Grep|Glob", "node .routekit/hooks/read/r.mjs")] },
  };
  const settingsText = (s) => JSON.stringify(s, null, 2) + "\n";

  let savedHome;
  let restoreGuard = null;
  beforeEach(() => {
    savedHome = process.env.HOME;
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "rks-render-restart-home-"));
    tmpDirs.push(home);
    process.env.HOME = home;
    process.env.USERPROFILE = home;
  });
  afterEach(() => {
    if (restoreGuard) restoreGuard();
    restoreGuard = null;
    if (savedHome === undefined) delete process.env.HOME; else process.env.HOME = savedHome;
  });

  async function trueRender(settings, seed) {
    const { renderShellCursorHooks } = await import("../../scripts/sync-cursor-hooks.mjs");
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "rks-render-restart-render-"));
    tmpDirs.push(root);
    fs.mkdirSync(path.join(root, ".claude"), { recursive: true });
    fs.writeFileSync(path.join(root, SETTINGS_REL), settingsText(settings));
    const r = renderShellCursorHooks({ repoRoot: root, seed });
    expect(r.status).toBe("rendered");
    return r.bytes;
  }

  /** The fixture story scopes IN_SCOPE, the settings and the generated file; the guard check clears it. */
  // backlog.fix.offrail-fixture-approved-blocks-resume: its note approves IN_SCOPE v = 2, NEW_SETTINGS and one hooks
  // byte sequence computed from the base render it commits: the true render seeded from it, or (flip) that render
  // with flipOneByte's byte flipped. A resumed lineage keeps one headCommit, so each target gets one value.
  async function genRepo({ flip = false } = {}) {
    const repo = makeRepo();
    fs.mkdirSync(path.join(repo.dir, ".claude"), { recursive: true });
    fs.writeFileSync(path.join(repo.dir, SETTINGS_REL), settingsText(BASE_SETTINGS));
    fs.mkdirSync(path.join(repo.dir, "scripts"), { recursive: true });
    fs.copyFileSync(path.join(REPO_ROOT, GENERATOR_REL), path.join(repo.dir, GENERATOR_REL));
    fs.mkdirSync(path.join(repo.dir, ".cursor"), { recursive: true });
    const baseHooks = await trueRender(BASE_SETTINGS, null);
    fs.writeFileSync(path.join(repo.dir, HOOKS_REL), baseHooks);
    const plain = await trueRender(NEW_SETTINGS, baseHooks);
    const hooksWritten = flip ? flippedBytes(plain) : plain;
    fs.writeFileSync(path.join(repo.dir, "notes", `${STORY_ID}.md`), [
      "---", `id: "${STORY_ID}"`, 'phase: "arch-approved"', "targetFiles:",
      ...[IN_SCOPE, SETTINGS_REL, HOOKS_REL].flatMap((t) => [`  - path: "${t}"`, '    op: "edit"']), "---", "", "## Problem", "",
      approvedEditBlocks([
        { path: IN_SCOPE, base: "export const v = 1;\n", written: "export const v = 2;\n" },
        { path: SETTINGS_REL, base: settingsText(BASE_SETTINGS), written: settingsText(NEW_SETTINGS) },
        { path: HOOKS_REL, base: Buffer.from(baseHooks).toString("utf8"), written: Buffer.from(hooksWritten).toString("utf8") },
      ]),
    ].join("\n"));
    git(repo.dir, ["add", "-A"]);
    git(repo.dir, ["commit", "-q", "-m", "chore: generated hooks baseline"]);
    git(repo.dir, ["push", "-q", "origin", "staging"]);
    return repo;
  }

  /** A fresh module graph whose guard check clears the fixture story; the real check everywhere else. */
  async function freshAuditGuardCleared() {
    vi.resetModules();
    vi.doMock("../../packages/mcp-rks/src/shared/guard-review-store.mjs", async (importOriginal) => {
      const real = await importOriginal();
      return { ...real, checkGuardClearance: () => ({ clear: true, reason: "no_guard_files", files: [], projectKind: "child" }) };
    });
    restoreGuard = () => {
      vi.doUnmock("../../packages/mcp-rks/src/shared/guard-review-store.mjs");
      vi.resetModules();
    };
    return import(AUDIT);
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

  /** IN_SCOPE at the first ship, review_block halt, resume; the module reloads after the resume; the settings and the render (one byte flipped when flip) are written after it. */
  async function haltResumeRestart(flip) {
    let audit = await freshAuditGuardCleared();
    const repo = await genRepo({ flip });
    const start = Buffer.from(git(repo.dir, ["show", `HEAD:${HOOKS_REL}`]).stdout, "utf8");
    expect((await audit.guardrailsOff(repo.dir, "test", "all", STORY_ID, PROJECT)).ok).toBe(true);
    // backlog.fix.offrail-fixture-approved-blocks-resume: the first ship changes only IN_SCOPE (approved v = 2). The
    // settings and the render are written once, after the resume, so this lineage's one note approves those bytes.
    edit(repo, 2);
    ctl.review = BLOCK;
    const halt = await audit.guardrailsOn(repo.dir, {}, PROJECT);
    expect(halt.haltReason).toBe("review_block");
    ctl.review = PASS;
    const r = await audit.guardrailsOff(repo.dir, "test", "all", STORY_ID, PROJECT, { resume: true });
    expect(r.ok, JSON.stringify(r)).toBe(true);
    const recPath = path.join(repo.dir, ".rks/state/offrail-halts", `${STORY_ID}.json`);
    const bytes = fs.readFileSync(recPath, "utf8");
    audit = await freshAuditGuardCleared();
    const tip = rev(repo.bare, "staging");
    // After the restart the in-process resume marker is gone, so a direct ship is refused before any gate
    // (this file's first row); the governed route is abort, then a new resume, then the ship.
    const direct = await audit.guardrailsOn(repo.dir, {}, PROJECT);
    expect(direct.reason).toBe("resume_marker_unverified");
    const a = await audit.guardrailsAbort(repo.dir, {});
    expect(a.ok, JSON.stringify(a)).toBe(true);
    const again = await audit.guardrailsOff(repo.dir, "test", "all", STORY_ID, PROJECT, { resume: true });
    expect(again.ok, JSON.stringify(again)).toBe(true);
    // A real change either way, so the resumed ship passes resume_unchanged_after_review_halt and reaches the gate:
    // NEW_SETTINGS and its true render seeded from the session start bytes, one byte flipped when flip. The note
    // approves exactly these bytes, so the approved-block check passes and the render gate decides.
    fs.writeFileSync(path.join(repo.dir, SETTINGS_REL), settingsText(NEW_SETTINGS));
    fs.writeFileSync(path.join(repo.dir, HOOKS_REL), await trueRender(NEW_SETTINGS, start));
    if (flip) flipOneByte(repo);
    const res = await audit.guardrailsOn(repo.dir, {}, PROJECT);
    return { res, repo, recPath, bytes, tip };
  }

  it("fixture notes approve exactly the bytes each restart lineage writes", async () => {
    // backlog.fix.offrail-fixture-approved-blocks-resume (AC1, AC2, AC3, AC7): after each lineage's own writes, its
    // committed note, parsed and applied to the HEAD bytes, reproduces the worktree bytes of every changed checked target.
    const results = [];
    for (const w of [null, 3]) {
      const repo = w === null ? makeRepo() : makeRepo({ w });
      edit(repo, 2);
      if (w !== null) editSecond(repo, w);
      results.push({ lineage: w === null ? "makeRepo()" : "makeRepo({ w: 3 })", ...approvalProbe(repo, w === null ? [IN_SCOPE] : [IN_SCOPE, SECOND]) });
    }
    const genChanged = [IN_SCOPE, SETTINGS_REL, HOOKS_REL];
    for (const flip of [false, true]) {
      const repo = await genRepo({ flip });
      const start = Buffer.from(git(repo.dir, ["show", `HEAD:${HOOKS_REL}`]).stdout, "utf8");
      edit(repo, 2);
      fs.writeFileSync(path.join(repo.dir, SETTINGS_REL), settingsText(NEW_SETTINGS));
      fs.writeFileSync(path.join(repo.dir, HOOKS_REL), await trueRender(NEW_SETTINGS, start));
      if (flip) flipOneByte(repo);
      results.push({ lineage: `genRepo({ flip: ${flip} })`, ...approvalProbe(repo, genChanged) });
    }
    // Negative control: IN_SCOPE written to 7 against the default makeRepo note, which approves 2.
    const neg = makeRepo();
    edit(neg, 7);
    const negative = approvalProbe(neg, [IN_SCOPE]);
    // Every comparison runs here, after the loops, on the raw values approvalProbe collected.
    const targets = results.flatMap((r) => r.targets);
    expect(results.map((r) => r.lineage)).toEqual(["makeRepo()", "makeRepo({ w: 3 })", "genRepo({ flip: false })", "genRepo({ flip: true })"]);
    expect(results.map((r) => r.noteStatus)).toEqual([0, 0, 0, 0]);
    expect(results.map((r) => r.blocks.length)).toEqual([1, 2, 3, 3]);
    expect(results.flatMap((r) => r.blocks).filter((b) => b.search === b.replace)).toEqual([]);
    expect(targets).toHaveLength(9);
    expect(targets.map((t) => [t.rel, t.blocks])).toEqual([[IN_SCOPE, 1], [IN_SCOPE, 1], [SECOND, 1], ...genChanged.map((rel) => [rel, 1]), ...genChanged.map((rel) => [rel, 1])]);
    expect(targets.slice(0, 3).map((t) => t.worktree)).toEqual(["export const v = 2;\n", "export const v = 2;\n", "export const w = 3;\n"].map((s) => normalizeApproved(s)));
    expect(targets.map((t) => t.approved)).toEqual(targets.map((t) => t.worktree));
    expect(negative.noteStatus).toBe(0);
    expect(negative.blocks.length).toBe(1);
    expect(negative.blocks.filter((b) => b.search === b.replace)).toEqual([]);
    expect(negative.targets.map((t) => [t.rel, t.blocks])).toEqual([[IN_SCOPE, 1]]);
    expect(negative.targets[0].worktree).toBe(normalizeApproved("export const v = 7;\n"));
    expect(negative.targets[0].approved).not.toBe(negative.targets[0].worktree);
  });

  it("AC18 a resumed ship after a module reload re-runs the gate and keeps its record", async () => {
    const { res, repo, recPath, bytes, tip } = await haltResumeRestart(true);
    expect({ h: res.haltReason, a: res.autoShipped, ok: res.ok }).toEqual({ h: "generated_file_not_rendered", a: false, ok: true });
    expect(rev(repo.bare, "staging")).toBe(tip);
    expect(fs.readFileSync(recPath, "utf8")).toBe(bytes);
    // Positive control: the same flow with the true render left in place.
    const control = await haltResumeRestart(false);
    expect(control.res.ok, JSON.stringify({ r: control.res.reason, m: control.res.message })).toBe(true);
    expect(control.res.haltReason).not.toBe("generated_file_not_rendered");
    // backlog.fix.offrail-fixture-approved-blocks-resume (AC3): ok true and a haltReason other than the render gate's
    // are also met by an approved-block halt (approved_block_divergence or approved_block_source_unavailable), which
    // runs before the render gate, and by any other early halt or refusal that keeps ok true. This file has no render
    // mock, so the control also asserts that the ship landed: autoShipped is set true only on a landing path, and every
    // gate, the render gate included, precedes it.
    expect(String(control.res.haltReason ?? "")).not.toMatch(/^approved_block_/);
    expect(control.res.autoShipped, JSON.stringify({ h: control.res.haltReason, r: control.res.reason, m: control.res.message })).toBe(true);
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
      process.env.USERPROFILE = path.join(os.tmpdir(), "rks-ohsr-restart-inherited-profile");
      process.env.XDG_CONFIG_HOME = path.join(os.tmpdir(), "rks-ohsr-restart-inherited-config");
      helperEnv = gitEnv();
    } finally {
      for (const [key, value] of Object.entries(inherited)) setEnvVar(key, value);
    }
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rks-ohsr-restart-guard-"));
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

  it("a forged, removed or unregistered marker refuses with resume_marker_unverified and leaves the session open", async () => {
    // Unregistered: the module re-imported fresh after the resume (a server restart).
    let audit = await import(AUDIT);
    const repo = makeRepo();
    await haltThenResume(audit, repo);
    const recPath = path.join(repo.dir, ".rks/state/offrail-halts", `${STORY_ID}.json`);
    const bytes = fs.readFileSync(recPath, "utf8");
    audit = await freshAudit();
    ctl.review = vi.fn(PASS);
    const res = await audit.guardrailsOn(repo.dir, {}, PROJECT);
    expect(res).toMatchObject({ ok: false, reason: "resume_marker_unverified" });
    expect(ctl.review).not.toHaveBeenCalled();
    expect(hooksRelocated(repo)).toBe(true);
    expect(fs.readFileSync(recPath, "utf8")).toBe(bytes);
    expect(fs.existsSync(path.join(repo.dir, ".rks/active-scope.json"))).toBe(true);
    expect(audit.getResumedOffRailSession(repo.dir)).toBeNull();

    // Forged: a resumedHalt appended by hand to a plain session's start entry.
    const repo2 = makeRepo();
    audit = await freshAudit();
    expect((await audit.guardrailsOff(repo2.dir, "test", "all", STORY_ID, PROJECT)).ok).toBe(true);
    const lines = logLines(repo2);
    const start = lines.findLast((e) => e.startedAt);
    start.resumedHalt = { problemId: STORY_ID, commitId: "a".repeat(40), haltedAt: "gate_beta" };
    fs.writeFileSync(logPath(repo2), lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
    expect((await audit.guardrailsOn(repo2.dir, {}, PROJECT)).reason).toBe("resume_marker_unverified");
    expect(hooksRelocated(repo2)).toBe(true);
  });

  it("after a restart an abort and a new resume restore a verified session without a terminal", async () => {
    let audit = await import(AUDIT);
    const repo = makeRepo();
    const halt = await haltThenResume(audit, repo);
    const recPath = path.join(repo.dir, ".rks/state/offrail-halts", `${STORY_ID}.json`);
    const bytes = fs.readFileSync(recPath, "utf8");
    const tip = rev(repo.dir, `refs/heads/${halt.recoveryBranch}`);
    audit = await freshAudit();
    const a = await audit.guardrailsAbort(repo.dir, {});
    expect(a.ok, JSON.stringify(a)).toBe(true);
    expect(hooksRelocated(repo)).toBe(false);
    expect(fs.readFileSync(recPath, "utf8")).toBe(bytes);
    expect(rev(repo.dir, `refs/heads/${halt.recoveryBranch}`)).toBe(tip);
    const r = await audit.guardrailsOff(repo.dir, "test", "all", STORY_ID, PROJECT, { resume: true });
    expect(r.ok, JSON.stringify(r)).toBe(true);
    expect(audit.getResumedOffRailSession(repo.dir)).toMatchObject({ problemId: STORY_ID, supersededHalt: null });
  });

  it("an unverified marker is refused before an out-of-scope worktree path", async () => {
    let audit = await import(AUDIT);
    const repo = makeRepo();
    await haltThenResume(audit, repo);
    fs.writeFileSync(path.join(repo.dir, OUT_OF_SCOPE), "x\n");
    audit = await freshAudit();
    expect((await audit.guardrailsOn(repo.dir, {}, PROJECT)).reason).toBe("resume_marker_unverified");
  });

  it("getOffRailHaltClearRetryEntry returns the rail's own failed-clear entry, also after a restart", async () => {
    let audit = await import(AUDIT);
    const repo = makeRepo({ w: 3 });
    await haltThenResume(audit, repo);
    const sessionId = audit.getResumedOffRailSession(repo.dir).sessionId;
    const recPath = path.join(repo.dir, ".rks/state/offrail-halts", `${STORY_ID}.json`);
    const realUnlink = fs.unlinkSync;
    vi.spyOn(fs, "unlinkSync").mockImplementation((p, ...rest) => {
      if (String(p) === recPath) throw Object.assign(new Error("EPERM: simulated"), { code: "EPERM" });
      return realUnlink(p, ...rest);
    });
    vi.spyOn(console, "warn").mockImplementation(() => {});
    // backlog.fix.offrail-fixture-approved-blocks-resume: the halted lineage already wrote IN_SCOPE v = 2, so this
    // resumed ship's change goes to SECOND, which makeRepo({ w: 3 }) approves.
    editSecond(repo, 3);
    const res = await audit.guardrailsOn(repo.dir, {}, PROJECT);
    expect(res.autoShipped, JSON.stringify({ m: res.message, r: res.reason })).toBe(true);
    expect(res.haltRecordCleared).toMatchObject({ cleared: false, kept: false });
    vi.restoreAllMocks();
    const leafFresh = await (async () => { vi.resetModules(); return import(LEAF); })();
    const entry = leafFresh.getOffRailHaltClearRetryEntry({ projectRoot: repo.dir, problemId: STORY_ID });
    expect(entry).toMatchObject({ sessionId, problemId: STORY_ID });
    expect(entry.haltRecordCleared).toMatchObject({ cleared: false, kept: false });
    audit = await freshAudit();
    const retry = await audit.guardrailsOff(repo.dir, "test", "all", STORY_ID, PROJECT, { resume: true });
    expect(retry).toMatchObject({ ok: true, resumed: false, clearRetry: true });
    expect(retry.haltRecordCleared.cleared).toBe(true);
    expect(hooksRelocated(repo)).toBe(false);
  });
});
