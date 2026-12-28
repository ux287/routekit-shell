// backlog.fix.rungit-and-backup-git-spawns-unbounded (AC8, AC9): rks_exec when the backup stash push
// or the exec base-commit read times out, on a real temp git repo. child_process is a pass-through
// that injects one fault for the fixture root and counts the stash and cleanup spawns. The harness
// follows tests/integration/stash-ref-read-error-not-absent.test.mjs, and the preCommand fixture
// follows tests/integration/exec-command-policy-integrity.test.mjs. Every fixture spawn is bounded.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { makeTempDir } from "../helpers/tmp.mjs";
import { parseFrontmatter } from "../../packages/mcp-rks/src/shared/frontmatter.mjs";
import { noteSubjectDigest } from "../../packages/mcp-rks/src/workflow/arch-verdict.mjs";

const fault = vi.hoisted(() => ({ root: null, push: null, afterRead: false, baseRead: null, pushes: 0, applies: 0, drops: 0, cleans: 0, dotCheckouts: 0, baseReads: 0 }));
const h = vi.hoisted(() => ({ root: null }));
const stepHooks = vi.hoisted(() => ({ preImages: 0, postWrites: 0 }));

vi.mock("child_process", async (importOriginal) => {
  const actual = await importOriginal();
  const { realpathSync } = await import("node:fs");
  const real = (p) => { try { return realpathSync(p); } catch { return p; } };
  const forRoot = (opts) => Boolean(fault.root && opts?.cwd && real(opts.cwd) === real(fault.root));
  const failed = (status, stderr) => ({ pid: 0, status, signal: null, stdout: "", stderr, output: [null, "", stderr] });
  const timedOut = () => ({
    pid: 0, status: null, signal: "SIGTERM", stdout: "", stderr: "", output: [null, "", ""],
    error: Object.assign(new Error("spawnSync git ETIMEDOUT"), { code: "ETIMEDOUT" }),
  });
  return {
    ...actual,
    spawnSync: (cmd, args, opts) => {
      if (cmd !== "git" || !Array.isArray(args) || !forRoot(opts)) return actual.spawnSync(cmd, args, opts);
      if (args.includes("stash") && args.includes("push")) {
        fault.pushes += 1;
        if (fault.push === "timeoutNothingDone") return timedOut();
        if (fault.push === "status1") return failed(1, "injected backup push failure");
        if (fault.push === "timeoutAfterEntry") {
          actual.spawnSync(cmd, args, opts);
          return timedOut();
        }
      }
      if (args.includes("stash") && args.includes("apply")) fault.applies += 1;
      if (args.includes("stash") && args.includes("drop")) fault.drops += 1;
      if (args.includes("clean") && args.includes("-fd")) fault.cleans += 1;
      if (args.includes("checkout") && args.includes("--") && args.includes(".")) fault.dotCheckouts += 1;
      if (args.includes("rev-parse") && args.includes("refs/stash") && fault.afterRead && fault.pushes > 0) {
        return failed(128, "injected refs/stash read failure");
      }
      // The exec base-commit read is the first exact two-argument rev-parse HEAD after the push.
      if (args.length === 2 && args[0] === "rev-parse" && args[1] === "HEAD" && fault.baseRead && fault.pushes > 0 && fault.baseReads === 0) {
        fault.baseReads += 1;
        return fault.baseRead === "timeout" ? timedOut() : failed(128, "injected base commit failure");
      }
      return actual.spawnSync(cmd, args, opts);
    },
  };
});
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
vi.mock("../../packages/mcp-rks/src/exec/backup.mjs", async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    recordPlanPreImage: (...args) => { stepHooks.preImages += 1; return actual.recordPlanPreImage(...args); },
    recordPlanPostWrite: (...args) => { stepHooks.postWrites += 1; return actual.recordPlanPostWrite(...args); },
  };
});

const { runExecTool } = await import("../../packages/mcp-rks/src/server/exec.mjs");
const { rollback } = await import("../../packages/mcp-rks/src/server/test-runner.mjs");

const GIT_TIMEOUT = 15_000;
const TEST_TIMEOUT = 120_000;
const TIMEOUT_RE = /timed? ?out/i;
// Node's own spawn error text also matches TIMEOUT_RE, so it is removed before matching.
const own = (text) => String(text).split("spawnSync git ETIMEDOUT").join("");
const STORY = "backlog.fix.backup-push-timeout-fixture";
const APPLIED = "applied.txt";
const LOCK = "package-lock.json";
const LOCK_DIRTY = '{"name":"operator-edit"}\n';
const PORT = ".dendron.port";
const PORT_BYTES = "3005\n";
// Under the gitignored .rks/, so neither the stash nor git clean can remove it.
const MARKER = ".rks/pre-marker.txt";
const POLICY = [
  "command_policy:",
  '  auto_execute: ["node pre-marker.mjs"]',
  '  execute_with_plan_approval: ["git checkout"]',
  '  require_explicit_confirmation: ["rm"]',
  "",
].join("\n");

function git(dir, args) {
  const r = spawnSync("git", args, { cwd: dir, encoding: "utf8", timeout: GIT_TIMEOUT });
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
  return r.stdout;
}

const dirs = [];

/** A temp repo on staging: an ARCH-approved story with one preCommand, plus two runtime artifacts the
 * dirty-tree gate admits (a modified tracked package-lock.json and an untracked .dendron.port). */
function makeRepo(tag) {
  const root = fs.realpathSync(makeTempDir(`backup-push-timeout-${tag}`));
  dirs.push(root);
  fs.mkdirSync(path.join(root, ".routekit"), { recursive: true });
  fs.mkdirSync(path.join(root, "notes"), { recursive: true });
  fs.writeFileSync(path.join(root, ".routekit", "command-policy.yaml"), POLICY);
  fs.writeFileSync(path.join(root, ".gitignore"), ".rks/\n");
  fs.writeFileSync(path.join(root, LOCK), "{}\n");
  fs.writeFileSync(path.join(root, "pre-marker.mjs"), `import fs from "node:fs";\nfs.writeFileSync(${JSON.stringify(MARKER)}, "ran\\n");\n`);
  // backlog.feat.guard-change-refused-before-build (AC4): a target that is not a guard, before the digest is computed.
  const note = `---\nid: "${STORY}"\ntitle: "fixture"\nphase: "executing"\ntargetFiles:\n  - path: "src/fixture.js"\n    op: "edit"\npreCommands: ["node pre-marker.mjs"]\n---\n\nbody\n`;
  const subject = noteSubjectDigest(parseFrontmatter(note));
  fs.writeFileSync(
    path.join(root, "notes", `${STORY}.md`),
    note.replace("\n---\n\nbody", `\narch_verdict: "approved"\narch_subject: "${subject}"\narch_subject_version: "2"\n---\n\nbody`),
  );
  git(root, ["init", "-q", "-b", "staging"]);
  git(root, ["config", "user.email", "fixture@example.com"]);
  git(root, ["config", "user.name", "Fixture"]);
  git(root, ["config", "commit.gpgsign", "false"]);
  git(root, ["config", "core.hooksPath", ".git/hooks"]);
  git(root, ["add", "-A"]);
  git(root, ["commit", "-q", "-m", "init"]);
  fs.writeFileSync(path.join(root, LOCK), LOCK_DIRTY);
  fs.writeFileSync(path.join(root, PORT), PORT_BYTES);
  h.root = root;
  return root;
}

/** Writes a one-step plan, arms the fault and runs rks_exec. A throw is folded into the outcome. */
async function runWith(root, label, faults) {
  const runDir = path.join(root, ".rks", "runs", `2026-12-12T00-00-00-000Z_${label}`);
  fs.mkdirSync(runDir, { recursive: true });
  const steps = [{ action: "create_file", path: APPLIED, content: "applied by the plan\n", title: "create applied file" }];
  fs.writeFileSync(path.join(runDir, "plan.json"), JSON.stringify({ slug: label, status: "executable", steps, problemId: STORY }, null, 2));
  fs.writeFileSync(path.join(runDir, "run.json"), JSON.stringify({ projectId: "backup-push-timeout", timestamps: {}, telemetry: { outcome: "planned" } }));
  Object.assign(fault, faults, { root });
  try {
    return await runExecTool({ projectId: "backup-push-timeout", label, skipTests: true });
  } catch (err) {
    return { ok: false, threw: String(err?.message || err) };
  } finally {
    fault.root = null;
  }
}

const stashShas = (root) => git(root, ["stash", "list", "--format=%H"]).split("\n").filter(Boolean);
const read = (root, rel) => fs.readFileSync(path.join(root, rel), "utf8");
const exists = (root, rel) => fs.existsSync(path.join(root, rel));
const artifacts = (root) => [read(root, LOCK), exists(root, PORT) ? read(root, PORT) : null];
const skippedSentence = (result) =>
  String(result.recovery).split(/(?<=\.)\s+/).find((s) => /clean-?up was skipped/i.test(s)) ?? "";
const progress = (root) => ({ marker: exists(root, MARKER), applied: exists(root, APPLIED), preImages: stepHooks.preImages, postWrites: stepHooks.postWrites });
const NOTHING_RAN = { marker: false, applied: false, preImages: 0, postWrites: 0 };

let errSpy;
let warnSpy;
const logLines = () => [...errSpy.mock.calls, ...warnSpy.mock.calls].map((c) => c.map(String).join(" "));

beforeEach(() => {
  h.root = null;
  Object.assign(fault, { root: null, push: null, afterRead: false, baseRead: null, pushes: 0, applies: 0, drops: 0, cleans: 0, dotCheckouts: 0, baseReads: 0 });
  Object.assign(stepHooks, { preImages: 0, postWrites: 0 });
  errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  fault.root = null;
  errSpy.mockRestore();
  warnSpy.mockRestore();
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

describe("rks_exec refuses when the backup stash push times out", () => {
  it("no entry created: named refusal, nothing runs, and the unbacked files survive", async () => {
    const root = makeRepo("none");
    const result = await runWith(root, "none", { push: "timeoutNothingDone" });
    expect(fault.pushes).toBe(1);
    expect(result.ok, JSON.stringify(result)).toBe(false);
    expect(result.status).toBe("backup_stash_timed_out");
    expect(result.error).toBe("exec.backup_stash_timed_out");
    expect(own(result.message)).toMatch(TIMEOUT_RE);
    expect(result.message).toContain("git stash list");
    expect(result.rolledBack).toBe(false);
    expect([fault.dotCheckouts, fault.cleans]).toEqual([0, 0]);
    expect(artifacts(root)).toEqual([LOCK_DIRTY, PORT_BYTES]);
    expect(progress(root)).toEqual(NOTHING_RAN);
    expect(stashShas(root)).toEqual([]);
    expect(logLines().filter((l) => l.includes("(nothing to stash)"))).toEqual([]);
  }, TEST_TIMEOUT);

  it("no entry created: recovery gives the timed-out push as the reason cleanup was skipped", async () => {
    const root = makeRepo("recovery");
    const result = await runWith(root, "recovery", { push: "timeoutNothingDone" });
    const sentence = skippedSentence(result);
    expect(own(sentence)).toMatch(TIMEOUT_RE);
    expect(sentence).toMatch(/push/i);
    expect(result.recovery).not.toContain("refs/stash could not be read");
  }, TEST_TIMEOUT);

  it("entry created: the work is restored, the entry is kept and its SHA is in the result", async () => {
    const root = makeRepo("entry");
    const result = await runWith(root, "entry", { push: "timeoutAfterEntry" });
    const shas = stashShas(root);
    expect(shas).toHaveLength(1);
    expect(result.status, JSON.stringify(result)).toBe("backup_stash_timed_out");
    expect(result.rolledBack).toBe(false);
    expect(JSON.stringify(result)).toContain(shas[0]);
    expect([fault.applies, fault.drops]).toEqual([1, 0]);
    expect([fault.dotCheckouts, fault.cleans]).toEqual([0, 0]);
    expect(artifacts(root)).toEqual([LOCK_DIRTY, PORT_BYTES]);
    expect(progress(root)).toEqual(NOTHING_RAN);
    expect(own(skippedSentence(result))).toMatch(TIMEOUT_RE);
  }, TEST_TIMEOUT);

  it("refs/stash unreadable after the push: the timeout refusal wins and no cleanup runs", async () => {
    const root = makeRepo("unreadable");
    const result = await runWith(root, "unreadable", { push: "timeoutAfterEntry", afterRead: true });
    expect(result.status, JSON.stringify(result)).toBe("backup_stash_timed_out");
    expect(result.error).toBe("exec.backup_stash_timed_out");
    expect(result.rolledBack).toBe(false);
    expect(result.message).toContain("git stash list");
    expect([fault.applies, fault.drops]).toEqual([0, 0]);
    expect([fault.dotCheckouts, fault.cleans]).toEqual([0, 0]);
    expect(stashShas(root)).toHaveLength(1);
    expect(progress(root)).toEqual(NOTHING_RAN);
    const sentence = skippedSentence(result);
    expect(own(sentence)).toMatch(TIMEOUT_RE);
    expect(sentence).not.toContain("refs/stash could not be read");
  }, TEST_TIMEOUT);

  it("a push that fails without a timeout continues as today", async () => {
    const root = makeRepo("status1");
    const result = await runWith(root, "status1", { push: "status1" });
    expect(fault.pushes).toBe(1);
    expect(result.status).not.toBe("backup_stash_timed_out");
    expect(exists(root, MARKER)).toBe(true);
    expect(stepHooks.preImages).toBeGreaterThan(0);
  }, TEST_TIMEOUT);
});

describe("rollback logs a partial diff it could not capture", () => {
  it("writes the capture error to the log", async () => {
    const root = makeRepo("diff");
    const runDir = path.join(root, ".rks", "runs", "partial-diff");
    fs.mkdirSync(runDir, { recursive: true });
    // A file where the diagnostics directory belongs makes the capture fail.
    fs.writeFileSync(path.join(runDir, "diagnostics"), "not a directory\n");
    const result = await rollback(root, { runDir, backupMeta: null, projectId: "backup-push-timeout", reason: "fixture" });
    expect(result.partialDiffPath).toBeNull();
    const lines = logLines().filter((l) => /partial diff/i.test(l));
    expect(lines.join("\n")).toMatch(/EEXIST|ENOTDIR/);
  }, TEST_TIMEOUT);
});

describe("rks_exec base-commit read", () => {
  it("a timeout fails exec before any preCommand or plan step", async () => {
    const root = makeRepo("base-timeout");
    const result = await runWith(root, "base-timeout", { baseRead: "timeout" });
    const text = JSON.stringify(result);
    expect(fault.baseReads).toBe(1);
    expect(result.ok).toBe(false);
    expect(own(text)).toMatch(/rev-parse[^"]*timed? ?out|timed? ?out[^"]*rev-parse/i);
    expect(progress(root)).toEqual(NOTHING_RAN);
  }, TEST_TIMEOUT);

  it("a non-timeout failure is logged and exec continues as today", async () => {
    const root = makeRepo("base-status");
    await runWith(root, "base-status", { baseRead: "status128" });
    expect(fault.baseReads).toBe(1);
    expect(logLines().filter((l) => l.includes("could not record the exec base commit"))).toHaveLength(1);
    expect(exists(root, MARKER)).toBe(true);
    expect(stepHooks.preImages).toBeGreaterThan(0);
  }, TEST_TIMEOUT);
});
