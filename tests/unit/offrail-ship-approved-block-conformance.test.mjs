// backlog.fix.offrail-ship-refuses-create-target-diverging-from-approved-block
// rks_guardrails_on and rks_guardrails_review_preview compare each op "create" target in the
// session's changed set with the story's approved `### <path>` block and halt on any difference.
// Every spawned git process passes timeout: and a temp HOME (HOME, USERPROFILE and XDG_CONFIG_HOME
// under os.tmpdir(), applied after the process.env spread). process.env.HOME, USERPROFILE and
// XDG_CONFIG_HOME are also pointed at a temp dir for the git calls guardrailsOn makes itself, and
// restored after each test. The fence string is built at runtime so this file holds no literal fence.
// Covers AC1-AC9 and AC11-AC18: the halt and the scoped abort through guardrailsOn (including a
// pre-staged create target, a pre-existing dirty path and an in-session commit), the read-only
// preview, and the exported helpers readApprovedCreateBlocks (read_failed) and abortApprovedBlockBuild
// (discard_failed, pre_session_state_unknown, history_unreadable) for causes guardrailsOn's inputs
// cannot produce. AC15: the console.warn halt line is captured for a completed abort and for a
// patch_write_failed abort; discard_failed cannot be produced through guardrailsOn (it passes no
// deps.restorePath), so its logging is covered by a source assertion that the halt branch always calls
// console.warn(approvedBlockHaltLogLine(...)) immediately before it returns. AC16: each blocked preview's
// guardrails.review_preview events are read from the shared telemetry mock of tests/setup.mjs.
// AC17: two create targets that share a path suffix are each compared with their own block, in either block
// order, and a key that cannot be bound one-to-one (one suffix key for two targets, or two exact keys of
// different text) binds no block and halts with approvedLine null. AC18: the abort refuses to discard a path
// its patch does not capture (patch_incomplete, driven through abortApprovedBlockBuild), captures and restores
// an in-scope tracked file under a gitignored directory, and keeps an untracked ignored file; the log line and
// the patch/residue argv are covered by source assertions, because guardrailsOn cannot produce patch_incomplete.
// No assertion sits only inside a loop: case results are collected and asserted after.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { ensureTelemetryStorage } from "@routekit/telemetry";
import { approvedEditBlocks } from "../helpers/approved-edit-block.mjs";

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

const { guardrailsOff, guardrailsOn, guardrailsReviewPreview, readApprovedCreateBlocks, abortApprovedBlockBuild } = await import(
  "../../packages/mcp-rks/src/server/guardrails-audit.mjs"
);

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const AUDIT_SRC = fs.readFileSync(path.join(ROOT, "packages/mcp-rks/src/server/guardrails-audit.mjs"), "utf8");
const FENCE = "`".repeat(3);
const STORY = "test-approved-block-story";
const APPROVED = "line one\nline two\nline three\n";
const DIVERGED = "line one\nline TWO\nline three\n";
const OVERRIDE_ENV = ["RKS_SKIP_APPROVED_BLOCK_CHECK", "RKS_APPROVED_BLOCK_OVERRIDE", "RKS_OFFRAIL_OVERRIDE"];
const ENV_KEYS = ["HOME", "USERPROFILE", "XDG_CONFIG_HOME", ...OVERRIDE_ENV];

let tmpHome = null;
let savedEnv = null;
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
const stagedPaths = (dir) => git(dir, "diff", "--cached", "--name-only").stdout.trim();
const ownerLease = () => ({ status: "held", holderKey: "offrail:fixture", store: "disk", offRail: true });
const noTests = () => ({ exitCode: 0, skipped: true, summary: null });
const haltsDir = (dir) => path.join(dir, ".rks", "state", "offrail-halts");
/** Every abort patch written for the story, as absolute paths. */
const abortPatches = (dir) => {
  const d = path.join(haltsDir(dir), STORY);
  return fs.existsSync(d) && fs.statSync(d).isDirectory()
    ? fs.readdirSync(d).filter((f) => f.endsWith(".approved-block-abort.patch")).map((f) => path.join(d, f))
    : [];
};
/** Every abort patch anywhere under .rks/state, as absolute paths (finds one written under any directory). */
const allAbortPatches = (dir) => {
  const found = [];
  const walk = (d) => {
    if (!fs.existsSync(d) || !fs.statSync(d).isDirectory()) return;
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith(".approved-block-abort.patch")) found.push(p);
    }
  };
  walk(path.join(dir, ".rks", "state"));
  return found;
};
/** The session-log end entries (sessionId and endedAt) written for `sessionId`. */
const sessionEndEntries = (dir, sessionId) =>
  fs.readFileSync(path.join(dir, ".rks", "guardrails-off-sessions.jsonl"), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return null;
      }
    })
    .filter((e) => e !== null && e.sessionId === sessionId && typeof e.endedAt === "string");

/**
 * A 3-branch project (working dev, integration staging) with an arch-approved story.
 * creates: [{ path, block }]; block null declares the op create target with no approved block.
 * body: when given, replaces the generated `### <path>` block sections.
 * commitNote: false leaves the note untracked at the session start commit (AC9 note_not_tracked).
 * committedNote: when given, that text is the note committed at the session start commit, and the
 * generated note is then written over it in the working tree, where the guardrailsOff story gate reads it.
 * edits: extra op edit target paths, so they join the session's allowedFiles (AC18).
 */
// backlog.fix.anchor-only-edit-story-reaches-build: approvedEdits lists { path, base, written } for edit targets that
// exist when the session opens; the note carries approvedEditBlocks output for them.
function makeProject(creates, { projectExtra = {}, body = null, commitNote = true, committedNote = null, edits = [], approvedEdits = [] } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rks-approved-block-"));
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
    ...projectExtra,
  }, null, 2));
  put(dir, ".gitignore", ".rks/telemetry/\n.rks/state/\n");
  git(dir, "init", "-q", "-b", "staging");
  git(dir, "config", "user.email", "qa@example.invalid");
  git(dir, "config", "user.name", "qa");
  git(dir, "config", "commit.gpgsign", "false");
  put(dir, "README.md", "# test\n");
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "init");

  const blockLines = body ?? creates
    .filter((c) => c.block !== null)
    .flatMap((c) => [`### ${c.path}`, "", FENCE, c.block.replace(/\n$/, ""), FENCE, ""]);
  const note = [
    "---",
    `id: "${STORY}"`,
    'title: "approved block fixture"',
    'phase: "arch-approved"',
    "targetFiles:",
    '  - path: "templates/fixture.md"',
    '    op: "edit"',
    ...edits.flatMap((p) => [`  - path: "${p}"`, '    op: "edit"']),
    ...creates.flatMap((c) => [`  - path: "${c.path}"`, '    op: "create"']),
    "---",
    "",
    "## Target Files",
    "",
    ...blockLines,
    ...(approvedEdits.length ? ["", ...approvedEditBlocks(approvedEdits).split("\n")] : []),
  ];
  // The approved block is read from the note as committed at the session's headCommit, so the note is
  // committed before the working branch is created and before guardrailsOff records that commit.
  const noteRel = `notes/${STORY}.md`;
  put(dir, noteRel, committedNote ?? note.join("\n"));
  if (commitNote) {
    git(dir, "add", "--", "notes");
    git(dir, "commit", "-q", "-m", "story note");
  }
  if (committedNote !== null) put(dir, noteRel, note.join("\n"));
  git(dir, "checkout", "-q", "-b", "dev");
  return dir;
}

async function openSession(dir) {
  const off = await guardrailsOff(dir, "approved-block-fixture", "all", STORY, "test-project");
  expect(off.ok, JSON.stringify(off)).toBe(true);
  return off;
}

async function preview(dir, extra = {}) {
  return guardrailsReviewPreview(
    dir,
    { projectId: "test-project", token: "tok", ...extra },
    { checkLease: ownerLease, runGate: vi.fn(async () => ({ steps: [], reviewVerdict: "pass" })), runTests: vi.fn(noTests) },
  );
}

/** AC9: a session on a story whose approved source cannot be established; work.txt equals its block. */
async function sourceUnavailableRun(opts) {
  const dir = makeProject([{ path: "work.txt", block: APPROVED }], opts);
  await openSession(dir);
  const before = headOf(dir);
  put(dir, "work.txt", APPROVED);
  const { pre, events: preEvents } = await previewWithEvents(dir);
  const res = await guardrailsOn(dir, {}, "test-project");
  return { dir, before, pre, preEvents, res };
}

const BROKEN_FRONTMATTER = ["---", `id: "${STORY}"`, 'phase: "arch-approved"', "targetFiles: [unclosed", "---", "", "## Problem", ""].join("\n");
const NOTE_REL = `notes/${STORY}.md`;

/** A committed story with every path in `files` as an op create target, then each file written DIVERGED. */
function abortFixture(files) {
  const dir = makeProject(files.map((p) => ({ path: p, block: APPROVED })));
  const headCommit = headOf(dir);
  for (const p of files) put(dir, p, DIVERGED);
  return { dir, headCommit };
}

/** AC9: a targetFiles list whose entry is a plain string, not a path/op object (the guardrails-on-syncs-hooks fixture's former form). */
const PLAIN_STRING_TARGET_FILES = ["---", `id: "${STORY}"`, 'phase: "arch-approved"', "targetFiles:", '  - "work.txt"', "---", "", "## Problem", ""].join("\n");
const STRING_TARGET_FILES = ["---", `id: "${STORY}"`, 'phase: "arch-approved"', 'targetFiles: "work.txt"', "---", "", "## Problem", ""].join("\n");

/** Every guardrails.review_preview event on the shared telemetry mock (tests/setup.mjs), in call order. */
const previewEvents = () =>
  ensureTelemetryStorage("/x").emit.mock.calls.filter((c) => c[0] === "guardrails.review_preview");

/** One preview call and the guardrails.review_preview events that call alone emitted. */
async function previewWithEvents(dir, extra = {}) {
  const before = previewEvents().length;
  const pre = await preview(dir, extra);
  return { pre, events: previewEvents().slice(before) };
}

const HALT_LOG_PREFIX = "[rks] guardrails_on: off-rail ship halted (";
let warnSpy = null;
/** Capture console.warn for one guardrailsOn call; afterEach restores it. */
function spyWarn() {
  warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
  return warnSpy;
}
/** The approved-block halt lines written through console.warn. */
const haltLogLines = (spy) =>
  spy.mock.calls.map((c) => c.map(String).join(" ")).filter((l) => l.startsWith(HALT_LOG_PREFIX));

describe("off-rail ship approved-block conformance", () => {
  beforeEach(() => {
    savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "rks-approved-block-home-"));
    process.env.HOME = tmpHome;
    process.env.USERPROFILE = tmpHome;
    process.env.XDG_CONFIG_HOME = path.join(tmpHome, ".config");
    m.runGitPR.mockClear();
    m.runStagingMerge.mockClear();
    m.runCycleComplete.mockClear();
    m.commitAndEmbed.mockClear();
    // The note path is resolved from the project root, never from a vault configured on this machine.
    vi.stubEnv("DENDRON_VAULT_PATH", "");
    vi.stubEnv("ROUTEKIT_NOTES_DIR", "");
  });

  afterEach(() => {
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

  it("AC1 halts with approved_block_divergence and aborts the build before any branch, staging, commit or PR", async () => {
    const dir = makeProject([{ path: "work.txt", block: APPROVED }]);
    await openSession(dir);
    const before = headOf(dir);
    put(dir, "work.txt", DIVERGED);

    const res = await guardrailsOn(dir, {}, "test-project");

    expect(res.ok).toBe(true);
    expect(res.haltReason).toBe("approved_block_divergence");
    expect(res.shipOutcome).toBe("halted");
    expect(res.autoShipped).toBe(false);
    expect(res.buildAborted).toBe(true);
    expect(res.routeTo).toBe("po");
    expect(res.storyId).toBe(STORY);
    expect(res.abort).toMatchObject({ ok: true, resetToCommit: before });
    expect(res.abort.discardedPaths).toContain("work.txt");
    expect(res.resumeCall).toBeUndefined();
    expect(res.message).toMatch(/PO/);
    expect(res.message).toMatch(/QA/);
    expect(res.message).toMatch(/ARCH/);
    expect(headOf(dir)).toBe(before);
    expect(offRailBranches(dir)).toBe("");
    expect(stagedPaths(dir)).toBe("");
    expect(git(dir, "branch", "--show-current").stdout.trim()).toBe("dev");
    expect(m.commitAndEmbed).not.toHaveBeenCalled();
    expect(m.runGitPR).not.toHaveBeenCalled();
    expect(m.runStagingMerge).not.toHaveBeenCalled();
    // Aborted: work.txt was absent at the session start commit, so it is gone; its bytes survive only in the patch.
    expect(fs.existsSync(path.join(dir, "work.txt"))).toBe(false);
    const patches = abortPatches(dir);
    expect(patches).toHaveLength(1);
    expect(path.basename(String(res.abort.patchPath))).toBe(path.basename(patches[0]));
    expect(fs.readFileSync(patches[0], "utf8")).toContain("line TWO");
    // No halt record: there is nothing to resume.
    expect(fs.existsSync(path.join(haltsDir(dir), `${STORY}.json`))).toBe(false);
    expect(fs.existsSync(path.join(dir, ".routekit/hooks/enforce-plan-scope.mjs"))).toBe(true);
    expect(fs.existsSync(path.join(dir, ".routekit/hooks.bak/enforce-plan-scope.mjs"))).toBe(false);
  }, 30_000);

  it("AC2 lists every diverging create path with firstDifferingLine, approvedLine and shippedLine", async () => {
    const dir = makeProject([
      { path: "work.txt", block: APPROVED },
      { path: "other.txt", block: APPROVED },
      { path: "same.txt", block: APPROVED },
    ]);
    await openSession(dir);
    put(dir, "work.txt", DIVERGED);
    put(dir, "other.txt", "line one\nline two\nline 3\n");
    put(dir, "same.txt", APPROVED);

    const res = await guardrailsOn(dir, {}, "test-project");

    expect(res.haltReason).toBe("approved_block_divergence");
    expect(Array.isArray(res.divergentFiles)).toBe(true);
    expect(res.divergentFiles.map((f) => f.path).sort()).toEqual(["other.txt", "work.txt"]);
    expect(res.divergentFiles.find((f) => f.path === "work.txt")).toMatchObject({
      path: "work.txt",
      firstDifferingLine: 2,
      approvedLine: "line two",
      shippedLine: "line TWO",
    });
    expect(res.divergentFiles.find((f) => f.path === "other.txt")).toMatchObject({
      path: "other.txt",
      firstDifferingLine: 3,
      approvedLine: "line three",
      shippedLine: "line 3",
    });
  }, 30_000);

  it("AC3 ships create targets equal to their approved block after CRLF and trailing-newline normalisation", async () => {
    const dir = makeProject([
      { path: "crlf.txt", block: APPROVED },
      { path: "trailing.txt", block: APPROVED },
    ]);
    await openSession(dir);
    put(dir, "crlf.txt", "line one\r\nline two\r\nline three\r\n");
    put(dir, "trailing.txt", "line one\nline two\nline three\n\n\n");

    const res = await guardrailsOn(dir, {}, "test-project");

    expect(res.haltReason ?? null).not.toBe("approved_block_divergence");
    expect(res.divergentFiles ?? []).toEqual([]);
    expect(res.autoShipped).toBe(true);
  }, 30_000);

  it("AC3 halts on any other difference, such as a trailing space on a line", async () => {
    const dir = makeProject([{ path: "work.txt", block: APPROVED }]);
    await openSession(dir);
    put(dir, "work.txt", "line one \nline two\nline three\n");

    const res = await guardrailsOn(dir, {}, "test-project");

    expect(res.haltReason).toBe("approved_block_divergence");
    expect(res.divergentFiles).toHaveLength(1);
    expect(res.divergentFiles[0]).toMatchObject({
      path: "work.txt",
      firstDifferingLine: 1,
      approvedLine: "line one",
      shippedLine: "line one ",
    });
  }, 30_000);

  it("AC4 halts fail-closed when a changed create target has no extractable approved block", async () => {
    const dir = makeProject([{ path: "noblock.txt", block: null }]);
    await openSession(dir);
    const before = headOf(dir);
    put(dir, "noblock.txt", "anything at all\n");

    const res = await guardrailsOn(dir, {}, "test-project");

    expect(res.haltReason).toBe("approved_block_divergence");
    expect(res.autoShipped).toBe(false);
    expect(res.divergentFiles).toHaveLength(1);
    expect(res.divergentFiles[0]).toMatchObject({ path: "noblock.txt", approvedLine: null });
    expect(res.buildAborted).toBe(true);
    expect(fs.existsSync(path.join(dir, "noblock.txt"))).toBe(false);
    expect(headOf(dir)).toBe(before);
    expect(m.commitAndEmbed).not.toHaveBeenCalled();
  }, 30_000);

  it("AC5 review preview reports the same divergentFiles and a blocking verdict", async () => {
    const dir = makeProject([{ path: "work.txt", block: APPROVED }]);
    await openSession(dir);
    put(dir, "work.txt", DIVERGED);

    const { pre, events } = await previewWithEvents(dir);

    expect(pre.reviewVerdict).toBe("block");
    // AC16, amended by backlog.fix.offrail-abort-sweeps-every-issue: the preview keeps looking after the failed
    // check, so the stub gate was called (gateReviewVerdict pass), but it reported no completed review (no
    // reviewed: true), so there is still no reviewedRange, reviewFindings or phase-advance key; exactly one
    // blocked event for this call.
    expect(pre.gateReviewVerdict).toBe("pass");
    expect("reviewedRange" in pre).toBe(false);
    expect("reviewFindings" in pre).toBe(false);
    expect(["phaseAdvanceSuppression", "phaseAdvanceNotice"].filter((k) => k in pre)).toEqual([]);
    expect(events).toHaveLength(1);
    expect(events[0][2]).toEqual({ problemId: STORY, verdict: "block", suppressionReason: null, haltReason: "approved_block_divergence" });
    expect(pre.divergentFiles).toHaveLength(1);
    expect(pre.divergentFiles[0]).toMatchObject({ path: "work.txt", firstDifferingLine: 2 });
    expect(pre.onShip).toBe("abort");
    expect(pre.routeTo).toBe("po");

    const on = await guardrailsOn(dir, {}, "test-project");

    expect(on.haltReason).toBe("approved_block_divergence");
    expect(on.divergentFiles).toEqual(pre.divergentFiles);
  }, 30_000);

  it("AC6 no option, environment variable or project.json key disables the check", async () => {
    const dir = makeProject([{ path: "work.txt", block: APPROVED }], {
      projectExtra: { approvedBlockConformance: false, approvedBlockCheck: { enabled: false } },
    });
    await openSession(dir);
    put(dir, "work.txt", DIVERGED);
    for (const k of OVERRIDE_ENV) process.env[k] = "1";

    const pre = await preview(dir, { skipApprovedBlockCheck: true, allowDivergence: true, force: true });
    const res = await guardrailsOn(dir, {
      enforcementOverride: { reason: "qa override attempt", approvedBy: "qa" },
      skipApprovedBlockCheck: true,
      allowDivergence: true,
      force: true,
    }, "test-project");

    expect(OVERRIDE_ENV.filter((k) => process.env[k] === "1")).toHaveLength(3);
    expect(pre.reviewVerdict).toBe("block");
    expect(res.haltReason).toBe("approved_block_divergence");
    expect(res.autoShipped).toBe(false);
    expect(m.commitAndEmbed).not.toHaveBeenCalled();
  }, 30_000);

  it("AC7 imports extractCreateFileBlocks from planner-utils and never references plan-ready", () => {
    expect(AUDIT_SRC).toMatch(/import\s*\{[^}]*\bextractCreateFileBlocks\b[^}]*\}\s*from\s*["']\.\/planner-utils\.mjs["']/);
    expect(AUDIT_SRC).not.toMatch(/["']\.\/plan-ready\.mjs["']/);
  });

  it("binds a ./-prefixed directive key to its target as an exact key, not through a strict Map.has", async () => {
    // The directive names ./work.txt; the frontmatter names work.txt. extractCreateFileBlocks keys the
    // block on "./work.txt", so a strict Map.has("work.txt") finds nothing and would report approvedLine null.
    // approvedBlockKeyFor removes the leading ./ before comparing, so the key is an exact key for work.txt and
    // binds one-to-one (AC17).
    const dir = makeProject([{ path: "work.txt", block: null }], {
      // The directive is joined at runtime so this source holds no literal create directive.
      body: ["## Implementation", "", ["//", "CREATE FILE:", "./work.txt"].join(" "), FENCE, "line one", "line two", "line three", FENCE, ""],
    });
    await openSession(dir);
    put(dir, "work.txt", DIVERGED);

    const res = await guardrailsOn(dir, {}, "test-project");

    expect(res.haltReason).toBe("approved_block_divergence");
    expect(res.divergentFiles).toHaveLength(1);
    expect(res.divergentFiles[0]).toMatchObject({
      path: "work.txt",
      firstDifferingLine: 2,
      approvedLine: "line two",
      shippedLine: "line TWO",
    });
  }, 30_000);

  it("AC8 reads the approved block from the note committed at the session start, not the working-tree note", async () => {
    const dir = makeProject([{ path: "work.txt", block: APPROVED }]);
    await openSession(dir);
    put(dir, "work.txt", DIVERGED);
    // The session rewrites the note's ### work.txt block to the same new bytes as the file.
    const notePath = path.join(dir, "notes", `${STORY}.md`);
    const committed = fs.readFileSync(notePath, "utf8");
    const rewritten = committed.replace("line two", "line TWO");
    fs.writeFileSync(notePath, rewritten);

    const { pre, events } = await previewWithEvents(dir);
    const res = await guardrailsOn(dir, {}, "test-project");

    const expected = { path: "work.txt", firstDifferingLine: 2, approvedLine: "line two", shippedLine: "line TWO" };
    expect(rewritten).not.toBe(committed);
    expect(pre.reviewVerdict).toBe("block");
    expect(pre.gateReviewVerdict).toBe("pass");
    expect("reviewedRange" in pre).toBe(false);
    expect("reviewFindings" in pre).toBe(false);
    expect(events).toHaveLength(1);
    expect(events[0][2]).toEqual({ problemId: STORY, verdict: "block", suppressionReason: null, haltReason: "approved_block_divergence" });
    expect(pre.divergentFiles).toHaveLength(1);
    expect(pre.divergentFiles[0]).toMatchObject(expected);
    expect(res.haltReason).toBe("approved_block_divergence");
    expect(res.autoShipped).toBe(false);
    expect(res.divergentFiles).toHaveLength(1);
    expect(res.divergentFiles[0]).toMatchObject(expected);
    // The abort never touches the story note: the in-session rewrite is still in the worktree.
    expect(fs.readFileSync(notePath, "utf8")).toBe(rewritten);
    expect(res.abort.discardedPaths).not.toContain(NOTE_REL);
    expect(m.commitAndEmbed).not.toHaveBeenCalled();
  }, 30_000);

  it("AC9 halts with approved_block_source_unavailable when the note is not tracked at the session start commit", async () => {
    const { before, pre, preEvents, res } = await sourceUnavailableRun({ commitNote: false });

    expect(pre.reviewVerdict).toBe("block");
    expect(pre.gateReviewVerdict).toBe("pass");
    expect("reviewedRange" in pre).toBe(false);
    expect("reviewFindings" in pre).toBe(false);
    expect(preEvents).toHaveLength(1);
    expect(preEvents[0][2]).toEqual({ problemId: STORY, verdict: "block", suppressionReason: null, haltReason: "approved_block_source_unavailable" });
    expect(pre.approvedBlockSource).toMatchObject({ cause: "note_not_tracked" });
    expect(res.ok).toBe(true);
    expect(res.haltReason).toBe("approved_block_source_unavailable");
    expect(res.shipOutcome).toBe("halted");
    expect(res.autoShipped).toBe(false);
    expect(res.buildAborted).toBe(true);
    expect(res.approvedBlockSource).toMatchObject({ cause: "note_not_tracked", commit: before });
    expect(String(res.approvedBlockSource.notePath)).toContain(`${STORY}.md`);
    expect(res.approvedBlockSource).toEqual(pre.approvedBlockSource);
    expect(m.commitAndEmbed).not.toHaveBeenCalled();
  }, 30_000);

  it("AC9 halts with approved_block_source_unavailable when the committed note's frontmatter cannot be parsed", async () => {
    const { dir, before, pre, preEvents, res } = await sourceUnavailableRun({ committedNote: BROKEN_FRONTMATTER });

    expect(pre.gateReviewVerdict).toBe("pass");
    expect("reviewedRange" in pre).toBe(false);
    expect("reviewFindings" in pre).toBe(false);
    expect(preEvents).toHaveLength(1);
    expect(preEvents[0][2]).toEqual({ problemId: STORY, verdict: "block", suppressionReason: null, haltReason: "approved_block_source_unavailable" });

    expect(git(dir, "show", `${before}:notes/${STORY}.md`).stdout).toContain("targetFiles: [unclosed");
    expect(pre.reviewVerdict).toBe("block");
    expect(pre.approvedBlockSource).toMatchObject({ cause: "frontmatter_unparseable" });
    expect(res.haltReason).toBe("approved_block_source_unavailable");
    expect(res.shipOutcome).toBe("halted");
    expect(res.autoShipped).toBe(false);
    expect(res.buildAborted).toBe(true);
    expect(res.approvedBlockSource).toMatchObject({ cause: "frontmatter_unparseable", commit: before });
    expect(res.approvedBlockSource).toEqual(pre.approvedBlockSource);
    expect(m.commitAndEmbed).not.toHaveBeenCalled();
  }, 30_000);

  it("AC9 halts with approved_block_source_unavailable when the committed note's targetFiles is not a list", async () => {
    const { dir, before, pre, preEvents, res } = await sourceUnavailableRun({ committedNote: STRING_TARGET_FILES });

    expect(pre.gateReviewVerdict).toBe("pass");
    expect("reviewedRange" in pre).toBe(false);
    expect("reviewFindings" in pre).toBe(false);
    expect(preEvents).toHaveLength(1);
    expect(preEvents[0][2]).toEqual({ problemId: STORY, verdict: "block", suppressionReason: null, haltReason: "approved_block_source_unavailable" });

    expect(git(dir, "show", `${before}:notes/${STORY}.md`).stdout).toContain('targetFiles: "work.txt"');
    expect(pre.reviewVerdict).toBe("block");
    expect(pre.approvedBlockSource).toMatchObject({ cause: "target_files_unreadable" });
    expect(res.haltReason).toBe("approved_block_source_unavailable");
    expect(res.shipOutcome).toBe("halted");
    expect(res.autoShipped).toBe(false);
    expect(res.buildAborted).toBe(true);
    expect(res.approvedBlockSource).toMatchObject({ cause: "target_files_unreadable", commit: before });
    expect(res.approvedBlockSource).toEqual(pre.approvedBlockSource);
    expect(m.commitAndEmbed).not.toHaveBeenCalled();
  }, 30_000);

  it("AC9 halts with approved_block_source_unavailable when the committed note's targetFiles list holds a plain-string entry", async () => {
    // A list is not enough: every entry must be an object with a string path, so a plain-string entry is unreadable.
    const { dir, before, pre, preEvents, res } = await sourceUnavailableRun({ committedNote: PLAIN_STRING_TARGET_FILES });

    expect(pre.gateReviewVerdict).toBe("pass");
    expect("reviewedRange" in pre).toBe(false);
    expect("reviewFindings" in pre).toBe(false);
    expect(preEvents).toHaveLength(1);
    expect(preEvents[0][2]).toEqual({ problemId: STORY, verdict: "block", suppressionReason: null, haltReason: "approved_block_source_unavailable" });

    expect(git(dir, "show", `${before}:notes/${STORY}.md`).stdout).toContain('  - "work.txt"');
    expect(pre.reviewVerdict).toBe("block");
    expect(pre.approvedBlockSource).toMatchObject({ cause: "target_files_unreadable" });
    expect(res.haltReason).toBe("approved_block_source_unavailable");
    expect(res.shipOutcome).toBe("halted");
    expect(res.autoShipped).toBe(false);
    expect(res.buildAborted).toBe(true);
    expect(res.approvedBlockSource).toMatchObject({ cause: "target_files_unreadable", commit: before });
    expect(res.approvedBlockSource).toEqual(pre.approvedBlockSource);
    expect(m.commitAndEmbed).not.toHaveBeenCalled();
  }, 30_000);

  it("AC11 discards only the session's ship paths, keeps a pre-existing dirty ship path and touches nothing else", async () => {
    const dir = makeProject([{ path: "work.txt", block: APPROVED }, { path: "pre.txt", block: APPROVED }]);
    // pre.txt is dirty (untracked) when the session opens, so it is in preExistingDirty.
    put(dir, "pre.txt", APPROVED);
    await openSession(dir);
    const before = headOf(dir);
    put(dir, "work.txt", DIVERGED);
    // An ignored path outside the ship paths.
    put(dir, ".rks/telemetry/keep.log", "keep\n");
    const notePath = path.join(dir, NOTE_REL);
    const noteBefore = fs.readFileSync(notePath);
    const hookPath = path.join(dir, ".routekit/hooks/enforce-plan-scope.mjs");
    const warn = spyWarn();

    const res = await guardrailsOn(dir, {}, "test-project");
    const haltLines = haltLogLines(warn);

    expect(res.haltReason).toBe("approved_block_divergence");
    expect(res.abort.ok).toBe(true);
    expect(res.abort.discardedPaths).toContain("work.txt");
    expect(res.abort.discardedPaths).not.toContain("pre.txt");
    expect(res.abort.keptPreExisting).toContain("pre.txt");
    expect(fs.existsSync(path.join(dir, "work.txt"))).toBe(false);
    expect(fs.readFileSync(path.join(dir, "pre.txt"), "utf8")).toBe(APPROVED);
    expect(fs.readFileSync(path.join(dir, "README.md"), "utf8")).toBe("# test\n");
    expect(fs.readFileSync(path.join(dir, ".rks/telemetry/keep.log"), "utf8")).toBe("keep\n");
    expect(headOf(dir)).toBe(before);
    expect(stagedPaths(dir)).toBe("");
    expect(offRailBranches(dir)).toBe("");
    // Only ship paths that match allowedFiles are touched: the rail's own files and the note are left alone.
    expect(res.buildAborted).toBe(true);
    expect(res.abort.discardedPaths).toEqual(["work.txt"]);
    expect(res.abort.keptArtifacts).toEqual([]);
    expect(typeof res.sessionId).toBe("string");
    expect(sessionEndEntries(dir, res.sessionId)).toHaveLength(1);
    expect(fs.readFileSync(hookPath, "utf8")).toBe("// hook");
    expect(fs.readFileSync(notePath).equals(noteBefore)).toBe(true);
    expect(allAbortPatches(dir)).toHaveLength(1);
    // AC15: a completed abort writes one halt line naming its discardedPaths and patchPath.
    expect(typeof res.abort.patchPath).toBe("string");
    expect(haltLines).toHaveLength(1);
    expect(haltLines[0]).toContain("off-rail ship halted (approved_block_divergence)");
    expect(haltLines[0]).toContain("build aborted");
    expect(haltLines[0]).not.toContain("NOT aborted");
    expect(haltLines[0]).toContain("discardedPaths: work.txt");
    expect(haltLines[0]).toContain(`patchPath: ${res.abort.patchPath}`);
  }, 30_000);

  it("AC11 a diverging create target pre-staged with git add leaves nothing staged and no file", async () => {
    const dir = makeProject([{ path: "work.txt", block: APPROVED }]);
    await openSession(dir);
    const before = headOf(dir);
    put(dir, "work.txt", DIVERGED);
    const add = git(dir, "add", "--", "work.txt");
    const stagedBefore = stagedPaths(dir);

    const res = await guardrailsOn(dir, {}, "test-project");

    expect(add.status).toBe(0);
    expect(stagedBefore).toBe("work.txt");
    expect(res.haltReason).toBe("approved_block_divergence");
    expect(res.abort.ok).toBe(true);
    expect(res.buildAborted).toBe(true);
    expect(res.abort.discardedPaths).toEqual(["work.txt"]);
    expect(fs.existsSync(path.join(dir, "work.txt"))).toBe(false);
    expect(stagedPaths(dir)).toBe("");
    expect(headOf(dir)).toBe(before);
    expect(offRailBranches(dir)).toBe("");
    expect(allAbortPatches(dir)).toHaveLength(1);
    expect(m.commitAndEmbed).not.toHaveBeenCalled();
  }, 30_000);

  it("AC12 discards nothing and reports patch_write_failed when the abort patch cannot be written", async () => {
    const dir = makeProject([{ path: "work.txt", block: APPROVED }]);
    await openSession(dir);
    const before = headOf(dir);
    put(dir, "work.txt", DIVERGED);
    // A regular file where the patch directory must go: creating that directory fails for any user, root included.
    put(dir, `.rks/state/offrail-halts/${STORY}`, "blocker\n");
    const warn = spyWarn();

    const res = await guardrailsOn(dir, {}, "test-project");
    const haltLines = haltLogLines(warn);

    expect(res.haltReason).toBe("approved_block_divergence");
    expect(res.autoShipped).toBe(false);
    expect(res.abort).toMatchObject({ ok: false, cause: "patch_write_failed", discardedPaths: [], patchPath: null });
    expect(res.buildAborted).toBe(false);
    expect(res.routeTo).toBe("po");
    expect(res.storyId).toBe(STORY);
    expect(res.message).toMatch(/NOT aborted/);
    expect(res.message).toMatch(/still in the worktree/);
    expect(res.message).toMatch(/PO/);
    expect(res.message).toMatch(/QA/);
    expect(res.message).toMatch(/ARCH/);
    expect(allAbortPatches(dir)).toEqual([]);
    expect(fs.readFileSync(path.join(dir, "work.txt"), "utf8")).toBe(DIVERGED);
    expect(fs.readFileSync(path.join(dir, `.rks/state/offrail-halts/${STORY}`), "utf8")).toBe("blocker\n");
    // AC15: the failed abort is logged with its cause and error, and names no discarded path and no patch.
    expect(typeof res.abort.error).toBe("string");
    expect(res.abort.error.length).toBeGreaterThan(0);
    expect(haltLines).toHaveLength(1);
    expect(haltLines[0]).toContain("off-rail ship halted (approved_block_divergence)");
    expect(haltLines[0]).toContain("NOT aborted");
    expect(haltLines[0]).toContain("patch_write_failed");
    expect(haltLines[0]).toContain(res.abort.error);
    expect(haltLines[0]).toContain("discardedPaths: (none)");
    expect(haltLines[0]).toContain("patchPath: (none)");
    expect(headOf(dir)).toBe(before);
    expect(stagedPaths(dir)).toBe("");
    expect(offRailBranches(dir)).toBe("");
    expect(m.commitAndEmbed).not.toHaveBeenCalled();
  }, 30_000);

  it("AC12 review preview never writes an abort patch and never discards", async () => {
    const dir = makeProject([{ path: "work.txt", block: APPROVED }]);
    await openSession(dir);
    const before = headOf(dir);
    put(dir, "work.txt", DIVERGED);

    const pre = await preview(dir);

    expect(pre.reviewVerdict).toBe("block");
    expect(pre.onShip).toBe("abort");
    expect(pre.routeTo).toBe("po");
    expect(fs.readFileSync(path.join(dir, "work.txt"), "utf8")).toBe(DIVERGED);
    expect(fs.existsSync(path.join(haltsDir(dir), STORY))).toBe(false);
    expect(abortPatches(dir)).toEqual([]);
    expect(headOf(dir)).toBe(before);
    expect(stagedPaths(dir)).toBe("");
  }, 30_000);

  it("AC12 abortApprovedBlockBuild discards nothing and writes no patch when the pre-session state is unknown", () => {
    const { dir, headCommit } = abortFixture(["work.txt"]);
    const restorePath = vi.fn();
    const sessions = [
      { headCommit, problemId: STORY },
      { headCommit, problemId: STORY, dirtyAtStart: true },
      { headCommit, problemId: STORY, preExistingDirty: null, dirtyAtStart: true },
    ];
    const results = sessions.map((activeSession) =>
      abortApprovedBlockBuild(dir, { activeSession, stagePaths: ["work.txt"], allowedFiles: ["work.txt"], noteRel: NOTE_REL }, { restorePath }));

    expect(results).toHaveLength(3);
    expect(results.map((r) => [r.ok, r.cause, r.discardedPaths, r.patchPath])).toEqual([
      [false, "pre_session_state_unknown", [], null],
      [false, "pre_session_state_unknown", [], null],
      [false, "pre_session_state_unknown", [], null],
    ]);
    expect(restorePath).not.toHaveBeenCalled();
    expect(fs.readFileSync(path.join(dir, "work.txt"), "utf8")).toBe(DIVERGED);
    expect(fs.existsSync(path.join(haltsDir(dir), STORY))).toBe(false);
    expect(allAbortPatches(dir)).toEqual([]);
  });

  it("AC12 abortApprovedBlockBuild reports history_unreadable and discards nothing when the start commit cannot be read", () => {
    const { dir } = abortFixture(["work.txt"]);
    const restorePath = vi.fn();
    const starts = ["not-a-commit", "0".repeat(40), null];
    const results = starts.map((headCommit) =>
      abortApprovedBlockBuild(dir, {
        activeSession: { headCommit, problemId: STORY, preExistingDirty: [] },
        stagePaths: ["work.txt"],
        allowedFiles: ["work.txt"],
        noteRel: NOTE_REL,
      }, { restorePath }));

    expect(results).toHaveLength(3);
    expect(results.map((r) => [r.ok, r.cause, r.discardedPaths, r.patchPath, r.resetToCommit])).toEqual(
      starts.map((s) => [false, "history_unreadable", [], null, s]),
    );
    expect(results.filter((r) => typeof r.error === "string" && r.error.length > 0)).toHaveLength(3);
    expect(restorePath).not.toHaveBeenCalled();
    expect(fs.readFileSync(path.join(dir, "work.txt"), "utf8")).toBe(DIVERGED);
    expect(fs.existsSync(path.join(haltsDir(dir), STORY))).toBe(false);
    expect(allAbortPatches(dir)).toEqual([]);
  });

  it("AC13 reports committed_in_session and discards nothing when the session committed a diverging create target", async () => {
    const dir = makeProject([{ path: "work.txt", block: APPROVED }]);
    await openSession(dir);
    const before = headOf(dir);
    put(dir, "work.txt", DIVERGED);
    const add = git(dir, "add", "--", "work.txt");
    const commit = git(dir, "commit", "-q", "-m", "in-session commit");
    const after = headOf(dir);

    const res = await guardrailsOn(dir, {}, "test-project");

    expect([add.status, commit.status]).toEqual([0, 0]);
    expect(after).not.toBe(before);
    expect(res.ok).toBe(true);
    expect(res.haltReason).toBe("approved_block_divergence");
    expect(res.autoShipped).toBe(false);
    expect(res.abort).toMatchObject({ ok: false, cause: "committed_in_session", discardedPaths: [], patchPath: null });
    expect(res.abort.committedPaths).toContain("work.txt");
    expect(res.buildAborted).toBe(false);
    expect(res.routeTo).toBe("po");
    expect(res.storyId).toBe(STORY);
    expect(res.message).toMatch(/NOT aborted/);
    expect(res.message).toMatch(/still on the branch/);
    expect(allAbortPatches(dir)).toEqual([]);
    expect(headOf(dir)).toBe(after);
    expect(offRailBranches(dir)).toBe("");
    expect(fs.readFileSync(path.join(dir, "work.txt"), "utf8")).toBe(DIVERGED);
    expect(m.commitAndEmbed).not.toHaveBeenCalled();
    expect(m.runGitPR).not.toHaveBeenCalled();
  }, 30_000);

  it("AC14 readApprovedCreateBlocks reports read_failed with an error for a start commit that is not a commit id", () => {
    const dir = makeProject([{ path: "work.txt", block: APPROVED }]);

    const res = readApprovedCreateBlocks(dir, { problemId: STORY, headCommit: "not-a-commit" });

    expect(res.ok).toBe(false);
    expect(res.source.cause).toBe("read_failed");
    expect(res.source.commit).toBe("not-a-commit");
    expect(String(res.source.notePath)).toContain(`${STORY}.md`);
    expect(String(res.error)).toMatch(/not a commit id/);
  });

  it("AC14 review preview blocks with no_story when the session record carries no problemId", async () => {
    const dir = makeProject([{ path: "work.txt", block: APPROVED }]);
    const headCommit = headOf(dir);
    // Written directly, the way guardrails-review-preview.test.mjs writes its session records, without problemId.
    put(dir, ".rks/active-scope.json", JSON.stringify({ writeMode: "scoped", allowedFiles: ["work.txt"] }) + "\n");
    put(dir, ".rks/guardrails-off-sessions.jsonl", JSON.stringify({ sessionId: "sess-no-story", startedAt: new Date().toISOString(), headCommit, branch: "dev", reason: "fixture" }) + "\n");
    put(dir, "work.txt", APPROVED);

    const pre = await preview(dir);

    expect(pre.ok).toBe(true);
    expect(pre.reviewVerdict).toBe("block");
    expect(pre.haltReason).toBe("approved_block_source_unavailable");
    expect(pre.approvedBlockSource).toEqual({ notePath: null, commit: headCommit, cause: "no_story" });
    expect(pre.onShip).toBe("abort");
    expect(pre.routeTo).toBe("po");
    expect(pre.storyId).toBeNull();
    expect(allAbortPatches(dir)).toEqual([]);
  });

  it("AC14 abortApprovedBlockBuild reports discard_failed with only the paths restored before it stopped", () => {
    const { dir, headCommit } = abortFixture(["a.txt", "b.txt"]);
    const calls = [];
    const restorePath = (root, commit, rel) => {
      calls.push(rel);
      if (calls.length === 2) throw new Error("injected restore failure");
      fs.rmSync(path.join(root, rel), { force: true });
    };

    const res = abortApprovedBlockBuild(dir, {
      activeSession: { headCommit, problemId: STORY, preExistingDirty: [] },
      stagePaths: ["a.txt", "b.txt"],
      allowedFiles: ["a.txt", "b.txt"],
      noteRel: NOTE_REL,
    }, { restorePath });

    expect(calls).toEqual(["a.txt", "b.txt"]);
    expect(res.ok).toBe(false);
    expect(res.cause).toBe("discard_failed");
    expect(String(res.error)).toMatch(/injected restore failure/);
    expect(res.discardedPaths).toEqual(["a.txt"]);
    expect(typeof res.patchPath).toBe("string");
    expect(res.patchPath.endsWith(".approved-block-abort.patch")).toBe(true);
    expect(fs.existsSync(path.join(dir, res.patchPath))).toBe(true);
    expect(fs.readFileSync(path.join(dir, res.patchPath), "utf8")).toContain("line TWO");
    expect(allAbortPatches(dir)).toHaveLength(1);
    expect(fs.existsSync(path.join(dir, "a.txt"))).toBe(false);
    expect(fs.readFileSync(path.join(dir, "b.txt"), "utf8")).toBe(DIVERGED);
  });

  it("AC15 guardrailsOn logs every approved-block halt, discard_failed included, before it returns", () => {
    // discard_failed needs deps.restorePath, which guardrailsOn never passes, so it cannot be produced through
    // guardrailsOn. The halt branch is asserted instead: the log line is written unconditionally, after the
    // abort and immediately before the return, so every abort outcome reaches the same helper whose completed
    // and not-aborted lines the AC11 and AC12 patch_write_failed tests observe.
    const previewAt = AUDIT_SRC.indexOf("export async function guardrailsReviewPreview");
    const helperAt = AUDIT_SRC.indexOf("function approvedBlockHaltLogLine(");
    const onAt = AUDIT_SRC.indexOf("export async function guardrailsOn");
    const onSrc = onAt === -1 ? "" : AUDIT_SRC.slice(onAt);
    const abortAt = onSrc.indexOf("const abort = abortApprovedBlockBuild(");
    const warnAt = onSrc.indexOf("console.warn(approvedBlockHaltLogLine(");
    const between = abortAt === -1 || warnAt === -1 ? "" : onSrc.slice(abortAt, warnAt);
    const tail = warnAt === -1 ? "" : onSrc.slice(warnAt);

    expect([previewAt, helperAt, onAt, abortAt, warnAt].filter((i) => i === -1)).toEqual([]);
    expect(helperAt).toBeLessThan(previewAt);
    expect(abortAt).toBeLessThan(warnAt);
    expect(between).not.toMatch(/\breturn\b/);
    expect(between).not.toMatch(/if\s*\([^)]*\babort\b/);
    expect(between).not.toMatch(/restorePath/);
    expect(tail).toMatch(/^console\.warn\(approvedBlockHaltLogLine\(\{[^}]*\babort\b[^}]*\}\)\);\s*return finalizeShipOutcome\(response\);/);
    expect(onSrc.split("console.warn(approvedBlockHaltLogLine(").length - 1).toBe(1);
  });

  it("AC16 a blocked review preview emits exactly one guardrails.review_preview event and, after a gate run with no completed review, has no reviewedRange or reviewFindings key", async () => {
    const dir = makeProject([{ path: "work.txt", block: APPROVED }]);
    const headCommit = headOf(dir);
    // Written directly without problemId, as in the AC14 no_story test, so the preview blocks on approved_block_source_unavailable.
    put(dir, ".rks/active-scope.json", JSON.stringify({ writeMode: "scoped", allowedFiles: ["work.txt"] }) + "\n");
    put(dir, ".rks/guardrails-off-sessions.jsonl", JSON.stringify({ sessionId: "sess-no-story-telemetry", startedAt: new Date().toISOString(), headCommit, branch: "dev", reason: "fixture" }) + "\n");
    put(dir, "work.txt", APPROVED);

    const { pre, events } = await previewWithEvents(dir);

    expect(pre.ok).toBe(true);
    expect(pre.reviewVerdict).toBe("block");
    expect(pre.haltReason).toBe("approved_block_source_unavailable");
    expect(pre.gateReviewVerdict).toBe("pass");
    expect("reviewedRange" in pre).toBe(false);
    expect("reviewFindings" in pre).toBe(false);
    expect(["phaseAdvanceSuppression", "phaseAdvanceNotice"].filter((k) => k in pre)).toEqual([]);
    expect(events).toHaveLength(1);
    expect(events[0][1]).toBe("test-project");
    expect(events[0][2]).toEqual({ problemId: null, verdict: "block", suppressionReason: null, haltReason: "approved_block_source_unavailable" });
  });

  it("AC17 compares two create targets that share a path suffix each with its own block, whatever the block order", async () => {
    const SUB_APPROVED = "sub one\nsub two\nsub three\n";
    const SUB_DIVERGED = "sub one\nsub TWO\nsub three\n";
    const work = { path: "work.txt", block: APPROVED };
    const sub = { path: "sub/work.txt", block: SUB_APPROVED };
    const workDiverges = [{ path: "work.txt", firstDifferingLine: 2, approvedLine: "line two", shippedLine: "line TWO" }];
    const subDiverges = [{ path: "sub/work.txt", firstDifferingLine: 2, approvedLine: "sub two", shippedLine: "sub TWO" }];
    const cases = [
      { name: "sub block first, work.txt diverges", creates: [sub, work], files: { "sub/work.txt": SUB_APPROVED, "work.txt": DIVERGED }, expected: workDiverges },
      { name: "sub block first, sub/work.txt diverges", creates: [sub, work], files: { "sub/work.txt": SUB_DIVERGED, "work.txt": APPROVED }, expected: subDiverges },
      { name: "work block first, work.txt diverges", creates: [work, sub], files: { "sub/work.txt": SUB_APPROVED, "work.txt": DIVERGED }, expected: workDiverges },
      { name: "work block first, sub/work.txt diverges", creates: [work, sub], files: { "sub/work.txt": SUB_DIVERGED, "work.txt": APPROVED }, expected: subDiverges },
    ];
    const results = [];
    for (const c of cases) {
      const dir = makeProject(c.creates);
      // Positive control: the committed note yields one block per target, keyed by its own path.
      const read = readApprovedCreateBlocks(dir, { problemId: STORY, headCommit: headOf(dir) });
      const off = await guardrailsOff(dir, "approved-block-fixture", "all", STORY, "test-project");
      for (const [rel, text] of Object.entries(c.files)) put(dir, rel, text);
      const res = await guardrailsOn(dir, {}, "test-project");
      results.push({
        name: c.name,
        keys: read.ok ? [...read.blocks.keys()].sort() : null,
        offOk: off.ok,
        haltReason: res.haltReason,
        divergentFiles: res.divergentFiles,
      });
    }

    expect(results).toHaveLength(4);
    expect(results).toEqual(cases.map((c) => ({
      name: c.name,
      keys: ["sub/work.txt", "work.txt"],
      offOk: true,
      haltReason: "approved_block_divergence",
      divergentFiles: c.expected,
    })));
  }, 120_000);

  it("AC17 binds no block when one suffix key matches two create targets, and halts both with approvedLine null", async () => {
    const dir = makeProject([{ path: "a/x.txt", block: null }, { path: "b/x.txt", block: null }], {
      // The directive is joined at runtime so this source holds no literal create directive.
      body: ["## Implementation", "", ["//", "CREATE FILE:", "x.txt"].join(" "), FENCE, "line one", "line two", "line three", FENCE, ""],
    });
    const read = readApprovedCreateBlocks(dir, { problemId: STORY, headCommit: headOf(dir) });
    await openSession(dir);
    const before = headOf(dir);
    put(dir, "a/x.txt", APPROVED);
    put(dir, "b/x.txt", APPROVED);

    const res = await guardrailsOn(dir, {}, "test-project");

    expect(read.ok).toBe(true);
    expect([...read.blocks.keys()]).toEqual(["x.txt"]);
    expect(res.haltReason).toBe("approved_block_divergence");
    expect(res.autoShipped).toBe(false);
    expect([...res.divergentFiles].sort((x, y) => x.path.localeCompare(y.path))).toEqual([
      { path: "a/x.txt", firstDifferingLine: 1, approvedLine: null, shippedLine: "line one" },
      { path: "b/x.txt", firstDifferingLine: 1, approvedLine: null, shippedLine: "line one" },
    ]);
    expect(res.buildAborted).toBe(true);
    expect(headOf(dir)).toBe(before);
    expect(m.commitAndEmbed).not.toHaveBeenCalled();
  }, 30_000);

  it("AC17 binds no block when two exact keys for one create target hold different text", async () => {
    const dir = makeProject([{ path: "work.txt", block: null }], {
      body: [
        "## Implementation",
        "",
        ["//", "CREATE FILE:", "./work.txt"].join(" "),
        FENCE,
        "line one",
        "line two",
        "line three",
        FENCE,
        "",
        "### work.txt",
        "",
        FENCE,
        "other one",
        "other two",
        FENCE,
        "",
      ],
    });
    const read = readApprovedCreateBlocks(dir, { problemId: STORY, headCommit: headOf(dir) });
    await openSession(dir);
    const before = headOf(dir);
    // Equal to the directive block: it still halts, because the two exact keys disagree and neither binds.
    put(dir, "work.txt", APPROVED);

    const res = await guardrailsOn(dir, {}, "test-project");

    expect(read.ok).toBe(true);
    expect([...read.blocks.keys()].sort()).toEqual(["./work.txt", "work.txt"]);
    expect(res.haltReason).toBe("approved_block_divergence");
    expect(res.divergentFiles).toEqual([{ path: "work.txt", firstDifferingLine: 1, approvedLine: null, shippedLine: "line one" }]);
    expect(res.buildAborted).toBe(true);
    expect(fs.existsSync(path.join(dir, "work.txt"))).toBe(false);
    expect(headOf(dir)).toBe(before);
    expect(m.commitAndEmbed).not.toHaveBeenCalled();
  }, 30_000);

  it("AC18 captures and restores an in-scope tracked file under a gitignored directory and keeps an untracked ignored file", async () => {
    const TRACKED = "tracked at the session start\n";
    const LOCAL = "untracked and ignored\n";
    // backlog.fix.anchor-only-edit-story-reaches-build: gen/tracked.txt exists when the session opens, so the note
    // approves the change the session writes to it.
    const dir = makeProject([{ path: "work.txt", block: APPROVED }], {
      edits: ["gen/tracked.txt", "gen/local.txt"],
      approvedEdits: [{ path: "gen/tracked.txt", base: TRACKED, written: "changed in the session\n" }],
    });
    put(dir, ".gitignore", ".rks/telemetry/\n.rks/state/\ngen/\n");
    put(dir, "gen/tracked.txt", TRACKED);
    const setup = [
      git(dir, "add", "--", ".gitignore").status,
      git(dir, "add", "-f", "--", "gen/tracked.txt").status,
      git(dir, "commit", "-q", "-m", "tracked file under an ignored directory").status,
    ];
    await openSession(dir);
    const before = headOf(dir);
    put(dir, "work.txt", DIVERGED);
    put(dir, "gen/tracked.txt", "changed in the session\n");
    put(dir, "gen/local.txt", LOCAL);
    const localIgnored = git(dir, "check-ignore", "-q", "--", "gen/local.txt").status;

    const res = await guardrailsOn(dir, {}, "test-project");
    const patches = abortPatches(dir);
    const patch = patches.length === 1 ? fs.readFileSync(patches[0], "utf8") : "";
    const discarded = Array.isArray(res.abort?.discardedPaths) ? res.abort.discardedPaths : [];
    const missingFromPatch = discarded.filter((p) => !patch.includes(`diff --git a/${p} b/${p}`));

    expect(setup).toEqual([0, 0, 0]);
    expect(localIgnored).toBe(0);
    expect(res.haltReason).toBe("approved_block_divergence");
    expect(res.abort.ok).toBe(true);
    expect(res.buildAborted).toBe(true);
    expect([...discarded].sort()).toEqual(["gen/tracked.txt", "work.txt"]);
    expect(patches).toHaveLength(1);
    expect(discarded).toHaveLength(2);
    expect(missingFromPatch).toEqual([]);
    expect(git(dir, "show", `${before}:gen/tracked.txt`).stdout).toBe(TRACKED);
    expect(fs.readFileSync(path.join(dir, "gen/tracked.txt"), "utf8")).toBe(TRACKED);
    expect(fs.existsSync(path.join(dir, "work.txt"))).toBe(false);
    expect(discarded).not.toContain("gen/local.txt");
    expect(fs.readFileSync(path.join(dir, "gen/local.txt"), "utf8")).toBe(LOCAL);
    expect(stagedPaths(dir)).toBe("");
    expect(headOf(dir)).toBe(before);
    expect(m.commitAndEmbed).not.toHaveBeenCalled();
  }, 30_000);

  it("AC18 abortApprovedBlockBuild reports patch_incomplete and discards nothing when the patch does not capture a discard path", () => {
    const { dir, headCommit } = abortFixture(["work.txt"]);
    const restorePath = vi.fn();

    // README.md is tracked and unchanged, so the patch of the discard set holds no entry for it.
    const res = abortApprovedBlockBuild(dir, {
      activeSession: { headCommit, problemId: STORY, preExistingDirty: [] },
      stagePaths: ["work.txt", "README.md"],
      allowedFiles: ["work.txt", "README.md"],
      noteRel: NOTE_REL,
    }, { restorePath });
    const storyHalts = path.join(haltsDir(dir), STORY);
    const leftovers = fs.existsSync(storyHalts) ? fs.readdirSync(storyHalts) : [];

    expect(res.ok).toBe(false);
    expect(res.cause).toBe("patch_incomplete");
    expect(res.uncapturedPaths).toEqual(["README.md"]);
    expect(res.discardedPaths).toEqual([]);
    expect(res.patchPath).toBeNull();
    expect(String(res.error)).toContain("README.md");
    expect(allAbortPatches(dir)).toEqual([]);
    expect(leftovers).toEqual([]);
    expect(restorePath).not.toHaveBeenCalled();
    expect(fs.readFileSync(path.join(dir, "work.txt"), "utf8")).toBe(DIVERGED);
    expect(fs.readFileSync(path.join(dir, "README.md"), "utf8")).toBe("# test\n");
    expect(stagedPaths(dir)).toBe("");
  });

  it("AC18 the approved-block halt line names abort.uncapturedPaths when present", () => {
    // patch_incomplete cannot be produced through guardrailsOn, so the helper that writes every halt line is asserted.
    const start = AUDIT_SRC.indexOf("function approvedBlockHaltLogLine(");
    const end = start === -1 ? -1 : AUDIT_SRC.indexOf("export async function guardrailsReviewPreview", start);
    const helper = start === -1 || end === -1 ? "" : AUDIT_SRC.slice(start, end);

    expect(helper.length).toBeGreaterThan(0);
    expect(helper).toContain("Array.isArray(abort.uncapturedPaths)");
    expect(helper).toContain("uncapturedPaths: ${abort.uncapturedPaths.join(");
  });

  it("AC18 both abort patch diffs disable external diff drivers and textconv, and the residue check lists ignored paths", () => {
    const start = AUDIT_SRC.indexOf("export function abortApprovedBlockBuild(");
    const end = start === -1 ? -1 : AUDIT_SRC.indexOf("function approvedBlockHaltMessage(", start);
    const abortSrc = start === -1 || end === -1 ? "" : AUDIT_SRC.slice(start, end);

    expect(abortSrc.length).toBeGreaterThan(0);
    expect(abortSrc.split('"--no-ext-diff", "--no-textconv"').length - 1).toBe(2);
    expect(abortSrc).toContain('["status", "--porcelain", "-z", "-uall", "--ignored", "--"');
  });
});
