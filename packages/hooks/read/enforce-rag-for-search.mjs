#!/usr/bin/env node
/**
 * Claude Code PreToolUse hook: Enforce RAG for search operations
 *
 * Blocks bash grep/find/rg calls and encourages use of rks_rag_query/orchestrator_query.
 *
 * Exit codes:
 *   0 = allow
 *   2 = block (message to stderr)
 */
import { normalizeToolName } from "../lib/cursor-tool-name.mjs";
import path from "path";
import { appendTelemetry } from "../system/hook-output.mjs";

const PROJECT_DIR = process.env.CLAUDE_PROJECT_DIR || process.cwd();

/**
 * Detect projectId from environment or directory name
 */
function getProjectId() {
  if (process.env.RKS_PROJECT_ID) {
    return process.env.RKS_PROJECT_ID;
  }
  return path.basename(PROJECT_DIR);
}

const SEARCH_PATTERNS = [
  /\bgrep\s+(?!-[vqc])/,  // grep but not just grep -v, -q, -c (filtering/checking)
  /\brg\s+/,              // ripgrep
  /\bfind\s+\.\s/,        // find . (exploratory)
  /\bfind\s+\.\/\s/,      // find ./ (exploratory)
];

// Words are split on whitespace, quotes and shell redirection and control operators.
const SECRET_WORD_SPLIT = /[\s"'`<>|;&(){},]+/;

/**
 * The command with secrets redacted: redactValueSecretsOnly over the full command, then every word
 * of the command that did not survive that redaction masked wherever else it occurs. Never throws;
 * returns [REDACTED] when the redactor cannot be loaded, throws or returns a non-string. A command
 * with no secret word is returned byte-identical.
 */
async function redactCommand(command) {
  try {
    const mod = await import("../lib/redact.mjs");
    if (typeof mod.redactValueSecretsOnly !== "function") return "[REDACTED]";
    const redacted = mod.redactValueSecretsOnly(command);
    if (typeof redacted !== "string") return "[REDACTED]";
    if (redacted === command) return command;
    const kept = new Set(redacted.split(SECRET_WORD_SPLIT));
    const secret = [...new Set(command.split(SECRET_WORD_SPLIT))].filter((w) => w && !kept.has(w));
    if (!secret.length) return redacted;
    const escaped = secret.sort((a, b) => b.length - a.length).map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
    return redacted.replace(new RegExp(escaped.join("|"), "g"), "[REDACTED]");
  } catch {
    return "[REDACTED]";
  }
}

function isSearchCommand(command) {
  const cmd = command.toLowerCase();
  return SEARCH_PATTERNS.some(pattern => pattern.test(cmd));
}

async function main() {
  let input = "";
  for await (const chunk of process.stdin) {
    input += chunk;
  }

  // Guarded dynamic load, never a static import: a failed static import exits 1 before main() runs,
  // which Claude Code treats as an allow. A failed load here denies every payload, before the parse.
  let shouldStandAside = null;
  try {
    const mod = await import("../lib/cursor-import-stand-aside.mjs");
    if (typeof mod.shouldStandAside !== "function") throw new Error("shouldStandAside is not a function");
    shouldStandAside = mod.shouldStandAside;
  } catch {
    process.stderr.write(
      `\nenforce-rag-for-search: tool call denied fail-closed because the hook could not load lib/cursor-import-stand-aside.mjs.\n` +
      `   Re-sync the hooks.\n\n`
    );
    process.exit(2);
  }
  let hookData;
  try {
    hookData = JSON.parse(input);
    if (shouldStandAside({ payload: hookData })) process.exit(0);
  } catch {
    denyOnRuntimeError();
  }
  if (!hookData || typeof hookData !== "object" || Array.isArray(hookData)) denyOnRuntimeError();

  const toolName = normalizeToolName(hookData.tool_name);

  // Only enforce on Bash tool
  if (toolName !== "Bash") {
    process.exit(0);
  }

  const toolInput = hookData.tool_input || {};

  // No environment escape hatch: a running hook is on. Off-rail is rks_guardrails_off, which
  // relocates this hook (backlog.fix.hooks-guardrails-env-off-switch-removed).

  const command = toolInput.command || "";

  // Check if this is a search command
  if (!isSearchCommand(command)) {
    process.exit(0);
  }

  // backlog.fix.hook-secret-redaction-at-source: redact first, truncate after. The FULL command is
  // redacted (and its secret words masked wherever they recur) before either slice below, so a value
  // straddling a cut is never left as an unrecognisable prefix. The redactor is reached by a guarded
  // dynamic import; when it cannot be loaded or throws, the command is shown as [REDACTED].
  const redactedCommand = await redactCommand(command);

  // Emit telemetry
  appendTelemetry({
    ts: new Date().toISOString(),
    blocked: true,
    reason: "grep-find-rg-detected",
    command: redactedCommand.slice(0, 200),
  });

  // Block with helpful message
  const projectId = getProjectId();

  const message = [
    "",
    "⛔ Raw search tool blocked: detected use of grep/find/rg",
    `   Command: ${redactedCommand.slice(0, 80)}${redactedCommand.length > 80 ? "..." : ""}`,
    "",
    `   💡 Run: rks_rag_query { projectId: "${projectId}", q: "your search query" }`,
    "",
    "   Or for orchestrated queries:",
    `   💡 Run: orchestrator_query { projectId: "${projectId}", query: "your question" }`,
    "",
  ].join("\n");

  process.stderr.write(message);
  process.exit(2);
}

// A runtime error denies: exit 2, empty stdout and this fixed text, never the thrown error or stdin.
// @see backlog.fix.read-tier-guard-hooks-fail-closed-on-runtime-error
function denyOnRuntimeError() {
  process.stderr.write("\nenforce-rag-for-search: tool call denied fail-closed because the hook hit a runtime error.\n\n");
  process.exit(2);
}

main().catch(() => denyOnRuntimeError());
