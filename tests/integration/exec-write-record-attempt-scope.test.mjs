/**
 * backlog.fix.exec-write-record-attempt-scope
 *
 * The plan write record (apply/write-record.json + apply/pre-images) is scoped to ONE exec
 * attempt: beginWriteRecordAttempt rotates the previous attempt aside (never deletes), entries
 * carry attemptId, and revertPlanWrites never touches another attempt's entry. The exec_threw
 * path carries the rollback outcome on the thrown error, and two messages follow the derived
 * rolledBack flag.
 *
 * Real modules: exec.mjs, fix-planner.mjs, test-runner.mjs, backup.mjs. Real git in a temp repo
 * (tests/helpers/tmp.mjs). loadContext (server/project.mjs) is mocked so projects/index.jsonl is
 * never touched; embedScopedFiles and guardrailsOff/On are stubbed (collaborators, not under test).
 * rollback is WRAPPED in a delegating vi.fn: every call reaches the real function unless a test
 * queues a one-off implementation.
 *
 * testRequirement -> test: each `it` title starts with the [WRn] tag it covers.
 * [process] Every spawnSync in this file, and in the fixture scripts it writes, passes timeout: GIT_TIMEOUT.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { makeTempDir } from "../helpers/tmp.mjs";
import { parseFrontmatter } from "../../packages/mcp-rks/src/shared/frontmatter.mjs";
import { noteSubjectDigest } from "../../packages/mcp-rks/src/workflow/arch-verdict.mjs";
import { analyzeTestContent } from "../../packages/mcp-rks/src/server/test-static-analysis.mjs";

const GIT_TIMEOUT = 15_000;
const h = vi.hoisted(() => ({ root: null, rollbacks: [] }));

vi.mock("../../packages/mcp-rks/src/server/project.mjs", async (importOriginal) => ({
  ...(await importOriginal()),
  loadContext: vi.fn(async (projectId) => ({ record: { id: projectId, root: h.root }, projectJson: { baseBranch: "staging" } })),
}));
vi.mock("@routekit/rag", async (importOriginal) => ({
  ...(await importOriginal()),
  embedScopedFiles: vi.fn(async () => ({ ok: true, filesEmbedded: 0 })),
}));
vi.mock("../../packages/mcp-rks/src/server/guardrails-audit.mjs", async (importOriginal) => ({
  ...(await importOriginal()),
  guardrailsOff: vi.fn(async () => ({ ok: true })),
  guardrailsOn: vi.fn(async () => ({ ok: true })),
}));
vi.mock("../../packages/mcp-rks/src/server/test-runner.mjs", async (importOriginal) => {
  const orig = await importOriginal();
  return {
    ...orig,
    rollback: vi.fn(async (projectRoot, opts) => {
      const ret = await orig.rollback(projectRoot, opts);
      h.rollbacks.push({ opts, ret });
      return ret;
    }),
  };
});

const { runApplyTool, runExecTool, recoverExecFailure } = await import("../../packages/mcp-rks/src/server/exec.mjs");
const { applyFixPlan } = await import("../../packages/mcp-rks/src/server/fix-planner.mjs");
const { rollback, deriveRolledBack, rollbackRecoveryGuidance } = await import("../../packages/mcp-rks/src/server/test-runner.mjs");
const {
  beginWriteRecordAttempt,
  recordPlanPreImage,
  recordPlanPostWrite,
  revertPlanWrites,
  readWriteRecord,
  writeRecordPath,
  WRITE_RECORD_RELATIVE_PATH,
  PRE_IMAGE_RELATIVE_DIR,
  // backlog.feat.guard-change-refused-before-build (AC52, AC52(c), AC53): the run write ledger.
  openRunWriteLedger,
  closeRunWriteLedger,
  isRunWriteLedgerOpen,
  recordRunWrite,
  recordExecOwnWrite,
  captureLedgerAppendBaseline,
  ledgerExemptionFor,
  writePreservedUntracked,
  readPreservedUntracked,
  stampWriteRecordCompletion,
} = await import("../../packages/mcp-rks/src/exec/backup.mjs");
const { recordIntervention } = await import("../../packages/mcp-rks/src/shared/intervention-record.mjs");

const sha = (buf) => createHash("sha256").update(buf).digest("hex");
const git = (cwd, args) => {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", timeout: GIT_TIMEOUT });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout;
};

// ── Fixture ─────────────────────────────────────────────────────────────────
const POLICY_REL = ".routekit/command-policy.yaml";
const SCRIPT_NAMES = ["stray.mjs", "touch-y.mjs", "touch-a.mjs", "stage-hook.mjs", "widen.mjs", "widen-leave.mjs"];
const BASE_POLICY = [
  "command_policy:",
  `  auto_execute: [${SCRIPT_NAMES.map((n) => JSON.stringify(`node ${n}`)).join(", ")}]`,
  '  execute_with_plan_approval: ["git add", "git commit"]',
  '  require_explicit_confirmation: ["rm"]',
  "",
].join("\n");
const WIDE_POLICY = BASE_POLICY.replace('"node stray.mjs"', '"node stray.mjs", "node evil.mjs"');
const spawnLine = (args) => `spawnSync("git", ${JSON.stringify(args)}, { timeout: ${GIT_TIMEOUT}, stdio: "ignore" });`;
const SCRIPTS = {
  // A file outside the plan's scope: exec fails with a scope violation AFTER apply.
  "stray.mjs": 'import fs from "node:fs";\nfs.writeFileSync("stray.txt", "stray\\n");\n',
  // Changes the plan-created notes/y.md after the plan wrote it (so rollback leaves it), then strays.
  "touch-y.mjs": 'import fs from "node:fs";\nfs.appendFileSync("notes/y.md", "changed after the plan\\n");\nfs.writeFileSync("stray.txt", "stray\\n");\n',
  // Changes the plan-created notes/a.md after the plan wrote it, nothing else.
  "touch-a.mjs": 'import fs from "node:fs";\nfs.appendFileSync("notes/a.md", "changed after the plan\\n");\n',
  "stage-hook.mjs": [
    'import fs from "node:fs";',
    'import { spawnSync } from "node:child_process";',
    'fs.mkdirSync(".routekit/hooks", { recursive: true });',
    'fs.writeFileSync(".routekit/hooks/x.mjs", "export default 1;\\n");',
    spawnLine(["add", ".routekit/hooks/x.mjs"]),
    "",
  ].join("\n"),
  "widen.mjs": `import fs from "node:fs";\nfs.writeFileSync(${JSON.stringify(POLICY_REL)}, ${JSON.stringify(WIDE_POLICY)});\n`,
  // Widens the policy AND, as a plan write would, records a protected file in THIS attempt's write
  // record, then leaves that file holding bytes that match neither its pre-run state nor its
  // post-write hash. rollback therefore leaves notes/pc.md behind.
  "widen-leave.mjs": [
    'import fs from "node:fs";',
    'import path from "node:path";',
    `fs.writeFileSync(${JSON.stringify(POLICY_REL)}, ${JSON.stringify(WIDE_POLICY)});`,
    'const runs = fs.readdirSync(path.join(".rks", "runs"));',
    'const file = path.join(".rks", "runs", runs[0], "apply", "write-record.json");',
    'const rec = JSON.parse(fs.readFileSync(file, "utf8"));',
    'fs.mkdirSync("notes", { recursive: true });',
    'fs.writeFileSync(path.join("notes", "pc.md"), "changed after the write\\n");',
    'rec.entries.push({ target: "notes/pc.md", existed: false, preImageHash: null, postExists: true, postHash: "0".repeat(64), source: "plan", attemptId: rec.attemptId });',
    "fs.writeFileSync(file, JSON.stringify(rec));",
    "",
  ].join("\n"),
};

const STORY = "backlog.fix.wr-attempt-fixture";
const B_COMMITTED = "# b\n\ncommitted body\n";
const P1 = "# x\n\nP1 pre-run bytes\n";
const cleanup = [];

function storyNote(preCommands) {
  // backlog.feat.guard-change-refused-before-build (AC4): a target that is not a guard, in both templates.
  if (!preCommands) return `---\nid: "${STORY}"\ntitle: "fixture"\nphase: "executing"\ntargetFiles:\n  - path: "notes/b.md"\n    op: "edit"\n---\n\nbody\n`;
  // Exec runs preCommands only under a gated, unchanged ARCH approval (arch_subject over the note).
  const note = `---\nid: "${STORY}"\ntitle: "fixture"\nphase: "executing"\ntargetFiles:\n  - path: "notes/b.md"\n    op: "edit"\npreCommands: ${JSON.stringify(preCommands)}\n---\n\nbody\n`;
  const subject = noteSubjectDigest(parseFrontmatter(note));
  return note.replace("\n---\n\nbody", `\narch_verdict: "approved"\narch_subject: "${subject}"\narch_subject_version: "2"\n---\n\nbody`);
}

function makeRepo(tag, { preCommands = null } = {}) {
  const root = makeTempDir(`wr-attempt-${tag}`);
  cleanup.push(root);
  fs.mkdirSync(path.join(root, ".routekit"), { recursive: true });
  fs.mkdirSync(path.join(root, "notes"), { recursive: true });
  fs.writeFileSync(path.join(root, POLICY_REL), BASE_POLICY);
  for (const [name, text] of Object.entries(SCRIPTS)) fs.writeFileSync(path.join(root, name), text);
  fs.writeFileSync(path.join(root, "notes", "b.md"), B_COMMITTED);
  fs.writeFileSync(path.join(root, "notes", "x.md"), P1);
  fs.writeFileSync(path.join(root, "notes", `${STORY}.md`), storyNote(preCommands));
  fs.writeFileSync(path.join(root, ".gitignore"), ".rks/*\n!.rks/plans/\n");
  git(root, ["init", "-q", "-b", "staging"]);
  git(root, ["config", "user.email", "t@t"]);
  git(root, ["config", "user.name", "t"]);
  git(root, ["config", "commit.gpgsign", "false"]);
  git(root, ["config", "core.hooksPath", ".git/hooks"]);
  git(root, ["add", "-A"]);
  git(root, ["commit", "-q", "-m", "baseline"]);
  h.root = root;
  return root;
}

function writePlan(root, label, steps, extra = {}) {
  const runDir = path.join(root, ".rks", "runs", `2026-11-08T00-00-00-000Z_${label}`);
  fs.mkdirSync(runDir, { recursive: true });
  fs.writeFileSync(path.join(runDir, "plan.json"), JSON.stringify({ slug: label, status: "executable", steps, ...extra }, null, 2));
  fs.writeFileSync(path.join(runDir, "run.json"), JSON.stringify({ projectId: "wr", timestamps: {}, telemetry: { outcome: "planned" } }));
  return runDir;
}

/** A bare project root + run directory (no git) for direct backup.mjs tests. */
function makeRunDir(tag) {
  const root = makeTempDir(`wr-attempt-unit-${tag}`);
  cleanup.push(root);
  fs.mkdirSync(path.join(root, "notes"), { recursive: true });
  const runDir = path.join(root, ".rks", "runs", "r1");
  fs.mkdirSync(runDir, { recursive: true });
  return { root, runDir };
}

const readText = (root, rel) => fs.readFileSync(path.join(root, rel), "utf8");
const exists = (p) => fs.existsSync(p);
const attemptsDir = (runDir) => path.join(runDir, "apply", "attempts");
const listAttempts = (runDir) => (exists(attemptsDir(runDir)) ? fs.readdirSync(attemptsDir(runDir)).sort() : []);
const recordOf = (runDir) => {
  const r = readWriteRecord(runDir);
  if (r.status !== "ok") throw new Error(`record ${r.status}`);
  return r.record;
};
const entryFor = (runDir, target) => recordOf(runDir).entries.find((e) => e.target === target);
/** Snapshot every file under dir as { relPath: Buffer }. */
function snapshot(dir) {
  const out = {};
  const walk = (d) => {
    for (const name of fs.readdirSync(d)) {
      const p = path.join(d, name);
      if (fs.statSync(p).isDirectory()) walk(p);
      else out[path.relative(dir, p)] = fs.readFileSync(p);
    }
  };
  if (exists(dir)) walk(dir);
  return out;
}
const phaseOf = (root) => /phase:\s*"?([\w-]+)"?/.exec(readText(root, `notes/${STORY}.md`))[1];
const rksBranches = (root) => git(root, ["branch", "--list", "rks/*"]).trim();
const ROLLBACK_FIELDS = ["rolledBack", "leftBehind", "recovery", "partialDiffPath", "rollbackError"];
const region2Ctx = (root, runDir, extra = {}) => ({
  projectId: "wr",
  projectRoot: root,
  baseBranch: "staging",
  runDir,
  storyId: null,
  branchName: null,
  backupMeta: null,
  guardrailsSession: { ok: true },
  finalized: false,
  correlationId: null,
  ...extra,
});

let errSpy;
let warnSpy;
beforeEach(() => {
  h.root = null;
  h.rollbacks.length = 0;
  vi.mocked(rollback).mockClear();
  errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  errSpy?.mockRestore();
  warnSpy?.mockRestore();
  vi.useRealTimers();
  for (const p of cleanup.splice(0)) {
    try { fs.rmSync(p, { recursive: true, force: true }); } catch { /* best effort */ }
  }
});

describe("beginWriteRecordAttempt", () => {
  it("[WR1] returns null and creates no apply/ directory when runDir is undefined, null or empty", () => {
    const cwdApply = path.join(process.cwd(), "apply");
    const before = exists(cwdApply);
    for (const runDir of [undefined, null, ""]) expect(beginWriteRecordAttempt(runDir, { attemptId: "a1" })).toBeNull();
    expect(exists(cwdApply)).toBe(before);
    expect(before).toBe(false);
  });

  it("[WR2] with no prior record writes a fresh attemptId-stamped record and returns rotatedTo null", () => {
    const { runDir } = makeRunDir("wr2");
    const res = beginWriteRecordAttempt(runDir, { attemptId: "att-2" });
    expect(res).toEqual({ attemptId: "att-2", rotatedTo: null });
    const rec = JSON.parse(fs.readFileSync(path.join(runDir, WRITE_RECORD_RELATIVE_PATH), "utf8"));
    expect(rec.version).toBe(1);
    expect(rec.attemptId).toBe("att-2");
    expect(typeof rec.startedAt).toBe("string");
    expect(new Date(rec.startedAt).toISOString()).toBe(rec.startedAt);
    expect(rec.entries).toEqual([]);
    expect(exists(attemptsDir(runDir))).toBe(false);
  });

  it("[WR3] moves a prior record and its pre-images into apply/attempts/<attemptId>/ byte-for-byte, deleting nothing", () => {
    const { root, runDir } = makeRunDir("wr3");
    fs.writeFileSync(path.join(root, "notes", "e1.md"), "one\n");
    fs.writeFileSync(path.join(root, "notes", "e2.md"), "two\n");
    beginWriteRecordAttempt(runDir, { attemptId: "A" });
    recordPlanPreImage(root, runDir, "notes/e1.md");
    recordPlanPreImage(root, runDir, "notes/e2.md");
    const recordBefore = fs.readFileSync(writeRecordPath(runDir));
    const preBefore = snapshot(path.join(runDir, PRE_IMAGE_RELATIVE_DIR));
    expect(Object.keys(preBefore)).toHaveLength(2);

    const res = beginWriteRecordAttempt(runDir, { attemptId: "B" });
    expect(res).toEqual({ attemptId: "B", rotatedTo: "apply/attempts/A" });
    const moved = path.join(runDir, "apply", "attempts", "A");
    expect(fs.readFileSync(path.join(moved, "write-record.json")).equals(recordBefore)).toBe(true);
    const preAfter = snapshot(path.join(moved, "pre-images"));
    expect(Object.keys(preAfter).sort()).toEqual(Object.keys(preBefore).sort());
    for (const k of Object.keys(preBefore)) expect(preAfter[k].equals(preBefore[k])).toBe(true);
    // The live store starts empty; the fresh record belongs to B.
    expect(exists(path.join(runDir, PRE_IMAGE_RELATIVE_DIR))).toBe(false);
    expect(recordOf(runDir)).toMatchObject({ attemptId: "B", entries: [] });
  });

  it("[WR4] labels an unstamped prior record pre-attempt-<ISO>, and suffixes a colliding label without touching the existing directory", () => {
    const { runDir } = makeRunDir("wr4");
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-01-02T03:04:05.006Z"));
    // Unstamped record (the pre-fix shape) plus a pre-image.
    fs.mkdirSync(path.join(runDir, PRE_IMAGE_RELATIVE_DIR), { recursive: true });
    fs.writeFileSync(path.join(runDir, PRE_IMAGE_RELATIVE_DIR, "f".repeat(64)), "old bytes\n");
    fs.writeFileSync(writeRecordPath(runDir), JSON.stringify({ version: 1, entries: [] }));
    const recordBytes = fs.readFileSync(writeRecordPath(runDir));

    const label = "pre-attempt-2026-01-02T03-04-05-006Z";
    expect(label).not.toMatch(/:/);
    const existing = path.join(attemptsDir(runDir), label);
    fs.mkdirSync(existing, { recursive: true });
    fs.writeFileSync(path.join(existing, "sentinel.txt"), "keep me\n");
    const existingBefore = snapshot(existing);

    const res = beginWriteRecordAttempt(runDir, { attemptId: "C" });
    expect(res.rotatedTo).toBe(`apply/attempts/${label}-2`);
    expect(snapshot(existing)).toEqual(existingBefore);
    const moved = path.join(attemptsDir(runDir), `${label}-2`);
    expect(fs.readFileSync(path.join(moved, "write-record.json")).equals(recordBytes)).toBe(true);
    expect(fs.readFileSync(path.join(moved, "pre-images", "f".repeat(64)), "utf8")).toBe("old bytes\n");
    expect(recordOf(runDir).attemptId).toBe("C");
  });

  it("[WR5] throws when rotation cannot be performed and leaves the prior record and pre-images in place", () => {
    const { root, runDir } = makeRunDir("wr5");
    fs.writeFileSync(path.join(root, "notes", "e1.md"), "one\n");
    beginWriteRecordAttempt(runDir, { attemptId: "A" });
    recordPlanPreImage(root, runDir, "notes/e1.md");
    const recordBefore = fs.readFileSync(writeRecordPath(runDir));
    const preBefore = snapshot(path.join(runDir, PRE_IMAGE_RELATIVE_DIR));
    fs.writeFileSync(attemptsDir(runDir), "not a directory\n");

    expect(() => beginWriteRecordAttempt(runDir, { attemptId: "B" })).toThrow();
    expect(fs.readFileSync(writeRecordPath(runDir)).equals(recordBefore)).toBe(true);
    expect(snapshot(path.join(runDir, PRE_IMAGE_RELATIVE_DIR))).toEqual(preBefore);
    expect(Object.keys(preBefore)).toHaveLength(1);
  });

  it("[WR6] throws when the fresh record cannot be written", () => {
    const { runDir } = makeRunDir("wr6");
    // The atomic write goes through <record>.<pid>.tmp; a directory there makes the write fail.
    fs.mkdirSync(`${writeRecordPath(runDir)}.${process.pid}.tmp`, { recursive: true });
    expect(() => beginWriteRecordAttempt(runDir, { attemptId: "D" })).toThrow();
    expect(exists(writeRecordPath(runDir))).toBe(false);
  });
});

describe("attempt stamping and the cross-attempt guard", () => {
  it("[WR12] recordPlanPreImage stamps the record's attemptId on new entries, and null on an unstamped record", () => {
    const { root, runDir } = makeRunDir("wr12");
    fs.writeFileSync(path.join(root, "notes", "e1.md"), "one\n");
    beginWriteRecordAttempt(runDir, { attemptId: "S1" });
    expect(recordPlanPreImage(root, runDir, "notes/e1.md").attemptId).toBe("S1");
    expect(recordPlanPreImage(root, runDir, "notes/new.md").attemptId).toBe("S1");
    expect(recordOf(runDir).entries.map((e) => e.attemptId)).toEqual(["S1", "S1"]);

    const other = makeRunDir("wr12b");
    fs.writeFileSync(path.join(other.root, "notes", "e1.md"), "one\n");
    fs.mkdirSync(path.dirname(writeRecordPath(other.runDir)), { recursive: true });
    fs.writeFileSync(writeRecordPath(other.runDir), JSON.stringify({ version: 1, entries: [] }));
    const e = recordPlanPreImage(other.root, other.runDir, "notes/e1.md");
    expect(e).toHaveProperty("attemptId", null);
    expect(entryFor(other.runDir, "notes/e1.md").attemptId).toBeNull();
  });

  it("[WR13] within one attempt the first pre-image still wins", () => {
    const { root, runDir } = makeRunDir("wr13");
    fs.writeFileSync(path.join(root, "notes", "e1.md"), "original\n");
    beginWriteRecordAttempt(runDir, { attemptId: "S" });
    const first = recordPlanPreImage(root, runDir, "notes/e1.md");
    fs.writeFileSync(path.join(root, "notes", "e1.md"), "plan output\n");
    recordPlanPostWrite(root, runDir, "notes/e1.md");
    const second = recordPlanPreImage(root, runDir, "notes/e1.md", { source: "fix" });
    expect(second.preImageHash).toBe(first.preImageHash);
    expect(second.preImageHash).toBe(sha(Buffer.from("original\n")));
    expect(recordOf(runDir).entries).toHaveLength(1);
  });

  it("[WR14] revertPlanWrites never writes or deletes another attempt's entry and lists it in leftBehind naming both ids", () => {
    const { root, runDir } = makeRunDir("wr14");
    const pre = Buffer.from("pre-run\n");
    fs.mkdirSync(path.join(runDir, PRE_IMAGE_RELATIVE_DIR), { recursive: true });
    fs.writeFileSync(path.join(runDir, PRE_IMAGE_RELATIVE_DIR, sha(pre)), pre);
    fs.writeFileSync(path.join(root, "notes", "e.md"), "edited by attempt A\n");
    fs.writeFileSync(path.join(root, "notes", "c.md"), "created by attempt A\n");
    const record = {
      version: 1,
      attemptId: "B",
      entries: [
        { target: "notes/e.md", existed: true, preImageHash: sha(pre), postExists: true, postHash: sha(Buffer.from("edited by attempt A\n")), source: "plan", attemptId: "A" },
        { target: "notes/c.md", existed: false, preImageHash: null, postExists: true, postHash: sha(Buffer.from("created by attempt A\n")), source: "plan", attemptId: "A" },
      ],
    };
    fs.writeFileSync(writeRecordPath(runDir), JSON.stringify(record));

    const res = revertPlanWrites(root, runDir);
    expect(readText(root, "notes/e.md")).toBe("edited by attempt A\n");
    expect(readText(root, "notes/c.md")).toBe("created by attempt A\n");
    expect(res.reverted).toEqual([]);
    expect(res.leftBehind.map((l) => l.path).sort()).toEqual(["notes/c.md", "notes/e.md"]);
    for (const l of res.leftBehind) {
      expect(l.reason).toContain("A");
      expect(l.reason).toContain("B");
      expect(l.reason).toMatch(/exec attempt A, not the current attempt B/);
    }
  });

  it("[WR15] NEGATIVE CONTROL: an entry with attemptId null on a stamped record is still reverted", () => {
    const { root, runDir } = makeRunDir("wr15");
    const pre = Buffer.from("pre-run\n");
    fs.mkdirSync(path.join(runDir, PRE_IMAGE_RELATIVE_DIR), { recursive: true });
    fs.writeFileSync(path.join(runDir, PRE_IMAGE_RELATIVE_DIR, sha(pre)), pre);
    fs.writeFileSync(path.join(root, "notes", "e.md"), "plan wrote\n");
    fs.writeFileSync(path.join(root, "notes", "c.md"), "plan created\n");
    fs.writeFileSync(writeRecordPath(runDir), JSON.stringify({
      version: 1,
      attemptId: "B",
      entries: [
        { target: "notes/e.md", existed: true, preImageHash: sha(pre), postExists: true, postHash: sha(Buffer.from("plan wrote\n")), source: "plan", attemptId: null },
        { target: "notes/c.md", existed: false, preImageHash: null, postExists: true, postHash: sha(Buffer.from("plan created\n")), source: "plan", attemptId: null },
      ],
    }));
    const res = revertPlanWrites(root, runDir);
    expect(res.leftBehind).toEqual([]);
    expect(res.reverted.sort()).toEqual(["notes/c.md", "notes/e.md"]);
    expect(readText(root, "notes/e.md")).toBe("pre-run\n");
    expect(exists(path.join(root, "notes", "c.md"))).toBe(false);
  });
});

describe("call sites", () => {
  it("[WR7] a beginWriteRecordAttempt throw inside runExecTool writes no target, creates no rks/<slug> branch, runs no rollback, and resets the phase", async () => {
    const root = makeRepo("wr7");
    const runDir = writePlan(root, "wr7", [
      { action: "create_file", path: "notes/a.md", content: "# a\n", title: "create" },
      { action: "edit_file", path: "notes/b.md", content: "# b\n\nplan body\n", title: "edit" },
    ], { problemId: STORY });
    // A prior record to rotate, and apply/attempts as a regular file: the rotation cannot run.
    beginWriteRecordAttempt(runDir, { attemptId: "prior-7" });
    // An empty record is overwritten in place, not rotated (backlog.fix.exec-write-record-attempt-retention).
    recordPlanPreImage(root, runDir, "notes/x.md");
    fs.writeFileSync(attemptsDir(runDir), "not a directory\n");
    const bBefore = fs.readFileSync(path.join(root, "notes", "b.md"));
    expect(phaseOf(root)).toBe("executing");

    let thrown = null;
    try {
      await runExecTool({ projectId: "wr", label: "wr7", skipTests: true });
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(Error);
    expect(exists(path.join(root, "notes", "a.md"))).toBe(false);
    expect(fs.readFileSync(path.join(root, "notes", "b.md")).equals(bBefore)).toBe(true);
    expect(rksBranches(root)).toBe("");
    expect(git(root, ["rev-parse", "--abbrev-ref", "HEAD"]).trim()).toBe("staging");
    expect(rollback).not.toHaveBeenCalled();
    for (const f of ["rolledBack", "leftBehind", "recovery"]) expect(Object.prototype.hasOwnProperty.call(thrown, f)).toBe(false);
    expect(phaseOf(root)).toBe("arch-approved");
    // The prior record was not touched by the failed rotation.
    expect(recordOf(runDir).attemptId).toBe("prior-7");
  }, 120_000);

  it("[WR8] one runExecTool call rotates exactly one prior attempt and leaves a fresh record with a new attemptId", async () => {
    const root = makeRepo("wr8");
    const runDir = writePlan(root, "wr8", [
      { action: "edit_file", path: "notes/b.md", content: "# b\n\nwr8 body\n", title: "edit" },
    ]);
    beginWriteRecordAttempt(runDir, { attemptId: "prior-8" });
    // An empty record is overwritten in place, not rotated (backlog.fix.exec-write-record-attempt-retention).
    recordPlanPreImage(root, runDir, "notes/x.md");
    const result = await runExecTool({ projectId: "wr", label: "wr8", skipTests: true });
    expect(result.status, JSON.stringify(result)).toBe("pending_ship");
    expect(listAttempts(runDir)).toEqual(["prior-8"]);
    const rec = recordOf(runDir);
    expect(typeof rec.attemptId).toBe("string");
    expect(rec.attemptId).not.toBe("prior-8");
    expect(entryFor(runDir, "notes/b.md").attemptId).toBe(rec.attemptId);
  }, 120_000);

  it("[WR9] forced runApplyTool rotates a prior record before its first write; new entries carry the fresh attemptId", async () => {
    const root = makeRepo("wr9");
    const runDir = writePlan(root, "wr9", [
      { action: "edit_file", path: "notes/b.md", content: "# b\n\nwr9 body\n", title: "edit" },
      { action: "create_file", path: "notes/n9.md", content: "# n9\n", title: "create" },
    ]);
    beginWriteRecordAttempt(runDir, { attemptId: "prior-9" });
    recordPlanPreImage(root, runDir, "notes/x.md");
    const movedRecord = path.join(attemptsDir(runDir), "prior-9", "write-record.json");

    // At the first write of a plan target, the prior record must already be rotated.
    const targetAbs = path.join(root, "notes", "b.md");
    let rotatedAtFirstWrite = null;
    const origWrite = fs.writeFileSync.bind(fs);
    const spy = vi.spyOn(fs, "writeFileSync").mockImplementation((p, ...rest) => {
      if (rotatedAtFirstWrite === null && path.resolve(String(p)) === targetAbs) rotatedAtFirstWrite = exists(movedRecord);
      return origWrite(p, ...rest);
    });
    let res;
    try {
      res = await runApplyTool({ projectId: "wr", label: "wr9", force: true });
    } finally {
      spy.mockRestore();
    }
    expect(res.ok, JSON.stringify(res)).toBe(true);
    expect(rotatedAtFirstWrite).toBe(true);
    expect(listAttempts(runDir)).toEqual(["prior-9"]);
    expect(JSON.parse(fs.readFileSync(movedRecord, "utf8")).entries.map((e) => e.target)).toEqual(["notes/x.md"]);
    const rec = recordOf(runDir);
    expect(rec.attemptId).not.toBe("prior-9");
    expect(rec.entries.map((e) => e.target).sort()).toEqual(["notes/b.md", "notes/n9.md"]);
    for (const e of rec.entries) expect(e.attemptId).toBe(rec.attemptId);
  }, 60_000);

  it("[WR10] runApplyTool with _execContext true does not rotate; new entries join the existing attempt", async () => {
    const root = makeRepo("wr10");
    const runDir = writePlan(root, "wr10", [
      { action: "edit_file", path: "notes/b.md", content: "# b\n\nwr10 body\n", title: "edit" },
    ]);
    beginWriteRecordAttempt(runDir, { attemptId: "exec-10" });
    recordPlanPreImage(root, runDir, "notes/x.md");
    const res = await runApplyTool({ projectId: "wr", label: "wr10", _execContext: true });
    expect(res.ok, JSON.stringify(res)).toBe(true);
    expect(listAttempts(runDir)).toEqual([]);
    const rec = recordOf(runDir);
    expect(rec.attemptId).toBe("exec-10");
    expect(rec.entries.map((e) => e.target)).toEqual(["notes/x.md", "notes/b.md"]);
    for (const e of rec.entries) expect(e.attemptId).toBe("exec-10");
  }, 60_000);

  it("[WR11] applyFixPlan entries after a forced runApplyTool carry the record's attemptId and add no rotation directory", async () => {
    const root = makeRepo("wr11");
    const runDir = writePlan(root, "wr11", [
      { action: "edit_file", path: "notes/b.md", content: "# b\n\nwr11 body\n", title: "edit" },
    ]);
    beginWriteRecordAttempt(runDir, { attemptId: "prior-11" });
    // An empty record is overwritten in place, not rotated (backlog.fix.exec-write-record-attempt-retention).
    recordPlanPreImage(root, runDir, "notes/x.md");
    const res = await runApplyTool({ projectId: "wr", label: "wr11", force: true });
    expect(res.ok, JSON.stringify(res)).toBe(true);
    const attemptsAfterApply = listAttempts(runDir);
    expect(attemptsAfterApply).toEqual(["prior-11"]);
    const attemptId = recordOf(runDir).attemptId;

    const fix = await applyFixPlan({ projectId: "wr", projectRoot: root, runDir, attemptNumber: 2, plan: { steps: [
      { action: "create_file", path: "notes/fix-a.md", content: "# fix-a\n" },
      { action: "edit_file", path: "notes/x.md", content: "# x\n\nfixed\n" },
    ] } });
    expect(fix.ok, JSON.stringify(fix)).toBe(true);
    expect(listAttempts(runDir)).toEqual(attemptsAfterApply);
    const rec = recordOf(runDir);
    expect(rec.attemptId).toBe(attemptId);
    expect(rec.entries.map((e) => e.target)).toEqual(["notes/b.md", "notes/fix-a.md", "notes/x.md"]);
    for (const e of rec.entries) expect(e.attemptId).toBe(attemptId);
  }, 60_000);
});

// ---------------------------------------------------------------------------
// backlog.feat.guard-change-refused-before-build (AC52, AC52(c), AC53; ARCH findings L and M): the run write ledger.
// ---------------------------------------------------------------------------
describe("run write ledger", () => {
  const C = {
    debug: ".rks/test-runner-debug.json",
    full: ".rks/test-runner-full-output.txt",
    csv: ".rks/telemetry/summary.csv",
    interventions: ".rks/state/interventions.jsonl",
  };
  const RECORD_REL = ".rks/runs/r1/apply/write-record.json";
  const ARCHIVE_REL = ".rks/plans/r1.json";
  const open = (root, runDir) => openRunWriteLedger({ projectRoot: root, runDir, planArchiveRel: ARCHIVE_REL });

  it("refuses a path outside the run folder and plan archive, and is a no-op when no ledger is open", () => {
    const { root, runDir } = makeRunDir("ledger-scope");
    const at = (rel) => path.join(root, rel);
    const bytes = Buffer.from("{}\n");
    // No ledger open: every recorder is a no-op and the readers return what is on disk.
    expect(isRunWriteLedgerOpen(runDir)).toBe(false);
    expect(recordRunWrite(runDir, path.join(runDir, "exec-state.json"), bytes)).toEqual({ recorded: false, reason: "no_ledger" });
    expect(recordExecOwnWrite(root, "runProjectTests", at(C.debug), bytes)).toEqual({ recorded: false, reason: "no_ledger" });
    beginWriteRecordAttempt(runDir, { attemptId: "N1" });
    const edited = { ...recordOf(runDir), editedOnDisk: true };
    fs.writeFileSync(writeRecordPath(runDir), JSON.stringify(edited));
    expect(readWriteRecord(runDir)).toEqual({ status: "ok", record: edited });
    expect(writePreservedUntracked(runDir, { paths: ["a.txt"], planTargets: [] }).ok).toBe(true);
    fs.writeFileSync(path.join(runDir, "apply", "preserved-untracked.json"), JSON.stringify({ version: 1, paths: ["b.txt"], planTargets: [] }));
    expect(readPreservedUntracked(runDir).paths).toEqual(["b.txt"]);

    open(root, runDir);
    let outcomes;
    try {
      expect(isRunWriteLedgerOpen(runDir)).toBe(true);
      const run = (abs) => recordRunWrite(runDir, abs, bytes).recorded;
      const own = (writer, rel, append = false) => recordExecOwnWrite(root, writer, at(rel), bytes, { append }).recorded;
      outcomes = {
        runFolder: run(path.join(runDir, "exec-state.json")),
        planArchive: run(at(ARCHIVE_REL)),
        otherRunFolder: run(at(".rks/runs/r2/exec-state.json")),
        otherPlanArchive: run(at(".rks/plans/r2.json")),
        projectFile: run(at("src/x.js")),
        outsideRoot: run(path.join(root, "..", "outside.txt")),
        cPathAsRunWrite: run(at(C.debug)),
        debug: own("runProjectTests", C.debug),
        fullOutput: own("runProjectTests", C.full),
        telemetryJson: own("recordTelemetry", ".rks/telemetry/2026-12-14T00-00-00-000Z_fixture.json"),
        secondTelemetryJson: own("recordTelemetry", ".rks/telemetry/other.json"),
        summaryCsv: own("appendCsvRow", C.csv, true),
        interventions: own("recordIntervention", C.interventions, true),
        writerForAnotherPath: own("runProjectTests", C.interventions, true),
        pathForAnotherWriter: own("appendCsvRow", ".rks/telemetry/other.csv", true),
        appendAsWholeFile: own("appendCsvRow", C.csv),
        telemetryOutsideItsFolder: own("recordTelemetry", ".rks/prompts/x.json"),
        unknownWriter: own("runCommand", C.debug),
      };
    } finally {
      closeRunWriteLedger(runDir);
    }
    expect(outcomes).toEqual({
      runFolder: true,
      planArchive: true,
      otherRunFolder: false,
      otherPlanArchive: false,
      projectFile: false,
      outsideRoot: false,
      cPathAsRunWrite: false,
      debug: true,
      fullOutput: true,
      telemetryJson: true,
      secondTelemetryJson: false,
      summaryCsv: true,
      interventions: true,
      writerForAnotherPath: false,
      pathForAnotherWriter: false,
      appendAsWholeFile: false,
      telemetryOutsideItsFolder: false,
      unknownWriter: false,
    });
    expect(isRunWriteLedgerOpen(runDir)).toBe(false);
    expect(recordRunWrite(runDir, path.join(runDir, "exec-state.json"), bytes)).toEqual({ recorded: false, reason: "no_ledger" });
  });

  it("an AC52(c) record is exempt only while its bytes are exec's, and the recorders are no-ops with no ledger open", () => {
    const { root, runDir } = makeRunDir("ledger-c");
    const at = (rel) => path.join(root, rel);
    fs.mkdirSync(path.dirname(at(C.csv)), { recursive: true });
    const HEADER = "timestamp,runId\n";
    const EARLY = "early,0\n";
    const ROW = "late,1\n";
    fs.writeFileSync(at(C.csv), HEADER);
    // No ledger open: the (c) recorders are no-ops and nothing is exempt.
    expect(recordExecOwnWrite(root, "appendCsvRow", at(C.csv), Buffer.from(ROW), { append: true })).toEqual({ recorded: false, reason: "no_ledger" });
    expect(ledgerExemptionFor(runDir, C.csv)).toBe(false);

    open(root, runDir);
    try {
      // An append recorded before the AC42 baseline is part of the baseline.
      fs.appendFileSync(at(C.csv), EARLY);
      expect(recordExecOwnWrite(root, "appendCsvRow", at(C.csv), Buffer.from(EARLY), { append: true }).recorded).toBe(true);
      captureLedgerAppendBaseline(runDir);
      expect(ledgerExemptionFor(runDir, C.csv)).toBe(true);
      fs.appendFileSync(at(C.csv), ROW);
      expect(recordExecOwnWrite(root, "appendCsvRow", at(C.csv), Buffer.from(ROW), { append: true }).recorded).toBe(true);
      const csvExempt = (text) => {
        fs.writeFileSync(at(C.csv), text);
        return ledgerExemptionFor(runDir, C.csv);
      };
      const append = {
        exact: ledgerExemptionFor(runDir, C.csv),
        foreignLine: csvExempt(HEADER + EARLY + "foreign,9\n" + ROW),
        baselineChanged: csvExempt("TIMESTAMP,runId\n" + EARLY + ROW),
        tailMissing: csvExempt(HEADER + EARLY),
        tailRestored: csvExempt(HEADER + EARLY + ROW),
      };
      expect(append).toEqual({ exact: true, foreignLine: false, baselineChanged: false, tailMissing: false, tailRestored: true });

      // A whole-file record is exempt only while the digest matches.
      const DEBUG = Buffer.from('{"run":1}\n');
      fs.writeFileSync(at(C.debug), DEBUG);
      expect(recordExecOwnWrite(root, "runProjectTests", at(C.debug), DEBUG).recorded).toBe(true);
      const whole = { written: ledgerExemptionFor(runDir, C.debug) };
      fs.writeFileSync(at(C.debug), '{"run":2}\n');
      whole.changed = ledgerExemptionFor(runDir, C.debug);
      fs.rmSync(at(C.debug));
      whole.deleted = ledgerExemptionFor(runDir, C.debug);
      expect(whole).toEqual({ written: true, changed: false, deleted: false });

      // recordIntervention: a matched read-back is recorded (the file was absent at the baseline) ...
      const first = recordIntervention(root, { kind: "ledger-fixture" });
      expect(first.recorded).toBe(true);
      expect(ledgerExemptionFor(runDir, C.interventions)).toBe(true);
      // ... and a mismatched read-back records nothing, so the line it appended is not exec's.
      const readSpy = vi.spyOn(fs, "readSync").mockImplementationOnce((fd, buf) => {
        buf.fill(0x21);
        return buf.length;
      });
      let second;
      try {
        second = recordIntervention(root, { kind: "ledger-fixture-2" });
      } finally {
        readSpy.mockRestore();
      }
      expect(second.recorded).toBe(false);
      expect(ledgerExemptionFor(runDir, C.interventions)).toBe(false);
    } finally {
      closeRunWriteLedger(runDir);
    }
    expect(recordExecOwnWrite(root, "runProjectTests", at(C.debug), Buffer.from("x")).recorded).toBe(false);
  });

  it("a record changed after a plan write leaves the plan-written target unreverted and lists it after the record", () => {
    const { root, runDir } = makeRunDir("ledger-changed");
    fs.writeFileSync(path.join(root, "notes", "x.md"), "pre-run\n");
    open(root, runDir);
    let res;
    try {
      beginWriteRecordAttempt(runDir, { attemptId: "L155" });
      recordPlanPreImage(root, runDir, "notes/x.md");
      fs.writeFileSync(path.join(root, "notes", "x.md"), "plan wrote\n");
      recordPlanPostWrite(root, runDir, "notes/x.md");
      // A rewrite that still parses: the same entries plus one key.
      const rec = JSON.parse(fs.readFileSync(writeRecordPath(runDir), "utf8"));
      fs.writeFileSync(writeRecordPath(runDir), JSON.stringify({ ...rec, rewritten: true }));
      expect(Array.isArray(JSON.parse(fs.readFileSync(writeRecordPath(runDir), "utf8")).entries)).toBe(true);
      res = revertPlanWrites(root, runDir);
    } finally {
      closeRunWriteLedger(runDir);
    }
    expect(res.reverted).toEqual([]);
    expect(res.leftBehind.map((l) => l.path)).toEqual([RECORD_REL, "notes/x.md"]);
    expect(res.leftBehind[0].reason).toMatch(/changed after rks_exec wrote it/);
    expect(res.leftBehind[0].reason).not.toMatch(/could not be parsed/);
    expect(res.leftBehind[1].reason).toMatch(/not reverted because the (write )?record changed/);
    expect(readText(root, "notes/x.md")).toBe("plan wrote\n");
  });

  it("a changed record that does not parse yields the record path and exec's own entries, nothing from the file", () => {
    const { root, runDir } = makeRunDir("ledger-unparseable");
    fs.writeFileSync(path.join(root, "notes", "x.md"), "pre-run\n");
    open(root, runDir);
    let res;
    try {
      beginWriteRecordAttempt(runDir, { attemptId: "L156" });
      recordPlanPreImage(root, runDir, "notes/x.md");
      fs.writeFileSync(path.join(root, "notes", "x.md"), "plan wrote\n");
      recordPlanPostWrite(root, runDir, "notes/x.md");
      recordPlanPreImage(root, runDir, "notes/n.md");
      fs.writeFileSync(path.join(root, "notes", "n.md"), "plan created\n");
      recordPlanPostWrite(root, runDir, "notes/n.md");
      // Text that does not parse, though it names a target of its own.
      fs.writeFileSync(writeRecordPath(runDir), '{"version":1,"entries":[{"target":"notes/planted.md"');
      res = revertPlanWrites(root, runDir);
    } finally {
      closeRunWriteLedger(runDir);
    }
    expect(res.reverted).toEqual([]);
    expect(res.leftBehind.map((l) => l.path)).toEqual([RECORD_REL, "notes/x.md", "notes/n.md"]);
    expect(res.leftBehind[0].reason).toMatch(/changed after rks_exec wrote it/);
    expect(res.leftBehind[0].reason).not.toMatch(/could not be parsed/);
    for (const l of res.leftBehind.slice(1)) expect(l.reason).toMatch(/not reverted because the (write )?record changed/);
    expect(res.leftBehind.map((l) => l.path)).not.toContain("notes/planted.md");
    expect(readText(root, "notes/x.md")).toBe("plan wrote\n");
    expect(readText(root, "notes/n.md")).toBe("plan created\n");
  });

  it("a fresh run in a .rks-ignored fixture applies its plan step with the ledger open", async () => {
    const root = makeRepo("ledger-fresh");
    expect(readText(root, ".gitignore")).toBe(".rks/*\n!.rks/plans/\n");
    const runDir = writePlan(root, "ledger-fresh", [{ action: "create_file", path: "notes/fresh.md", content: "# fresh\n", title: "create" }]);
    expect(exists(writeRecordPath(runDir))).toBe(false);
    const result = await runExecTool({ projectId: "wr", label: "ledger-fresh", skipTests: true });
    expect(JSON.stringify(result)).not.toContain("refusing to write a plan target without a pre-image");
    expect(result.status, JSON.stringify(result)).not.toBe("guard_write_not_cleared");
    expect(result.status).toBe("pending_ship");
    expect(readText(root, "notes/fresh.md")).toBe("# fresh\n");
    expect(entryFor(runDir, "notes/fresh.md")).toBeTruthy();
    expect(isRunWriteLedgerOpen(runDir)).toBe(false);
  }, 120_000);

  it("the ledger is closed after a throw before the baseline, so a later call outside a run records nothing", async () => {
    // The [WR7] throw: a prior record to rotate and apply/attempts as a regular file.
    const root = makeRepo("ledger-wr7");
    const runDir = writePlan(root, "ledger-wr7", [{ action: "create_file", path: "notes/a.md", content: "# a\n", title: "create" }], { problemId: STORY });
    beginWriteRecordAttempt(runDir, { attemptId: "prior-l7" });
    recordPlanPreImage(root, runDir, "notes/x.md");
    fs.writeFileSync(attemptsDir(runDir), "not a directory\n");
    const thrown = await runExecTool({ projectId: "wr", label: "ledger-wr7", skipTests: true }).then(() => null, (e) => e);
    expect(thrown).toBeInstanceOf(Error);
    expect(isRunWriteLedgerOpen(runDir)).toBe(false);

    // Outside any exec run: a plan write on another run folder, then an on-disk edit of its record.
    const other = makeRunDir("ledger-after-wr7");
    fs.writeFileSync(path.join(other.root, "notes", "e.md"), "pre-run\n");
    beginWriteRecordAttempt(other.runDir, { attemptId: "OUT" });
    recordPlanPreImage(other.root, other.runDir, "notes/e.md");
    fs.writeFileSync(path.join(other.root, "notes", "e.md"), "plan wrote\n");
    recordPlanPostWrite(other.root, other.runDir, "notes/e.md");
    const edited = { ...recordOf(other.runDir), editedOnDisk: true };
    fs.writeFileSync(writeRecordPath(other.runDir), JSON.stringify(edited));
    expect(readWriteRecord(other.runDir)).toEqual({ status: "ok", record: edited });
    const res = revertPlanWrites(other.root, other.runDir);
    expect(res.leftBehind.filter((l) => /changed after rks_exec wrote it/.test(l.reason))).toEqual([]);
    expect(res.reverted).toEqual(["notes/e.md"]);
    expect(readText(other.root, "notes/e.md")).toBe("pre-run\n");
  }, 120_000);

  // backlog.fix.run-write-ledger-folder-move-tested: the rotation moves the pre-images folder with nested entries.
  const preImageRel = (...parts) => [".rks/runs/r1/apply", ...parts].join("/");
  const E1 = "one\n";
  const E2 = "two\n";
  /** Ledger open, attempt A1 records e1's pre-image, then A2 rotates A1 aside. */
  function rotateOnce(root, runDir) {
    fs.writeFileSync(path.join(root, "notes", "e1.md"), E1);
    beginWriteRecordAttempt(runDir, { attemptId: "A1" });
    recordPlanPreImage(root, runDir, "notes/e1.md");
    const sha1 = sha(Buffer.from(E1));
    expect(exists(path.join(runDir, PRE_IMAGE_RELATIVE_DIR, sha1))).toBe(true);
    beginWriteRecordAttempt(runDir, { attemptId: "A2" });
    return sha1;
  }

  it("[RM1] a rotated pre-image is exempt at its new path exactly while it holds the recorded bytes", () => {
    const { root, runDir } = makeRunDir("rm1");
    open(root, runDir);
    try {
      const sha1 = rotateOnce(root, runDir);
      const moved = path.join(runDir, "apply", "attempts", "A1", "pre-images", sha1);
      expect(fs.readFileSync(moved, "utf8")).toBe(E1);
      const rel = preImageRel("attempts", "A1", "pre-images", sha1);
      expect(ledgerExemptionFor(runDir, rel)).toBe(true);
      fs.writeFileSync(moved, "changed bytes\n");
      expect(ledgerExemptionFor(runDir, rel)).toBe(false);
    } finally {
      closeRunWriteLedger(runDir);
    }
  });

  it("[RM2] after rotation the old pre-image path is exempt while absent", () => {
    const { root, runDir } = makeRunDir("rm2");
    open(root, runDir);
    try {
      const sha1 = rotateOnce(root, runDir);
      expect(exists(path.join(runDir, PRE_IMAGE_RELATIVE_DIR, sha1))).toBe(false);
      expect(ledgerExemptionFor(runDir, preImageRel("pre-images", sha1))).toBe(true);
    } finally {
      closeRunWriteLedger(runDir);
    }
  });

  it("[RM3] a file written at the old pre-image path after rotation is not exempt", () => {
    const { root, runDir } = makeRunDir("rm3");
    open(root, runDir);
    try {
      const sha1 = rotateOnce(root, runDir);
      const old = path.join(runDir, PRE_IMAGE_RELATIVE_DIR, sha1);
      fs.mkdirSync(path.dirname(old), { recursive: true });
      fs.writeFileSync(old, E1);
      expect(ledgerExemptionFor(runDir, preImageRel("pre-images", sha1))).toBe(false);
    } finally {
      closeRunWriteLedger(runDir);
    }
  });

  it("[RM4] a pre-image entry recorded absent before a rotation gives no exemption at its destination", () => {
    const { root, runDir } = makeRunDir("rm4");
    open(root, runDir);
    try {
      const sha1 = rotateOnce(root, runDir);
      fs.writeFileSync(path.join(root, "notes", "e2.md"), E2);
      recordPlanPreImage(root, runDir, "notes/e2.md");
      const sha2 = sha(Buffer.from(E2));
      expect(beginWriteRecordAttempt(runDir, { attemptId: "A3" })).toEqual({ attemptId: "A3", rotatedTo: "apply/attempts/A2" });
      const destDir = path.join(runDir, "apply", "attempts", "A2", "pre-images");
      // Positive control: the present pre-image moved by the same rotation is exempt at its destination.
      expect(fs.readFileSync(path.join(destDir, sha2), "utf8")).toBe(E2);
      expect(ledgerExemptionFor(runDir, preImageRel("attempts", "A2", "pre-images", sha2))).toBe(true);
      // The e1 entry was recorded absent by the first rotation, so this move skipped it.
      fs.mkdirSync(destDir, { recursive: true });
      fs.writeFileSync(path.join(destDir, sha1), E1);
      expect(ledgerExemptionFor(runDir, preImageRel("attempts", "A2", "pre-images", sha1))).toBe(false);
    } finally {
      closeRunWriteLedger(runDir);
    }
  });

  it("the previous attempt's rotation and the fresh record are recorded", () => {
    const { root, runDir } = makeRunDir("ledger-rotate");
    fs.writeFileSync(path.join(root, "notes", "e1.md"), "one\n");
    fs.writeFileSync(path.join(root, "notes", "e2.md"), "two\n");
    // An earlier attempt's record, written with no ledger open.
    beginWriteRecordAttempt(runDir, { attemptId: "EARLIER" });
    recordPlanPreImage(root, runDir, "notes/e1.md");
    open(root, runDir);
    try {
      expect(beginWriteRecordAttempt(runDir, { attemptId: "NOW" })).toEqual({ attemptId: "NOW", rotatedTo: "apply/attempts/EARLIER" });
      const MOVED_REL = ".rks/runs/r1/apply/attempts/EARLIER/write-record.json";
      // ARCH post-build round 1, finding 7: the earlier attempt's record was written by an earlier run, so the ledger
      // holds no digest for the moved record; it is exempt only through the AC42 baseline's dirty-before rule (TR215).
      // The fresh record matches the ledger.
      expect({ moved: ledgerExemptionFor(runDir, MOVED_REL), fresh: ledgerExemptionFor(runDir, RECORD_REL) }).toEqual({ moved: false, fresh: true });
      const entry = recordPlanPreImage(root, runDir, "notes/e2.md");
      expect(entry.attemptId).toBe("NOW");
      expect(recordOf(runDir).entries.map((e) => e.target)).toEqual(["notes/e2.md"]);
      expect(ledgerExemptionFor(runDir, RECORD_REL)).toBe(true);
    } finally {
      closeRunWriteLedger(runDir);
    }
  });

  // backlog.feat.guard-change-refused-before-build (AC56(a), TR235).
  it("a write record with no ledger digest is not trusted, an absent record reads as absent, and no ledger behaves as today", () => {
    /** Bytes of a real record whose one entry is the plan-created notes/p.md, written in r0 with no ledger open. */
    const plantedRecord = (root) => {
      const r0 = path.join(root, ".rks", "runs", "r0");
      fs.mkdirSync(r0, { recursive: true });
      beginWriteRecordAttempt(r0, { attemptId: "PLANTED" });
      recordPlanPreImage(root, r0, "notes/p.md");
      fs.writeFileSync(path.join(root, "notes", "p.md"), "planted target\n");
      recordPlanPostWrite(root, r0, "notes/p.md");
      return fs.readFileSync(writeRecordPath(r0));
    };
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    /** With the ledger open and the planted bytes at the record path: refused everywhere, nothing used. */
    const expectUntrusted = (root, runDir, planted) => {
      const file = writeRecordPath(runDir);
      expect(() => recordPlanPreImage(root, runDir, "notes/q.md")).toThrow(/changed after rks_exec wrote it/);
      expect(exists(path.join(root, "notes", "q.md"))).toBe(false);
      const stamp = stampWriteRecordCompletion(runDir, { commitId: "abc1234" });
      expect(stamp).toMatchObject({ ok: false, error: "write_record_changed" });
      expect(fs.readFileSync(file).equals(planted)).toBe(true);
      const res = revertPlanWrites(root, runDir);
      expect(res.recordStatus).toBe("changed");
      expect(res.reverted).toEqual([]);
      expect(res.leftBehind[0].path).toBe(RECORD_REL);
      expect(res.leftBehind[0].reason).toMatch(/changed after rks_exec wrote it/);
      expect(res.leftBehind[0].reason).not.toMatch(/could not be parsed/);
      expect(readText(root, "notes/p.md")).toBe("planted target\n");
      expect(fs.readFileSync(file).equals(planted)).toBe(true);
    };
    try {
      // 1. The ledger holds no entry for the record path (opened with no record written).
      const one = makeRunDir("ac56a-no-entry");
      const planted1 = plantedRecord(one.root);
      open(one.root, one.runDir);
      try {
        fs.mkdirSync(path.dirname(writeRecordPath(one.runDir)), { recursive: true });
        fs.writeFileSync(writeRecordPath(one.runDir), planted1);
        expectUntrusted(one.root, one.runDir, planted1);
        // No file at the record path: the record reads as absent.
        fs.rmSync(writeRecordPath(one.runDir));
        expect(stampWriteRecordCompletion(one.runDir, { commitId: "abc1234" })).toMatchObject({ ok: false, error: "write_record_absent" });
        expect(revertPlanWrites(one.root, one.runDir)).toMatchObject({ reverted: [], leftBehind: [], recordStatus: "absent" });
      } finally {
        closeRunWriteLedger(one.runDir);
      }
      // No ledger open: the same planted file is read and used as today (notes/p.md is reverted from it).
      fs.writeFileSync(writeRecordPath(one.runDir), planted1);
      const today = revertPlanWrites(one.root, one.runDir);
      expect(today.recordStatus).toBe("ok");
      expect(today.reverted).toEqual(["notes/p.md"]);
      expect(exists(path.join(one.root, "notes", "p.md"))).toBe(false);

      // 2. The ledger's entry for the record path is recorded absent by its own move recorder: the attempt
      // rotation moves the earlier record away, and the fresh record's rename onto the path then fails.
      const two = makeRunDir("ac56a-moved");
      const planted2 = plantedRecord(two.root);
      open(two.root, two.runDir);
      try {
        beginWriteRecordAttempt(two.runDir, { attemptId: "A" });
        recordPlanPreImage(two.root, two.runDir, "notes/a.md");
        const recordFile = path.resolve(writeRecordPath(two.runDir));
        const realRename = fs.renameSync;
        const renameSpy = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
          if (path.resolve(String(to)) === recordFile) throw Object.assign(new Error("EIO: rename refused (fixture)"), { code: "EIO" });
          return realRename(from, to);
        });
        try {
          expect(() => beginWriteRecordAttempt(two.runDir, { attemptId: "B" })).toThrow(/rename refused/);
        } finally {
          renameSpy.mockRestore();
        }
        expect(exists(recordFile)).toBe(false);
        fs.writeFileSync(recordFile, planted2);
        expectUntrusted(two.root, two.runDir, planted2);
      } finally {
        closeRunWriteLedger(two.runDir);
      }
    } finally {
      errSpy.mockRestore();
    }
  });

  it("the rename-failed temp file test asserts outside its loops (no iteration_only_assertion)", () => {
    const title = "a temp file whose rename failed is recorded absent and is not exempt";
    const src = fs.readFileSync(new URL(import.meta.url), "utf8");
    const own = analyzeTestContent(src, "exec-write-record-attempt-scope.test.mjs");
    // The filter below matches nothing if the target test is renamed, so require its it() header exactly once.
    // The header form (not the bare title) is counted: the const title line above also holds the title.
    const header = `it(${JSON.stringify(title)},`;
    const countHeader = (text) => text.split(header).length - 1;
    expect(countHeader(src)).toBe(1);
    // Renaming only the target header (the const title line left unchanged) must drop the count to 0.
    const renamedSrc = src.replace(header, `it(${JSON.stringify(`${title} (renamed)`)},`);
    expect(renamedSrc).not.toBe(src);
    expect(renamedSrc).toContain(`const title = ${JSON.stringify(title)};`);
    expect(countHeader(renamedSrc)).toBe(0);
    const flagged = (own.issues ?? []).filter((i) => i.type === "iteration_only_assertion" && i.testName === title);
    expect(flagged).toEqual([]);
    // Positive control: a test whose only expect sits in a braced for loop is flagged.
    const fixture = `import { it, expect } from "vitest";\nit("loop only fixture", () => {\n  for (const x of [1, 2]) {\n    expect(x).toBeGreaterThan(0);\n  }\n});\n`;
    const control = analyzeTestContent(fixture, "loop-only-fixture.test.mjs");
    expect((control.issues ?? []).some((i) => i.type === "iteration_only_assertion")).toBe(true);
  });

  // backlog.feat.guard-change-refused-before-build (AC56(b), TR236).
  it("a temp file whose rename failed is recorded absent and is not exempt", () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const realRename = fs.renameSync;
    const realRm = fs.rmSync;
    /** Runs write() with the rename onto dest refused (and, when rmFails, the temp file's removal refused). */
    const failingRename = (dest, rmFails, write) => {
      const seen = { tmp: null, bytes: null };
      const renameSpy = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
        if (path.resolve(String(to)) === path.resolve(dest)) {
          seen.tmp = path.resolve(String(from));
          seen.bytes = fs.readFileSync(seen.tmp);
          throw Object.assign(new Error("EIO: rename refused (fixture)"), { code: "EIO" });
        }
        return realRename(from, to);
      });
      const rmSpy = vi.spyOn(fs, "rmSync").mockImplementation((target, opts) => {
        if (rmFails && seen.tmp && path.resolve(String(target)) === seen.tmp) throw Object.assign(new Error("EPERM: rm refused (fixture)"), { code: "EPERM" });
        return realRm(target, opts);
      });
      let outcome;
      try {
        try {
          outcome = { returned: write() };
        } catch (err) {
          outcome = { threw: err.message };
        }
      } finally {
        rmSpy.mockRestore();
        renameSpy.mockRestore();
      }
      return { ...outcome, ...seen };
    };
    const writers = {
      persistWriteRecord: (root, runDir) => ({
        dest: writeRecordPath(runDir),
        prepare: () => beginWriteRecordAttempt(runDir, { attemptId: "T" }),
        write: () => recordPlanPreImage(root, runDir, "notes/t.md"),
      }),
      writePreservedUntracked: (root, runDir) => ({
        dest: path.join(runDir, "apply", "preserved-untracked.json"),
        prepare: () => {},
        write: () => writePreservedUntracked(runDir, { paths: ["u.txt"], planTargets: [] }),
      }),
    };
    try {
      const completedCases = [];
      for (const [name, make] of Object.entries(writers)) {
        // The writer's failure with no ledger open, for comparison.
        const base = makeRunDir(`ac56b-${name}-noledger`);
        const w0 = make(base.root, base.runDir);
        w0.prepare();
        const noLedger = failingRename(w0.dest, false, w0.write);
        expect(noLedger.tmp, name).not.toBeNull();
        for (const rmFails of [false, true]) {
          const { root, runDir } = makeRunDir(`ac56b-${name}-${rmFails ? "rmfails" : "rmok"}`);
          open(root, runDir);
          try {
            const w = make(root, runDir);
            w.prepare();
            const got = failingRename(w.dest, rmFails, w.write);
            const label = `${name} (removal ${rmFails ? "fails" : "succeeds"})`;
            expect(got.tmp, label).not.toBeNull();
            // The writer fails as it does with no ledger open.
            expect({ threw: got.threw ?? null, returned: got.returned ?? null }, label).toEqual({ threw: noLedger.threw ?? null, returned: noLedger.returned ?? null });
            const tmpRel = path.relative(root, got.tmp).split(path.sep).join("/");
            expect(exists(got.tmp), label).toBe(rmFails);
            // Recorded absent: exempt only while nothing is there.
            if (!rmFails) expect(ledgerExemptionFor(runDir, tmpRel), label).toBe(true);
            fs.writeFileSync(got.tmp, got.bytes);
            expect(ledgerExemptionFor(runDir, tmpRel), label).toBe(false);
            completedCases.push(label);
          } finally {
            closeRunWriteLedger(runDir);
          }
        }
      }
      expect(completedCases).toEqual([
        "persistWriteRecord (removal succeeds)",
        "persistWriteRecord (removal fails)",
        "writePreservedUntracked (removal succeeds)",
        "writePreservedUntracked (removal fails)",
      ]);
    } finally {
      errSpy.mockRestore();
    }
  });
});

describe("two exec attempts on one run directory", () => {
  it("[WR16] failure mode A: run 2's rollback restores the between-runs bytes P2, not run 1's P1; run 1's record survives under apply/attempts/", async () => {
    const root = makeRepo("wr16");
    const runDir = writePlan(root, "wr16", [
      { action: "edit_file", path: "notes/x.md", content: "# x\n\nW1 run 1 output\n", title: "edit" },
      { action: "run_command", command: "node stray.mjs", title: "stray" },
    ]);
    const r1 = await runExecTool({ projectId: "wr", label: "wr16", skipTests: true });
    expect(r1.ok, JSON.stringify(r1)).toBe(false);
    expect(r1.error).toMatch(/Scope violation/);
    expect(readText(root, "notes/x.md")).toBe(P1);
    const run1AttemptId = recordOf(runDir).attemptId;
    expect(entryFor(runDir, "notes/x.md").preImageHash).toBe(sha(Buffer.from(P1)));

    // Between runs: a Governor note commit changes notes/x.md to P2.
    const P2 = "# x\n\nP2 committed between runs\n";
    fs.writeFileSync(path.join(root, "notes", "x.md"), P2);
    git(root, ["commit", "-q", "-am", "governor note commit"]);

    writePlan(root, "wr16", [
      { action: "edit_file", path: "notes/x.md", content: "# x\n\nW2 run 2 output\n", title: "edit" },
      { action: "run_command", command: "node stray.mjs", title: "stray" },
    ]);
    const r2 = await runExecTool({ projectId: "wr", label: "wr16", skipTests: true });
    expect(r2.ok, JSON.stringify(r2)).toBe(false);
    expect(r2.error).toMatch(/Scope violation/);
    expect(readText(root, "notes/x.md")).toBe(P2);
    expect(r2.rolledBack).toBe(true);

    // Run 1's record and pre-images are preserved, not deleted.
    expect(listAttempts(runDir)).toEqual([run1AttemptId]);
    const kept = path.join(attemptsDir(runDir), run1AttemptId);
    const keptRecord = JSON.parse(fs.readFileSync(path.join(kept, "write-record.json"), "utf8"));
    expect(keptRecord.attemptId).toBe(run1AttemptId);
    expect(keptRecord.entries.find((e) => e.target === "notes/x.md").preImageHash).toBe(sha(Buffer.from(P1)));
    expect(fs.readFileSync(path.join(kept, "pre-images", sha(Buffer.from(P1))), "utf8")).toBe(P1);
    expect(recordOf(runDir).attemptId).not.toBe(run1AttemptId);
  }, 180_000);

  it("[WR17] failure mode B: a file run 1 created and the operator then edited to K still exists and holds K after run 2's rollback", async () => {
    const root = makeRepo("wr17");
    const runDir = writePlan(root, "wr17", [
      { action: "create_file", path: "notes/y.md", content: "# y\n\nrun 1 created\n", title: "create" },
      { action: "run_command", command: "node touch-y.mjs", title: "touch" },
    ]);
    const r1 = await runExecTool({ projectId: "wr", label: "wr17", skipTests: true });
    expect(r1.ok, JSON.stringify(r1)).toBe(false);
    // Run 1 leaves notes/y.md behind (changed after the plan wrote it).
    expect(r1.leftBehind.map((l) => l.path)).toEqual(["notes/y.md"]);
    expect(entryFor(runDir, "notes/y.md").existed).toBe(false);

    // The operator keeps the file and edits it to K.
    const K = "# y\n\nK kept by the operator\n";
    fs.writeFileSync(path.join(root, "notes", "y.md"), K);
    git(root, ["add", "notes/y.md"]);
    git(root, ["commit", "-q", "-m", "keep y"]);

    writePlan(root, "wr17", [
      { action: "edit_file", path: "notes/y.md", content: "# y\n\nrun 2 output\n", title: "edit" },
      { action: "run_command", command: "node stray.mjs", title: "stray" },
    ]);
    const r2 = await runExecTool({ projectId: "wr", label: "wr17", skipTests: true });
    expect(r2.ok, JSON.stringify(r2)).toBe(false);
    expect(r2.error).toMatch(/Scope violation/);
    expect(exists(path.join(root, "notes", "y.md"))).toBe(true);
    expect(readText(root, "notes/y.md")).toBe(K);
    expect(entryFor(runDir, "notes/y.md").existed).toBe(true);
  }, 180_000);
});

describe("exec_threw carries the rollback outcome", () => {
  it("[WR18] Region 2: err carries rolledBack from deriveRolledBack, leftBehind, recovery and partialDiffPath, and a message suffix matching rolledBack", async () => {
    const root = makeRepo("wr18");
    const runDir = writePlan(root, "wr18", []);
    const ctx = region2Ctx(root, runDir);
    const err = new Error("boom in region 2");
    await recoverExecFailure(ctx, err);
    expect(rollback).toHaveBeenCalledTimes(1);
    const rb = ctx.rollbackResult;
    expect(rb).toBe(h.rollbacks[0].ret);
    expect(err.rolledBack).toBe(deriveRolledBack(rb));
    expect(err.rolledBack).toBe(true);
    expect(err.leftBehind).toEqual(rb.leftBehind);
    expect(err.recovery).toBe(rollbackRecoveryGuidance(rb));
    expect(err.partialDiffPath).toBe(rb.partialDiffPath ?? null);
    expect(err.message).toBe("boom in region 2 [rks.exec: rolled back]");
  }, 60_000);

  it("[WR19] Region 2 with a plan-written protected file left behind: rolledBack false, leftBehind names it, recovery non-null", async () => {
    const root = makeRepo("wr19");
    const runDir = writePlan(root, "wr19", [{ action: "create_file", path: "notes/a.md", content: "# a\n", title: "create" }]);
    const res = await runApplyTool({ projectId: "wr", label: "wr19", force: true });
    expect(res.ok, JSON.stringify(res)).toBe(true);
    fs.appendFileSync(path.join(root, "notes", "a.md"), "changed after the plan\n");

    const ctx = region2Ctx(root, runDir);
    const err = new Error("boom after apply");
    await recoverExecFailure(ctx, err);
    expect(deriveRolledBack(ctx.rollbackResult)).toBe(false);
    expect(err.rolledBack).toBe(false);
    expect(err.leftBehind.map((l) => l.path)).toEqual(["notes/a.md"]);
    expect(err.recovery).toEqual(expect.any(String));
    expect(err.recovery).toContain("notes/a.md");
    expect(err.message).toMatch(/^boom after apply \[rks\.exec: rollback did NOT fully restore the tree; left behind: notes\/a\.md; /);
    expect(err.message).not.toContain("[rks.exec: rolled back]");
    expect(exists(path.join(root, "notes", "a.md"))).toBe(true);
  }, 60_000);

  it("[WR20] Region 2 when rollback() throws: rolledBack false, leftBehind [], rollbackError set, false-branch suffix", async () => {
    const root = makeRepo("wr20");
    const runDir = writePlan(root, "wr20", []);
    vi.mocked(rollback).mockImplementationOnce(async () => { throw new Error("rollback exploded"); });
    const err = new Error("boom");
    const ret = await recoverExecFailure(region2Ctx(root, runDir), err);
    expect(typeof ret).toBe("boolean");
    expect(err.rolledBack).toBe(false);
    expect(err.leftBehind).toEqual([]);
    expect(err.rollbackError).toBe("rollback exploded");
    expect(err.recovery).toBe(rollbackRecoveryGuidance(null));
    expect(err.recovery).toEqual(expect.any(String));
    expect(err.message).toMatch(/^boom \[rks\.exec: rollback did NOT fully restore the tree; left behind: none; /);
  }, 60_000);

  it("[WR21] Regions 1 and 3 attach none of rolledBack, leftBehind, recovery, partialDiffPath, rollbackError and leave the message unchanged", async () => {
    const root = makeRepo("wr21");
    const runDir = writePlan(root, "wr21", []);
    // Region 1: finalized (even with a branch set).
    const e1 = new Error("region 1");
    await recoverExecFailure(region2Ctx(root, runDir, { finalized: true, branchName: "rks/x", guardrailsSession: { ok: true } }), e1);
    // Region 3: nothing mutated.
    const e3 = new Error("region 3");
    await recoverExecFailure(region2Ctx(root, runDir, { guardrailsSession: null }), e3);
    expect(rollback).not.toHaveBeenCalled();
    for (const [e, msg] of [[e1, "region 1"], [e3, "region 3"]]) {
      for (const f of ROLLBACK_FIELDS) expect(Object.prototype.hasOwnProperty.call(e, f), f).toBe(false);
      expect(e.message).toBe(msg);
    }
    // POSITIVE CONTROL: the same check sees the fields in Region 2.
    const e2 = new Error("region 2");
    await recoverExecFailure(region2Ctx(root, runDir), e2);
    expect(Object.prototype.hasOwnProperty.call(e2, "rolledBack")).toBe(true);
    expect(e2.message).not.toBe("region 2");
  }, 60_000);

  it("[WR22] a frozen error passed to recoverExecFailure in Region 2 does not throw from the attach", async () => {
    const root = makeRepo("wr22");
    const runDir = writePlan(root, "wr22", []);
    const frozen = Object.freeze(new Error("frozen"));
    let ret;
    await expect((async () => { ret = await recoverExecFailure(region2Ctx(root, runDir), frozen); })()).resolves.toBeUndefined();
    expect(typeof ret).toBe("boolean");
    expect(rollback).toHaveBeenCalledTimes(1);
    expect(frozen.message).toBe("frozen");
    expect(Object.prototype.hasOwnProperty.call(frozen, "rolledBack")).toBe(false);
    // CONTROL: an unfrozen error in the same scenario does receive the outcome.
    const open = new Error("open");
    await recoverExecFailure(region2Ctx(root, runDir), open);
    expect(open.rolledBack).toBe(deriveRolledBack(h.rollbacks[1].ret));
  }, 60_000);

  it("[WR23] recoverExecFailure in Region 2 still returns the phase-reset boolean", async () => {
    const root = makeRepo("wr23");
    const runDir = writePlan(root, "wr23", []);
    expect(phaseOf(root)).toBe("executing");
    const first = await recoverExecFailure(region2Ctx(root, runDir, { storyId: STORY }), new Error("one"));
    expect(first).toBe(true);
    expect(phaseOf(root)).toBe("arch-approved");
    const second = await recoverExecFailure(region2Ctx(root, runDir, { storyId: STORY }), new Error("two"));
    expect(second).toBe(false);
    expect(rollback).toHaveBeenCalledTimes(2);
  }, 60_000);
});

describe("messages follow the derived rolledBack", () => {
  it("[WR24] command_policy_changed: says the run rolled back only when rolledBack is true; otherwise points to recovery and leftBehind", async () => {
    // rolledBack true: the preCommand only widens the policy.
    const clean = makeRepo("wr24-clean", { preCommands: ["node widen.mjs"] });
    writePlan(clean, "wr24c", [{ action: "create_file", path: "notes/never.md", content: "x\n", title: "c" }], { problemId: STORY });
    const ok = await runExecTool({ projectId: "wr", label: "wr24c", skipTests: true });
    expect(ok.status, JSON.stringify(ok)).toBe("command_policy_changed");
    expect(ok.stage).toBe("pre_commands");
    expect(ok.rolledBack).toBe(true);
    expect(ok.message).toMatch(/and the run rolled back\.$/);
    expect(ok.message).not.toMatch(/did NOT fully restore/);

    // rolledBack false: rollback leaves a protected file (notes/pc.md) behind.
    const dirty = makeRepo("wr24-dirty", { preCommands: ["node widen-leave.mjs"] });
    writePlan(dirty, "wr24d", [{ action: "create_file", path: "notes/never.md", content: "x\n", title: "c" }], { problemId: STORY });
    const bad = await runExecTool({ projectId: "wr", label: "wr24d", skipTests: true });
    expect(bad.status, JSON.stringify(bad)).toBe("command_policy_changed");
    expect(bad.stage).toBe("pre_commands");
    expect(bad.rolledBack).toBe(false);
    // backlog.feat.guard-change-refused-before-build (TR150, AC53, ARCH finding L): widen-leave.mjs rewrote the write
    // record after rks_exec wrote it, so the record is reported first, with the tamper reason, and notes/pc.md, which
    // only the changed record names, follows it. Every other expectation [WR24] holds is unchanged.
    expect(bad.leftBehind.map((l) => l.path)).toEqual([".rks/runs/2026-11-08T00-00-00-000Z_wr24d/apply/write-record.json", "notes/pc.md"]);
    expect(bad.leftBehind[0].reason).toMatch(/changed after rks_exec wrote it/);
    expect(bad.leftBehind[0].reason).not.toMatch(/could not be parsed/);
    expect(bad.leftBehind[1].reason).toMatch(/named only by the changed (write )?record/);
    expect(bad.leftBehind[1].reason).toMatch(/rks_exec did not write it/);
    expect(bad.leftBehind[1].reason).toMatch(/not touched/);
    expect(exists(path.join(dirty, "notes", "pc.md"))).toBe(true);
    expect(bad.guardWritesLeftBehind ?? []).toEqual([]);
    expect(bad.recovery).toEqual(expect.any(String));
    expect(bad.message).not.toMatch(/the run rolled back/);
    expect(bad.message).toMatch(/rollback did NOT fully restore the tree; see recovery and leftBehind\.$/);
  }, 180_000);

  it("[WR25] protected_path_in_commit: says the run was rolled back only when rolledBack is true; otherwise points to recovery and leftBehind", async () => {
    // rolledBack true: a staged-only governance path, nothing else.
    const clean = makeRepo("wr25-clean");
    writePlan(clean, "wr25c", [
      { action: "create_file", path: "plan-created.txt", content: "created\n", title: "create" },
      { action: "run_command", command: "node stage-hook.mjs", title: "stage hook" },
    ]);
    const ok = await runExecTool({ projectId: "wr", label: "wr25c", skipTests: true });
    expect(ok.status, JSON.stringify(ok)).toBe("protected_path_in_commit");
    expect(ok.rolledBack).toBe(true);
    expect(ok.message).toMatch(/Nothing was committed; the run was rolled back\.$/);

    // rolledBack false: the plan-created notes/a.md is changed after the plan wrote it, so rollback leaves it.
    const dirty = makeRepo("wr25-dirty");
    writePlan(dirty, "wr25d", [
      { action: "create_file", path: "notes/a.md", content: "# a\n", title: "create" },
      { action: "run_command", command: "node touch-a.mjs", title: "touch" },
      { action: "run_command", command: "node stage-hook.mjs", title: "stage hook" },
    ]);
    const bad = await runExecTool({ projectId: "wr", label: "wr25d", skipTests: true });
    expect(bad.status, JSON.stringify(bad)).toBe("protected_path_in_commit");
    expect(bad.rolledBack).toBe(false);
    expect(bad.leftBehind.map((l) => l.path)).toEqual(["notes/a.md"]);
    expect(bad.message).not.toMatch(/the run was rolled back/);
    expect(bad.message).toMatch(/Nothing was committed; rollback did NOT fully restore the tree; see recovery and leftBehind\.$/);
  }, 180_000);
});

// backlog.feat.guard-change-refused-before-build (ship review finding 3): the run's telemetry day range is
// bounded. A clock that went backwards, an unreadable time or a span past TELEMETRY_SPAN_MAX_DAYS is a failed
// read, so the guard-write check reports an error (fail closed), never "nothing found".
describe("the guard-write check's telemetry day range is bounded", () => {
  const gitIn = (cwd, args) => {
    const r = spawnSync("git", args, { cwd, encoding: "utf8", timeout: 30_000 });
    if (r.error || r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.error?.message || r.stderr}`);
    return r.stdout;
  };
  function repo() {
    const root = makeTempDir("guard-telemetry-range");
    fs.writeFileSync(path.join(root, "a.txt"), "a\n");
    gitIn(root, ["init", "-q", "-b", "staging"]);
    for (const [k, v] of [["user.email", "test@example.com"], ["user.name", "Test User"], ["commit.gpgsign", "false"]]) gitIn(root, ["config", k, v]);
    gitIn(root, ["add", "-A"]);
    gitIn(root, ["commit", "-q", "-m", "base"]);
    return root;
  }

  it("telemetryEventFiles throws for a backwards clock, an unreadable time and an over-long span, and lists the day files otherwise", async () => {
    const { telemetryEventFiles, TELEMETRY_SPAN_MAX_DAYS } = await import("../../packages/mcp-rks/src/exec/backup.mjs");
    const root = repo();
    const now = Date.now();
    const day = 24 * 60 * 60 * 1000;
    expect(TELEMETRY_SPAN_MAX_DAYS).toBeGreaterThan(0);
    expect(() => telemetryEventFiles(root, now, now - 1000)).toThrow(/backwards/);
    expect(() => telemetryEventFiles(root, Number.NaN, now)).toThrow(/not readable/);
    expect(() => telemetryEventFiles(root, now - (TELEMETRY_SPAN_MAX_DAYS + 2) * day, now)).toThrow(/longer than/);
    // Positive control: a same-day range lists at least one file, and a two-day range at most three.
    expect(telemetryEventFiles(root, now, now).length).toBeGreaterThanOrEqual(1);
    expect(telemetryEventFiles(root, now - 2 * day, now).length).toBeLessThanOrEqual(4);
  });

  it("checkGuardWritesSinceBaseline returns an error, not an empty list, when the range is unbounded or backwards", async () => {
    const { captureGuardWriteBaseline, checkGuardWritesSinceBaseline, TELEMETRY_SPAN_MAX_DAYS } = await import("../../packages/mcp-rks/src/exec/backup.mjs");
    const root = repo();
    const baseline = captureGuardWriteBaseline(root);
    expect(baseline.error).toBeNull();
    // Positive control: the same baseline, unchanged, checks with no error.
    expect(checkGuardWritesSinceBaseline(root, baseline, { point: "final" }).error).toBeNull();
    const day = 24 * 60 * 60 * 1000;
    for (const startMs of [Date.now() - (TELEMETRY_SPAN_MAX_DAYS + 30) * day, Date.now() + 365 * day]) {
      const res = checkGuardWritesSinceBaseline(root, { ...baseline, startMs }, { point: "final" });
      expect(typeof res.error).toBe("string");
      expect(res.error.length).toBeGreaterThan(0);
    }
  });
});

// backlog.feat.guard-change-refused-before-build (ship review, four independent reviews): the guard-write
// git reads, restore and write-record trust. Each test runs on a real git repo in a temp dir; every spawn
// carries a timeout.
describe("guard-write reads, restore and write-record trust (ship review fixes)", () => {
  const backup = () => import("../../packages/mcp-rks/src/exec/backup.mjs");
  const git = (cwd, args) => {
    const r = spawnSync("git", args, { cwd, encoding: "utf8", timeout: 30_000 });
    if (r.error || r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.error?.message || r.stderr}`);
    return r.stdout;
  };
  function repo(files = {}) {
    const root = makeTempDir("guard-review-fix");
    for (const [rel, text] of Object.entries({ "base.txt": "base\n", ...files })) {
      fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
      fs.writeFileSync(path.join(root, rel), text);
    }
    git(root, ["init", "-q", "-b", "staging"]);
    for (const [k, v] of [["user.email", "test@example.com"], ["user.name", "Test User"], ["commit.gpgsign", "false"]]) git(root, ["config", k, v]);
    git(root, ["add", "-A"]);
    git(root, ["commit", "-q", "-m", "base"]);
    return root;
  }

  it("[B1] a guard file renamed away and committed, or staged as a rename, is seen under both names", async () => {
    const { captureGuardWriteBaseline, checkGuardWritesSinceBaseline } = await backup();
    const root = repo({ "CLAUDE.md": "# rules\n".repeat(20) });
    const baseline = captureGuardWriteBaseline(root);
    git(root, ["mv", "CLAUDE.md", "moved.md"]);
    const staged = checkGuardWritesSinceBaseline(root, baseline, { point: "final" });
    expect(staged.error).toBeNull();
    expect(staged.paths).toEqual(expect.arrayContaining(["CLAUDE.md", "moved.md"]));
    expect(staged.committedOrStaged).toEqual(expect.arrayContaining(["CLAUDE.md", "moved.md"]));
    git(root, ["commit", "-q", "-m", "rename"]);
    const committed = checkGuardWritesSinceBaseline(root, baseline, { point: "final" });
    expect(committed.error).toBeNull();
    expect(committed.committedOrStaged).toEqual(expect.arrayContaining(["CLAUDE.md", "moved.md"]));
  });

  it("[B2] a worktree rename of an intent-to-add file never splits a path into a bogus code and path", async () => {
    const { captureGuardWriteBaseline, checkGuardWritesSinceBaseline } = await backup();
    const root = repo({ "CLAUDE.md": "# rules\n".repeat(20) });
    const baseline = captureGuardWriteBaseline(root);
    fs.renameSync(path.join(root, "CLAUDE.md"), path.join(root, "other.md"));
    git(root, ["add", "-N", "other.md"]);
    const res = checkGuardWritesSinceBaseline(root, baseline, { point: "final" });
    expect(res.error).toBeNull();
    expect(res.paths).toEqual(expect.arrayContaining(["CLAUDE.md", "other.md"]));
    expect(res.paths.filter((p) => !["CLAUDE.md", "other.md"].includes(p))).toEqual([]);
  });

  it("[B5] restore pathspecs are literal: restoring a glob-shaped new file leaves other index entries alone", async () => {
    const { captureGuardWriteBaseline, restoreGuardWritesToBaseline } = await backup();
    const root = repo({ "a.txt": "a\n", "b.txt": "b\n" });
    const baseline = captureGuardWriteBaseline(root);
    fs.writeFileSync(path.join(root, "a.txt"), "a changed by the run\n");
    git(root, ["add", "a.txt"]);
    fs.writeFileSync(path.join(root, "[ab].txt"), "new\n");
    git(root, ["add", "[ab].txt"]);
    const rb = restoreGuardWritesToBaseline(root, ["[ab].txt"], baseline, { cleaned: true, leftBehind: [] });
    expect(rb.leftBehind).toEqual([]);
    expect(fs.existsSync(path.join(root, "[ab].txt"))).toBe(false);
    // Literal: a.txt and b.txt were not matched by the "[ab].txt" pathspec.
    expect(git(root, ["ls-files", "--", "a.txt", "b.txt"]).split("\n").filter(Boolean).sort()).toEqual(["a.txt", "b.txt"]);
    expect(git(root, ["diff", "--cached", "--name-only"]).trim()).toBe("a.txt");
  });

  it("[B6] restore never removes through a symlinked parent that leaves the project root", async () => {
    const { captureGuardWriteBaseline, restoreGuardWritesToBaseline } = await backup();
    const root = repo();
    const outside = makeTempDir("guard-review-outside");
    fs.writeFileSync(path.join(outside, "victim.txt"), "keep me\n");
    const baseline = captureGuardWriteBaseline(root);
    fs.symlinkSync(outside, path.join(root, "link"));
    const rb = restoreGuardWritesToBaseline(root, ["link/victim.txt"], baseline, { cleaned: true, leftBehind: [] });
    expect(fs.readFileSync(path.join(outside, "victim.txt"), "utf8")).toBe("keep me\n");
    expect(rb.cleaned).toBe(false);
    expect(rb.leftBehind.map((l) => l.path)).toEqual(["link/victim.txt"]);
    expect(rb.leftBehind[0].reason).toMatch(/outside the project root|symlink/);
    // Positive control: a plain new file in a real folder is removed.
    fs.mkdirSync(path.join(root, "dir"));
    fs.writeFileSync(path.join(root, "dir", "new.txt"), "x\n");
    const ok = restoreGuardWritesToBaseline(root, ["dir/new.txt"], baseline, { cleaned: true, leftBehind: [] });
    expect(ok.leftBehind).toEqual([]);
    expect(fs.existsSync(path.join(root, "dir", "new.txt"))).toBe(false);
  });

  /** A repo whose .gitignore ignores build/, with an ignored build/old.txt present at the baseline. */
  async function ignoredFolderFixture() {
    const { captureGuardWriteBaseline } = await backup();
    const root = repo({ ".gitignore": "build/\n" });
    fs.mkdirSync(path.join(root, "build"), { recursive: true });
    fs.writeFileSync(path.join(root, "build", "old.txt"), "old\n");
    const baseline = captureGuardWriteBaseline(root);
    expect(baseline.error).toBeNull();
    expect(baseline.ignored).toEqual(["build/"]);
    fs.writeFileSync(path.join(root, "build", "new.txt"), "new\n");
    fs.mkdirSync(path.join(root, "buildx"), { recursive: true });
    fs.writeFileSync(path.join(root, "buildx", "a"), "a\n");
    return { root, baseline };
  }

  it("[IG1] restore leaves a path inside an ignored folder entry behind with the ignored-path reason", async () => {
    const { restoreGuardWritesToBaseline } = await backup();
    const { root, baseline } = await ignoredFolderFixture();
    const rb = restoreGuardWritesToBaseline(root, ["build/new.txt"], baseline, { cleaned: true, leftBehind: [] });
    expect(rb.cleaned).toBe(false);
    expect(rb.leftBehind.map((l) => l.path)).toEqual(["build/new.txt"]);
    expect(rb.leftBehind[0].reason).toMatch(/ignored before the run/);
    expect(fs.existsSync(path.join(root, "build", "new.txt"))).toBe(true);
  });

  it("[IG2] restore does not treat a sibling sharing only the folder name prefix as inside the ignored folder", async () => {
    const { restoreGuardWritesToBaseline } = await backup();
    const { root, baseline } = await ignoredFolderFixture();
    const rb = restoreGuardWritesToBaseline(root, ["buildx/a"], baseline, { cleaned: true, leftBehind: [] });
    expect(rb.leftBehind).toEqual([]);
    expect(fs.existsSync(path.join(root, "buildx", "a"))).toBe(false);
  });

  it("[B7] a symlink dirty before the run and re-pointed by it is a change", async () => {
    const { captureGuardWriteBaseline, checkGuardWritesSinceBaseline } = await backup();
    const root = repo({ "t1.txt": "1\n", "t2.txt": "2\n", "t3.txt": "3\n" });
    fs.symlinkSync("t1.txt", path.join(root, "l"));
    git(root, ["add", "l"]);
    git(root, ["commit", "-q", "-m", "link"]);
    fs.rmSync(path.join(root, "l"));
    fs.symlinkSync("t2.txt", path.join(root, "l"));
    const baseline = captureGuardWriteBaseline(root);
    expect(Object.keys(baseline.dirty)).toContain("l");
    // Positive control: unchanged, it is not reported.
    expect(checkGuardWritesSinceBaseline(root, baseline, { point: "final" }).paths).not.toContain("l");
    fs.rmSync(path.join(root, "l"));
    fs.symlinkSync("t3.txt", path.join(root, "l"));
    expect(checkGuardWritesSinceBaseline(root, baseline, { point: "final" }).paths).toContain("l");
  });

  it("[B-nit] a later-day telemetry events file that already existed is held to its pre-run prefix", async () => {
    const { captureGuardWriteBaseline, checkGuardWritesSinceBaseline } = await backup();
    const { TelemetryStorage } = await import("@routekit/telemetry/storage");
    const root = repo();
    fs.writeFileSync(path.join(root, ".gitignore"), "");
    const tomorrow = new TelemetryStorage(root).getFilename(new Date(Date.now() + 24 * 60 * 60 * 1000));
    fs.mkdirSync(path.dirname(tomorrow), { recursive: true });
    fs.writeFileSync(tomorrow, '{"before":true}\n');
    const rel = path.relative(root, tomorrow).split(path.sep).join("/");
    const baseline = captureGuardWriteBaseline(root);
    expect(Object.keys(baseline.telemetry)).toContain(path.resolve(tomorrow));
    // The check runs a day later, so tomorrow's file is one the run could write.
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date(Date.now() + 24 * 60 * 60 * 1000));
      // Positive control: an append keeps the pre-run prefix, so it is exempt.
      fs.appendFileSync(tomorrow, '{"run":true}\n');
      expect(checkGuardWritesSinceBaseline(root, baseline, { point: "final" }).paths).not.toContain(rel);
      fs.writeFileSync(tomorrow, '{"rewritten":true}\n');
      expect(checkGuardWritesSinceBaseline(root, baseline, { point: "final" }).paths).toContain(rel);
    } finally {
      vi.useRealTimers();
    }
  });

  it("[B3, B8] the write record is read once, trust is checked first, and a changed record is never parsed as unparseable", async () => {
    const { openRunWriteLedger, closeRunWriteLedger, recordRunWrite, writeRecordPath, stampWriteRecordCompletion } = await backup();
    const root = repo();
    const runDir = path.join(root, ".rks", "runs", "r1");
    fs.mkdirSync(runDir, { recursive: true });
    openRunWriteLedger({ projectRoot: root, runDir });
    try {
      const file = writeRecordPath(runDir);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const bytes = JSON.stringify({ version: 1, entries: [] });
      fs.writeFileSync(file, bytes);
      expect(recordRunWrite(runDir, file, bytes).recorded).toBe(true);
      // B3: one read of the record for the trust check and the parse.
      const spy = vi.spyOn(fs, "readFileSync");
      const ok = stampWriteRecordCompletion(runDir, { commitId: "abc1234" });
      const recordReads = spy.mock.calls.filter((c) => path.resolve(String(c[0])) === path.resolve(file)).length;
      spy.mockRestore();
      expect(ok).toEqual({ ok: true });
      expect(recordReads).toBe(1);
      // B8: a record changed into unparseable text is refused as changed (trust first), not as unparseable.
      fs.writeFileSync(file, "{ not json");
      const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      const changed = stampWriteRecordCompletion(runDir, { commitId: "abc1234" });
      errSpy.mockRestore();
      expect(changed.ok).toBe(false);
      expect(changed.error).toBe("write_record_changed");
      expect(fs.readFileSync(file, "utf8")).toBe("{ not json");
    } finally {
      closeRunWriteLedger(runDir);
    }
  });
});
