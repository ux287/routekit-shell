/**
 * Cursor imported-hook stand-aside for rks hooks.
 *
 * Cursor (Third-Party Imports on) runs the Claude-format hooks it imports from
 * .claude/settings.json AND the native rks entries in .cursor/hooks.json for one
 * tool call. An imported hook stands aside (exit 0, no output) only when a native
 * rks adapter entry would run the same hook script for the same event and tool.
 * Anything uncertain returns false, so the imported hook enforces.
 *
 * Static imports: node builtins and ./cursor-tool-name.mjs only. Guarded hooks
 * (block-git-during-off-rail, protect-system-files) load this by dynamic import.
 *
 * @see backlog.feat.cursor-imported-hook-stand-aside
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { normalizeToolName } from "./cursor-tool-name.mjs";

export const CURSOR_NATIVE_HOOK_ENV = "RKS_CURSOR_NATIVE_HOOK";
const CURSOR_HOOKS_REL = ".cursor/hooks.json";
const CURSOR_ADAPTER_REL = ".routekit/hooks/lib/cursor-hook-adapter.mjs";

export function hookScriptRel(hookPath) {
  if (typeof hookPath !== "string" || hookPath === "") return null;
  const file = hookPath.startsWith("file:") ? fileURLToPath(hookPath) : hookPath;
  const parts = file.split(/[\\/]/).filter(Boolean);
  if (parts.length < 2) return null;
  return `.routekit/hooks/${parts.slice(-2).join("/")}`;
}

function readOption(opts, name) {
  const match = opts.match(new RegExp(`(?:^|\\s)--${name}\\s+(?:'([^']*)'|(\\S+))`));
  return match ? (match[1] ?? match[2]) : undefined;
}

export function nativeTarget(payload) {
  const tool = payload?.tool_name;
  if (typeof tool !== "string") return null;
  const mcpTool = tool.startsWith("MCP:") ? tool.slice(4) : undefined;
  if (payload.hook_event_name === "preToolUse") {
    return mcpTool !== undefined ? { event: "beforeMCPExecution", mcpTool } : { event: "preToolUse", tool };
  }
  if (payload.hook_event_name === "postToolUse") {
    return mcpTool !== undefined ? { event: "afterMCPExecution", mcpTool } : { event: "postToolUse", tool };
  }
  return null;
}

export function coversHook(entry, target, script, payload) {
  if (entry?.failClosed !== true) return false;
  const command = entry?.command;
  if (typeof command !== "string" || !command.includes(CURSOR_ADAPTER_REL)) return false;
  const sep = command.indexOf(" -- ");
  if (sep < 0) return false;
  const opts = command.slice(0, sep);
  const hookTokens = command.slice(sep + 4).split(/\s+/);
  if (!hookTokens.some((token) => token.replace(/["']/g, "").endsWith(script))) return false;
  const event = readOption(opts, "event");
  if (event === undefined ? target.event !== "beforeMCPExecution" : event !== target.event) return false;
  const matcher = readOption(opts, "matcher");
  if (typeof matcher !== "string") return false;
  let toolName;
  if (target.mcpTool !== undefined) {
    const server = readOption(opts, "server");
    if (!server) return false;
    if (typeof payload.mcp_server_name === "string" && payload.mcp_server_name !== server) return false;
    toolName = `mcp__${server}__${target.mcpTool}`;
  } else {
    toolName = normalizeToolName(target.tool);
  }
  return new RegExp(`^(?:${matcher})$`).test(toolName);
}

export function shouldStandAside({ payload, hookPath = process.argv[1], env = process.env, projectDir } = {}) {
  try {
    if (!payload || typeof payload !== "object") return false;
    if (typeof payload.cursor_version !== "string" || payload.cursor_version === "") return false;
    if (env?.[CURSOR_NATIVE_HOOK_ENV] === "1") return false;
    const target = nativeTarget(payload);
    const script = hookScriptRel(hookPath);
    if (!target || !script) return false;
    const root = projectDir || env?.CURSOR_PROJECT_DIR || env?.CLAUDE_PROJECT_DIR || process.cwd();
    const registration = JSON.parse(fs.readFileSync(path.join(root, CURSOR_HOOKS_REL), "utf8"));
    const entries = registration?.hooks?.[target.event];
    if (!Array.isArray(entries)) return false;
    return entries.some((entry) => coversHook(entry, target, script, payload));
  } catch {
    return false;
  }
}
