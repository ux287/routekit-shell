/**
 * Off-rail tolerance for the deployed hook tree (.routekit/hooks), shared by the tests that compare it
 * with packages/hooks (backlog.fix.hooks-guardrails-env-off-switch-removed).
 *
 * During an off-rail session rks_guardrails_off relocates the read and write tiers to
 * .routekit/hooks.bak and scripts/sync-hooks.mjs skips the deployed tree, so a canonical hook the
 * session edits reaches .routekit/hooks only through rks_guardrails_on's hook deploy. Until then a
 * deployed copy may lag canonical in one way only: by still being HEAD's committed copy. Any other
 * content fails, a deployed copy equal to a canonical that differs from HEAD included. Outside an off-rail
 * session no tolerance applies, and callers keep their full comparison. CI is not a signal: both session
 * markers are gitignored, so a CI checkout is never in a session
 * (backlog.fix.offrail-deployed-hook-witnesses-session-state).
 */
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";

export const GIT_SHOW_TIMEOUT_MS = 15_000;

/** The one sync-hooks --check stderr line tolerated off-rail; the deployed-relative path follows it. */
export const DEPLOYED_DRIFT_PREFIX = "DRIFT: [.routekit/hooks] content drift (deployed != packages/hooks): ";

/**
 * True only during an off-rail session: .routekit/hooks.bak AND .rks/active-scope.json present. One marker
 * alone is not. process.env.CI is not read: both markers are gitignored (.gitignore .rks/* and hooks.bak/),
 * so a CI checkout never has them, and rks_offrail_run and the preview full-suite gate take the same branch
 * whatever CI holds (backlog.fix.offrail-deployed-hook-witnesses-session-state).
 * @param {string} root project root
 * @returns {boolean}
 */
export function isOffRailSession(root) {
  return fs.existsSync(path.join(root, ".routekit", "hooks.bak"))
    && fs.existsSync(path.join(root, ".rks", "active-scope.json"));
}

/** process.env without GIT_* variables, so git resolves the repository from cwd alone. */
function gitEnv() {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (!k.startsWith("GIT_")) env[k] = v;
  }
  return env;
}

/**
 * HEAD's committed bytes of .routekit/hooks/<rel>. A spawn error, a timeout or a non-zero exit throws,
 * so a failed lookup can never read as a match.
 * @param {string} root project root (a git work tree)
 * @param {string} rel path under .routekit/hooks, native or posix separators
 * @returns {Buffer}
 */
export function committedDeployedHook(root, rel) {
  const spec = `HEAD:.routekit/hooks/${rel.split(path.sep).join("/")}`;
  const r = spawnSync("git", ["show", spec], { cwd: root, env: gitEnv(), timeout: GIT_SHOW_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024 });
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(`git show ${spec} exited ${r.status}: ${String(r.stderr)}`);
  return r.stdout;
}

/**
 * True when .routekit/hooks/<rel> is byte-equal to HEAD's committed copy. The only mid-session tolerance:
 * a deployed copy equal to a canonical that differs from HEAD is false, because sync-hooks does not write
 * .routekit/hooks during an off-rail session. A failed HEAD lookup throws.
 */
export function deployedEqualsCommitted(root, rel) {
  return fs.readFileSync(path.join(root, ".routekit", "hooks", rel)).equals(committedDeployedHook(root, rel));
}

/**
 * Problems with a `node scripts/sync-hooks.mjs --check` spawnSync result under the off-rail tolerance;
 * [] means acceptable. Exit 0 is acceptable. Exit 1 is acceptable only when stderr holds at least one
 * non-empty line and every non-empty line is DEPLOYED_DRIFT_PREFIX followed by a path whose deployed
 * file is byte-equal to HEAD. A [canonical↔template] line, an orphan line, a
 * [templates/generic/.routekit/hooks] line, any other line, any other exit status and a spawn error are
 * problems. Callers apply it only when isOffRailSession(root) is true.
 * @param {string} root project root
 * @param {{ status: number|null, stderr?: string|Buffer, error?: Error }} r
 * @returns {string[]}
 */
export function offRailSyncCheckProblems(root, r) {
  if (r.error) return [`spawn error: ${r.error.message}`];
  if (r.status === 0) return [];
  if (r.status !== 1) return [`--check exited ${r.status}`];
  const lines = String(r.stderr ?? "").split("\n").filter((l) => l !== "");
  if (lines.length === 0) return ["--check exited 1 with an empty stderr"];
  const problems = [];
  for (const line of lines) {
    const rel = line.startsWith(DEPLOYED_DRIFT_PREFIX) ? line.slice(DEPLOYED_DRIFT_PREFIX.length) : "";
    if (rel === "") problems.push(`not tolerated off-rail: ${line}`);
    else if (!deployedEqualsCommitted(root, rel)) problems.push(`deployed .routekit/hooks/${rel} equals neither packages/hooks nor HEAD`);
  }
  return problems;
}
