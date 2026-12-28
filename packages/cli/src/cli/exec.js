// routekit exec is refused (backlog.fix.cli-commands-open-governor-session). It makes no MCP call,
// so it imports nothing.

export async function handleExecCommand({
  kv,
  SHELL_ROOT,
  readStdin,
  ensureDir,
}) {
  if (kv.project === true) { console.error("routekit exec: --project requires a value"); process.exit(2); }
  if (kv.label === true) { console.error("routekit exec: --label requires a value"); process.exit(2); }
  const projectId = typeof kv.project === "string" ? kv.project : null;
  const label = typeof kv.label === "string" ? kv.label : null;
  if (!projectId || !label) {
    console.error("usage: routekit exec --project <id> --label <label> [--apply] [--yes] [--skip-tests]");
    process.exit(2);
  }
  // backlog.fix.cli-commands-open-governor-session: rks_exec is admitted only at chain state planned,
  // which a session reaches through its own rks_plan. A new CLI session cannot execute an existing plan
  // label without re-planning, and re-planning would execute a different plan, so the command is
  // refused before any process is spawned. The unused command whitelist (and its RKS_EXEC_EXTRA_CMDS
  // read) went with the tokenless rks_exec call.
  console.error("routekit exec refused (exec_ungoverned): rks_exec is admitted only after rks_plan in the same story-flow Governor session; this command cannot execute an existing plan label. Use the Build Governor.");
  process.exit(1);
}
