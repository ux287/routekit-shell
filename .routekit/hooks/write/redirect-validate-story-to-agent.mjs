#!/usr/bin/env node
/**
 * Claude Code PreToolUse hook: Redirect rks_validate_story → Product Owner Agent
 *
 * Intercepts direct calls to mcp__rks__rks_validate_story and blocks with
 * structured JSON redirecting to mcp__rks__rks_agent_validate_story.
 *
 * Output mechanism:
 *   Exit 0 + JSON hookSpecificOutput = deny with redirect via additionalContext
 *
 * @see backlog.governor.hook-routing
 */
// Project modules load by guarded await import, never by a static import: a failed static import exits 1,
// which Claude Code treats as an allow. A rejected load, or a loaded module missing a bound export, denies
// every payload with exit 2 and a fixed reason. @see backlog.fix.read-write-tier-hooks-fail-open-on-module-load
function denyOnModuleLoadFailure(moduleName) {
  process.stderr.write(
    `\nredirect-validate-story-to-agent: tool call denied fail-closed because the hook could not load ${moduleName}.\n` +
    `   Re-sync the hooks.\n\n`
  );
  process.exit(2);
}
let readHookInput, appendTelemetry,
  buildRedirectOutput, denyWithRedirect, isGuardrailsOff;
try {
  ({
    readHookInput, appendTelemetry,
    buildRedirectOutput, denyWithRedirect, isGuardrailsOff,
  } = await import("../system/hook-output.mjs"));
} catch {
  denyOnModuleLoadFailure("system/hook-output.mjs");
}
if (
  [readHookInput, appendTelemetry, buildRedirectOutput, denyWithRedirect, isGuardrailsOff]
    .some((f) => typeof f !== "function")
) denyOnModuleLoadFailure("system/hook-output.mjs");

async function main() {
  const hookData = await readHookInput();
  const toolName = hookData.tool_name;

  if (toolName !== "mcp__rks__rks_validate_story") process.exit(0);
  if (isGuardrailsOff()) process.exit(0);

  const toolInput = hookData.tool_input || {};
  const projectId = toolInput.projectId || "";
  const problemId = toolInput.problemId || "";

  appendTelemetry({
    ts: new Date().toISOString(),
    hook: "redirect-validate-story-to-agent",
    blocked: true,
    reason: `Story validation must go through a Governor. See CLAUDE.md for the Build pattern.`,
    problemId,
    projectId,
  });

  denyWithRedirect(buildRedirectOutput({
    reason: `rks_validate_story redirected to Product Owner Agent. Do not call it directly.`,
    agent: "mcp__rks__rks_agent_validate_story",
    agentParams: { projectId, problemId },
    instructions: [
      "Launch a Governor — it will use rks_agent_validate_story.",
    ],
    project: projectId,
  }));
}

main().catch((err) => {
  process.stderr.write(`Hook error: ${err.message}\n`);
  process.exit(0);
});
