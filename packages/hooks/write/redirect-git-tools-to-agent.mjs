#!/usr/bin/env node
/**
 * Claude Code PreToolUse hook: Redirect git MCP tools → Git Agent
 *
 * Intercepts direct calls to git MCP tools (rks_git_commit, rks_git_branch,
 * rks_checkout, rks_git_merge, rks_git_state, rks_stash, rks_restore) and
 * blocks with structured JSON redirecting to rks_agent_git. Two exceptions: rks_stash routes to
 * a tokened rks_stash call, and rks_checkout routes to the /ops skill's tokened rks_checkout.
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
    `\nredirect-git-tools-to-agent: tool call denied fail-closed because the hook could not load ${moduleName}.\n` +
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

const REDIRECTED_TOOLS = {
  "mcp__rks__rks_git_commit": "git commit",
  "mcp__rks__rks_git_branch": "git branch",
  "mcp__rks__rks_checkout": "git checkout",
  "mcp__rks__rks_git_merge": "git merge",
  "mcp__rks__rks_git_state": "git state",
  "mcp__rks__rks_stash": "git stash",
  "mcp__rks__rks_restore": "git restore",
  "mcp__rks__rks_cherry_pick": "git cherry-pick",
  "mcp__rks__rks_tag": "git tag",
};

async function main() {
  const hookData = await readHookInput();
  const toolName = hookData.tool_name;

  if (!REDIRECTED_TOOLS[toolName]) process.exit(0);
  if (isGuardrailsOff()) process.exit(0);

  const toolInput = hookData.tool_input || {};
  if (toolInput._governorToken) process.exit(0);
  const projectId = toolInput.projectId || getProjectId();
  const desc = REDIRECTED_TOOLS[toolName];
  const request = toolInput.message || toolInput.branch || toolInput.ref || desc;

  appendTelemetry({
    ts: new Date().toISOString(),
    hook: "redirect-git-tools-to-agent",
    blocked: true,
    reason: `Git operations must go through a Governor. See CLAUDE.md for the Build pattern.`,
    originalTool: toolName,
    projectId,
  });

  // rks_stash is routed differently from the rest: the git agent CANNOT create a stash, and a
  // stash it did create would have no restore path. The tokened rks_stash MCP tool is the only
  // path that registers an auto-pop against the Governor session, so that is where a stash
  // intent must go. The deny is unchanged — only the destination differs.
  const isStash = toolName === "mcp__rks__rks_stash";

  // rks_checkout is routed to the ops flow (backlog.fix.governed-checkout-route-on-subscription):
  // the ops flow admits the deterministic, tokened rks_checkout, which runs git with no LLM and so
  // works on any credential. The git agent refuses on the subscription credential (api_backend_only),
  // so naming it here pointed at the one route that cannot run there. The deny is unchanged.
  if (toolName === "mcp__rks__rks_checkout") {
    denyWithRedirect(buildRedirectOutput({
      reason: `${desc} goes through the /ops skill: its ops Governor calls the tokened rks_checkout, which runs git directly with no LLM and works on any credential. Do not call ${toolName} without a Governor session.`,
      agent: "mcp__rks__rks_governor_init",
      agentParams: { projectId, flowType: "ops" },
      instructions: [
        "Launch the /ops skill. Its ops Governor calls rks_governor_init with flowType 'ops', then rks_checkout({ projectId, branch, _governorToken }).",
        "Do not use the Git Agent for a checkout: it cannot run without an API key.",
      ],
      project: projectId,
    }));
    return;
  }

  denyWithRedirect(buildRedirectOutput({
    reason: isStash
      ? `${desc} must go through the tokened rks_stash tool, not the Git Agent — the agent cannot create a stash and cannot register an auto-pop. Do not call ${toolName} without a Governor session.`
      : `${desc} redirected to Git Agent. Do not call ${toolName} directly.`,
    agent: isStash ? "mcp__rks__rks_governor_init" : "mcp__rks__rks_agent_git",
    agentParams: isStash ? { projectId } : { projectId, request },
    instructions: isStash
      ? [
          "Call rks_governor_init to obtain a session token, then call rks_stash with _governorToken.",
          "That path registers an auto-pop so the stash cannot be abandoned when the session ends.",
        ]
      : [
          "Launch a Governor — it will use rks_agent_git for git operations.",
        ],
    project: projectId,
  }));
}

main().catch((err) => {
  process.stderr.write(`Hook error: ${err.message}\n`);
  process.exit(0);
});
