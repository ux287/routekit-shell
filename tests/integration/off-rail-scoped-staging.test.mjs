/**
 * Tests for backlog.fix.offrail-ship-scoped-staging — behavioral.
 *
 * The off-rail auto-ship staged with a bare `git add -A`, so every dirty and
 * untracked path in the worktree entered the story commit whether or not the
 * session touched it — including files that were untracked BEFORE the session
 * started. `scope_reconcile` only noticed afterwards, on a commit that already
 * existed: on commit f8ff97b1 it returned ok:false, named the path, and the merge
 * landed anyway.
 *
 * The fix is prevention at staging: stage the session's own write scope plus an
 * explicit session-artifact allowlist, leave everything else in the worktree, and
 * enumerate every path left behind on the response and in the session log.
 *
 * TWO PROPERTIES CARRY THIS SUITE, and they pull in opposite directions:
 *   - out-of-scope paths must not reach the commit; and
 *   - out-of-scope paths must not be LOST. The invariant this story replaced
 *     defended `git add -A` as a work-preservation guarantee. It is asserted here
 *     directly instead — the file is read back off disk after the merge and the
 *     branch delete, because `git checkout` carries uncommitted changes across a
 *     switch and `git branch -D` does not touch the worktree at all.
 *
 * The all-changes-out-of-scope case is the hazard this story CREATES: scoped
 * staging can now leave the index empty for a session that has uncommitted work,
 * which the empty-index branch was written to read as "already committed". Both
 * of its exits are covered below in both aheadCount shapes.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawnSync } from "node:child_process";
import { approvedEditBlocks, approvedCreateBlocks, applyApprovedEdits, normalizeApproved } from "../helpers/approved-edit-block.mjs";
import { extractExplicitEdits } from "../../packages/mcp-rks/src/llm/reviewer.mjs";
import { extractCreateFileBlocks } from "../../packages/mcp-rks/src/server/planner-utils.mjs";

// Each case drives a real git repo through guardrailsOff → guardrailsOn,
// including branch creation, merge and push to a bare origin. That runs well past
// vitest's 5s default, so raise it for this file rather than letting a
// slow-but-passing test read as a failure.
vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

import {
  guardrailsOff,
  guardrailsOn,
  guardrailsAbort,
  buildShipScope,
} from "../../packages/mcp-rks/src/server/guardrails-audit.mjs";
// backlog.fix.guardrails-off-handler-requires-session: the off-rail ownership rows hold the project lease
// off-rail for a token with convertToOffRail, the conversion the rks_guardrails_off handler makes.
import * as lease from "../../packages/mcp-rks/src/shared/project-lease.mjs";
import { normalizeTargetFiles } from "../../packages/mcp-rks/src/shared/normalize-target-files.mjs";
import { createSession, endSession } from "../../packages/mcp-rks/src/shared/governor-token.mjs";

// backlog.fix.offrail-scope-drift-check-pinned-by-tests: guardrails-audit.mjs binds normalizeTargetFiles
// as an ES-module named import, which vi.spyOn cannot reach. This file-level mock passes every call
// through to the real function; only the drift-refusal test overrides it, and restores it in finally.
vi.mock("../../packages/mcp-rks/src/shared/normalize-target-files.mjs", async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, normalizeTargetFiles: vi.fn(actual.normalizeTargetFiles) };
});

// backlog.fix.offrail-admits-rendered-cursor-hooks-json: the render gate's spy and seams. Both mocks pass
// every call through to the real function unless a render-gate row sets ctlRender.
// - render: a stable vi.fn the mocked export delegates to, so its call count survives a module reload.
// - importFail: when true at the moment the module is loaded, the mocked module refuses to load.
// - guardClear: when true, checkGuardClearance clears the fixture story (its .claude/.cursor targets are
//   rks-owned in a child fixture, which rks_guardrails_off would otherwise refuse before any gate here).
const ctlRender = vi.hoisted(() => ({ render: vi.fn(), importFail: false, guardClear: false }));
const renderMockFactory = vi.hoisted(() => async (importOriginal) => {
  if (ctlRender.importFail) throw new Error("simulated renderer import failure");
  const actual = await importOriginal();
  ctlRender.render.mockImplementation(actual.renderShellCursorHooks);
  return { ...actual, renderShellCursorHooks: (...a) => ctlRender.render(...a) };
});
vi.mock("../../scripts/sync-cursor-hooks.mjs", renderMockFactory);
// backlog.fix.guardrails-off-handler-requires-session (AC7, AC8: checkLease throws): guardrails-audit.mjs imports
// checkLease from project-lease.mjs as a named ES import, which vi.spyOn cannot reach. This file-level mock passes every
// call to the real checkLease unless a test sets leaseCtl.throwCheckLease, which makes the call throw. A test that sets
// it resets it in a finally block. Every other export is the real module's.
const leaseCtl = vi.hoisted(() => ({ throwCheckLease: false }));
vi.mock("../../packages/mcp-rks/src/shared/project-lease.mjs", async (importOriginal) => {
  const real = await importOriginal();
  return {
    ...real,
    checkLease: (...args) => {
      if (leaseCtl.throwCheckLease) throw new Error("checkLease unavailable (test: leaseCtl.throwCheckLease)");
      return real.checkLease(...args);
    },
  };
});
vi.mock("../../packages/mcp-rks/src/shared/guard-review-store.mjs", async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    checkGuardClearance: (...a) => (ctlRender.guardClear ? { clear: true, reason: "no_guard_files", files: [], projectKind: "child" } : actual.checkGuardClearance(...a)),
  };
});

// backlog.fix.offrail-render-gate-tests-temp-home-and-exact-cause: every row runs under a file-level temp HOME
// (see the file-level beforeEach below), and the git helper builds its env from process.env at spawn time. The
// HOME captured at module load is used only for the fail-closed check: the helper refuses, without spawning,
// when HOME is unset or is still that module-load HOME.
const MODULE_LOAD_HOME = process.env.HOME;
// backlog.fix.offrail-scoped-staging-spawn-env-isolation: USERPROFILE as it was at module load (undefined when unset).
// The file-wide temp HOME row compares the value the file-level beforeEach saved against it.
const MODULE_LOAD_USERPROFILE = process.env.USERPROFILE;
const GIT_IDENTITY = {
  GIT_AUTHOR_NAME: "test",
  GIT_AUTHOR_EMAIL: "test@test.com",
  GIT_COMMITTER_NAME: "test",
  GIT_COMMITTER_EMAIL: "test@test.com",
};
function gitEnv() {
  const home = process.env.HOME;
  if (!home || home === MODULE_LOAD_HOME) {
    throw new Error(`git helper refused to spawn: HOME is ${home ? "the module-load HOME" : "unset"}; every row must run under the file-level temp HOME`);
  }
  // backlog.fix.offrail-scoped-staging-spawn-env-isolation: USERPROFILE and XDG_CONFIG_HOME are set after the
  // process.env spread, from the temp HOME this helper has just checked, so an inherited value of either never reaches
  // a helper spawn. HOME is written too, but it restates the value the spread already supplied (home is read from
  // process.env.HOME above).
  return { ...process.env, ...GIT_IDENTITY, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: path.join(home, ".config") };
}

/** Every subprocess spawn in this file carries an explicit timeout. */
function git(cwd, args) {
  return spawnSync("git", args, { cwd, encoding: "utf8", timeout: 120_000, env: gitEnv() });
}

const isUnder = (parent, child) => {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
};
const setEnvVar = (key, value) => { if (value === undefined) delete process.env[key]; else process.env[key] = value; };

// File-level temp HOME: every row of every describe runs with HOME and XDG_CONFIG_HOME inside a fresh temp dir,
// and GIT_CONFIG_GLOBAL unset so git's global config resolves inside it. Restored and removed after each row.
let fileHome = null;
let savedFileEnv = null;
beforeEach(() => {
  savedFileEnv = { HOME: process.env.HOME, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL, USERPROFILE: process.env.USERPROFILE };
  fileHome = fs.mkdtempSync(path.join(os.tmpdir(), "rks-scoped-staging-home-"));
  const xdg = path.join(fileHome, ".config");
  fs.mkdirSync(xdg);
  process.env.HOME = fileHome;
  // backlog.fix.offrail-scoped-staging-spawn-env-isolation: USERPROFILE is the temp HOME too, so a process the code
  // under test spawns with the inherited environment gets the temp HOME as USERPROFILE, not an inherited value.
  // savedFileEnv holds USERPROFILE, so the afterEach loop restores it.
  process.env.USERPROFILE = fileHome;
  process.env.XDG_CONFIG_HOME = xdg;
  delete process.env.GIT_CONFIG_GLOBAL;
});
afterEach(() => {
  for (const [key, value] of Object.entries(savedFileEnv || {})) setEnvVar(key, value);
  savedFileEnv = null;
  if (fileHome) { try { fs.rmSync(fileHome, { recursive: true, force: true }); } catch { /* best-effort */ } }
  fileHome = null;
});

const STORY_ID = "backlog.fix.fixture";
// backlog.feat.guard-change-refused-before-build: the fixture target moved off packages/mcp-rks/, which is
// rks-owned in a child fixture (AC43, guard_change_in_child), to a path in neither guard list.
const IN_SCOPE = "packages/app/src/example.mjs";
// backlog.fix.offrail-fixture-approved-blocks-scoped-staging: the IN_SCOPE bytes that a fixture approval and a row's
// write share, each one named constant. makeRepo writes IN_SCOPE_BASE and its default note approves IN_SCOPE_BASE ->
// IN_SCOPE_V2; the mid-session row approves and writes IN_SCOPE_V9. The makeRepo approval probe pins IN_SCOPE_V2 to
// the literal that the other v = 2 rows still write.
const IN_SCOPE_BASE = "export const v = 1;\n";
const IN_SCOPE_V2 = "export const v = 2;\n";
const IN_SCOPE_V9 = "export const v = 9;\n";
const NOTE = `notes/${STORY_ID}.md`;
// The system tier is never relocated to hooks.bak (scopeToDisabledTiers("all")
// moves read + write only), so a session edit to it survives the restore and is
// a stable witness for the `.routekit/hooks/` artifact allowlist.
const SYSTEM_HOOK = ".routekit/hooks/system/s.mjs";
const MANIFEST = ".routekit/hooks-manifest.json";

const SCOPE_FILE = ".rks/active-scope.json";
const SESSION_LOG = ".rks/guardrails-off-sessions.jsonl";

/** Disable review outright — the sandbox projectId is not in the registry. */
const NO_REVIEW = "enabled: false\n";

// backlog.fix.offrail-fixture-approved-blocks-scoped-staging: the note text approving `edits` ({ path, base, written },
// one full edit block each) and `creates` ({ path, written }, one exact create block each); the helper self-checks both.
function approvedNoteText({ edits = [], creates = [] } = {}) {
  return [
    edits.length ? approvedEditBlocks(edits) : "",
    creates.length ? approvedCreateBlocks(creates) : "",
  ].filter(Boolean).join("\n");
}

// backlog.fix.offrail-fixture-approved-blocks-scoped-staging: each target carries its honest op (default edit),
// and `approved` is note text from tests/helpers/approved-edit-block.mjs approving exactly the bytes written.
function storyNote(id, targetFiles, { ops = {}, approved = "" } = {}) {
  const lines = ["---", `id: "${id}"`, 'phase: "arch-approved"'];
  if (targetFiles && targetFiles.length > 0) {
    lines.push("targetFiles:");
    for (const t of targetFiles) {
      lines.push(`  - path: "${t}"`, `    op: "${ops[t] ?? "edit"}"`);
    }
  }
  lines.push("---", "", "## Problem", "");
  if (approved) lines.push(approved);
  return lines.join("\n");
}

/**
 * A fixture repo with a tracked .routekit/hooks tree (so guardrailsOff has
 * something to relocate) and a story note scoping writes.
 *
 * `targetFiles` controls the session's allowedFiles. `ignoreRks: false` leaves
 * .rks/ tracked so the session-artifact allowlist is observable there.
 */
function makeRepo({
  targetFiles = [IN_SCOPE],
  ignoreRks = true,
  storyId = STORY_ID,
  frameworkProject = false,
  ops = {},
  approved = targetFiles.includes(IN_SCOPE)
    ? [{ path: IN_SCOPE, base: IN_SCOPE_BASE, written: IN_SCOPE_V2 }]
    : [],
} = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rks-scoped-stage-"));
  const bare = fs.mkdtempSync(path.join(os.tmpdir(), "rks-scoped-stage-origin-"));
  git(bare, ["init", "--bare", "-q"]);

  fs.mkdirSync(path.join(dir, "notes"), { recursive: true });
  fs.mkdirSync(path.join(dir, ".rks"), { recursive: true });
  fs.mkdirSync(path.join(dir, "packages", "app", "src"), { recursive: true });
  fs.mkdirSync(path.join(dir, "tests", "unit"), { recursive: true });
  fs.mkdirSync(path.join(dir, "tests", "integration"), { recursive: true });
  for (const tier of ["write", "read", "system"]) {
    fs.mkdirSync(path.join(dir, ".routekit", "hooks", tier), { recursive: true });
  }

  fs.writeFileSync(
    path.join(dir, ".gitignore"),
    [...(ignoreRks ? [".rks/"] : []), ".routekit/hooks.bak/", ""].join("\n"),
  );
  fs.writeFileSync(path.join(dir, ".routekit", "hooks", "write", "w.mjs"), "export default {};\n");
  fs.writeFileSync(path.join(dir, ".routekit", "hooks", "read", "r.mjs"), "export default {};\n");
  fs.writeFileSync(path.join(dir, SYSTEM_HOOK), "export default { v: 1 };\n");
  fs.writeFileSync(
    path.join(dir, MANIFEST),
    JSON.stringify(
      { hooks: [{ name: "w", tier: "write" }, { name: "r", tier: "read" }, { name: "s", tier: "system" }] },
      null,
      2,
    ),
  );
  // The gate loads .rks/review-policy.yaml with this root; keep it from reaching
  // a live reviewer (the sandbox projectId is not registered).
  fs.writeFileSync(path.join(dir, ".rks", "review-policy.yaml"), NO_REVIEW);
  // A problemId-less session is reachable ONLY for a framework project — the
  // phase gate in guardrailsOff refuses every other one with problemId_required.
  // That is the sole route to a genuinely null allowedFiles, so it is how the
  // scopeless fallback is exercised rather than by faking a scope file.
  if (frameworkProject) {
    fs.writeFileSync(
      path.join(dir, ".rks", "project.json"),
      JSON.stringify({ frameworkProject: true }, null, 2),
    );
  }
  fs.writeFileSync(path.join(dir, IN_SCOPE), IN_SCOPE_BASE);
  fs.writeFileSync(
    path.join(dir, "notes", `${storyId}.md`),
    storyNote(storyId, targetFiles, { ops, approved: approvedNoteText({ edits: approved }) }),
  );

  git(dir, ["init", "-q"]);
  // Repo-local identity, deliberately NOT via GIT_IDENTITY: the auto-ship spawns
  // `git commit` as a separate process with bare process.env, and a CI runner has
  // no global user.name/user.email. Never touches a developer's machine config.
  git(dir, ["config", "user.email", "test@test.com"]);
  git(dir, ["config", "user.name", "test"]);
  git(dir, ["checkout", "-q", "-b", "staging"]);
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "-m", "chore: baseline"]);
  git(dir, ["remote", "add", "origin", bare]);
  git(dir, ["push", "-q", "-u", "origin", "staging"]);

  return { dir, bare, branch: "staging", storyId };
}

function cleanup(...dirs) {
  for (const d of dirs) {
    try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* best-effort */ }
  }
}

const originTip = (bare) => git(bare, ["rev-parse", "staging"]).stdout.trim();
const write = (repo, rel, body) => {
  const abs = path.join(repo.dir, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, body);
};
const read = (repo, rel) => fs.readFileSync(path.join(repo.dir, rel), "utf8");
const porcelain = (repo, ...pathspec) =>
  git(repo.dir, ["status", "--porcelain", ...(pathspec.length ? ["--", ...pathspec] : [])]).stdout;

/** The off-rail commit's file list, or null when no off-rail commit exists. */
function offRailCommitFiles(repo) {
  const sha = git(repo.dir, ["log", "--grep=#off-rail-work", "-1", "--format=%H"]).stdout.trim();
  if (!sha) return null;
  return {
    sha,
    files: git(repo.dir, ["show", "--name-only", "--format=", sha])
      .stdout.split("\n").map((s) => s.trim()).filter(Boolean),
    body: git(repo.dir, ["log", "-1", "--format=%B", sha]).stdout,
  };
}

// backlog.fix.offrail-fixture-approved-blocks-scoped-staging: the extractExplicitEdits sources the approval probes
// compare against, and the @@SEARCH marker line, built from parts so no line of this file starts with the marker.
const AT_MARKER_SOURCE = "at_marker_block";
const CREATE_FILE_SOURCE = "create_file_block";
const SEARCH_MARKER_LINE = ["@@", "SEARCH"].join("");

/**
 * backlog.fix.offrail-fixture-approved-blocks-scoped-staging: what a fixture's committed note approves, measured the
 * way the ship reads it. The note is read with git show at `startCommit` (the session start commit); each declared
 * target's op comes from the targetFiles lines storyNote writes; edit blocks are parsed with extractExplicitEdits and
 * applied with applyApprovedEdits to the target's start-commit bytes; create blocks are parsed with
 * extractCreateFileBlocks. It returns raw values only (the git exit status, every parsed edit block, and per target in
 * `changed` its op, block count, start-commit bytes, approved bytes and worktree bytes); the caller compares them.
 *
 * extractExplicitEdits returns more than @@ blocks: its Pattern 4 runs first and returns a create_file_block entry
 * ({ file, content, action: "create" }, with no search and no replace) for every create block in the note. So every
 * entry is returned with its raw source and action, and only at_marker_block entries are applied to a target's bytes.
 * Pattern 5 drops an identity @@ block before returning it, so the number of note lines that are exactly the
 * @@SEARCH marker is returned too: a dropped identity or duplicate block shows as a count above the at_marker_block
 * entries.
 */
function approvalProbeAt(repo, startCommit, changed) {
  const shown = git(repo.dir, ["show", `${startCommit}:${NOTE}`]);
  const ops = Object.fromEntries([...shown.stdout.matchAll(/^ {2}- path: "([^"]+)"\n {4}op: "([^"]+)"$/gm)].map((m) => [m[1], m[2]]));
  const declared = Object.keys(ops);
  const edits = extractExplicitEdits(shown.stdout, null, declared);
  const atMarker = edits.filter((e) => e.source === AT_MARKER_SOURCE);
  const creates = extractCreateFileBlocks(shown.stdout, { declaredCreatePaths: declared.filter((p) => ops[p] === "create") });
  return {
    noteStatus: shown.status,
    searchMarkerLines: shown.stdout.split("\n").filter((l) => l === SEARCH_MARKER_LINE).length,
    blocks: edits.map((e) => ({
      file: e.file,
      source: e.source,
      action: e.action ?? null,
      search: e.search ?? null,
      replace: e.replace ?? null,
      content: e.content ?? null,
    })),
    targets: changed.map((rel) => {
      const own = atMarker.filter((e) => e.file === rel);
      const atStart = git(repo.dir, ["show", `${startCommit}:${rel}`]);
      const start = atStart.status === 0 ? atStart.stdout : null;
      const abs = path.join(repo.dir, rel);
      const isCreate = ops[rel] === "create";
      return {
        rel,
        op: ops[rel] ?? null,
        blocks: isCreate ? (creates.has(rel) ? 1 : 0) : own.length,
        start,
        approved: isCreate ? (creates.get(rel) ?? null) : (own.length === 1 && start !== null ? applyApprovedEdits(start, own) : null),
        worktree: fs.existsSync(abs) ? fs.readFileSync(abs, "utf8") : null,
      };
    }),
  };
}

/** Fail with the actual outcome rather than an empty-array mystery. */
const expectShipped = (res) =>
  expect({ shipOutcome: res.shipOutcome, shipError: res.shipError, failedStage: res.failedStage })
    .toEqual({ shipOutcome: "shipped", shipError: undefined, failedStage: undefined });

/**
 * backlog.feat.offrail-scope-enforced-both-ends: a scope halt. Fail with the actual outcome, so a
 * ship that went through (or threw) reads as such rather than as a missing field.
 */
const expectHalted = (res, haltReason) =>
  expect({ haltReason: res.haltReason, shipOutcome: res.shipOutcome, autoShipped: res.autoShipped, shipError: res.shipError })
    .toEqual({ haltReason, shipOutcome: "halted", autoShipped: false, shipError: undefined });

/** Where the repo stands before guardrailsOn, for expectNothingShipped. */
const shipBaseline = (repo) => ({
  originTip: originTip(repo.bare),
  localTip: git(repo.dir, ["rev-parse", "staging"]).stdout.trim(),
});

/** No commit, branch, merge or push: local and origin staging unmoved, and HEAD still on staging. */
function expectNothingShipped(repo, before) {
  expect(offRailCommitFiles(repo)).toBeNull();
  expect(originTip(repo.bare)).toBe(before.originTip);
  expect(git(repo.dir, ["rev-parse", "staging"]).stdout.trim()).toBe(before.localTip);
  expect(git(repo.dir, ["branch", "--list"]).stdout).not.toMatch(/off-rail\//);
  expect(git(repo.dir, ["rev-parse", "--abbrev-ref", "HEAD"]).stdout.trim()).toBe("staging");
}

function sessionLogEntries(repo) {
  const p = path.join(repo.dir, SESSION_LOG);
  if (!fs.existsSync(p)) return [];
  return fs.readFileSync(p, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
}

describe("off-rail commit attribution — Co-Authored-By is caller-sourced", () => {
  let repo = null;
  beforeEach(() => { repo = makeRepo(); });
  afterEach(() => { if (repo) cleanup(repo.dir, repo.bare); repo = null; });

  it("carries no Co-Authored-By line when coAuthor is not supplied", async () => {
    expect((await guardrailsOff(repo.dir, "t", "all", STORY_ID, "test-project")).ok).toBe(true);
    write(repo, IN_SCOPE, IN_SCOPE_V2);
    await guardrailsOn(repo.dir, {}, "test-project");
    const { body } = offRailCommitFiles(repo);
    for (const tag of ["#off-rail-work", "Session:", "Duration:", "Files:"]) expect(body).toContain(tag);
    expect(body).not.toContain("Co-Authored-By");
  });

  it("appends the caller's trailer when coAuthor is passed through options", async () => {
    expect((await guardrailsOff(repo.dir, "t", "all", STORY_ID, "test-project")).ok).toBe(true);
    write(repo, IN_SCOPE, IN_SCOPE_V2);
    await guardrailsOn(repo.dir, { coAuthor: "X <x@example.com>" }, "test-project");
    const { body } = offRailCommitFiles(repo);
    expect(body).toContain("#off-rail-work");
    // backlog.feat.commit-provenance-trailer: the Rks-Provenance line now closes the same trailer
    // block, directly after the caller's Co-Authored-By line.
    expect(body.trimEnd()).toMatch(/\nCo-Authored-By: X <x@example\.com>\nRks-Provenance: v1 [^\n]*$/);
  });

  // ARCH round 1 R9 and handler forwarding: the rks_guardrails_on HANDLER (server.mjs), driven
  // through the real server (createServer over InMemoryTransport). .rks/ is gitignored by makeRepo,
  // so the project.json and KG file loadProjectContext requires do not dirty the tree.
  const WARNING = "coAuthor was not 'Name <email>'; no Co-Authored-By trailer was written";
  // backlog.fix.test-suite-takes-real-governor-tokens: every rks_guardrails_on CallTool call runs with the token gate
  // armed (NODE_ENV=production, RKS_TEST_MODE and RKS_SKIP_PREFLIGHT cleared) and a temp project registry (the
  // VITEST-only RKS_REGISTRY_PATH seam), never the live projects/index.jsonl. HOME, USERPROFILE and XDG_CONFIG_HOME are
  // already the file-level temp HOME (beforeEach), so they are left as they are. The env is restored after each call.
  const ARMED_GATE_KEYS = ["NODE_ENV", "RKS_TEST_MODE", "RKS_SKIP_PREFLIGHT", "RKS_REGISTRY_PATH"];
  async function withArmedGate(fn) {
    const prev = Object.fromEntries(ARMED_GATE_KEYS.map((k) => [k, process.env[k]]));
    const registryDir = fs.mkdtempSync(path.join(os.tmpdir(), "rks-scoped-staging-registry-"));
    process.env.NODE_ENV = "production";
    delete process.env.RKS_TEST_MODE;
    delete process.env.RKS_SKIP_PREFLIGHT;
    process.env.RKS_REGISTRY_PATH = path.join(registryDir, "registry.jsonl");
    try {
      return await fn();
    } finally {
      for (const k of ARMED_GATE_KEYS) setEnvVar(k, prev[k]);
      fs.rmSync(registryDir, { recursive: true, force: true });
    }
  }

  async function callGuardrailsOnTool(extra) {
    const prevRoot = process.env.ROUTEKIT_PROJECT_ROOT;
    const prevId = process.env.ROUTEKIT_PROJECT_ID;
    process.env.ROUTEKIT_PROJECT_ROOT = repo.dir;
    process.env.ROUTEKIT_PROJECT_ID = "test-project";
    const { createServer } = await import("../../packages/mcp-rks/src/server.mjs");
    const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
    const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
    const server = createServer();
    const client = new Client({ name: "test", version: "0.0.0" }, { capabilities: {} });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(st), client.connect(ct)]);
    try {
      const r = await withArmedGate(() =>
        client.callTool({ name: "rks_guardrails_on", arguments: { projectId: "test-project", detail: "full", ...extra } }),
      );
      return JSON.parse(r.content[0].text);
    } finally {
      await client.close().catch(() => {});
      if (prevRoot === undefined) delete process.env.ROUTEKIT_PROJECT_ROOT; else process.env.ROUTEKIT_PROJECT_ROOT = prevRoot;
      if (prevId === undefined) delete process.env.ROUTEKIT_PROJECT_ID; else process.env.ROUTEKIT_PROJECT_ID = prevId;
    }
  }
  const offRailViaTool = async (extra) => {
    fs.writeFileSync(path.join(repo.dir, ".rks", "project.json"), JSON.stringify({ id: "test-project", kgFile: ".rks/kg.yaml" }));
    fs.writeFileSync(path.join(repo.dir, ".rks", "kg.yaml"), "{}\n");
    expect((await guardrailsOff(repo.dir, "t", "all", STORY_ID, "test-project")).ok).toBe(true);
    write(repo, IN_SCOPE, IN_SCOPE_V2);
    // backlog.fix.guardrails-off-handler-requires-session: the rks_guardrails_on handler passes
    // requireOffRailOwner: true, so the call carries a token that holds the project lease off-rail. The
    // dispatch token gate is armed in callGuardrailsOnTool, so the owner is a real session issued in this process by
    // createSession (a fabricated token string would be refused unauthorized before the handler runs).
    const { token: owner } = createSession({ projectId: "test-project", flowType: "open" });
    expect(lease.convertToOffRail({ projectRoot: repo.dir, projectId: "test-project", token: owner }).ok).toBe(true);
    try {
      return await callGuardrailsOnTool({ ...extra, _governorToken: owner });
    } finally {
      endSession(owner);
    }
  };

  it("rks_guardrails_on with a malformed coAuthor still restores, writes no trailer and returns coAuthorRejected", async () => {
    const errSpy = vi.spyOn(console, "error");
    try {
      const res = await offRailViaTool({ coAuthor: "not an identity" });
      expect(res.coAuthorRejected).toBe(true);
      expect(res.coAuthorWarning).toBe(WARNING);
      expect(errSpy).toHaveBeenCalledWith(WARNING);
      expectShipped(res);
      expect(fs.existsSync(path.join(repo.dir, ".routekit", "hooks", "write", "w.mjs"))).toBe(true);
      const { body } = offRailCommitFiles(repo);
      expect(body).toContain("#off-rail-work");
      expect(body).not.toContain("Co-Authored-By");
    } finally {
      errSpy.mockRestore();
    }
  });

  it("rks_guardrails_on forwards a well-formed coAuthor and returns no coAuthorRejected field", async () => {
    const res = await offRailViaTool({ coAuthor: "X <x@example.com>" });
    expect(res).not.toHaveProperty("coAuthorRejected");
    expectShipped(res);
    const { body } = offRailCommitFiles(repo);
    // backlog.feat.commit-provenance-trailer: the Rks-Provenance line now closes the same trailer
    // block, directly after the caller's Co-Authored-By line.
    expect(body.trimEnd()).toMatch(/\nCo-Authored-By: X <x@example\.com>\nRks-Provenance: v1 [^\n]*$/);
  });

  // backlog.fix.guardrails-off-handler-requires-session (AC7, AC9, AC14) through the real dispatch path, with the
  // token gate armed (backlog.fix.test-suite-takes-real-governor-tokens): a call with no token or a fabricated token
  // string is refused unauthorized at dispatch; the handler passes requireOffRailOwner: true, so a call with a real
  // session that does not hold the off-rail lease is refused not_off_rail_owner with the session left as found, and
  // the owner ships.
  it("rks_guardrails_on without the off-rail owner's token is refused not_off_rail_owner, and the owner's token ships", async () => {
    fs.writeFileSync(path.join(repo.dir, ".rks", "project.json"), JSON.stringify({ id: "test-project", kgFile: ".rks/kg.yaml" }));
    fs.writeFileSync(path.join(repo.dir, ".rks", "kg.yaml"), "{}\n");
    expect((await guardrailsOff(repo.dir, "t", "all", STORY_ID, "test-project")).ok).toBe(true);
    write(repo, IN_SCOPE, IN_SCOPE_V2);
    const { token: owner } = createSession({ projectId: "test-project", flowType: "open" });
    expect(lease.convertToOffRail({ projectRoot: repo.dir, projectId: "test-project", token: owner }).ok).toBe(true);
    const baseline = shipBaseline(repo);
    const state = () => ({
      hooksBak: fs.existsSync(path.join(repo.dir, ".routekit", "hooks.bak")),
      scopeFile: fs.existsSync(path.join(repo.dir, SCOPE_FILE)),
      inScope: read(repo, IN_SCOPE),
    });
    const before = state();
    const refusals = [];
    // The gate is armed: no token and a fabricated token string are refused unauthorized at dispatch, before the
    // handler, and change nothing.
    for (const extra of [{}, { _governorToken: "scoped-staging-not-the-owner" }]) {
      expect(await callGuardrailsOnTool(extra)).toMatchObject({ error: "unauthorized" });
    }
    expect(state()).toEqual(before);
    // Real sessions issued in this process that do not hold the off-rail lease reach the handler's own refusal.
    const nonOwners = [
      createSession({ projectId: "test-project", flowType: "open" }).token,
      createSession({ projectId: "test-project", flowType: "open" }).token,
    ];
    for (const extra of nonOwners.map((token) => ({ _governorToken: token }))) {
      const res = await callGuardrailsOnTool(extra);
      refusals.push({ ok: res.ok, reason: res.reason, state: state() });
    }
    expect(before).toEqual({ hooksBak: true, scopeFile: true, inScope: IN_SCOPE_V2 });
    expect(refusals).toEqual([
      { ok: false, reason: "not_off_rail_owner", state: before },
      { ok: false, reason: "not_off_rail_owner", state: before },
    ]);
    expectNothingShipped(repo, baseline);
    for (const token of nonOwners) endSession(token);
    expect(lease.checkLease({ projectRoot: repo.dir, token: owner })).toMatchObject({ status: "held", offRail: true });
    expectShipped(await callGuardrailsOnTool({ _governorToken: owner }));
    endSession(owner);
    expect(fs.existsSync(path.join(repo.dir, ".routekit", "hooks", "write", "w.mjs"))).toBe(true);
  });
});

// backlog.fix.guardrails-off-handler-requires-session: the library half of the off-rail ownership check (AC7-AC10,
// AC15). A call passing requireOffRailOwner: true is the call the rks_guardrails_on / rks_guardrails_abort handlers
// make; a call without it is the exec restore's ({ skipAutoShip: true }) or any direct caller's.
describe("off-rail ownership in guardrailsOn and guardrailsAbort (backlog.fix.guardrails-off-handler-requires-session)", () => {
  let repo = null;
  beforeEach(() => { repo = makeRepo(); });
  afterEach(() => { if (repo) cleanup(repo.dir, repo.bare); repo = null; });

  const HOOKS_BAK = path.join(".routekit", "hooks.bak");
  const WRITE_HOOK = path.join(".routekit", "hooks", "write", "w.mjs");
  const UNTRACKED = "packages/app/src/untracked-during-session.mjs";
  const UNTRACKED_TEXT = "export const u = 1;\n";
  const NON_OWNER_TOKENS = [null, "", "ownership-not-the-owner"];
  const has = (rel) => fs.existsSync(path.join(repo.dir, rel));
  const sessionState = () => ({
    hooksBak: has(HOOKS_BAK),
    writeHook: has(WRITE_HOOK),
    scopeFile: has(SCOPE_FILE),
    sessionLog: has(SESSION_LOG) ? read(repo, SESSION_LOG) : null,
    inScope: read(repo, IN_SCOPE),
    untracked: has(UNTRACKED) ? read(repo, UNTRACKED) : null,
    originTip: originTip(repo.bare),
  });
  async function openOwnedSession() {
    expect((await guardrailsOff(repo.dir, "t", "all", STORY_ID, "test-project")).ok).toBe(true);
    write(repo, IN_SCOPE, IN_SCOPE_V2);
    const owner = `ownership-owner-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    expect(lease.convertToOffRail({ projectRoot: repo.dir, projectId: "test-project", token: owner }).ok).toBe(true);
    return owner;
  }

  it("guardrailsOn with requireOffRailOwner refuses a missing or non-owner token and changes nothing, and the owner ships", async () => {
    const owner = await openOwnedSession();
    const before = sessionState();
    const baseline = shipBaseline(repo);
    const refusals = [];
    for (const token of NON_OWNER_TOKENS) {
      const res = await guardrailsOn(repo.dir, { requireOffRailOwner: true, token, leaseRoot: repo.dir }, "test-project");
      refusals.push({ ok: res.ok, reason: res.reason, hooksRestored: res.hooksRestored, state: sessionState() });
    }
    expect(before).toMatchObject({ hooksBak: true, scopeFile: true, inScope: IN_SCOPE_V2 });
    expect(refusals).toEqual(NON_OWNER_TOKENS.map(() => ({ ok: false, reason: "not_off_rail_owner", hooksRestored: false, state: before })));
    expectNothingShipped(repo, baseline);
    expect(lease.checkLease({ projectRoot: repo.dir, token: owner })).toMatchObject({ status: "held", offRail: true });
    const shipped = await guardrailsOn(repo.dir, { requireOffRailOwner: true, token: owner, leaseRoot: repo.dir }, "test-project");
    expectShipped(shipped);
    expect(has(WRITE_HOOK)).toBe(true);
  });

  it("guardrailsAbort with requireOffRailOwner refuses a missing or non-owner token and discards nothing, and the owner aborts", async () => {
    const owner = await openOwnedSession();
    write(repo, UNTRACKED, UNTRACKED_TEXT);
    const before = sessionState();
    const refusals = [];
    for (const token of NON_OWNER_TOKENS) {
      const res = await guardrailsAbort(repo.dir, { requireOffRailOwner: true, token, leaseRoot: repo.dir }, "test-project");
      refusals.push({ ok: res.ok, reason: res.reason, aborted: res.aborted, state: sessionState() });
    }
    expect(before).toMatchObject({ hooksBak: true, scopeFile: true, inScope: IN_SCOPE_V2, untracked: UNTRACKED_TEXT });
    expect(refusals).toEqual(NON_OWNER_TOKENS.map(() => ({ ok: false, reason: "not_off_rail_owner", aborted: false, state: before })));
    expect(lease.checkLease({ projectRoot: repo.dir, token: owner })).toMatchObject({ status: "held", offRail: true });
    const res = await guardrailsAbort(repo.dir, { requireOffRailOwner: true, token: owner, leaseRoot: repo.dir }, "test-project");
    expect({ ok: res.ok, aborted: res.aborted, inScope: read(repo, IN_SCOPE), untracked: has(UNTRACKED), writeHook: has(WRITE_HOOK) })
      .toEqual({ ok: true, aborted: true, inScope: IN_SCOPE_BASE, untracked: false, writeHook: true });
  });

  it("guardrailsOn with requireOffRailOwner refuses even the owner's token when checkLease throws, and changes nothing", async () => {
    const owner = await openOwnedSession();
    const before = sessionState();
    const baseline = shipBaseline(repo);
    let res = null;
    let after = null;
    leaseCtl.throwCheckLease = true;
    try {
      res = await guardrailsOn(repo.dir, { requireOffRailOwner: true, token: owner, leaseRoot: repo.dir }, "test-project");
      after = sessionState();
    } finally {
      leaseCtl.throwCheckLease = false;
    }
    expect(before).toMatchObject({ hooksBak: true, scopeFile: true, inScope: IN_SCOPE_V2 });
    expect({ ok: res.ok, reason: res.reason, hooksRestored: res.hooksRestored, state: after })
      .toEqual({ ok: false, reason: "not_off_rail_owner", hooksRestored: false, state: before });
    expectNothingShipped(repo, baseline);
    expect(lease.checkLease({ projectRoot: repo.dir, token: owner })).toMatchObject({ status: "held", offRail: true });
  });

  it("guardrailsAbort with requireOffRailOwner refuses even the owner's token when checkLease throws, and discards nothing", async () => {
    const owner = await openOwnedSession();
    write(repo, UNTRACKED, UNTRACKED_TEXT);
    const before = sessionState();
    let res = null;
    let after = null;
    leaseCtl.throwCheckLease = true;
    try {
      res = await guardrailsAbort(repo.dir, { requireOffRailOwner: true, token: owner, leaseRoot: repo.dir }, "test-project");
      after = sessionState();
    } finally {
      leaseCtl.throwCheckLease = false;
    }
    expect(before).toMatchObject({ hooksBak: true, scopeFile: true, inScope: IN_SCOPE_V2, untracked: UNTRACKED_TEXT });
    expect({ ok: res.ok, reason: res.reason, aborted: res.aborted, state: after })
      .toEqual({ ok: false, reason: "not_off_rail_owner", aborted: false, state: before });
    expect(lease.checkLease({ projectRoot: repo.dir, token: owner })).toMatchObject({ status: "held", offRail: true });
  });

  it("with no active off-rail session the ownership check does not apply", async () => {
    expect((await guardrailsOff(repo.dir, "t", "all", STORY_ID, "test-project")).ok).toBe(true);
    fs.rmSync(path.join(repo.dir, SESSION_LOG), { force: true });
    expect(has(HOOKS_BAK)).toBe(true);
    const abortRes = await guardrailsAbort(repo.dir, { requireOffRailOwner: true, token: null, leaseRoot: repo.dir }, "test-project");
    const onRes = await guardrailsOn(repo.dir, { requireOffRailOwner: true, token: null, leaseRoot: repo.dir }, "test-project");
    expect({ abortReason: abortRes.reason === "not_off_rail_owner", onReason: onRes.reason === "not_off_rail_owner", hooksBak: has(HOOKS_BAK), writeHook: has(WRITE_HOOK) })
      .toEqual({ abortReason: false, onReason: false, hooksBak: false, writeHook: true });
  });

  it("the internal skipAutoShip restore is not gated by ownership", async () => {
    expect((await guardrailsOff(repo.dir, "t", "all", STORY_ID, "test-project")).ok).toBe(true);
    write(repo, IN_SCOPE, IN_SCOPE_V2);
    const baseline = shipBaseline(repo);
    const res = await guardrailsOn(repo.dir, { skipAutoShip: true }, "test-project");
    expect({ refused: res.reason === "not_off_rail_owner", autoShipSuppressed: res.autoShipSuppressed, hooksBak: has(HOOKS_BAK), writeHook: has(WRITE_HOOK), inScope: read(repo, IN_SCOPE) })
      .toEqual({ refused: false, autoShipSuppressed: true, hooksBak: false, writeHook: true, inScope: IN_SCOPE_V2 });
    expectNothingShipped(repo, baseline);
  });
});

describe("scoped staging — only the session's own work reaches the commit", () => {
  let repo = null;
  beforeEach(() => { repo = makeRepo(); });
  afterEach(() => { if (repo) cleanup(repo.dir, repo.bare); repo = null; });

  // backlog.fix.offrail-render-gate-tests-temp-home-and-exact-cause: the file-wide temp HOME holds in this
  // describe, which has no HOME block of its own.
  // backlog.fix.offrail-scoped-staging-spawn-env-isolation: inserted above guardRowHome, so the two guard rows below
  // stay adjacent (the second reads the temp HOME the first recorded).
  it("file-wide temp HOME guard - gitEnv sets USERPROFILE and XDG_CONFIG_HOME from the temp HOME after the process.env spread, passes the checked temp HOME through as HOME, and process.env.USERPROFILE is the temp HOME", () => {
    const home = process.env.HOME;
    const userProfile = process.env.USERPROFILE;
    // Row-start values (the temp HOME and its .config dir, from the file-level beforeEach), restored in the finally.
    const rowStart = { USERPROFILE: process.env.USERPROFILE, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME };
    let helperEnv = null;
    try {
      // Inherited values that differ from the temp HOME: paths under os.tmpdir() that are never created. gitEnv
      // overrides both only if it sets them after its process.env spread.
      process.env.USERPROFILE = path.join(os.tmpdir(), "rks-scoped-staging-inherited-profile");
      process.env.XDG_CONFIG_HOME = path.join(os.tmpdir(), "rks-scoped-staging-inherited-config");
      helperEnv = gitEnv();
    } finally {
      for (const [key, value] of Object.entries(rowStart)) setEnvVar(key, value);
    }
    expect([typeof home, isUnder(os.tmpdir(), home), home !== MODULE_LOAD_HOME]).toEqual(["string", true, true]);
    expect(userProfile).toBe(home);
    // USERPROFILE and XDG_CONFIG_HOME are observed: each fails if gitEnv leaves the inherited value in place. The HOME
    // element only confirms the checked temp HOME is passed through: process.env.HOME is not changed in this row, so it
    // passes with or without the HOME entry after the spread.
    expect([helperEnv.HOME, helperEnv.USERPROFILE, helperEnv.XDG_CONFIG_HOME]).toEqual([home, home, path.join(home, ".config")]);
    // The file-level beforeEach saved the USERPROFILE key, with the value USERPROFILE had at module load. toBe compares
    // with Object.is, so the value check is exact when USERPROFILE is unset (undefined) too; the key check is what fails
    // when the key is missing and the value is undefined. The value check fails if the beforeEach saved anything other
    // than the value present before it set USERPROFILE, or if USERPROFILE was not the module-load value when this row's
    // beforeEach ran. With USERPROFILE unset at module load it cannot tell a saved previous value from a saved constant
    // undefined. The afterEach restore that reads the saved value is not observed.
    expect(Object.keys(savedFileEnv)).toContain("USERPROFILE");
    expect(savedFileEnv.USERPROFILE).toBe(MODULE_LOAD_USERPROFILE);
  });

  let guardRowHome = null;
  it("file-wide temp HOME guard: the row, XDG_CONFIG_HOME and a git helper spawn see a temp HOME, and the helper refuses the module-load HOME without spawning", () => {
    const home = process.env.HOME;
    const xdg = process.env.XDG_CONFIG_HOME;
    guardRowHome = home;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rks-scoped-staging-guard-"));
    const refusedReal = path.join(dir, "refused-module-load-home");
    const refusedUnset = path.join(dir, "refused-unset-home");
    const refusals = [];
    let listed;
    try {
      fs.writeFileSync(path.join(home, ".gitconfig"), "[rksguard]\n\tprobe = 1\n");
      listed = git(dir, ["config", "--global", "--list", "--show-origin"]);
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
      expect(listed.status).toBe(0);
      expect(listed.stdout).toContain(`file:${path.join(home, ".gitconfig")}`);
      expect(listed.stdout).toContain("rksguard.probe=1");
      expect(refusals).toEqual([{ label: "module-load", threw: true }, { label: "unset", threw: true }]);
      expect([fs.existsSync(refusedReal), fs.existsSync(refusedUnset)]).toEqual([false, false]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("file-wide temp HOME guard: the previous row's temp HOME was removed and this row runs under a fresh one", () => {
    const home = process.env.HOME;
    expect(typeof guardRowHome).toBe("string");
    expect(fs.existsSync(guardRowHome)).toBe(false);
    expect([home !== guardRowHome, fs.existsSync(home), isUnder(os.tmpdir(), home), home !== MODULE_LOAD_HOME]).toEqual([true, true, true, true]);
  });

  // backlog.feat.offrail-scope-enforced-both-ends (AC4): RE-EXPRESSED, not deleted. An out-of-scope
  // file used to be left out of a commit that still shipped; it now halts the ship, so neither file is
  // committed and both stay in the worktree.
  it("halts on an out-of-scope file and commits neither it nor the in-scope file", async () => {
    expect((await guardrailsOff(repo.dir, "t", "all", STORY_ID, "test-project")).ok).toBe(true);
    write(repo, IN_SCOPE, IN_SCOPE_V2);
    write(repo, "rogue.mjs", "rogue\n");
    const before = shipBaseline(repo);

    const res = await guardrailsOn(repo.dir, {}, "test-project");
    expectHalted(res, "out_of_scope_changes");
    expect(res.unstagedOutOfScope).toEqual(["rogue.mjs"]);
    expectNothingShipped(repo, before);
    expect(read(repo, IN_SCOPE)).toBe(IN_SCOPE_V2);
  });

  it("leaves the out-of-scope file in the worktree with its content intact", async () => {
    expect((await guardrailsOff(repo.dir, "t", "all", STORY_ID, "test-project")).ok).toBe(true);
    write(repo, IN_SCOPE, IN_SCOPE_V2);
    write(repo, "rogue.mjs", "rogue-content\n");

    const res = await guardrailsOn(repo.dir, {}, "test-project");
    expectHalted(res, "out_of_scope_changes");

    expect(read(repo, "rogue.mjs")).toBe("rogue-content\n");
    expect(porcelain(repo)).toContain("rogue.mjs");
  });

  it("does not attribute a file that was untracked BEFORE guardrails_off — the f8ff97b1 case", async () => {
    // The exact production shape: an untracked note that already existed in the
    // worktree, swept into a story commit that does not own it. `git ls-files
    // --others` has no baseline, so the session cannot tell it apart by age —
    // only by scope.
    write(repo, "notes/pre-existing.md", "written before the session\n");
    expect(porcelain(repo)).toContain("notes/pre-existing.md");

    expect((await guardrailsOff(repo.dir, "t", "all", STORY_ID, "test-project")).ok).toBe(true);
    write(repo, IN_SCOPE, IN_SCOPE_V2);
    const before = shipBaseline(repo);

    // backlog.feat.offrail-scope-enforced-both-ends (AC4): the pre-existing file now halts the ship
    // instead of being left out of a commit that ships.
    const res = await guardrailsOn(repo.dir, {}, "test-project");
    expectHalted(res, "out_of_scope_changes");

    expectNothingShipped(repo, before);
    expect(read(repo, "notes/pre-existing.md")).toBe("written before the session\n");
    expect(res.unstagedOutOfScope).toContain("notes/pre-existing.md");
  });

  // backlog.feat.offrail-scope-enforced-both-ends (AC1, AC2): RE-EXPRESSED, not deleted. A glob
  // targetFiles entry used to open a session whose staging resolved the pattern; no wildcard is
  // admitted any more, so guardrailsOff refuses the scope with invalid_scope and opens nothing.
  it("refuses glob allowedFiles entries with invalid_scope", async () => {
    cleanup(repo.dir, repo.bare);
    repo = makeRepo({ targetFiles: ["tests/unit/*"] });

    const off = await guardrailsOff(repo.dir, "t", "all", STORY_ID, "test-project");
    expect(off.ok).toBe(false);
    expect(off.reason).toBe("invalid_scope");
    expect(off.entries.map((e) => e.entry)).toEqual(["tests/unit/*"]);
    expect(fs.existsSync(path.join(repo.dir, ".routekit", "hooks.bak"))).toBe(false);
    expect(fs.existsSync(path.join(repo.dir, SCOPE_FILE))).toBe(false);
  });

  it("still knows the scope once the scope file has been deleted", async () => {
    // removeScopeFile() runs BEFORE the ship, so a fresh readActiveScope() there
    // would return null and turn this session into a no_scope halt. The snapshot
    // captured before the delete is what makes it an out_of_scope_changes halt
    // naming the rogue file (backlog.feat.offrail-scope-enforced-both-ends).
    expect((await guardrailsOff(repo.dir, "t", "all", STORY_ID, "test-project")).ok).toBe(true);
    expect(fs.existsSync(path.join(repo.dir, SCOPE_FILE))).toBe(true);
    write(repo, IN_SCOPE, IN_SCOPE_V2);
    write(repo, "rogue.mjs", "rogue\n");

    const res = await guardrailsOn(repo.dir, {}, "test-project");
    expectHalted(res, "out_of_scope_changes");

    // The scope file is gone by the time guardrailsOn returned…
    expect(fs.existsSync(path.join(repo.dir, SCOPE_FILE))).toBe(false);
    expect(res.scopeFileRemoved).toBe(true);
    // …and the scope was still applied.
    expect(res.unstagedOutOfScope).toEqual(["rogue.mjs"]);
  });

  it("reports scope_reconcile clean for an all-in-scope session", async () => {
    // backlog.feat.offrail-scope-enforced-both-ends: an out-of-scope file now halts the ship before
    // any commit, so the clean reconcile is asserted on an all-in-scope session.
    expect((await guardrailsOff(repo.dir, "t", "all", STORY_ID, "test-project")).ok).toBe(true);
    write(repo, IN_SCOPE, IN_SCOPE_V2);

    const res = await guardrailsOn(repo.dir, {}, "test-project");
    expectShipped(res);

    const scope = (res.shipSteps || []).find((s) => s.step === "scope_reconcile");
    // Output SHAPE unchanged — this story does not touch buildScopeReconcileStep.
    expect(Object.keys(scope).sort()).toEqual(["inScopeCount", "ok", "step", "violations"]);
    expect(scope.ok).toBe(true);
    expect(scope.violations).toEqual([]);
    expect(scope.inScopeCount).toBe(1);
  });

  // backlog.feat.guard-change-refused-before-build (AC23): a session with no story is refused even with
  // frameworkProject set, so a session "that never had a scope" can no longer be opened. The case now
  // expects that refusal, with the hooks left in place. This expects more refusing, not less.
  it("refuses a session that would never have had a scope (no problemId, frameworkProject) with problemId_required", async () => {
    cleanup(repo.dir, repo.bare);
    repo = makeRepo({ frameworkProject: true });
    const off = await guardrailsOff(repo.dir, "t", "all", null, "test-project");
    expect(off.ok).toBe(false);
    expect(off.reason).toBe("problemId_required");
    expect(fs.existsSync(path.join(repo.dir, ".routekit", "hooks.bak"))).toBe(false);
  });
});

describe("session-artifact allowlist — the ship still commits what it owns", () => {
  let repo = null;
  afterEach(() => { if (repo) cleanup(repo.dir, repo.bare); repo = null; });

  it("commits .routekit/hooks/ and the hooks manifest despite their absence from allowedFiles", async () => {
    repo = makeRepo();
    expect((await guardrailsOff(repo.dir, "t", "all", STORY_ID, "test-project")).ok).toBe(true);
    write(repo, IN_SCOPE, IN_SCOPE_V2);
    write(repo, SYSTEM_HOOK, "export default { v: 2 };\n");
    write(repo, MANIFEST, JSON.stringify({ hooks: [{ name: "s", tier: "system" }] }, null, 2));

    const res = await guardrailsOn(repo.dir, {}, "test-project");
    expectShipped(res);

    const commit = offRailCommitFiles(repo);
    expect(commit.files).toEqual(expect.arrayContaining([IN_SCOPE, SYSTEM_HOOK, MANIFEST]));
    // "In the allowlist" is not enough — the hook tree must end CLEAN, or the
    // next ship inherits the churn.
    expect(porcelain(repo, ".routekit/hooks").trim()).toBe("");
    expect(res.unstagedOutOfScope).toEqual([]);
  });

  it("keeps hook paths out of the reported change count even though they are committed", async () => {
    // changedFiles stays the USER-WORK count: hook restore/deploy churn inflating
    // it is the defect backlog.fix.off-rail-commit-reports-committed-file-count
    // closed, and the artifact allowlist must not reopen it from the other side.
    repo = makeRepo();
    expect((await guardrailsOff(repo.dir, "t", "all", STORY_ID, "test-project")).ok).toBe(true);
    write(repo, IN_SCOPE, IN_SCOPE_V2);
    write(repo, SYSTEM_HOOK, "export default { v: 2 };\n");

    const res = await guardrailsOn(repo.dir, {}, "test-project");
    expectShipped(res);
    expect(res.changedFiles).toEqual([IN_SCOPE]);
    for (const f of res.changedFiles) expect(f).not.toMatch(/^\.routekit\/hooks\//);
  });

  it("commits the story note even though it is not in allowedFiles", async () => {
    repo = makeRepo();
    expect((await guardrailsOff(repo.dir, "t", "all", STORY_ID, "test-project")).ok).toBe(true);
    write(repo, IN_SCOPE, IN_SCOPE_V2);
    // backlog.fix.ship-refuses-story-changed-since-arch: the session's note edit sits in the ARCH-owned
    // section, outside the subject the ship re-checks, so the ship still reaches note admission.
    fs.appendFileSync(path.join(repo.dir, NOTE), "\n## ARCH Guidance\n\nSession scratch.\n");

    const res = await guardrailsOn(repo.dir, {}, "test-project");
    expectShipped(res);
    expect(offRailCommitFiles(repo).files).toContain(NOTE);
    expect(res.unstagedOutOfScope).toEqual([]);
  });

  it("commits the ship-OWNED .rks/ bookkeeping file when .rks/ is tracked", async () => {
    // RE-EXPRESSED, not deleted. This case used to write
    // `.rks/session-scratch.json` and assert it WAS committed — which passed only
    // because SHIP_ARTIFACT_PREFIXES carried a bare `".rks/"` prefix. That bare
    // prefix is exactly the a9093f0d leak and is now gone. The allowance itself is
    // still real and still required, so the case now asserts it against a path the
    // ship genuinely owns: the session log it writes itself during guardrailsOn.
    repo = makeRepo({ ignoreRks: false });
    expect((await guardrailsOff(repo.dir, "t", "all", STORY_ID, "test-project")).ok).toBe(true);
    write(repo, IN_SCOPE, IN_SCOPE_V2);

    const res = await guardrailsOn(repo.dir, {}, "test-project");
    expectShipped(res);
    expect(offRailCommitFiles(repo).files).toContain(SESSION_LOG);
    expect(res.unstagedOutOfScope).toEqual([]);
  });

  it("REGRESSION a9093f0d — a dirty .rks/prompts file is NOT swept into the commit", async () => {
    // The literal shape of the overage: the session for a9093f0d declared 5
    // allowedFiles and committed 9, four of them governor prompts under
    // `.rks/prompts/`. They were admitted by the bare `.rks/` prefix, staged (so
    // absent from unstagedPaths) and filtered out of the reconcile input (so
    // absent from violations) — invisible in BOTH reports.
    repo = makeRepo({ ignoreRks: false });
    expect((await guardrailsOff(repo.dir, "t", "all", STORY_ID, "test-project")).ok).toBe(true);
    write(repo, IN_SCOPE, IN_SCOPE_V2);
    write(repo, ".rks/prompts/governor-po.md", "# edited governor prompt\n");

    // backlog.feat.offrail-scope-enforced-both-ends (AC4): the dirty prompt now halts the ship.
    const res = await guardrailsOn(repo.dir, {}, "test-project");
    expectHalted(res, "out_of_scope_changes");
    expect(offRailCommitFiles(repo)).toBeNull();
    expect(res.unstagedOutOfScope).toContain(".rks/prompts/governor-po.md");
    // And the file is still on disk — left behind, not destroyed.
    expect(read(repo, ".rks/prompts/governor-po.md")).toContain("edited governor prompt");
  });

  it("a dirty .rks/project.json likewise halts the ship and is enumerated", async () => {
    repo = makeRepo({ ignoreRks: false });
    expect((await guardrailsOff(repo.dir, "t", "all", STORY_ID, "test-project")).ok).toBe(true);
    write(repo, IN_SCOPE, IN_SCOPE_V2);
    write(repo, ".rks/project.json", '{"projectId":"edited"}\n');

    const res = await guardrailsOn(repo.dir, {}, "test-project");
    expectHalted(res, "out_of_scope_changes");
    expect(offRailCommitFiles(repo)).toBeNull();
    expect(res.unstagedOutOfScope).toContain(".rks/project.json");
  });
});

describe("artifact admissions are disclosed, and the commit is fully accounted for", () => {
  let repo = null;
  afterEach(() => { if (repo) cleanup(repo.dir, repo.bare); repo = null; });

  it("names ship-owned committed paths outside allowedFiles on the RESPONSE", async () => {
    repo = makeRepo();
    expect((await guardrailsOff(repo.dir, "t", "all", STORY_ID, "test-project")).ok).toBe(true);
    write(repo, IN_SCOPE, IN_SCOPE_V2);
    write(repo, SYSTEM_HOOK, "export default { v: 2 };\n");

    const res = await guardrailsOn(repo.dir, {}, "test-project");
    expectShipped(res);
    // The hook IS committed (required) and IS named (previously invisible).
    expect(offRailCommitFiles(repo).files).toContain(SYSTEM_HOOK);
    expect(res.artifactAdmissions).toContain(SYSTEM_HOOK);
  });

  it("keeps artifact admissions OFF the shipSteps entry and out of violations", async () => {
    // The disclosure must not redden the shipSteps hook-purity pin in
    // tests/unit/guardrails-on-hook-sync-ordering.test.mjs, which filters every
    // shipStep with /hook|sync|drift/i and asserts zero matches.
    repo = makeRepo();
    expect((await guardrailsOff(repo.dir, "t", "all", STORY_ID, "test-project")).ok).toBe(true);
    write(repo, IN_SCOPE, IN_SCOPE_V2);
    write(repo, SYSTEM_HOOK, "export default { v: 2 };\n");

    const res = await guardrailsOn(repo.dir, {}, "test-project");
    expectShipped(res);
    const scope = (res.shipSteps || []).find((s) => s.step === "scope_reconcile");
    expect(scope.violations).toEqual([]);
    expect(scope.ok).toBe(true);
    expect("artifactAdmissions" in scope).toBe(false);
    for (const step of res.shipSteps || []) {
      expect(JSON.stringify(step)).not.toMatch(/hook|sync|drift/i);
    }
  });

  it("PRESENCE CONVENTION — a scoped ship with nothing admitted reports [], not nothing", async () => {
    // backlog.fix.post-ship-review-findings-batch, Finding 3.
    //
    // Under the old `.length > 0` guard this case produced NO key at all, so a
    // consumer could not tell "scoped ship, nothing admitted" from "field not
    // produced" — the reason the partition test above had to carry a `|| []`.
    // Goes red if that guard is restored.
    repo = makeRepo();
    expect((await guardrailsOff(repo.dir, "t", "all", STORY_ID, "test-project")).ok).toBe(true);
    // Touch ONLY an in-scope file: nothing to admit as a session artifact.
    write(repo, IN_SCOPE, IN_SCOPE_V2);

    const res = await guardrailsOn(repo.dir, {}, "test-project");
    expectShipped(res);

    // Key ABSENCE is what the old guard produced, and `toEqual([])` alone cannot
    // tell the two apart for an undefined value — the in-operator can.
    expect("artifactAdmissions" in res).toBe(true);
    expect(res.artifactAdmissions).toEqual([]);
  });

  it("ANTI-VACUITY — the empty case and a real admission are DIFFERENT results", async () => {
    // Without this, the case above would also pass against an implementation that
    // hardcoded `[]` on every ship, admissions or not.
    repo = makeRepo();
    expect((await guardrailsOff(repo.dir, "t", "all", STORY_ID, "test-project")).ok).toBe(true);
    write(repo, IN_SCOPE, IN_SCOPE_V2);
    write(repo, SYSTEM_HOOK, "export default { v: 2 };\n");

    const res = await guardrailsOn(repo.dir, {}, "test-project");
    expectShipped(res);
    expect("artifactAdmissions" in res).toBe(true);
    expect(res.artifactAdmissions.length).toBeGreaterThan(0);
    expect(res.artifactAdmissions).toContain(SYSTEM_HOOK);
  });

  it("THREE-SET PARTITION — every committed path is in exactly one report", async () => {
    repo = makeRepo({ ignoreRks: false });
    expect((await guardrailsOff(repo.dir, "t", "all", STORY_ID, "test-project")).ok).toBe(true);
    write(repo, IN_SCOPE, IN_SCOPE_V2);
    write(repo, SYSTEM_HOOK, "export default { v: 2 };\n");

    const res = await guardrailsOn(repo.dir, {}, "test-project");
    expectShipped(res);

    const committed = offRailCommitFiles(repo).files;
    const scope = (res.shipSteps || []).find((s) => s.step === "scope_reconcile");
    // NO `|| []`. The field is present on every scoped ship now, so a defensive
    // default here would hide a regression: if the disclosure went missing this
    // line would silently substitute an empty set and the partition below would
    // still "hold", counting the admitted path as in-scope.
    const admitted = res.artifactAdmissions;
    // NAMED, and BEFORE the dereference below. Without it a missing disclosure
    // surfaces as `Cannot read properties of undefined (reading 'includes')` from
    // the filter — a TypeError that names neither the field nor the invariant.
    // The run is red either way; this decides whether the failure explains
    // itself. `violations` keeps its `|| []` because it is genuinely optional,
    // whereas an absent artifactAdmissions must never pass as an empty set.
    expect(Array.isArray(admitted),
      "artifactAdmissions is absent from a scoped ship — the presence convention is broken")
      .toBe(true);
    const violations = scope.violations || [];
    const inScope = committed.filter(
      (f) => !admitted.includes(f) && !violations.includes(f),
    );

    // Exhaustive: nothing committed is unaccounted for.
    expect([...inScope, ...admitted, ...violations].sort()).toEqual([...committed].sort());
    // Disjoint: nothing is double-counted.
    for (const f of admitted) expect(violations).not.toContain(f);
    for (const f of admitted) expect(inScope).not.toContain(f);
    // Anti-vacuity: the admitted set is genuinely non-empty here.
    expect(admitted.length).toBeGreaterThan(0);
    expect(inScope).toContain(IN_SCOPE);
  });
});

describe("content-only remote — staging never admits rks-owned artifact paths", () => {
  // backlog.feat.content-only-remote.offrail-ship-admission. With
  // .rks/project.json `vcs.contentOnly: true` the session-artifact allowlist
  // shrinks to the story note alone: a dirty hook / manifest / .rks session file
  // is left in the worktree and enumerated, never staged.
  let repo = null;
  let warnSpy = null;
  afterEach(() => {
    if (warnSpy) { warnSpy.mockRestore(); warnSpy = null; }
    if (repo) cleanup(repo.dir, repo.bare);
    repo = null;
  });

  const HOOK_X = ".routekit/hooks/write/x.mjs";
  const PROJECT_JSON = path.join(".rks", "project.json");
  const writeContentOnlyFlag = (r, value = true) =>
    write(r, PROJECT_JSON, JSON.stringify({ vcs: { contentOnly: value } }, null, 2));

  /** Commit (and push) extra tracked paths on top of the baseline. */
  const commitTracked = (r, files) => {
    for (const [rel, body] of Object.entries(files)) write(r, rel, body);
    expect(git(r.dir, ["add", "--", ...Object.keys(files)]).status).toBe(0);
    expect(git(r.dir, ["commit", "-q", "-m", "chore: tracked fixture paths"]).status).toBe(0);
    expect(git(r.dir, ["push", "-q", "origin", "staging"]).status).toBe(0);
  };

  /** The ship's OWN commit tree — res.commitId, never HEAD (HEAD is the ship-note commit). */
  const commitTree = (r, sha) =>
    git(r.dir, ["show", "--name-only", "--format=", sha]).stdout.split("\n").map((l) => l.trim()).filter(Boolean);

  const warnCallsMentioning = (spy, needle) =>
    spy.mock.calls.map((args) => args.map(String).join(" ")).filter((m) => m.includes(needle));

  it("buildShipScope(contentOnly: true) leaves a tracked, modified .routekit/hooks path unstaged", () => {
    repo = makeRepo();
    commitTracked(repo, { [HOOK_X]: "export default { v: 1 };\n" });
    write(repo, HOOK_X, "export default { v: 2 };\n");
    write(repo, IN_SCOPE, IN_SCOPE_V2);
    fs.appendFileSync(path.join(repo.dir, NOTE), "\nSession scratch.\n");

    const scope = buildShipScope({ projectRoot: repo.dir, allowedFiles: [IN_SCOPE], notePath: NOTE, contentOnly: true });
    expect(scope.scoped).toBe(true);
    expect(scope.unstagedPaths).toContain(HOOK_X);
    expect(scope.stagePaths).not.toContain(HOOK_X);
    expect(scope.stagePaths).toEqual(expect.arrayContaining([IN_SCOPE, NOTE]));
  });

  it("buildShipScope(contentOnly: true) leaves the hooks manifest and the .rks session log unstaged", () => {
    repo = makeRepo({ ignoreRks: false });
    commitTracked(repo, { [SESSION_LOG]: '{"event":"baseline"}\n' });
    write(repo, MANIFEST, JSON.stringify({ hooks: [] }, null, 2));
    fs.appendFileSync(path.join(repo.dir, SESSION_LOG), '{"event":"session"}\n');
    write(repo, IN_SCOPE, IN_SCOPE_V2);

    const scope = buildShipScope({ projectRoot: repo.dir, allowedFiles: [IN_SCOPE], notePath: NOTE, contentOnly: true });
    expect(scope.unstagedPaths).toEqual(expect.arrayContaining([MANIFEST, SESSION_LOG]));
    expect(scope.stagePaths).not.toContain(MANIFEST);
    expect(scope.stagePaths).not.toContain(SESSION_LOG);
    expect(scope.stagePaths).toContain(IN_SCOPE);
  });

  it("buildShipScope with contentOnly omitted and false is identical, and still admits .routekit/hooks", () => {
    repo = makeRepo();
    commitTracked(repo, { [HOOK_X]: "export default { v: 1 };\n" });
    write(repo, HOOK_X, "export default { v: 2 };\n");
    write(repo, IN_SCOPE, IN_SCOPE_V2);

    const omitted = buildShipScope({ projectRoot: repo.dir, allowedFiles: [IN_SCOPE], notePath: NOTE });
    const off = buildShipScope({ projectRoot: repo.dir, allowedFiles: [IN_SCOPE], notePath: NOTE, contentOnly: false });
    expect(off).toEqual(omitted);
    expect(omitted.stagePaths).toContain(HOOK_X);
    expect(off.stagePaths).toContain(HOOK_X);
  });

  it("buildShipScope(contentOnly: true) keeps the exact no_scope shape for null and []", () => {
    repo = makeRepo();
    const NO_SCOPE = { scoped: false, reason: "no_scope", stagePaths: [], unstagedPaths: [] };
    const results = [null, []].map((allowedFiles) =>
      buildShipScope({ projectRoot: repo.dir, allowedFiles, contentOnly: true }));
    expect(results).toHaveLength(2);
    expect(results).toEqual([NO_SCOPE, NO_SCOPE]);
  });

  it("END TO END — a session hook change halts the ship, stays dirty, and is enumerated", async () => {
    repo = makeRepo();
    expect((await guardrailsOff(repo.dir, "t", "all", STORY_ID, "test-project")).ok).toBe(true);
    // Written AFTER guardrailsOff succeeds: guardrailsOff refuses a vcs.contentOnly project
    // (backlog.feat.content-only-remote.offrail-disabled), so the ship-path admission is reached
    // only when the flag lands mid-session.
    writeContentOnlyFlag(repo);
    write(repo, IN_SCOPE, IN_SCOPE_V2);
    write(repo, SYSTEM_HOOK, "export default { v: 2 };\n");
    // backlog.fix.ship-refuses-story-changed-since-arch: the note edit stays outside the re-checked subject.
    fs.appendFileSync(path.join(repo.dir, NOTE), "\n## ARCH Guidance\n\nSession scratch.\n");

    warnSpy = vi.spyOn(console, "warn");
    const before = shipBaseline(repo);
    const res = await guardrailsOn(repo.dir, {}, "test-project");
    // backlog.feat.offrail-scope-enforced-both-ends (AC4): RE-EXPRESSED. Under content-only the hook
    // change is not ship-owned, so it is out of scope and now halts the ship instead of being left out
    // of a commit that ships.
    expectHalted(res, "out_of_scope_changes");
    expectNothingShipped(repo, before);

    expect(porcelain(repo, SYSTEM_HOOK)).toContain(SYSTEM_HOOK);
    expect(read(repo, SYSTEM_HOOK)).toBe("export default { v: 2 };\n");
    expect(res.unstagedOutOfScope).toContain(SYSTEM_HOOK);
    // The in-scope file and the story note are not out of scope.
    expect(res.unstagedOutOfScope).not.toContain(IN_SCOPE);
    expect(res.unstagedOutOfScope).not.toContain(NOTE);

    expect(res.contentOnly).toBe(true);
    expect("contentOnlyReadError" in res).toBe(false);
    expect(warnCallsMentioning(warnSpy, "project.json")).toEqual([]);
  });

  it("a ship with no vcs.contentOnly reports contentOnly: false (present), no read error and no warning", async () => {
    repo = makeRepo();
    expect((await guardrailsOff(repo.dir, "t", "all", STORY_ID, "test-project")).ok).toBe(true);
    write(repo, IN_SCOPE, IN_SCOPE_V2);
    write(repo, SYSTEM_HOOK, "export default { v: 2 };\n");

    warnSpy = vi.spyOn(console, "warn");
    const res = await guardrailsOn(repo.dir, {}, "test-project");
    expectShipped(res);

    expect("contentOnly" in res).toBe(true);
    expect(res.contentOnly).toBe(false);
    expect("contentOnlyReadError" in res).toBe(false);
    expect(warnCallsMentioning(warnSpy, "project.json")).toEqual([]);
    // Today's admission: the hook change is committed and admitted.
    expect(commitTree(repo, res.commitId)).toContain(SYSTEM_HOOK);
    expect(res.artifactAdmissions).toContain(SYSTEM_HOOK);
  });

  it("an UNPARSEABLE project.json ships with today's admission and REPORTS the failure", async () => {
    repo = makeRepo();
    // No pre-guardrailsOff flag write: guardrailsOff refuses a vcs.contentOnly project
    // (backlog.feat.content-only-remote.offrail-disabled), and the file is overwritten below anyway.
    expect((await guardrailsOff(repo.dir, "t", "all", STORY_ID, "test-project")).ok).toBe(true);
    // Corrupted AFTER guardrailsOff and BEFORE guardrailsOn.
    write(repo, PROJECT_JSON, '{ "vcs": { "contentOnly": true ');
    write(repo, IN_SCOPE, IN_SCOPE_V2);
    write(repo, SYSTEM_HOOK, "export default { v: 2 };\n");

    warnSpy = vi.spyOn(console, "warn");
    let res;
    try {
      res = await guardrailsOn(repo.dir, {}, "test-project");
      const warned = warnCallsMentioning(warnSpy, "project.json");
      expect(warned).toHaveLength(1);
      expect(warned[0]).toMatch(/content-only admission was not applied/i);
    } finally {
      warnSpy.mockRestore();
      warnSpy = null;
    }
    expectShipped(res);

    expect(res.contentOnly).toBe(false);
    expect(typeof res.contentOnlyReadError).toBe("string");
    expect(res.contentOnlyReadError.length).toBeGreaterThan(0);
    expect(res.contentOnlyReadError).toContain("project.json");
    // Admitted exactly as on the no-flag fixture.
    expect(commitTree(repo, res.commitId)).toContain(SYSTEM_HOOK);
    expect(res.artifactAdmissions).toContain(SYSTEM_HOOK);
    expect(res.unstagedOutOfScope).not.toContain(SYSTEM_HOOK);
  });
});

// ─── backlog.feat.offrail-scope-enforced-both-ends ────────────────────────────

/**
 * Overwrite the story note with raw targetFiles YAML lines (for entries storyNote cannot express).
 * backlog.fix.anchor-only-edit-story-reaches-build: the note also approves IN_SCOPE_BASE -> IN_SCOPE_V2, so a row whose
 * raw entries declare the existing IN_SCOPE as an edit target is not refused at open as anchor_only_edit_target.
 */
function writeRawTargets(repo, yamlLines) {
  const approved = approvedNoteText({ edits: [{ path: IN_SCOPE, base: IN_SCOPE_BASE, written: IN_SCOPE_V2 }] });
  write(repo, NOTE, ["---", `id: "${STORY_ID}"`, 'phase: "arch-approved"', "targetFiles:", ...yamlLines, "---", "", "## Problem", "", approved].join("\n"));
}

/** guardrailsOff refused invalid_scope and opened nothing: hooks in place, no scope file, no session. */
function expectInvalidScopeOpenedNothing(repo, off) {
  expect(off.ok).toBe(false);
  expect(off.reason).toBe("invalid_scope");
  expect(fs.existsSync(path.join(repo.dir, ".routekit", "hooks.bak"))).toBe(false);
  expect(fs.existsSync(path.join(repo.dir, ".routekit", "hooks", "write", "w.mjs"))).toBe(true);
  expect(fs.existsSync(path.join(repo.dir, ".routekit", "hooks", "read", "r.mjs"))).toBe(true);
  expect(fs.existsSync(path.join(repo.dir, SCOPE_FILE))).toBe(false);
  expect(sessionLogEntries(repo)).toEqual([]);
}

describe("guardrails_off scope validation (invalid_scope)", () => {
  let repo = null;
  const extraDirs = [];
  afterEach(() => {
    if (repo) cleanup(repo.dir, repo.bare);
    repo = null;
    cleanup(...extraDirs.splice(0));
  });

  it("refuses an absolute targetFiles entry and opens no session", async () => {
    const abs = path.join(os.tmpdir(), "rks-abs-target.mjs");
    repo = makeRepo({ targetFiles: [abs] });
    const off = await guardrailsOff(repo.dir, "t", "all", STORY_ID, "test-project");
    expectInvalidScopeOpenedNothing(repo, off);
    expect(off.entries).toEqual([{ entry: abs, reason: "absolute path" }]);
  });

  it("refuses an entry with a dot-dot segment", async () => {
    repo = makeRepo({ targetFiles: ["packages/app/../../outside.mjs"] });
    const off = await guardrailsOff(repo.dir, "t", "all", STORY_ID, "test-project");
    expectInvalidScopeOpenedNothing(repo, off);
    expect(off.entries).toEqual([{ entry: "packages/app/../../outside.mjs", reason: "contains a .. segment" }]);
  });

  it("refuses an entry that resolves outside the root through a symlinked directory", async () => {
    repo = makeRepo({ targetFiles: ["packages/app/linked/x.mjs"] });
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "rks-scope-outside-"));
    extraDirs.push(outside);
    fs.symlinkSync(outside, path.join(repo.dir, "packages", "app", "linked"), "dir");

    const off = await guardrailsOff(repo.dir, "t", "all", STORY_ID, "test-project");
    expectInvalidScopeOpenedNothing(repo, off);
    expect(off.entries).toHaveLength(1);
    expect(off.entries[0].entry).toBe("packages/app/linked/x.mjs");
    expect(off.entries[0].reason).toMatch(/outside the project root/);
  });

  it("refuses entries containing each wildcard character", async () => {
    const WILDCARD_ENTRIES = ["packages/app/src/*.mjs", "packages/app/src/?.mjs", "packages/app/src/[ab].mjs"];
    const refusals = [];
    for (const entry of WILDCARD_ENTRIES) {
      repo = makeRepo({ targetFiles: [entry] });
      const off = await guardrailsOff(repo.dir, "t", "all", STORY_ID, "test-project");
      expectInvalidScopeOpenedNothing(repo, off);
      refusals.push(off.entries);
      cleanup(repo.dir, repo.bare);
      repo = null;
    }
    // Asserted once, outside the loop: all three entries were checked, and each refusal lists
    // exactly that one entry with a wildcard reason.
    expect(refusals).toHaveLength(WILDCARD_ENTRIES.length);
    expect(refusals).toEqual(WILDCARD_ENTRIES.map((entry) => [{ entry, reason: expect.stringMatching(/wildcard/) }]));
  });

  it("refuses an entry naming an existing directory", async () => {
    repo = makeRepo({ targetFiles: ["packages/app/src"] });
    const off = await guardrailsOff(repo.dir, "t", "all", STORY_ID, "test-project");
    expectInvalidScopeOpenedNothing(repo, off);
    expect(off.entries).toEqual([{ entry: "packages/app/src", reason: "names a directory, not a file" }]);
  });

  it("refuses an empty entry and a non-string entry", async () => {
    repo = makeRepo();
    writeRawTargets(repo, ['  - path: ""', '    op: "edit"', "  - path: 42", '    op: "edit"']);
    const off = await guardrailsOff(repo.dir, "t", "all", STORY_ID, "test-project");
    expectInvalidScopeOpenedNothing(repo, off);
    expect(off.entries).toEqual([
      { entry: "", reason: "empty path" },
      { entry: 42, reason: "not a string" },
    ]);
  });

  it("lists every offending entry with a reason", async () => {
    repo = makeRepo();
    writeRawTargets(repo, [
      `  - path: "${IN_SCOPE}"`,
      '    op: "edit"',
      '  - path: "/abs/x.mjs"',
      '    op: "edit"',
      '  - path: "../up.mjs"',
      '    op: "edit"',
      '  - path: "packages/app/src/*"',
      '    op: "edit"',
      '  - path: "packages/app"',
      '    op: "edit"',
    ]);
    const off = await guardrailsOff(repo.dir, "t", "all", STORY_ID, "test-project");
    expectInvalidScopeOpenedNothing(repo, off);
    expect(off.entries.map((e) => e.entry)).toEqual(["/abs/x.mjs", "../up.mjs", "packages/app/src/*", "packages/app"]);
    for (const e of off.entries) {
      expect(typeof e.reason).toBe("string");
      expect(e.reason.length).toBeGreaterThan(0);
      expect(off.message).toContain(JSON.stringify(e.entry));
    }
    expect(off.message).not.toContain(IN_SCOPE);
  });

  it("opens a valid scope with allowedFiles equal to targetFiles", async () => {
    const created = "packages/app/src/new-file.mjs";
    repo = makeRepo({ targetFiles: [IN_SCOPE, created] });
    const off = await guardrailsOff(repo.dir, "t", "all", STORY_ID, "test-project");
    expect(off.ok).toBe(true);
    const scope = JSON.parse(read(repo, SCOPE_FILE));
    expect(scope.allowedFiles).toEqual([IN_SCOPE, created]);
    expect(scope.writeMode).toBe("scoped");
    await guardrailsOn(repo.dir, { skipAutoShip: true }, "test-project");
  });

  // Review finding (fail closed): a targetFiles that cannot be read or parsed is refused, never skipped.

  it("refuses a note whose frontmatter cannot be parsed, at the story gate, and opens nothing", async () => {
    repo = makeRepo();
    write(repo, NOTE, ["---", `id: "${STORY_ID}"`, 'phase: "arch-approved"', "targetFiles: [unclosed", "---", "", "## Problem", ""].join("\n"));
    const off = await guardrailsOff(repo.dir, "t", "all", STORY_ID, "test-project");
    // The story gate parses the same note first and is the stricter, earlier refusal.
    expect(off.ok).toBe(false);
    expect(off.reason).toBe("story_note_unreadable");
    expect(fs.existsSync(path.join(repo.dir, ".routekit", "hooks.bak"))).toBe(false);
    expect(fs.existsSync(path.join(repo.dir, ".routekit", "hooks", "write", "w.mjs"))).toBe(true);
    expect(fs.existsSync(path.join(repo.dir, SCOPE_FILE))).toBe(false);
    expect(sessionLogEntries(repo)).toEqual([]);
  });

  it("refuses with invalid_scope when the note becomes unreadable after the story gate read it", async () => {
    repo = makeRepo();
    const notePath = path.join(repo.dir, NOTE);
    const realRead = fs.readFileSync;
    let noteReads = 0;
    const spy = vi.spyOn(fs, "readFileSync").mockImplementation((file, ...rest) => {
      if (typeof file === "string" && path.resolve(file) === notePath) {
        noteReads += 1;
        // The story gate's read succeeds; every later read of the note fails.
        // Read-order dependency: this fs.readFileSync mock assumes the story gate reads the
        // note exactly once before the scope read. If the gate's read count changes, a gate
        // read throws, the result becomes story_note_unreadable instead of invalid_scope and
        // this test fails; update the noteReads > 1 threshold to the gate's new read count.
        if (noteReads > 1) {
          const err = new Error(`EACCES: permission denied, open '${file}'`);
          err.code = "EACCES";
          throw err;
        }
      }
      return realRead.call(fs, file, ...rest);
    });
    let off;
    try {
      off = await guardrailsOff(repo.dir, "t", "all", STORY_ID, "test-project");
    } finally {
      spy.mockRestore();
    }
    expect(noteReads).toBeGreaterThanOrEqual(2);
    expectInvalidScopeOpenedNothing(repo, off);
    expect(off.entries).toEqual([]);
    expect(off.message).toMatch(/could not be read or parsed/);
    expect(off.message).toContain("EACCES");
  });

  it("refuses a targetFiles that is present but not a list", async () => {
    repo = makeRepo();
    write(repo, NOTE, ["---", `id: "${STORY_ID}"`, 'phase: "arch-approved"', `targetFiles: "${IN_SCOPE}"`, "---", "", "## Problem", ""].join("\n"));
    const off = await guardrailsOff(repo.dir, "t", "all", STORY_ID, "test-project");
    expectInvalidScopeOpenedNothing(repo, off);
    expect(off.entries).toEqual([{ entry: IN_SCOPE, reason: "targetFiles is not a list" }]);
  });

  it("scopes allowedFiles to exactly the entries the validator accepted, for string and object entries", async () => {
    const created = "packages/app/src/new-file.mjs";
    repo = makeRepo();
    writeRawTargets(repo, [`  - "${IN_SCOPE}"`, `  - path: "${created}"`, '    op: "create"']);
    const off = await guardrailsOff(repo.dir, "t", "all", STORY_ID, "test-project");
    expect(off.ok, JSON.stringify(off)).toBe(true);
    const audit = await import("../../packages/mcp-rks/src/server/guardrails-audit.mjs");
    const raw = audit.readStoryRawTargetFiles(repo.dir, STORY_ID);
    expect(raw.status).toBe("list");
    const { invalid, accepted } = audit.checkOffRailScopeEntries(repo.dir, raw.files);
    expect(invalid).toEqual([]);
    expect(accepted).toEqual([IN_SCOPE, created]);
    expect(off.allowedFiles).toEqual(accepted);
    expect(JSON.parse(read(repo, SCOPE_FILE)).allowedFiles).toEqual(accepted);
    await guardrailsOn(repo.dir, { skipAutoShip: true }, "test-project");
  });

  it("opens a story with a duplicate string entry and a path-keyed object entry, scoping allowedFiles to the validator's accepted list", async () => {
    const created = "packages/app/src/new-file.mjs";
    repo = makeRepo();
    writeRawTargets(repo, [`  - "${IN_SCOPE}"`, `  - "${IN_SCOPE}"`, `  - path: "${created}"`, '    op: "create"']);
    const off = await guardrailsOff(repo.dir, "t", "all", STORY_ID, "test-project");
    expect(off.ok, JSON.stringify(off)).toBe(true);
    const audit = await import("../../packages/mcp-rks/src/server/guardrails-audit.mjs");
    const raw = audit.readStoryRawTargetFiles(repo.dir, STORY_ID);
    expect(raw.status).toBe("list");
    const { invalid, accepted } = audit.checkOffRailScopeEntries(repo.dir, raw.files);
    expect(invalid).toEqual([]);
    // The duplicate is kept and the story order is kept: neither reader deduplicates or reorders.
    expect(accepted).toEqual([IN_SCOPE, IN_SCOPE, created]);
    expect(off.allowedFiles).toEqual(accepted);
    expect(JSON.parse(read(repo, SCOPE_FILE)).allowedFiles).toEqual([IN_SCOPE, IN_SCOPE, created]);
    await guardrailsOn(repo.dir, { skipAutoShip: true }, "test-project");
  });

  it("refuses with invalid_scope naming both lists when the normalised targetFiles disagree in order with the validated list, and opens nothing", async () => {
    const created = "packages/app/src/new-file.mjs";
    repo = makeRepo();
    writeRawTargets(repo, [`  - "${IN_SCOPE}"`, `  - "${IN_SCOPE}"`, `  - path: "${created}"`, '    op: "create"']);
    const audit = await import("../../packages/mcp-rks/src/server/guardrails-audit.mjs");
    const raw = audit.readStoryRawTargetFiles(repo.dir, STORY_ID);
    expect(raw.status).toBe("list");
    const { invalid, accepted } = audit.checkOffRailScopeEntries(repo.dir, raw.files);
    expect(invalid).toEqual([]);
    expect(accepted).toEqual([IN_SCOPE, IN_SCOPE, created]);

    // A reorder of the same members: same length, same sorted members, different element-wise.
    // A length-only or set comparison at the drift check would let this session open.
    const forced = [...accepted].reverse();
    expect(forced).toHaveLength(accepted.length);
    expect([...forced].sort()).toEqual([...accepted].sort());
    expect(forced).not.toEqual(accepted);

    const actual = await vi.importActual("../../packages/mcp-rks/src/shared/normalize-target-files.mjs");
    normalizeTargetFiles.mockClear();
    normalizeTargetFiles.mockImplementation((tf) => actual.normalizeTargetFiles(tf).reverse());
    let off;
    try {
      off = await guardrailsOff(repo.dir, "t", "all", STORY_ID, "test-project");
    } finally {
      // Back to the real implementation, so no other test in the file sees a changed normaliser.
      normalizeTargetFiles.mockImplementation(actual.normalizeTargetFiles);
    }
    expect(normalizeTargetFiles).toHaveBeenCalled();
    expectInvalidScopeOpenedNothing(repo, off);
    expect(off.entries).toEqual([]);
    expect(off.message).toContain(JSON.stringify(accepted));
    expect(off.message).toContain(JSON.stringify(forced));
    expect(off.message).toContain("disagree");
    expect(off.message).toContain("ambiguous");
  });

  it("refuses object entries keyed by file, name or target, and a null path beside an alias, naming the missing path key", async () => {
    repo = makeRepo();
    const audit = await import("../../packages/mcp-rks/src/server/guardrails-audit.mjs");
    const entries = [{ file: IN_SCOPE }, { name: IN_SCOPE }, { target: IN_SCOPE }, { path: null, file: IN_SCOPE }];
    const { invalid, accepted } = audit.checkOffRailScopeEntries(repo.dir, entries);
    expect(accepted).toEqual([]);
    expect(invalid).toHaveLength(entries.length);
    expect(invalid[0].reason).toContain("no string path key");
    expect(invalid[0].reason).toContain("(has: file)");
    expect(invalid[1].reason).toContain("no string path key");
    expect(invalid[1].reason).toContain("(has: name)");
    expect(invalid[2].reason).toContain("no string path key");
    expect(invalid[2].reason).toContain("(has: target)");
    expect(invalid[3].reason).toContain("no string path key");
    expect(invalid[3].reason).toContain("(has: file)");
  });

  it("refuses a story whose targetFiles entry is keyed by file with invalid_scope and opens nothing", async () => {
    repo = makeRepo();
    writeRawTargets(repo, [`  - file: "${IN_SCOPE}"`, '    op: "edit"']);
    const off = await guardrailsOff(repo.dir, "t", "all", STORY_ID, "test-project");
    expectInvalidScopeOpenedNothing(repo, off);
    expect(off.entries).toHaveLength(1);
    expect(off.entries[0].reason).toContain("no string path key");
    expect(off.entries[0].reason).toContain("(has: file)");
  });

  it("reads a missing note as unreadable, never as an empty scope", async () => {
    repo = makeRepo();
    const audit = await import("../../packages/mcp-rks/src/server/guardrails-audit.mjs");
    const raw = audit.readStoryRawTargetFiles(repo.dir, "backlog.feat.no-such-story");
    expect(raw.status).toBe("unreadable");
    expect(raw.error).toMatch(/does not exist/);
  });
});

describe("guardrails_on out-of-scope changes halt (out_of_scope_changes)", () => {
  let repo = null;
  beforeEach(() => { repo = makeRepo(); });
  afterEach(() => { if (repo) cleanup(repo.dir, repo.bare); repo = null; });

  const TRACKED_OOS = "docs/readme.md";
  const trackOutOfScope = () => {
    write(repo, TRACKED_OOS, "original\n");
    expect(git(repo.dir, ["add", "--", TRACKED_OOS]).status).toBe(0);
    expect(git(repo.dir, ["commit", "-q", "-m", "chore: tracked out-of-scope file"]).status).toBe(0);
    expect(git(repo.dir, ["push", "-q", "origin", "staging"]).status).toBe(0);
  };

  it("halts and lists every out-of-scope path", async () => {
    trackOutOfScope();
    expect((await guardrailsOff(repo.dir, "t", "all", STORY_ID, "test-project")).ok).toBe(true);
    write(repo, IN_SCOPE, IN_SCOPE_V2);
    write(repo, "rogue-a.mjs", "a\n");
    write(repo, "nested/rogue-b.mjs", "b\n");
    write(repo, TRACKED_OOS, "edited\n");

    const res = await guardrailsOn(repo.dir, {}, "test-project");
    expectHalted(res, "out_of_scope_changes");
    const expected = [TRACKED_OOS, "nested/rogue-b.mjs", "rogue-a.mjs"];
    expect([...res.unstagedOutOfScope].sort()).toEqual(expected);
    for (const p of expected) expect(res.message).toContain(p);
    expect(res.message).not.toContain(IN_SCOPE);
  });

  it("commits, pushes and merges nothing and preserves the worktree", async () => {
    expect((await guardrailsOff(repo.dir, "t", "all", STORY_ID, "test-project")).ok).toBe(true);
    write(repo, IN_SCOPE, IN_SCOPE_V2);
    write(repo, "rogue.mjs", "rogue\n");
    const before = shipBaseline(repo);
    const statusBefore = porcelain(repo, IN_SCOPE, "rogue.mjs");

    const res = await guardrailsOn(repo.dir, {}, "test-project");
    expectHalted(res, "out_of_scope_changes");
    expectNothingShipped(repo, before);
    expect(git(repo.dir, ["diff", "--cached", "--name-only"]).stdout.trim()).toBe("");
    expect(porcelain(repo, IN_SCOPE, "rogue.mjs")).toBe(statusBefore);
    expect(read(repo, IN_SCOPE)).toBe(IN_SCOPE_V2);
    expect(read(repo, "rogue.mjs")).toBe("rogue\n");
  });

  it("halts on a modified tracked file outside scope and keeps the edit", async () => {
    trackOutOfScope();
    expect((await guardrailsOff(repo.dir, "t", "all", STORY_ID, "test-project")).ok).toBe(true);
    write(repo, IN_SCOPE, IN_SCOPE_V2);
    write(repo, TRACKED_OOS, "edited\n");
    const before = shipBaseline(repo);

    const res = await guardrailsOn(repo.dir, {}, "test-project");
    expectHalted(res, "out_of_scope_changes");
    expect(res.unstagedOutOfScope).toEqual([TRACKED_OOS]);
    expectNothingShipped(repo, before);
    expect(read(repo, TRACKED_OOS)).toBe("edited\n");
    expect(porcelain(repo, TRACKED_OOS)).toMatch(/^ M docs\/readme\.md$/m);
  });

  it("halts on an out-of-scope path pre-staged in the index", async () => {
    expect((await guardrailsOff(repo.dir, "t", "all", STORY_ID, "test-project")).ok).toBe(true);
    write(repo, IN_SCOPE, IN_SCOPE_V2);
    write(repo, "smuggled.mjs", "smuggled\n");
    expect(git(repo.dir, ["add", "--", "smuggled.mjs"]).status).toBe(0);
    const before = shipBaseline(repo);

    const res = await guardrailsOn(repo.dir, {}, "test-project");
    expectHalted(res, "out_of_scope_changes");
    expect(res.unstagedOutOfScope).toEqual(["smuggled.mjs"]);
    expectNothingShipped(repo, before);
    // Left exactly as the session staged it.
    expect(porcelain(repo, "smuggled.mjs")).toMatch(/^A  smuggled\.mjs$/m);
  });

  it("ship-owned artifact paths do not trigger the halt", async () => {
    expect((await guardrailsOff(repo.dir, "t", "all", STORY_ID, "test-project")).ok).toBe(true);
    write(repo, IN_SCOPE, IN_SCOPE_V2);
    write(repo, SYSTEM_HOOK, "export default { v: 2 };\n");
    // backlog.fix.ship-refuses-story-changed-since-arch: the note edit stays outside the re-checked subject.
    fs.appendFileSync(path.join(repo.dir, NOTE), "\n## ARCH Guidance\n\nSession scratch.\n");

    const res = await guardrailsOn(repo.dir, {}, "test-project");
    expectShipped(res);
    expect(res.haltReason).toBeUndefined();
    expect(res.unstagedOutOfScope).toEqual([]);
    expect(offRailCommitFiles(repo).files).toEqual(expect.arrayContaining([IN_SCOPE, SYSTEM_HOOK, NOTE]));
  });

  it("restores the hooks after the halt", async () => {
    expect((await guardrailsOff(repo.dir, "t", "all", STORY_ID, "test-project")).ok).toBe(true);
    expect(fs.existsSync(path.join(repo.dir, ".routekit", "hooks", "write", "w.mjs"))).toBe(false);
    write(repo, IN_SCOPE, IN_SCOPE_V2);
    write(repo, "rogue.mjs", "rogue\n");

    const res = await guardrailsOn(repo.dir, {}, "test-project");
    expectHalted(res, "out_of_scope_changes");
    expect(res.hooksRestored).toBe(true);
    expect(fs.existsSync(path.join(repo.dir, ".routekit", "hooks", "write", "w.mjs"))).toBe(true);
    expect(fs.existsSync(path.join(repo.dir, ".routekit", "hooks", "read", "r.mjs"))).toBe(true);
    expect(fs.existsSync(path.join(repo.dir, SCOPE_FILE))).toBe(false);
  });

  it("an all-in-scope session ships with no out-of-scope paths and no violations", async () => {
    expect((await guardrailsOff(repo.dir, "t", "all", STORY_ID, "test-project")).ok).toBe(true);
    write(repo, IN_SCOPE, IN_SCOPE_V2);

    const res = await guardrailsOn(repo.dir, {}, "test-project");
    expectShipped(res);
    expect(res.haltReason).toBeUndefined();
    expect(res.unstagedOutOfScope).toEqual([]);
    const scope = (res.shipSteps || []).find((s) => s.step === "scope_reconcile");
    expect(scope.violations).toEqual([]);
    expect(offRailCommitFiles(repo).files).toContain(IN_SCOPE);
  });
});

describe("guardrails_on generated-file render gate (generated_file_not_rendered)", () => {
  // backlog.fix.offrail-admits-rendered-cursor-hooks-json (AC8-AC12, AC15, AC17). Fixtures are temp git repos
  // with a bare temp origin; HOME is a temp dir for every spawn this describe makes or causes.
  const SETTINGS_REL = ".claude/settings.json";
  const HOOKS_REL = ".cursor/hooks.json";
  const GENERATOR_REL = "scripts/sync-cursor-hooks.mjs";
  const REPO_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..", "..");
  const group = (matcher, command) => ({ matcher, hooks: [{ type: "command", command }] });
  const BASE_SETTINGS = { hooks: { PreToolUse: [group("Edit|Write", "node .routekit/hooks/write/w.mjs")], PostToolUse: [] } };
  const NEW_SETTINGS = {
    hooks: { PreToolUse: [group("Edit|Write", "node .routekit/hooks/write/w.mjs")], PostToolUse: [group("Read|Grep|Glob", "node .routekit/hooks/read/r.mjs")] },
  };
  const USER_ENTRY = { command: "node tools/my-own-cursor-hook.mjs", failClosed: false };
  const TARGETS = [IN_SCOPE, SETTINGS_REL, HOOKS_REL];

  let actual;
  let savedHome;
  let savedProfileXdg = null;
  const made = [];

  beforeEach(async () => {
    actual = await vi.importActual("../../scripts/sync-cursor-hooks.mjs");
    savedHome = process.env.HOME;
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "rks-render-gate-home-"));
    made.push(home);
    process.env.HOME = home;
    // backlog.fix.offrail-scoped-staging-spawn-env-isolation: USERPROFILE and XDG_CONFIG_HOME follow this row's
    // temp HOME too, so a spawn this describe makes or causes that inherits process.env gets this row's values for
    // both, not the file-level ones. The render-gate temp HOME row observes process.env, not a spawn's environment.
    savedProfileXdg = { USERPROFILE: process.env.USERPROFILE, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME };
    process.env.USERPROFILE = home;
    process.env.XDG_CONFIG_HOME = path.join(home, ".config");
    fs.mkdirSync(process.env.XDG_CONFIG_HOME);
    ctlRender.guardClear = true;
    ctlRender.importFail = false;
  });
  afterEach(() => {
    ctlRender.guardClear = false;
    ctlRender.importFail = false;
    ctlRender.render?.mockClear();
    if (savedHome === undefined) delete process.env.HOME; else process.env.HOME = savedHome;
    for (const [key, value] of Object.entries(savedProfileXdg || {})) setEnvVar(key, value);
    savedProfileXdg = null;
    while (made.length) cleanup(made.pop());
  });

  const settingsText = (s) => JSON.stringify(s, null, 2) + "\n";
  /** The true render of `settings` seeded from `seed`, computed in a throwaway root (never the fixture). */
  function trueRender(settings, seed) {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "rks-render-gate-render-"));
    made.push(tmpRoot);
    fs.mkdirSync(path.join(tmpRoot, ".claude"), { recursive: true });
    fs.writeFileSync(path.join(tmpRoot, SETTINGS_REL), settingsText(settings));
    const r = actual.renderShellCursorHooks({ repoRoot: tmpRoot, seed });
    expect(r.status).toBe("rendered");
    return r.bytes;
  }
  function withUserEntry(bytes) {
    const parsed = JSON.parse(bytes.toString("utf8"));
    parsed.hooks.preToolUse = [...(parsed.hooks.preToolUse || []), USER_ENTRY];
    return Buffer.from(JSON.stringify(parsed, null, 2) + "\n", "utf8");
  }
  /** The render of `settings` that keeps a non-rks entry added to `bytes` (a fixed point of --check). */
  const renderWithUserEntry = (settings, bytes) => trueRender(settings, withUserEntry(bytes));

  /**
   * A fixture whose baseline commit holds the generator, BASE_SETTINGS and `baselineHooks` (default: the true
   * render of BASE_SETTINGS from no seed), with an off-rail session open on `targets`.
   */
  // backlog.fix.offrail-fixture-approved-blocks-scoped-staging: `approved(startHooks)` returns the
  // { path, base, written } entries the note approves, computed from the baseline bytes before the baseline
  // commit below. The default approves BASE_SETTINGS -> NEW_SETTINGS and the true render seeded from the baseline.
  // `ops` overrides a target's op, and `creates` lists the { path, written } exact create blocks for targets that
  // are absent at the session start commit (AC4). `open: false` is for the approval probe only: it stops before
  // guardrailsOff, so no session is left open, and the session start commit is then HEAD.
  const defaultApproved = (startHooks) => [
    { path: SETTINGS_REL, base: settingsText(BASE_SETTINGS), written: settingsText(NEW_SETTINGS) },
    ...(startHooks === null ? [] : [{
      path: HOOKS_REL,
      base: Buffer.from(startHooks).toString("utf8"),
      written: Buffer.from(trueRender(NEW_SETTINGS, startHooks)).toString("utf8"),
    }]),
  ];
  async function sessionRepo({ targets = TARGETS, baselineHooks, generator, noBaselineHooks = false, approved = defaultApproved, ops = {}, creates = [], open = true } = {}) {
    const repo = makeRepo({ targetFiles: targets });
    made.push(repo.dir, repo.bare);
    write(repo, SETTINGS_REL, settingsText(BASE_SETTINGS));
    fs.mkdirSync(path.join(repo.dir, "scripts"), { recursive: true });
    if (generator) fs.writeFileSync(path.join(repo.dir, GENERATOR_REL), generator);
    else fs.copyFileSync(path.join(REPO_ROOT, GENERATOR_REL), path.join(repo.dir, GENERATOR_REL));
    if (!noBaselineHooks) {
      const hooks = baselineHooks ?? trueRender(BASE_SETTINGS, null);
      fs.mkdirSync(path.join(repo.dir, ".cursor"), { recursive: true });
      fs.writeFileSync(path.join(repo.dir, HOOKS_REL), hooks);
    }
    {
      const baseline = noBaselineHooks ? null : fs.readFileSync(path.join(repo.dir, HOOKS_REL));
      // No render-gate session writes IN_SCOPE (only AC12's separate makeRepo session does). It stays a target: the
      // fixture project has no offRail config, and guardrailsOff's default core check admits a session only when some
      // target starts with a core prefix (packages/), which .claude/ and .cursor/ paths do not.
      // backlog.fix.anchor-only-edit-story-reaches-build: as an existing op "edit" target IN_SCOPE needs an approved
      // change, or guardrailsOff refuses the session as anchor_only_edit_target, so the note also approves the makeRepo
      // change IN_SCOPE_BASE -> IN_SCOPE_V2. The ship checks only changed edit targets, so a row that leaves IN_SCOPE
      // unwritten is not halted for it.
      const edits = [...approved(baseline), { path: IN_SCOPE, base: IN_SCOPE_BASE, written: IN_SCOPE_V2 }]
        .filter((e) => targets.includes(e.path));
      fs.writeFileSync(
        path.join(repo.dir, "notes", `${STORY_ID}.md`),
        storyNote(STORY_ID, targets, { ops, approved: approvedNoteText({ edits, creates }) }),
      );
    }
    git(repo.dir, ["add", "-A"]);
    git(repo.dir, ["commit", "-q", "-m", "chore: generated hooks baseline"]);
    git(repo.dir, ["push", "-q", "origin", "staging"]);
    if (open) {
      const off = await guardrailsOff(repo.dir, "t", "all", STORY_ID, "test-project");
      expect(off.ok, JSON.stringify({ reason: off.reason, message: off.message })).toBe(true);
    }
    const startCommit = git(repo.dir, ["rev-parse", "HEAD"]).stdout.trim();
    const startHooks = noBaselineHooks ? null : Buffer.from(git(repo.dir, ["show", `${startCommit}:${HOOKS_REL}`]).stdout, "utf8");
    return { repo, startCommit, startHooks };
  }

  /** Writes NEW_SETTINGS and the true render seeded from the session start bytes. */
  function writeTrueRender(s) {
    write(s.repo, SETTINGS_REL, settingsText(NEW_SETTINGS));
    const bytes = trueRender(NEW_SETTINGS, s.startHooks);
    fs.writeFileSync(path.join(s.repo.dir, HOOKS_REL), bytes);
    return bytes;
  }
  /** A copy of `bytes` with the first "failClosed" f toggled in case: the one-byte hand edit of AC9, AC15 and AC4. */
  function flippedBytes(bytes) {
    const b = Buffer.from(bytes);
    const i = b.indexOf(Buffer.from("failClosed"));
    b[i] = b[i] === 0x66 ? 0x46 : 0x66;
    return b;
  }
  // backlog.fix.offrail-fixture-approved-blocks-scoped-staging: approvals for rows whose hooks bytes are not the
  // true render, each computed from the baseline bytes before the baseline commit, like defaultApproved.
  const withHooksWritten = (startHooks, written) => defaultApproved(startHooks).map((e) =>
    (e.path === HOOKS_REL ? { ...e, written: Buffer.from(written).toString("utf8") } : e));
  /** NEW_SETTINGS and the true render with one byte flipped (AC9 one-byte, AC15 and its negative control). */
  const flippedApproved = (startHooks) => withHooksWritten(startHooks, flippedBytes(trueRender(NEW_SETTINGS, startHooks)));
  /** NEW_SETTINGS and the render that keeps a non-rks entry (AC9 non-rks entry, AC17). */
  const userEntryApproved = (startHooks) =>
    withHooksWritten(startHooks, renderWithUserEntry(NEW_SETTINGS, trueRender(NEW_SETTINGS, startHooks)));
  // backlog.fix.anchor-only-edit-story-reaches-build: AC10 no longer has its own approval. A settings-only note leaves
  // the existing op "edit" target .cursor/hooks.json with no approved change, which guardrailsOff refuses as
  // anchor_only_edit_target. AC10 uses defaultApproved, which approves the true render, and its row does not write it:
  // the story approved the render and the session left it stale. The ship checks only changed edit targets.
  /** AC4: .cursor/hooks.json is absent at the session start commit, so it is op "create" with an exact create block. */
  const AC4_OPS = { [HOOKS_REL]: "create" };
  /** AC4's create block: the true render of NEW_SETTINGS from a null seed, with one byte flipped when `flip`. */
  const ac4Creates = (flip) => {
    const rendered = trueRender(NEW_SETTINGS, null);
    return [{ path: HOOKS_REL, written: Buffer.from(flip ? flippedBytes(rendered) : rendered).toString("utf8") }];
  };
  /** What both AC4 sessions write: NEW_SETTINGS, and the true render from a null seed into the absent hooks file. */
  const writeAc4 = (s) => {
    write(s.repo, SETTINGS_REL, settingsText(NEW_SETTINGS));
    write(s.repo, HOOKS_REL, trueRender(NEW_SETTINGS, null));
  };
  function flipOneByte(repo) {
    const p = path.join(repo.dir, HOOKS_REL);
    fs.writeFileSync(p, flippedBytes(fs.readFileSync(p)));
  }
  const observe = (repo) => ({
    originTip: originTip(repo.bare),
    localTip: git(repo.dir, ["rev-parse", "staging"]).stdout.trim(),
    head: git(repo.dir, ["rev-parse", "--abbrev-ref", "HEAD"]).stdout.trim(),
    branches: git(repo.dir, ["branch", "--list"]).stdout,
  });
  const bytesOf = (repo) => ({
    settings: fs.readFileSync(path.join(repo.dir, SETTINGS_REL)).toString("base64"),
    hooks: fs.existsSync(path.join(repo.dir, HOOKS_REL)) ? fs.readFileSync(path.join(repo.dir, HOOKS_REL)).toString("base64") : null,
  });
  const staged = (repo) => git(repo.dir, ["diff", "--cached", "--name-only"]).stdout;
  const on = (repo) => guardrailsOn(repo.dir, {}, "test-project");

  /** Halted by the render gate before anything moved; the worktree bytes are those before the call. */
  function expectRenderHalt(res, repo, before, worktree) {
    expectHalted(res, "generated_file_not_rendered");
    expect(res.message).toContain(HOOKS_REL);
    expect(observe(repo)).toEqual(before);
    expect(staged(repo)).toBe("");
    expect(offRailCommitFiles(repo)).toBeNull();
    if (worktree) expect(bytesOf(repo)).toEqual(worktree);
  }

  // backlog.fix.offrail-scoped-staging-spawn-env-isolation: the render-gate temp HOME row (AC7). It checks, in this one
  // row, that the render-gate beforeEach gave it its own temp HOME, USERPROFILE and existing XDG_CONFIG_HOME.
  it("render-gate temp HOME - the row runs under the describe's own temp HOME, with USERPROFILE equal to it and XDG_CONFIG_HOME its existing .config dir", () => {
    // This row pins the describe's temp HOME: it runs under the describe's own temp HOME, not the file-level one,
    // with USERPROFILE equal to it and XDG_CONFIG_HOME its existing .config dir, and the describe saved the
    // file-level values its afterEach is written to restore (the restore itself is not observed here).
    const rowEnv = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME };
    const rowXdgIsDir = typeof rowEnv.XDG_CONFIG_HOME === "string" && fs.existsSync(rowEnv.XDG_CONFIG_HOME) && fs.statSync(rowEnv.XDG_CONFIG_HOME).isDirectory();
    const madeAtStart = [...made];
    expect([typeof rowEnv.HOME, typeof fileHome]).toEqual(["string", "string"]);
    expect(rowEnv.USERPROFILE).toBe(rowEnv.HOME);
    // rowEnv.HOME !== fileHome and rowEnv.HOME !== MODULE_LOAD_HOME restate AC7; they are not independent observations.
    // The rks-render-gate-home- prefix check in the same array already rules out fileHome (prefix
    // rks-scoped-staging-home-), and a fresh mkdtemp dir is not the module-load HOME.
    expect([isUnder(os.tmpdir(), rowEnv.HOME), rowEnv.HOME !== fileHome, rowEnv.HOME !== MODULE_LOAD_HOME, path.basename(rowEnv.HOME).startsWith("rks-render-gate-home-")]).toEqual([true, true, true, true]);
    expect(madeAtStart).toEqual([rowEnv.HOME]);
    expect(rowEnv.XDG_CONFIG_HOME).toBe(path.join(rowEnv.HOME, ".config"));
    expect(rowXdgIsDir).toBe(true);
    expect([savedHome, savedProfileXdg]).toEqual([fileHome, { USERPROFILE: fileHome, XDG_CONFIG_HOME: path.join(fileHome, ".config") }]);
  });

  it("approval probe - every sessionRepo approval reproduces the bytes its row writes and a wrong approval is caught", async () => {
    // backlog.fix.offrail-fixture-approved-blocks-scoped-staging: one case per sessionRepo approval the rows use, each
    // built with open: false and followed by its rows' own writes. approvalProbeAt reads the note at the session start
    // commit; every comparison runs after the loop, on the raw values it collected.
    const userEntryBaseline = renderWithUserEntry(BASE_SETTINGS, trueRender(BASE_SETTINGS, null));
    const cases = [
      { name: "default (AC8, AC11, AC12 wired, AC2, AC17 control)", opts: {}, act: (s) => { writeTrueRender(s); } },
      { name: "default, user entry in the baseline (AC9 control)", opts: { baselineHooks: userEntryBaseline }, act: (s) => { writeTrueRender(s); } },
      { name: "flippedApproved (AC9 one-byte, AC15)", opts: { approved: flippedApproved }, act: (s) => { writeTrueRender(s); flipOneByte(s.repo); } },
      { name: "userEntryApproved (AC9 non-rks entry, AC17)", opts: { approved: userEntryApproved }, act: (s) => { write(s.repo, SETTINGS_REL, settingsText(NEW_SETTINGS)); write(s.repo, HOOKS_REL, renderWithUserEntry(NEW_SETTINGS, trueRender(NEW_SETTINGS, s.startHooks))); } },
      { name: "default, hooks render left unwritten (AC10)", opts: {}, act: (s) => { write(s.repo, SETTINGS_REL, settingsText(NEW_SETTINGS)); } },
      { name: "AC4 create", opts: { noBaselineHooks: true, ops: AC4_OPS, creates: ac4Creates(false) }, act: (s) => { writeAc4(s); } },
      { name: "AC4 create, flipped (AC4 negative control)", opts: { noBaselineHooks: true, ops: AC4_OPS, creates: ac4Creates(true) }, act: (s) => { writeAc4(s); flipOneByte(s.repo); } },
    ];
    const results = [];
    for (const c of cases) {
      const s = await sessionRepo({ ...c.opts, open: false });
      c.act(s);
      results.push({ name: c.name, ...approvalProbeAt(s.repo, s.startCommit, [SETTINGS_REL, HOOKS_REL]) });
    }
    // Negative control: the default note (the true render) against a worktree whose hooks file has one byte flipped.
    const neg = await sessionRepo({ open: false });
    writeTrueRender(neg);
    flipOneByte(neg.repo);
    const negative = approvalProbeAt(neg.repo, neg.startCommit, [SETTINGS_REL, HOOKS_REL]);
    const allBlocks = results.flatMap((r) => r.blocks);
    const targets = results.flatMap((r) => r.targets);
    expect(results).toHaveLength(7);
    expect(results.map((r) => r.name)).toEqual(cases.map((c) => c.name));
    expect(results.map((r) => r.noteStatus)).toEqual([0, 0, 0, 0, 0, 0, 0]);
    // Every entry extractExplicitEdits returns, by file and raw source, in its own order: Pattern 4's create_file_block
    // entries come before the @@ pass's at_marker_block entries, so both AC4 cases list the hooks create block first.
    // backlog.fix.anchor-only-edit-story-reaches-build: every sessionRepo note also approves IN_SCOPE (its last edit
    // block), and the AC10 case now approves the hooks render, so each case lists its IN_SCOPE at_marker_block too.
    expect(results.map((r) => r.blocks.map((b) => [b.file, b.source]))).toEqual([
      [[SETTINGS_REL, AT_MARKER_SOURCE], [HOOKS_REL, AT_MARKER_SOURCE], [IN_SCOPE, AT_MARKER_SOURCE]],
      [[SETTINGS_REL, AT_MARKER_SOURCE], [HOOKS_REL, AT_MARKER_SOURCE], [IN_SCOPE, AT_MARKER_SOURCE]],
      [[SETTINGS_REL, AT_MARKER_SOURCE], [HOOKS_REL, AT_MARKER_SOURCE], [IN_SCOPE, AT_MARKER_SOURCE]],
      [[SETTINGS_REL, AT_MARKER_SOURCE], [HOOKS_REL, AT_MARKER_SOURCE], [IN_SCOPE, AT_MARKER_SOURCE]],
      [[SETTINGS_REL, AT_MARKER_SOURCE], [HOOKS_REL, AT_MARKER_SOURCE], [IN_SCOPE, AT_MARKER_SOURCE]],
      [[HOOKS_REL, CREATE_FILE_SOURCE], [SETTINGS_REL, AT_MARKER_SOURCE], [IN_SCOPE, AT_MARKER_SOURCE]],
      [[HOOKS_REL, CREATE_FILE_SOURCE], [SETTINGS_REL, AT_MARKER_SOURCE], [IN_SCOPE, AT_MARKER_SOURCE]],
    ]);
    expect(results.map((r) => r.searchMarkerLines)).toEqual([3, 3, 3, 3, 3, 2, 2]);
    const atBlocks = allBlocks.filter((b) => b.source === AT_MARKER_SOURCE);
    expect(atBlocks.map((b) => [typeof b.search, typeof b.replace, b.action, b.content])).toEqual(Array.from({ length: 19 }, () => ["string", "string", null, null]));
    expect(allBlocks.filter((b) => b.source === CREATE_FILE_SOURCE).map((b) => [b.file, b.action, b.search, b.replace])).toEqual([[HOOKS_REL, "create", null, null], [HOOKS_REL, "create", null, null]]);
    // Only at_marker_block entries carry a search and a replace, so the identity check runs on them alone; the
    // marker-line count above is what shows an identity block, which extractExplicitEdits drops before returning.
    expect(atBlocks.filter((b) => b.search === b.replace)).toEqual([]);
    expect(targets).toHaveLength(14);
    expect(targets.map((t) => [t.rel, t.op, t.blocks])).toEqual([
      [SETTINGS_REL, "edit", 1], [HOOKS_REL, "edit", 1],
      [SETTINGS_REL, "edit", 1], [HOOKS_REL, "edit", 1],
      [SETTINGS_REL, "edit", 1], [HOOKS_REL, "edit", 1],
      [SETTINGS_REL, "edit", 1], [HOOKS_REL, "edit", 1],
      [SETTINGS_REL, "edit", 1], [HOOKS_REL, "edit", 1],
      [SETTINGS_REL, "edit", 1], [HOOKS_REL, "create", 1],
      [SETTINGS_REL, "edit", 1], [HOOKS_REL, "create", 1],
    ]);
    const approvedTargets = targets.filter((t) => t.blocks === 1);
    expect(approvedTargets).toHaveLength(14);
    expect(approvedTargets.filter((t) => t.approved === null || t.worktree === null)).toEqual([]);
    // Every target but AC10's hooks file is written with exactly the bytes its note approves.
    const writtenTargets = targets.filter((_, i) => i !== 9);
    expect(writtenTargets).toHaveLength(13);
    expect(writtenTargets.map((t) => normalizeApproved(t.approved))).toEqual(writtenTargets.map((t) => normalizeApproved(t.worktree)));
    // backlog.fix.anchor-only-edit-story-reaches-build: AC10 approves the true render seeded from the session start
    // bytes, does not write it, and leaves the hooks file as committed at the session start.
    expect([targets[9].rel, typeof targets[9].start, targets[9].worktree === targets[9].start]).toEqual([HOOKS_REL, "string", true]);
    expect(normalizeApproved(targets[9].approved)).toBe(normalizeApproved(Buffer.from(trueRender(NEW_SETTINGS, Buffer.from(targets[9].start, "utf8"))).toString("utf8")));
    expect(normalizeApproved(targets[9].approved)).not.toBe(normalizeApproved(targets[9].worktree));
    // The AC4 hooks target is absent at the session start commit.
    expect([targets[11].start, targets[13].start]).toEqual([null, null]);
    // The two parsers agree on each AC4 create block: the create_file_block content is the bytes extractCreateFileBlocks read.
    expect(allBlocks.filter((b) => b.source === CREATE_FILE_SOURCE).map((b) => normalizeApproved(b.content))).toEqual([targets[11].approved, targets[13].approved].map(normalizeApproved));
    expect(negative.noteStatus).toBe(0);
    expect(negative.blocks.map((b) => [b.file, b.source])).toEqual([[SETTINGS_REL, AT_MARKER_SOURCE], [HOOKS_REL, AT_MARKER_SOURCE], [IN_SCOPE, AT_MARKER_SOURCE]]);
    expect(negative.searchMarkerLines).toBe(3);
    expect(negative.targets.map((t) => [t.rel, t.op, t.blocks])).toEqual([[SETTINGS_REL, "edit", 1], [HOOKS_REL, "edit", 1]]);
    expect(normalizeApproved(negative.targets[0].approved)).toBe(normalizeApproved(negative.targets[0].worktree));
    expect(normalizeApproved(negative.targets[1].approved)).not.toBe(normalizeApproved(negative.targets[1].worktree));
  });

  it("AC8 a true render seeded from the session start commit passes the gate and ships both files", async () => {
    const s = await sessionRepo();
    writeTrueRender(s);
    const before = observe(s.repo);
    ctlRender.render.mockClear();
    const res = await on(s.repo);
    expect(res.haltReason).not.toBe("generated_file_not_rendered");
    expectShipped(res);
    expect(ctlRender.render.mock.calls.length).toBeGreaterThanOrEqual(1);
    const shipped = offRailCommitFiles(s.repo);
    expect(shipped?.files).toEqual(expect.arrayContaining([SETTINGS_REL, HOOKS_REL]));
    expect(originTip(s.repo.bare)).not.toBe(before.originTip);
    expect(git(s.repo.dir, ["rev-parse", "staging"]).stdout.trim()).not.toBe(before.localTip);
  });

  it("AC9 a one-byte hand edit halts before any branch, staging or commit", async () => {
    const s = await sessionRepo({ approved: flippedApproved });
    writeTrueRender(s);
    flipOneByte(s.repo);
    const before = observe(s.repo);
    const worktree = bytesOf(s.repo);
    const res = await on(s.repo);
    expectRenderHalt(res, s.repo, before, worktree);
    // backlog.fix.offrail-fixture-approved-blocks-scoped-staging (QA D9): the row asserts its exact outcome in its own
    // body, so an earlier halt (approved_block_divergence included) or a ship fails it here.
    expect([res.haltReason, res.shipOutcome, res.autoShipped]).toEqual(["generated_file_not_rendered", "halted", false]);
  });

  it("AC9 a non-rks entry that --check keeps halts because the render seeds from the session start commit", async () => {
    const s = await sessionRepo({ approved: userEntryApproved });
    write(s.repo, SETTINGS_REL, settingsText(NEW_SETTINGS));
    fs.writeFileSync(path.join(s.repo.dir, HOOKS_REL), renderWithUserEntry(NEW_SETTINGS, trueRender(NEW_SETTINGS, s.startHooks)));
    expect(s.startHooks.toString("utf8")).not.toContain(USER_ENTRY.command);
    expect(fs.readFileSync(path.join(s.repo.dir, HOOKS_REL), "utf8")).toContain(USER_ENTRY.command);
    expect(actual.syncShellCursorHooks({ repoRoot: s.repo.dir, check: true }).status).toBe("unchanged");
    const before = observe(s.repo);
    const worktree = bytesOf(s.repo);
    expectRenderHalt(await on(s.repo), s.repo, before, worktree);

    // Positive control: the same entry present at the session start commit is kept by the seeded render.
    const ctl = await sessionRepo({ baselineHooks: renderWithUserEntry(BASE_SETTINGS, trueRender(BASE_SETTINGS, null)) });
    write(ctl.repo, SETTINGS_REL, settingsText(NEW_SETTINGS));
    fs.writeFileSync(path.join(ctl.repo.dir, HOOKS_REL), trueRender(NEW_SETTINGS, ctl.startHooks));
    expect(fs.readFileSync(path.join(ctl.repo.dir, HOOKS_REL), "utf8")).toContain(USER_ENTRY.command);
    const ctlRes = await on(ctl.repo);
    expect(ctlRes.haltReason).not.toBe("generated_file_not_rendered");
    // backlog.fix.offrail-fixture-approved-blocks-scoped-staging: a positive control asserts that the ship landed, so an
    // earlier halt (approved_block_divergence included) fails it instead of passing as "not the render gate".
    expectShipped(ctlRes);
  });

  it("AC10 a stale render halts", async () => {
    // backlog.fix.anchor-only-edit-story-reaches-build: the default note approves the true render; this row writes only
    // the settings, so the hooks file stays stale and unchanged (an unchanged edit target is not checked at ship).
    const s = await sessionRepo();
    write(s.repo, SETTINGS_REL, settingsText(NEW_SETTINGS));
    expect(trueRender(NEW_SETTINGS, s.startHooks).equals(fs.readFileSync(path.join(s.repo.dir, HOOKS_REL)))).toBe(false);
    const before = observe(s.repo);
    expectRenderHalt(await on(s.repo), s.repo, before, bytesOf(s.repo));
  });

  it("a missing .cursor/hooks.json halts", async () => {
    const s = await sessionRepo();
    writeTrueRender(s);
    fs.rmSync(path.join(s.repo.dir, HOOKS_REL));
    const before = observe(s.repo);
    const res = await on(s.repo);
    // backlog.fix.offrail-ship-refuses-edit-target-diverging-from-approved-blocks (user-approved): a deleted edit
    // target is a change its story did not approve. The edit-target check runs before the render gate and
    // aborts the build back to PO, so this row expects approved_block_divergence, not generated_file_not_rendered.
    expectHalted(res, "approved_block_divergence");
    expect(res.routeTo).toBe("po");
    expect(res.divergentFiles.find((d) => d.path === HOOKS_REL)).toMatchObject({ op: "edit", reason: "file_missing" });
    expect(observe(s.repo)).toEqual(before);
    expect(staged(s.repo)).toBe("");
    expect(offRailCommitFiles(s.repo)).toBeNull();
    // The abort ran: the session's in-scope changes are back at the session start commit, compared as bytes with the
    // blobs there, so a failed abort fails the row.
    const startBytes = (rel) => spawnSync("git", ["cat-file", "blob", `${s.startCommit}:${rel}`], { cwd: s.repo.dir, timeout: 120_000, env: gitEnv() }).stdout;
    expect(res.buildAborted).toBe(true);
    expect(fs.lstatSync(path.join(s.repo.dir, HOOKS_REL)).isFile()).toBe(true);
    expect(fs.readFileSync(path.join(s.repo.dir, HOOKS_REL)).equals(startBytes(HOOKS_REL))).toBe(true);
    expect(fs.readFileSync(path.join(s.repo.dir, SETTINGS_REL)).equals(startBytes(SETTINGS_REL))).toBe(true);
  });

  it("AC11 an unavailable, throwing or no-file renderer halts and the message names the cause", async () => {
    const causes = [
      { name: "throws", impl: () => { throw new Error("simulated render throw"); }, expectText: "simulated render throw" },
      { name: "source_missing", impl: () => ({ status: "source_missing" }), expectText: "source_missing" },
      { name: "invalid", impl: () => ({ status: "invalid" }), expectText: "invalid" },
      { name: "parity_gap", impl: () => ({ status: "parity_gap", gaps: [] }), expectText: "parity_gap" },
    ];
    const outcomes = [];
    for (const c of causes) {
      const s = await sessionRepo();
      writeTrueRender(s);
      const before = observe(s.repo);
      ctlRender.render.mockImplementationOnce(c.impl);
      const res = await on(s.repo);
      outcomes.push({
        name: c.name,
        haltReason: res.haltReason,
        autoShipped: res.autoShipped,
        namesFile: res.message.includes(HOOKS_REL),
        namesCause: res.message.includes(c.expectText),
        unmoved: JSON.stringify(observe(s.repo)) === JSON.stringify(before) && staged(s.repo) === "",
      });
    }
    // The module cannot be imported: a fresh module graph whose renderer refuses to load.
    const s = await sessionRepo();
    writeTrueRender(s);
    const before = observe(s.repo);
    ctlRender.importFail = true;
    vi.resetModules();
    vi.doMock("../../scripts/sync-cursor-hooks.mjs", () => {
      throw new Error("simulated renderer import failure");
    });
    let res;
    try {
      const fresh = await import("../../packages/mcp-rks/src/server/guardrails-audit.mjs");
      res = await fresh.guardrailsOn(s.repo.dir, {}, "test-project");
    } finally {
      ctlRender.importFail = false;
      // Back to the file-level pass-through mock, so later rows keep the same spy.
      vi.doMock("../../scripts/sync-cursor-hooks.mjs", renderMockFactory);
      vi.resetModules();
    }
    outcomes.push({
      name: "import",
      haltReason: res.haltReason,
      autoShipped: res.autoShipped,
      namesFile: res.message.includes(HOOKS_REL),
      namesCause: res.message.includes("renderer unavailable"),
      unmoved: JSON.stringify(observe(s.repo)) === JSON.stringify(before) && staged(s.repo) === "",
    });
    const expected = (name) => ({ name, haltReason: "generated_file_not_rendered", autoShipped: false, namesFile: true, namesCause: true, unmoved: true });
    expect(outcomes).toEqual(["throws", "source_missing", "invalid", "parity_gap", "import"].map(expected));
  });

  it("AC12 a ship whose allowedFiles lack .cursor/hooks.json never calls the renderer", async () => {
    const plain = makeRepo();
    made.push(plain.dir, plain.bare);
    expect((await guardrailsOff(plain.dir, "t", "all", STORY_ID, "test-project")).ok).toBe(true);
    write(plain, IN_SCOPE, IN_SCOPE_V2);
    ctlRender.render.mockClear();
    const res = await on(plain);
    expect(res.haltReason).not.toBe("generated_file_not_rendered");
    // backlog.fix.offrail-fixture-approved-blocks-scoped-staging: both sessions are positive controls, so each is
    // asserted shipped; an earlier halt (approved_block_divergence included) fails them.
    expectShipped(res);
    expect(ctlRender.render).toHaveBeenCalledTimes(0);
    // Wired: the AC8-shaped ship calls the same spy, and lands.
    const s = await sessionRepo();
    writeTrueRender(s);
    ctlRender.render.mockClear();
    const wired = await on(s.repo);
    expect(ctlRender.render.mock.calls.length).toBeGreaterThanOrEqual(1);
    expectShipped(wired);
  });

  it("AC15 out_of_scope_changes halts first and the renderer is never called", async () => {
    const s = await sessionRepo({ approved: flippedApproved });
    writeTrueRender(s);
    flipOneByte(s.repo);
    write(s.repo, "packages/app/src/stray.mjs", "export const stray = 1;\n");
    const before = observe(s.repo);
    ctlRender.render.mockClear();
    const res = await on(s.repo);
    expectHalted(res, "out_of_scope_changes");
    expect(ctlRender.render).toHaveBeenCalledTimes(0);
    expect(observe(s.repo)).toEqual(before);
    expect(staged(s.repo)).toBe("");
    // Negative control: the same fixture without the out-of-scope file reaches the render gate.
    const n = await sessionRepo({ approved: flippedApproved });
    writeTrueRender(n);
    flipOneByte(n.repo);
    ctlRender.render.mockClear();
    expect((await on(n.repo)).haltReason).toBe("generated_file_not_rendered");
    expect(ctlRender.render.mock.calls.length).toBeGreaterThanOrEqual(1);
  });

  // backlog.fix.cursor-hooks-render-gate-seed-and-generator-identity AC2, AC3, AC4. HOME: this describe's
  // beforeEach creates a fresh temp HOME for every row and sets process.env.HOME; the file's git helper builds
  // its env at spawn time from that HOME, so no spawn in these rows sees the real HOME.
  it("AC2 a project generator byte-different from the imported renderer halts and a byte-identical copy does not", async () => {
    const real = fs.readFileSync(path.join(REPO_ROOT, GENERATOR_REL));
    const altered = Buffer.concat([real, Buffer.from("// project-local change\n", "utf8")]);
    const s = await sessionRepo({ generator: altered });
    writeTrueRender(s);
    const before = observe(s.repo);
    const worktree = bytesOf(s.repo);
    ctlRender.render.mockClear();
    const res = await on(s.repo);
    expectRenderHalt(res, s.repo, before, worktree);
    expect(res.message).toContain(GENERATOR_REL);
    expect(res.message).toContain("not byte-identical");
    expect(res.message).not.toContain("the file differs from the render");
    expect(ctlRender.render).toHaveBeenCalledTimes(0);

    // Negative control: a byte-identical generator copy is not halted by the gate.
    const n = await sessionRepo();
    writeTrueRender(n);
    const nRes = await on(n.repo);
    expect(nRes.haltReason).not.toBe("generated_file_not_rendered");
    // backlog.fix.offrail-fixture-approved-blocks-scoped-staging: the byte-identical copy is a positive control, so it
    // is asserted shipped; an earlier halt (approved_block_divergence included) fails it.
    expectShipped(nRes);
  });

  it("AC3 a generator removed, replaced by a symlink or by a directory after admission halts", async () => {
    const GENERATOR_LSTAT_CAUSE = `(the generator ${GENERATOR_REL} is missing or not a regular file)`;
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "rks-render-gate-outside-"));
    made.push(outside);
    const outsideCopy = path.join(outside, "sync-cursor-hooks.mjs");
    fs.copyFileSync(path.join(REPO_ROOT, GENERATOR_REL), outsideCopy);
    const variants = {
      removed: (gen) => fs.rmSync(gen),
      symlink: (gen) => { fs.rmSync(gen); fs.symlinkSync(outsideCopy, gen); },
      directory: (gen) => { fs.rmSync(gen); fs.mkdirSync(gen); },
    };
    const outcomes = [];
    for (const [variant, apply] of Object.entries(variants)) {
      // backlog.fix.anchor-only-edit-story-reaches-build: the generator is an existing op "edit" target, so the note
      // approves a change to it; each variant then removes or replaces it.
      const generatorText = fs.readFileSync(path.join(REPO_ROOT, GENERATOR_REL), "utf8");
      const s = await sessionRepo({
        targets: [...TARGETS, GENERATOR_REL],
        approved: (startHooks) => [
          ...defaultApproved(startHooks),
          { path: GENERATOR_REL, base: generatorText, written: `${generatorText}// approved generator change\n` },
        ],
      });
      writeTrueRender(s);
      apply(path.join(s.repo.dir, GENERATOR_REL));
      const before = observe(s.repo);
      // backlog.fix.offrail-render-gate-tests-temp-home-and-exact-cause: the exact generator lstat cause, as
      // guardrailsOn embeds it, and zero render calls for this variant's ship (spy cleared before the call).
      ctlRender.render.mockClear();
      const res = await on(s.repo);
      outcomes.push({
        variant,
        haltReason: res.haltReason,
        autoShipped: res.autoShipped,
        exactCause: String(res.message).includes(GENERATOR_LSTAT_CAUSE),
        renderCalls: ctlRender.render.mock.calls.length,
        unmoved: JSON.stringify(observe(s.repo)) === JSON.stringify(before) && staged(s.repo) === "",
        // backlog.fix.offrail-ship-refuses-edit-target-diverging-from-approved-blocks: the halt names the generator, and
        // the abort ran: the generator must be a regular file holding its session start bytes again (for the directory
        // variant, the directory replaced by the file), so a failed abort fails the row.
        generator: res.divergentFiles?.find((d) => d.path === GENERATOR_REL)?.reason ?? null,
        buildAborted: res.buildAborted === true,
        restored: fs.lstatSync(path.join(s.repo.dir, GENERATOR_REL), { throwIfNoEntry: false })?.isFile() === true
          && fs.readFileSync(path.join(s.repo.dir, GENERATOR_REL)).equals(
            spawnSync("git", ["cat-file", "blob", `${s.startCommit}:${GENERATOR_REL}`], { cwd: s.repo.dir, timeout: 120_000, env: gitEnv() }).stdout,
          ),
      });
    }
    // backlog.fix.offrail-ship-refuses-edit-target-diverging-from-approved-blocks (user-approved): a generator
    // removed, replaced by a symlink or by a directory is a change its story did not approve. The edit-target
    // check halts before the render gate, so no variant reaches the generator lstat cause or a render call, and
    // the build is aborted. A removed generator is file_missing; a symlink (never read through) and a directory are
    // not_regular_file.
    const reasons = { removed: "file_missing", symlink: "not_regular_file", directory: "not_regular_file" };
    const expected = (variant) => ({ variant, haltReason: "approved_block_divergence", autoShipped: false, exactCause: false, renderCalls: 0, unmoved: true, generator: reasons[variant], buildAborted: true, restored: true });
    expect(outcomes).toEqual(["removed", "symlink", "directory"].map(expected));
  });

  it("AC4 a session start commit without .cursor/hooks.json renders with a null seed", async () => {
    // backlog.fix.offrail-fixture-approved-blocks-scoped-staging: .cursor/hooks.json is absent at the session start
    // commit, so the note declares it op "create" with an exact create block of the bytes this row writes.
    const s = await sessionRepo({ noBaselineHooks: true, ops: AC4_OPS, creates: ac4Creates(false) });
    writeAc4(s);
    ctlRender.render.mockClear();
    const res = await on(s.repo);
    expect(res.haltReason).not.toBe("generated_file_not_rendered");
    expect(ctlRender.render.mock.calls.some((c) => c[0] && c[0].seed === null)).toBe(true);
    // The positive session is asserted shipped, so an earlier halt (approved_block_divergence included) fails it.
    expectShipped(res);

    // Negative control: the same fixture with one byte flipped halts. Its create block holds the flipped bytes, so
    // the approved-block check passes them through and the render gate is what refuses them.
    const n = await sessionRepo({ noBaselineHooks: true, ops: AC4_OPS, creates: ac4Creates(true) });
    writeAc4(n);
    flipOneByte(n.repo);
    expect((await on(n.repo)).haltReason).toBe("generated_file_not_rendered");
  });

  it("AC17 a non-rks entry committed during the session halts because the seed is the session start commit", async () => {
    const s = await sessionRepo({ approved: userEntryApproved });
    write(s.repo, SETTINGS_REL, settingsText(NEW_SETTINGS));
    fs.writeFileSync(path.join(s.repo.dir, HOOKS_REL), renderWithUserEntry(NEW_SETTINGS, trueRender(NEW_SETTINGS, s.startHooks)));
    git(s.repo.dir, ["add", "--", SETTINGS_REL, HOOKS_REL]);
    git(s.repo.dir, ["commit", "-q", "-m", "feat: mid-session hooks"]);
    const headHooks = Buffer.from(git(s.repo.dir, ["show", `HEAD:${HOOKS_REL}`]).stdout, "utf8");
    // Precondition: a HEAD seed would pass.
    expect(trueRender(NEW_SETTINGS, headHooks).equals(fs.readFileSync(path.join(s.repo.dir, HOOKS_REL)))).toBe(true);
    const before = observe(s.repo);
    const res = await on(s.repo);
    expectHalted(res, "generated_file_not_rendered");
    expect(observe(s.repo)).toEqual(before);

    // Positive control: the committed true render seeded from the session start bytes ships.
    const p = await sessionRepo();
    const rendered = writeTrueRender(p);
    git(p.repo.dir, ["add", "--", SETTINGS_REL, HOOKS_REL]);
    git(p.repo.dir, ["commit", "-q", "-m", "feat: mid-session hooks"]);
    const pres = await on(p.repo);
    expect(pres.haltReason).not.toBe("generated_file_not_rendered");
    expectShipped(pres);
    const shippedHooks = git(p.repo.bare, ["show", `staging:${HOOKS_REL}`]);
    expect(shippedHooks.status).toBe(0);
    expect(Buffer.from(shippedHooks.stdout, "utf8").equals(rendered)).toBe(true);
  });
});

describe("guardrails_on with no readable scope halts (no_scope)", () => {
  let repo = null;
  afterEach(() => { if (repo) cleanup(repo.dir, repo.bare); repo = null; });

  async function expectNoScopeHalt(breakScope) {
    repo = makeRepo();
    expect((await guardrailsOff(repo.dir, "t", "all", STORY_ID, "test-project")).ok).toBe(true);
    write(repo, IN_SCOPE, IN_SCOPE_V2);
    write(repo, "rogue.mjs", "rogue\n");
    breakScope(repo);
    const before = shipBaseline(repo);

    const res = await guardrailsOn(repo.dir, {}, "test-project");
    expectHalted(res, "no_scope");
    expect(res.message).toMatch(/no readable write scope/);
    expectNothingShipped(repo, before);
    expect(git(repo.dir, ["diff", "--cached", "--name-only"]).stdout.trim()).toBe("");
    expect(read(repo, IN_SCOPE)).toBe(IN_SCOPE_V2);
    expect(read(repo, "rogue.mjs")).toBe("rogue\n");
    expect(fs.existsSync(path.join(repo.dir, ".routekit", "hooks", "write", "w.mjs"))).toBe(true);
    cleanup(repo.dir, repo.bare);
    repo = null;
    return res;
  }

  // Each test body asserts the halt itself, so a helper that stopped asserting or returned early
  // cannot leave these guard tests green.
  const NO_SCOPE_HALT = { haltReason: "no_scope", shipOutcome: "halted", autoShipped: false };

  it("halts when the scope file was deleted", async () => {
    const res = await expectNoScopeHalt((r) => fs.rmSync(path.join(r.dir, SCOPE_FILE)));
    expect(res).toMatchObject(NO_SCOPE_HALT);
    expect(res.message).toMatch(/no readable write scope/);
  });

  it("halts when allowedFiles is empty or the scope file is unparseable", async () => {
    const emptied = await expectNoScopeHalt((r) => {
      const scope = JSON.parse(read(r, SCOPE_FILE));
      write(r, SCOPE_FILE, JSON.stringify({ ...scope, allowedFiles: [] }, null, 2));
    });
    expect(emptied).toMatchObject(NO_SCOPE_HALT);
    const unparseable = await expectNoScopeHalt((r) => write(r, SCOPE_FILE, "{ not json"));
    expect(unparseable).toMatchObject(NO_SCOPE_HALT);
  });
});

describe("CLAUDE.md documents the scope refusal and halts", () => {
  const CLAUDE_MD = fs.readFileSync(new URL("../../CLAUDE.md", import.meta.url), "utf8");
  const GATE_HEADING = "**`rks_guardrails_off` gate responses**";
  const SEQUENCE_HEADING = "**Off-rail build sequence**";

  it("lists invalid_scope among the guardrails_off gate responses", () => {
    const start = CLAUDE_MD.indexOf(GATE_HEADING);
    expect(start).toBeGreaterThan(-1);
    const end = CLAUDE_MD.indexOf("\n## ", start);
    const gate = CLAUDE_MD.slice(start, end === -1 ? undefined : end);
    expect(gate).toMatch(/^- `reason: 'invalid_scope'` — /m);
    const bullet = gate.slice(gate.indexOf("`reason: 'invalid_scope'`")).split("\n")[0];
    for (const term of ["absolute", "`..`", "outside the project root", "symlink", "wildcard", "directory", "empty", "not a string"]) {
      expect(bullet).toContain(term);
    }
  });

  it("documents the out_of_scope_changes and no_scope halts in the off-rail build sequence", () => {
    const start = CLAUDE_MD.indexOf(SEQUENCE_HEADING);
    const end = CLAUDE_MD.indexOf(GATE_HEADING);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const sequence = CLAUDE_MD.slice(start, end);
    expect(sequence).toContain("4. `rks_guardrails_on({ projectId, _governorToken: token })`");
    expect(sequence).toContain("`haltReason: 'out_of_scope_changes'`");
    expect(sequence).toContain("`haltReason: 'no_scope'`");
    expect(sequence).toMatch(/report it to the user/i);
    expect(sequence).toMatch(/Do NOT retry with a wider scope/);
  });
});

describe("guardrails_on skipAutoShip restore never halts on scope", () => {
  let repo = null;
  beforeEach(() => { repo = makeRepo(); });
  afterEach(() => { if (repo) cleanup(repo.dir, repo.bare); repo = null; });

  it("restores hooks and keeps an out-of-scope change uncommitted with no haltReason", async () => {
    expect((await guardrailsOff(repo.dir, "t", "all", STORY_ID, "test-project")).ok).toBe(true);
    write(repo, IN_SCOPE, IN_SCOPE_V2);
    write(repo, "rogue.mjs", "rogue\n");
    const before = shipBaseline(repo);

    const res = await guardrailsOn(repo.dir, { skipAutoShip: true }, "test-project");
    expect(res.ok).toBe(true);
    expect(res.haltReason).toBeUndefined();
    expect(res.shipOutcome).toBe("skipped");
    expect(res.hooksRestored).toBe(true);
    expect(fs.existsSync(path.join(repo.dir, ".routekit", "hooks", "write", "w.mjs"))).toBe(true);
    expectNothingShipped(repo, before);
    expect(read(repo, "rogue.mjs")).toBe("rogue\n");
    expect(porcelain(repo, "rogue.mjs")).toContain("rogue.mjs");
  });

  it("restores hooks with no haltReason when the scope file was deleted", async () => {
    expect((await guardrailsOff(repo.dir, "t", "all", STORY_ID, "test-project")).ok).toBe(true);
    write(repo, IN_SCOPE, IN_SCOPE_V2);
    fs.rmSync(path.join(repo.dir, SCOPE_FILE));
    const before = shipBaseline(repo);

    const res = await guardrailsOn(repo.dir, { skipAutoShip: true }, "test-project");
    expect(res.ok).toBe(true);
    expect(res.haltReason).toBeUndefined();
    expect(res.shipOutcome).toBe("skipped");
    expect(res.hooksRestored).toBe(true);
    expect(fs.existsSync(path.join(repo.dir, ".routekit", "hooks", "write", "w.mjs"))).toBe(true);
    expectNothingShipped(repo, before);
    expect(read(repo, IN_SCOPE)).toBe(IN_SCOPE_V2);
  });
});

describe("scopeless fallback — the escape hatch does not wedge", () => {
  let repo = null;
  afterEach(() => { if (repo) cleanup(repo.dir, repo.bare); repo = null; });

  // backlog.feat.guard-change-refused-before-build (AC23, AC4): the scopeless sessions these cases opened
  // are now refused before they open: no problemId (even with frameworkProject) and a story with no
  // targetFiles. They expect the refusal instead. This expects more refusing, not less.
  it("refuses the scopeless session with no problemId (frameworkProject) with problemId_required", async () => {
    repo = makeRepo({ frameworkProject: true });
    const off = await guardrailsOff(repo.dir, "t", "all", null, "test-project");
    expect(off.ok).toBe(false);
    expect(off.reason).toBe("problemId_required");
    expect(fs.existsSync(path.join(repo.dir, ".routekit", "hooks.bak"))).toBe(false);
  });

  it("refuses a story that declares no targetFiles with guard_targets_unreadable", async () => {
    repo = makeRepo({ targetFiles: [] });
    const off = await guardrailsOff(repo.dir, "t", "all", STORY_ID, "test-project");
    expect(off.ok).toBe(false);
    expect(off.reason).toBe("guard_targets_unreadable");
    expect(fs.existsSync(path.join(repo.dir, ".routekit", "hooks.bak"))).toBe(false);
  });

  it("buildShipScope reports no_scope for both null and an empty allowedFiles array", () => {
    repo = makeRepo();
    const NO_SCOPE = { scoped: false, reason: "no_scope", stagePaths: [], unstagedPaths: [] };
    const results = [null, undefined, []].map((allowedFiles) =>
      buildShipScope({ projectRoot: repo.dir, allowedFiles }));
    expect(results).toHaveLength(3);
    expect(results).toEqual([NO_SCOPE, NO_SCOPE, NO_SCOPE]);
  });
});

describe("enumeration — every path left behind, on the response and in the log", () => {
  let repo = null;
  beforeEach(() => { repo = makeRepo(); });
  afterEach(() => { if (repo) cleanup(repo.dir, repo.bare); repo = null; });

  it("reports the COMPLETE unstaged set, not a count and not a sample", async () => {
    expect((await guardrailsOff(repo.dir, "t", "all", STORY_ID, "test-project")).ok).toBe(true);
    write(repo, IN_SCOPE, IN_SCOPE_V2);
    write(repo, "rogue-one.mjs", "1\n");
    write(repo, "rogue-two.mjs", "2\n");
    write(repo, "rogue-three.mjs", "3\n");

    const res = await guardrailsOn(repo.dir, {}, "test-project");
    // backlog.feat.offrail-scope-enforced-both-ends (AC4): the ship halts, and still enumerates.
    expectHalted(res, "out_of_scope_changes");
    for (const p of ["rogue-one.mjs", "rogue-two.mjs", "rogue-three.mjs"]) expect(res.message).toContain(p);
    expect([...res.unstagedOutOfScope].sort())
      .toEqual(["rogue-one.mjs", "rogue-three.mjs", "rogue-two.mjs"]);
  });

  it("records the same paths in the session-log end entry", async () => {
    expect((await guardrailsOff(repo.dir, "t", "all", STORY_ID, "test-project")).ok).toBe(true);
    write(repo, IN_SCOPE, IN_SCOPE_V2);
    write(repo, "rogue-one.mjs", "1\n");
    write(repo, "rogue-two.mjs", "2\n");

    const res = await guardrailsOn(repo.dir, {}, "test-project");
    expectHalted(res, "out_of_scope_changes");

    const end = sessionLogEntries(repo).filter((e) => e.endedAt).pop();
    expect(end).toBeTruthy();
    expect([...end.unstagedOutOfScope].sort()).toEqual([...res.unstagedOutOfScope].sort());
    expect([...end.unstagedOutOfScope].sort()).toEqual(["rogue-one.mjs", "rogue-two.mjs"]);
  });

  it("counts and stamps only what was committed", async () => {
    // backlog.feat.offrail-scope-enforced-both-ends: out-of-scope files now halt the ship, so the
    // commit stamp is asserted on an all-in-scope session.
    expect((await guardrailsOff(repo.dir, "t", "all", STORY_ID, "test-project")).ok).toBe(true);
    write(repo, IN_SCOPE, IN_SCOPE_V2);

    const res = await guardrailsOn(repo.dir, {}, "test-project");
    expectShipped(res);

    expect(res.changesDetected).toBe(1);
    expect(res.changedFiles).toEqual([IN_SCOPE]);
    expect(res.newFiles).toEqual([]);

    const commit = offRailCommitFiles(repo);
    const declared = Number(commit.body.match(/^Files:\s*(\d+)$/m)?.[1]);
    expect(declared).toBe(res.changesDetected);
    expect(declared).toBe(commit.files.length);
  });
});

describe("work preservation — nothing is lost across the merge and the branch delete", () => {
  let repo = null;
  beforeEach(() => { repo = makeRepo(); });
  afterEach(() => { if (repo) cleanup(repo.dir, repo.bare); repo = null; });

  it("keeps an uncommitted edit to a TRACKED out-of-scope file, which now halts the ship", async () => {
    // backlog.fix.cycle-complete-discards-uncommitted-changes. The IRREPLACEABLE case below covers
    // an UNTRACKED file, which `reset --hard` never touches — it passed while the defect was live.
    // A tracked file is the case the reset destroyed: the ship left it unstaged by design
    // (unstagedOutOfScope), and cycle_complete's `reset --hard origin/staging` then reverted it.
    const TRACKED = "package-lock.json";
    write(repo, TRACKED, '{ "version": "0.56.0" }\n');
    git(repo.dir, ["add", TRACKED]);
    expect(git(repo.dir, ["commit", "-q", "-m", "chore: tracked baseline"]).status).toBe(0);
    expect(git(repo.dir, ["push", "-q", "origin", "staging"]).status).toBe(0);

    expect((await guardrailsOff(repo.dir, "t", "all", STORY_ID, "test-project")).ok).toBe(true);
    write(repo, IN_SCOPE, IN_SCOPE_V2);
    write(repo, TRACKED, '{ "version": "0.58.5" }\n');
    const before = shipBaseline(repo);

    // backlog.feat.offrail-scope-enforced-both-ends (AC4): RE-EXPRESSED. The edit used to be left
    // unstaged through a ship and its cycle_complete; it now halts the ship before any of that runs.
    const res = await guardrailsOn(repo.dir, {}, "test-project");
    expectHalted(res, "out_of_scope_changes");
    expect(res.unstagedOutOfScope).toContain(TRACKED);
    expectNothingShipped(repo, before);
    expect((res.shipSteps || []).find((s) => s.step === "cycle_complete")).toBeUndefined();

    // The content survives on disk, and git still sees it as a modification.
    expect(read(repo, TRACKED)).toBe('{ "version": "0.58.5" }\n');
    expect(porcelain(repo, TRACKED)).toMatch(/^ M package-lock\.json$/m);
  });

  it("leaves the out-of-scope file readable after the halt", async () => {
    // backlog.feat.offrail-scope-enforced-both-ends (AC4): RE-EXPRESSED. There is no merge or branch
    // delete any more for an out-of-scope file to survive; the halt leaves the worktree as it was.
    expect((await guardrailsOff(repo.dir, "t", "all", STORY_ID, "test-project")).ok).toBe(true);
    write(repo, IN_SCOPE, IN_SCOPE_V2);
    write(repo, "rogue.mjs", "IRREPLACEABLE\n");
    const before = shipBaseline(repo);

    const res = await guardrailsOn(repo.dir, {}, "test-project");
    expectHalted(res, "out_of_scope_changes");

    expectNothingShipped(repo, before);
    expect(read(repo, "rogue.mjs")).toBe("IRREPLACEABLE\n");
    expect(read(repo, IN_SCOPE)).toBe(IN_SCOPE_V2);
  });
});

describe("all changes out of scope — an empty index that is NOT 'already committed'", () => {
  let repo = null;
  beforeEach(() => { repo = makeRepo(); });
  afterEach(() => { if (repo) cleanup(repo.dir, repo.bare); repo = null; });

  it("does not direct-push or claim a ship when unrelated commits are ahead", async () => {
    // aheadCount > 0. Pre-scoped-staging this exit direct-pushed the unrelated
    // commits and set autoShipped:true with telemetry guardrails.direct_pushed —
    // a false `shipped` while the session's own work sat uncommitted. That is the
    // defect class backlog.fix.offrail-autoship-else-branch-false-ship closed.
    write(repo, "unrelated.txt", "not session work\n");
    git(repo.dir, ["add", "-A"]);
    git(repo.dir, ["commit", "-q", "-m", "chore: unrelated local commit"]);
    const tipBefore = originTip(repo.bare);

    expect((await guardrailsOff(repo.dir, "t", "all", STORY_ID, "test-project")).ok).toBe(true);
    write(repo, "rogue-one.mjs", "1\n");
    write(repo, "rogue-two.mjs", "2\n");

    const res = await guardrailsOn(repo.dir, {}, "test-project");
    expect(res.ok).toBe(true);
    expect(res.shipOutcome).not.toBe("shipped");
    expect(res.autoShipped).not.toBe(true);
    // backlog.feat.offrail-scope-enforced-both-ends (AC4): it is now an explicit halt.
    expectHalted(res, "out_of_scope_changes");
    // Nothing was pushed and no off-rail commit exists.
    expect(originTip(repo.bare)).toBe(tipBefore);
    expect(offRailCommitFiles(repo)).toBeNull();
    expect(git(repo.dir, ["branch", "--list"]).stdout).not.toMatch(/off-rail\//);
    // The work is reported, not silently dropped — and still on disk.
    expect([...res.unstagedOutOfScope].sort()).toEqual(["rogue-one.mjs", "rogue-two.mjs"]);
    expect(read(repo, "rogue-one.mjs")).toBe("1\n");
  });

  it("does not claim the changes were already committed and pushed when nothing is ahead", async () => {
    // aheadCount === 0. Asserted on the MESSAGE TEXT, not only on shipOutcome:
    // the literal claim is what is false while the work sits in the worktree.
    expect((await guardrailsOff(repo.dir, "t", "all", STORY_ID, "test-project")).ok).toBe(true);
    write(repo, "rogue-one.mjs", "1\n");

    const res = await guardrailsOn(repo.dir, {}, "test-project");
    expect(res.ok).toBe(true);
    expect(res.shipOutcome).not.toBe("shipped");
    expect(res.autoShipped).not.toBe(true);
    expect(res.message || "").not.toMatch(/already committed and pushed/i);
    expectHalted(res, "out_of_scope_changes");
    expect(res.unstagedOutOfScope).toEqual(["rogue-one.mjs"]);
    expect(read(repo, "rogue-one.mjs")).toBe("1\n");
  });

  // backlog.fix.offrail-fixture-approved-blocks-scoped-staging: the mid-session row's approval, shared by the row and
  // the approval probe below.
  const MID_SESSION_APPROVAL = [{ path: IN_SCOPE, base: IN_SCOPE_BASE, written: IN_SCOPE_V9 }];

  it("approval probe - the makeRepo default note approves v = 2 and the mid-session row's note approves v = 9, and a wrong approval is caught", () => {
    // Each case builds its own fixture, records the session start commit (HEAD, before any write), makes its rows'
    // write and collects approvalProbeAt's raw values; every comparison runs after the loop.
    // The negative control's bytes, written and asserted from one constant.
    const IN_SCOPE_UNAPPROVED = "export const v = 3;\n";
    // Identity-block negative control (QA D8). extractExplicitEdits drops an identity @@ block before returning it
    // (reviewer.mjs Pattern 5), so no assertion on its output alone can see one; searchMarkerLines can. This case commits
    // makeRepo's default note (the IN_SCOPE_BASE -> IN_SCOPE_V2 block) with one identity block for IN_SCOPE appended,
    // and shows the probe reads one at_marker_block entry against two marker lines. IDENTITY_LINE differs from the
    // default block's SEARCH, so the (file, SEARCH) dedupe cannot be what drops it. The marker lines are built from
    // parts, so no line of this file starts with a block marker and the story's own blocks are not confused.
    const IDENTITY_LINE = "export const identity = 0;";
    const OTHER_LINE = "export const identity = 1;";
    const markerBlock = (search, replace) => [
      `### ${IN_SCOPE}`,
      SEARCH_MARKER_LINE,
      search,
      ["@@", "REPLACE"].join(""),
      replace,
      ["@@", "END"].join(""),
    ].join("\n");
    // Shape controls, parsed directly: the same block with a REPLACE that differs is read as one IN_SCOPE
    // at_marker_block entry, and the identity block alone is read as nothing. So the identity block in the committed
    // note is dropped by the identity rule, not skipped as a malformed block.
    const identityShape = extractExplicitEdits(markerBlock(IDENTITY_LINE, OTHER_LINE), null, [IN_SCOPE]).map((e) => [e.file, e.source, e.search, e.replace]);
    const identityAlone = extractExplicitEdits(markerBlock(IDENTITY_LINE, IDENTITY_LINE), null, [IN_SCOPE]);
    const cases = [
      { name: "makeRepo()", opts: {}, written: IN_SCOPE_V2 },
      { name: "makeRepo({ approved: MID_SESSION_APPROVAL })", opts: { approved: MID_SESSION_APPROVAL }, written: IN_SCOPE_V9 },
    ];
    const built = [];
    const results = [];
    let negative = null;
    let identity = null;
    let identityCommit = null;
    try {
      for (const c of cases) {
        const r = makeRepo(c.opts);
        built.push(r);
        const startCommit = git(r.dir, ["rev-parse", "HEAD"]).stdout.trim();
        write(r, IN_SCOPE, c.written);
        results.push({ name: c.name, ...approvalProbeAt(r, startCommit, [IN_SCOPE]) });
      }
      // Negative control: the default note (v = 2) against a worktree holding v = 3.
      const neg = makeRepo();
      built.push(neg);
      const negStart = git(neg.dir, ["rev-parse", "HEAD"]).stdout.trim();
      write(neg, IN_SCOPE, IN_SCOPE_UNAPPROVED);
      negative = approvalProbeAt(neg, negStart, [IN_SCOPE]);
      // Identity-block negative control: makeRepo's default note with the identity block appended, then committed, so
      // the session start commit holds both blocks; the row's v = 2 write follows.
      const ident = makeRepo();
      built.push(ident);
      write(ident, NOTE, `${read(ident, NOTE)}\n${markerBlock(IDENTITY_LINE, IDENTITY_LINE)}\n`);
      identityCommit = {
        add: git(ident.dir, ["add", "--", NOTE]).status,
        commit: git(ident.dir, ["commit", "-q", "-m", "chore: note with an identity block"]).status,
      };
      const identStart = git(ident.dir, ["rev-parse", "HEAD"]).stdout.trim();
      write(ident, IN_SCOPE, IN_SCOPE_V2);
      identity = approvalProbeAt(ident, identStart, [IN_SCOPE]);
    } finally {
      for (const r of built) cleanup(r.dir, r.bare);
    }
    const targets = results.flatMap((r) => r.targets);
    // Every v = 2 write and read assertion in this file uses IN_SCOPE_V2; this pins the constant to those bytes.
    expect(IN_SCOPE_V2).toBe("export const v = 2;\n");
    expect(results).toHaveLength(2);
    expect(results.map((r) => r.name)).toEqual(cases.map((c) => c.name));
    expect(results.map((r) => [r.noteStatus, r.blocks.length])).toEqual([[0, 1], [0, 1]]);
    expect(results.map((r) => r.blocks.map((b) => [b.file, b.source]))).toEqual([[[IN_SCOPE, AT_MARKER_SOURCE]], [[IN_SCOPE, AT_MARKER_SOURCE]]]);
    expect(results.map((r) => r.searchMarkerLines)).toEqual([1, 1]);
    expect(results.flatMap((r) => r.blocks).map((b) => [typeof b.search, typeof b.replace, b.action, b.content])).toEqual([["string", "string", null, null], ["string", "string", null, null]]);
    // Kept as a guard on extractExplicitEdits output. It cannot fail by itself, because Pattern 5 drops an identity block
    // before returning it; the marker-line count above is the check that sees one, as the identity-block negative
    // control below demonstrates.
    expect(results.flatMap((r) => r.blocks).filter((b) => b.source === AT_MARKER_SOURCE && b.search === b.replace)).toEqual([]);
    expect(targets.map((t) => [t.rel, t.op, t.blocks, t.start])).toEqual([[IN_SCOPE, "edit", 1, IN_SCOPE_BASE], [IN_SCOPE, "edit", 1, IN_SCOPE_BASE]]);
    expect(targets.map((t) => t.worktree)).toEqual([IN_SCOPE_V2, IN_SCOPE_V9]);
    expect(targets.map((t) => normalizeApproved(t.approved ?? ""))).toEqual([IN_SCOPE_V2, IN_SCOPE_V9].map(normalizeApproved));
    expect(negative.noteStatus).toBe(0);
    expect(negative.blocks.map((b) => [b.file, b.source])).toEqual([[IN_SCOPE, AT_MARKER_SOURCE]]);
    expect(negative.searchMarkerLines).toBe(1);
    expect(negative.targets.map((t) => [t.rel, t.op, t.blocks])).toEqual([[IN_SCOPE, "edit", 1]]);
    expect(negative.targets[0].worktree).toBe(IN_SCOPE_UNAPPROVED);
    expect(normalizeApproved(negative.targets[0].approved ?? "")).toBe(normalizeApproved(IN_SCOPE_V2));
    expect(normalizeApproved(negative.targets[0].approved ?? "")).not.toBe(normalizeApproved(negative.targets[0].worktree));
    // Identity-block negative control (QA D8): the note was committed and holds two marker lines, while the parser returns
    // only the default block, so a per-case marker-count assertion above fails on any note that carries an identity block.
    expect(identityCommit).toEqual({ add: 0, commit: 0 });
    expect(identity.noteStatus).toBe(0);
    expect(identity.searchMarkerLines).toBe(2);
    expect(identity.blocks.map((b) => [b.file, b.source])).toEqual([[IN_SCOPE, AT_MARKER_SOURCE]]);
    expect(identity.blocks.map((b) => [b.search, b.replace, b.action, b.content])).toEqual([[IN_SCOPE_BASE.trimEnd(), IN_SCOPE_V2.trimEnd(), null, null]]);
    expect(identity.searchMarkerLines).not.toBe(identity.blocks.filter((b) => b.source === AT_MARKER_SOURCE).length);
    expect(identity.targets.map((t) => [t.rel, t.op, t.blocks, t.start, t.worktree])).toEqual([[IN_SCOPE, "edit", 1, IN_SCOPE_BASE, IN_SCOPE_V2]]);
    expect(normalizeApproved(identity.targets[0].approved ?? "")).toBe(normalizeApproved(IN_SCOPE_V2));
    expect(identityShape).toEqual([[IN_SCOPE, AT_MARKER_SOURCE, IDENTITY_LINE, OTHER_LINE]]);
    expect(identityAlone).toEqual([]);
  });

  it("is observably different from a session that genuinely committed mid-run", async () => {
    // The counterpart case, pinned in
    // tests/integration/off-rail-post-restore-change-count.test.mjs. Both leave
    // the index empty; only one has work left behind, and the two responses must
    // not collapse into each other.
    // backlog.fix.offrail-fixture-approved-blocks-scoped-staging: this row writes v = 9, so it builds its own fixture
    // whose note approves exactly v = 1 -> v = 9 (the beforeEach fixture approves v = 2).
    cleanup(repo.dir, repo.bare);
    repo = makeRepo({ approved: MID_SESSION_APPROVAL });
    expect((await guardrailsOff(repo.dir, "t", "all", STORY_ID, "test-project")).ok).toBe(true);
    write(repo, IN_SCOPE, IN_SCOPE_V9);
    // Exclude .routekit: the tiers live in the gitignored hooks.bak right now, so
    // a bare sweep would commit their DELETION and re-dirty the tree at restore.
    git(repo.dir, ["add", "-A", "--", ".", ":(exclude).routekit"]);
    git(repo.dir, ["commit", "-q", "-m", "feat: committed mid-session"]);

    const res = await guardrailsOn(repo.dir, {}, "test-project");
    expect(res.ok).toBe(true);
    // Genuine already-committed work: nothing was withheld…
    expect(res.unstagedOutOfScope).toEqual([]);
    // …and the ahead-count path still runs for it, which is the whole point of
    // distinguishing the two causes.
    expect(res.message || "").toMatch(/Pushed \d+ off-rail commit/);
    expect(res.autoShipped).toBe(true);
  });
});

// backlog.fix.ship-refuses-story-changed-since-arch (AC1-AC6, AC11): the off-rail ship compares the story note
// with the note at the session's story-note baseline commit before anything is staged, and refuses when its ARCH
// subject or its arch_* approval fields changed. The existing approved-block halts keep running first. The fixture note records no arch_* fields, so it is the
// baseline comparison that decides, not a recorded arch_subject.
describe("off-rail ship refuses a story that changed since ARCH approved it", () => {
  let repo = null;
  beforeEach(() => { repo = makeRepo(); });
  afterEach(() => { if (repo) cleanup(repo.dir, repo.bare); repo = null; });

  const off = async () =>
    expect((await guardrailsOff(repo.dir, "t", "all", STORY_ID, "test-project")).ok).toBe(true);
  const notePath = () => path.join(repo.dir, NOTE);
  const amendBody = () =>
    fs.appendFileSync(notePath(), "\n## Acceptance Criteria\n\n- [ ] added during the session\n");
  const DIGEST = /(?<![0-9a-f])[0-9a-f]{32}(?![0-9a-f])/g;
  // An approval field added mid-session; the subject digest does not cover it.
  const APPROVAL_LINE = `arch_verdict: "approved"`;

  /** ok stays true (hooks restored, session closed), nothing ships, and the refusal is named. */
  const expectRefused = (res) =>
    expect({ ok: res.ok, reason: res.reason, shipOutcome: res.shipOutcome, autoShipped: res.autoShipped })
      .toEqual({ ok: true, reason: "story_changed_since_arch", shipOutcome: "failed", autoShipped: false });

  it("refuses a working-tree edit to the note body and stages, commits, merges and pushes nothing", async () => {
    await off();
    write(repo, IN_SCOPE, IN_SCOPE_V2);
    amendBody();
    const before = shipBaseline(repo);

    const res = await guardrailsOn(repo.dir, {}, "test-project");
    expectRefused(res);
    expectNothingShipped(repo, before);
    expect(git(repo.dir, ["diff", "--cached", "--name-only"]).stdout.trim()).toBe("");
    expect(read(repo, IN_SCOPE)).toBe(IN_SCOPE_V2);
    expect(read(repo, NOTE)).toContain("- [ ] added during the session");
  });

  it("names the story and both digests, says the work is still in the worktree, and says to re-run /arch", async () => {
    await off();
    write(repo, IN_SCOPE, IN_SCOPE_V2);
    amendBody();

    const res = await guardrailsOn(repo.dir, {}, "test-project");
    expectRefused(res);
    expect(res.message).toContain(STORY_ID);
    expect(new Set(res.message.match(DIGEST) || []).size).toBeGreaterThanOrEqual(2);
    expect(res.message).toContain("worktree");
    expect(res.message).toContain("/arch");
  });

  it("restores the hooks when it refuses", async () => {
    await off();
    write(repo, IN_SCOPE, IN_SCOPE_V2);
    amendBody();

    const res = await guardrailsOn(repo.dir, {}, "test-project");
    expectRefused(res);
    expect(res.hooksRestored).toBe(true);
    expect(fs.existsSync(path.join(repo.dir, ".routekit", "hooks", "write", "w.mjs"))).toBe(true);
    expect(fs.existsSync(path.join(repo.dir, ".routekit", "hooks.bak"))).toBe(false);
  });

  it("refuses a change to an arch_* field when the subject is unchanged", async () => {
    await off();
    write(repo, IN_SCOPE, IN_SCOPE_V2);
    fs.writeFileSync(notePath(), read(repo, NOTE).replace(`phase: "arch-approved"`, `phase: "arch-approved"\n${APPROVAL_LINE}`));
    const before = shipBaseline(repo);

    const res = await guardrailsOn(repo.dir, {}, "test-project");
    expectRefused(res);
    expectNothingShipped(repo, before);
  });

  it("refuses a note edit the session already committed", async () => {
    await off();
    write(repo, IN_SCOPE, IN_SCOPE_V2);
    amendBody();
    // Exclude .routekit: the tiers live in the gitignored hooks.bak right now.
    git(repo.dir, ["add", "-A", "--", ".", ":(exclude).routekit"]);
    git(repo.dir, ["commit", "-q", "-m", "feat: committed mid-session"]);
    const before = shipBaseline(repo);

    const res = await guardrailsOn(repo.dir, {}, "test-project");
    expectRefused(res);
    expectNothingShipped(repo, before);
  });

  it("refuses with skipAutoShip set as well", async () => {
    await off();
    amendBody();

    const res = await guardrailsOn(repo.dir, { skipAutoShip: true }, "test-project");
    // AC3: shipError ranks ahead of the suppression flag, so the outcome is "failed", ok stays true, and
    // the refusal leaves the suppression flag unset.
    expectRefused(res);
    expect(res.autoShipSuppressed).not.toBe(true);
  });

  it("records no ship step, so neither enforcement gate runs", async () => {
    await off();
    write(repo, IN_SCOPE, IN_SCOPE_V2);
    amendBody();

    const res = await guardrailsOn(repo.dir, {}, "test-project");
    expectRefused(res);
    expect(res.shipSteps ?? []).toEqual([]);
  });

  it("fails closed when the note is not in the starting commit of the session", async () => {
    git(repo.dir, ["rm", "-q", "--cached", NOTE]);
    git(repo.dir, ["commit", "-q", "-m", "chore: untrack the note"]);
    git(repo.dir, ["push", "-q", "origin", "staging"]);
    await off();

    // AC4, AC11: the branch that does not auto-ship has no approved-block halt, so the refusal decides there.
    const res = await guardrailsOn(repo.dir, { skipAutoShip: true }, "test-project");
    expectRefused(res);
    expect(res.failedClosed).toBe(true);
  });

  it("leaves an untracked note to the approved-block halt, which aborts the build, when the session changed an in-scope file", async () => {
    git(repo.dir, ["rm", "-q", "--cached", NOTE]);
    git(repo.dir, ["commit", "-q", "-m", "chore: untrack the note"]);
    git(repo.dir, ["push", "-q", "origin", "staging"]);
    await off();
    write(repo, IN_SCOPE, IN_SCOPE_V2);

    const res = await guardrailsOn(repo.dir, {}, "test-project");
    // AC11: the approved-block halt runs before the refusal and keeps its abort and its route to PO.
    expect(res.reason).not.toBe("story_changed_since_arch");
    expect({ haltReason: res.haltReason, buildAborted: res.buildAborted, routeTo: res.routeTo, autoShipped: res.autoShipped })
      .toEqual({ haltReason: "approved_block_source_unavailable", buildAborted: true, routeTo: "po", autoShipped: false });
    expect(res.approvedBlockSource).toMatchObject({ cause: "note_not_tracked" });
  });

  it("leaves a diverging in-scope file to the approved-block halt when the note body changed as well", async () => {
    await off();
    write(repo, IN_SCOPE, IN_SCOPE_V9);
    amendBody();

    const res = await guardrailsOn(repo.dir, {}, "test-project");
    // AC11: the divergence halt runs first, aborts the build and routes to PO; the note edit stays in the worktree.
    expect(res.reason).not.toBe("story_changed_since_arch");
    expect({ haltReason: res.haltReason, buildAborted: res.buildAborted, routeTo: res.routeTo, autoShipped: res.autoShipped })
      .toEqual({ haltReason: "approved_block_divergence", buildAborted: true, routeTo: "po", autoShipped: false });
    expect(read(repo, NOTE)).toContain("- [ ] added during the session");
  });

  it("fails closed when the note is deleted from the working tree", async () => {
    await off();
    write(repo, IN_SCOPE, IN_SCOPE_V2);
    fs.rmSync(notePath());

    const res = await guardrailsOn(repo.dir, {}, "test-project");
    expectRefused(res);
    expect(res.failedClosed).toBe(true);
  });

  it("fails closed when the session committed the deletion of the note", async () => {
    await off();
    write(repo, IN_SCOPE, IN_SCOPE_V2);
    git(repo.dir, ["rm", "-q", NOTE]);
    git(repo.dir, ["commit", "-q", "-m", "chore: drop the note"]);

    const res = await guardrailsOn(repo.dir, {}, "test-project");
    expectRefused(res);
    expect(res.failedClosed).toBe(true);
  });

  it("fails closed when the frontmatter of the note cannot be parsed", async () => {
    await off();
    write(repo, IN_SCOPE, IN_SCOPE_V2);
    fs.writeFileSync(notePath(), "---\nid: [unclosed\n---\n\n## Problem\n");

    const res = await guardrailsOn(repo.dir, {}, "test-project");
    expectRefused(res);
    expect(res.failedClosed).toBe(true);
  });

  it("ships a note changed only outside its subject", async () => {
    await off();
    write(repo, IN_SCOPE, IN_SCOPE_V2);
    fs.writeFileSync(
      notePath(),
      read(repo, NOTE).replace(`phase: "arch-approved"`, `phase: "arch-approved"\nupdated: 1797000000000\ntestFiles:\n  - "tests/unit/x.test.mjs"`)
        + "\n## ARCH Guidance\n\nBuild notes written during the session.\n",
    );

    const res = await guardrailsOn(repo.dir, {}, "test-project");
    expectShipped(res);
    expect(offRailCommitFiles(repo).files).toEqual(expect.arrayContaining([IN_SCOPE, NOTE]));
  });
});

// backlog.fix.offrail-ship-staged-deletion-pathspec — a path whose deletion is
// already STAGED (the source of a `git mv`, or a `git rm`'d file) is in neither
// the index nor the worktree, so `git ls-files` does not list it and it was
// classified as untracked and handed to a plain `git add`, which dies with
// "pathspec did not match any files" and aborts the whole ship. The git mv / git
// rm calls below run inside the throwaway fixture repo only.
describe("staged deletions never reach plain git add", () => {
  const A = "packages/app/src/a.mjs";
  const B = "packages/app/src/b.mjs";
  const OUT = "packages/app/src/out-of-scope.mjs";
  // Several lines, so a one-line edit after `git mv` stays above git's 50%
  // rename-similarity threshold and status reports RM rather than D + AM.
  const A_BODY = Array.from({ length: 12 }, (_, i) => `export const a${i} = ${i};`).join("\n") + "\n";
  const B_EDITED = A_BODY + "export const edited = true;\n";
  // backlog.fix.offrail-fixture-approved-blocks-scoped-staging: the contents the re-create rows write, each one named
  // constant shared by the row's note, its write and its assertion.
  const RECREATED = "export const a = 'recreated';\n";
  const NEW_AT_SOURCE = "export const a = 'new at source';\n";
  // Each row's note (its targets' honest ops and the blocks approving what it writes), shared by the row and the
  // approval probe, so the two cannot drift apart. A removed target is op "delete" (no block); a target absent at the
  // session start commit is op "create" with an exact create block; a target present there and rewritten is op "edit"
  // with a full block from its committed bytes.
  const ROW_NOTES = {
    mv: { ops: { [A]: "delete", [B]: "create" }, creates: [{ path: B, written: A_BODY }] },
    mvEdited: { ops: { [A]: "delete", [B]: "create" }, creates: [{ path: B, written: B_EDITED }] },
    deleteA: { ops: { [A]: "delete" } },
    rename: { ops: { [A]: "delete", [B]: "create" }, creates: [{ path: B, written: A_BODY }] },
    recreate: { edits: [{ path: A, base: A_BODY, written: RECREATED }] },
    newAtSource: { ops: { [B]: "create" }, edits: [{ path: A, base: A_BODY, written: NEW_AT_SOURCE }], creates: [{ path: B, written: A_BODY }] },
  };

  let repo = null;
  /**
   * The row fixture: makeRepo on [A, B], with A (and the out-of-scope witness) tracked in a later commit and pushed, so
   * the session starts from a clean tree level with origin. backlog.fix.offrail-fixture-approved-blocks-scoped-staging:
   * a function, so the approval probe can build one fixture per row.
   */
  function trackedRepo() {
    const r = makeRepo({ targetFiles: [A, B] });
    write(r, A, A_BODY);
    write(r, OUT, "export const out = 1;\n");
    git(r.dir, ["add", "--", A, OUT]);
    git(r.dir, ["commit", "-q", "-m", "chore: track a and out-of-scope"]);
    git(r.dir, ["push", "-q", "origin", "staging"]);
    return r;
  }
  beforeEach(() => {
    repo = trackedRepo();
  });
  afterEach(() => { if (repo) cleanup(repo.dir, repo.bare); repo = null; });

  /** `git show --no-renames --name-status` of the off-rail commit, as { path: status }. */
  function offRailNameStatus() {
    const commit = offRailCommitFiles(repo);
    expect(commit).not.toBeNull();
    const out = git(repo.dir, ["show", "--no-renames", "--name-status", "--format=", commit.sha]).stdout;
    const byPath = {};
    for (const line of out.split("\n").filter(Boolean)) {
      const [status, p] = line.split("\t");
      byPath[p] = status;
    }
    return { sha: commit.sha, byPath };
  }
  const showAt = (sha, rel) => git(repo.dir, ["show", `${sha}:${rel}`]);
  /**
   * backlog.fix.offrail-fixture-approved-blocks-scoped-staging: commit (and push) a story note that declares each
   * target's honest op and approves exactly what the row writes (a ROW_NOTES entry), so the session start commit
   * holds it. It opens no session; off() does that.
   */
  const commitRowNote = ({ ops = {}, edits = [], creates = [] } = {}) => {
    write(repo, NOTE, storyNote(STORY_ID, [A, B], { ops, approved: approvedNoteText({ edits, creates }) }));
    // Raw exit statuses; the caller asserts them.
    return {
      add: git(repo.dir, ["add", "--", NOTE]).status,
      commit: git(repo.dir, ["commit", "-q", "-m", "chore: story note for this row"]).status,
      push: git(repo.dir, ["push", "-q", "origin", "staging"]).status,
    };
  };
  /** Commit the row's ROW_NOTES entry, then open the session. */
  const off = async (note) => {
    expect(commitRowNote(note)).toEqual({ add: 0, commit: 0, push: 0 });
    expect((await guardrailsOff(repo.dir, "t", "all", STORY_ID, "test-project")).ok).toBe(true);
  };

  it("approval probe - each row's committed note reproduces the bytes its edit and create targets receive and a wrong approval is caught", async () => {
    // backlog.fix.offrail-fixture-approved-blocks-scoped-staging: one case per row whose note declares an edit or create
    // block. Each case builds a fresh trackedRepo, commits the row's note as off() does (without opening a session),
    // records the session start commit, makes the row's change and collects approvalProbeAt's raw values. Every
    // comparison runs after the loop.
    const cases = [
      { row: "git mv", note: ROW_NOTES.mv, act: () => [git(repo.dir, ["mv", A, B]).status] },
      { row: "git mv with unstaged destination edits", note: ROW_NOTES.mvEdited, act: () => { const st = git(repo.dir, ["mv", A, B]).status; write(repo, B, B_EDITED); return [st]; } },
      { row: "plain rename", note: ROW_NOTES.rename, act: () => { fs.renameSync(path.join(repo.dir, A), path.join(repo.dir, B)); return []; } },
      { row: "git rm then re-create", note: ROW_NOTES.recreate, act: () => { const st = git(repo.dir, ["rm", "-q", A]).status; write(repo, A, RECREATED); return [st]; } },
      { row: "git mv then new file at source", note: ROW_NOTES.newAtSource, act: () => { const st = git(repo.dir, ["mv", A, B]).status; write(repo, A, NEW_AT_SOURCE); return [st]; } },
    ];
    const results = [];
    for (const c of cases) {
      cleanup(repo.dir, repo.bare);
      repo = trackedRepo();
      const noteCommit = commitRowNote(c.note);
      const startCommit = git(repo.dir, ["rev-parse", "HEAD"]).stdout.trim();
      const actStatuses = c.act();
      results.push({ row: c.row, noteCommit, actStatuses, ...approvalProbeAt(repo, startCommit, [A, B]) });
    }
    // Negative control: the re-create row's note (approving RECREATED) against other re-created bytes, written and
    // asserted from one constant.
    const UNAPPROVED_RECREATED = "export const a = 'not approved';\n";
    cleanup(repo.dir, repo.bare);
    repo = trackedRepo();
    const negCommit = commitRowNote(ROW_NOTES.recreate);
    const negStart = git(repo.dir, ["rev-parse", "HEAD"]).stdout.trim();
    const negRm = git(repo.dir, ["rm", "-q", A]).status;
    write(repo, A, UNAPPROVED_RECREATED);
    const negative = approvalProbeAt(repo, negStart, [A]);
    const committed = { add: 0, commit: 0, push: 0 };
    const targets = results.flatMap((r) => r.targets);
    expect(results).toHaveLength(5);
    expect(results.map((r) => r.row)).toEqual(cases.map((c) => c.row));
    expect(results.map((r) => [r.noteCommit, r.noteStatus, r.actStatuses])).toEqual([
      [committed, 0, [0]], [committed, 0, [0]], [committed, 0, []], [committed, 0, [0]], [committed, 0, [0]],
    ]);
    const allBlocks = results.flatMap((r) => r.blocks);
    // Every entry extractExplicitEdits returns, by file and raw source. A create block comes back as a create_file_block
    // entry (Pattern 4, which runs before the @@ pass), with content and no search or replace.
    expect(results.map((r) => r.blocks.map((b) => [b.file, b.source]))).toEqual([
      [[B, CREATE_FILE_SOURCE]],
      [[B, CREATE_FILE_SOURCE]],
      [[B, CREATE_FILE_SOURCE]],
      [[A, AT_MARKER_SOURCE]],
      [[B, CREATE_FILE_SOURCE], [A, AT_MARKER_SOURCE]],
    ]);
    expect(results.map((r) => r.searchMarkerLines)).toEqual([0, 0, 0, 1, 1]);
    expect(allBlocks.filter((b) => b.source === AT_MARKER_SOURCE).map((b) => [typeof b.search, typeof b.replace, b.action, b.content])).toEqual([["string", "string", null, null], ["string", "string", null, null]]);
    expect(allBlocks.filter((b) => b.source === CREATE_FILE_SOURCE).map((b) => [b.file, b.action, b.search, b.replace])).toEqual([[B, "create", null, null], [B, "create", null, null], [B, "create", null, null], [B, "create", null, null]]);
    // The two parsers agree on each create block: the create_file_block content is the bytes the row writes to B.
    expect(allBlocks.filter((b) => b.source === CREATE_FILE_SOURCE).map((b) => normalizeApproved(b.content))).toEqual([A_BODY, B_EDITED, A_BODY, A_BODY].map(normalizeApproved));
    // Kept as a guard on extractExplicitEdits output; it cannot fail by itself (Pattern 5 drops an identity block before
    // returning it). The marker-line count above is the check that sees one, as the makeRepo probe's identity-block
    // negative control demonstrates.
    expect(allBlocks.filter((b) => b.source === AT_MARKER_SOURCE && b.search === b.replace)).toEqual([]);
    expect(targets).toHaveLength(10);
    expect(targets.map((t) => [t.rel, t.op, t.blocks])).toEqual([
      [A, "delete", 0], [B, "create", 1],
      [A, "delete", 0], [B, "create", 1],
      [A, "delete", 0], [B, "create", 1],
      [A, "edit", 1], [B, "edit", 0],
      [A, "edit", 1], [B, "create", 1],
    ]);
    const approvedTargets = targets.filter((t) => t.blocks === 1);
    expect(approvedTargets.map((t) => t.worktree)).toEqual([A_BODY, B_EDITED, A_BODY, RECREATED, NEW_AT_SOURCE, A_BODY]);
    expect(approvedTargets.map((t) => normalizeApproved(t.approved ?? ""))).toEqual(approvedTargets.map((t) => normalizeApproved(t.worktree)));
    // A deleted target, and B in the re-create row (declared, never written), carry no block and no bytes.
    expect(targets.filter((t) => t.blocks === 0).map((t) => [t.rel, t.approved, t.worktree])).toEqual([[A, null, null], [A, null, null], [A, null, null], [B, null, null]]);
    expect([negCommit, negRm, negative.noteStatus]).toEqual([committed, 0, 0]);
    expect(negative.blocks.map((b) => [b.file, b.source])).toEqual([[A, AT_MARKER_SOURCE]]);
    expect(negative.searchMarkerLines).toBe(1);
    expect(negative.targets.map((t) => [t.rel, t.op, t.blocks])).toEqual([[A, "edit", 1]]);
    expect(negative.targets[0].worktree).toBe(UNAPPROVED_RECREATED);
    expect(normalizeApproved(negative.targets[0].approved ?? "")).toBe(normalizeApproved(RECREATED));
    expect(normalizeApproved(negative.targets[0].approved ?? "")).not.toBe(normalizeApproved(negative.targets[0].worktree));
  });

  it("ships a git mv of an allowed tracked file to an allowed new path", async () => {
    await off(ROW_NOTES.mv);
    expect(git(repo.dir, ["mv", A, B]).status).toBe(0);

    const res = await guardrailsOn(repo.dir, {}, "test-project");
    expectShipped(res);
    expect(res.failedStage).not.toBe("stage_files");

    const { byPath } = offRailNameStatus();
    expect(byPath[A]).toBe("D");
    expect(byPath[B]).toBe("A");
  });

  it("ships a git mv whose destination has unstaged edits with the edits committed", async () => {
    await off(ROW_NOTES.mvEdited);
    expect(git(repo.dir, ["mv", A, B]).status).toBe(0);
    write(repo, B, B_EDITED);
    expect(porcelain(repo)).toMatch(/^RM packages\/app\/src\/a\.mjs -> packages\/app\/src\/b\.mjs$/m);

    const res = await guardrailsOn(repo.dir, {}, "test-project");
    expectShipped(res);

    const { sha, byPath } = offRailNameStatus();
    expect(byPath[A]).toBe("D");
    expect(byPath[B]).toBe("A");
    expect(showAt(sha, B).stdout).toBe(B_EDITED);
  });

  it("ships a git rm of an allowed tracked file", async () => {
    await off(ROW_NOTES.deleteA);
    expect(git(repo.dir, ["rm", "-q", A]).status).toBe(0);

    const res = await guardrailsOn(repo.dir, {}, "test-project");
    expectShipped(res);

    const { byPath } = offRailNameStatus();
    expect(byPath[A]).toBe("D");
  });

  it("still ships a plain rm of an allowed tracked file", async () => {
    await off(ROW_NOTES.deleteA);
    fs.rmSync(path.join(repo.dir, A));

    const res = await guardrailsOn(repo.dir, {}, "test-project");
    expectShipped(res);

    const { byPath } = offRailNameStatus();
    expect(byPath[A]).toBe("D");
  });

  it("still ships a plain rename with both halves allowed", async () => {
    await off(ROW_NOTES.rename);
    fs.renameSync(path.join(repo.dir, A), path.join(repo.dir, B));

    const res = await guardrailsOn(repo.dir, {}, "test-project");
    expectShipped(res);

    const { byPath } = offRailNameStatus();
    expect(byPath[A]).toBe("D");
    expect(byPath[B]).toBe("A");
  });

  it("halts on an out-of-scope deletion and leaves it unstaged", async () => {
    // backlog.feat.offrail-scope-enforced-both-ends (AC4): RE-EXPRESSED. The out-of-scope deletion
    // used to be left out of a commit that shipped; it now halts the ship, committing nothing.
    await off(ROW_NOTES.deleteA);
    expect(git(repo.dir, ["rm", "-q", A]).status).toBe(0);
    fs.rmSync(path.join(repo.dir, OUT));

    const res = await guardrailsOn(repo.dir, {}, "test-project");
    expectHalted(res, "out_of_scope_changes");
    expect(res.unstagedOutOfScope).toEqual([OUT]);
    expect(offRailCommitFiles(repo)).toBeNull();
    // The in-scope deletion is still staged, as the session left it.
    expect(porcelain(repo, A)).toMatch(new RegExp(`^D  ${A.replace(/[.]/g, "\\.")}$`, "m"));
    // Still an UNSTAGED deletion in the worktree: index column blank, worktree D.
    expect(porcelain(repo, OUT)).toMatch(new RegExp(`^ D ${OUT.replace(/[.]/g, "\\.")}$`, "m"));
  });

  it("ships a git rm followed by re-creating the path with the new content committed", async () => {
    await off(ROW_NOTES.recreate);
    expect(git(repo.dir, ["rm", "-q", A]).status).toBe(0);
    write(repo, A, RECREATED);

    const res = await guardrailsOn(repo.dir, {}, "test-project");
    expectShipped(res);

    const { sha, byPath } = offRailNameStatus();
    expect(showAt(sha, A).stdout).toBe(RECREATED);
    expect(byPath[A]).not.toBe("D");
    // backlog.fix.offrail-fixture-approved-blocks-scoped-staging: the exact status, not only "not D": A is modified.
    expect(byPath[A]).toBe("M");
    expect(porcelain(repo, A)).not.toMatch(/^\?\? /m);
  });

  it("ships a git mv followed by a new file at the source path with both paths committed", async () => {
    await off(ROW_NOTES.newAtSource);
    expect(git(repo.dir, ["mv", A, B]).status).toBe(0);
    write(repo, A, NEW_AT_SOURCE);

    const res = await guardrailsOn(repo.dir, {}, "test-project");
    expectShipped(res);

    const { sha, byPath } = offRailNameStatus();
    expect(byPath[A]).not.toBe("D");
    // backlog.fix.offrail-fixture-approved-blocks-scoped-staging: the exact statuses, not only "not D": A is modified
    // in place and B is added.
    expect([byPath[A], byPath[B]]).toEqual(["M", "A"]);
    expect(showAt(sha, A).stdout).toBe(NEW_AT_SOURCE);
    expect(showAt(sha, B).stdout).toBe(A_BODY);
    expect(porcelain(repo, A, B)).not.toMatch(/^\?\? /m);
  });
});
