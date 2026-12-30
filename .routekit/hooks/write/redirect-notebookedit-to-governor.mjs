#!/usr/bin/env node
/**
 * Claude Code PreToolUse hook: Redirect NotebookEdit → Governor
 *
 * Intercepts ALL NotebookEdit tool calls and redirects to the Governor.
 * NotebookEdit is functionally equivalent to Edit/Write but had no
 * enforcement hooks — this closes that gap.
 *
 * Output mechanism:
 *   Exit 0 + no output = allow (guardrails off only)
 *   Exit 0 + JSON hookSpecificOutput = deny with redirect via additionalContext
 */
// Project modules load by guarded await import, never by a static import: a failed static import exits 1,
// which Claude Code treats as an allow. A rejected load, or a loaded module missing a bound export, denies
// every payload with exit 2 and a fixed reason. @see backlog.fix.read-write-tier-hooks-fail-open-on-module-load
function denyOnModuleLoadFailure(moduleName) {
  process.stderr.write(
    `\nredirect-notebookedit-to-governor: tool call denied fail-closed because the hook could not load ${moduleName}.\n` +
    `   Re-sync the hooks.\n\n`
  );
  process.exit(2);
}
let readHookInput, getProjectId, appendTelemetry,
  buildRedirectOutput, denyWithRedirect, isGuardrailsOff;
try {
  ({
    readHookInput, getProjectId, appendTelemetry,
    buildRedirectOutput, denyWithRedirect, isGuardrailsOff,
  } = await import("../system/hook-output.mjs"));
} catch {
  denyOnModuleLoadFailure("system/hook-output.mjs");
}
if (
  [readHookInput, getProjectId, appendTelemetry, buildRedirectOutput, denyWithRedirect, isGuardrailsOff]
    .some((f) => typeof f !== "function")
) denyOnModuleLoadFailure("system/hook-output.mjs");

async function main() {
  const hookData = await readHookInput();
  const toolName = hookData.tool_name;

  if (toolName !== "NotebookEdit") process.exit(0);
  if (isGuardrailsOff()) process.exit(0);

  const toolInput = hookData.tool_input || {};
  const notebookPath = toolInput.notebook_path || "";
  const projectId = getProjectId();

  appendTelemetry({
    ts: new Date().toISOString(),
    hook: "redirect-notebookedit-to-governor",
    blocked: true,
    reason: `File changes must go through a Governor. See CLAUDE.md for the Build pattern (max_turns: 80).`,
    path: notebookPath.slice(0, 200),
    projectId,
  });

  denyWithRedirect(buildRedirectOutput({
    reason: "NotebookEdit must go through the Governor. Do not edit notebooks directly.",
    agent: "governor",
    agentParams: { projectId, query: "edit notebook " + notebookPath.slice(0, 150) },
    instructions: [
      "Launch a Governor with the Build pattern from CLAUDE.md.",
      "Be specific about what to create or modify and the expected outcome.",
    ],
    project: projectId,
  }));
}

main().catch((err) => {
  process.stderr.write(`Hook error: ${err.message}\n`);
  process.exit(0);
});
