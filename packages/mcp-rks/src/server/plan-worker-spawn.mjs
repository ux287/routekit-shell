// Single source of the plan worker's spawn command, args and options.
// Used by rks_plan (server/handlers/planner.mjs) and by `routekit doctor claude-cli`.
// darwin: NOT detached. The worker must survive the MCP server's death, which a
// non-detached child does on POSIX; a new session is not needed for that, and on
// macOS the planner's claude -p call must not run inside a new session.
// Other platforms keep detached: true (today's behaviour).
// backlog.fix.plan-worker-macos-no-new-session.

export const NO_NEW_SESSION_PLATFORMS = Object.freeze(['darwin']);

export function planWorkerDetached(platform = process.platform) {
  return !NO_NEW_SESSION_PLATFORMS.includes(platform);
}

export function buildPlanWorkerSpawn({
  workerScript,
  paramsFile,
  projectRoot,
  logFd = null,
  platform = process.platform,
  nodePath = process.execPath,
  parentEnv = process.env,
} = {}) {
  return {
    command: nodePath,
    args: [workerScript, paramsFile],
    options: {
      detached: planWorkerDetached(platform),
      stdio: ['ignore', 'ignore', logFd ?? 'ignore'],
      // The worker resolves its project root from this env var; pass the planned
      // project's root so a child is never resolved to the install dir.
      env: { ...parentEnv, ROUTEKIT_PROJECT_ROOT: projectRoot },
      cwd: projectRoot,
    },
  };
}
