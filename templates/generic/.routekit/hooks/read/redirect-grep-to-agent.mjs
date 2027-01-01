#!/usr/bin/env node
/**
 * Claude Code PreToolUse hook: Redirect Grep → Research Agent
 *
 * Intercepts ALL Grep tool calls and redirects to the Research Agent.
 * Grep is a discovery tool — content search across the codebase is exactly
 * what the Research Agent does, but with RAG context, synthesis, and
 * structured results instead of raw grep output flooding the coordinator.
 *
 * No exceptions: all code search goes through the Research Agent.
 *
 * Output mechanism:
 *   Exit 0 + no output = allow (guardrails off only)
 *   Exit 0 + JSON hookSpecificOutput = deny with redirect via additionalContext
 *
 * @see backlog.governor.hook-routing
 */
import fs from "fs";
import path from "path";

// Project modules load by guarded await import, never by a static import: a failed static import exits 1,
// which Claude Code treats as an allow. A rejected load, or a loaded module missing a bound export, denies
// every payload with exit 2 and a fixed reason. @see backlog.fix.read-write-tier-hooks-fail-open-on-module-load
function denyOnModuleLoadFailure(moduleName) {
  process.stderr.write(
    `\nredirect-grep-to-agent: tool call denied fail-closed because the hook could not load ${moduleName}.\n` +
    `   Re-sync the hooks.\n\n`
  );
  process.exit(2);
}
let isHarnessSessionOutputPath;
try {
  ({ isHarnessSessionOutputPath } = await import("../lib/read-classification.mjs"));
} catch {
  denyOnModuleLoadFailure("lib/read-classification.mjs");
}
if (typeof isHarnessSessionOutputPath !== "function") denyOnModuleLoadFailure("lib/read-classification.mjs");
let readHookInput, getProjectId, appendTelemetry,
  buildRedirectOutput, denyWithRedirect, isGuardrailsOff, PROJECT_DIR,
  isResearchAgentOutage, emitOutageFallthrough, isKeyless;
try {
  ({
    readHookInput, getProjectId, appendTelemetry,
    buildRedirectOutput, denyWithRedirect, isGuardrailsOff, PROJECT_DIR,
    isResearchAgentOutage, emitOutageFallthrough, isKeyless,
  } = await import("../system/hook-output.mjs"));
} catch {
  denyOnModuleLoadFailure("system/hook-output.mjs");
}
if (
  [readHookInput, getProjectId, appendTelemetry, buildRedirectOutput, denyWithRedirect, isGuardrailsOff,
    isResearchAgentOutage, emitOutageFallthrough, isKeyless].some((f) => typeof f !== "function")
  || typeof PROJECT_DIR !== "string"
) denyOnModuleLoadFailure("system/hook-output.mjs");

const SCOPE_FILE = path.join(PROJECT_DIR, ".rks", "active-scope.json");

// Allow if the search path is or contains any scoped file
function isPathInActiveScope(searchPath) {
  try {
    const data = JSON.parse(fs.readFileSync(SCOPE_FILE, "utf8"));
    const allowed = Array.isArray(data.allowedFiles) ? data.allowedFiles : [];
    if (!allowed.length) return false;
    const absSearch = path.isAbsolute(searchPath) ? searchPath : path.resolve(PROJECT_DIR, searchPath);
    return allowed.some(f => {
      const a = path.isAbsolute(f) ? f : path.resolve(PROJECT_DIR, f);
      return a === absSearch || a.startsWith(absSearch + path.sep);
    });
  } catch { return false; }
}

async function main() {
  const hookData = await readHookInput();
  if (!hookData || typeof hookData !== "object" || Array.isArray(hookData)) denyOnRuntimeError();
  const toolName = hookData.tool_name;

  if (toolName !== "Grep") process.exit(0);
  if (isGuardrailsOff()) process.exit(0);

  const toolInput = hookData.tool_input || {};
  const pattern = toolInput.pattern || "";
  const searchPath = toolInput.path || ".";

  if (isPathInActiveScope(searchPath)) process.exit(0);

  // Harness session output — searching output THIS session produced is not
  // codebase exploration. This hook never consults classifyReadIntent, so the
  // carve-out there does not reach Grep; it needs its own check or an agent
  // still cannot grep its own overflowed tool output.
  if (isHarnessSessionOutputPath(searchPath, hookData.session_id)) process.exit(0);

  // Research-Agent outage fallthrough (fail-closed) — AFTER the active-scope check so scope still
  // wins. A fresh infra breadcrumb permits a bounded direct search rather than redirecting into the
  // down agent. Absent/stale/malformed → normal redirect below.
  const outage = isResearchAgentOutage(PROJECT_DIR);
  if (outage) {
    emitOutageFallthrough({ blockedTool: "Grep", targetPath: searchPath, category: outage.category, projectDir: PROJECT_DIR });
    process.exit(0);
  }

  const projectId = getProjectId();

  appendTelemetry({
    ts: new Date().toISOString(),
    hook: "redirect-grep-to-agent",
    blocked: true,
    reason: `Use a Governor to search code. See CLAUDE.md for the Verify pattern (max_turns: 10).`,
    pattern: pattern.slice(0, 200),
    path: searchPath,
    projectId,
  });

  const query = pattern
    ? `search for "${pattern.slice(0, 100)}" in ${searchPath}`
    : `search codebase in ${searchPath}`;

  // Keyless mode is MESSAGING-ONLY (INV-2): Grep still redirects (decision unchanged); with no LLM
  // credential the Research Agent is unavailable, so point at the keyless retrieval primitive.
  const instructions = isKeyless()
    ? [
        "Keyless mode (no LLM credential): the Research Agent is unavailable.",
        "Subscription route: on a machine with a Claude subscription, set RKS_SUBSCRIPTION_CREDENTIAL=1 (environment or project .env), run `claude /login` with your claude.ai account (Claude Code CLI 2.1.293 or later), and set the research agent to backend: claude-cli in .rks/agents.yaml. Starting any Governor (rks_governor_init) re-probes and restores the subscription state; with no Governor activity, hook posture falls back to keyless once the probe status file passes its TTL.",
        "Use rks_rag_query for keyless semantic retrieval over the knowledge base instead of raw Grep.",
      ]
    : [
        "Launch a Governor with the Verify pattern from CLAUDE.md.",
        "Tell the Governor what pattern you are searching for and why.",
      ];

  denyWithRedirect(buildRedirectOutput({
    reason: `Code search must go through the Research Agent, not direct Grep.`,
    agent: "mcp__rks__rks_agent_research",
    agentParams: { projectId, query },
    instructions,
    project: projectId,
  }));
}

// A runtime error denies: exit 2, empty stdout and this fixed text, never the thrown error or stdin.
// @see backlog.fix.read-tier-guard-hooks-fail-closed-on-runtime-error
function denyOnRuntimeError() {
  process.stderr.write("\nredirect-grep-to-agent: tool call denied fail-closed because the hook hit a runtime error.\n\n");
  process.exit(2);
}

main().catch(() => denyOnRuntimeError());
