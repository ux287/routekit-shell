// backlog.fix.offrail-ship-refuses-edit-target-diverging-from-approved-blocks
// rks_guardrails_on and rks_guardrails_review_preview compare every changed target that is neither op "create" nor
// op "delete" with the file at the session start commit plus the story's non-identity SEARCH/REPLACE blocks for it,
// and halt through the shipped approved_block_divergence abort on any difference. Every spawned git process passes
// timeout: and a temp HOME (HOME, USERPROFILE and XDG_CONFIG_HOME under os.tmpdir(), applied after the process.env
// spread). process.env.HOME, USERPROFILE and XDG_CONFIG_HOME also point at a temp dir for the git calls guardrailsOn
// makes itself, and are restored after each test. Block markers, headings, the fence and the dollar patterns are
// built at runtime, so no line of this file is a block marker, a heading or a fence. No assertion sits only inside a
// loop: case results are collected and asserted after it, with a count of the cases checked.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const m = vi.hoisted(() => ({
  runGitPR: vi.fn(async () => ({ ok: true, url: "https://example.invalid/pr/1", number: 1 })),
  runStagingMerge: vi.fn(async () => ({ ok: true })),
  runCycleComplete: vi.fn(async () => ({ ok: true, branch: "staging" })),
  commitAndEmbed: vi.fn(async () => ({ commitId: "mockcommit123", ragEmbedWarning: null })),
}));
const h = vi.hoisted(() => ({
  throwEdits: false,
  editsError: null,
  noteReadError: null,
  frontmatterError: null,
  fault: null,
  commitAlias: null,
  aliasReads: 0,
}));

vi.mock("../../packages/mcp-rks/src/server/git-tools.mjs", () => ({
  runGitPR: m.runGitPR,
  runStagingMerge: m.runStagingMerge,
  runCycleComplete: m.runCycleComplete,
}));
vi.mock("../../packages/mcp-rks/src/shared/commit-and-embed.mjs", () => ({
  commitAndEmbed: m.commitAndEmbed,
}));
// AC12: the real parser, except that it throws h.editsError, or else a simulated failure while h.throwEdits is set, for
// a call made with projectRoot null.
vi.mock("../../packages/mcp-rks/src/llm/reviewer.mjs", async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    extractExplicitEdits: (...args) => {
      if (h.editsError && args[1] === null) throw h.editsError;
      if (h.throwEdits && args[1] === null) throw new Error("simulated edit block parser failure");
      return actual.extractExplicitEdits(...args);
    },
  };
});
// AC12 source errors: the real frontmatter parser, except that it throws h.frontmatterError while that is set. Only
// direct checkApprovedBlockConformance calls set it, so the one parse it fails is the story note's.
vi.mock("../../packages/mcp-rks/src/dendron.mjs", async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    parseFrontmatter: (...args) => {
      if (h.frontmatterError) throw h.frontmatterError;
      return actual.parseFrontmatter(...args);
    },
  };
});

// AC4 base_unreadable (start commit not a commit id): the real note reader, except that while h.commitAlias is set a
// start commit equal to its name reads the note at its sha. readFileAtCommit refuses a non-commit-id itself, so
// without the alias the edit check's own commit-id refusal is never reached.
vi.mock("../../packages/mcp-rks/src/shared/guard-review-store.mjs", async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    readFileAtCommit: (projectRoot, commit, file) => {
      // AC12 source errors: a read of a story note under notes/ throws h.noteReadError while that is set.
      if (h.noteReadError && /^notes\/.*\.md$/.test(String(file))) throw h.noteReadError;
      if (h.commitAlias && commit === h.commitAlias.name) {
        h.aliasReads += 1;
        return actual.readFileAtCommit(projectRoot, h.commitAlias.sha, file);
      }
      return actual.readFileAtCommit(projectRoot, commit, file);
    },
  };
});
// AC4 base_unreadable (git ls-tree listing): child_process is a pass-through mock. Every spawn is real unless h.fault
// returns a result for it. A real spawn whose caller set no timeout gets 60_000 ms.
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

const {
  guardrailsOff,
  guardrailsOn,
  guardrailsReviewPreview,
  checkApprovedBlockConformance,
  approvedBlockSourceObserved,
  approvedBlockSourceLabel,
} = await import(
  "../../packages/mcp-rks/src/server/guardrails-audit.mjs"
);

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const AUDIT_SRC = fs.readFileSync(path.join(ROOT, "packages/mcp-rks/src/server/guardrails-audit.mjs"), "utf8");
const FENCE = "`".repeat(3);
const AT = "@".repeat(2);
const MARK = { search: `${AT}SEARCH`, replace: `${AT}REPLACE`, end: `${AT}END` };
const heading = (p) => ["#".repeat(3), p].join(" ");
const DOLLAR = "$";
const STORY = "test-edit-target-story";
const BASE = "line one\nline two\nline three\n";
const APPROVED_EDIT = "line one\nline 2\nline three\n";
const DIVERGED_EDIT = "line one\nline II\nline three\n";
const BLOCK = { search: "line two", replace: "line 2" };
const CREATE_APPROVED = "alpha\nbeta\n";
const CREATE_DIVERGED = "alpha\nBETA\n";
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

const read = (dir, rel) => fs.readFileSync(path.join(dir, rel), "utf8");
const headOf = (dir) => git(dir, "rev-parse", "HEAD").stdout.trim();
const offRailBranches = (dir) => git(dir, "branch", "--list", "off-rail/*").stdout.trim();
const stagedPaths = (dir) => git(dir, "diff", "--cached", "--name-only").stdout.trim();
const ownerLease = () => ({ status: "held", holderKey: "offrail:fixture", store: "disk", offRail: true });
const noTests = () => ({ exitCode: 0, skipped: true, summary: null });
/** A temp directory outside every fixture project, removed after the test. */
const outsideDir = () => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), "rks-edit-target-outside-"));
  fixtureDirs.push(out);
  return out;
};

/** Every abort patch anywhere under .rks/state, as absolute paths. */
const abortPatches = (dir) => {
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

/** The divergentFiles entry of an edit target that halted for a reason other than content_differs: no line was compared. */
const failClosed = (p, reason) => ({ path: p, op: "edit", reason, firstDifferingLine: null, approvedLine: null, shippedLine: null });
/** Base and working-tree bytes holding two different invalid UTF-8 sequences, which a lossy decode turns into the same U+FFFD. */
const INVALID_BASE = Buffer.concat([Buffer.from("line one\nline two\nline "), Buffer.from([0xff]), Buffer.from("\n")]);
const INVALID_SHIPPED = Buffer.concat([Buffer.from("line one\nline 2\nline "), Buffer.from([0xfe]), Buffer.from("\n")]);
/** The entry of edit.txt written DIVERGED_EDIT against BLOCK. */
const DIFFERS = { path: "edit.txt", op: "edit", reason: "content_differs", firstDifferingLine: 2, approvedLine: "line 2", shippedLine: "line II" };
/** The entry of create target work.txt written CREATE_DIVERGED against CREATE_APPROVED. */
const CREATE_DIFFERS = { path: "work.txt", firstDifferingLine: 2, approvedLine: "beta", shippedLine: "BETA" };

/**
 * The story note. targets: [{ path, op, blocks }]; op defaults to "edit", op null writes no op line, and each of
 * blocks ({ search, replace }) is written under its own heading. creates: [{ path, block }], op create with a fence.
 */
function storyNote({ targets = [], creates = [] }) {
  const lines = ["---", `id: "${STORY}"`, 'title: "edit target fixture"', 'phase: "arch-approved"', "targetFiles:"];
  for (const t of targets) {
    lines.push(`  - path: "${t.path}"`);
    if (t.op !== null) lines.push(`    op: "${t.op ?? "edit"}"`);
  }
  for (const c of creates) lines.push(`  - path: "${c.path}"`, '    op: "create"');
  lines.push("---", "", "## Target Files", "");
  for (const t of targets) {
    for (const b of t.blocks ?? []) lines.push(heading(t.path), MARK.search, b.search, MARK.replace, b.replace, MARK.end, "");
  }
  for (const c of creates) lines.push(heading(c.path), "", FENCE, c.block.replace(/\n$/, ""), FENCE, "");
  return lines.join("\n");
}

/**
 * A 3-branch project (working dev, integration staging) with an arch-approved story. base: files committed before
 * the session starts. commitNote: false leaves the story note untracked at the session start commit.
 */
function makeProject({ targets = [], creates = [], base = {}, links = {}, commitNote = true, projectExtra = {} } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rks-edit-target-"));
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
    // Off-rail admission: with offRail configured, guardrailsOff admits the story only when every target starts with
    // a root. A root is a plain string prefix (matchesOffRailRoot), so these five names admit the targets the session
    // rows declare and any longer path that begins with one of them; no row declares such a path. Without an offRail
    // key the default core-pattern check refuses these project-root targets with non_core_work.
    offRail: { enabled: true, roots: ["edit.txt", "second.txt", "untouched.txt", "gone.txt", "work.txt"] },
    ...projectExtra,
  }, null, 2));
  put(dir, ".gitignore", ".rks/telemetry/\n.rks/state/\n");
  put(dir, "README.md", "# test\n");
  for (const [rel, text] of Object.entries(base)) put(dir, rel, text);
  // links: symlinks committed with the base files, as { path: link target }.
  for (const [rel, to] of Object.entries(links)) fs.symlinkSync(to, path.join(dir, rel));
  git(dir, "init", "-q", "-b", "staging");
  git(dir, "config", "user.email", "qa@example.invalid");
  git(dir, "config", "user.name", "qa");
  git(dir, "config", "commit.gpgsign", "false");
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "init");
  put(dir, `notes/${STORY}.md`, storyNote({ targets, creates }));
  if (commitNote) {
    git(dir, "add", "--", "notes");
    git(dir, "commit", "-q", "-m", "story note");
  }
  git(dir, "checkout", "-q", "-b", "dev");
  return dir;
}

const openSession = (dir) => guardrailsOff(dir, "edit-target-fixture", "all", STORY, "test-project");
const on = (dir, options = {}) => guardrailsOn(dir, options, "test-project");
const preview = (dir, extra = {}) => guardrailsReviewPreview(
  dir,
  { projectId: "test-project", token: "tok", ...extra },
  { checkLease: ownerLease, runGate: vi.fn(async () => ({ steps: [], reviewVerdict: "pass" })), runTests: vi.fn(noTests) },
);
const ONE_EDIT = { targets: [{ path: "edit.txt", blocks: [BLOCK] }], base: { "edit.txt": BASE } };

describe("off-rail ship edit-target approved-block conformance", () => {
  beforeEach(() => {
    savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "rks-edit-target-home-"));
    process.env.HOME = tmpHome;
    process.env.USERPROFILE = tmpHome;
    process.env.XDG_CONFIG_HOME = path.join(tmpHome, ".config");
    h.throwEdits = false;
    h.editsError = null;
    h.noteReadError = null;
    h.frontmatterError = null;
    h.fault = null;
    h.commitAlias = null;
    h.aliasReads = 0;
    m.runGitPR.mockClear();
    m.runStagingMerge.mockClear();
    m.runCycleComplete.mockClear();
    m.commitAndEmbed.mockClear();
    // The note path is resolved from the project root, never from a vault configured on this machine.
    vi.stubEnv("DENDRON_VAULT_PATH", "");
    vi.stubEnv("ROUTEKIT_NOTES_DIR", "");
  });

  afterEach(() => {
    h.throwEdits = false;
    h.editsError = null;
    h.noteReadError = null;
    h.frontmatterError = null;
    h.fault = null;
    h.commitAlias = null;
    for (const k of ENV_KEYS) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
    for (const d of fixtureDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
    fs.rmSync(tmpHome, { recursive: true, force: true });
    vi.unstubAllEnvs();
  });

  it("AC1 a changed edit target that differs from its approved blocks halts and the build is aborted before any branch, staging or commit", async () => {
    const dir = makeProject(ONE_EDIT);
    const off = await openSession(dir);
    const before = headOf(dir);
    put(dir, "edit.txt", DIVERGED_EDIT);

    const res = await on(dir);
    const patches = abortPatches(dir);

    // Admission is matched as an object, so a refused guardrailsOff prints its reason in the failure diff.
    expect(off).toMatchObject({ ok: true });
    expect(res.ok).toBe(true);
    expect(res.haltReason).toBe("approved_block_divergence");
    expect(res.shipOutcome).toBe("halted");
    expect(res.autoShipped).toBe(false);
    expect(res.routeTo).toBe("po");
    expect(res.storyId).toBe(STORY);
    // AC14: the halt message's count line covers edit targets, pinned exactly.
    expect(res.message).toContain(`Off-rail ship halted (approved_block_divergence): 1 target(s) differ from the approved blocks in story ${STORY} as committed at the session start: edit.txt (line 2). The build was aborted: `);
    expect(res.message).not.toContain("op create target(s)");
    expect(res.buildAborted).toBe(true);
    expect(res.abort).toMatchObject({ ok: true, resetToCommit: before });
    expect(res.abort.discardedPaths).toContain("edit.txt");
    expect(patches).toHaveLength(1);
    expect(path.relative(dir, patches[0]).split(path.sep).slice(0, 4)).toEqual([".rks", "state", "offrail-halts", STORY]);
    expect(fs.readFileSync(patches[0], "utf8")).toContain("line II");
    expect(read(dir, "edit.txt")).toBe(BASE);
    expect(headOf(dir)).toBe(before);
    expect(git(dir, "branch", "--show-current").stdout.trim()).toBe("dev");
    expect(offRailBranches(dir)).toBe("");
    expect(stagedPaths(dir)).toBe("");
    expect(m.commitAndEmbed).not.toHaveBeenCalled();
  }, 30_000);

  it("AC1 out_of_scope_changes still halts and discards nothing", async () => {
    const dir = makeProject(ONE_EDIT);
    const off = await openSession(dir);
    put(dir, "edit.txt", DIVERGED_EDIT);
    put(dir, "stray.txt", "outside the scope\n");

    const res = await on(dir);

    expect(off).toMatchObject({ ok: true });
    expect(res.haltReason).toBe("out_of_scope_changes");
    expect(res.autoShipped).toBe(false);
    expect(res.divergentFiles).toBeUndefined();
    expect(abortPatches(dir)).toEqual([]);
    expect(read(dir, "edit.txt")).toBe(DIVERGED_EDIT);
    expect(read(dir, "stray.txt")).toBe("outside the scope\n");
    expect(m.commitAndEmbed).not.toHaveBeenCalled();
  }, 30_000);

  it("AC2 divergentFiles lists every diverging edit target in targetFiles order with op, reason and the first differing line", async () => {
    const dir = makeProject({
      targets: [{ path: "second.txt", blocks: [BLOCK] }, { path: "edit.txt", blocks: [BLOCK] }],
      base: { "edit.txt": BASE, "second.txt": BASE },
    });
    const off = await openSession(dir);
    put(dir, "edit.txt", DIVERGED_EDIT);
    put(dir, "second.txt", "line one\nline 2\nline 3\n");

    const res = await on(dir);

    expect(off).toMatchObject({ ok: true });
    expect(res.haltReason).toBe("approved_block_divergence");
    expect(res.divergentFiles).toEqual([
      { path: "second.txt", op: "edit", reason: "content_differs", firstDifferingLine: 3, approvedLine: "line three", shippedLine: "line 3" },
      DIFFERS,
    ]);
  }, 30_000);

  it("AC3 edit targets equal to their approved bytes after CRLF and trailing-newline normalisation ship", async () => {
    const dir = makeProject({
      targets: [{ path: "edit.txt", blocks: [BLOCK] }, { path: "second.txt", blocks: [BLOCK] }],
      base: { "edit.txt": BASE, "second.txt": BASE },
    });
    const off = await openSession(dir);
    put(dir, "edit.txt", "line one\r\nline 2\r\nline three\r\n");
    put(dir, "second.txt", "line one\nline 2\nline three\n\n\n");

    const res = await on(dir);

    expect(off).toMatchObject({ ok: true });
    expect(res.haltReason ?? null).not.toBe("approved_block_divergence");
    expect(res.divergentFiles ?? []).toEqual([]);
    expect(res.autoShipped).toBe(true);
  }, 30_000);

  it("AC4 each fail-closed reason halts with its own divergentFiles entry", async () => {
    const writeDiverged = (d) => put(d, "edit.txt", DIVERGED_EDIT);
    const writeApproved = (d) => put(d, "edit.txt", APPROVED_EDIT);
    const one = [{ path: "edit.txt", blocks: [BLOCK] }];
    // backlog.fix.anchor-only-edit-story-reaches-build: the "no block" and "anchor block only" stories are refused at
    // open as anchor_only_edit_target, so no session ships them; they are asserted in the rail section below.
    const cases = [
      { name: "SEARCH absent", targets: [{ path: "edit.txt", blocks: [{ search: "line four", replace: "line 4" }] }], base: { "edit.txt": BASE }, act: writeApproved, reason: "search_not_found" },
      { name: "SEARCH consumed by an earlier block", targets: [{ path: "edit.txt", blocks: [BLOCK, { search: "line two\nline three", replace: "line 2\nline 3" }] }], base: { "edit.txt": BASE }, act: (d) => put(d, "edit.txt", "line one\nline 2\nline 3\n"), reason: "search_not_found" },
      { name: "SEARCH empty", targets: [{ path: "edit.txt", blocks: [{ search: "", replace: "line 2" }] }], base: { "edit.txt": BASE }, act: writeApproved, reason: "search_empty" },
      { name: "SEARCH twice", targets: one, base: { "edit.txt": "line one\nline two\nline two\n" }, act: (d) => put(d, "edit.txt", "line one\nline 2\nline two\n"), reason: "search_ambiguous" },
      { name: "deleted", targets: one, base: { "edit.txt": BASE }, act: (d) => fs.rmSync(path.join(d, "edit.txt")), reason: "file_missing" },
      { name: "absent at the session start", targets: one, base: {}, act: writeApproved, reason: "base_absent" },
      // ARCH Item 2: a symlink to a file holding the approved bytes is not read through.
      { name: "symlink to the approved bytes", targets: one, base: { "edit.txt": BASE }, act: (d) => { const out = outsideDir(); put(out, "approved.txt", APPROVED_EDIT); fs.rmSync(path.join(d, "edit.txt")); fs.symlinkSync(path.join(out, "approved.txt"), path.join(d, "edit.txt")); }, reason: "not_regular_file" },
      { name: "empty directory", targets: one, base: { "edit.txt": BASE }, act: (d) => { fs.rmSync(path.join(d, "edit.txt")); fs.mkdirSync(path.join(d, "edit.txt")); }, reason: "not_regular_file" },
      { name: "approved bytes made executable", targets: one, base: { "edit.txt": BASE }, act: (d) => { writeApproved(d); fs.chmodSync(path.join(d, "edit.txt"), 0o755); }, reason: "mode_differs" },
      // ARCH Item 1: two different invalid byte sequences never compare equal.
      { name: "working tree not UTF-8", targets: one, base: { "edit.txt": INVALID_BASE }, act: (d) => put(d, "edit.txt", INVALID_SHIPPED), reason: "worktree_not_utf8" },
      { name: "base not UTF-8", targets: one, base: { "edit.txt": INVALID_BASE }, act: writeApproved, reason: "base_not_utf8" },
      { name: "base a symlink", targets: one, links: { "edit.txt": "README.md" }, act: (d) => { fs.rmSync(path.join(d, "edit.txt")); writeApproved(d); }, reason: "base_not_regular_file" },
      { name: "block holding U+FFFD", targets: [{ path: "edit.txt", blocks: [{ search: "line two", replace: "line \uFFFD" }] }], base: { "edit.txt": BASE }, act: (d) => put(d, "edit.txt", "line one\nline \uFFFD\nline three\n"), reason: "block_contains_replacement_character" },
    ];
    const outcomes = [];
    for (const c of cases) {
      const dir = makeProject({ targets: c.targets, base: c.base, links: c.links });
      const off = await openSession(dir);
      c.act(dir);
      const res = await on(dir);
      outcomes.push({ name: c.name, offOk: off.ok === true ? true : off, haltReason: res.haltReason, autoShipped: res.autoShipped, routeTo: res.routeTo, divergentFiles: res.divergentFiles });
    }

    expect(outcomes).toHaveLength(13);
    expect(outcomes).toEqual(cases.map((c) => ({
      name: c.name,
      offOk: true,
      haltReason: "approved_block_divergence",
      autoShipped: false,
      routeTo: "po",
      divergentFiles: [failClosed("edit.txt", c.reason)],
    })));

    // backlog.fix.anchor-only-edit-story-reaches-build: an existing edit target with no block, or only an anchor block,
    // is refused at open and no scope file is written. The ship-time check, called directly on the same fixture, still
    // reports such a target as no_approved_edit.
    const railCases = [
      { name: "no block", targets: [{ path: "edit.txt", blocks: [] }] },
      { name: "anchor block only", targets: [{ path: "edit.txt", blocks: [{ search: "line two", replace: "line two" }] }] },
    ];
    const railOutcomes = [];
    for (const c of railCases) {
      const dir = makeProject({ targets: c.targets, base: { "edit.txt": BASE } });
      const headCommit = headOf(dir);
      const off = await openSession(dir);
      const activeScope = fs.existsSync(path.join(dir, ".rks", "active-scope.json"));
      put(dir, "edit.txt", DIVERGED_EDIT);
      const ship = checkApprovedBlockConformance(dir, { problemId: STORY, headCommit, changedPaths: ["edit.txt"] });
      railOutcomes.push({ name: c.name, ok: off.ok, reason: off.reason, entries: off.entries, activeScope, shipReason: ship.divergentFiles });
    }
    expect(railOutcomes).toEqual(railCases.map((c) => ({
      name: c.name,
      ok: false,
      reason: "anchor_only_edit_target",
      entries: [{ path: "edit.txt", reason: "no_approved_edit" }],
      activeScope: false,
      shipReason: [failClosed("edit.txt", "no_approved_edit")],
    })));
  }, 120_000);

  it("AC5 an edit target the session did not change is not checked", async () => {
    const story = {
      // backlog.fix.anchor-only-edit-story-reaches-build: untouched.txt exists, so it carries an approved block to open.
      targets: [{ path: "edit.txt", blocks: [BLOCK] }, { path: "untouched.txt", blocks: [BLOCK] }],
      base: { "edit.txt": BASE, "untouched.txt": BASE },
    };
    const quiet = makeProject(story);
    const offQuiet = await openSession(quiet);
    put(quiet, "edit.txt", DIVERGED_EDIT);
    const quietRes = await on(quiet);
    // Positive control: the same story with untouched.txt changed reports it.
    const touched = makeProject(story);
    const offTouched = await openSession(touched);
    put(touched, "edit.txt", DIVERGED_EDIT);
    put(touched, "untouched.txt", "changed\n");
    const touchedRes = await on(touched);

    expect([offQuiet, offTouched]).toMatchObject([{ ok: true }, { ok: true }]);
    expect(quietRes.haltReason).toBe("approved_block_divergence");
    expect(quietRes.divergentFiles.map((d) => d.path)).toEqual(["edit.txt"]);
    expect(touchedRes.divergentFiles.map((d) => d.path)).toEqual(["edit.txt", "untouched.txt"]);
    expect(touchedRes.divergentFiles[1]).toMatchObject({ path: "untouched.txt", op: "edit", reason: "content_differs" });
  }, 60_000);

  it("AC6 the review preview blocks with the ship's divergentFiles and discards nothing", async () => {
    const dir = makeProject({
      targets: [{ path: "edit.txt", blocks: [BLOCK] }, { path: "second.txt", blocks: [BLOCK] }],
      base: { "edit.txt": BASE, "second.txt": BASE },
    });
    const off = await openSession(dir);
    put(dir, "edit.txt", DIVERGED_EDIT);
    put(dir, "second.txt", APPROVED_EDIT);

    const pre = await preview(dir);
    const patchesAfterPreview = abortPatches(dir);
    const bytesAfterPreview = { edit: read(dir, "edit.txt"), second: read(dir, "second.txt") };
    const res = await on(dir);

    expect(off).toMatchObject({ ok: true });
    expect(pre.reviewVerdict).toBe("block");
    expect(pre.haltReason).toBe("approved_block_divergence");
    expect(pre.onShip).toBe("abort");
    expect(pre.routeTo).toBe("po");
    expect(patchesAfterPreview).toEqual([]);
    expect(bytesAfterPreview).toEqual({ edit: DIVERGED_EDIT, second: APPROVED_EDIT });
    expect(res.haltReason).toBe("approved_block_divergence");
    expect(res.divergentFiles).toEqual([DIFFERS]);
    expect(pre.divergentFiles).toEqual(res.divergentFiles);
  }, 30_000);

  it("AC7 no option, environment variable or project.json key disables the edit-target check", async () => {
    const dir = makeProject({
      ...ONE_EDIT,
      projectExtra: {
        enforcementOverride: { reason: "qa override attempt", approvedBy: "qa" },
        approvedBlockConformance: false,
        approvedBlockCheck: { enabled: false },
      },
    });
    const off = await openSession(dir);
    put(dir, "edit.txt", DIVERGED_EDIT);
    for (const k of OVERRIDE_ENV) process.env[k] = "1";

    const pre = await preview(dir, { skipApprovedBlockCheck: true, allowDivergence: true, force: true });
    const res = await on(dir, {
      enforcementOverride: { reason: "qa override attempt", approvedBy: "qa" },
      skipApprovedBlockCheck: true,
      allowDivergence: true,
      force: true,
    });

    expect(off).toMatchObject({ ok: true });
    expect(OVERRIDE_ENV.filter((k) => process.env[k] === "1")).toHaveLength(3);
    expect(pre.reviewVerdict).toBe("block");
    expect(res.haltReason).toBe("approved_block_divergence");
    expect(res.autoShipped).toBe(false);
    expect(res.divergentFiles).toEqual([DIFFERS]);
    expect(m.commitAndEmbed).not.toHaveBeenCalled();
  }, 30_000);

  it("AC8 the approved blocks come from the note committed at the session start, not the working-tree note", async () => {
    const dir = makeProject(ONE_EDIT);
    const off = await openSession(dir);
    put(dir, "edit.txt", DIVERGED_EDIT);
    // The session rewrites the note's REPLACE to the bytes it wrote.
    const notePath = path.join(dir, "notes", `${STORY}.md`);
    const committed = fs.readFileSync(notePath, "utf8");
    const rewritten = committed.replace("line 2", "line II");
    fs.writeFileSync(notePath, rewritten);

    const pre = await preview(dir);
    const res = await on(dir);

    expect(off).toMatchObject({ ok: true });
    expect(rewritten).not.toBe(committed);
    expect(pre.divergentFiles).toEqual([DIFFERS]);
    expect(res.haltReason).toBe("approved_block_divergence");
    expect(res.divergentFiles).toEqual([DIFFERS]);
    expect(fs.readFileSync(notePath, "utf8")).toBe(rewritten);
  }, 30_000);

  it("AC8 guardrails-audit imports extractExplicitEdits from reviewer.mjs, calls it with projectRoot null and never imports plan-ready", () => {
    expect(AUDIT_SRC).toMatch(/import\s*\{[^}]*\bextractExplicitEdits\b[^}]*\}\s*from\s*["']\.\.\/llm\/reviewer\.mjs["']/);
    expect(AUDIT_SRC).toMatch(/extractExplicitEdits\(\s*[A-Za-z_][\w.]*\s*,\s*null\s*,/);
    expect(AUDIT_SRC).not.toMatch(/["'][^"'\n]*plan-ready\.mjs["']/);
  });

  it("AC9 a create entry keeps its exact shape and comes before the edit entries", async () => {
    const dir = makeProject({ ...ONE_EDIT, creates: [{ path: "work.txt", block: CREATE_APPROVED }] });
    const off = await openSession(dir);
    put(dir, "edit.txt", DIVERGED_EDIT);
    put(dir, "work.txt", CREATE_DIVERGED);

    const res = await on(dir);

    expect(off).toMatchObject({ ok: true });
    expect(res.haltReason).toBe("approved_block_divergence");
    expect(res.divergentFiles).toEqual([CREATE_DIFFERS, DIFFERS]);
    expect(Object.keys(res.divergentFiles[0]).sort()).toEqual(["approvedLine", "firstDifferingLine", "path", "shippedLine"]);
  }, 30_000);

  it("AC10 a target with no op is checked, an op delete target is not, and a path declared create and edit is checked by the create rule only", async () => {
    // backlog.fix.anchor-only-edit-story-reaches-build: a target with no op is an edit target at open too, so with no
    // block it is refused as anchor_only_edit_target.
    const railNoOp = makeProject({ targets: [{ path: "edit.txt", op: null, blocks: [] }], base: { "edit.txt": BASE } });
    const offRailNoOp = await openSession(railNoOp);
    // With an approved block it opens, and the ship check still checks it: deleting it halts as file_missing.
    const noOp = makeProject({ targets: [{ path: "edit.txt", op: null, blocks: [BLOCK] }], base: { "edit.txt": BASE } });
    const offNoOp = await openSession(noOp);
    fs.rmSync(path.join(noOp, "edit.txt"));
    // AC16: the no-op session's stderr halt line is captured; console.warn is restored in finally.
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    let noOpRes = null;
    let noOpLines = [];
    try {
      noOpRes = await on(noOp);
      noOpLines = warn.mock.calls
        .map((c) => c.map(String).join(" "))
        .filter((l) => l.startsWith("[rks] guardrails_on: off-rail ship halted ("));
    } finally {
      warn.mockRestore();
    }

    const del = makeProject({
      targets: [{ path: "edit.txt", blocks: [BLOCK] }, { path: "gone.txt", op: "delete" }],
      base: { "edit.txt": BASE, "gone.txt": "to delete\n" },
    });
    const offDel = await openSession(del);
    put(del, "edit.txt", APPROVED_EDIT);
    fs.rmSync(path.join(del, "gone.txt"));
    const delRes = await on(del);

    const both = makeProject({ targets: [{ path: "work.txt", blocks: [] }], creates: [{ path: "work.txt", block: CREATE_APPROVED }] });
    const offBoth = await openSession(both);
    put(both, "work.txt", CREATE_DIVERGED);
    const bothRes = await on(both);

    expect(offRailNoOp).toMatchObject({ ok: false, reason: "anchor_only_edit_target", entries: [{ path: "edit.txt", reason: "no_approved_edit" }] });
    expect([offNoOp, offDel, offBoth]).toMatchObject([{ ok: true }, { ok: true }, { ok: true }]);
    expect(noOpRes.haltReason).toBe("approved_block_divergence");
    expect(noOpRes.divergentFiles).toEqual([failClosed("edit.txt", "file_missing")]);
    // AC14: an edit entry with no compared line is named by its reason, not by a line number.
    expect(noOpRes.message).toContain(`1 target(s) differ from the approved blocks in story ${STORY} as committed at the session start: edit.txt (file_missing).`);
    // AC16: an edit entry with no compared line and no error is named by its reason on the stderr halt line too.
    expect(noOpLines).toHaveLength(1);
    expect(noOpLines[0].split("; ")[1]).toBe("divergentFiles: edit.txt (file_missing)");
    expect(delRes.haltReason ?? null).not.toBe("approved_block_divergence");
    expect((delRes.divergentFiles ?? []).filter((d) => d.path === "gone.txt")).toEqual([]);
    // The delete session ships, so a halt or failure for any other reason fails the row.
    expect(delRes.autoShipped).toBe(true);
    expect(bothRes.haltReason).toBe("approved_block_divergence");
    expect(bothRes.divergentFiles).toEqual([CREATE_DIFFERS]);
  }, 60_000);

  it("AC11 a REPLACE holding $& and $1 is applied literally", async () => {
    const literal = `cost ${DOLLAR}& and ${DOLLAR}1`;
    const story = { targets: [{ path: "edit.txt", blocks: [{ search: "line two", replace: literal }] }], base: { "edit.txt": BASE } };
    const dir = makeProject(story);
    const off = await openSession(dir);
    put(dir, "edit.txt", `line one\n${literal}\nline three\n`);
    const res = await on(dir);
    // Control: the bytes String.prototype.replace would have produced from the same block are a difference.
    const expanded = `cost line two and ${DOLLAR}1`;
    const ctl = makeProject(story);
    const offCtl = await openSession(ctl);
    put(ctl, "edit.txt", `line one\n${expanded}\nline three\n`);
    const ctlRes = await on(ctl);

    expect([off, offCtl]).toMatchObject([{ ok: true }, { ok: true }]);
    expect(literal).toContain(`${DOLLAR}&`);
    expect(res.haltReason ?? null).not.toBe("approved_block_divergence");
    expect(res.divergentFiles ?? []).toEqual([]);
    expect(res.autoShipped).toBe(true);
    expect(ctlRes.divergentFiles).toEqual([
      { path: "edit.txt", op: "edit", reason: "content_differs", firstDifferingLine: 2, approvedLine: literal, shippedLine: expanded },
    ]);
  }, 60_000);

  it("AC12 an untracked note and an edit block parser failure halt with approved_block_source_unavailable", async () => {
    const untracked = makeProject({ ...ONE_EDIT, commitNote: false });
    const offUntracked = await openSession(untracked);
    put(untracked, "edit.txt", APPROVED_EDIT);
    // ARCH round 3 Item 10: each session's stderr halt line is captured; console.warn is restored in finally.
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const haltLinesFrom = (from) => warn.mock.calls
      .slice(from)
      .map((c) => c.map(String).join(" "))
      .filter((l) => l.startsWith("[rks] guardrails_on: off-rail ship halted ("));
    let untrackedRes = null;
    let untrackedLines = [];
    let offFailing = null;
    let failingPre = null;
    let failingRes = null;
    let failingLines = [];
    try {
      untrackedRes = await on(untracked);
      untrackedLines = haltLinesFrom(0);
      // The second session opens only after the first has ended, as in every other two-session row.
      const failing = makeProject(ONE_EDIT);
      offFailing = await openSession(failing);
      put(failing, "edit.txt", APPROVED_EDIT);
      const mark = warn.mock.calls.length;
      h.throwEdits = true;
      failingPre = await preview(failing);
      failingRes = await on(failing);
      failingLines = haltLinesFrom(mark);
    } finally {
      h.throwEdits = false;
      warn.mockRestore();
    }

    expect([offUntracked, offFailing]).toMatchObject([{ ok: true }, { ok: true }]);
    expect(untrackedRes.haltReason).toBe("approved_block_source_unavailable");
    expect(untrackedRes.approvedBlockSource.cause).toBe("note_not_tracked");
    expect(Object.hasOwn(untrackedRes, "approvedBlockSourceError")).toBe(false);
    expect(failingRes.haltReason).toBe("approved_block_source_unavailable");
    expect(failingRes.autoShipped).toBe(false);
    expect(failingRes.approvedBlockSource.cause).toBe("edit_blocks_unreadable");
    expect(failingRes.approvedBlockSourceError).toBe("simulated edit block parser failure");
    expect(failingPre.reviewVerdict).toBe("block");
    expect(failingPre.approvedBlockSource).toEqual(failingRes.approvedBlockSource);
    expect(failingPre.approvedBlockSourceError).toBe("simulated edit block parser failure");
    // AC15: the message states what was observed for the cause, with the observed error, and only an untracked note
    // is told to commit the note. A parser failure is never reported as a note that could not be read.
    expect(untrackedRes.message).toContain(
      `the approved source of story ${STORY} is unavailable (note_not_tracked): the story note is not in the tree of the session start commit. The story note must be committed`,
    );
    expect(failingRes.message).toContain(
      `the approved source of story ${STORY} is unavailable (edit_blocks_unreadable): the story note at the session start commit was read, and the SEARCH/REPLACE block parser (extractExplicitEdits) threw on it: simulated edit block parser failure. The build was`,
    );
    expect(failingRes.message).not.toContain("The story note must be committed");
    expect(failingRes.message).not.toContain("could not be read");
    // AC16: the stderr halt line names the cause, and the observed error when there is one.
    expect(untrackedLines).toHaveLength(1);
    expect(untrackedLines[0].split("; ")[1]).toBe("approvedBlockSource cause: note_not_tracked");
    expect(failingLines).toHaveLength(1);
    expect(failingLines[0].split("; ")[1]).toBe("approvedBlockSource cause: edit_blocks_unreadable: simulated edit block parser failure");
  }, 60_000);

  it("AC12 read_failed, frontmatter_unparseable and edit_blocks_unreadable carry the observed error, never an empty one", () => {
    const dir = makeProject(ONE_EDIT);
    const headCommit = headOf(dir);
    put(dir, "edit.txt", APPROVED_EDIT);
    const check = () => checkApprovedBlockConformance(dir, { problemId: STORY, headCommit, changedPaths: ["edit.txt"] });
    const outcomes = [];
    try {
      for (const message of ["simulated source failure", ""]) {
        h.noteReadError = new Error(message);
        outcomes.push({ fault: "note read", message, res: check() });
        h.noteReadError = null;
        h.frontmatterError = new Error(message);
        outcomes.push({ fault: "frontmatter", message, res: check() });
        h.frontmatterError = null;
        h.editsError = new Error(message);
        outcomes.push({ fault: "edit blocks", message, res: check() });
        h.editsError = null;
      }
    } finally {
      h.noteReadError = null;
      h.frontmatterError = null;
      h.editsError = null;
    }
    // Control: the same call with no fault conforms.
    const control = check();
    const unavailable = (fault, message, cause, error) => ({ fault, message, haltReason: "approved_block_source_unavailable", cause, error });

    expect(outcomes).toHaveLength(6);
    expect(outcomes.map((o) => ({
      fault: o.fault,
      message: o.message,
      haltReason: o.res.haltReason,
      cause: o.res.approvedBlockSource?.cause,
      error: o.res.approvedBlockSourceError,
    }))).toEqual([
      unavailable("note read", "simulated source failure", "read_failed", "simulated source failure"),
      unavailable("frontmatter", "simulated source failure", "frontmatter_unparseable", "simulated source failure"),
      unavailable("edit blocks", "simulated source failure", "edit_blocks_unreadable", "simulated source failure"),
      // An Error with an empty message is named by String(err), so approvedBlockSourceError is never dropped.
      unavailable("note read", "", "read_failed", "Error"),
      unavailable("frontmatter", "", "frontmatter_unparseable", "Error"),
      unavailable("edit blocks", "", "edit_blocks_unreadable", "Error"),
    ]);
    expect(control).toEqual({ ok: true, divergentFiles: [] });
  }, 30_000);

  it("AC15 AC16 every approvedBlockSource cause is stated as what was observed, with its observed error", () => {
    const OBSERVED = {
      no_story: "the off-rail session names no story, so no story note was read",
      read_failed: "locating or reading the story note at the session start commit failed",
      note_not_tracked: "the story note is not in the tree of the session start commit",
      frontmatter_unparseable: "the story note at the session start commit was read, and its frontmatter did not parse to an object",
      target_files_unreadable: "the story note at the session start commit was read, and its targetFiles is not a list of entries that each carry a non-empty path",
      edit_blocks_unreadable: "the story note at the session start commit was read, and the SEARCH/REPLACE block parser (extractExplicitEdits) threw on it",
      unlisted_cause: "the approved source was not available",
    };
    const causes = Object.keys(OBSERVED);
    const stated = causes.map((cause) => ({
      cause,
      observed: approvedBlockSourceObserved({ cause }),
      observedWithError: approvedBlockSourceObserved({ cause }, "boom"),
      observedEmptyError: approvedBlockSourceObserved({ cause }, ""),
      label: approvedBlockSourceLabel({ cause }),
      labelWithError: approvedBlockSourceLabel({ cause }, "boom"),
    }));

    expect(stated).toHaveLength(7);
    expect(stated).toEqual(causes.map((cause) => ({
      cause,
      observed: OBSERVED[cause],
      observedWithError: `${OBSERVED[cause]}: boom`,
      observedEmptyError: OBSERVED[cause],
      label: cause,
      labelWithError: `${cause}: boom`,
    })));
    expect(stated.filter((s) => s.observed.includes("could not be read")).map((s) => s.cause)).toEqual([]);
  });

  it("AC4 base_unreadable and worktree_unreadable carry the observed error, and a parent replaced by a symlink is ancestor_not_directory", () => {
    const LONG = `${"x".repeat(300)}.txt`;
    const dir = makeProject({
      targets: [{ path: "edit.txt", blocks: [BLOCK] }, { path: LONG, blocks: [] }, { path: "sub/edit.txt", blocks: [BLOCK] }],
      base: { "edit.txt": BASE, "sub/edit.txt": BASE },
    });
    const headCommit = headOf(dir);
    // base_unreadable: edit.txt's blob is removed from the object store, so git ls-tree lists it and git cat-file fails.
    const oid = git(dir, "rev-parse", `${headCommit}:edit.txt`).stdout.trim();
    fs.rmSync(path.join(dir, ".git", "objects", oid.slice(0, 2), oid.slice(2)));
    put(dir, "edit.txt", APPROVED_EDIT);
    // ancestor_not_directory: sub becomes a symlink to a directory outside the project holding the approved bytes.
    const out = outsideDir();
    put(out, "edit.txt", APPROVED_EDIT);
    fs.rmSync(path.join(dir, "sub"), { recursive: true });
    fs.symlinkSync(out, path.join(dir, "sub"));

    // worktree_unreadable: lstat of a 304-byte file name fails with ENAMETOOLONG, not ENOENT.
    const res = checkApprovedBlockConformance(dir, { problemId: STORY, headCommit, changedPaths: ["edit.txt", LONG, "sub/edit.txt"] });

    expect(oid).toMatch(/^[0-9a-f]{40,64}$/);
    expect(res.haltReason).toBe("approved_block_divergence");
    expect(res.divergentFiles).toEqual([
      { ...failClosed("edit.txt", "base_unreadable"), error: expect.stringContaining("git cat-file") },
      { ...failClosed(LONG, "worktree_unreadable"), error: expect.stringContaining("ENAMETOOLONG") },
      failClosed("sub/edit.txt", "ancestor_not_directory"),
    ]);
  }, 30_000);

  it("AC4 an opened file that is not the file lstat saw is worktree_changed_during_check", () => {
    const dir = makeProject(ONE_EDIT);
    const headCommit = headOf(dir);
    put(dir, "edit.txt", APPROVED_EDIT);
    // The file is swapped between the lstat and the open: fstat of the opened descriptor reports another inode.
    const realFstat = fs.fstatSync.bind(fs);
    const spy = vi.spyOn(fs, "fstatSync").mockImplementation((fd) => {
      const st = realFstat(fd);
      return { isFile: () => true, dev: st.dev, ino: st.ino + 1, mode: st.mode };
    });
    let swapped = null;
    let swappedCalls = 0;
    try {
      swapped = checkApprovedBlockConformance(dir, { problemId: STORY, headCommit, changedPaths: ["edit.txt"] });
      swappedCalls = spy.mock.calls.length;
    } finally {
      spy.mockRestore();
    }
    // Control: the same call on the same bytes, with the real fstat, conforms.
    const control = checkApprovedBlockConformance(dir, { problemId: STORY, headCommit, changedPaths: ["edit.txt"] });

    expect(swappedCalls).toBeGreaterThanOrEqual(1);
    expect(swapped.haltReason).toBe("approved_block_divergence");
    expect(swapped.divergentFiles).toEqual([failClosed("edit.txt", "worktree_changed_during_check")]);
    expect(control).toEqual({ ok: true, divergentFiles: [] });
  }, 30_000);

  it("AC4 base_unreadable when the start commit is not a commit id, or git ls-tree lists something other than the one target", () => {
    const dir = makeProject(ONE_EDIT);
    const headCommit = headOf(dir);
    const oid = git(dir, "rev-parse", `${headCommit}:edit.txt`).stdout.trim();
    put(dir, "edit.txt", APPROVED_EDIT);
    const NUL = String.fromCharCode(0);
    const other = `100644 blob ${oid}\tother.txt`;
    const twice = `100644 blob ${oid}\tedit.txt`;
    const check = (commit) => checkApprovedBlockConformance(dir, { problemId: STORY, headCommit: commit, changedPaths: ["edit.txt"] });
    // Only the edit check's listing of edit.txt is faked; the note reader's listing of the note stays real.
    const listing = (records) => (args) => {
      if (args[0] !== "ls-tree" || args[args.length - 1] !== "edit.txt") return null;
      const stdout = records.map((r) => r + NUL).join("");
      return { pid: 0, output: [null, stdout, ""], stdout, stderr: "", status: 0, signal: null };
    };
    const outcomes = [];
    try {
      // The note is read at the real start commit through the alias; the edit check sees the start commit "HEAD".
      h.commitAlias = { name: "HEAD", sha: headCommit };
      outcomes.push({ name: "not a commit id", res: check("HEAD") });
      h.commitAlias = null;
      h.fault = listing([other]);
      outcomes.push({ name: "another path", res: check(headCommit) });
      h.fault = listing([twice, twice]);
      outcomes.push({ name: "two records", res: check(headCommit) });
    } finally {
      h.commitAlias = null;
      h.fault = null;
    }
    // Control: the same call with the real start commit and the real git ls-tree conforms.
    const control = check(headCommit);
    const unreadable = (error) => [{ ...failClosed("edit.txt", "base_unreadable"), error }];

    expect(oid).toMatch(/^[0-9a-f]{40,64}$/);
    expect(h.aliasReads).toBeGreaterThanOrEqual(1);
    expect(outcomes).toHaveLength(3);
    expect(outcomes.map((o) => ({ name: o.name, haltReason: o.res.haltReason, divergentFiles: o.res.divergentFiles }))).toEqual([
      { name: "not a commit id", haltReason: "approved_block_divergence", divergentFiles: unreadable("the session start commit is not a commit id: HEAD") },
      { name: "another path", haltReason: "approved_block_divergence", divergentFiles: unreadable(`git ls-tree listed ${JSON.stringify([other])} for edit.txt`) },
      { name: "two records", haltReason: "approved_block_divergence", divergentFiles: unreadable(`git ls-tree listed ${JSON.stringify([twice, twice])} for edit.txt`) },
    ]);
    expect(control).toEqual({ ok: true, divergentFiles: [] });
  }, 30_000);

  it("AC4 an error with an empty message still yields a non-empty error on a base_unreadable or worktree_unreadable entry", () => {
    const dir = makeProject(ONE_EDIT);
    const headCommit = headOf(dir);
    const oid = git(dir, "rev-parse", `${headCommit}:edit.txt`).stdout.trim();
    put(dir, "edit.txt", APPROVED_EDIT);
    const check = () => checkApprovedBlockConformance(dir, { problemId: STORY, headCommit, changedPaths: ["edit.txt"] });
    // base_unreadable: only the edit check's raw read of edit.txt's base blob throws; every other git call stays real.
    // approvedBlockGit does not catch a throw from spawnSync, so the thrown Error itself reaches the edit check's catch.
    let thrown = 0;
    const throwing = (message) => (args) => {
      if (args[0] !== "cat-file" || args[1] !== "blob" || args[2] !== oid) return null;
      thrown += 1;
      throw new Error(message);
    };
    const outcomes = [];
    try {
      for (const message of ["simulated cat-file throw", ""]) {
        h.fault = throwing(message);
        outcomes.push({ reason: "base_unreadable", message, res: check() });
        h.fault = null;
      }
    } finally {
      h.fault = null;
    }
    // worktree_unreadable: fstat of the opened edit.txt throws. guardrails-audit.mjs uses the same fs default object
    // (import fs from "fs"), as the worktree_changed_during_check row relies on. The spy is restored in finally.
    let fstatThrown = 0;
    for (const message of ["simulated fstat throw", ""]) {
      const spy = vi.spyOn(fs, "fstatSync").mockImplementation(() => {
        fstatThrown += 1;
        throw new Error(message);
      });
      try {
        outcomes.push({ reason: "worktree_unreadable", message, res: check() });
      } finally {
        spy.mockRestore();
      }
    }
    // Control: the same call with no fault and the real fstatSync conforms.
    const control = check();
    const failed = (reason, error) => [{ ...failClosed("edit.txt", reason), error }];

    expect(oid).toMatch(/^[0-9a-f]{40,64}$/);
    expect(thrown).toBeGreaterThanOrEqual(2);
    expect(fstatThrown).toBeGreaterThanOrEqual(2);
    expect(outcomes).toHaveLength(4);
    expect(outcomes.map((o) => ({ reason: o.reason, message: o.message, haltReason: o.res.haltReason, divergentFiles: o.res.divergentFiles }))).toEqual([
      { reason: "base_unreadable", message: "simulated cat-file throw", haltReason: "approved_block_divergence", divergentFiles: failed("base_unreadable", "simulated cat-file throw") },
      // An Error with an empty message is named by String(err), so the entry's error is never empty.
      { reason: "base_unreadable", message: "", haltReason: "approved_block_divergence", divergentFiles: failed("base_unreadable", "Error") },
      { reason: "worktree_unreadable", message: "simulated fstat throw", haltReason: "approved_block_divergence", divergentFiles: failed("worktree_unreadable", "simulated fstat throw") },
      { reason: "worktree_unreadable", message: "", haltReason: "approved_block_divergence", divergentFiles: failed("worktree_unreadable", "Error") },
    ]);
    expect(outcomes.flatMap((o) => o.res.divergentFiles).filter((d) => typeof d.error !== "string" || d.error.length === 0)).toEqual([]);
    expect(control).toEqual({ ok: true, divergentFiles: [] });
  }, 30_000);

  it("AC16 the stderr halt line names each edit entry with its reason and observed error, and each create entry by its path and line", async () => {
    const dir = makeProject({
      targets: [{ path: "edit.txt", blocks: [BLOCK] }, { path: "second.txt", blocks: [BLOCK] }],
      creates: [{ path: "work.txt", block: CREATE_APPROVED }],
      // second.txt's base bytes differ from edit.txt's: identical bytes are one blob with one oid, so the fault keyed on
      // edit.txt's oid would also fail second.txt's base read and its content_differs control would never be reached.
      base: { "edit.txt": BASE, "second.txt": "line one\nline two\nline three\nline four\n" },
    });
    const oid = git(dir, "rev-parse", "HEAD:edit.txt").stdout.trim();
    const secondOid = git(dir, "rev-parse", "HEAD:second.txt").stdout.trim();
    const off = await openSession(dir);
    put(dir, "edit.txt", APPROVED_EDIT);
    put(dir, "second.txt", "line one\nline II\nline three\nline four\n");
    put(dir, "work.txt", CREATE_DIVERGED);
    const CAT_FILE_ERROR = "git cat-file exited 128: fatal: simulated cat-file failure";
    // Only the edit check's raw read of edit.txt's base blob fails; every other git call stays real.
    let faked = 0;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    let res = null;
    let lines = [];
    try {
      h.fault = (args) => {
        if (args[0] !== "cat-file" || args[1] !== "blob" || args[2] !== oid) return null;
        faked += 1;
        const stderr = "fatal: simulated cat-file failure\n";
        return { pid: 0, output: [null, Buffer.alloc(0), stderr], stdout: Buffer.alloc(0), stderr, status: 128, signal: null };
      };
      res = await on(dir);
      lines = warn.mock.calls
        .map((c) => c.map(String).join(" "))
        .filter((l) => l.startsWith("[rks] guardrails_on: off-rail ship halted ("));
    } finally {
      warn.mockRestore();
      h.fault = null;
    }
    const parts = (lines[0] ?? "").split("; ");

    expect(off).toMatchObject({ ok: true });
    expect(oid).toMatch(/^[0-9a-f]{40,64}$/);
    expect(secondOid).toMatch(/^[0-9a-f]{40,64}$/);
    expect(secondOid).not.toBe(oid);
    expect(faked).toBeGreaterThanOrEqual(1);
    expect(res.haltReason).toBe("approved_block_divergence");
    expect(res.divergentFiles).toEqual([
      CREATE_DIFFERS,
      { ...failClosed("edit.txt", "base_unreadable"), error: CAT_FILE_ERROR },
      { path: "second.txt", op: "edit", reason: "content_differs", firstDifferingLine: 2, approvedLine: "line 2", shippedLine: "line II" },
    ]);
    expect(lines).toHaveLength(1);
    expect(parts[0]).toBe(`[rks] guardrails_on: off-rail ship halted (approved_block_divergence) for story ${STORY}`);
    // base_unreadable carries the git cat-file error; the content_differs control shows its reason and line; the create
    // entry shows its path and first differing line.
    expect(parts[1]).toBe(`divergentFiles: work.txt (line 2), edit.txt (base_unreadable: ${CAT_FILE_ERROR}), second.txt (content_differs: line 2)`);
    // AC14: the response message names the same error; a content_differs entry and a create entry keep their line form there.
    expect(res.message).toContain(`3 target(s) differ from the approved blocks in story ${STORY} as committed at the session start: work.txt (line 2), edit.txt (base_unreadable: ${CAT_FILE_ERROR}), second.txt (line 2).`);
  }, 30_000);

  it("precedence: with two failure conditions at once, the edit check reports the one its source order observes first", () => {
    const fourth = { search: "line four", replace: "line 4" };
    const fffd = { search: "line two", replace: "line \uFFFD" };
    const emptySearch = { search: "", replace: "line 2" };
    const twiceBase = "line one\nline two\nline two\n";
    const edit = (blocks) => [{ path: "edit.txt", blocks }];
    const approved = (d) => put(d, "edit.txt", APPROVED_EDIT);
    const invalid = (d) => put(d, "edit.txt", INVALID_SHIPPED);
    const makeExecutable = (d) => fs.chmodSync(path.join(d, "edit.txt"), 0o755);
    const replaceLink = (d) => { fs.rmSync(path.join(d, "edit.txt")); approved(d); };
    const cases = [
      { name: "worktree_not_utf8 over mode_differs", targets: edit([BLOCK]), base: { "edit.txt": BASE }, act: (d) => { invalid(d); makeExecutable(d); }, winner: "worktree_not_utf8" },
      { name: "worktree_not_utf8 over search_not_found", targets: edit([fourth]), base: { "edit.txt": BASE }, act: invalid, winner: "worktree_not_utf8" },
      { name: "worktree_not_utf8 over base_absent", targets: edit([BLOCK]), base: {}, act: invalid, winner: "worktree_not_utf8" },
      { name: "base_not_utf8 over mode_differs", targets: edit([BLOCK]), base: { "edit.txt": INVALID_BASE }, act: (d) => { approved(d); makeExecutable(d); }, winner: "base_not_utf8" },
      { name: "base_not_utf8 over no_approved_edit", targets: edit([]), base: { "edit.txt": INVALID_BASE }, act: approved, winner: "base_not_utf8" },
      { name: "base_not_utf8 over search_not_found", targets: edit([fourth]), base: { "edit.txt": INVALID_BASE }, act: approved, winner: "base_not_utf8" },
      { name: "mode_differs over no_approved_edit", targets: edit([]), base: { "edit.txt": BASE }, act: (d) => { approved(d); makeExecutable(d); }, winner: "mode_differs" },
      { name: "mode_differs over search_not_found", targets: edit([fourth]), base: { "edit.txt": BASE }, act: (d) => { approved(d); makeExecutable(d); }, winner: "mode_differs" },
      { name: "mode_differs over block_contains_replacement_character", targets: edit([fffd]), base: { "edit.txt": BASE }, act: (d) => { approved(d); makeExecutable(d); }, winner: "mode_differs" },
      { name: "block_contains_replacement_character over search_empty, one block", targets: edit([{ search: "", replace: "line \uFFFD" }]), base: { "edit.txt": BASE }, act: approved, winner: "block_contains_replacement_character" },
      { name: "search_empty over block_contains_replacement_character, across blocks", targets: edit([emptySearch, fffd]), base: { "edit.txt": BASE }, act: approved, winner: "search_empty" },
      { name: "block_contains_replacement_character over search_empty, across blocks", targets: edit([fffd, emptySearch]), base: { "edit.txt": BASE }, act: approved, winner: "block_contains_replacement_character" },
      { name: "search_not_found over search_ambiguous, across blocks", targets: edit([fourth, BLOCK]), base: { "edit.txt": twiceBase }, act: approved, winner: "search_not_found" },
      { name: "search_ambiguous over search_not_found, across blocks", targets: edit([BLOCK, fourth]), base: { "edit.txt": twiceBase }, act: approved, winner: "search_ambiguous" },
      { name: "base_absent over no_approved_edit", targets: edit([]), base: {}, act: approved, winner: "base_absent" },
      { name: "not_regular_file over base_absent", targets: edit([BLOCK]), base: {}, act: (d) => fs.mkdirSync(path.join(d, "edit.txt")), winner: "not_regular_file" },
      { name: "base_not_regular_file over no_approved_edit", targets: edit([]), links: { "edit.txt": "README.md" }, act: replaceLink, winner: "base_not_regular_file" },
      { name: "base_not_regular_file over mode_differs", targets: edit([BLOCK]), links: { "edit.txt": "README.md" }, act: (d) => { replaceLink(d); makeExecutable(d); }, winner: "base_not_regular_file" },
      { name: "file_missing over base_absent", targets: edit([BLOCK]), base: {}, act: () => {}, winner: "file_missing" },
      { name: "ancestor_not_directory over base_absent", target: "sub/edit.txt", targets: [{ path: "sub/edit.txt", blocks: [BLOCK] }], base: {}, act: (d) => put(d, "sub", "not a directory\n"), winner: "ancestor_not_directory" },
    ];
    const outcomes = [];
    for (const c of cases) {
      const dir = makeProject({ targets: c.targets, base: c.base, links: c.links });
      const headCommit = headOf(dir);
      c.act(dir);
      const res = checkApprovedBlockConformance(dir, { problemId: STORY, headCommit, changedPaths: [c.target ?? "edit.txt"] });
      outcomes.push({ name: c.name, haltReason: res.haltReason, divergentFiles: res.divergentFiles });
    }

    expect(outcomes).toHaveLength(20);
    expect(outcomes).toEqual(cases.map((c) => ({
      name: c.name,
      haltReason: "approved_block_divergence",
      divergentFiles: [failClosed(c.target ?? "edit.txt", c.winner)],
    })));
  }, 120_000);

  it("precedence through the ship: base_not_utf8 is reported over search_not_found", async () => {
    const dir = makeProject({ targets: [{ path: "edit.txt", blocks: [{ search: "line four", replace: "line 4" }] }], base: { "edit.txt": INVALID_BASE } });
    const off = await openSession(dir);
    put(dir, "edit.txt", APPROVED_EDIT);

    const res = await on(dir);

    expect(off).toMatchObject({ ok: true });
    expect(res.haltReason).toBe("approved_block_divergence");
    expect(res.routeTo).toBe("po");
    expect(res.autoShipped).toBe(false);
    expect(res.divergentFiles).toEqual([failClosed("edit.txt", "base_not_utf8")]);
  }, 30_000);

  it("the preview of an untracked-note session reports the ship's approvedBlockSource, and neither carries an approvedBlockSourceError key", async () => {
    const dir = makeProject({ ...ONE_EDIT, commitNote: false });
    const off = await openSession(dir);
    put(dir, "edit.txt", APPROVED_EDIT);

    const pre = await preview(dir);
    const res = await on(dir);

    expect(off).toMatchObject({ ok: true });
    expect(pre.reviewVerdict).toBe("block");
    expect(pre.haltReason).toBe("approved_block_source_unavailable");
    expect(res.haltReason).toBe("approved_block_source_unavailable");
    expect(pre.approvedBlockSource.cause).toBe("note_not_tracked");
    expect(pre.approvedBlockSource).toEqual(res.approvedBlockSource);
    expect(Object.hasOwn(pre, "approvedBlockSourceError")).toBe(false);
    expect(Object.hasOwn(res, "approvedBlockSourceError")).toBe(false);
  }, 30_000);

  it("a diverging edit target whose abort patch cannot be written halts with buildAborted false and discards nothing", async () => {
    const dir = makeProject(ONE_EDIT);
    const off = await openSession(dir);
    const before = headOf(dir);
    put(dir, "edit.txt", DIVERGED_EDIT);
    // A regular file where the patch directory must go, as in the create-target file: creating that directory fails.
    put(dir, `.rks/state/offrail-halts/${STORY}`, "blocker\n");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    let res = null;
    let haltLines = [];
    try {
      res = await on(dir);
      haltLines = warn.mock.calls
        .map((c) => c.map(String).join(" "))
        .filter((l) => l.startsWith("[rks] guardrails_on: off-rail ship halted ("));
    } finally {
      warn.mockRestore();
    }

    expect(off).toMatchObject({ ok: true });
    expect(res.haltReason).toBe("approved_block_divergence");
    expect(res.autoShipped).toBe(false);
    expect(res.buildAborted).toBe(false);
    expect(res.abort).toMatchObject({ ok: false, cause: "patch_write_failed" });
    expect(res.message).toContain("The build was NOT aborted (patch_write_failed: ");
    expect(res.message).not.toContain("The build was aborted:");
    expect(haltLines).toHaveLength(1);
    expect(haltLines[0]).toContain("build NOT aborted (abort cause patch_write_failed: ");
    expect(read(dir, "edit.txt")).toBe(DIVERGED_EDIT);
    expect(abortPatches(dir)).toEqual([]);
    expect(read(dir, `.rks/state/offrail-halts/${STORY}`)).toBe("blocker\n");
    expect(headOf(dir)).toBe(before);
    expect(git(dir, "branch", "--show-current").stdout.trim()).toBe("dev");
    expect(offRailBranches(dir)).toBe("");
    expect(m.commitAndEmbed).not.toHaveBeenCalled();
  }, 30_000);

  it("swept fail-closed paths: each fails closed with its own entry", () => {
    const check = (dir, headCommit, target = "edit.txt") => checkApprovedBlockConformance(dir, { problemId: STORY, headCommit, changedPaths: [target] });
    const outcomes = [];
    // mode_differs, the other direction: edit.txt is committed with mode 100755 after makeProject.
    const execDir = makeProject(ONE_EDIT);
    fs.chmodSync(path.join(execDir, "edit.txt"), 0o755);
    git(execDir, "add", "--", "edit.txt");
    git(execDir, "update-index", "--chmod=+x", "edit.txt");
    git(execDir, "commit", "-q", "-m", "edit.txt executable");
    const execHead = headOf(execDir);
    const execMode = git(execDir, "ls-tree", execHead, "--", "edit.txt").stdout.split(" ")[0];
    put(execDir, "edit.txt", APPROVED_EDIT);
    fs.chmodSync(path.join(execDir, "edit.txt"), 0o755);
    // Control: on the same 100755 base, the approved bytes with mode 0o755 conform.
    const execControl = check(execDir, execHead);
    fs.chmodSync(path.join(execDir, "edit.txt"), 0o644);
    outcomes.push({ name: "base 100755, worktree not executable", res: check(execDir, execHead) });
    const cases = [
      { name: "U+FFFD in SEARCH only", targets: [{ path: "edit.txt", blocks: [{ search: "line \uFFFD", replace: "line 2" }] }], base: { "edit.txt": BASE }, act: (d) => put(d, "edit.txt", APPROVED_EDIT), reason: "block_contains_replacement_character" },
      { name: "SEARCH made ambiguous by an earlier block", targets: [{ path: "edit.txt", blocks: [{ search: "line one", replace: "line two" }, BLOCK] }], base: { "edit.txt": BASE }, act: (d) => put(d, "edit.txt", APPROVED_EDIT), reason: "search_ambiguous" },
      { name: "parent replaced by a regular file", target: "sub/edit.txt", targets: [{ path: "sub/edit.txt", blocks: [BLOCK] }], base: { "sub/edit.txt": BASE }, act: (d) => { fs.rmSync(path.join(d, "sub"), { recursive: true }); put(d, "sub", "not a directory\n"); }, reason: "ancestor_not_directory" },
      { name: "parent directory removed", target: "sub/edit.txt", targets: [{ path: "sub/edit.txt", blocks: [BLOCK] }], base: { "sub/edit.txt": BASE }, act: (d) => fs.rmSync(path.join(d, "sub"), { recursive: true }), reason: "file_missing" },
      { name: "base a directory", targets: [{ path: "edit.txt", blocks: [BLOCK] }], base: { "edit.txt/inner.txt": "inner\n" }, act: (d) => { fs.rmSync(path.join(d, "edit.txt"), { recursive: true }); put(d, "edit.txt", APPROVED_EDIT); }, reason: "base_not_regular_file" },
    ];
    // The mode and type git records for each case's target at the start commit, so a wrong fixture assumption (for
    // example git ls-tree recursing into the directory edit.txt) fails here, visibly, and not as a guard defect.
    const baseListings = [];
    for (const c of cases) {
      const dir = makeProject({ targets: c.targets, base: c.base });
      const headCommit = headOf(dir);
      c.act(dir);
      baseListings.push(git(dir, "ls-tree", headCommit, "--", c.target ?? "edit.txt").stdout.split("\t")[0].split(" ").slice(0, 2).join(" "));
      outcomes.push({ name: c.name, res: check(dir, headCommit, c.target ?? "edit.txt") });
    }
    // base_unreadable from a failed git ls-tree: only the edit check's listing of edit.txt is faked; the note reader's
    // listing of the note stays real.
    const faultDir = makeProject(ONE_EDIT);
    const faultHead = headOf(faultDir);
    put(faultDir, "edit.txt", APPROVED_EDIT);
    let lsTreeFaults = 0;
    let faulted = null;
    try {
      h.fault = (args) => {
        if (args[0] !== "ls-tree" || args[args.length - 1] !== "edit.txt") return null;
        lsTreeFaults += 1;
        const stderr = "fatal: simulated ls-tree failure\n";
        return { pid: 0, output: [null, "", stderr], stdout: "", stderr, status: 128, signal: null };
      };
      faulted = check(faultDir, faultHead);
    } finally {
      h.fault = null;
    }
    // Control: the same call with the real git ls-tree conforms.
    const faultControl = check(faultDir, faultHead);
    const entries = outcomes.map((o) => ({ name: o.name, haltReason: o.res.haltReason, divergentFiles: o.res.divergentFiles }));

    expect(execMode).toBe("100755");
    expect(baseListings).toEqual(["100644 blob", "100644 blob", "100644 blob", "100644 blob", "040000 tree"]);
    expect(execControl).toEqual({ ok: true, divergentFiles: [] });
    expect(entries).toHaveLength(6);
    expect(entries).toEqual([
      { name: "base 100755, worktree not executable", haltReason: "approved_block_divergence", divergentFiles: [failClosed("edit.txt", "mode_differs")] },
      ...cases.map((c) => ({ name: c.name, haltReason: "approved_block_divergence", divergentFiles: [failClosed(c.target ?? "edit.txt", c.reason)] })),
    ]);
    expect(lsTreeFaults).toBeGreaterThanOrEqual(1);
    expect(faulted.haltReason).toBe("approved_block_divergence");
    expect(faulted.divergentFiles).toEqual([{ ...failClosed("edit.txt", "base_unreadable"), error: expect.stringContaining("git ls-tree") }]);
    expect(faultControl).toEqual({ ok: true, divergentFiles: [] });
  }, 60_000);

  it("a parent directory whose lstat fails with an error other than ENOENT is worktree_unreadable, before the target's own lstat", () => {
    const dir = makeProject({ targets: [{ path: "sub/edit.txt", blocks: [BLOCK] }], base: { "sub/edit.txt": BASE } });
    const headCommit = headOf(dir);
    put(dir, "sub/edit.txt", APPROVED_EDIT);
    const parentAbs = path.join(dir, "sub");
    const targetAbs = path.join(dir, "sub", "edit.txt");
    const check = () => checkApprovedBlockConformance(dir, { problemId: STORY, headCommit, changedPaths: ["sub/edit.txt"] });
    // Only the lstat of the parent sub throws, with the code given; every other lstat is real. guardrails-audit.mjs uses
    // the same fs default object, as the fstat rows rely on. Each spy is restored in finally.
    const realLstat = fs.lstatSync.bind(fs);
    let parentFaults = 0;
    let targetLstats = 0;
    const outcomes = [];
    for (const code of ["EACCES", "ENOENT"]) {
      const spy = vi.spyOn(fs, "lstatSync").mockImplementation((p, ...rest) => {
        if (p === targetAbs) targetLstats += 1;
        if (p !== parentAbs) return realLstat(p, ...rest);
        parentFaults += 1;
        throw Object.assign(new Error(`simulated lstat ${code}`), { code });
      });
      try {
        outcomes.push({ code, res: check() });
      } finally {
        spy.mockRestore();
      }
    }
    // Control: the same call with the real lstat conforms.
    const control = check();

    expect(parentFaults).toBeGreaterThanOrEqual(2);
    expect(targetLstats).toBe(0);
    expect(outcomes).toHaveLength(2);
    expect(outcomes.map((o) => ({ code: o.code, haltReason: o.res.haltReason, divergentFiles: o.res.divergentFiles }))).toEqual([
      { code: "EACCES", haltReason: "approved_block_divergence", divergentFiles: [{ ...failClosed("sub/edit.txt", "worktree_unreadable"), error: "simulated lstat EACCES" }] },
      { code: "ENOENT", haltReason: "approved_block_divergence", divergentFiles: [failClosed("sub/edit.txt", "file_missing")] },
    ]);
    expect(control).toEqual({ ok: true, divergentFiles: [] });
  }, 30_000);

  it("an opened file that fstat reports is not a regular file is worktree_changed_during_check", () => {
    const dir = makeProject(ONE_EDIT);
    const headCommit = headOf(dir);
    put(dir, "edit.txt", APPROVED_EDIT);
    // fstat of the opened descriptor reports the device and inode lstat saw, but not a regular file: only isFile() fails.
    const realFstat = fs.fstatSync.bind(fs);
    const spy = vi.spyOn(fs, "fstatSync").mockImplementation((fd) => {
      const st = realFstat(fd);
      return { isFile: () => false, dev: st.dev, ino: st.ino, mode: st.mode };
    });
    let notFile = null;
    let notFileCalls = 0;
    try {
      notFile = checkApprovedBlockConformance(dir, { problemId: STORY, headCommit, changedPaths: ["edit.txt"] });
      notFileCalls = spy.mock.calls.length;
    } finally {
      spy.mockRestore();
    }
    // Control: the same call on the same bytes, with the real fstat, conforms.
    const control = checkApprovedBlockConformance(dir, { problemId: STORY, headCommit, changedPaths: ["edit.txt"] });

    expect(notFileCalls).toBeGreaterThanOrEqual(1);
    expect(notFile.haltReason).toBe("approved_block_divergence");
    expect(notFile.divergentFiles).toEqual([failClosed("edit.txt", "worktree_changed_during_check")]);
    expect(control).toEqual({ ok: true, divergentFiles: [] });
  }, 30_000);

  it("a git ls-tree spawn error is base_unreadable with the observed error", () => {
    const dir = makeProject(ONE_EDIT);
    const headCommit = headOf(dir);
    put(dir, "edit.txt", APPROVED_EDIT);
    const check = () => checkApprovedBlockConformance(dir, { problemId: STORY, headCommit, changedPaths: ["edit.txt"] });
    // Only the edit check's listing of edit.txt fails to spawn: the result carries error and no exit status, as
    // spawnSync reports a spawn failure. The note reader's listing of the note stays real.
    let spawnErrors = 0;
    let faulted = null;
    try {
      h.fault = (args) => {
        if (args[0] !== "ls-tree" || args[args.length - 1] !== "edit.txt") return null;
        spawnErrors += 1;
        const error = Object.assign(new Error("simulated ls-tree spawn error"), { code: "ENOENT" });
        return { pid: 0, output: null, stdout: null, stderr: null, status: null, signal: null, error };
      };
      faulted = check();
    } finally {
      h.fault = null;
    }
    // Control: the same call with the real git ls-tree conforms.
    const control = check();

    expect(spawnErrors).toBeGreaterThanOrEqual(1);
    expect(faulted.haltReason).toBe("approved_block_divergence");
    expect(faulted.divergentFiles).toEqual([{ ...failClosed("edit.txt", "base_unreadable"), error: "git ls-tree failed: simulated ls-tree spawn error" }]);
    expect(control).toEqual({ ok: true, divergentFiles: [] });
  }, 30_000);
});
