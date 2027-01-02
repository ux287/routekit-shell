#!/usr/bin/env node
/**
 * Claude Code PreToolUse hook: Enforce RAG/KG for discovery operations
 *
 * Blocks discovery-style file operations (broad globs, directory reads, exploratory searches)
 * and redirects to RAG/orchestrator queries. Allows known-path reads (specific files).
 *
 * Exit codes:
 *   0 = allow
 *   2 = block (message to stderr)
 */
import { normalizeToolName } from "../lib/cursor-tool-name.mjs";
import path from "path";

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

/**
 * Check if this is a discovery-style operation (broad search, no specific file)
 */
function isDiscoveryOperation(toolName, toolInput) {
  const discoveryTools = ["Glob", "Grep"];

  // Glob and Grep are always discovery-style
  if (discoveryTools.includes(toolName)) {
    const pattern = toolInput.pattern || toolInput.path || "";

    // Very broad patterns are discovery
    if (pattern.includes("**") || pattern === "*" || pattern.startsWith("*.")) {
      return true;
    }

    // Searching entire directories
    if (pattern === "." || pattern === "./" || pattern.endsWith("/")) {
      return true;
    }
  }

  // Read tool with directory-like paths
  if (toolName === "Read") {
    const filePath = toolInput.file_path || "";

    // No extension and looks like a directory
    if (!path.extname(filePath) && !filePath.includes("*")) {
      return true;
    }
  }

  // Bash with discovery commands
  if (toolName === "Bash") {
    const cmd = (toolInput.command || "").toLowerCase();

    // Common discovery patterns
    if (cmd.includes("find .") || cmd.includes("find ./")) return true;
    if (/\bls\s+-[a-z]*R/.test(cmd)) return true; // recursive ls
    if (/\btree\b/.test(cmd)) return true;
  }

  return false;
}

/**
 * Check if the path is a known/specific file (not exploratory)
 */
function isKnownPath(toolName, toolInput) {
  if (toolName === "Read") {
    const filePath = toolInput.file_path || "";
    // Has extension = specific file
    if (path.extname(filePath)) {
      return true;
    }
  }

  if (toolName === "Glob" || toolName === "Grep") {
    const pattern = toolInput.pattern || "";
    // Specific file pattern (not broad glob)
    if (!pattern.includes("**") && pattern.includes("/") && path.extname(pattern)) {
      return true;
    }
  }

  return false;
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
      `\nenforce-rag-discovery: tool call denied fail-closed because the hook could not load lib/cursor-import-stand-aside.mjs.\n` +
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

  // No environment escape hatch: a running hook is on. Off-rail is rks_guardrails_off, which
  // relocates this hook (backlog.fix.hooks-guardrails-env-off-switch-removed).

  // Only check discovery-relevant tools
  const relevantTools = ["Read", "Glob", "Grep", "Bash"];
  if (!relevantTools.includes(toolName)) {
    process.exit(0);
  }

  const toolInput = hookData.tool_input || {};

  // Allow known/specific paths
  if (isKnownPath(toolName, toolInput)) {
    process.exit(0);
  }

  // Check if this is a discovery operation
  if (!isDiscoveryOperation(toolName, toolInput)) {
    process.exit(0);
  }

  // Block discovery operations - suggest RAG
  const projectId = getProjectId();
  const targetPath = toolInput.file_path || toolInput.pattern || toolInput.path || "(unknown)";

  const message = [
    "",
    `⛔ Discovery operation blocked: ${toolName}`,
    `   Path/Pattern: ${targetPath}`,
    "",
    "   Use RAG or orchestrator queries for open-ended discovery.",
    "   If you need a specific file, provide the exact path.",
    "",
    `   💡 Run: orchestrator_query { projectId: "${projectId}", q: "your discovery question" }`,
    "",
    `   Or: rks_rag_query { projectId: "${projectId}", q: "search for specific files" }`,
    "",
  ].join("\n");

  process.stderr.write(message);
  process.exit(2);
}

// A runtime error denies: exit 2, empty stdout and this fixed text, never the thrown error or stdin.
// @see backlog.fix.read-tier-guard-hooks-fail-closed-on-runtime-error
function denyOnRuntimeError() {
  process.stderr.write("\nenforce-rag-discovery: tool call denied fail-closed because the hook hit a runtime error.\n\n");
  process.exit(2);
}

main().catch(() => denyOnRuntimeError());
