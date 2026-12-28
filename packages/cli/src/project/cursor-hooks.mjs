import fs from "node:fs";
import path from "node:path";

export const CURSOR_HOOKS_REL = ".cursor/hooks.json";
export const RKS_MCP_SERVER_NAME = "rks";
export const CURSOR_ADAPTER_REL = ".routekit/hooks/lib/cursor-hook-adapter.mjs";

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function isRksCursorEntry(entry) {
  return typeof entry?.command === "string" && entry.command.includes(CURSOR_ADAPTER_REL);
}

/**
 * Split a matcher on its top-level pipes only, so mcp__rks__(a|b) is one alternative. Each
 * alternative keeps the text outside its parentheses and the contents of each group in it.
 */
function splitAlternatives(matcher) {
  const alternatives = [{ outside: "", groups: [] }];
  let depth = 0;
  for (const c of matcher) {
    const current = alternatives[alternatives.length - 1];
    if (c === "(" && depth++ === 0) {
      current.groups.push("");
    } else if (c === ")" && depth > 0 && --depth === 0) {
      continue;
    } else if (depth > 0) {
      current.groups[current.groups.length - 1] += c;
    } else if (c === "|") {
      alternatives.push({ outside: "", groups: [] });
    } else {
      current.outside += c;
    }
  }
  return alternatives;
}

/**
 * True when a matcher names both a native tool and an mcp__ tool, at the top level
 * (Bash|mcp__rks__x) or inside a group ((Bash|mcp__rks__x)). In mcp__rks__(a|b) the prefix
 * applies to every name in the group, so that group is not a mix.
 */
function mixesToolFamilies(matcher) {
  const alternatives = splitAlternatives(matcher);
  const isMcp = (a) => [a.outside, ...a.groups].some((text) => text.includes("mcp__"));
  if (alternatives.some(isMcp) && !alternatives.every(isMcp)) return true;
  return alternatives.some((a) => isMcp(a) && !a.outside.includes("mcp__") && a.groups.some(mixesToolFamilies));
}

/**
 * Derive the rks-owned Cursor registration from the Claude registration that
 * buildHookRegistration(manifest) produces. One entry per hook, every entry failClosed:
 *   - beforeMCPExecution: PreToolUse groups whose matcher names mcp__rks__ tools or begins mcp__rks;
 *   - preToolUse: PreToolUse groups whose matcher names no MCP tool;
 *   - postToolUse: PostToolUse groups whose matcher names no MCP tool;
 *   - afterMCPExecution: PostToolUse groups whose matcher names mcp__rks__ tools or begins mcp__rks.
 * A group that names only another MCP server's tools produces no entry. Cursor's own matcher
 * field is never set: the adapter applies the Claude matcher itself.
 */
export function buildCursorHookRegistration(claudeHooks) {
  const server = RKS_MCP_SERVER_NAME;
  const entriesFor = (groups, keep, flags) => {
    const out = [];
    for (const group of groups || []) {
      const matcher = group?.matcher || "";
      if (!keep(matcher)) continue;
      for (const hook of group.hooks || []) {
        out.push({ command: `node ${CURSOR_ADAPTER_REL} ${flags} --matcher '${matcher}' -- ${hook.command}`, failClosed: true });
      }
    }
    return out;
  };
  const pre = claudeHooks?.PreToolUse;
  const post = claudeHooks?.PostToolUse;
  const nonMcp = (m) => !m.includes("mcp__");
  const namesRks = (m) => m.includes(`mcp__${server}__`) || m.startsWith(`mcp__${server}`);
  // A matcher naming both a native tool and an mcp__ tool would reach one Cursor family only and
  // silently lose the other, so it is refused. Classification of non-mixed matchers is unchanged.
  for (const [claudeEvent, groups] of [["PreToolUse", pre], ["PostToolUse", post]]) {
    for (const group of groups || []) {
      if (mixesToolFamilies(group?.matcher || "")) {
        throw new Error(
          `buildCursorHookRegistration: ${claudeEvent} matcher '${group.matcher}' mixes native tool names with mcp__ tool names; split it into one group per tool family`,
        );
      }
    }
  }
  return {
    version: 1,
    hooks: {
      // Byte-identical to the entries shipped by backlog.feat.cursor-mcp-tool-hooks.
      beforeMCPExecution: entriesFor(pre, namesRks, `--server ${server}`),
      preToolUse: entriesFor(pre, nonMcp, "--event preToolUse"),
      postToolUse: entriesFor(post, nonMcp, "--event postToolUse"),
      afterMCPExecution: entriesFor(post, namesRks, `--server ${server} --event afterMCPExecution`),
    },
  };
}

export function ensureCursorHooks({ projectRoot, claudeHooks } = {}) {
  if (!projectRoot || !claudeHooks) {
    throw new Error("ensureCursorHooks: projectRoot and claudeHooks are required");
  }
  const file = path.join(projectRoot, CURSOR_HOOKS_REL);
  const existed = fs.existsSync(file);
  let current = { version: 1, hooks: {} };
  if (existed) {
    try {
      current = JSON.parse(fs.readFileSync(file, "utf8"));
    } catch {
      return { status: "invalid", path: file };
    }
    // A file that parses but has the wrong shape is reported, never merged into (no TypeError).
    if (!isPlainObject(current)) return { status: "invalid", path: file };
    if (current.hooks !== undefined && !isPlainObject(current.hooks)) return { status: "invalid", path: file };
    if (Object.values(current.hooks || {}).some((entries) => !Array.isArray(entries))) {
      return { status: "invalid", path: file };
    }
  }
  const generated = buildCursorHookRegistration(claudeHooks);
  // Prune rks-owned entries from every existing event, including one the builder no longer
  // emits, keeping user entries in place; then append the generated entries.
  const hooks = {};
  for (const [event, entries] of Object.entries(current.hooks || {})) {
    hooks[event] = entries.filter((entry) => !isRksCursorEntry(entry));
  }
  for (const [event, entries] of Object.entries(generated.hooks)) {
    hooks[event] = [...(hooks[event] || []), ...entries];
  }
  const text = `${JSON.stringify({ ...current, version: current.version ?? 1, hooks }, null, 2)}\n`;
  if (existed && fs.readFileSync(file, "utf8") === text) {
    return { status: "present", path: file };
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return { status: existed ? "updated" : "created", path: file };
}
