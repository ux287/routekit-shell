/**
 * Witness for backlog.feat.ops-flow-deterministic-checkout AC6-AC10 on a real git fixture.
 * runGitCheckout with requireLocalBranch: true accepts only an existing LOCAL branch; with the
 * option omitted (the git agent and governor init) it behaves as before. No server, no mocks.
 * Every spawnSync carries a timeout.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { runGitCheckout, refuseNonLocalBranch } from "../../packages/mcp-rks/src/server/git/git-core.mjs";

const SPAWN_TIMEOUT_MS = 15_000;
const REPO_ROOT = fileURLToPath(new URL("../..", import.meta.url));
const git = (cwd, args) => spawnSync("git", args, { cwd, encoding: "utf8", timeout: SPAWN_TIMEOUT_MS });
function out(cwd, args) {
  const r = git(cwd, args);
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr || r.error}`);
  return r.stdout.trim();
}

let root;
let originDir;

function repoState() {
  const sym = git(root, ["symbolic-ref", "-q", "HEAD"]);
  return {
    symbolicRef: sym.status === 0 ? sym.stdout.trim() : null,
    head: out(root, ["rev-parse", "HEAD"]),
    porcelain: git(root, ["status", "--porcelain"]).stdout,
    localBranches: out(root, ["for-each-ref", "--format=%(refname)", "refs/heads"]),
  };
}

function nonBranchRefs() {
  const sha = out(root, ["rev-parse", "HEAD~1"]);
  return [
    ["full commit sha", sha],
    ["abbreviated sha", sha.slice(0, 7)],
    ["tag with no same-named branch", "v-only-tag"],
    ["remote-tracking ref", "origin/remote-only"],
    ["branch that exists only as a remote-tracking ref", "remote-only"],
    ["HEAD~1", "HEAD~1"],
    ["@{-1}", "@{-1}"],
    ["glob matching a local branch", "feat*"],
    ["option-like name", "--detach"],
    ["empty string", ""],
  ];
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "rks-checkout-branch-only-"));
  originDir = fs.mkdtempSync(path.join(os.tmpdir(), "rks-checkout-branch-only-origin-"));
  out(originDir, ["init", "-q", "--bare"]);
  out(root, ["init", "-q", "-b", "staging"]);
  out(root, ["config", "user.email", "fixture@example.invalid"]);
  out(root, ["config", "user.name", "Fixture"]);
  out(root, ["config", "commit.gpgsign", "false"]);
  fs.writeFileSync(path.join(root, "README.md"), "fixture\n");
  out(root, ["add", "README.md"]);
  out(root, ["commit", "-q", "-m", "init"]);
  fs.writeFileSync(path.join(root, "README.md"), "fixture two\n");
  out(root, ["commit", "-q", "-am", "second"]);
  out(root, ["branch", "feature-x"]);
  out(root, ["tag", "v-only-tag"]);
  out(root, ["remote", "add", "origin", originDir]);
  out(root, ["push", "-q", "origin", "staging:remote-only"]);
  out(root, ["fetch", "-q", "origin"]);
  // Give @{-1} a real previous LOCAL branch (feature-x), so an unguarded checkout of it would succeed.
  out(root, ["checkout", "-q", "feature-x"]);
  out(root, ["checkout", "-q", "staging"]);
  if (git(root, ["status", "--porcelain"]).stdout !== "") throw new Error("fixture worktree is not clean");
});

afterEach(() => {
  for (const dir of [root, originDir]) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best-effort */ }
  }
});

describe("runGitCheckout with requireLocalBranch on a real fixture repository", () => {
  it("refuses every non-branch ref with not_a_local_branch, the branch, an error and a hint", async () => {
    const cases = nonBranchRefs();
    const wrong = [];
    for (const [label, ref] of cases) {
      const res = await runGitCheckout({ projectRoot: root, branch: ref, requireLocalBranch: true });
      const good = res.ok === false && res.reason === "not_a_local_branch" && res.branch === ref
        && typeof res.error === "string" && res.error.length > 0
        && typeof res.hint === "string" && res.hint.length > 0;
      if (!good) wrong.push({ label, ref, res });
    }
    expect(cases).toHaveLength(10);
    expect(wrong).toEqual([]);
  });

  it("refuseNonLocalBranch returns null for an existing local branch and a refusal for a tag", () => {
    expect(refuseNonLocalBranch(root, "feature-x")).toBeNull();
    expect(refuseNonLocalBranch(root, "v-only-tag")).toMatchObject({ ok: false, reason: "not_a_local_branch", branch: "v-only-tag" });
  });

  it("every refusal leaves HEAD, the worktree and the local branch list unchanged", async () => {
    const before = repoState();
    expect(before.symbolicRef).toBe("refs/heads/staging");
    const changed = [];
    for (const [label, ref] of nonBranchRefs()) {
      const pre = repoState();
      await runGitCheckout({ projectRoot: root, branch: ref, requireLocalBranch: true });
      const post = repoState();
      if (JSON.stringify(post) !== JSON.stringify(pre)) changed.push({ label, pre, post });
    }
    expect(changed).toEqual([]);
    expect(repoState()).toEqual(before);
  });

  it("on a dirty worktree a non-branch ref returns not_a_local_branch, not the uncommitted-changes error", async () => {
    fs.writeFileSync(path.join(root, "README.md"), "dirty\n");
    const sha = out(root, ["rev-parse", "HEAD~1"]);
    const res = await runGitCheckout({ projectRoot: root, branch: sha, requireLocalBranch: true });
    expect(res).toMatchObject({ ok: false, reason: "not_a_local_branch", branch: sha });
    expect(res.error).not.toContain("Uncommitted changes");
    expect(fs.readFileSync(path.join(root, "README.md"), "utf8")).toBe("dirty\n");
  });

  it("force true does not bypass the refusal", async () => {
    fs.writeFileSync(path.join(root, "README.md"), "dirty\n");
    const sha = out(root, ["rev-parse", "HEAD~1"]);
    const before = repoState();
    const res = await runGitCheckout({ projectRoot: root, branch: sha, force: true, requireLocalBranch: true });
    expect(res).toMatchObject({ ok: false, reason: "not_a_local_branch", branch: sha });
    expect(repoState()).toEqual(before);
    expect(fs.readFileSync(path.join(root, "README.md"), "utf8")).toBe("dirty\n");
  });

  it("on a detached HEAD a request for HEAD returns not_a_local_branch, not already_on_branch", async () => {
    out(root, ["checkout", "-q", "--detach"]);
    const before = repoState();
    expect(before.symbolicRef).toBeNull();
    const res = await runGitCheckout({ projectRoot: root, branch: "HEAD", requireLocalBranch: true });
    expect(res).toMatchObject({ ok: false, reason: "not_a_local_branch", branch: "HEAD" });
    expect(res.action).toBeUndefined();
    expect(repoState()).toEqual(before);
  });

  it("an existing local branch is checked out and ok true carries that currentBranch", async () => {
    const res = await runGitCheckout({ projectRoot: root, branch: "feature-x", requireLocalBranch: true });
    expect(res).toMatchObject({ ok: true, previousBranch: "staging", currentBranch: "feature-x" });
    expect(out(root, ["symbolic-ref", "HEAD"])).toBe("refs/heads/feature-x");
  });
});

describe("runGitCheckout callers other than rks_checkout are unchanged", () => {
  it("without requireLocalBranch a remote-only branch is still checked out as today", async () => {
    expect(git(root, ["show-ref", "--verify", "--quiet", "refs/heads/remote-only"]).status).not.toBe(0);
    const res = await runGitCheckout({ projectRoot: root, branch: "remote-only" });
    expect(res).toMatchObject({ ok: true, currentBranch: "remote-only" });
    expect(git(root, ["show-ref", "--verify", "--quiet", "refs/heads/remote-only"]).status).toBe(0);
  });

  it("governance.mjs and agents/git.mjs do not pass requireLocalBranch", () => {
    const gov = fs.readFileSync(path.join(REPO_ROOT, "packages/mcp-rks/src/server/handlers/governance.mjs"), "utf8");
    const agent = fs.readFileSync(path.join(REPO_ROOT, "packages/mcp-rks/src/agents/git.mjs"), "utf8");
    expect(gov).toContain("runGitCheckout({ projectRoot, branch: baseBranch })");
    expect(gov).not.toContain("requireLocalBranch");
    expect(agent).toContain("runGitCheckout({");
    expect(agent).not.toContain("requireLocalBranch");
  });
});
