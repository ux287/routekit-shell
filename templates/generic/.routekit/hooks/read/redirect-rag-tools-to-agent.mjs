#!/usr/bin/env node
/**
 * Claude Code PreToolUse hook: Redirect RAG MCP tools → Research Agent
 *
 * Intercepts direct calls to RAG/KG query tools and redirects to the
 * Research Agent. The agent provides structured answers with sources,
 * confidence scores, and provenance tracking — raw RAG queries don't.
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
    `\nredirect-rag-tools-to-agent: tool call denied fail-closed because the hook could not load ${moduleName}.\n` +
    `   Re-sync the hooks.\n\n`
  );
  process.exit(2);
}
let readHookInput, getProjectId, appendTelemetry,
  buildRedirectOutput, denyWithRedirect, isGuardrailsOff, isKeyless;
try {
  ({
    readHookInput, getProjectId, appendTelemetry,
    buildRedirectOutput, denyWithRedirect, isGuardrailsOff, isKeyless,
  } = await import("../system/hook-output.mjs"));
} catch {
  denyOnModuleLoadFailure("system/hook-output.mjs");
}
if (
  [readHookInput, getProjectId, appendTelemetry, buildRedirectOutput, denyWithRedirect, isGuardrailsOff,
    isKeyless].some((f) => typeof f !== "function")
) denyOnModuleLoadFailure("system/hook-output.mjs");

const REDIRECTED_TOOLS = {
  "mcp__rks__rks_rag_query": "RAG query",
  "mcp__rks__rks_kg_query": "knowledge graph query",
};

async function main() {
  const hookData = await readHookInput();
  if (!hookData || typeof hookData !== "object" || Array.isArray(hookData)) denyOnRuntimeError();
  const toolName = hookData.tool_name;

  if (!REDIRECTED_TOOLS[toolName]) process.exit(0);

  // The governor-token allow is settled before the guardrails-off check. Both exit 0, so no decision
  // changes, and an error in a later step can no longer deny a token-bearing governor call.
  const toolInput = hookData.tool_input || {};
  if (toolInput._governorToken) process.exit(0);
  if (isGuardrailsOff()) process.exit(0);
  // Keyless mode (INV-1 retrieval-only ceiling): the RAG retrieval path is fully keyless (local
  // embedder + LanceDB). When no LLM credential is present, allow rks_rag_query straight through to
  // the (keyless) server handler instead of dead-ending it into the keyed Research Agent. EXACT
  // tool match — rks_kg_query and every other redirected tool still redirect keyless.
  if (isKeyless() && toolName === "mcp__rks__rks_rag_query") process.exit(0);
  const projectId = toolInput.projectId || getProjectId();
  const query = toolInput.q || toolInput.query || toolInput.question || "";
  const desc = REDIRECTED_TOOLS[toolName];

  appendTelemetry({
    ts: new Date().toISOString(),
    hook: "redirect-rag-tools-to-agent",
    blocked: true,
    reason: `RAG operations must go through a Governor. See CLAUDE.md for the Build pattern.`,
    originalTool: toolName,
    query: query.slice(0, 200),
    projectId,
  });

  denyWithRedirect(buildRedirectOutput({
    reason: `${desc} redirected to Research Agent. Do not call ${toolName} directly.`,
    agent: "mcp__rks__rks_agent_research",
    agentParams: { projectId, query: query.slice(0, 150) },
    instructions: [
      "Launch a Governor — it will use rks_agent_research for RAG queries.",
    ],
    project: projectId,
  }));
}

// A runtime error denies: exit 2, empty stdout and this fixed text, never the thrown error or stdin.
// @see backlog.fix.read-tier-guard-hooks-fail-closed-on-runtime-error
function denyOnRuntimeError() {
  process.stderr.write("\nredirect-rag-tools-to-agent: tool call denied fail-closed because the hook hit a runtime error.\n\n");
  process.exit(2);
}

main().catch(() => denyOnRuntimeError());
