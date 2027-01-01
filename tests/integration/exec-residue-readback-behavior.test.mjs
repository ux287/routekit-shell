/**
 * backlog.fix.exec-residue-readback-hardening: readProtectedResidue against real index, worktree and untracked
 * residue and the baseline exclusion (AC1-AC3), recordProtectedResidue on a path an earlier step already listed (AC4),
 * the call-site wiring (AC5), and readSoftPartialResidue (AC6), on temp git repositories.
 * loadContext is mocked so the live project registry is never read, embedScopedFiles is stubbed, and guardrailsOff and
 * guardrailsOn are stubbed so no hook directory moves. runGit is a pass-through mock that counts calls and faults once
 * when armed.
 * Isolation: HOME and XDG_CONFIG_HOME point at a temp dir, GIT_CONFIG_NOSYSTEM is set, GIT_CONFIG_GLOBAL is unset, and
 * every fixture sets core.hooksPath to .git/hooks. Every spawnSync in this file passes an explicit timeout.
 */
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { makeTempDir } from "../helpers/tmp.mjs";

const h = vi.hoisted(() => ({ root: null, calls: 0, fault: false }));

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
vi.mock("../../packages/mcp-rks/src/utils/git.mjs", async (importOriginal) => {
  const original = await importOriginal();
  return {
    ...original,
    runGit: vi.fn((...args) => {
      h.calls += 1;
      if (h.fault) {
        h.fault = false;
        throw new Error("read fault injected by test");
      }
      return original.runGit(...args);
    }),
  };
});

const { readProtectedResidue, recordProtectedResidue, readSoftPartialResidue, RESIDUE_REASON } = await import(
  "../../packages/mcp-rks/src/server/exec.mjs"
);

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");
const GIT_TIMEOUT = 15_000;
const git = (root, args) => {
  const r = spawnSync("git", args, { cwd: root, encoding: "utf8", timeout: GIT_TIMEOUT });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout;
};
const rel = (name) => `.routekit/${name}`;
const write = (root, name, text) => fs.writeFileSync(path.join(root, ".routekit", name), text);
const cleanup = [];

/** A temp git project on staging with four committed governance files; returns its root and base commit. */
function makeRepo(tag) {
  const root = makeTempDir(`residue-readback-${tag}`);
  cleanup.push(root);
  fs.mkdirSync(path.join(root, ".routekit"), { recursive: true });
  for (const name of ["index-only.txt", "worktree-only.txt", "clean.txt", "baseline-dirty.txt"]) write(root, name, `${name} base\n`);
  git(root, ["init", "-q", "-b", "staging"]);
  git(root, ["config", "user.email", "t@t"]);
  git(root, ["config", "user.name", "t"]);
  git(root, ["config", "commit.gpgsign", "false"]);
  git(root, ["config", "core.hooksPath", ".git/hooks"]);
  git(root, ["add", "-A"]);
  git(root, ["commit", "-q", "-m", "baseline"]);
  h.root = root;
  return { root, base: git(root, ["rev-parse", "HEAD"]).trim() };
}

/** Index only: the change is staged, then the worktree file is put back to the base bytes. */
function stageOnly(root) {
  write(root, "index-only.txt", "staged change\n");
  git(root, ["add", "--", rel("index-only.txt")]);
  write(root, "index-only.txt", "index-only.txt base\n");
}

const ENV_KEYS = ["HOME", "XDG_CONFIG_HOME", "GIT_CONFIG_GLOBAL", "GIT_CONFIG_NOSYSTEM"];
const savedEnv = {};
let tempHome = null;
beforeAll(() => {
  for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
  tempHome = fs.mkdtempSync(path.join(os.tmpdir(), "rks-residue-readback-home-"));
  process.env.HOME = tempHome;
  process.env.XDG_CONFIG_HOME = path.join(tempHome, ".config");
  process.env.GIT_CONFIG_NOSYSTEM = "1";
  delete process.env.GIT_CONFIG_GLOBAL;
});
afterAll(() => {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  try { fs.rmSync(tempHome, { recursive: true, force: true }); } catch { /* best effort */ }
});
beforeEach(() => {
  Object.assign(h, { root: null, calls: 0, fault: false });
});
afterEach(() => {
  for (const p of cleanup.splice(0)) {
    try { fs.rmSync(p, { recursive: true, force: true }); } catch { /* best effort */ }
  }
});

describe("readProtectedResidue on real git residue", () => {
  it("AC1 finds index-only, worktree-only and untracked residue each on its own and leaves a clean path out", () => {
    const { root, base } = makeRepo("kinds");
    stageOnly(root);
    write(root, "worktree-only.txt", "worktree change\n");
    write(root, "untracked.txt", "untracked\n");
    // The isolation holds in git itself: the staged path does not differ in the worktree, the worktree path is not staged.
    expect(git(root, ["diff", "--name-only", base, "--", rel("index-only.txt")]).trim()).toBe("");
    expect(git(root, ["diff", "--cached", "--name-only", base, "--", rel("worktree-only.txt")]).trim()).toBe("");
    const baseline = { error: null, dirty: {} };
    const each = (name) => readProtectedResidue(root, { baseCommit: base, paths: [rel(name)], baseline });
    expect(each("index-only.txt")).toEqual({ paths: [rel("index-only.txt")], error: null });
    expect(each("worktree-only.txt")).toEqual({ paths: [rel("worktree-only.txt")], error: null });
    expect(each("untracked.txt")).toEqual({ paths: [rel("untracked.txt")], error: null });
    expect(each("clean.txt")).toEqual({ paths: [], error: null });
    const all = readProtectedResidue(root, { baseCommit: base, paths: ["index-only.txt", "worktree-only.txt", "untracked.txt", "clean.txt"].map(rel), baseline });
    expect(all.error).toBe(null);
    expect([...all.paths].sort()).toEqual([rel("index-only.txt"), rel("untracked.txt"), rel("worktree-only.txt")]);
  });

  it("AC2 a path dirty at the guard-write baseline is excluded only when the baseline is present and error-free", () => {
    const { root, base } = makeRepo("baseline");
    write(root, "baseline-dirty.txt", "the user's own edit\n");
    write(root, "worktree-only.txt", "worktree change\n");
    const own = [rel("baseline-dirty.txt")];
    const dirty = { [rel("baseline-dirty.txt")]: "digest-of-the-users-edit" };
    expect(readProtectedResidue(root, { baseCommit: base, paths: own, baseline: { error: null, dirty } })).toEqual({ paths: [], error: null });
    const mixed = readProtectedResidue(root, { baseCommit: base, paths: [...own, rel("worktree-only.txt")], baseline: { error: null, dirty } });
    expect(mixed).toEqual({ paths: [rel("worktree-only.txt")], error: null });
    for (const baseline of [null, undefined, { error: "baseline unreadable", dirty }, { error: null, dirty: null }]) {
      expect(readProtectedResidue(root, { baseCommit: base, paths: own, baseline })).toEqual({ paths: own, error: null });
    }
  });

  it("AC3 a failed read or a missing base commit is an error and never an empty set", () => {
    const { root, base } = makeRepo("fault");
    write(root, "worktree-only.txt", "worktree change\n");
    h.fault = true;
    const failed = readProtectedResidue(root, { baseCommit: base, paths: [rel("worktree-only.txt")], baseline: { error: null, dirty: {} } });
    expect(failed.paths).toEqual([]);
    expect(failed.error).toContain("read fault injected by test");
    const noBase = readProtectedResidue(root, { baseCommit: null, paths: [rel("worktree-only.txt")], baseline: null });
    expect(noBase.paths).toEqual([]);
    expect(noBase.error).toContain("exec base commit was not recorded");
  });
});

describe("recordProtectedResidue", () => {
  it("AC4 extends the reason of a path the guard restore already listed so it names the index or the worktree, without a second entry", () => {
    const earlier = { path: ".vscode/mcp.json", reason: "the guard restore could not confirm its baseline digest" };
    const rb = { cleaned: true, leftBehind: [earlier] };
    recordProtectedResidue(rb, { paths: [".vscode/mcp.json", ".routekit/x"], error: null });
    expect(RESIDUE_REASON).toContain("in the index or the worktree");
    expect(rb.cleaned).toBe(false);
    expect(rb.leftBehind.filter((l) => l.path === ".vscode/mcp.json")).toHaveLength(1);
    const kept = rb.leftBehind.find((l) => l.path === ".vscode/mcp.json");
    expect(kept.reason).toContain("the guard restore could not confirm its baseline digest");
    expect(kept.reason).toContain("in the index or the worktree");
    expect(rb.leftBehind.find((l) => l.path === ".routekit/x")).toEqual({ path: ".routekit/x", reason: RESIDUE_REASON });
    recordProtectedResidue(rb, { paths: [".vscode/mcp.json"], error: null });
    expect(kept.reason.split(RESIDUE_REASON).length - 1).toBe(1);
    expect(rb.leftBehind).toHaveLength(2);
  });

  it("AC4 a failed or malformed read-back adds a null-path entry and sets cleaned false, and nothing found changes nothing", () => {
    const failed = { cleaned: true, leftBehind: [] };
    recordProtectedResidue(failed, { paths: [], error: "git failed" });
    expect(failed).toEqual({ cleaned: false, leftBehind: [{ path: null, reason: "the post-rollback read-back of the refused governance paths failed: git failed" }] });
    for (const residue of [null, undefined, "x", { paths: "nope", error: null }]) {
      const rb = { cleaned: true, leftBehind: [] };
      recordProtectedResidue(rb, residue);
      expect(rb.cleaned).toBe(false);
      expect(rb.leftBehind).toHaveLength(1);
      expect(rb.leftBehind[0].path).toBe(null);
    }
    const clean = { cleaned: true, leftBehind: [{ path: "a", reason: "r" }] };
    recordProtectedResidue(clean, { paths: [], error: null });
    expect(clean).toEqual({ cleaned: true, leftBehind: [{ path: "a", reason: "r" }] });
    const noList = { cleaned: true };
    recordProtectedResidue(noList, { paths: [".routekit/x"], error: null });
    expect(noList).toEqual({ cleaned: false, leftBehind: [{ path: ".routekit/x", reason: RESIDUE_REASON }] });
  });

  it("AC5 the post-commit refusal and the soft_partial branch use the helpers", () => {
    const src = fs.readFileSync(path.join(REPO_ROOT, "packages/mcp-rks/src/server/exec.mjs"), "utf8");
    expect(src).toContain("recordProtectedResidue(rb, postCommitResidue);");
    expect(src).not.toContain("if (!rb.leftBehind.some((l) => l && l.path === p)) rb.leftBehind.push(");
    expect(src).toContain("readSoftPartialResidue(projectRoot, { execCommit, paths: list })");
  });
});

describe("readSoftPartialResidue", () => {
  it("AC6 an empty, missing or non-list path list is not read and gives paths null with an error, never an empty set", () => {
    const { root, base } = makeRepo("soft-empty");
    h.calls = 0;
    for (const paths of [[], undefined, null, "not-a-list"]) {
      const res = readSoftPartialResidue(root, { execCommit: base, paths });
      expect(res.paths).toBe(null);
      expect(res.error).toContain("no path list was recorded");
    }
    expect(h.calls).toBe(0);
    const noCommit = readSoftPartialResidue(root, { execCommit: null, paths: [rel("clean.txt")] });
    expect(noCommit.paths).toBe(null);
    expect(noCommit.error).toContain("exec commit was not observed");
    expect(h.calls).toBe(0);
  });

  it("AC6 reads worktree and index residue of the listed paths from real git, and a failed read gives paths null", () => {
    const { root, base } = makeRepo("soft-read");
    write(root, "worktree-only.txt", "worktree change\n");
    stageOnly(root);
    const list = ["worktree-only.txt", "index-only.txt", "clean.txt"].map(rel);
    const res = readSoftPartialResidue(root, { execCommit: base, paths: list });
    expect(res.error).toBe(null);
    expect([...res.paths].sort()).toEqual([rel("index-only.txt"), rel("worktree-only.txt")]);
    h.fault = true;
    expect(readSoftPartialResidue(root, { execCommit: base, paths: list })).toEqual({ paths: null, error: "read fault injected by test" });
  });
});
