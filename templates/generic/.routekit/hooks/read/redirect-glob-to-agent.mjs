#!/usr/bin/env node
/**
 * Claude Code PreToolUse hook: Redirect Glob → Research Agent
 *
 * Intercepts ALL Glob tool calls and redirects to the Research Agent.
 * Glob is a discovery tool — file pattern matching is exactly what the
 * Research Agent does, but with RAG context and structured results instead
 * of raw file listings flooding the coordinator.
 *
 * No exceptions: all file discovery goes through the Research Agent.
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
    `\nredirect-glob-to-agent: tool call denied fail-closed because the hook could not load ${moduleName}.\n` +
    `   Re-sync the hooks.\n\n`
  );
  process.exit(2);
}
let readHookInput, getProjectId, appendTelemetry,
  buildRedirectOutput, denyWithRedirect, isGuardrailsOff, PROJECT_DIR,
  isResearchAgentOutage, emitOutageFallthrough;
try {
  ({
    readHookInput, getProjectId, appendTelemetry,
    buildRedirectOutput, denyWithRedirect, isGuardrailsOff, PROJECT_DIR,
    isResearchAgentOutage, emitOutageFallthrough,
  } = await import("../system/hook-output.mjs"));
} catch {
  denyOnModuleLoadFailure("system/hook-output.mjs");
}
if (
  [readHookInput, getProjectId, appendTelemetry, buildRedirectOutput, denyWithRedirect, isGuardrailsOff,
    isResearchAgentOutage, emitOutageFallthrough].some((f) => typeof f !== "function")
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

  if (toolName !== "Glob") process.exit(0);
  if (isGuardrailsOff()) process.exit(0);

  const toolInput = hookData.tool_input || {};
  const pattern = toolInput.pattern || "";
  const searchPath = toolInput.path || ".";

  if (isPathInActiveScope(searchPath)) process.exit(0);

  // Research-Agent outage fallthrough (fail-closed) — AFTER the active-scope check so scope still
  // wins. A fresh infra breadcrumb permits a bounded direct file discovery rather than redirecting
  // into the down agent. Absent/stale/malformed → normal redirect below.
  const outage = isResearchAgentOutage(PROJECT_DIR);
  if (outage) {
    emitOutageFallthrough({ blockedTool: "Glob", targetPath: searchPath, category: outage.category, projectDir: PROJECT_DIR });
    process.exit(0);
  }

  const projectId = getProjectId();

  appendTelemetry({
    ts: new Date().toISOString(),
    hook: "redirect-glob-to-agent",
    blocked: true,
    reason: `Use a Governor to find files. See CLAUDE.md for the Verify pattern (max_turns: 10).`,
    pattern: pattern.slice(0, 200),
    path: searchPath,
    projectId,
  });

  const query = pattern
    ? `find files matching "${pattern.slice(0, 100)}" in ${searchPath}`
    : `list files in ${searchPath}`;

  denyWithRedirect(buildRedirectOutput({
    reason: `File discovery must go through the Research Agent, not direct Glob.`,
    agent: "mcp__rks__rks_agent_research",
    agentParams: { projectId, query },
    instructions: [
      "Launch a Governor with the Verify pattern from CLAUDE.md.",
      "Tell the Governor what files you need and why — it will use the right agent.",
    ],
    project: projectId,
  }));
}

// A runtime error denies: exit 2, empty stdout and this fixed text, never the thrown error or stdin.
// @see backlog.fix.read-tier-guard-hooks-fail-closed-on-runtime-error
function denyOnRuntimeError() {
  process.stderr.write("\nredirect-glob-to-agent: tool call denied fail-closed because the hook hit a runtime error.\n\n");
  process.exit(2);
}

main().catch(() => denyOnRuntimeError());
