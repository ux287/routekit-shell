/**
 * backlog.fix.stash-ref-read-error-not-absent: the refs/stash read distinguishes an ABSENT ref
 * (git rev-parse -q --verify refs/stash exits 1 with empty output) from a FAILED read, in both
 * readers: readStashRef (server/git/git-core.mjs, behind rks_stash save) and readStashSha
 * (exec/backup.mjs, behind createBackup), and the consumers of a failed read: restoreBackup,
 * dropBackupStash and rks_exec (status backup_stash_unreadable).
 *
 * Real temp git fixtures (tests/helpers/tmp.mjs makeTempDir). "child_process" is an importOriginal
 * pass-through that, for the fixture root only and only while fault.root is set, answers the Nth
 * refs/stash read with an injected failure, and counts every git stash push / apply / drop spawned
 * for that root. Read 1 is the before-read, read 2 the after-read. The rks_exec harness follows
 * tests/integration/exec-commit-failed-not-pending-ship.test.mjs (loadContext, embedScopedFiles and
 * guardrailsOff/On mocked). exec/backup.mjs is a pass-through that counts the plan-step write-record
 * hooks (recordPlanPreImage / recordPlanPostWrite), so "no plan step applied" is observed, not
 * inferred from a file's absence after rollback; a no-fault positive control proves the hooks fire.
 * The same pass-through counts rollback's working-tree cleanup spawns (git clean -fd, git checkout -- .)
 * for the fixture root, so "no clean on stage before" is observed; the stage-after exec test is its
 * positive control. Every fixture spawn carries timeout: GIT_TIMEOUT.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { makeTempDir } from "../helpers/tmp.mjs";

const fault = vi.hoisted(() => ({ root: null, failOn: [], mode: "status128", reads: 0, pushes: 0, applies: 0, drops: 0, cleans: 0, dotCheckouts: 0 }));
const h = vi.hoisted(() => ({ root: null }));
const stepHooks = vi.hoisted(() => ({ preImages: 0, postWrites: 0 }));

vi.mock("child_process", async (importOriginal) => {
  const actual = await importOriginal();
  const { realpathSync } = await import("node:fs");
  const real = (p) => { try { return realpathSync(p); } catch { return p; } };
  const forRoot = (opts) => Boolean(fault.root && opts?.cwd && real(opts.cwd) === real(fault.root));
  const INJECTED = "fatal: injected refs/stash read failure";
  return {
    ...actual,
    spawnSync: (cmd, args, opts) => {
      if (cmd === "git" && Array.isArray(args) && forRoot(opts)) {
        if (args.includes("stash") && args.includes("push")) fault.pushes += 1;
        if (args.includes("stash") && args.includes("apply")) fault.applies += 1;
        if (args.includes("stash") && args.includes("drop")) fault.drops += 1;
        if (args.includes("clean") && args.includes("-fd")) fault.cleans += 1;
        if (args.includes("checkout") && args.includes("--") && args.includes(".")) fault.dotCheckouts += 1;
        if (args.includes("rev-parse") && args.includes("refs/stash")) {
          fault.reads += 1;
          if (fault.failOn.includes(fault.reads)) {
            if (fault.mode === "spawnError") {
              return { pid: 0, status: null, signal: null, stdout: null, stderr: null, output: null, error: new Error("spawnSync git ENOENT (injected)") };
            }
            if (fault.mode === "status0Empty") {
              return { pid: 0, status: 0, signal: null, stdout: "", stderr: "", output: [null, "", ""] };
            }
            const status = fault.mode === "status1WithStderr" ? 1 : 128;
            return { pid: 0, status, signal: null, stdout: "", stderr: INJECTED, output: [null, "", INJECTED] };
          }
        }
      }
      return actual.spawnSync(cmd, args, opts);
    },
  };
});
vi.mock("../../packages/mcp-rks/src/server/project.mjs", async (importOriginal) => ({
  ...(await importOriginal()),
  loadContext: vi.fn(async (projectId) => ({ record: { id: projectId, root: h.root }, projectJson: { baseBranch: "staging" } })),
}));
// Collaborator stub: exec's post-commit auto-embed would load an embedding model; it is not under test.
vi.mock("@routekit/rag", async (importOriginal) => ({
  ...(await importOriginal()),
  embedScopedFiles: vi.fn(async () => ({ ok: true, filesEmbedded: 0 })),
}));
vi.mock("../../packages/mcp-rks/src/server/guardrails-audit.mjs", async (importOriginal) => ({
  ...(await importOriginal()),
  guardrailsOff: vi.fn(async () => ({ ok: true })),
  guardrailsOn: vi.fn(async () => ({ ok: true })),
}));
vi.mock("../../packages/mcp-rks/src/exec/backup.mjs", async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    recordPlanPreImage: (...args) => { stepHooks.preImages += 1; return actual.recordPlanPreImage(...args); },
    recordPlanPostWrite: (...args) => { stepHooks.postWrites += 1; return actual.recordPlanPostWrite(...args); },
  };
});

const { runGitStash } = await import("../../packages/mcp-rks/src/server/git/git-core.mjs");
const { createBackup, restoreBackup, dropBackupStash } = await import("../../packages/mcp-rks/src/exec/backup.mjs");
const { runExecTool } = await import("../../packages/mcp-rks/src/server/exec.mjs");

const GIT_TIMEOUT = 15_000;
const ORIGINAL = "// original\n";
const DIRTY = "// dirty work\n";
const STORY = "backlog.fix.stash-ref-read-fixture";
const APPLIED = "applied.txt";
const APPLIED_CONTENT = "applied by the plan\n";

function git(dir, args) {
  const r = spawnSync("git", args, { cwd: dir, encoding: "utf8", timeout: GIT_TIMEOUT });
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
  return r.stdout;
}

const dirs = [];
function newDir(tag) {
  const dir = fs.realpathSync(makeTempDir(`stash-ref-read-${tag}`));
  dirs.push(dir);
  return dir;
}
function initRepo(dir) {
  git(dir, ["init", "-q", "-b", "staging"]);
  git(dir, ["config", "user.email", "stash-ref@example.com"]);
  git(dir, ["config", "user.name", "Stash Ref"]);
  git(dir, ["config", "commit.gpgsign", "false"]);
  git(dir, ["config", "core.hooksPath", ".git/hooks"]);
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "-m", "init"]);
}
function fixture() {
  const dir = newDir("unit");
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.writeFileSync(path.join(dir, "src", "app.mjs"), ORIGINAL);
  initRepo(dir);
  return dir;
}
/** A temp project on staging with the story note at phase executing and an untracked .dendron.port
 * (a runtime artifact the dirty-tree gate admits), so the exec backup push stashes an entry. */
function makeExecRepo(tag) {
  const root = newDir(`exec-${tag}`);
  fs.writeFileSync(path.join(root, ".gitignore"), ".rks/*\n!.rks/plans/\n");
  fs.writeFileSync(path.join(root, "README.md"), "fixture\n");
  fs.mkdirSync(path.join(root, "notes"), { recursive: true });
  // backlog.feat.guard-change-refused-before-build (AC4): a target that is not a guard.
  fs.writeFileSync(path.join(root, "notes", `${STORY}.md`), `---\nid: "${STORY}"\ntitle: "fixture"\nphase: "executing"\ntargetFiles:\n  - path: "src/fixture.js"\n    op: "edit"\n---\n\nbody\n`);
  initRepo(root);
  fs.writeFileSync(path.join(root, ".dendron.port"), "3005\n");
  h.root = root;
  return root;
}
function writePlan(root, label) {
  const runDir = path.join(root, ".rks", "runs", `2026-12-12T00-00-00-000Z_${label}`);
  fs.mkdirSync(runDir, { recursive: true });
  const steps = [{ action: "create_file", path: APPLIED, content: APPLIED_CONTENT, title: "create applied file" }];
  fs.writeFileSync(path.join(runDir, "plan.json"), JSON.stringify({ slug: label, status: "executable", steps, problemId: STORY }, null, 2));
  fs.writeFileSync(path.join(runDir, "run.json"), JSON.stringify({ projectId: "stash-ref-read", timestamps: {}, telemetry: { outcome: "planned" } }));
  return label;
}
const exec = (label) => runExecTool({ projectId: "stash-ref-read", label, skipTests: true });
const stashShas = (dir) => git(dir, ["stash", "list", "--format=%H"]).split("\n").map((l) => l.trim()).filter(Boolean);
const makeDirty = (dir) => fs.writeFileSync(path.join(dir, "src", "app.mjs"), DIRTY);
const readApp = (dir) => fs.readFileSync(path.join(dir, "src", "app.mjs"), "utf8");
function arm(dir, failOn, mode = "status128") {
  fault.root = dir;
  fault.failOn = failOn;
  fault.mode = mode;
}

let errSpy;
let warnSpy;
const errLines = () => errSpy.mock.calls.map((c) => c.map(String).join(" "));

beforeEach(() => {
  h.root = null;
  fault.root = null;
  fault.failOn = [];
  fault.mode = "status128";
  fault.reads = 0;
  fault.pushes = 0;
  fault.applies = 0;
  fault.drops = 0;
  fault.cleans = 0;
  fault.dotCheckouts = 0;
  stepHooks.preImages = 0;
  stepHooks.postWrites = 0;
  errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  fault.root = null;
  fault.failOn = [];
  errSpy?.mockRestore();
  warnSpy?.mockRestore();
  for (const d of dirs.splice(0)) {
    try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* best effort */ }
  }
});

describe("rks_stash save: a failed refs/stash read is not an absent ref (readStashRef)", () => {
  it("before-read exits 128: runs no git stash push and returns ok false with reason stash_ref_unreadable", async () => {
    const dir = fixture();
    makeDirty(dir);
    const base = stashShas(dir);
    arm(dir, [1]);
    const res = await runGitStash({ projectRoot: dir, action: "save", message: "before-128" });
    expect(fault.reads).toBeGreaterThanOrEqual(1);
    expect(fault.pushes).toBe(0);
    expect(res.ok).toBe(false);
    expect(res.reason).toBe("stash_ref_unreadable");
    expect(res.stashCreated).toBe(false);
    expect(res.stashSha).toBeNull();
    expect(String(res.error)).toContain("nothing was stashed");
    expect(JSON.stringify(res)).toContain("injected");
    expect(stashShas(dir)).toEqual(base);
    expect(readApp(dir)).toBe(DIRTY);
  });

  it("before-read spawn error: runs no git stash push and returns ok false with reason stash_ref_unreadable", async () => {
    const dir = fixture();
    makeDirty(dir);
    const base = stashShas(dir);
    arm(dir, [1], "spawnError");
    const res = await runGitStash({ projectRoot: dir, action: "save", message: "before-spawn" });
    expect(fault.reads).toBeGreaterThanOrEqual(1);
    expect(fault.pushes).toBe(0);
    expect(res.ok).toBe(false);
    expect(res.reason).toBe("stash_ref_unreadable");
    expect(stashShas(dir)).toEqual(base);
    expect(readApp(dir)).toBe(DIRTY);
  });

  it("before-read exits 1 WITH stderr output: treated as a failed read, not as no stash", async () => {
    const dir = fixture();
    makeDirty(dir);
    arm(dir, [1], "status1WithStderr");
    const res = await runGitStash({ projectRoot: dir, action: "save", message: "before-1-stderr" });
    expect(fault.reads).toBeGreaterThanOrEqual(1);
    expect(fault.pushes).toBe(0);
    expect(res.ok).toBe(false);
    expect(res.reason).toBe("stash_ref_unreadable");
    expect(readApp(dir)).toBe(DIRTY);
  });

  it("before-read exits 0 with empty stdout: treated as a failed read, not as no stash", async () => {
    const dir = fixture();
    makeDirty(dir);
    const base = stashShas(dir);
    arm(dir, [1], "status0Empty");
    const res = await runGitStash({ projectRoot: dir, action: "save", message: "before-0-empty" });
    expect(fault.reads).toBeGreaterThanOrEqual(1);
    expect(fault.pushes).toBe(0);
    expect(res.ok).toBe(false);
    expect(res.reason).toBe("stash_ref_unreadable");
    expect(stashShas(dir)).toEqual(base);
    expect(readApp(dir)).toBe(DIRTY);
  });

  it("after-read fails once the push created an entry: ok false, stash_ref_unreadable, stashCreated null, push output, error names git stash list", async () => {
    const dir = fixture();
    makeDirty(dir);
    const base = stashShas(dir);
    arm(dir, [2]);
    const res = await runGitStash({ projectRoot: dir, action: "save", message: "after-128" });
    expect(fault.reads).toBeGreaterThanOrEqual(2);
    expect(fault.pushes).toBe(1);
    expect(res.ok).toBe(false);
    expect(res.reason).toBe("stash_ref_unreadable");
    expect(res.stashCreated).toBeNull();
    expect(typeof res.message).toBe("string");
    expect(res.message.length).toBeGreaterThan(0);
    expect(String(res.error)).toContain("git stash list");
    // The entry really exists: this is why stashCreated must be null (unknown), never false.
    expect(stashShas(dir).length).toBe(base.length + 1);
  });

  it("no stash ref and a dirty tree: ok true, stashCreated true and the SHA of the new top entry", async () => {
    const dir = fixture();
    makeDirty(dir);
    expect(stashShas(dir)).toEqual([]);
    const res = await runGitStash({ projectRoot: dir, action: "save", message: "created" });
    expect(res.ok).toBe(true);
    expect(res.stashCreated).toBe(true);
    expect(res.stashSha).toBe(stashShas(dir)[0]);
    expect(readApp(dir)).toBe(ORIGINAL);
  });

  it("no stash ref and nothing to stash: ok true, stashCreated false, stashSha null (absent ref read as null)", async () => {
    const dir = fixture();
    expect(stashShas(dir)).toEqual([]);
    const res = await runGitStash({ projectRoot: dir, action: "save", message: "nothing" });
    expect(res.ok).toBe(true);
    expect(res.stashCreated).toBe(false);
    expect(res.stashSha).toBeNull();
    expect(stashShas(dir)).toEqual([]);
  });
});

describe("createBackup: a failed refs/stash read is reported, never stashCreated false on a successful backup (readStashSha)", () => {
  it("after-read spawn error (res.error): success false, stashCreated null, stashRefReadError stage after, read error carried", () => {
    const dir = fixture();
    makeDirty(dir);
    const base = stashShas(dir);
    arm(dir, [2], "spawnError");
    const meta = createBackup(dir);
    fault.root = null;
    expect(fault.reads).toBeGreaterThanOrEqual(2);
    expect(fault.pushes).toBe(1);
    expect(meta.type).toBe("git-stash");
    expect(meta.success).toBe(false);
    expect(meta.stashCreated).toBeNull();
    expect(meta.stashSha).toBeNull();
    expect(meta.stashRefReadError?.stage).toBe("after");
    expect(JSON.stringify(meta)).toContain("injected");
    // The push ran and created the backup entry; only its ref read failed.
    expect(stashShas(dir).length).toBe(base.length + 1);
  });

  it("before-read exits 128: no push, success false, stashCreated false, stashRefReadError stage before, read error carried", () => {
    const dir = fixture();
    makeDirty(dir);
    const base = stashShas(dir);
    arm(dir, [1]);
    const meta = createBackup(dir);
    fault.root = null;
    expect(fault.reads).toBeGreaterThanOrEqual(1);
    expect(fault.pushes).toBe(0);
    expect(meta.type).toBe("git-stash");
    expect(meta.success).toBe(false);
    expect(meta.stashCreated).toBe(false);
    expect(meta.stashSha).toBeNull();
    expect(meta.stashRefReadError?.stage).toBe("before");
    expect(JSON.stringify(meta)).toContain("injected");
    expect(stashShas(dir)).toEqual(base);
    expect(readApp(dir)).toBe(DIRTY);
  });

  it("before-read exits 1 WITH stderr output: reported as a failed read, not as no stash", () => {
    const dir = fixture();
    makeDirty(dir);
    arm(dir, [1], "status1WithStderr");
    const meta = createBackup(dir);
    fault.root = null;
    expect(fault.reads).toBeGreaterThanOrEqual(1);
    expect(fault.pushes).toBe(0);
    expect(meta.success).toBe(false);
    expect(meta.stashCreated).toBe(false);
    expect(meta.stashRefReadError?.stage).toBe("before");
    expect(JSON.stringify(meta)).toContain("injected");
  });

  it("before-read exits 0 with empty stdout: reported as a failed read, no push", () => {
    const dir = fixture();
    makeDirty(dir);
    arm(dir, [1], "status0Empty");
    const meta = createBackup(dir);
    fault.root = null;
    expect(fault.reads).toBeGreaterThanOrEqual(1);
    expect(fault.pushes).toBe(0);
    expect(meta.success).toBe(false);
    expect(meta.stashCreated).toBe(false);
    expect(meta.stashRefReadError?.stage).toBe("before");
    expect(readApp(dir)).toBe(DIRTY);
  });
});

describe("restoreBackup and dropBackupStash: stashCreated null is unknown, not false", () => {
  it("restoreBackup with stashCreated null: restored false, no nothingToRestore, error names the read failure and git stash list, no git stash apply", () => {
    const dir = fixture();
    fault.root = dir;
    const res = restoreBackup(dir, {
      type: "git-stash",
      success: false,
      stashCreated: null,
      stashSha: null,
      stashRefReadError: { stage: "after", error: "fatal: injected refs/stash read failure" },
    });
    fault.root = null;
    expect(res.restored).toBe(false);
    expect(res.nothingToRestore).not.toBe(true);
    expect(String(res.error)).toContain("git stash list");
    expect(String(res.error)).toContain("a backup stash may exist");
    expect(String(res.error)).toContain("injected refs/stash read failure");
    expect(fault.applies).toBe(0);
  });

  it("restoreBackup with stashCreated false: nothingToRestore true (unchanged)", () => {
    const dir = fixture();
    const res = restoreBackup(dir, { type: "git-stash", stashCreated: false, stashSha: null });
    expect(res.restored).toBe(false);
    expect(res.nothingToRestore).toBe(true);
  });

  it("dropBackupStash with stashCreated null: drops nothing, reason stash-created-unknown, no git stash drop, even when stashSha names an existing entry", () => {
    const dir = fixture();
    makeDirty(dir);
    git(dir, ["stash", "push", "-u", "-m", "foreign"]);
    const before = stashShas(dir);
    expect(before).toHaveLength(1);
    fault.root = dir;
    const res = dropBackupStash(dir, { type: "git-stash", stashCreated: null, stashSha: before[0] });
    fault.root = null;
    expect(res.dropped).toBe(false);
    expect(res.reason).toBe("stash-created-unknown");
    expect(fault.drops).toBe(0);
    expect(stashShas(dir)).toEqual(before);
  });

  it("dropBackupStash with stashCreated false: drops nothing, reason no-stash-created", () => {
    const dir = fixture();
    const res = dropBackupStash(dir, { type: "git-stash", stashCreated: false, stashSha: null });
    expect(res.dropped).toBe(false);
    expect(res.reason).toBe("no-stash-created");
  });
});

describe("rks_exec: a backup whose refs/stash read failed stops exec before any plan step (backup_stash_unreadable)", () => {
  it("after-read fails once the backup push created an entry: no step applied, status backup_stash_unreadable, rolledBack false, the backup stash is still in git stash list", async () => {
    const root = makeExecRepo("after");
    const label = writePlan(root, "after");
    const base = stashShas(root);
    arm(root, [2]);
    let result;
    try {
      result = await exec(label);
    } finally {
      fault.root = null;
    }
    expect(result.ok, JSON.stringify(result)).toBe(false);
    expect(result.status).toBe("backup_stash_unreadable");
    expect(result.error).toBe("exec.backup_stash_unreadable");
    expect(result.rolledBack).toBe(false);
    expect(result.stashRefReadError?.stage).toBe("after");
    expect(String(result.message)).toContain("git stash list");
    expect(String(result.message)).toContain("may exist");
    expect(String(result.recovery)).toContain("git stash list");
    // Stage after: the push stashed the tree, so the working-tree cleanup runs (positive control for the stage-before zero).
    expect(fault.cleans).toBeGreaterThan(0);
    expect(fault.reads).toBeGreaterThanOrEqual(2);
    expect(stepHooks.preImages).toBe(0);
    expect(stepHooks.postWrites).toBe(0);
    expect(fs.existsSync(path.join(root, APPLIED))).toBe(false);
    // The backup push really created an entry and nothing dropped it: the stashed work is recoverable.
    expect(stashShas(root).length).toBe(base.length + 1);
    expect(errLines().some((l) => l.includes("(nothing to stash)"))).toBe(false);
  }, 120_000);

  it("before-read fails: no step applied, status backup_stash_unreadable, rolledBack false, stash list unchanged, working tree not cleaned", async () => {
    const root = makeExecRepo("before");
    const label = writePlan(root, "before");
    const base = stashShas(root);
    arm(root, [1]);
    let result;
    try {
      result = await exec(label);
    } finally {
      fault.root = null;
    }
    expect(result.ok, JSON.stringify(result)).toBe(false);
    expect(result.status).toBe("backup_stash_unreadable");
    expect(result.error).toBe("exec.backup_stash_unreadable");
    expect(result.rolledBack).toBe(false);
    expect(result.stashRefReadError?.stage).toBe("before");
    expect(String(result.message)).toContain("git stash list");
    expect(String(result.message)).toContain("nothing was stashed");
    expect(String(result.message)).not.toContain("may exist");
    expect(String(result.recovery)).toContain("Working-tree cleanup was skipped");
    expect(String(result.recovery)).not.toContain("Recover your pre-run work");
    // No backup was taken, so rollback must not clean the tree: the runtime artifact survives.
    expect(fault.cleans).toBe(0);
    expect(fault.dotCheckouts).toBe(0);
    expect(fs.readFileSync(path.join(root, ".dendron.port"), "utf8")).toBe("3005\n");
    expect(stepHooks.preImages).toBe(0);
    expect(stepHooks.postWrites).toBe(0);
    expect(fs.existsSync(path.join(root, APPLIED))).toBe(false);
    expect(stashShas(root)).toEqual(base);
    expect(errLines().some((l) => l.includes("(nothing to stash)"))).toBe(false);
  }, 120_000);

  it("positive control: with no fault armed the same fixture reaches the plan step and the step hooks observe it", async () => {
    const root = makeExecRepo("control");
    const label = writePlan(root, "control");
    const result = await exec(label);
    expect(result.status, JSON.stringify(result)).not.toBe("backup_stash_unreadable");
    expect(stepHooks.preImages + stepHooks.postWrites).toBeGreaterThan(0);
  }, 120_000);
});
