#!/usr/bin/env node
// Cursor -> Claude hook adapter for rks hooks.
// Usage:
//   node .routekit/hooks/lib/cursor-hook-adapter.mjs --server rks --matcher '<m>' -- <hook command>
//     beforeMCPExecution -> PreToolUse (no --event: the shipped form)
//   node .routekit/hooks/lib/cursor-hook-adapter.mjs --event preToolUse --matcher '<m>' -- <hook command>
//   node .routekit/hooks/lib/cursor-hook-adapter.mjs --event postToolUse --matcher '<m>' -- <hook command>
//   node .routekit/hooks/lib/cursor-hook-adapter.mjs --server rks --event afterMCPExecution --matcher '<m>' -- <hook command>
// The observer events (postToolUse, afterMCPExecution) output {}; a hook failure other than
// exit 2 makes the adapter exit non-zero.
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { isRecognisedToolName, normalizeToolName } from "./cursor-tool-name.mjs";

// Write-family tools and the path field each one must carry. Every present path field must also be a
// non-empty string (the path rule of backlog.fix.claude-write-tools-meet-every-write-guard).
const WRITE_FAMILY_PATH_FIELD = Object.freeze({ Edit: "file_path", Write: "file_path", NotebookEdit: "notebook_path" });
const PATH_FIELDS = Object.freeze(["file_path", "notebook_path", "path"]);

export const ALLOW = Object.freeze({ permission: "allow" });
// Inner hook timeout. A hook that has not finished by then is denied with a message.
export const HOOK_TIMEOUT_MS = 20_000;

function deny(message) {
  return { permission: "deny", user_message: message, agent_message: message };
}

export function toClaudePayload(cursorPayload) {
  const raw = cursorPayload?.tool_input;
  let toolInput = raw ?? {};
  if (typeof raw === "string") {
    try {
      toolInput = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  return {
    ...cursorPayload,
    hook_event_name: "PreToolUse",
    tool_name: `mcp__${cursorPayload.mcp_server_name}__${cursorPayload.tool_name}`,
    tool_input: toolInput,
  };
}

export function matchesClaudeMatcher(matcher, toolName) {
  return new RegExp(`^(?:${matcher})$`).test(toolName);
}

export function toCursorDecision({ status, stdout = "", stderr = "" }) {
  if (status === 2) {
    const message = stderr.trim() || "Blocked by rks hook";
    return { permission: "deny", user_message: message, agent_message: message };
  }
  let parsed = null;
  try {
    parsed = stdout.trim() ? JSON.parse(stdout) : null;
  } catch {
    parsed = null;
  }
  const out = parsed?.hookSpecificOutput;
  if (out?.permissionDecision === "deny") {
    const reason = out.permissionDecisionReason || "Blocked by rks hook";
    const context = out.additionalContext ? `\n${out.additionalContext}` : "";
    return { permission: "deny", user_message: reason, agent_message: `${reason}${context}` };
  }
  if (status !== 0) {
    throw new Error(`rks hook exited ${status}: ${stderr.trim()}`);
  }
  return ALLOW;
}

function optionValue(opts, name) {
  const i = opts.indexOf(name);
  return i < 0 ? undefined : opts[i + 1];
}

function parseMaybeJson(value) {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

function spawnHook(hookFile, hookArgs, claudePayload) {
  return spawnSync(hookFile, hookArgs, {
    shell: false,
    input: JSON.stringify(claudePayload),
    encoding: "utf8",
    // RKS_CURSOR_NATIVE_HOOK marks a natively run hook so it never stands aside
    // (CURSOR_NATIVE_HOOK_ENV in ./cursor-import-stand-aside.mjs).
    env: { ...process.env, RKS_CURSOR_NATIVE_HOOK: "1" },
    timeout: HOOK_TIMEOUT_MS,
  });
}

function preToolUse(payload, matcher, hookFile, hookArgs) {
  // A payload without a string tool_name cannot be matched, so it is denied: allowing it would let
  // a malformed or changed Cursor payload shape bypass every preToolUse hook (fail closed).
  if (typeof payload?.tool_name !== "string") return deny("rks: preToolUse payload has no string tool_name");
  // MCP tools are governed by beforeMCPExecution entries, never by a preToolUse entry.
  if (payload.tool_name.startsWith("MCP:")) return ALLOW;
  const toolName = normalizeToolName(payload.tool_name);
  // A tool rks cannot classify is denied on every entry, before the matcher test, so it cannot pass
  // every write guard unchecked (fail closed). backlog.fix.cursor-pretooluse-unrecognised-tool-name-denied
  if (!isRecognisedToolName(toolName)) {
    return deny(`rks: Cursor tool ${JSON.stringify(payload.tool_name)} is not recognised by rks hooks; denied until its write guards are defined`);
  }
  // A write-family call must carry its own path field, and every path field it carries must be a
  // non-empty string: the write guards derive their path from these fields. Checked before the matcher
  // test, so every entry denies it whatever its matcher.
  const ownField = WRITE_FAMILY_PATH_FIELD[toolName];
  if (ownField) {
    const input = parseMaybeJson(payload.tool_input);
    const fields = input && typeof input === "object" ? input : {};
    for (const field of [ownField, ...PATH_FIELDS.filter((f) => f !== ownField)]) {
      if (field !== ownField && !Object.prototype.hasOwnProperty.call(fields, field)) continue;
      const value = fields[field];
      if (typeof value !== "string" || value === "") {
        return deny(`rks: Cursor ${toolName} call has no usable ${field} (it must be a non-empty string); denied before any write guard runs`);
      }
    }
  }
  let matched;
  try {
    matched = matchesClaudeMatcher(matcher, toolName);
  } catch {
    return deny(`rks: invalid hook matcher ${JSON.stringify(matcher)}`);
  }
  if (!matched) return ALLOW;
  const claudePayload = {
    ...payload,
    hook_event_name: "PreToolUse",
    tool_name: toolName,
    tool_input: parseMaybeJson(payload.tool_input) ?? {},
  };
  const result = spawnHook(hookFile, hookArgs, claudePayload);
  if (result.error) {
    return deny(`rks: hook ${[hookFile, ...hookArgs].join(" ")} did not complete (${result.error.code || result.error.message})`);
  }
  return toCursorDecision({ status: result.status, stdout: result.stdout, stderr: result.stderr });
}

// postToolUse / afterMCPExecution: run the hook as a Claude PostToolUse hook and output {}.
// A hook that fails (spawn error or an exit status other than 0 or 2) throws, so the adapter
// exits non-zero.
function observer(claudePayload, matcher, hookFile, hookArgs) {
  if (!matchesClaudeMatcher(matcher, claudePayload.tool_name)) return {};
  const result = spawnHook(hookFile, hookArgs, claudePayload);
  if (result.error) {
    throw new Error(`rks hook ${[hookFile, ...hookArgs].join(" ")} did not complete (${result.error.code || result.error.message})`);
  }
  if (result.status !== 0 && result.status !== 2) {
    throw new Error(`rks hook exited ${result.status}: ${(result.stderr || "").trim()}`);
  }
  return {};
}

function postToolUse(payload, matcher, hookFile, hookArgs) {
  if (typeof payload?.tool_name !== "string" || payload.tool_name.startsWith("MCP:")) return {};
  return observer(
    {
      ...payload,
      hook_event_name: "PostToolUse",
      tool_name: normalizeToolName(payload.tool_name),
      tool_input: parseMaybeJson(payload.tool_input) ?? {},
      tool_response: parseMaybeJson(payload.tool_output),
    },
    matcher,
    hookFile,
    hookArgs,
  );
}

function afterMCPExecution(payload, server, matcher, hookFile, hookArgs) {
  if (payload?.mcp_server_name !== server) return {};
  return observer(
    {
      ...payload,
      hook_event_name: "PostToolUse",
      tool_name: `mcp__${server}__${payload.tool_name}`,
      tool_input: parseMaybeJson(payload.tool_input) ?? {},
      tool_response: parseMaybeJson(payload.result_json),
    },
    matcher,
    hookFile,
    hookArgs,
  );
}

export function runAdapter(argv, stdinText) {
  const sep = argv.indexOf("--");
  if (sep < 0 || sep + 1 >= argv.length) {
    throw new Error("usage: cursor-hook-adapter.mjs --server <name> --matcher <claude matcher> -- <hook argv...>");
  }
  const opts = argv.slice(0, sep);
  // The hook argv arrives already split and unquoted by Cursor's shell. Spawn it as-is, with no
  // shell, so a project path containing a space or shell metacharacter stays one argument.
  const hookFile = argv[sep + 1];
  const hookArgs = argv.slice(sep + 2);
  const event = optionValue(opts, "--event");
  if (event !== undefined) {
    const matcher = optionValue(opts, "--matcher");
    if (typeof matcher !== "string") throw new Error("cursor-hook-adapter: --matcher is required");
    let payload;
    try {
      payload = JSON.parse(stdinText);
    } catch {
      if (event === "preToolUse") return deny("rks: unparseable preToolUse payload");
      throw new Error(`rks: unparseable ${event} payload`);
    }
    if (event === "preToolUse") return preToolUse(payload, matcher, hookFile, hookArgs);
    if (event === "postToolUse") return postToolUse(payload, matcher, hookFile, hookArgs);
    if (event === "afterMCPExecution") {
      const server = optionValue(opts, "--server");
      if (typeof server !== "string") throw new Error("cursor-hook-adapter: afterMCPExecution needs --server");
      return afterMCPExecution(payload, server, matcher, hookFile, hookArgs);
    }
    throw new Error(`cursor-hook-adapter: unknown --event ${JSON.stringify(event)}`);
  }
  const server = opts[opts.indexOf("--server") + 1];
  const matcher = opts[opts.indexOf("--matcher") + 1];
  // Unparseable input or an invalid matcher denies with a message rather than crashing: a crash
  // would also block (failClosed), but the agent would not be told why.
  let payload;
  try {
    payload = JSON.parse(stdinText);
  } catch {
    return deny("rks: unparseable beforeMCPExecution payload");
  }
  if (payload?.mcp_server_name !== server) return ALLOW;
  const claudePayload = toClaudePayload(payload);
  if (!claudePayload) return deny("rks: unparseable tool_input for an rks MCP call");
  let matched;
  try {
    matched = matchesClaudeMatcher(matcher, claudePayload.tool_name);
  } catch {
    return deny(`rks: invalid hook matcher ${JSON.stringify(matcher)}`);
  }
  if (!matched) return ALLOW;
  const result = spawnSync(hookFile, hookArgs, {
    shell: false,
    input: JSON.stringify(claudePayload),
    encoding: "utf8",
    // RKS_CURSOR_NATIVE_HOOK marks a natively run hook so it never stands aside
    // (CURSOR_NATIVE_HOOK_ENV in ./cursor-import-stand-aside.mjs).
    env: { ...process.env, RKS_CURSOR_NATIVE_HOOK: "1" },
    timeout: HOOK_TIMEOUT_MS,
  });
  if (result.error) {
    return deny(`rks: hook ${[hookFile, ...hookArgs].join(" ")} did not complete (${result.error.code || result.error.message})`);
  }
  return toCursorDecision({ status: result.status, stdout: result.stdout, stderr: result.stderr });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let input = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => (input += chunk));
  process.stdin.on("end", () => {
    process.stdout.write(`${JSON.stringify(runAdapter(process.argv.slice(2), input))}\n`);
  });
}
