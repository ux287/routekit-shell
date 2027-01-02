// backlog.fix.guardrails-off-refuses-stale-server-tools: does the running MCP server expose every tool that the
// server.mjs on disk (the file the next restart loads) declares? Reads only; serverToolFreshness never throws. A check
// that cannot run reports checked: false, and rks_guardrails_off refuses on it (fail closed).
import fs from "node:fs";
import { fileURLToPath } from "node:url";

export const SERVER_SOURCE_PATH = fileURLToPath(new URL("../server.mjs", import.meta.url));

const BLOCK_START = "export const TOOL_ARG_SCHEMAS = Object.freeze({";
const BLOCK_END = "});";
const ENTRY = /^ {2}([a-z][a-z0-9_]*): [A-Za-z_$][A-Za-z0-9_$]*,$/;
const COMPUTED_ENTRY = /^ {2}\[[A-Za-z_$][A-Za-z0-9_$]*\]: [A-Za-z_$][A-Za-z0-9_$]*,$/;
const COMMENT = /^\s*\/\//;
const defaultReadSource = () => fs.readFileSync(SERVER_SOURCE_PATH, "utf8");

let loaded = null;

/** Record the tool names this process loaded (server.mjs calls it with Object.keys(TOOL_ARG_SCHEMAS)). */
export function recordLoadedToolNames(names) {
  const list = Array.isArray(names) ? names.filter((n) => typeof n === "string" && n !== "") : [];
  loaded = Object.freeze([...new Set(list)].sort());
}

/** The recorded names, or null when this process recorded none. */
export function loadedToolNames() {
  return loaded;
}

/**
 * Parse the TOOL_ARG_SCHEMAS block of server source text. Returns { names } (the sorted plain entry names, at least
 * one) or { error, line } with error block_not_found, block_not_closed, unexpected_line or no_entries (line is the
 * 1-based source line, or null). A line inside the block that is not a plain entry, a computed entry, a // comment
 * or blank is unexpected_line: a format change fails closed instead of silently dropping entries from the check.
 */
export function parseServerToolBlock(text) {
  const lines = String(text).split(/\r?\n/);
  const start = lines.indexOf(BLOCK_START);
  if (start < 0) return { error: "block_not_found", line: null };
  const names = [];
  for (let i = start + 1; i < lines.length; i++) {
    const line = lines[i];
    if (line === BLOCK_END) {
      if (names.length === 0) return { error: "no_entries", line: i + 1 };
      return { names: Object.freeze([...new Set(names)].sort()) };
    }
    const m = ENTRY.exec(line);
    if (m) {
      names.push(m[1]);
      continue;
    }
    if (COMPUTED_ENTRY.test(line) || COMMENT.test(line) || line.trim() === "") continue;
    return { error: "unexpected_line", line: i + 1 };
  }
  return { error: "block_not_closed", line: null };
}

/** The plain entry names of the TOOL_ARG_SCHEMAS block, sorted, or null when parseServerToolBlock reports an error. */
export function toolNamesFromServerSource(text) {
  return parseServerToolBlock(text).names ?? null;
}

const REMEDIES = Object.freeze({
  loaded_tools_unrecorded: "This process recorded no loaded tool names (server.mjs records them when it loads). Restart the MCP server (for example /mcp reconnect) and retry.",
  server_source_unreadable: "Restore the server source file so it can be read (for example from git), restart the MCP server and retry.",
  server_source_unparseable: "The TOOL_ARG_SCHEMAS block is not in the one-entry-per-line form this check reads. Restore server.mjs, or, if its format changed on purpose, update parseServerToolBlock in packages/mcp-rks/src/shared/server-tool-freshness.mjs to read it; then restart the MCP server and retry.",
});
const DEFAULT_REMEDY = "Fix the freshness check in packages/mcp-rks/src/shared/server-tool-freshness.mjs, restart the MCP server and retry.";

/** The remedy sentence for an unverified freshness check, by its reason (a default for any other reason). */
export function freshnessRemedy(reason) {
  return typeof reason === "string" && Object.hasOwn(REMEDIES, reason) ? REMEDIES[reason] : DEFAULT_REMEDY;
}

/**
 * { checked: true, missing, restartRequired } where missing lists the tools the source on disk declares and this
 * process did not load, or { checked: false, reason, detail, missing: [] } when the check cannot run, with reason
 * loaded_tools_unrecorded, server_source_unreadable, server_source_unparseable or freshness_check_failed. Never throws.
 */
export function serverToolFreshness(options = {}) {
  try {
    const { loaded: names = loadedToolNames(), readSource = defaultReadSource } = options ?? {};
    if (!Array.isArray(names) || names.length === 0) {
      return { checked: false, reason: "loaded_tools_unrecorded", detail: null, missing: [] };
    }
    let text;
    try {
      text = readSource();
    } catch (err) {
      return { checked: false, reason: "server_source_unreadable", detail: String(err?.code ?? err?.message ?? err), missing: [] };
    }
    const parsed = parseServerToolBlock(text);
    if (!parsed.names) {
      const detail = parsed.line === null ? parsed.error : `${parsed.error} at line ${parsed.line}`;
      return { checked: false, reason: "server_source_unparseable", detail, missing: [] };
    }
    const have = new Set(names);
    const missing = parsed.names.filter((n) => !have.has(n));
    return { checked: true, missing, restartRequired: missing.length > 0 };
  } catch (err) {
    return { checked: false, reason: "freshness_check_failed", detail: String(err?.message ?? err), missing: [] };
  }
}
