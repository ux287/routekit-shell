// backlog.fix.failed-git-status-reads-as-clean-tree: rks_exec when `git status --porcelain` fails, on
// a real temp git repo. child_process is a pass-through that fails only that exact command, only for
// the fixture root. The harness follows tests/integration/exec-backup-push-timeout.test.mjs. Every
// fixture spawn is bounded.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { makeTempDir } from "../helpers/tmp.mjs";
import { parseFrontmatter } from "../../packages/mcp-rks/src/shared/frontmatter.mjs";
import { noteSubjectDigest } from "../../packages/mcp-rks/src/workflow/arch-verdict.mjs";

// when: "first" fails every check; "afterBackup" and "afterWrite" fail one later check.
const fault = vi.hoisted(() => ({ root: null, answer: null, when: null, injected: 0, pushes: 0 }));
const h = vi.hoisted(() => ({ root: null }));

vi.mock("child_process", async (importOriginal) => {
  const actual = await importOriginal();
  const { realpathSync, existsSync } = await import("node:fs");
  const real = (p) => { try { return realpathSync(p); } catch { return p; } };
  const forRoot = (opts) => Boolean(fault.root && opts?.cwd && real(opts.cwd) === real(fault.root));
  const due = () => {
    if (!fault.answer) return false;
    if (fault.when === "first") return true;
    if (fault.injected > 0) return false;
    return fault.when === "afterBackup" ? fault.pushes > 0 : existsSync(`${fault.root}/applied.txt`);
  };
  return {
    ...actual,
    spawnSync: (cmd, args, opts) => {
      if (cmd !== "git" || !Array.isArray(args) || !forRoot(opts)) return actual.spawnSync(cmd, args, opts);
      if (args.includes("stash") && args.includes("push")) fault.pushes += 1;
      if (args.join(" ") === "status --porcelain" && due()) {
        fault.injected += 1;
        return fault.answer;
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

const { runExecTool } = await import("../../packages/mcp-rks/src/server/exec.mjs");
const { guardrailsOn } = await import("../../packages/mcp-rks/src/server/guardrails-audit.mjs");

const GIT_TIMEOUT = 15_000;
const TEST_TIMEOUT = 120_000;
const STORY = "backlog.fix.exec-status-failure-fixture";
const APPLIED = "applied.txt";
const LOCK = "package-lock.json";
// Under the gitignored .rks/, so neither the stash nor git clean can remove it.
const MARKER = ".rks/pre-marker.txt";
const POLICY = [
  "command_policy:",
  '  auto_execute: ["node pre-marker.mjs"]',
  '  execute_with_plan_approval: ["git checkout"]',
  '  require_explicit_confirmation: ["rm"]',
  "",
].join("\n");

const spawnError = (code, rest) => ({ pid: 0, signal: null, stderr: "", output: null, ...rest, error: Object.assign(new Error(`spawnSync git ${code}`), { code }) });
const EXIT_128 = { pid: 0, status: 128, signal: null, stdout: "", stderr: "fatal: injected index failure\n", output: null };
// [label, answer of `git status --porcelain`, the cause the error must carry]
const FAULTS = [
  ["exit", EXIT_128, "injected index failure"],
  ["killed", { pid: 0, status: null, signal: "SIGKILL", stdout: "", stderr: "", output: null }, "SIGKILL"],
  ["not-started", spawnError("ENOENT", { status: null, stdout: null, stderr: null }), "ENOENT"],
  ["too-large", spawnError("ENOBUFS", { status: null, signal: "SIGTERM", stdout: "?? bulk/\n" }), "ENOBUFS"],
];

function git(dir, args) {
  const r = spawnSync("git", args, { cwd: dir, encoding: "utf8", timeout: GIT_TIMEOUT });
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
  return r.stdout;
}

const dirs = [];

/** A temp repo on staging: an ARCH-approved story with one preCommand, plus a modified lockfile that
 * the dirty-tree gate admits and the backup stashes. */
function makeRepo(tag) {
  const root = fs.realpathSync(makeTempDir(`exec-status-fails-${tag}`));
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
  fs.writeFileSync(path.join(root, LOCK), '{"name":"operator-edit"}\n');
  h.root = root;
  return root;
}

/** Writes a one-step plan, arms the fault and runs rks_exec. A throw is folded into the outcome. */
async function runWith(root, label, faults) {
  const runDir = path.join(root, ".rks", "runs", `2026-12-13T00-00-00-000Z_${label}`);
  fs.mkdirSync(runDir, { recursive: true });
  const steps = [{ action: "create_file", path: APPLIED, content: "applied by the plan\n", title: "create applied file" }];
  fs.writeFileSync(path.join(runDir, "plan.json"), JSON.stringify({ slug: label, status: "executable", steps, problemId: STORY }, null, 2));
  fs.writeFileSync(path.join(runDir, "run.json"), JSON.stringify({ projectId: "exec-status-fails", timestamps: {}, telemetry: { outcome: "planned" } }));
  Object.assign(fault, { injected: 0, pushes: 0 }, faults, { root });
  try {
    return await runExecTool({ projectId: "exec-status-fails", label, skipTests: true });
  } catch (err) {
    return { ok: false, threw: String(err?.message || err) };
  } finally {
    fault.root = null;
  }
}

const exists = (root, rel) => fs.existsSync(path.join(root, rel));
const branches = (root) => git(root, ["branch", "--format=%(refname:short)"]).split("\n").filter(Boolean);

let errSpy;
let warnSpy;

beforeEach(() => {
  h.root = null;
  Object.assign(fault, { root: null, answer: null, when: null, injected: 0, pushes: 0 });
  errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  fault.root = null;
  errSpy.mockRestore();
  warnSpy.mockRestore();
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

describe("rks_exec stops when git status fails", () => {
  it("at the first check: no branch, no backup, no preCommand and no file change", async () => {
    const rows = [];
    for (const [label, answer, cause] of FAULTS) {
      const root = makeRepo(label);
      const result = await runWith(root, label, { answer, when: "first" });
      const text = result.threw ?? JSON.stringify(result);
      rows.push([label, result.ok, text.includes("status"), text.includes(cause), branches(root), fault.pushes, exists(root, MARKER), exists(root, APPLIED)]);
    }
    expect(rows).toEqual(FAULTS.map(([label]) => [label, false, true, true, ["staging"], 0, false, false]));
  }, TEST_TIMEOUT);

  it("after the backup: exec fails with that error", async () => {
    const root = makeRepo("after-backup");
    const result = await runWith(root, "after-backup", { answer: EXIT_128, when: "afterBackup" });
    const text = result.threw ?? JSON.stringify(result);
    expect(fault.injected).toBe(1);
    expect(result.ok).toBe(false);
    expect(text).toContain("status");
    expect(text).toContain("injected index failure");
  }, TEST_TIMEOUT);

  it("after a plan step wrote a file: exec fails with that error", async () => {
    const root = makeRepo("after-write");
    guardrailsOn.mockClear();
    const result = await runWith(root, "after-write", { answer: EXIT_128, when: "afterWrite" });
    const text = result.threw ?? JSON.stringify(result);
    expect(fault.injected).toBe(1);
    expect(result.ok).toBe(false);
    expect(text).toContain("status");
    expect(text).toContain("injected index failure");
    // Exec had turned guardrails off before this step; the failure must turn them back on.
    expect(guardrailsOn).toHaveBeenCalled();
  }, TEST_TIMEOUT);

  it("control: with a working git status the same fixture passes the check", async () => {
    const root = makeRepo("healthy");
    await runWith(root, "healthy", {});
    expect(fault.injected).toBe(0);
    expect(fault.pushes).toBeGreaterThan(0);
    expect(exists(root, MARKER)).toBe(true);
  }, TEST_TIMEOUT);
});
