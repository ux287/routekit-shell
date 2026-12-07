/**
 * Story: backlog.fix.preflight-false-green-on-unvalidated-preconditions
 *
 * Asserts checkGitReadiness() (the extracted, exported helper the rks_preflight
 * handler now calls) validates VALIDITY, not mere presence: a placeholder or
 * unreachable origin, a missing working branch, or a missing baseline commit
 * each yield a NOT-ready check with an actionable hint; green only when all hold.
 *
 * Reachability is exercised offline via local bare-repo paths — never the
 * network. Every subprocess spawn passes an explicit timeout.
 */
import { describe, it, expect, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { checkGitReadiness, isPlaceholderRemote, isNoPushRemote } from "../../packages/mcp-rks/src/server/preflight.mjs";

const TIMEOUT = 20_000;
const tmps = [];

function mkTmp(name) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), name));
  tmps.push(d);
  return d;
}
function g(cwd, args) {
  return spawnSync("git", args, { cwd, encoding: "utf8", timeout: TIMEOUT });
}
function initRepo(root, { branch = "dev", commit = true } = {}) {
  execFileSync("git", ["init"], { cwd: root, stdio: "ignore", timeout: TIMEOUT });
  if (commit) {
    fs.writeFileSync(path.join(root, "f.txt"), "x\n");
    execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@t", "add", "-A"], { cwd: root, stdio: "ignore", timeout: TIMEOUT });
    execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@t", "commit", "-m", "base"], { cwd: root, stdio: "ignore", timeout: TIMEOUT });
    execFileSync("git", ["branch", "-M", branch], { cwd: root, stdio: "ignore", timeout: TIMEOUT });
  }
}
function find(checks, name) {
  return checks.find((c) => c.name === name);
}
// backlog.fix.child-prompt-drift-check-preflight-and-doctor — write `{ file: content }` into
// <root>/.rks/prompts. The shell root is INJECTED (shellRootOverride), never the real shell.
function writePrompts(root, files) {
  const dir = path.join(root, ".rks", "prompts");
  fs.mkdirSync(dir, { recursive: true });
  for (const [file, content] of Object.entries(files)) fs.writeFileSync(path.join(dir, file), content);
}
const BASE_PROMPTS = {
  "governor-build.md": "# build governor\n",
  "agent-research.md": "# research agent v2\n",
};

afterEach(() => {
  for (const d of tmps.splice(0)) {
    try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* best-effort */ }
  }
});

describe("isPlaceholderRemote", () => {
  it("detects YOUR-ORG/YOUR-REPO placeholders (ssh + https), passes real URLs", () => {
    expect(isPlaceholderRemote("git@github.com:YOUR-ORG/YOUR-REPO.git")).toBe(true);
    expect(isPlaceholderRemote("https://github.com/YOUR-ORG/my-repo.git")).toBe(true);
    expect(isPlaceholderRemote("https://github.com/acme/calculator.git")).toBe(false);
    expect(isPlaceholderRemote("")).toBe(false);
    expect(isPlaceholderRemote(null)).toBe(false);
  });
});

describe("isNoPushRemote", () => {
  it("detects the `no_push` push-disabled sentinel (case/space-insensitive), passes real URLs", () => {
    expect(isNoPushRemote("no_push")).toBe(true);
    expect(isNoPushRemote("  NO_PUSH  ")).toBe(true);
    expect(isNoPushRemote("https://github.com/acme/calculator.git")).toBe(false);
    expect(isNoPushRemote("")).toBe(false);
    expect(isNoPushRemote(null)).toBe(false);
  });
});

describe("checkGitReadiness", () => {
  // backlog.fix.preflight-github-remote-push-url-semantics — a public-mirror clone fetches from a
  // real upstream but has its PUSH url set to `no_push`. Reading the fetch url would falsely read
  // green; github_remote must read the push url and report the push-disabled clone as not-ready.
  it("push-disabled clone (fetch real, push=no_push) → github_remote NOT-ready, detail null", () => {
    const root = mkTmp("pfr-nopush-");
    initRepo(root, { branch: "dev" });
    g(root, ["remote", "add", "origin", "https://github.com/acme/upstream.git"]);
    g(root, ["remote", "set-url", "--push", "origin", "no_push"]);
    const checks = checkGitReadiness({ projectRoot: root, projectJson: { branches: { working: "dev" } } });
    const r = find(checks, "github_remote");
    expect(r.passed).toBe(false);
    expect(r.detail).toBeNull(); // not the green public-upstream URL
    expect(r.hint).toMatch(/push.*disabled|disabled.*push/i);
  }, TIMEOUT);

  it("reads the PUSH url specifically: explicit placeholder push url → NOT-ready", () => {
    const root = mkTmp("pfr-pushph-");
    initRepo(root, { branch: "dev" });
    // fetch url is real; only the PUSH url is a placeholder — proves --push is read, not fetch.
    g(root, ["remote", "add", "origin", "https://github.com/acme/real.git"]);
    g(root, ["remote", "set-url", "--push", "origin", "git@github.com:YOUR-ORG/YOUR-REPO.git"]);
    const r = find(checkGitReadiness({ projectRoot: root, projectJson: { branches: { working: "dev" } } }), "github_remote");
    expect(r.passed).toBe(false);
    expect(r.hint).toMatch(/placeholder/i);
  }, TIMEOUT);

  it("placeholder remote → github_remote NOT-ready with actionable hint", () => {
    const root = mkTmp("pfr-ph-");
    initRepo(root, { branch: "dev" });
    g(root, ["remote", "add", "origin", "git@github.com:YOUR-ORG/YOUR-REPO.git"]);
    const checks = checkGitReadiness({ projectRoot: root, projectJson: { branches: { working: "dev" } } });
    const r = find(checks, "github_remote");
    expect(r.passed).toBe(false);
    expect(r.hint).toMatch(/placeholder/i);
  }, TIMEOUT);

  it("unreachable remote (non-existent local bare path) → NOT-ready, offline", () => {
    const root = mkTmp("pfr-unreach-");
    initRepo(root, { branch: "dev" });
    g(root, ["remote", "add", "origin", path.join(os.tmpdir(), `nope-${Date.now()}.git`)]);
    const checks = checkGitReadiness({ projectRoot: root, projectJson: { branches: { working: "dev" } }, timeoutMs: 10_000 });
    expect(find(checks, "github_remote").passed).toBe(false);
  }, TIMEOUT);

  it("missing working branch (on main, config wants dev) → working_branch NOT-ready", () => {
    const root = mkTmp("pfr-wb-");
    initRepo(root, { branch: "main" });
    const checks = checkGitReadiness({ projectRoot: root, projectJson: { branches: { working: "dev" } } });
    const r = find(checks, "working_branch");
    expect(r.passed).toBe(false);
    expect(r.hint).toMatch(/dev/);
  }, TIMEOUT);

  it("missing baseline commit (unborn HEAD) → baseline_commit NOT-ready", () => {
    const root = mkTmp("pfr-nobase-");
    initRepo(root, { commit: false });
    const checks = checkGitReadiness({ projectRoot: root, projectJson: {} });
    expect(find(checks, "baseline_commit").passed).toBe(false);
  }, TIMEOUT);

  it("non-repo dir → git_repo NOT-ready", () => {
    const root = mkTmp("pfr-norepo-");
    const checks = checkGitReadiness({ projectRoot: root, projectJson: {} });
    expect(find(checks, "git_repo").passed).toBe(false);
  }, TIMEOUT);

  it("all green when remote real+reachable (local bare), working branch checked out, baseline exists", () => {
    const bare = path.join(os.tmpdir(), `pfr-bare-${Date.now()}.git`);
    execFileSync("git", ["init", "--bare", bare], { stdio: "ignore", timeout: TIMEOUT });
    tmps.push(bare);
    const root = mkTmp("pfr-green-");
    initRepo(root, { branch: "dev" });
    g(root, ["remote", "add", "origin", bare]);
    g(root, ["push", "origin", "dev"]);

    // backlog.fix.child-prompt-drift-check-preflight-and-doctor: an injected shell whose governor-*
    // and agent-* prompts are byte-identical to the child's, so prompt_drift is a real pass here.
    const shell = mkTmp("pfr-green-shell-");
    writePrompts(shell, BASE_PROMPTS);
    writePrompts(root, BASE_PROMPTS);

    const checks = checkGitReadiness({ projectRoot: root, projectJson: { branches: { working: "dev" } }, shellRootOverride: shell });
    expect(find(checks, "prompt_drift").passed).toBe(true);
    expect(find(checks, "baseline_commit").passed).toBe(true);
    expect(find(checks, "working_branch").passed).toBe(true);
    expect(find(checks, "github_remote").passed).toBe(true);
    expect(checks.every((c) => c.passed)).toBe(true);
  }, TIMEOUT);

  it("prompt_drift fails and names agent-research.md when its content differs from the shell copy", () => {
    const shell = mkTmp("pfr-pd-shell-");
    const child = mkTmp("pfr-pd-child-");
    writePrompts(shell, BASE_PROMPTS);
    writePrompts(child, { ...BASE_PROMPTS, "agent-research.md": "# research agent v1 (stale)\n" });
    const row = find(checkGitReadiness({ projectRoot: child, projectJson: {}, shellRootOverride: shell }), "prompt_drift");
    expect(row.passed).toBe(false);
    expect(row.drifted).toEqual(["agent-research.md"]);
    expect(row.missing).toEqual([]);
    expect(row.detail).toMatch(/agent-research\.md/);
    expect(typeof row.hint === "string" && row.hint.length > 0).toBe(true);
  }, TIMEOUT);

  it("prompt_drift fails and names governor-build.md as missing when the child lacks it", () => {
    const shell = mkTmp("pfr-pd-shell-");
    const child = mkTmp("pfr-pd-child-");
    writePrompts(shell, BASE_PROMPTS);
    writePrompts(child, { "agent-research.md": BASE_PROMPTS["agent-research.md"] });
    const row = find(checkGitReadiness({ projectRoot: child, projectJson: {}, shellRootOverride: shell }), "prompt_drift");
    expect(row.passed).toBe(false);
    expect(row.missing).toEqual(["governor-build.md"]);
    expect(row.drifted).toEqual([]);
    expect(row.detail).toMatch(/missing.*governor-build\.md/);
    expect(typeof row.hint === "string" && row.hint.length > 0).toBe(true);
  }, TIMEOUT);

  it("prompt_drift passes when governor and agent prompts are byte-identical to the shell", () => {
    const shell = mkTmp("pfr-pd-shell-");
    const child = mkTmp("pfr-pd-child-");
    writePrompts(shell, BASE_PROMPTS);
    writePrompts(child, BASE_PROMPTS);
    const row = find(checkGitReadiness({ projectRoot: child, projectJson: {}, shellRootOverride: shell }), "prompt_drift");
    expect(row.passed).toBe(true);
    expect(row.notApplicable).toBeUndefined();
    expect(row.drifted).toEqual([]);
    expect(row.missing).toEqual([]);
  }, TIMEOUT);

  it("prompt_drift is derived from content hashes, not rksVersion", () => {
    const shell = mkTmp("pfr-pd-shell-");
    fs.writeFileSync(path.join(shell, "package.json"), JSON.stringify({ version: "9.9.9" }));
    writePrompts(shell, BASE_PROMPTS);

    // Identical content, stamp far behind the shell → still a pass.
    const fresh = mkTmp("pfr-pd-fresh-");
    writePrompts(fresh, BASE_PROMPTS);
    const behind = find(checkGitReadiness({ projectRoot: fresh, projectJson: { rksVersion: "0.0.1" }, shellRootOverride: shell }), "prompt_drift");
    expect(behind.passed).toBe(true);

    // Differing content, stamp equal to the shell's → still a failure.
    const stale = mkTmp("pfr-pd-stale-");
    writePrompts(stale, { ...BASE_PROMPTS, "agent-research.md": "# research agent v1 (stale)\n" });
    const matching = find(checkGitReadiness({ projectRoot: stale, projectJson: { rksVersion: "9.9.9" }, shellRootOverride: shell }), "prompt_drift");
    expect(matching.passed).toBe(false);
    expect(matching.drifted).toEqual(["agent-research.md"]);
  }, TIMEOUT);

  it("prompt_drift ignores files outside governor and agent prompt name patterns", () => {
    const shell = mkTmp("pfr-pd-shell-");
    const child = mkTmp("pfr-pd-child-");
    writePrompts(shell, { ...BASE_PROMPTS, "x.md": "shell\n", "README.md": "shell readme\n", "agent-notes.txt": "a\n" });
    writePrompts(child, { ...BASE_PROMPTS, "x.md": "child\n", "agent-notes.txt": "b\n" });
    const row = find(checkGitReadiness({ projectRoot: child, projectJson: {}, shellRootOverride: shell }), "prompt_drift");
    expect(row.passed).toBe(true);
    expect(row.drifted).toEqual([]);
    expect(row.missing).toEqual([]);
  }, TIMEOUT);

  it("prompt_drift is not applicable, not passed, when projectRoot is the shell root", () => {
    const shell = mkTmp("pfr-pd-shell-");
    writePrompts(shell, BASE_PROMPTS);
    const row = find(checkGitReadiness({ projectRoot: shell, projectJson: {}, shellRootOverride: shell }), "prompt_drift");
    expect(row).toBeDefined();
    expect(row.notApplicable).toBe(true);
    expect(row.passed).not.toBe(true);
  }, TIMEOUT);

  // backlog.fix.prompt-drift-check-honest-errors-and-scope
  it("prompt_drift fails, not not-applicable, when the shell prompts path errors with a code other than ENOENT", () => {
    const shell = mkTmp("pfr-pd-shell-");
    const child = mkTmp("pfr-pd-child-");
    // .rks/prompts is a regular file, so listing it fails with ENOTDIR.
    fs.mkdirSync(path.join(shell, ".rks"), { recursive: true });
    fs.writeFileSync(path.join(shell, ".rks", "prompts"), "not a directory\n");
    writePrompts(child, BASE_PROMPTS);
    const row = find(checkGitReadiness({ projectRoot: child, projectJson: {}, shellRootOverride: shell }), "prompt_drift");
    expect(row).toBeDefined();
    expect(row.passed).toBe(false);
    expect(row.notApplicable).not.toBe(true);
    expect(row.detail).toContain("ENOTDIR");
    expect(typeof row.hint === "string" && row.hint.length > 0).toBe(true);
  }, TIMEOUT);

  it("prompt_drift stays not applicable when the shell prompts directory is absent (ENOENT)", () => {
    const shell = mkTmp("pfr-pd-shell-");
    const child = mkTmp("pfr-pd-child-");
    writePrompts(child, BASE_PROMPTS);
    const row = find(checkGitReadiness({ projectRoot: child, projectJson: {}, shellRootOverride: shell }), "prompt_drift");
    expect(row).toBeDefined();
    expect(row.passed).toBeNull();
    expect(row.notApplicable).toBe(true);
  }, TIMEOUT);

  it("prompt_drift is not applicable, never passed, when the shell owns no governor or agent prompts", () => {
    const shell = mkTmp("pfr-pd-shell-");
    const child = mkTmp("pfr-pd-child-");
    writePrompts(shell, { "README.md": "shell readme\n", "x.md": "other\n" });
    writePrompts(child, BASE_PROMPTS);
    const row = find(checkGitReadiness({ projectRoot: child, projectJson: {}, shellRootOverride: shell }), "prompt_drift");
    expect(row).toBeDefined();
    expect(row.passed).not.toBe(true);
    expect(row.notApplicable).toBe(true);
    expect(typeof row.detail === "string" && row.detail.length > 0).toBe(true);
  }, TIMEOUT);

  it("multiple failures surface as independent findings each with a hint", () => {
    const root = mkTmp("pfr-multi-");
    initRepo(root, { branch: "main" }); // wrong working branch
    g(root, ["remote", "add", "origin", "git@github.com:YOUR-ORG/YOUR-REPO.git"]); // placeholder
    const checks = checkGitReadiness({ projectRoot: root, projectJson: { branches: { working: "dev" } } });
    const failed = checks.filter((c) => !c.passed);
    expect(failed.length).toBeGreaterThanOrEqual(2);
    expect(failed.every((c) => typeof c.hint === "string" && c.hint.length > 0)).toBe(true);
  }, TIMEOUT);
});
