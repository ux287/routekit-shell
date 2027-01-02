#!/usr/bin/env node
/**
 * Claude Code PreToolUse hook: Redirect Task → Governor
 *
 * Intercepts ALL Task tool calls. Sub-agents of ANY type (Explore,
 * general-purpose, Bash, Plan, claude-code-guide, statusline-setup)
 * run in isolated context where PreToolUse hooks do not fire — meaning
 * every redirect, enforcement, and provenance hook is completely bypassed.
 *
 * The ONLY exception: Governor launches matching the exact pattern from
 * CLAUDE.md (subagent_type "general-purpose" + Governor prompt signature).
 * These are allowed through because the Governor IS the governance layer.
 *
 * Output mechanism:
 *   Exit 0 + no output = allow (Governor launch or guardrails off)
 *   Exit 0 + JSON hookSpecificOutput = deny with redirect via additionalContext
 *
 * @see backlog.hooks.block-all-task-subagents
 */
// Project modules load by guarded await import, never by a static import: a failed static import exits 1,
// which Claude Code treats as an allow. A rejected load, or a loaded module missing a bound export, denies
// every payload with exit 2 and a fixed reason. @see backlog.fix.read-write-tier-hooks-fail-open-on-module-load
function denyOnModuleLoadFailure(moduleName) {
  process.stderr.write(
    `\nredirect-task-explore-to-agent: tool call denied fail-closed because the hook could not load ${moduleName}.\n` +
    `   Re-sync the hooks.\n\n`
  );
  process.exit(2);
}
let readHookInput, getProjectId, appendTelemetry, emitAgentLaunch,
  buildRedirectOutput, denyWithRedirect, isGuardrailsOff;
try {
  ({
    readHookInput, getProjectId, appendTelemetry, emitAgentLaunch,
    buildRedirectOutput, denyWithRedirect, isGuardrailsOff,
  } = await import("../system/hook-output.mjs"));
} catch {
  denyOnModuleLoadFailure("system/hook-output.mjs");
}
if (
  [readHookInput, getProjectId, appendTelemetry, emitAgentLaunch, buildRedirectOutput, denyWithRedirect,
    isGuardrailsOff].some((f) => typeof f !== "function")
) denyOnModuleLoadFailure("system/hook-output.mjs");

/**
 * Check if this Task call matches the Governor launch pattern from CLAUDE.md.
 * All three signals must match:
 * 1. subagent_type is "general-purpose"
 * 2. prompt contains "You are the Governor"
 * 3. prompt contains "MCP tools in sequence"
 */
function isGovernorLaunch(toolInput) {
  const subagentType = toolInput.subagent_type || "";
  const prompt = toolInput.prompt || "";

  return (
    subagentType === "general-purpose" &&
    prompt.includes("You are the Governor") &&
    prompt.includes("MCP tools in sequence")
  );
}

/**
 * Extract a meaningful query from the Task tool input.
 */
function extractQuery(toolInput) {
  const prompt = toolInput.prompt || "";
  const description = toolInput.description || "";
  const source = prompt || description;
  if (source) {
    const truncated = source.slice(0, 200);
    return truncated.length < source.length
      ? truncated.replace(/[^.!?\n]*$/, "").trim() || truncated.trim()
      : truncated.trim();
  }
  return "task sub-agent request";
}

async function main() {
  const hookData = await readHookInput();
  if (!hookData || typeof hookData !== "object" || Array.isArray(hookData)) denyOnRuntimeError();
  const toolName = hookData.tool_name;

  // NOT a launch — nothing to record. Must stay the first exit and must never emit.
  if (toolName !== "Task") process.exit(0);

  // backlog.fix.agent-launch-telemetry-ledger — HOISTED above the guardrails-off exit.
  // Previously this read sat below it, so the guardrails-off branch had no subagent_type or
  // description in scope and could only have recorded a useless null-shaped launch. The hoist is
  // behavior-preserving: a side-effect-free property read on an already-parsed object, and nothing
  // between the two points reads toolInput (isGuardrailsOff() consults only process.env).
  const toolInput = hookData.tool_input || {};
  const launch = {
    subagentType: toolInput.subagent_type || "unknown",
    description: toolInput.description || extractQuery(toolInput),
  };

  // Every ALLOW path records the launch before exiting. These three branches are the ONLY ways an
  // agent starts without a redirect, so they are the complete ledger — anything not written here is
  // a launch nobody can reconcile against later.
  if (isGuardrailsOff()) {
    emitAgentLaunch({ ...launch, allowReason: "guardrails_off" });
    process.exit(0);
  }

  // Allow Governor launches through — they ARE governance
  if (toolInput.resume) {
    emitAgentLaunch({ ...launch, allowReason: "resume" });
    process.exit(0);
  }
  if (isGovernorLaunch(toolInput)) {
    emitAgentLaunch({ ...launch, allowReason: "governor_launch" });
    process.exit(0);
  }

  const projectId = getProjectId();
  const subagentType = launch.subagentType;
  const query = extractQuery(toolInput);

  appendTelemetry({
    ts: new Date().toISOString(),
    hook: "redirect-task-to-governor",
    blocked: true,
    reason: `Sub-agent work must go through a Governor. See CLAUDE.md for Build/Verify/Debug patterns.`,
    subagentType,
    query: query.slice(0, 200),
    projectId,
  });

  denyWithRedirect(buildRedirectOutput({
    reason: `Task:${subagentType} sub-agents bypass ALL governance hooks. Launch a Governor instead.`,
    agent: "governor",
    agentParams: { projectId, query },
    instructions: [
      "Only Governor launches are allowed (subagent_type: general-purpose, prompt includes \"You are the Governor\").",
      "See CLAUDE.md for the right pattern: Build (max_turns: 80), Verify (max_turns: 10), Debug (max_turns: 40).",
    ],
    project: projectId,
  }));
}

// A runtime error denies: exit 2, empty stdout and this fixed text, never the thrown error or stdin.
// @see backlog.fix.read-tier-guard-hooks-fail-closed-on-runtime-error
function denyOnRuntimeError() {
  process.stderr.write("\nredirect-task-explore-to-agent: tool call denied fail-closed because the hook hit a runtime error.\n\n");
  process.exit(2);
}

main().catch(() => denyOnRuntimeError());
