#!/usr/bin/env node
// Project modules load by guarded await import, never by a static import: a failed static import exits 1,
// which Claude Code treats as an allow. A rejected load, or a loaded module missing a bound export, denies
// every payload with exit 2 and a fixed reason. @see backlog.fix.read-write-tier-hooks-fail-open-on-module-load
function denyOnModuleLoadFailure(moduleName) {
  process.stderr.write(
    `\nredirect-github-tools-to-governor: tool call denied fail-closed because the hook could not load ${moduleName}.\n` +
    `   Re-sync the hooks.\n\n`
  );
  process.exit(2);
}
let readHookInput, isGuardrailsOff, buildRedirectOutput, denyWithRedirect, getProjectId;
try {
  ({
    readHookInput,
    isGuardrailsOff,
    buildRedirectOutput,
    denyWithRedirect,
    getProjectId,
  } = await import("../system/hook-output.mjs"));
} catch {
  denyOnModuleLoadFailure("system/hook-output.mjs");
}
if (
  [readHookInput, isGuardrailsOff, buildRedirectOutput, denyWithRedirect, getProjectId]
    .some((f) => typeof f !== "function")
) denyOnModuleLoadFailure("system/hook-output.mjs");

const BLOCKED_TOOLS = new Set([
  "mcp__github__create_or_update_file",
  "mcp__github__push_files",
  "mcp__github__merge_pull_request",
  "mcp__github__create_issue",
  "mcp__github__update_issue",
  "mcp__github__add_issue_comment",
]);

const hookData = await readHookInput();
const { tool_name, tool_input = {} } = hookData;

if (!BLOCKED_TOOLS.has(tool_name)) process.exit(0);
if (isGuardrailsOff()) process.exit(0);
if (tool_input._governorToken) process.exit(0);

denyWithRedirect(buildRedirectOutput({
  reason: "GitHub write tools require a governed Ship Governor session",
  agent: "mcp__rks__rks_agent_ship",
  agentParams: { projectId: getProjectId() },
  instructions: [
    "Initialize a Ship Governor first: rks_governor_init({ flowType: 'ship' })",
    "Then retry the GitHub tool call with _governorToken included in tool_input",
  ],
}));
