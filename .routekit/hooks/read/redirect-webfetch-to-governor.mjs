#!/usr/bin/env node
/**
 * Claude Code PreToolUse hook: Redirect WebFetch → Governor
 *
 * Intercepts ALL WebFetch tool calls and redirects to the Governor.
 * The Dispatcher does not fetch external URLs directly.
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
    `\nredirect-webfetch-to-governor: tool call denied fail-closed because the hook could not load ${moduleName}.\n` +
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
  if (!hookData || typeof hookData !== "object" || Array.isArray(hookData)) denyOnRuntimeError();
  const toolName = hookData.tool_name;

  if (toolName !== "WebFetch") process.exit(0);
  if (isGuardrailsOff()) process.exit(0);

  const toolInput = hookData.tool_input || {};
  const url = toolInput.url || "";
  const projectId = getProjectId();

  appendTelemetry({
    ts: new Date().toISOString(),
    hook: "redirect-webfetch-to-governor",
    blocked: true,
    reason: `Web access must go through a Governor. See CLAUDE.md for the Build pattern.`,
    url: url.slice(0, 200),
    projectId,
  });

  denyWithRedirect(buildRedirectOutput({
    reason: "WebFetch must go through the Governor. Do not fetch URLs directly.",
    agent: "governor",
    agentParams: { projectId, query: "fetch " + url.slice(0, 150) },
    instructions: [
      "Launch a Governor and include the URL and what information you need.",
    ],
    project: projectId,
  }));
}

// A runtime error denies: exit 2, empty stdout and this fixed text, never the thrown error or stdin.
// @see backlog.fix.read-tier-guard-hooks-fail-closed-on-runtime-error
function denyOnRuntimeError() {
  process.stderr.write("\nredirect-webfetch-to-governor: tool call denied fail-closed because the hook hit a runtime error.\n\n");
  process.exit(2);
}

main().catch(() => denyOnRuntimeError());
