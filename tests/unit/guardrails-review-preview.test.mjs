// backlog.feat.preship-review-dry-run — rks_guardrails_review_preview.
// Git fixtures are temp repos; every spawnSync passes timeout:.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
// Read deliberately: the runReview preview tagging (index 16) and the one guardrails.review_preview
// event (index 14) are asserted on this stub's emit calls (VERDICTS entry in telemetry-global-mock-triage).
import { ensureTelemetryStorage } from "@routekit/telemetry";

const h = vi.hoisted(() => ({ runReview: null, fault: null, calls: [] }));

// Pass-through child_process: every spawn is real unless h.fault returns a result for it.
const spawnMock = vi.hoisted(() => async (importOriginal) => {
  const real = await importOriginal();
  const spawnSync = (cmd, args, opts) => {
    const list = Array.isArray(args) ? args : [];
    h.calls.push({ args: list, env: opts?.env ?? {} });
    const faked = h.fault ? h.fault(list, opts?.env ?? {}) : null;
    return faked ?? real.spawnSync(cmd, args, opts);
  };
  return { ...real, spawnSync, default: { ...(real.default ?? real), spawnSync } };
});
vi.mock("node:child_process", spawnMock);
vi.mock("child_process", spawnMock);

// The preview's reviewer is stubbed here; everything else in review.mjs stays real. With
// h.runReview null the real runReview runs (index 16 re-imports the module under doMocks).
vi.mock("../../packages/mcp-rks/src/server/review.mjs", async (importOriginal) => {
  const real = await importOriginal();
  return { ...real, runReview: (...args) => (h.runReview ? h.runReview(...args) : real.runReview(...args)) };
});

import { getDiff, getChangedFiles, getWorkingTreeDiff, getWorkingTreeChangedFiles, withPreviewTag } from "../../packages/mcp-rks/src/server/review.mjs";
import { runObservedTests, buildShipScope, guardrailsReviewPreview, PREVIEW_TESTS_REPORT_NAME } from "../../packages/mcp-rks/src/server/guardrails-audit.mjs";
import { approvedEditBlocks } from "../helpers/approved-edit-block.mjs";
import { COMMON_TOOL_NAMES, STATE_BYPASS_TOOL_NAMES, UNPROTECTED_TOOL_NAMES } from "../../packages/mcp-rks/src/shared/admission-table.mjs";
import { REMOTE_LANE_TOOLS } from "../../packages/mcp-rks/src/shared/lane-policy.mjs";
import { CHILD_RKS_ALLOW_TOOLS, CHILD_RKS_PROMPT_TOOLS } from "../../packages/cli/src/project/child-permissions.mjs";
import * as liveLease from "../../packages/mcp-rks/src/shared/project-lease.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");
const AUDIT_SRC = read("packages/mcp-rks/src/server/guardrails-audit.mjs");
const REVIEW_SRC = read("packages/mcp-rks/src/server/review.mjs");
const SERVER_SRC = read("packages/mcp-rks/src/server.mjs");
const LEASE_PATH = path.join(ROOT, "packages/mcp-rks/src/shared/project-lease.mjs");
const REVIEW_PATH = path.join(ROOT, "packages/mcp-rks/src/server/review.mjs");
const TOOL = "rks_guardrails_review_preview";
const STORY = "backlog.feat.preview-fixture-story";
const GATE_ALPHA = "const gateAlpha = await runOffRailEnforcementGate({";
const GATE_BETA = "const gateBeta = await runOffRailEnforcementGate({";
const PREVIEW_DEF = /export\s+(?:async\s+)?function\s+guardrailsReviewPreview\s*\(/;
const count = (src, needle) => src.split(needle).length - 1;
const argsOf = (opener) => {
  const at = AUDIT_SRC.indexOf(opener);
  return at < 0 ? "" : AUDIT_SRC.slice(at, AUDIT_SRC.indexOf("});", at));
};

const git = (cwd, ...args) => spawnSync("git", ["-c", "user.email=qa@example.invalid", "-c", "user.name=qa", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8", timeout: 15_000 });
function makeFixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "review-preview-"));
  git(dir, "init", "-q");
  fs.writeFileSync(path.join(dir, "allowed.txt"), "base\n");
  fs.writeFileSync(path.join(dir, "outside.txt"), "base\n");
  git(dir, "add", ".");
  git(dir, "commit", "-q", "-m", "base");
  const headCommit = git(dir, "rev-parse", "HEAD").stdout.trim();
  return { dir, headCommit };
}

/**
 * Commits notes/ in a fixture repo and returns the new HEAD. backlog.fix.offrail-ship-refuses-create-target-diverging-from-approved-block:
 * every spawn carries a timeout and a temp HOME (HOME, USERPROFILE and XDG_CONFIG_HOME inside the fixture's
 * .git, under os.tmpdir()), applied after the process.env spread.
 */
function commitNote(dir) {
  const home = path.join(dir, ".git", "fixture-home");
  fs.mkdirSync(path.join(home, ".config"), { recursive: true });
  const env = { ...process.env, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: path.join(home, ".config") };
  const run = (...args) => {
    const r = spawnSync("git", ["-c", "user.email=qa@example.invalid", "-c", "user.name=qa", "-c", "commit.gpgsign=false", ...args], { cwd: dir, encoding: "utf8", timeout: 15_000, env });
    if (r.status !== 0) throw new Error(`fixture git ${args.join(" ")} failed: ${r.stderr}`);
    return r.stdout;
  };
  run("add", "--", "notes");
  run("commit", "-q", "-m", "story note");
  return run("rev-parse", "HEAD").trim();
}

/** A fixture with an open off-rail session (session log + scope file) and a story note. */
function makeOffRailFixture({ session = true, testFiles = null } = {}) {
  const { dir } = makeFixture();
  // backlog.fix.offrail-ship-refuses-create-target-diverging-from-approved-block: the preview reads the story
  // note as committed at the session's headCommit and fails closed when it is not tracked there or has no
  // readable targetFiles. The note, with an edit-only targetFiles, is committed before headCommit is taken.
  fs.mkdirSync(path.join(dir, "notes"), { recursive: true });
  const tf = testFiles ? `testFiles:\n${testFiles.map((t) => `  - ${t}`).join("\n")}\n` : "";
  // backlog.fix.offrail-fixture-approved-block-helper: the note approves, with a full block, the bytes this
  // fixture writes to allowed.txt below (makeFixture commits it as "base\n").
  const approved = approvedEditBlocks([{ path: "allowed.txt", base: "base\n", written: "uncommitted allowed edit\n" }]);
  fs.writeFileSync(path.join(dir, "notes", `${STORY}.md`), `---\nid: "${STORY}"\ntitle: "fixture"\nphase: "arch-approved"\ntargetFiles:\n  - path: "allowed.txt"\n    op: "edit"\n${tf}---\n\n## Acceptance Criteria\n\n- AC1 does a thing\n- AC2 does another\n\n${approved}`);
  const headCommit = commitNote(dir);
  fs.mkdirSync(path.join(dir, ".rks", "state", "nested"), { recursive: true });
  fs.writeFileSync(path.join(dir, ".rks", "state", "nested", "keep.json"), '{"keep":true}\n');
  fs.writeFileSync(
    path.join(dir, ".rks", "active-scope.json"),
    JSON.stringify({ writeMode: "scoped", problemId: STORY, allowedFiles: ["allowed.txt", "new.txt"] }) + "\n",
  );
  if (session) {
    fs.writeFileSync(
      path.join(dir, ".rks", "guardrails-off-sessions.jsonl"),
      JSON.stringify({ sessionId: "sess-preview-1", startedAt: new Date().toISOString(), headCommit, problemId: STORY, branch: "main", reason: "fixture" }) + "\n",
    );
  }
  fs.writeFileSync(path.join(dir, "allowed.txt"), "uncommitted allowed edit\n");
  return { dir, headCommit };
}

const reviewReply = (acCoverage) => ({ ok: true, verdict: "pass", summary: "stub review", findings: [], acCoverage });
const NOT_COVERED = { assessed: true, assessable: true, covered: ["AC1 does a thing"], notCovered: ["AC2 does another"], uncertain: [] };
const CLEAN = { assessed: true, assessable: true, covered: ["AC1 does a thing", "AC2 does another"], notCovered: [], uncertain: [] };
const ownerLease = () => ({ status: "held", holderKey: "offrail:fixture", store: "disk", offRail: true });
const noTests = () => ({ exitCode: 0, skipped: true, summary: null });
const previewEvents = () =>
  ensureTelemetryStorage("/x").emit.mock.calls.filter((c) => c[0] === "guardrails.review_preview");

const put = (dir, rel, text) => {
  fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), text);
};
const RKS = ".rks";
const SESSION_FILES = ["guardrails-off-sessions.jsonl", "active-scope.json", "guardrails-state.json"].map((f) => `${RKS}/${f}`);
const SESSION_DIRS = ["rag", "runs", "session", "state", "telemetry", "backups", "approvals"];

/** An off-rail session over `tracked` files, with `scope` as allowedFiles and `ignore` in info/exclude. */
function makeScoped({ tracked = { "allowed.txt": "base\n" }, scope = ["allowed.txt"], ignore = [], testFiles = null, written = "edit\n" } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "review-preview-scoped-"));
  git(dir, "init", "-q");
  Object.entries(tracked).forEach(([rel, text]) => put(dir, rel, text));
  // backlog.fix.offrail-ship-refuses-create-target-diverging-from-approved-block: the story note, with an
  // edit-only targetFiles, is part of the base commit, so the preview reads it at the session's headCommit.
  const tf = testFiles ? `testFiles:\n${testFiles.map((t) => `  - ${t}`).join("\n")}\n` : "";
  // backlog.fix.offrail-fixture-approved-block-helper: when allowed.txt is tracked, the note approves, with a
  // full block, the bytes the row writes to it (`written`). A row that never writes allowed.txt leaves it unused.
  const approved = Object.hasOwn(tracked, "allowed.txt")
    ? `\n${approvedEditBlocks([{ path: "allowed.txt", base: tracked["allowed.txt"], written }])}`
    : "";
  put(dir, `notes/${STORY}.md`, `---\nid: "${STORY}"\ntitle: "fixture"\nphase: "arch-approved"\ntargetFiles:\n  - path: "allowed.txt"\n    op: "edit"\n${tf}---\n\n## Acceptance Criteria\n\n- AC1 does a thing\n- AC2 does another\n${approved}`);
  git(dir, "add", "-f", ".");
  git(dir, "commit", "-q", "-m", "base");
  const headCommit = git(dir, "rev-parse", "HEAD").stdout.trim();
  put(dir, ".git/info/exclude", ignore.join("\n") + "\n");
  put(dir, SESSION_FILES[1], JSON.stringify({ writeMode: "scoped", problemId: STORY, allowedFiles: scope }) + "\n");
  put(dir, SESSION_FILES[0], JSON.stringify({ sessionId: "sess-scoped", startedAt: new Date().toISOString(), headCommit, problemId: STORY, branch: "main", reason: "fixture" }) + "\n");
  return { dir, headCommit };
}
async function withScoped(opts, fn) {
  const fx = makeScoped(opts);
  try {
    return await fn(fx);
  } finally {
    h.fault = null;
    fs.rmSync(fx.dir, { recursive: true, force: true });
  }
}

/** Run the preview with a stubbed gate; `seen` is the change the gate was handed. */
async function preview(dir, { checkLease = ownerLease } = {}) {
  const runGate = vi.fn(async () => ({ steps: [], reviewVerdict: "pass" }));
  const runTests = vi.fn(noTests);
  const res = await guardrailsReviewPreview(dir, { projectId: "preview-fixture", token: "tok" }, { checkLease, runGate, runTests });
  const seen = runGate.mock.calls[0]?.[0]?.workingTreeChange ?? null;
  return { res, seen, files: seen?.changedFiles ?? null, started: runGate.mock.calls.length + runTests.mock.calls.length + h.runReview.mock.calls.length };
}
/** The shape of a refusal, for one toEqual. */
const refusal = ({ res, started }) => ({ ok: res.ok, reason: res.reason, verdict: "reviewVerdict" in res, started });
const REFUSED = (reason) => ({ ok: false, reason, verdict: false, started: 0 });

const inTempIndex = (env) => Boolean(env.GIT_INDEX_FILE);
const STEPS = {
  status: (a) => a[0] === "status" && a.includes("--no-renames"),
  committed: (a, e) => !inTempIndex(e) && a[0] === "diff" && a.includes("--no-renames"),
  "read-tree": (a, e) => inTempIndex(e) && a.includes("read-tree"),
  add: (a, e) => inTempIndex(e) && a.includes("add"),
  diff: (a, e) => inTempIndex(e) && a.includes("--unified=5"),
  list: (a, e) => inTempIndex(e) && a.includes("--name-only"),
};
const FAULTS = {
  exit: () => ({ status: 1, stdout: "", stderr: "boom-from-git" }),
  timeout: () => ({ status: null, stdout: "", stderr: "", error: new Error("spawnSync git ETIMEDOUT boom-from-git") }),
  spawn: () => ({ status: null, stdout: null, stderr: null, error: new Error("spawnSync git ENOENT boom-from-git") }),
};
const failAt = (step, kind) => {
  h.fault = (a, e) => (STEPS[step](a, e) ? FAULTS[kind]() : null);
};
/** Every fault kind at `step`: each outcome, plus whether git's message was passed on. */
async function outcomes(step, kinds = Object.keys(FAULTS)) {
  const out = [];
  for (const kind of kinds) {
    out.push(
      await withScoped({}, async ({ dir }) => {
        put(dir, "allowed.txt", "edit\n");
        failAt(step, kind);
        const p = await preview(dir);
        return { ...refusal(p), message: String(p.res.error).includes("boom-from-git"), step: p.res.step, path: p.res.path };
      }),
    );
  }
  return out;
}
const failed = (step, file = null) => ({ ...REFUSED("change_not_assembled"), message: true, step, path: file });

// Cases where the disk, the index and HEAD disagree about a listed path. Their fault steps are
// kept out of STEPS: existing tests expect every STEPS entry to fail in their own fixture.
const NEW_STEPS = {
  "repo-root": (a) => a.includes("--show-toplevel"),
  "restore-head": (a, e) => inTempIndex(e) && a.includes("reset"),
  "base-paths": (a, e) => inTempIndex(e) && a.includes("ls-files"),
};
const DISK_ONLY = "disk-only text";
const commitAll = (d) => git(d, "commit", "-q", "-m", "session");
const untrackX = (d) => git(d, "rm", "-q", "--cached", "x.log");
const putAndAdd = (d, rel) => {
  put(d, rel, "new\n");
  git(d, "add", rel);
};
const toFolder = (d, ...files) => {
  fs.rmSync(path.join(d, "f.txt"));
  files.forEach((f) => put(d, `f.txt/${f}`, `${DISK_ONLY}\n`));
};
const CASES = {
  committedDeletionSame: { scope: ["x.log"], change: (d) => { untrackX(d); commitAll(d); } },
  committedDeletionDiffers: { scope: ["x.log"], change: (d) => { untrackX(d); commitAll(d); put(d, "x.log", `${DISK_ONLY}\n`); } },
  committedDeletionNotIgnored: { scope: ["plain.txt"], change: (d) => { git(d, "rm", "-q", "--cached", "plain.txt"); commitAll(d); put(d, "plain.txt", `${DISK_ONLY}\n`); } },
  stagedDeletionSame: { scope: ["x.log"], change: untrackX },
  stagedDeletionDiffers: { scope: ["x.log"], change: (d) => { untrackX(d); put(d, "x.log", `${DISK_ONLY}\n`); } },
  addedThenDeleted: { scope: ["v.txt"], change: (d) => { putAndAdd(d, "v.txt"); commitAll(d); fs.rmSync(path.join(d, "v.txt")); } },
  addedThenGitRm: { scope: ["v.txt"], change: (d) => { putAndAdd(d, "v.txt"); commitAll(d); git(d, "rm", "-q", "v.txt"); } },
  stagedThenDeleted: { scope: ["v.txt"], change: (d) => { putAndAdd(d, "v.txt"); fs.rmSync(path.join(d, "v.txt")); } },
  brokenSymlink: { scope: ["link.txt"], change: (d) => fs.symlinkSync("no-such-target", path.join(d, "link.txt")) },
  folderExact: { scope: ["f.txt"], change: (d) => toFolder(d, "new.txt", "ign.log") },
  folderPattern: { scope: ["f.txt*"], change: (d) => toFolder(d, "new.txt", "ign.log") },
  stagedFolderListed: { scope: ["f.txt*"], change: (d) => { git(d, "rm", "-q", "f.txt"); put(d, "f.txt/new.txt", "new\n"); git(d, "add", "f.txt/new.txt"); } },
  stagedFolderUnlisted: { scope: ["f.txt"], change: (d) => { git(d, "rm", "-q", "f.txt"); put(d, "f.txt/ign.log", `${DISK_ONLY}\n`); } },
  folderAllListed: { scope: ["f.txt*"], change: (d) => toFolder(d, "new.txt") },
  subfolder: {
    scope: ["x.log"],
    root: "sub",
    change: (d) => {
      SESSION_FILES.slice(0, 2).forEach((f) => put(path.join(d, "sub"), f, fs.readFileSync(path.join(d, f), "utf8")));
      put(d, "sub/x.log", `${DISK_ONLY}\n`);
    },
  },
};
/** Every file outside .git, plus the real index and HEAD, as raw bytes. */
function repoBytes(dir) {
  const bytes = {};
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (p === path.join(dir, ".git")) continue;
      if (e.isDirectory()) walk(p);
      else bytes[path.relative(dir, p)] = e.isSymbolicLink() ? fs.readlinkSync(p) : fs.readFileSync(p, "hex");
    }
  };
  walk(dir);
  for (const f of ["index", "HEAD"]) bytes[`.git/${f}`] = fs.readFileSync(path.join(dir, ".git", f), "hex");
  bytes.commit = git(dir, "rev-parse", "HEAD").stdout;
  return JSON.stringify(bytes);
}
/** Run one of CASES, optionally with a second listed change or a fault at one of NEW_STEPS. */
async function runCase(name, { withOther = false, fault = null } = {}) {
  const { scope, change, root = "" } = CASES[name];
  const tracked = { "x.log": "base\n", "plain.txt": "base\n", "f.txt": "base\n", "other.txt": "base\n" };
  return withScoped({ tracked, scope: [...scope, "other.txt"], ignore: ["*.log"] }, async ({ dir }) => {
    change(dir);
    if (withOther) put(dir, "other.txt", "other edit\n");
    const status = git(dir, "--no-optional-locks", "status", "--porcelain", "--", ...scope).stdout.trim();
    const before = repoBytes(dir);
    h.calls.length = 0;
    let fired = 0;
    if (fault) {
      const [step, kind] = fault;
      h.fault = (a, e) => {
        if (!NEW_STEPS[step](a, e)) return null;
        fired += 1;
        return kind === "empty" ? { status: 0, stdout: "\n", stderr: "" } : FAULTS[kind]();
      };
    }
    const p = await preview(path.join(dir, root));
    h.fault = null;
    const tmp = h.calls.map((c) => c.env.GIT_INDEX_FILE).filter(Boolean).map((f) => path.dirname(f));
    return {
      status, fired, ok: p.res.ok, files: p.files, diff: p.seen?.diff ?? null, refusal: refusal(p), step: p.res.step, path: p.res.path,
      error: String(p.res.error), same: repoBytes(dir) === before, leftover: tmp.filter((d) => fs.existsSync(d)).length,
    };
  });
}

/** The real runReview, re-imported with a stubbed model. */
async function withRealReview(dir, fn) {
  const chat = vi.fn(async () => JSON.stringify({ verdict: "pass", summary: "ok", findings: [] }));
  vi.resetModules();
  vi.doMock("../../packages/mcp-rks/src/llm/clients.mjs", () => ({
    loadEnv: vi.fn(() => ({ anthropicKey: "test-key-not-a-real-credential" })),
    createAnthropicClient: vi.fn(() => ({ stub: true })),
    callAnthropicChat: chat,
    DEFAULT_LLM_TIMEOUT_MS: 30_000,
  }));
  vi.doMock("../../packages/mcp-rks/src/server/project.mjs", () => ({ loadContext: vi.fn(async () => ({ record: { root: dir } })) }));
  vi.doMock("../../packages/mcp-rks/src/dendron.mjs", () => ({ resolveNotesDir: vi.fn(() => path.join(dir, "notes")), readNote: vi.fn(() => null) }));
  vi.doMock("@routekit/rag", () => ({ runRagQuery: vi.fn(async () => ({ ok: false, matches: [] })) }));
  try {
    return await fn(await vi.importActual(REVIEW_PATH), chat);
  } finally {
    vi.doUnmock("../../packages/mcp-rks/src/llm/clients.mjs");
    vi.doUnmock("../../packages/mcp-rks/src/server/project.mjs");
    vi.doUnmock("../../packages/mcp-rks/src/dendron.mjs");
    vi.doUnmock("@routekit/rag");
    vi.resetModules();
  }
}

beforeEach(() => {
  vi.stubEnv("DENDRON_VAULT_PATH", "");
  vi.stubEnv("ROUTEKIT_NOTES_DIR", "");
  h.runReview = vi.fn(async () => reviewReply(CLEAN));
  h.calls.length = 0;
});
afterEach(() => {
  vi.unstubAllEnvs();
  h.runReview = null;
  h.fault = null;
});

describe("rks_guardrails_review_preview", () => {
  it("working-tree mode includes an uncommitted allowed edit and an untracked in-scope file", () => {
    const { dir, headCommit } = makeFixture();
    try {
      fs.writeFileSync(path.join(dir, "allowed.txt"), "uncommitted allowed edit\n");
      fs.writeFileSync(path.join(dir, "new.txt"), "untracked in scope\n");
      const allowedFiles = ["allowed.txt", "new.txt"];
      const files = getWorkingTreeChangedFiles(dir, headCommit, allowedFiles);
      const diff = getWorkingTreeDiff(dir, headCommit, allowedFiles);
      expect([...files].sort()).toEqual(["allowed.txt", "new.txt"]);
      expect(diff).toContain("uncommitted allowed edit");
      expect(diff).toContain("untracked in scope");
      // Working-tree mode must not stage anything: new.txt is still untracked afterwards.
      expect(git(dir, "status", "--porcelain").stdout).toContain("?? new.txt");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
  it("working-tree mode excludes changed files outside allowedFiles", () => {
    const { dir, headCommit } = makeFixture();
    try {
      fs.writeFileSync(path.join(dir, "allowed.txt"), "uncommitted allowed edit\n");
      fs.writeFileSync(path.join(dir, "new.txt"), "untracked in scope\n");
      fs.writeFileSync(path.join(dir, "outside.txt"), "outside scope edit\n");
      const allowedFiles = ["allowed.txt", "new.txt"];
      const files = getWorkingTreeChangedFiles(dir, headCommit, allowedFiles);
      const diff = getWorkingTreeDiff(dir, headCommit, allowedFiles);
      expect([...files].sort()).toEqual(["allowed.txt", "new.txt"]);
      expect(files).not.toContain("outside.txt");
      expect(diff).toContain("uncommitted allowed edit");
      expect(diff).not.toContain("outside.txt");
      expect(diff).not.toContain("outside scope edit");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
  it("default mode still diffs the committed range only", () => {
    const { dir, headCommit } = makeFixture();
    try {
      fs.writeFileSync(path.join(dir, "committed.txt"), "committed\n");
      git(dir, "add", "committed.txt");
      git(dir, "commit", "-q", "-m", "committed");
      fs.writeFileSync(path.join(dir, "allowed.txt"), "uncommitted edit\n");
      const files = getChangedFiles(dir, headCommit);
      const diff = getDiff(dir, headCommit);
      expect(files).toEqual(["committed.txt"]);
      expect(diff).toContain("committed.txt");
      expect(diff).not.toContain("uncommitted edit");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
  it("a notCovered review yields an ac_not_covered would-be suppression and lists the criterion", async () => {
    const { dir } = makeOffRailFixture();
    try {
      h.runReview = vi.fn(async () => reviewReply(NOT_COVERED));
      const res = await guardrailsReviewPreview(dir, { projectId: "preview-fixture", token: "tok" }, { checkLease: ownerLease, runTests: noTests });
      expect(res.ok).toBe(true);
      expect(res.preview).toBe(true);
      expect(res.phaseAdvanceSuppression?.reason).toMatch(/^ac_not_covered/);
      expect(res.acCoverage.notCovered).toEqual(["AC2 does another"]);
      expect(JSON.stringify(res)).toContain("AC2 does another");
      // The reviewer was asked for a working-tree, preview-tagged review.
      expect(h.runReview).toHaveBeenCalledTimes(1);
      expect(h.runReview.mock.calls[0][0]).toMatchObject({ preview: true, workingTree: { allowedFiles: ["allowed.txt", "new.txt"] } });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
  it("an enforcement_modification finding gets an enforcementApproval report and leaves reviewVerdict and haltReason as they are", async () => {
    // backlog.feat.phase-repair-enforcement-approval-signed: the preview reports whether a signed phase approval covers
    // the enforcement findings' files; it decides nothing. No approval is stored in this fixture.
    const { dir } = makeOffRailFixture();
    try {
      const finding = (category) => ({ severity: "block", category, file: "allowed.txt", message: "fixture finding" });
      const run = (category) => {
        const runGate = vi.fn(async () => ({ steps: [], reviewVerdict: "block", reviewFindings: [finding(category)] }));
        return guardrailsReviewPreview(dir, { projectId: "preview-fixture", token: "tok" }, { checkLease: ownerLease, runGate, runTests: noTests });
      };
      const enforcement = await run("enforcement_modification");
      const other = await run("security_issue");
      expect([enforcement.ok, other.ok]).toEqual([true, true]);
      expect(other.enforcementApproval).toBeNull();
      expect(enforcement.enforcementApproval).toMatchObject({ status: "missing", approveCommand: `routekit phase approve ${STORY} allowed.txt` });
      expect(enforcement.reviewVerdict).toBe(other.reviewVerdict);
      expect(enforcement.haltReason ?? null).toBe(other.haltReason ?? null);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("the approved-block return carries no enforcementApproval key and only the non-halted return reports it", () => {
    // backlog.feat.phase-repair-enforcement-approval-signed: blockedPreview always carries a haltReason, so it is a
    // stop; it reports no enforcementApproval that could be read as a way past it.
    const start = AUDIT_SRC.indexOf("const blockedPreview = (gate) => {");
    expect(start).toBeGreaterThan(-1);
    const end = AUDIT_SRC.indexOf("if (change.changedFiles.length === 0) {", start);
    expect(end).toBeGreaterThan(start);
    expect(AUDIT_SRC.slice(start, end)).not.toContain("enforcementApproval");
    expect(count(AUDIT_SRC, "enforcementApproval: previewEnforcementApproval,")).toBe(1);
    const computed = AUDIT_SRC.indexOf("const previewEnforcementApproval =");
    expect(computed).toBeGreaterThan(AUDIT_SRC.lastIndexOf("return blockedPreview("));
  });

  it("a clean review yields phaseAdvanceSuppression null and preview true", async () => {
    const { dir, headCommit } = makeOffRailFixture();
    try {
      const res = await guardrailsReviewPreview(dir, { projectId: "preview-fixture", token: "tok" }, { checkLease: ownerLease, runTests: noTests });
      expect(res.ok).toBe(true);
      expect(res.preview).toBe(true);
      expect(res.phaseAdvanceSuppression).toBeNull();
      expect(res.reviewVerdict).toBe("pass");
      expect(res.reviewedRange).toEqual({ from: headCommit, to: "working-tree" });
      expect(res.enforcementApproval).toBeNull();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
  it("a preview leaves HEAD, index, working tree, active-scope, the ship test report, story phase and all of .rks/state byte-identical", async () => {
    const { dir } = makeOffRailFixture();
    try {
      fs.writeFileSync(path.join(dir, "new.txt"), "untracked in scope\n");
      const listFiles = (root, skip) => {
        const out = {};
        const walk = (d) => {
          for (const e of fs.readdirSync(d, { withFileTypes: true })) {
            const p = path.join(d, e.name);
            const rel = path.relative(root, p);
            if (skip(rel)) continue;
            if (e.isDirectory()) walk(p);
            else out[rel] = fs.readFileSync(p, "utf8");
          }
        };
        if (fs.existsSync(root)) walk(root);
        return out;
      };
      const snap = () => ({
        head: git(dir, "rev-parse", "HEAD").stdout,
        cached: git(dir, "diff", "--cached").stdout,
        status: git(dir, "status", "--porcelain").stdout,
        tree: listFiles(dir, (rel) => rel === ".git" || rel === ".rks"),
        scope: fs.readFileSync(path.join(dir, ".rks", "active-scope.json"), "utf8"),
        shipReport: fs.existsSync(path.join(dir, ".rks", "offrail-review-test-results.json")),
        state: listFiles(path.join(dir, ".rks", "state"), () => false),
      });
      const before = snap();
      const res = await guardrailsReviewPreview(dir, { projectId: "preview-fixture", token: "tok" }, { checkLease: ownerLease, runTests: noTests });
      const after = snap();
      expect(res.ok).toBe(true);
      expect(after).toEqual(before);
      expect(before.shipReport).toBe(false);
      expect(Object.keys(before.state)).toEqual([path.join("nested", "keep.json")]);
      expect(after.tree[path.join("notes", `${STORY}.md`)]).toContain('phase: "arch-approved"');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
  it("a preview leaves the project lease held off-rail by the same token", async () => {
    const { dir } = makeOffRailFixture();
    const savedRun = process.env.RKS_DISPATCH_RUN_ID;
    delete process.env.RKS_DISPATCH_RUN_ID;
    try {
      const acquired = liveLease.acquireLease({ projectRoot: dir, projectId: "preview-fixture", flowType: "story", problemId: STORY, token: "tok-owner", runId: null });
      expect(acquired.ok).toBe(true);
      expect(liveLease.convertToOffRail({ projectRoot: dir, projectId: "preview-fixture", token: "tok-owner", problemId: STORY }).converted).toBe(true);
      // Off-rail evidence: guardrails are off (hooks in hooks.bak), so the holder is not read as an orphan.
      fs.mkdirSync(path.join(dir, ".routekit", "hooks.bak"), { recursive: true });
      const before = liveLease.checkLease({ projectRoot: dir, token: "tok-owner" });
      const res = await guardrailsReviewPreview(dir, { projectId: "preview-fixture", token: "tok-owner", leaseRoot: dir }, { runTests: noTests });
      const after = liveLease.checkLease({ projectRoot: dir, token: "tok-owner" });
      expect(res.ok).toBe(true);
      expect(before).toMatchObject({ status: "held", offRail: true });
      expect(after).toMatchObject({ status: "held", offRail: true, holderKey: before.holderKey });
    } finally {
      if (savedRun !== undefined) process.env.RKS_DISPATCH_RUN_ID = savedRun;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
  it("refuses with a named reason and runs no review when no off-rail session is active", async () => {
    const { dir } = makeOffRailFixture({ session: false });
    try {
      const res = await guardrailsReviewPreview(dir, { projectId: "preview-fixture", token: "tok" }, { checkLease: ownerLease, runTests: noTests });
      expect(res.ok).toBe(false);
      expect(res.reason).toBe("no_active_offrail_session");
      expect(h.runReview).not.toHaveBeenCalled();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
  it("refuses with a different named reason and runs no review for a token that does not own the off-rail session", async () => {
    const { dir } = makeOffRailFixture();
    try {
      const onRail = () => ({ status: "held", holderKey: "story:x", store: "disk", offRail: false });
      const res = await guardrailsReviewPreview(dir, { projectId: "preview-fixture", token: "tok-other" }, { checkLease: onRail, runTests: noTests });
      const noToken = await guardrailsReviewPreview(dir, { projectId: "preview-fixture", token: null }, { checkLease: ownerLease, runTests: noTests });
      expect(res.ok).toBe(false);
      expect(res.reason).toBe("not_off_rail_owner");
      expect(res.reason).not.toBe("no_active_offrail_session");
      expect(noToken.reason).toBe("not_off_rail_owner");
      expect(h.runReview).not.toHaveBeenCalled();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
  it("gate alpha and gate beta pass no working-tree option and no preview flag", () => {
    const alpha = argsOf(GATE_ALPHA);
    const beta = argsOf(GATE_BETA);
    expect(alpha.length).toBeGreaterThan(GATE_ALPHA.length);
    expect(beta.length).toBeGreaterThan(GATE_BETA.length);
    expect(alpha).not.toMatch(/workingTree|working_tree|worktree|preview/i);
    expect(beta).not.toMatch(/workingTree|working_tree|worktree|preview/i);
  });
  it("guardrails-audit keeps two resolvePhaseAdvanceSuppression call sites and the gate opener texts", () => {
    expect(count(AUDIT_SRC, "resolvePhaseAdvanceSuppression(")).toBe(2);
    expect(count(AUDIT_SRC, GATE_ALPHA)).toBe(1);
    expect(count(AUDIT_SRC, GATE_BETA)).toBe(1);
  });
  it("the tool is advertised with a preview-only no-writes description", () => {
    const m = SERVER_SRC.match(/name: "rks_guardrails_review_preview",\s*description: "((?:[^"\\]|\\.)*)"/);
    expect(m).not.toBeNull();
    const desc = m ? m[1] : "";
    expect(desc).toMatch(/preview/i);
    expect(desc).toContain("rks_guardrails_on");
    expect(desc).toMatch(/writes nothing/i);
  });
  it("the admission table admits the tool in common and state-bypass lists but not unprotected or remote lane", () => {
    expect([...COMMON_TOOL_NAMES]).toContain(TOOL);
    expect([...STATE_BYPASS_TOOL_NAMES]).toContain(TOOL);
    expect([...UNPROTECTED_TOOL_NAMES]).not.toContain(TOOL);
    expect(REMOTE_LANE_TOOLS.has(TOOL)).toBe(false);
  });
  it("the MCP surface golden includes the tool", () => {
    const golden = JSON.parse(read("tests/integration/fixtures/mcp-surface.golden.json"));
    const names = [];
    const walk = (v) => {
      if (Array.isArray(v)) v.forEach(walk);
      else if (v && typeof v === "object") {
        if (typeof v.name === "string") names.push(v.name);
        Object.values(v).forEach(walk);
      }
    };
    walk(golden);
    expect(names).toContain("rks_guardrails_on");
    expect(names).toContain(TOOL);
  });
  it("emits exactly one guardrails.review_preview event per call with story id, verdict and suppression reason", async () => {
    const { dir } = makeOffRailFixture();
    try {
      h.runReview = vi.fn(async () => reviewReply(NOT_COVERED));
      const before = previewEvents().length;
      await guardrailsReviewPreview(dir, { projectId: "preview-fixture", token: "tok" }, { checkLease: ownerLease, runTests: noTests });
      const mid = previewEvents();
      h.runReview = vi.fn(async () => reviewReply(CLEAN));
      await guardrailsReviewPreview(dir, { projectId: "preview-fixture", token: "tok" }, { checkLease: ownerLease, runTests: noTests });
      const after = previewEvents();
      expect(mid.length - before).toBe(1);
      expect(after.length - mid.length).toBe(1);
      const first = mid[mid.length - 1];
      const second = after[after.length - 1];
      expect(first[1]).toBe("preview-fixture");
      expect(first[2]).toMatchObject({ problemId: STORY, verdict: "pass" });
      expect(first[2].suppressionReason).toMatch(/^ac_not_covered/);
      expect(second[2]).toEqual({ problemId: STORY, verdict: "pass", suppressionReason: null });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
  it("CLAUDE.md off-rail build sequence names the preview before rks_guardrails_on", () => {
    const md = read("CLAUDE.md");
    const start = md.indexOf("**Off-rail build sequence**");
    const end = md.indexOf("\n## ", start);
    const section = md.slice(start, end < 0 ? md.length : end);
    const previewAt = section.indexOf(TOOL);
    const onAt = section.indexOf("rks_guardrails_on({ projectId, _governorToken: token })");
    expect(start).toBeGreaterThan(-1);
    expect(previewAt).toBeGreaterThan(-1);
    expect(onAt).toBeGreaterThan(previewAt);
  });
  it("runReview tags its events preview true only when the preview flag is set", async () => {
    const { dir, headCommit } = makeFixture();
    const REVIEW_EVENTS = ["review.started", "review.prompt.assembled", "review.complete"];
    try {
      fs.writeFileSync(path.join(dir, "allowed.txt"), "a committed change\n");
      git(dir, "commit", "-q", "-am", "change");
      vi.resetModules();
      vi.doMock("../../packages/mcp-rks/src/llm/clients.mjs", () => ({
        loadEnv: vi.fn(() => ({ anthropicKey: "test-key-not-a-real-credential" })),
        createAnthropicClient: vi.fn(() => ({ stub: true })),
        callAnthropicChat: vi.fn(async () => JSON.stringify({ verdict: "pass", summary: "ok", findings: [] })),
        DEFAULT_LLM_TIMEOUT_MS: 30_000,
      }));
      vi.doMock("../../packages/mcp-rks/src/server/project.mjs", () => ({ loadContext: vi.fn(async () => ({ record: { root: dir } })) }));
      vi.doMock("../../packages/mcp-rks/src/dendron.mjs", () => ({ resolveNotesDir: vi.fn(() => path.join(dir, "notes")), readNote: vi.fn(() => null) }));
      vi.doMock("@routekit/rag", () => ({ runRagQuery: vi.fn(async () => ({ ok: false, matches: [] })) }));
      h.runReview = null; // the real runReview, re-imported with the stubbed reviewer
      // importActual: the real review.mjs, re-evaluated after resetModules, its deps under the doMocks above.
      const fresh = await vi.importActual(REVIEW_PATH);
      const emit = ensureTelemetryStorage(dir).emit;
      const callsFor = async (extra) => {
        const problemId = `backlog.feat.preview-tag-${extra.preview ? "on" : "off"}`;
        await fresh.runReview({ projectId: "preview-fixture", problemId, branch: "main", targetBranch: headCommit, ...extra });
        return emit.mock.calls.filter((c) => REVIEW_EVENTS.includes(c[0]) && c[2]?.problemId === problemId);
      };
      const tagged = await callsFor({ preview: true });
      const untagged = await callsFor({});
      const mismatches = [];
      for (const c of tagged) if (c[2].preview !== true) mismatches.push(`tagged ${c[0]}`);
      for (const c of untagged) if ("preview" in c[2]) mismatches.push(`untagged ${c[0]}`);
      expect(tagged.map((c) => c[0])).toEqual(REVIEW_EVENTS);
      expect(untagged.map((c) => c[0])).toEqual(REVIEW_EVENTS);
      expect(mismatches).toEqual([]);
    } finally {
      vi.doUnmock("../../packages/mcp-rks/src/llm/clients.mjs");
      vi.doUnmock("../../packages/mcp-rks/src/server/project.mjs");
      vi.doUnmock("../../packages/mcp-rks/src/dendron.mjs");
      vi.doUnmock("@routekit/rag");
      vi.resetModules();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
  it("the preview-tagging emitter tags review.failed and the review emit call texts are unchanged", () => {
    expect(count(REVIEW_SRC, "collector.emit('review.complete', projectId, {")).toBe(2);
    expect(count(REVIEW_SRC, "collector.emit('review.failed', projectId, { problemId, error: err.message });")).toBe(1);
    const emit = vi.fn();
    const base = { emit };
    withPreviewTag(base, true).emit("review.failed", "p", { problemId: "s", error: "boom" });
    withPreviewTag(base, false).emit("review.failed", "p", { problemId: "s", error: "boom" });
    expect(emit.mock.calls[0][2]).toEqual({ problemId: "s", error: "boom", preview: true });
    expect(emit.mock.calls[1][2]).toEqual({ problemId: "s", error: "boom" });
    expect(withPreviewTag(base, false)).toBe(base);
  });
  it("the child allow list classifies the tool once between guardrails_on and guardrails_simulate", () => {
    const allow = [...CHILD_RKS_ALLOW_TOOLS];
    const id = "mcp__rks__" + TOOL;
    const at = allow.indexOf(id);
    expect(allow.filter((t) => t === id)).toHaveLength(1);
    expect(allow[at - 1]).toBe("mcp__rks__rks_guardrails_on");
    expect(allow[at + 1]).toBe("mcp__rks__rks_guardrails_simulate");
    expect(Object.keys(CHILD_RKS_PROMPT_TOOLS)).not.toContain(id);
  });
  it("the preview helper is defined before guardrailsOn and the guardrailsOn slice gains nothing", () => {
    const onAt = AUDIT_SRC.indexOf("export async function guardrailsOn(");
    const slice = AUDIT_SRC.slice(onAt);
    const receivers = [...slice.matchAll(/(\w+)\??\.reviewFindings/g)].map((m) => m[1]);
    expect(onAt).toBeGreaterThan(-1);
    expect(AUDIT_SRC.slice(0, onAt)).toMatch(PREVIEW_DEF);
    expect(slice).not.toMatch(PREVIEW_DEF);
    expect(count(slice, "readActiveScope(projectRoot)")).toBe(1);
    expect(count(slice, "readContentOnlyFlag(")).toBe(1);
    // No lower bound on receivers: backlog.feat.ship-review-findings-hardening moves every .reviewFindings
    // read out of this slice, so the list is non-empty before it ships and empty after. Either is a pass.
    expect(receivers.filter((r) => !["response", "gateAlpha", "gateBeta"].includes(r))).toEqual([]);
  });
  it("runObservedTests defaults to the ship report name and honours an explicit reportName", () => {
    const calls = [];
    const runTests = (root, opts) => {
      calls.push(opts);
      return { exitCode: 0, skipped: true, summary: null };
    };
    runObservedTests(ROOT, { testPaths: ["tests/unit/x.test.mjs"], timeout: 1000 }, { runTests });
    runObservedTests(ROOT, { testPaths: ["tests/unit/x.test.mjs"], timeout: 1000, reportName: "offrail-review-preview-test-results.json" }, { runTests });
    expect(calls).toHaveLength(2);
    expect(calls[0].collectTestResults).toEqual({ reportName: "offrail-review-test-results.json" });
    expect(calls[1].collectTestResults).toEqual({ reportName: "offrail-review-preview-test-results.json" });
  });
  it("a preview runs observed tests under the preview report name only", async () => {
    const { dir } = makeOffRailFixture({ testFiles: ["tests/unit/x.test.mjs"] });
    try {
      const seen = [];
      const runTests = (root, opts) => {
        seen.push(opts.collectTestResults?.reportName);
        return { exitCode: 0, passed: true, summary: null, testResults: { available: true, passed: ["t1"], failed: [] } };
      };
      const res = await guardrailsReviewPreview(dir, { projectId: "preview-fixture", token: "tok" }, { checkLease: ownerLease, runTests });
      expect(res.ok).toBe(true);
      expect(seen).toEqual([PREVIEW_TESTS_REPORT_NAME]);
      expect(seen).not.toContain("offrail-review-test-results.json");
      expect(PREVIEW_TESTS_REPORT_NAME).toBe("offrail-review-preview-test-results.json");
      // The observed evidence reached the reviewer stub.
      expect(h.runReview.mock.calls[0][0].testEvidence).toMatchObject({ passed: 1, failed: 0, source: "observed" });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
  it("a failed git add on a listed changed path is change_not_assembled naming the path", async () => {
    expect(await outcomes("add", ["exit"])).toEqual([failed("add", "allowed.txt")]);
  });
  it("a git add timeout or spawn error is change_not_assembled", async () => {
    expect(await outcomes("add", ["timeout", "spawn"])).toEqual([failed("add", "allowed.txt"), failed("add", "allowed.txt")]);
  });
  it("a read-tree failure is change_not_assembled", async () => {
    expect(await outcomes("read-tree")).toEqual(Array(3).fill(failed("read-tree")));
  });
  it("a working-tree diff failure is change_not_assembled", async () => {
    expect(await outcomes("diff")).toEqual(Array(3).fill(failed("diff")));
  });
  it("a changed-file list failure is change_not_assembled", async () => {
    expect(await outcomes("list")).toEqual(Array(3).fill(failed("changed-files")));
  });
  it("a changed-path listing failure is change_not_assembled", async () => {
    expect(await outcomes("status")).toEqual(Array(3).fill(failed("status")));
    expect(await outcomes("committed")).toEqual(Array(3).fill(failed("committed-paths")));
  });
  it("a scoped path or pattern that matches nothing is skipped and other changes are reviewed", async () => {
    await withScoped({ scope: ["missing.txt", "nowhere/*", "allowed.txt"], written: "edited line\n" }, async ({ dir }) => {
      put(dir, "allowed.txt", "edited line\n");
      const { res, seen } = await preview(dir);
      expect(res.ok).toBe(true);
      expect(seen.changedFiles).toEqual(["allowed.txt"]);
      expect(seen.diff).toContain("+edited line");
    });
  });
  it("a deleted scoped file shows in the diff and file list", async () => {
    await withScoped({}, async ({ dir, headCommit }) => {
      fs.rmSync(path.join(dir, "allowed.txt"));
      expect(getWorkingTreeChangedFiles(dir, headCommit, ["allowed.txt"])).toEqual(["allowed.txt"]);
      expect(getWorkingTreeDiff(dir, headCommit, ["allowed.txt"])).toContain("deleted file mode");
    });
  });
  it("a missing, empty or unreadable scope is no_scope and starts no review or tests", async () => {
    const results = [];
    for (const write of [(f) => fs.rmSync(f), (f) => fs.writeFileSync(f, '{"allowedFiles":[]}'), (f) => fs.writeFileSync(f, "{not json")]) {
      results.push(
        await withScoped({}, async ({ dir }) => {
          put(dir, "allowed.txt", "edit\n");
          write(path.join(dir, SESSION_FILES[1]));
          return refusal(await preview(dir));
        }),
      );
    }
    expect(results).toEqual(Array(3).fill(REFUSED("no_scope")));
  });
  it("an unlisted .rks file never appears", async () => {
    const tracked = { "allowed.txt": "base\n", [`${RKS}/prompts/a.md`]: "base\n", [`${RKS}/state/t.json`]: "base\n" };
    await withScoped({ tracked }, async ({ dir }) => {
      put(dir, "allowed.txt", "edit\n");
      put(dir, `${RKS}/prompts/a.md`, "edit\n");
      put(dir, `${RKS}/prompts/new.md`, "new\n");
      put(dir, `${RKS}/state/t.json`, "edit\n");
      put(dir, `${RKS}/state/new.json`, "new\n");
      const { seen } = await preview(dir);
      expect(seen.changedFiles).toEqual(["allowed.txt"]);
      expect(seen.diff).not.toContain(RKS);
    });
  });
  it("a listed .rks source file appears whether tracked or newly created", async () => {
    const a = `${RKS}/prompts/a.md`;
    const b = `${RKS}/prompts/new.md`;
    const seen = [];
    for (const scope of [[a, b], [`${RKS}/prompts/*`]]) {
      seen.push(
        await withScoped({ tracked: { [a]: "base\n" }, scope }, async ({ dir }) => {
          put(dir, a, "tracked edit\n");
          put(dir, b, "brand new\n");
          const p = await preview(dir);
          return { files: p.files, diff: ["tracked edit", "brand new"].map((t) => p.seen.diff.includes(t)) };
        }),
      );
    }
    expect(seen).toEqual(Array(2).fill({ files: [a, b], diff: [true, true] }));
  });
  it("an empty change set is no_changes and starts no gate, review or tests", async () => {
    await withScoped({}, async ({ dir }) => {
      const before = previewEvents().length;
      expect(refusal(await preview(dir))).toEqual(REFUSED("no_changes"));
      expect(previewEvents().length).toBe(before);
    });
  });
  it("success and every failure leave the repo unchanged and remove the temporary index", async () => {
    const results = [];
    for (const step of [null, ...Object.keys(STEPS)]) {
      results.push(
        await withScoped({ tracked: { "allowed.txt": "base\n", "stale.txt": "same\n" } }, async ({ dir }) => {
          put(dir, "allowed.txt", "edit\n");
          // Same bytes, new mtime: a `git status` that takes locks would rewrite the index.
          fs.utimesSync(path.join(dir, "stale.txt"), new Date(1e12), new Date(1e12));
          const read = (rel) => fs.readFileSync(path.join(dir, rel), "hex");
          const snap = () => [read(".git/index"), read(".git/HEAD"), git(dir, "rev-parse", "HEAD").stdout, read("allowed.txt"), read("stale.txt"), fs.readdirSync(dir).join()].join("|");
          const before = snap();
          h.calls.length = 0;
          if (step) failAt(step, "exit");
          const { res } = await preview(dir);
          h.fault = null;
          const dirs = h.calls.map((c) => c.env.GIT_INDEX_FILE).filter(Boolean).map((f) => path.dirname(f));
          return { step, ok: res.ok, same: snap() === before, leftover: dirs.filter((d) => fs.existsSync(d)).length };
        }),
      );
    }
    const clean = { same: true, leftover: 0 };
    expect(results).toEqual([{ step: null, ok: true, ...clean }, ...Object.keys(STEPS).map((step) => ({ step, ok: false, ...clean }))]);
  });
  it("working-tree runReview never passes a failed or empty assembly", async () => {
    await withScoped({}, async ({ dir, headCommit }) => {
      await withRealReview(dir, async (fresh, chat) => {
        const args = { projectId: "p", problemId: STORY, branch: "main", targetBranch: headCommit, workingTree: { allowedFiles: ["allowed.txt"] } };
        const empty = await fresh.runReview(args);
        put(dir, "allowed.txt", "edit\n");
        failAt("add", "exit");
        const broken = await fresh.runReview(args);
        expect(empty).toMatchObject({ ok: false, reason: "no_changes" });
        expect(empty.verdict).toBeUndefined();
        expect(broken.ok).toBe(false);
        expect(broken.error).toContain("boom-from-git");
        expect(broken.verdict).toBeUndefined();
        expect(chat).not.toHaveBeenCalled();
      });
    });
  });
  it("the working-tree helpers throw on a null or empty scope", async () => {
    await withScoped({}, async ({ dir, headCommit }) => {
      put(dir, "allowed.txt", "edit\n");
      expect(() => getWorkingTreeDiff(dir, headCommit, null)).toThrow(/no scope/);
      expect(() => getWorkingTreeDiff(dir, headCommit, [])).toThrow(/no scope/);
      expect(() => getWorkingTreeChangedFiles(dir, headCommit, null)).toThrow(/no scope/);
      expect(() => getWorkingTreeChangedFiles(dir, headCommit, [])).toThrow(/no scope/);
    });
  });
  it("the ownership refusal comes before the scope refusal", async () => {
    await withScoped({}, async ({ dir }) => {
      fs.rmSync(path.join(dir, SESSION_FILES[1]));
      const notOwner = () => ({ status: "held", holderKey: "x", store: "disk", offRail: false });
      expect(refusal(await preview(dir, { checkLease: notOwner }))).toEqual(REFUSED("not_off_rail_owner"));
    });
  });
  it("the preview and the ship scope match the same listed paths", async () => {
    const tracked = { "allowed.txt": "base\n", "src/a/mod.txt": "base\n", "src/a/del.txt": "gone\n", "src/b/old.txt": "a rename keeps this text\n", "other/x.txt": "base\n" };
    const scope = ["allowed.txt", "src/*"];
    await withScoped({ tracked, scope }, async ({ dir }) => {
      put(dir, "allowed.txt", "edit\n");
      put(dir, "src/a/mod.txt", "edit\n");
      put(dir, "src/c/deep/new.txt", "new\n");
      fs.rmSync(path.join(dir, "src/a/del.txt"));
      git(dir, "mv", "src/b/old.txt", "src/b/renamed.txt");
      put(dir, "other/x.txt", "edit\n");
      const { files } = await preview(dir);
      const ship = buildShipScope({ projectRoot: dir, allowedFiles: scope });
      const shipListed = ship.stagePaths.filter((p) => p === "allowed.txt" || p.startsWith("src/")).sort();
      expect(files).toEqual(["allowed.txt", "src/a/del.txt", "src/a/mod.txt", "src/b/old.txt", "src/b/renamed.txt", "src/c/deep/new.txt"]);
      expect([...files].sort()).toEqual(shipListed);
      expect(ship.unstagedPaths).toContain("other/x.txt");
      expect(files).not.toContain("other/x.txt");
    });
  });
  it("a committed deletion of an ignored file still on disk shows as a deletion beside another change", async () => {
    for (const name of ["committedDeletionSame", "committedDeletionDiffers"]) {
      const r = await runCase(name, { withOther: true });
      expect([name, r.ok, r.files]).toEqual([name, true, ["other.txt", "x.log"]]);
      expect(r.diff).toContain("deleted file mode");
      expect(r.diff).toContain("+other edit");
      expect(r.diff).not.toContain(DISK_ONLY);
    }
  });
  it("a committed deletion of an ignored file still on disk is reviewed when it is the only change", async () => {
    for (const name of ["committedDeletionSame", "committedDeletionDiffers"]) {
      const r = await runCase(name);
      expect([name, r.ok, r.files]).toEqual([name, true, ["x.log"]]);
      expect(r.diff).toContain("deleted file mode");
      expect(r.diff).not.toContain(DISK_ONLY);
    }
  });
  it("a file removed from the index in a commit and not ignored shows its new disk content", async () => {
    const r = await runCase("committedDeletionNotIgnored");
    expect([r.ok, r.files]).toEqual([true, ["plain.txt"]]);
    expect(r.diff).toContain(`+${DISK_ONLY}`);
    expect(r.diff).not.toContain("deleted file mode");
  });
  it("a staged deletion of an ignored file still on disk is refused by name", async () => {
    for (const name of ["stagedDeletionSame", "stagedDeletionDiffers"]) {
      const r = await runCase(name, { withOther: true });
      expect([name, r.refusal, r.step, r.path]).toEqual([name, REFUSED("change_not_assembled"), "ignored-deletion", "x.log"]);
    }
  });
  it("a file added in a commit and then deleted does not block another change", async () => {
    for (const name of ["addedThenDeleted", "addedThenGitRm"]) {
      const r = await runCase(name, { withOther: true });
      expect([name, r.ok, r.files]).toEqual([name, true, ["other.txt"]]);
    }
  });
  it("a file staged and then deleted does not block another change and a broken symlink still shows", async () => {
    const gone = await runCase("stagedThenDeleted", { withOther: true });
    expect([gone.status, gone.ok, gone.files]).toEqual(["AD v.txt", true, ["other.txt"]]);
    const link = await runCase("brokenSymlink");
    expect([link.ok, link.files]).toEqual([true, ["link.txt"]]);
    expect(link.diff).toContain("+no-such-target");
  });
  it("a vanished path as the only change is change_not_assembled", async () => {
    for (const name of ["addedThenDeleted", "addedThenGitRm", "stagedThenDeleted"]) {
      const r = await runCase(name);
      expect([name, r.refusal, r.step, r.path]).toEqual([name, REFUSED("change_not_assembled"), "verify", "v.txt"]);
    }
  });
  it("a file replaced by a folder never shows unlisted or ignored files from the folder", async () => {
    const exact = await runCase("folderExact");
    expect([exact.refusal, exact.step, exact.path]).toEqual([REFUSED("change_not_assembled"), "unlisted-file", "f.txt/ign.log, f.txt/new.txt"]);
    const pattern = await runCase("folderPattern");
    expect([pattern.refusal, pattern.step, pattern.path]).toEqual([REFUSED("change_not_assembled"), "unlisted-file", "f.txt/ign.log"]);
    const listed = await runCase("folderAllListed");
    expect([listed.ok, listed.files]).toEqual([true, ["f.txt", "f.txt/new.txt"]]);
    const staged = await runCase("stagedFolderListed");
    expect([staged.ok, staged.files]).toEqual([true, ["f.txt", "f.txt/new.txt"]]);
    const stagedExtra = await runCase("stagedFolderUnlisted");
    expect([stagedExtra.refusal, stagedExtra.step, stagedExtra.path]).toEqual([REFUSED("change_not_assembled"), "unlisted-file", "f.txt/ign.log"]);
  });
  it("a project root that is a repo subfolder is refused after the scope check and before listing", async () => {
    await withScoped({ tracked: { "sub/allowed.txt": "base\n" } }, async ({ dir }) => {
      const sub = path.join(dir, "sub");
      put(sub, SESSION_FILES[0], fs.readFileSync(path.join(dir, SESSION_FILES[0]), "utf8"));
      put(sub, SESSION_FILES[1], fs.readFileSync(path.join(dir, SESSION_FILES[1]), "utf8"));
      put(sub, "allowed.txt", "edit\n");
      h.calls.length = 0;
      const p = await preview(sub);
      const listings = h.calls.filter((c) => STEPS.status(c.args) || STEPS.committed(c.args, c.env));
      expect([refusal(p), p.res.step, listings]).toEqual([REFUSED("change_not_assembled"), "repo-root", []]);
      fs.rmSync(path.join(sub, SESSION_FILES[1]));
      expect(refusal(await preview(sub))).toEqual(REFUSED("no_scope"));
    });
  });
  it("a repo root reached through a symlink is previewed", async () => {
    await withScoped({}, async ({ dir }) => {
      put(dir, "allowed.txt", "edit\n");
      const holder = fs.mkdtempSync(path.join(os.tmpdir(), "review-preview-link-"));
      try {
        fs.symlinkSync(dir, path.join(holder, "repo"), "dir");
        const { res, files } = await preview(path.join(holder, "repo"));
        expect([res.ok, files]).toEqual([true, ["allowed.txt"]]);
      } finally {
        fs.rmSync(holder, { recursive: true, force: true });
      }
    });
  });
  it("a linked git worktree is previewed", async () => {
    await withScoped({ written: "edit in the worktree\n" }, async ({ dir }) => {
      const holder = fs.mkdtempSync(path.join(os.tmpdir(), "review-preview-wt-"));
      const wt = path.join(holder, "wt");
      try {
        expect(git(dir, "worktree", "add", "-q", "--detach", wt).status).toBe(0);
        SESSION_FILES.slice(0, 2).forEach((f) => put(wt, f, fs.readFileSync(path.join(dir, f), "utf8")));
        put(wt, "allowed.txt", "edit in the worktree\n");
        const { res, files, seen } = await preview(wt);
        expect([res.ok, files]).toEqual([true, ["allowed.txt"]]);
        expect(seen.diff).toContain("+edit in the worktree");
      } finally {
        fs.rmSync(holder, { recursive: true, force: true });
      }
    });
  });
  it("a failed top-level check or HEAD restore is change_not_assembled naming the step", async () => {
    for (const [step, file] of [["repo-root", null], ["restore-head", "x.log"]]) {
      for (const kind of Object.keys(FAULTS)) {
        const r = await runCase("committedDeletionDiffers", { withOther: true, fault: [step, kind] });
        expect([kind, r.fired, r.refusal, r.step, r.path, r.error.includes("boom-from-git")]).toEqual([kind, 1, REFUSED("change_not_assembled"), step, file, true]);
      }
    }
    const empty = await runCase("committedDeletionDiffers", { fault: ["repo-root", "empty"] });
    expect([empty.fired, empty.refusal, empty.step]).toEqual([1, REFUSED("change_not_assembled"), "repo-root"]);
  });
  it("a failed base check or an unreadable disk path is change_not_assembled naming the step", async () => {
    for (const kind of Object.keys(FAULTS)) {
      const r = await runCase("addedThenDeleted", { withOther: true, fault: ["base-paths", kind] });
      expect([kind, r.fired, r.refusal, r.step, r.path, r.leftover]).toEqual([kind, 1, REFUSED("change_not_assembled"), "base-paths", "v.txt", 0]);
    }
    await withScoped({}, async ({ dir }) => {
      put(dir, "allowed.txt", "edit\n");
      const before = repoBytes(dir);
      const target = path.join(dir, "allowed.txt");
      const real = fs.lstatSync;
      let fired = 0;
      const spy = vi.spyOn(fs, "lstatSync").mockImplementation((p, ...rest) => {
        if (p !== target) return real(p, ...rest);
        fired += 1;
        throw Object.assign(new Error("EACCES: boom-from-disk"), { code: "EACCES" });
      });
      let p;
      h.calls.length = 0;
      try {
        p = await preview(dir);
      } finally {
        spy.mockRestore();
      }
      const tmp = h.calls.map((c) => c.env.GIT_INDEX_FILE).filter(Boolean).map((f) => path.dirname(f));
      expect([fired, refusal(p), p.res.step, p.res.path]).toEqual([1, REFUSED("change_not_assembled"), "disk-check", "allowed.txt"]);
      expect([tmp.length > 0, tmp.filter((d) => fs.existsSync(d)), repoBytes(dir) === before]).toEqual([true, [], true]);
    });
  });
  it("every new refusal has no verdict and starts no gate, reviewer or tests", async () => {
    const runs = [
      ["stagedDeletionDiffers"],
      ["addedThenGitRm"],
      ["folderExact"],
      ["subfolder"],
      ["committedDeletionDiffers", { fault: ["repo-root", "exit"] }],
      ["committedDeletionDiffers", { fault: ["restore-head", "exit"] }],
    ];
    const steps = [];
    for (const [name, opts] of runs) {
      const r = await runCase(name, opts);
      expect([name, r.refusal]).toEqual([name, REFUSED("change_not_assembled")]);
      expect(h.runReview).not.toHaveBeenCalled();
      steps.push(r.step);
    }
    expect(steps).toEqual(["ignored-deletion", "verify", "unlisted-file", "repo-root", "repo-root", "restore-head"]);
  });
  it("every new case leaves the repo unchanged and removes the temporary index", async () => {
    const results = [];
    const expected = [];
    const runs = [];
    for (const name of Object.keys(CASES)) for (const withOther of [false, true]) runs.push([name, { withOther }]);
    for (const step of Object.keys(NEW_STEPS)) runs.push([step === "base-paths" ? "addedThenDeleted" : "committedDeletionDiffers", { withOther: true, fault: [step, "exit"] }]);
    for (const [name, opts] of runs) {
      const r = await runCase(name, opts);
      results.push({ name, same: r.same, leftover: r.leftover });
      expected.push({ name, same: true, leftover: 0 });
    }
    expect(results).toEqual(expected);
  }, 120_000);
  it("the preview and the ship scope match the same .rks source files", async () => {
    const [a, b, other] = ["a.md", "new.md", "other.md"].map((f) => `${RKS}/prompts/${f}`);
    const scope = [a, b];
    await withScoped({ tracked: { [a]: "base\n", [other]: "base\n" }, scope }, async ({ dir }) => {
      [a, b, other].forEach((f) => put(dir, f, "edit\n"));
      const { files } = await preview(dir);
      const ship = buildShipScope({ projectRoot: dir, allowedFiles: scope });
      // The ship always carries its own session files, so they are not compared.
      const shipRks = ship.stagePaths.filter((p) => p.startsWith(`${RKS}/`) && !SESSION_FILES.includes(p)).sort();
      expect(files).toEqual([a, b]);
      expect(shipRks).toEqual([a, b]);
      expect(ship.unstagedPaths).toContain(other);
    });
  });
  it("a listed file in each .rks runtime folder named in .gitignore is refused", async () => {
    const dirs = read(".gitignore").split(/\r?\n/).map((l) => l.trim()).filter((l) => /^\.rks\/[^/*]+\/$/.test(l));
    expect(dirs.length).toBeGreaterThan(0);
    expect([...dirs].sort()).toEqual(SESSION_DIRS.map((d) => `${RKS}/${d}/`).sort());
    for (const folder of dirs) {
      const file = `${folder}f.json`;
      const r = await withScoped({ scope: ["allowed.txt", file] }, async ({ dir }) => {
        put(dir, "allowed.txt", "edit\n");
        put(dir, file, "{}\n");
        const p = await preview(dir);
        return { ...refusal(p), path: p.res.path };
      });
      expect(r).toEqual({ ...REFUSED("change_not_assembled"), path: file });
    }
  });
  it("a listed runtime file is refused first in every new case", async () => {
    const file = `${RKS}/state/r.json`;
    const untrack = (d) => git(d, "rm", "-q", "--cached", file);
    const kinds = {
      committedDeletion: [true, (d) => { untrack(d); git(d, "commit", "-q", "-m", "session"); }],
      stagedDeletion: [true, untrack],
      stagedThenDeleted: [false, (d) => { put(d, file, "{}\n"); git(d, "add", "-f", file); fs.rmSync(path.join(d, file)); }],
    };
    for (const [kind, [isTracked, change]] of Object.entries(kinds)) {
      const tracked = { "allowed.txt": "base\n", ...(isTracked ? { [file]: "{}\n" } : {}) };
      const r = await withScoped({ tracked, scope: ["allowed.txt", file], ignore: [`${RKS}/state/`] }, async ({ dir }) => {
        put(dir, "allowed.txt", "edit\n");
        change(dir);
        const before = repoBytes(dir);
        const p = await preview(dir);
        return { kind, ...refusal(p), step: p.res.step, path: p.res.path, same: repoBytes(dir) === before };
      });
      expect(r).toEqual({ kind, ...REFUSED("change_not_assembled"), step: "runtime-file", path: file, same: true });
    }
  });
  it("a listed path with special characters is taken literally", async () => {
    const names = ["src/[id].txt", "src/a b.txt", "src/é.txt"];
    const tracked = Object.fromEntries([...names, "src/i.txt"].map((n) => [n, "base\n"]));
    await withScoped({ tracked, scope: names }, async ({ dir }) => {
      Object.keys(tracked).forEach((n) => put(dir, n, `edit ${n}\n`));
      const { files, seen } = await preview(dir);
      expect([...files].sort()).toEqual([...names].sort());
      expect(seen.diff).toContain("edit src/[id].txt");
      expect(seen.diff).not.toContain("src/i.txt");
    });
  });
  it("a listed untracked ignored file is skipped without an error", async () => {
    await withScoped({ scope: ["allowed.txt", "ignored.log"], ignore: ["*.log"] }, async ({ dir }) => {
      put(dir, "allowed.txt", "edit\n");
      put(dir, "ignored.log", "noise\n");
      const { res, files } = await preview(dir);
      expect(res.ok).toBe(true);
      expect(files).toEqual(["allowed.txt"]);
    });
  });
  it("a listed ignore-matching file that is tracked or staged appears", async () => {
    await withScoped({ tracked: { "tracked.log": "base\n" }, scope: ["tracked.log", "staged.log"], ignore: ["*.log"] }, async ({ dir }) => {
      put(dir, "tracked.log", "edit\n");
      put(dir, "staged.log", "staged\n");
      git(dir, "add", "-f", "staged.log");
      const { files, seen } = await preview(dir);
      expect(files).toEqual(["staged.log", "tracked.log"]);
      expect(seen.diff).toContain("+staged");
    });
  });
  it("a listed runtime .rks file the ship would carry is change_not_assembled naming it", async () => {
    const kinds = [...SESSION_FILES, ...SESSION_DIRS.map((d) => `${RKS}/${d}/f.json`)];
    const results = [];
    for (const file of kinds) {
      results.push(
        await withScoped({ scope: ["allowed.txt", file] }, async ({ dir }) => {
          put(dir, "allowed.txt", "edit\n");
          if (!fs.existsSync(path.join(dir, file))) put(dir, file, "{}\n");
          const p = await preview(dir);
          return { ...refusal(p), path: p.res.path };
        }),
      );
    }
    expect(results).toEqual(kinds.map((file) => ({ ...REFUSED("change_not_assembled"), path: file })));
  });
  it("a listed runtime .rks file the ship would not carry is skipped", async () => {
    const same = `${RKS}/state/same.json`;
    const ignored = `${RKS}/runs/ignored.json`;
    await withScoped({ tracked: { "allowed.txt": "base\n", [same]: "{}\n" }, scope: ["allowed.txt", same, ignored], ignore: [`${RKS}/runs/`] }, async ({ dir }) => {
      put(dir, "allowed.txt", "edit\n");
      put(dir, ignored, "{}\n");
      const { res, files, seen } = await preview(dir);
      expect(res.ok).toBe(true);
      expect(files).toEqual(["allowed.txt"]);
      expect(seen.diff).not.toContain(RKS);
    });
  });
  it("every kind of listed change is reviewed or refused and never no_changes", async () => {
    const base = "some text to keep\n";
    const commitEdit = (d) => {
      put(d, "f.txt", "committed\n");
      git(d, "commit", "-q", "-am", "session");
    };
    const kinds = {
      modified: [(d) => put(d, "f.txt", "edit\n"), "f.txt"],
      created: [(d) => put(d, "new.txt", "new\n"), "new.txt"],
      deleted: [(d) => fs.rmSync(path.join(d, "f.txt")), "f.txt"],
      renamed: [(d) => git(d, "mv", "f.txt", "new.txt"), "new.txt"],
      stagedIgnored: [(d) => { put(d, "x.log", "x\n"); git(d, "add", "-f", "x.log"); }, "x.log"],
      committed: [commitEdit, "f.txt"],
      undone: [(d) => { commitEdit(d); put(d, "f.txt", base); }, "f.txt"],
      removedFromIndexOnly: [(d) => git(d, "rm", "-q", "--cached", "f.txt"), "f.txt"],
    };
    const results = {};
    for (const [kind, [change, file]] of Object.entries(kinds)) {
      results[kind] = await withScoped({ tracked: { "f.txt": base }, scope: ["f.txt", "new.txt", "x.log"], ignore: ["*.log"] }, async ({ dir }) => {
        change(dir);
        const { res, files } = await preview(dir);
        return res.ok ? files.includes(file) : res.reason;
      });
    }
    const refused = "change_not_assembled";
    expect(results).toEqual({ modified: true, created: true, deleted: true, renamed: true, stagedIgnored: true, committed: true, undone: refused, removedFromIndexOnly: refused });
  });
  it("a listed path that nets to no change does not block other changes, but a hidden staged deletion does", async () => {
    const setup = { tracked: { "a.txt": "base\n", "b.txt": "base\n" }, scope: ["a.txt", "b.txt"] };
    const undone = await withScoped(setup, async ({ dir }) => {
      put(dir, "a.txt", "committed\n");
      git(dir, "commit", "-q", "-am", "session");
      put(dir, "a.txt", "base\n");
      put(dir, "b.txt", "edit\n");
      return (await preview(dir)).files;
    });
    const hidden = await withScoped(setup, async ({ dir }) => {
      git(dir, "rm", "-q", "--cached", "a.txt");
      put(dir, "b.txt", "edit\n");
      const p = await preview(dir);
      return { ...refusal(p), path: p.res.path };
    });
    expect(undone).toEqual(["b.txt"]);
    expect(hidden).toEqual({ ...REFUSED("change_not_assembled"), path: "a.txt" });
  });
  it("the refused runtime files are the session files guardrails-audit writes", () => {
    const LEAF_SRC = read("packages/mcp-rks/src/shared/offrail-halt-record.mjs");
    expect(AUDIT_SRC).toMatch(/^const SESSION_LOG = OFFRAIL_SESSION_LOG_REL;$/m);
    const leafLog = [...LEAF_SRC.matchAll(/^export const OFFRAIL_SESSION_LOG_REL = "([^"]+)";$/gm)].map((m) => m[1]);
    expect(leafLog).toHaveLength(1);
    const constants = [...leafLog, ...[...AUDIT_SRC.matchAll(/^const (?:SCOPE_FILE|GUARD_STATE_FILE) = "([^"]+)"/gm)].map((m) => m[1])];
    const block = REVIEW_SRC.slice(REVIEW_SRC.indexOf("const RKS_RUNTIME_FILES"), REVIEW_SRC.indexOf("const RKS_RUNTIME_DIRS"));
    expect([...block.matchAll(/'([^']+)'/g)].map((m) => m[1]).sort()).toEqual([...constants].sort());
    expect([...constants].sort()).toEqual([...SESSION_FILES].sort());
  });
  it("the reviewer receives the change built before the gate", async () => {
    await withScoped({ written: "reviewed line\n" }, async ({ dir, headCommit }) => {
      put(dir, "allowed.txt", "reviewed line\n");
      const { seen, started } = await preview(dir);
      expect(started).toBe(1); // the stubbed gate, once
      expect(seen).toEqual({ diff: getWorkingTreeDiff(dir, headCommit, ["allowed.txt"]), changedFiles: ["allowed.txt"] });
      await guardrailsReviewPreview(dir, { projectId: "preview-fixture", token: "tok" }, { checkLease: ownerLease, runTests: noTests });
      expect(h.runReview).toHaveBeenCalledTimes(1);
      expect(h.runReview.mock.calls[0][0].workingTree).toEqual({ allowedFiles: ["allowed.txt"], ...seen });
    });
  });
  it("runReview uses the prebuilt change and does not assemble again", async () => {
    await withScoped({ testFiles: ["tests/unit/x.test.mjs"], written: "built before the tests\n" }, async ({ dir }) => {
      put(dir, "allowed.txt", "built before the tests\n");
      await withRealReview(dir, async (fresh, chat) => {
        h.runReview = fresh.runReview;
        const runTests = vi.fn(() => {
          put(dir, "allowed.txt", "edited by the test run\n");
          return { exitCode: 0, passed: true, summary: null, testResults: { available: true, passed: ["t1"], failed: [] } };
        });
        h.calls.length = 0;
        const res = await guardrailsReviewPreview(dir, { projectId: "preview-fixture", token: "tok" }, { checkLease: ownerLease, runTests });
        const prompt = JSON.stringify(chat.mock.calls);
        expect(res.ok).toBe(true);
        expect(runTests).toHaveBeenCalledTimes(1);
        expect(prompt).toContain("built before the tests");
        expect(prompt).not.toContain("edited by the test run");
        // backlog.fix.review-preview-reviews-changed-story-note: the preview assembles twice (the scoped change and
        // the reviewer change with the story note); runReview assembles nothing more.
        expect(h.calls.filter((c) => c.args.includes("read-tree"))).toHaveLength(2);
      });
    });
  });
  it("AC1 a changed story note reaches the reviewer beside the listed file", async () => {
    await withScoped({}, async ({ dir }) => {
      put(dir, "allowed.txt", "edit\n");
      const noteRel = `notes/${STORY}.md`;
      fs.appendFileSync(path.join(dir, noteRel), "\n## Corpus measurement\n\nfigure written by the builder\n");
      const { files, seen } = await preview(dir);
      expect(files).toEqual(["allowed.txt", noteRel]);
      expect(seen.diff).toContain("+figure written by the builder");
    });
  });
  it("AC2 an unchanged story note leaves the reviewer change to the listed files", async () => {
    await withScoped({}, async ({ dir, headCommit }) => {
      put(dir, "allowed.txt", "edit\n");
      const { files, seen } = await preview(dir);
      expect(files).toEqual(["allowed.txt"]);
      expect(seen.diff).toBe(getWorkingTreeDiff(dir, headCommit, ["allowed.txt"]));
    });
  });
  it("AC3 a session whose only change is the story note is no_changes and calls no gate", async () => {
    await withScoped({}, async ({ dir }) => {
      fs.appendFileSync(path.join(dir, `notes/${STORY}.md`), "\nnote-only edit\n");
      const p = await preview(dir);
      expect(refusal(p)).toEqual(REFUSED("no_changes"));
    });
  });
  it("checkLease reports offRail on both held paths and leaves the none and lost shapes unchanged", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "review-preview-lease-"));
    const savedRun = process.env.RKS_DISPATCH_RUN_ID;
    delete process.env.RKS_DISPATCH_RUN_ID;
    try {
      vi.resetModules();
      const lease = await import(LEASE_PATH);
      const acquired = lease.acquireLease({ projectRoot: dir, projectId: "p", flowType: "story", problemId: "backlog.feat.x", token: "tok-a", runId: null });
      expect(acquired.ok).toBe(true);
      expect(lease.checkLease({ projectRoot: dir, token: "tok-a" })).toMatchObject({ status: "held", offRail: false });
      expect(lease.convertToOffRail({ projectRoot: dir, projectId: "p", token: "tok-a", problemId: "backlog.feat.x" }).converted).toBe(true);
      // Off-rail evidence: guardrails are off (hooks in hooks.bak), so the holder is not read as an orphan.
      fs.mkdirSync(path.join(dir, ".routekit", "hooks.bak"), { recursive: true });
      expect(lease.checkLease({ projectRoot: dir, token: "tok-a" })).toMatchObject({ status: "held", offRail: true });
      vi.resetModules();
      const fresh = await import(LEASE_PATH);
      expect(fresh.checkLease({ projectRoot: dir, token: "tok-a" })).toMatchObject({ status: "held", offRail: true, holderKey: acquired.holderKey });
      const none = fresh.checkLease({ projectRoot: dir, token: "tok-never" });
      expect(none.status).toBe("none");
      expect(Object.keys(none).sort()).toEqual(["holderKey", "status", "store"]);
      expect(fs.readFileSync(LEASE_PATH, "utf8")).toContain('return { status: "lost", holderKey: entry.holderKey, store };');
    } finally {
      if (savedRun !== undefined) process.env.RKS_DISPATCH_RUN_ID = savedRun;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
