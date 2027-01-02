/**
 * Cursor tool-name normalization for rks hooks.
 *
 * Cursor's Agents Window imports .claude/settings.json hooks and maps the
 * Claude matcher `Bash` to its own `Shell` tool. rks hooks compare tool_name
 * against Claude names, so a Cursor payload is normalized to the Claude name
 * before any comparison. Claude payloads pass through unchanged.
 *
 * @see backlog.feat.cursor-hooks-shell-tool-name
 * @see research.2026.12.08.cursor-local-hook-port
 */

export const CURSOR_TO_CLAUDE_TOOL_NAMES = Object.freeze({ Shell: "Bash" });

// Normalized tool names the Cursor preToolUse adapter admits. A frozen array literal, never derived
// from .cursor/hooks.json or buildHookRegistration: admitting a name is a deliberate edit here, not a
// side effect of registering a hook. Every other name (Delete, MultiEdit, any unobserved edit tool) is
// denied until its payload is captured (decision B3).
// @see backlog.fix.cursor-pretooluse-unrecognised-tool-name-denied
export const RECOGNISED_TOOL_NAMES = Object.freeze([
  "Bash",
  "Read",
  "Grep",
  "Glob",
  "Task",
  "Edit",
  "Write",
  "NotebookEdit",
  "WebSearch",
  "WebFetch",
  "EnterPlanMode",
  "ExitPlanMode",
]);

// True only for a string whose normalized name is in RECOGNISED_TOOL_NAMES (so Cursor Shell is recognised).
export function isRecognisedToolName(name) {
  if (typeof name !== "string") return false;
  return RECOGNISED_TOOL_NAMES.includes(normalizeToolName(name));
}

export function normalizeToolName(name) {
  if (typeof name !== "string") return name;
  return Object.prototype.hasOwnProperty.call(CURSOR_TO_CLAUDE_TOOL_NAMES, name)
    ? CURSOR_TO_CLAUDE_TOOL_NAMES[name]
    : name;
}

export function normalizeHookPayload(payload) {
  if (!payload || typeof payload !== "object") return payload;
  const toolName = normalizeToolName(payload.tool_name);
  if (toolName === payload.tool_name) return payload;
  return { ...payload, tool_name: toolName, original_tool_name: payload.tool_name };
}
