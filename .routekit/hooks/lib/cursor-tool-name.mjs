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
