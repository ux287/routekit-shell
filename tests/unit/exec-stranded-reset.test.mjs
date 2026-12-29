/**
 * P0-2 RESET leg: runExecAbortTool, when there is NO recoverable exec run, recovers a story
 * stranded at phase 'executing' by resetting exactly one to 'arch-approved' (0 → no-op,
 * >1 → refuse + list candidates). Unit-tier: calls runExecAbortTool DIRECTLY against a
 * temp project — NO runPlanTool/runExecTool/RAG (those would hang the unit shard).
 *
 * Story: backlog.fix.exec-interrupted-recovery
 */
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { runExecAbortTool } from "../../packages/mcp-rks/src/server/exec.mjs";
import { TEMP_BASE } from "../helpers/tmp.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "../..");
// backlog.fix.test-suite-mutates-live-project-registry — a private temp registry via
// RKS_REGISTRY_PATH (assigned in beforeEach); the live <repoRoot>/projects/index.jsonl is never
// read or written.
let registryPath;

function planNote(projectRoot, storyId, phase) {
  fs.writeFileSync(
    path.join(projectRoot, "notes", `${storyId}.md`),
    `---\nid: "${storyId}"\ntitle: "fixture"\nphase: "${phase}"\n---\n\n## body\n`,
  );
}

const GIT_TIMEOUT_MS = 15_000;
function gitAt(cwd, args) {
  // LC_ALL=C so git's messages are the untranslated ones the assertions read.
  return spawnSync("git", args, { cwd, encoding: "utf8", timeout: GIT_TIMEOUT_MS, env: { ...process.env, LC_ALL: "C" } });
}

function readPhase(projectRoot, storyId) {
  const m = fs.readFileSync(path.join(projectRoot, "notes", `${storyId}.md`), "utf8")
    .match(/^phase:\s*["']?([a-z-]+)["']?\s*$/m);
  return m ? m[1] : null;
}

function setupChild() {
  const stamp = `${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const projectId = `unit-abort-${stamp}`;
  // backlog.fix.exec-stranded-reset-fixture-in-checkout: the fixture lives under TEMP_BASE, outside
  // any repository, so no git command the code under test runs can walk up to the host checkout.
  fs.mkdirSync(TEMP_BASE, { recursive: true });
  const projectRoot = fs.mkdtempSync(path.join(TEMP_BASE, "exec-abort-"));
  fs.mkdirSync(path.join(projectRoot, "routekit"), { recursive: true });
  fs.mkdirSync(path.join(projectRoot, "notes"), { recursive: true });
  fs.writeFileSync(
    path.join(projectRoot, "routekit", "project.json"),
    JSON.stringify({ id: projectId, baseBranch: "staging", kgFile: "routekit/kg.yaml" }, null, 2),
  );
  fs.writeFileSync(path.join(projectRoot, "routekit", "kg.yaml"), "code_roots: [src]\n");
  const record = { id: projectId, root: projectRoot };
  const existing = fs.existsSync(registryPath)
    ? fs.readFileSync(registryPath, "utf8").trim().split("\n").filter(Boolean)
    : [];
  fs.writeFileSync(registryPath, [...existing, JSON.stringify(record)].join("\n") + "\n");
  return { projectId, projectRoot };
}

describe("runExecAbortTool — stranded-executing reset (P0-2 RESET leg)", () => {
  let originalRegistryEnv;
  let registryDir;
  const cleanupPaths = [];

  beforeEach(() => {
    originalRegistryEnv = process.env.RKS_REGISTRY_PATH;
    registryDir = fs.mkdtempSync(path.join(TEMP_BASE, "exec-stranded-registry-"));
    registryPath = path.join(registryDir, "index.jsonl");
    process.env.RKS_REGISTRY_PATH = registryPath;
  });

  afterEach(() => {
    if (originalRegistryEnv === undefined) delete process.env.RKS_REGISTRY_PATH;
    else process.env.RKS_REGISTRY_PATH = originalRegistryEnv;
    if (registryDir) fs.rmSync(registryDir, { recursive: true, force: true });
    for (const p of cleanupPaths.splice(0)) {
      try { fs.rmSync(p, { recursive: true, force: true }); } catch { /* best effort */ }
    }
  });

  it("ZERO stranded + no record → unchanged 'No incomplete exec run found' no-op", async () => {
    const { projectId, projectRoot } = setupChild();
    cleanupPaths.push(projectRoot);
    planNote(projectRoot, "backlog.feat.alpha", "ready");
    const r = await runExecAbortTool({ projectId, reason: "test" });
    expect(r.ok).toBe(false);
    expect(r.error).toBe("No incomplete exec run found");
    expect(readPhase(projectRoot, "backlog.feat.alpha")).toBe("ready");
  });

  it("ONE stranded + no record → resets that story to arch-approved", async () => {
    const { projectId, projectRoot } = setupChild();
    cleanupPaths.push(projectRoot);
    planNote(projectRoot, "backlog.feat.stuck", "executing");
    planNote(projectRoot, "backlog.feat.other", "ready");
    const r = await runExecAbortTool({ projectId, reason: "test" });
    expect(r.ok).toBe(true);
    expect(r.resetStory).toBe("backlog.feat.stuck");
    expect(r.phase).toBe("arch-approved");
    expect(r.requiredNext).toContain("rks_plan");
    expect(readPhase(projectRoot, "backlog.feat.stuck")).toBe("arch-approved");
    expect(readPhase(projectRoot, "backlog.feat.other")).toBe("ready");
  });

  it(">1 stranded + no record → refuses, lists candidates, resets none", async () => {
    const { projectId, projectRoot } = setupChild();
    cleanupPaths.push(projectRoot);
    planNote(projectRoot, "backlog.feat.one", "executing");
    planNote(projectRoot, "backlog.feat.two", "executing");
    const r = await runExecAbortTool({ projectId, reason: "test" });
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/Multiple stories stranded/);
    expect(r.candidates).toEqual(expect.arrayContaining(["backlog.feat.one", "backlog.feat.two"]));
    expect(readPhase(projectRoot, "backlog.feat.one")).toBe("executing");
    expect(readPhase(projectRoot, "backlog.feat.two")).toBe("executing");
  });
  it("setupChild builds the fixture project root under TEMP_BASE, outside the repository checkout", () => {
    const { projectRoot } = setupChild();
    cleanupPaths.push(projectRoot);
    const real = fs.realpathSync(projectRoot);
    expect(real.startsWith(fs.realpathSync(TEMP_BASE) + path.sep)).toBe(true);
    expect(real.startsWith(fs.realpathSync(repoRoot) + path.sep)).toBe(false);
  });

  it("a fixture project root resolves no git repository (git rev-parse --show-toplevel fails)", () => {
    const { projectRoot } = setupChild();
    cleanupPaths.push(projectRoot);
    const r = gitAt(projectRoot, ["rev-parse", "--show-toplevel"]);
    expect(r.error).toBeUndefined();
    expect(r.status).not.toBe(0);
    // Fails because no repository was found, not for an unrelated reason (ownership, safe.directory).
    expect(r.stderr).toMatch(/not a git repository/i);
  });

  it("ONE stranded reset on a TEMP_BASE fixture leaves the host repository HEAD and git status unchanged", async () => {
    const headBefore = gitAt(repoRoot, ["rev-parse", "HEAD"]).stdout.trim();
    expect(headBefore).toMatch(/^[0-9a-f]{40}$/);
    const { projectId, projectRoot } = setupChild();
    cleanupPaths.push(projectRoot);
    planNote(projectRoot, "backlog.feat.stuck", "executing");
    const r = await runExecAbortTool({ projectId, reason: "test" });
    expect(r.ok).toBe(true);
    expect(gitAt(repoRoot, ["rev-parse", "HEAD"]).stdout.trim()).toBe(headBefore);
    const status = gitAt(repoRoot, ["status", "--porcelain"]);
    expect(status.status).toBe(0);
    expect(status.stdout).not.toContain(path.basename(projectRoot));
    expect(status.stdout).not.toContain("backlog.feat.stuck");
  });

  // backlog.fix.exec-abort-cleanup-observed (AC9): the record-present case moved to
  // tests/integration/exec-abort-cleanup-observed.test.mjs, on an isolated `git init` fixture.
  // Its in-repo .tmp-abort fixture would have driven the run-record leg's git cleanup against
  // the host repo.
});
