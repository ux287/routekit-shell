/**
 * backlog.fix.exec-staging-failure-refuses-commit: a failed exec staging step refuses the commit and
 * rolls back, keeping git's error. Real git in temp repos. loadContext, embedScopedFiles and the
 * guardrails toggles are mocked as in exec-commit-protected-paths.test.mjs. stageExplicitFiles,
 * runGitCommit and rollback are pass-through spies unless a test injects a fault.
 * Every git spawn, here and in the fixture scripts, passes timeout: GIT_TIMEOUT.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { makeTempDir } from "../helpers/tmp.mjs";

const h = vi.hoisted(() => ({ root: null, stageFault: null }));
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
vi.mock("../../packages/mcp-rks/src/server/git/git-workflow.mjs", async (importOriginal) => {
  const orig = await importOriginal();
  return {
    ...orig,
    stageExplicitFiles: vi.fn((...args) => (h.stageFault ? h.stageFault(...args) : orig.stageExplicitFiles(...args))),
    runGitCommit: vi.fn((...args) => orig.runGitCommit(...args)),
  };
});
vi.mock("../../packages/mcp-rks/src/server/test-runner.mjs", async (importOriginal) => {
  const orig = await importOriginal();
  return { ...orig, rollback: vi.fn((...args) => orig.rollback(...args)) };
});

const { runExecTool } = await import("../../packages/mcp-rks/src/server/exec.mjs");
const workflow = await import("../../packages/mcp-rks/src/server/git/git-workflow.mjs");
const { rollback } = await import("../../packages/mcp-rks/src/server/test-runner.mjs");
const realWorkflow = await vi.importActual("../../packages/mcp-rks/src/server/git/git-workflow.mjs");

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");
const EXEC_SRC = fs.readFileSync(path.join(REPO_ROOT, "packages/mcp-rks/src/server/exec.mjs"), "utf8");
const WORKFLOW_SRC = fs.readFileSync(path.join(REPO_ROOT, "packages/mcp-rks/src/server/git/git-workflow.mjs"), "utf8");

const GIT_TIMEOUT = 15_000;
const git = (root, args) => {
  const r = spawnSync("git", args, { cwd: root, encoding: "utf8", timeout: GIT_TIMEOUT });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout;
};
const stagedNames = (root) => git(root, ["diff", "--cached", "--name-only"]).split("\n").filter(Boolean);
const execCommitSubjects = (root) => git(root, ["log", "--all", "--format=%s"]).split("\n").filter((s) => s.includes("feat(exec)"));
const execCommitSha = (root) => git(root, ["log", "--all", "--format=%H %s"]).split("\n").find((l) => l.includes("feat(exec)"))?.split(" ")[0];

const POLICY_REL = ".routekit/command-policy.yaml";
const spawnLine = (args) => `spawnSync("git", ${JSON.stringify(args)}, { timeout: ${GIT_TIMEOUT}, stdio: "ignore" });`;
const HEAD = ['import fs from "node:fs";', 'import { spawnSync } from "node:child_process";'];
const SCRIPTS = {
  "stage-hook.mjs": [...HEAD, 'fs.mkdirSync(".routekit/hooks", { recursive: true });', 'fs.writeFileSync(".routekit/hooks/x.mjs", "export default 1;\\n");', spawnLine(["add", ".routekit/hooks/x.mjs"]), ""].join("\n"),
  "touch-a.mjs": 'import fs from "node:fs";\nfs.appendFileSync("notes/a.md", "touched\\n");\n',
  "rm-old.mjs": [...HEAD, spawnLine(["rm", "-q", "old.txt"]), ""].join("\n"),
};
const POLICY = [
  "command_policy:",
  `  auto_execute: [${Object.keys(SCRIPTS).map((n) => JSON.stringify(`node ${n}`)).join(", ")}]`,
  '  execute_with_plan_approval: ["git add", "git commit"]',
  '  require_explicit_confirmation: ["rm"]',
  "",
].join("\n");

const STORY = "backlog.fix.staging-fixture";
const cleanup = [];

function makeRepo(tag, { gitignore = ".rks/*\n!.rks/plans/\n", note = false, extra = {} } = {}) {
  const root = makeTempDir(`exec-staging-${tag}`);
  cleanup.push(root);
  fs.mkdirSync(path.join(root, ".routekit"), { recursive: true });
  fs.writeFileSync(path.join(root, POLICY_REL), POLICY);
  for (const [name, text] of Object.entries(SCRIPTS)) fs.writeFileSync(path.join(root, name), text);
  fs.writeFileSync(path.join(root, ".gitignore"), gitignore);
  fs.writeFileSync(path.join(root, "old.txt"), "old\n");
  for (const [rel, text] of Object.entries(extra)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), text);
  }
  if (note) {
    // backlog.feat.guard-change-refused-before-build (AC4): a story with no readable targetFiles is refused before any
    // step (guard_targets_unreadable), so the fixture story names the plan's own non-guard targets.
    fs.mkdirSync(path.join(root, "notes"), { recursive: true });
    fs.writeFileSync(path.join(root, "notes", `${STORY}.md`), `---\nid: "${STORY}"\ntitle: "fixture"\nphase: "executing"\ntargetFiles:\n  - "plan-created.txt"\n  - "cfg/a.yaml"\n  - "old.txt"\n---\n\nbody\n`);
  }
  git(root, ["init", "-q", "-b", "staging"]);
  git(root, ["config", "user.email", "t@t"]);
  git(root, ["config", "user.name", "t"]);
  git(root, ["config", "commit.gpgsign", "false"]);
  git(root, ["config", "core.hooksPath", ".git/hooks"]);
  git(root, ["add", "-A"]);
  for (const rel of Object.keys(extra)) git(root, ["add", "-f", "--", rel]);
  git(root, ["commit", "-q", "-m", "baseline"]);
  h.root = root;
  return root;
}

function writePlan(root, label, steps, extra = {}) {
  const runDir = path.join(root, ".rks", "runs", `2026-12-15T00-00-00-000Z_${label}`);
  fs.mkdirSync(runDir, { recursive: true });
  fs.writeFileSync(path.join(runDir, "plan.json"), JSON.stringify({ slug: label, status: "executable", steps, ...extra }, null, 2));
  fs.writeFileSync(path.join(runDir, "run.json"), JSON.stringify({ projectId: "exec-staging", timestamps: {}, telemetry: { outcome: "planned" } }));
  return label;
}

const CREATE = { action: "create_file", path: "plan-created.txt", content: "created\n", title: "create" };
const runCmd = (command, extra = {}) => ({ action: "run_command", command, title: `run ${command}`, ...extra });
const FAULT = "fatal: pathspec 'plan-created.txt' did not match any files";
const archiveFiles = (root) => (fs.existsSync(path.join(root, ".rks", "plans")) ? fs.readdirSync(path.join(root, ".rks", "plans")) : []);

let errSpy;
beforeEach(() => {
  h.root = null;
  h.stageFault = null;
  vi.mocked(workflow.runGitCommit).mockClear();
  vi.mocked(rollback).mockClear();
  errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  errSpy?.mockRestore();
  for (const p of cleanup.splice(0)) {
    try { fs.rmSync(p, { recursive: true, force: true }); } catch { /* best effort */ }
  }
});

describe("exec staging failure refuses the commit", () => {
  it("an injected staging failure returns ok false, status staging_failed, error exec.staging_failed", async () => {
    const root = makeRepo("refuse");
    h.stageFault = () => ({ ok: false, error: FAULT });
    const result = await runExecTool({ projectId: "exec-staging", label: writePlan(root, "refuse", [CREATE]), skipTests: true });
    expect(result.ok, JSON.stringify(result)).toBe(false);
    expect(result.status).toBe("staging_failed");
    expect(result.error).toBe("exec.staging_failed");
  }, 120_000);

  it("no exec commit exists on any branch and the base branch HEAD is the exec base commit", async () => {
    const root = makeRepo("nocommit");
    const baseHead = git(root, ["rev-parse", "staging"]).trim();
    h.stageFault = () => ({ ok: false, error: FAULT });
    const result = await runExecTool({ projectId: "exec-staging", label: writePlan(root, "nocommit", [CREATE]), skipTests: true });
    expect(result.status, JSON.stringify(result)).toBe("staging_failed");
    expect(execCommitSubjects(root)).toEqual([]);
    expect(git(root, ["rev-parse", "staging"]).trim()).toBe(baseHead);
  }, 120_000);

  it("a staging function that throws yields the same refusal with stagingError equal to the thrown message", async () => {
    const root = makeRepo("throws");
    h.stageFault = () => { throw new Error("git add exploded"); };
    const result = await runExecTool({ projectId: "exec-staging", label: writePlan(root, "throws", [CREATE]), skipTests: true });
    expect(result.ok, JSON.stringify(result)).toBe(false);
    expect(result.status).toBe("staging_failed");
    expect(result.stagingError).toBe("git add exploded");
  }, 120_000);

  it("stagingError is the staging outcome's error text, byte for byte", async () => {
    const root = makeRepo("cause");
    h.stageFault = () => ({ ok: false, error: FAULT });
    const result = await runExecTool({ projectId: "exec-staging", label: writePlan(root, "cause", [CREATE]), skipTests: true });
    expect(result.stagingError).toBe(FAULT);
  }, 120_000);

  it("untrackedIgnored is carried when the staging outcome carries it and absent otherwise", async () => {
    const root = makeRepo("ignored");
    h.stageFault = () => ({ ok: false, error: "refusing to stage untracked ignored path(s): plan-created.txt", untrackedIgnored: ["plan-created.txt"] });
    const withIgnored = await runExecTool({ projectId: "exec-staging", label: writePlan(root, "ignored", [CREATE]), skipTests: true });
    expect(withIgnored.status, JSON.stringify(withIgnored)).toBe("staging_failed");
    expect(withIgnored.untrackedIgnored).toEqual(["plan-created.txt"]);
    const root2 = makeRepo("ignored-none");
    h.stageFault = () => ({ ok: false, error: FAULT });
    const without = await runExecTool({ projectId: "exec-staging", label: writePlan(root2, "ignored-none", [CREATE]), skipTests: true });
    expect(without.status, JSON.stringify(without)).toBe("staging_failed");
    expect(without.untrackedIgnored ?? []).toEqual([]);
  }, 180_000);

  it("rollback is called once with reason staging_failed and the rollback fields come from its return", async () => {
    const root = makeRepo("rollback");
    h.stageFault = () => ({ ok: false, error: FAULT });
    const result = await runExecTool({ projectId: "exec-staging", label: writePlan(root, "rollback", [CREATE]), skipTests: true });
    expect(result.status, JSON.stringify(result)).toBe("staging_failed");
    const calls = vi.mocked(rollback).mock.calls.filter((c) => c[1]?.reason === "staging_failed");
    expect(calls).toHaveLength(1);
    const rb = await vi.mocked(rollback).mock.results[vi.mocked(rollback).mock.calls.indexOf(calls[0])].value;
    expect(result.rollback).toEqual(rb);
    expect(result.leftBehind).toEqual(rb?.leftBehind ?? []);
    expect(result.partialDiffPath).toBe(rb?.partialDiffPath ?? null);
    expect(typeof result.rolledBack).toBe("boolean");
    expect(result).toHaveProperty("recovery");
  }, 120_000);

  it("the message claims a rollback only when rolledBack is true", async () => {
    const clean = makeRepo("msg-clean");
    h.stageFault = () => ({ ok: false, error: FAULT });
    const ok = await runExecTool({ projectId: "exec-staging", label: writePlan(clean, "msgc", [CREATE]), skipTests: true });
    expect(ok.status, JSON.stringify(ok)).toBe("staging_failed");
    expect(ok.rolledBack).toBe(true);
    expect(ok.message).toMatch(/Nothing was committed/);
    expect(ok.message).toMatch(/rolled back/);

    const dirty = makeRepo("msg-dirty");
    const bad = await runExecTool({
      projectId: "exec-staging",
      label: writePlan(dirty, "msgd", [{ action: "create_file", path: "notes/a.md", content: "# a\n", title: "create" }, runCmd("node touch-a.mjs")]),
      skipTests: true,
    });
    expect(bad.status, JSON.stringify(bad)).toBe("staging_failed");
    expect(bad.rolledBack).toBe(false);
    expect(bad.message).toMatch(/Nothing was committed/);
    expect(bad.message).not.toMatch(/the run was rolled back/);
    expect(bad.message).toMatch(/recovery and leftBehind/);
  }, 180_000);

  it("runGitCommit is not called, no plan archive is written, and the run does not report pending_ship", async () => {
    const root = makeRepo("downstream", { note: true });
    h.stageFault = () => ({ ok: false, error: FAULT });
    const result = await runExecTool({ projectId: "exec-staging", label: writePlan(root, "downstream", [CREATE], { problemId: STORY }), skipTests: true });
    expect(result.status, JSON.stringify(result)).toBe("staging_failed");
    expect(vi.mocked(workflow.runGitCommit)).not.toHaveBeenCalled();
    expect(archiveFiles(root)).toEqual([]);
    expect(result.status).not.toBe("pending_ship");
    expect(String(result.requiredNext ?? "")).not.toContain("rks_story_ship");
  }, 120_000);

  it("a faulted staging step is refused before the commit-boundary check sees a staged governance path", async () => {
    const root = makeRepo("before-boundary");
    h.stageFault = () => ({ ok: false, error: FAULT });
    const result = await runExecTool({ projectId: "exec-staging", label: writePlan(root, "before-boundary", [CREATE, runCmd("node stage-hook.mjs")]), skipTests: true });
    expect(result.status, JSON.stringify(result)).toBe("staging_failed");
    expect(result.status).not.toBe("protected_path_in_commit");
  }, 120_000);

  it("source: the old add literal is gone and the staging_failed return precedes the boundary check, the archive write and runGitCommit", () => {
    expect(EXEC_SRC).not.toContain('runGit(projectRoot, ["add", ...commitFiles])');
    const RET = 'status: "staging_failed"';
    expect(EXEC_SRC.split(RET).length - 1).toBe(1);
    const iRet = EXEC_SRC.indexOf(RET);
    expect(iRet).toBeGreaterThan(-1);
    // backlog.fix.exec-verifies-what-its-commits-landed: the boundary gate also runs on an rks/ branch with no base commit.
    expect(EXEC_SRC.indexOf("if (gitRepo && (ctx.execBaseCommit || branchName)) {")).toBeGreaterThan(iRet);
    expect(EXEC_SRC.indexOf("writePlanArchive(")).toBeGreaterThan(iRet);
    expect(EXEC_SRC.indexOf("runGitCommit({")).toBeGreaterThan(iRet);
  });

  it("source: the staging_failed refusal sets ctx.terminalDetail with reason staging_failed and stage staging directly before its return", () => {
    // AC7: one terminal-detail literal naming staging_failed / stage staging, followed directly by the refusal's return.
    expect(EXEC_SRC).toMatch(/ctx\.terminalDetail = \{[^;]*reason: "staging_failed"[^;]*stage: "staging"[^;]*\};\s*return \{\s*ok: false,\s*status: "staging_failed"/);
    expect(EXEC_SRC.split('reason: "staging_failed"').length - 1).toBe(1);
  });
});

describe("shared explicit-files staging function", () => {
  it("a staged deletion plus a modified tracked path: ok true, both staged", () => {
    const root = makeRepo("fn-deletion", { extra: { "keep.txt": "keep\n" } });
    git(root, ["rm", "-q", "old.txt"]);
    fs.writeFileSync(path.join(root, "keep.txt"), "changed\n");
    const out = realWorkflow.stageExplicitFiles({ projectRoot: root, files: ["old.txt", "keep.txt"] });
    expect(out.ok, JSON.stringify(out)).toBe(true);
    expect(stagedNames(root).sort()).toEqual(["keep.txt", "old.txt"]);
  });

  it("a modified tracked file under an ignored directory: ok true, staged", () => {
    const root = makeRepo("fn-tracked-ignored", { gitignore: ".rks/*\n!.rks/plans/\ncfg/\n", extra: { "cfg/a.yaml": "a: 1\n" } });
    fs.writeFileSync(path.join(root, "cfg", "a.yaml"), "a: 2\n");
    const out = realWorkflow.stageExplicitFiles({ projectRoot: root, files: ["cfg/a.yaml"] });
    expect(out.ok, JSON.stringify(out)).toBe(true);
    expect(stagedNames(root)).toEqual(["cfg/a.yaml"]);
  });

  it("an untracked file under an ignored path: ok false, untrackedIgnored names it, index unchanged", () => {
    const root = makeRepo("fn-untracked-ignored", { gitignore: ".rks/*\n!.rks/plans/\ncfg/\n", extra: { "cfg/a.yaml": "a: 1\n" } });
    fs.writeFileSync(path.join(root, "cfg", "new.yaml"), "n: 1\n");
    const out = realWorkflow.stageExplicitFiles({ projectRoot: root, files: ["cfg/new.yaml"] });
    expect(out.ok).toBe(false);
    expect(out.untrackedIgnored).toEqual(["cfg/new.yaml"]);
    expect(stagedNames(root)).toEqual([]);
  });

  it("a never-tracked nonexistent path: ok false with git's error naming the path", () => {
    const root = makeRepo("fn-missing");
    const out = realWorkflow.stageExplicitFiles({ projectRoot: root, files: ["never-existed.txt"] });
    expect(out.ok).toBe(false);
    expect(String(out.error)).toContain("never-existed.txt");
  });

  it("runGitCommit stages an explicit list through the exported function; the add -u call exists once", () => {
    expect(WORKFLOW_SRC).toMatch(/export (async )?function stageExplicitFiles\(/);
    const start = WORKFLOW_SRC.indexOf("export async function runGitCommit(");
    const body = WORKFLOW_SRC.slice(start, WORKFLOW_SRC.indexOf("\nexport ", start + 1));
    expect(body).toMatch(/stageExplicitFiles\(/);
    expect(WORKFLOW_SRC.split('runGit(projectRoot, ["add", "-u", "--", ...trackedPaths]);').length - 1).toBe(1);
  });
});

describe("exec staging uses runGitCommit's rule (positive controls)", () => {
  it("a tracked file under an ignored directory is committed and exec reaches pending_ship", async () => {
    const root = makeRepo("e2e-tracked-ignored", { note: true, gitignore: ".rks/*\n!.rks/plans/\ncfg/\n", extra: { "cfg/a.yaml": "a: 1\n" } });
    const label = writePlan(root, "e2e-ti", [{ action: "edit_file", path: "cfg/a.yaml", content: "a: 2\n", title: "edit" }], { problemId: STORY });
    const result = await runExecTool({ projectId: "exec-staging", label, skipTests: true });
    expect(result.status, JSON.stringify(result)).toBe("pending_ship");
    const sha = execCommitSha(root);
    expect(sha, "an exec commit must exist").toBeDefined();
    expect(git(root, ["show", `${sha}:cfg/a.yaml`])).toBe("a: 2\n");
  }, 120_000);

  it("a path whose deletion is already staged is committed as a deletion and exec reaches pending_ship", async () => {
    const root = makeRepo("e2e-deletion", { note: true });
    const label = writePlan(root, "e2e-del", [CREATE, runCmd("node rm-old.mjs", { produces: ["old.txt"] })], { problemId: STORY });
    const result = await runExecTool({ projectId: "exec-staging", label, skipTests: true });
    expect(result.status, JSON.stringify(result)).toBe("pending_ship");
    const sha = execCommitSha(root);
    expect(sha, "an exec commit must exist").toBeDefined();
    const tree = git(root, ["ls-tree", "-r", "--name-only", sha]).split("\n").filter(Boolean);
    expect(tree).not.toContain("old.txt");
    expect(tree).toContain("plan-created.txt");
  }, 120_000);
});
