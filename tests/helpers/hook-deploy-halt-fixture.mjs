/**
 * Fixture helpers for the hook_deploy_incomplete halt tests
 * (backlog.fix.offrail-ship-halts-on-incomplete-hook-deploy).
 *
 * Moved unchanged out of tests/unit/offrail-ship-halts-on-incomplete-hook-deploy.test.mjs by
 * backlog.fix.hook-deploy-halt-mocked-tests-leave-unit-tier, so that file's re-import cases could leave the unit
 * tier (unit-tier-purity rule b) without duplicating the fixture.
 *
 * Fixtures are temp git repos under os.tmpdir(). isolateGitHome() points HOME at a temp dir, unsets
 * GIT_CONFIG_GLOBAL and sets GIT_CONFIG_NOSYSTEM, and returns a restore function. Every git spawn has a timeout.
 */
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawnSync } from "node:child_process";
import { approvedEditBlocks, approvedCreateBlocks } from "./approved-edit-block.mjs";

export const PROBLEM_ID = "test-hook-deploy-halt-story";
export const CANONICAL = "packages/hooks/write/probe-hook.mjs";
export const NEW_HOOK = "packages/hooks/write/new-probe-hook.mjs";
export const CANONICAL_EDIT = { path: CANONICAL, base: "// canonical v1\n", written: "// canonical v2\n" };
// The non-hook session edits a path under packages/ but outside packages/hooks/. A fixture with no
// .rks/project.json takes the default off-rail admission (RKS_CORE_PATTERNS), which refuses a story whose only
// target is README.md with non_core_work, so no session would open and guardrailsOn would never ship.
export const NON_HOOK_EDIT = { path: "packages/app/probe.txt", base: "probe v1\n", written: "probe v2\n" };
export const NEW_HOOK_CREATE = { path: NEW_HOOK, written: "export default {};\n" };

// The env is built from process.env at spawn time, so it carries the temp HOME and GIT_CONFIG_NOSYSTEM.
const GIT_ENV = () => ({
  ...process.env,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "test",
  GIT_AUTHOR_EMAIL: "test@test.com",
  GIT_COMMITTER_NAME: "test",
  GIT_COMMITTER_EMAIL: "test@test.com",
});

/** Point HOME at a temp dir and isolate git config; returns a function that restores the env and removes it. */
export function isolateGitHome() {
  const saved = {
    HOME: process.env.HOME,
    XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
    GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL,
    GIT_CONFIG_NOSYSTEM: process.env.GIT_CONFIG_NOSYSTEM,
  };
  const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), "rks-hook-halt-home-"));
  process.env.HOME = tempHome;
  process.env.XDG_CONFIG_HOME = path.join(tempHome, ".config");
  process.env.GIT_CONFIG_NOSYSTEM = "1";
  delete process.env.GIT_CONFIG_GLOBAL;
  return function restore() {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(tempHome, { recursive: true, force: true });
  };
}

export function git(args, cwd) {
  return spawnSync("git", args, { cwd, encoding: "utf8", timeout: 60_000, env: GIT_ENV() });
}

export function writeFile(root, rel, text) {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), text);
}

/** Temp project: a canonical packages/hooks source, a deployed .routekit/hooks tree and a story note. */
export function makeProject({ edits = [CANONICAL_EDIT], creates = [] } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "rks-hook-deploy-halt-"));
  writeFile(root, ".routekit/hooks/write/probe-hook.mjs", "// canonical v1\n");
  writeFile(root, ".routekit/hooks/read/probe-read-hook.mjs", "// deployed read v1\n");
  writeFile(
    root,
    ".routekit/hooks-manifest.json",
    JSON.stringify({ "probe-hook": { tier: "write" }, "probe-read-hook": { tier: "read" } }, null, 2),
  );
  writeFile(root, CANONICAL, "// canonical v1\n");
  writeFile(root, "README.md", "# fixture\n");
  writeFile(root, NON_HOOK_EDIT.path, NON_HOOK_EDIT.base);
  // Keep the off-rail enforcement gate from calling a live reviewer.
  writeFile(root, ".rks/review-policy.yaml", "# Fixture: no live reviewer.\nenabled: false\n");
  const targetLines = [
    ...edits.flatMap((t) => [`  - path: "${t.path}"`, '    op: "edit"']),
    ...creates.flatMap((t) => [`  - path: "${t.path}"`, '    op: "create"']),
  ];
  const body = [
    ...(edits.length > 0 ? [approvedEditBlocks(edits)] : []),
    ...(creates.length > 0 ? [approvedCreateBlocks(creates)] : []),
  ].join("\n");
  writeFile(
    root,
    `notes/${PROBLEM_ID}.md`,
    ["---", `id: "${PROBLEM_ID}"`, 'title: "hook deploy halt fixture"', 'phase: "arch-approved"', "targetFiles:", ...targetLines, "---", "", body].join("\n"),
  );
  git(["init", "-b", "staging"], root);
  git(["config", "user.email", "test@test.com"], root);
  git(["config", "user.name", "test"], root);
  git(["add", "-A"], root);
  git(["commit", "-m", "init"], root);
  return root;
}

export function cleanup(root) {
  try {
    fs.rmSync(root, { recursive: true, force: true });
  } catch {
    /* best-effort */
  }
}

export const headOf = (root) => git(["rev-parse", "HEAD"], root).stdout.trim();
export const offRailBranches = (root) => git(["branch", "--list", "off-rail/*"], root).stdout.trim();
export const stagedPaths = (root) => git(["diff", "--cached", "--name-only"], root).stdout.trim();
