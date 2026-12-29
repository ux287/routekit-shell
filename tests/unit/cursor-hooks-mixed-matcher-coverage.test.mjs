import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildHookRegistration } from "../../packages/cli/src/project/bootstrap.mjs";
import { CURSOR_ADAPTER_REL, buildCursorHookRegistration } from "../../packages/cli/src/project/cursor-hooks.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

function realRegistration() {
  const manifest = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, ".routekit", "hooks-manifest.json"), "utf8"));
  return buildHookRegistration(manifest);
}

const endsWithHook = (entries, command) => (entries ?? []).some((e) => e.command.endsWith(` -- ${command}`));

// One Claude hook group with a single command hook.
const group = (matcher, command) => [{ matcher, hooks: [{ type: "command", command }] }];

// One Claude hook group with one command hook per command.
const groupOf = (matcher, commands) => [{ matcher, hooks: commands.map((command) => ({ type: "command", command })) }];

// Split a matcher on the pipes outside any parentheses, so mcp__rks__(a|b) is one alternative.
function topLevelAlternatives(matcher) {
  const alternatives = [""];
  let depth = 0;
  for (const c of matcher) {
    if (c === "|" && depth === 0) {
      alternatives.push("");
      continue;
    }
    if (c === "(") depth++;
    if (c === ")") depth--;
    alternatives[alternatives.length - 1] += c;
  }
  return alternatives;
}

// Pre-change partition rule, reproduced to pin the unchanged output for a non-mixed registration (AC4).
function legacyRegistration(claudeHooks) {
  const entriesFor = (groups, keep, flags) => {
    const out = [];
    for (const g of groups ?? []) {
      const matcher = g.matcher || "";
      if (!keep(matcher)) continue;
      for (const h of g.hooks ?? []) {
        out.push({ command: `node ${CURSOR_ADAPTER_REL} ${flags} --matcher '${matcher}' -- ${h.command}`, failClosed: true });
      }
    }
    return out;
  };
  const pre = claudeHooks?.PreToolUse;
  const post = claudeHooks?.PostToolUse;
  const nonMcp = (m) => !m.includes("mcp__");
  return {
    version: 1,
    hooks: {
      beforeMCPExecution: entriesFor(pre, (m) => m.includes("mcp__rks__"), "--server rks"),
      preToolUse: entriesFor(pre, nonMcp, "--event preToolUse"),
      postToolUse: entriesFor(post, nonMcp, "--event postToolUse"),
      afterMCPExecution: entriesFor(post, (m) => m.startsWith("mcp__rks"), "--server rks --event afterMCPExecution"),
    },
  };
}

describe("cursor hooks mixed matcher coverage", () => {
  it("a mixed PreToolUse group throws an Error naming its matcher", () => {
    const matcher = "Bash|mcp__rks__rks_git_commit";
    const build = () => buildCursorHookRegistration({ PreToolUse: group(matcher, "node mixed-pre.mjs") });
    expect(build).toThrow(Error);
    expect(build).toThrow(matcher);
  });

  it("a mixed PostToolUse group beginning with mcp__rks throws an Error naming its matcher", () => {
    const matcher = "mcp__rks__rks_agent_research|Write";
    const build = () => buildCursorHookRegistration({ PostToolUse: group(matcher, "node mixed-post-mcp-first.mjs") });
    expect(build).toThrow(Error);
    expect(build).toThrow(matcher);
  });

  it("a mixed PostToolUse group beginning with a native name throws an Error naming its matcher", () => {
    const matcher = "Write|mcp__rks__rks_agent_research";
    const build = () => buildCursorHookRegistration({ PostToolUse: group(matcher, "node mixed-post-native-first.mjs") });
    expect(build).toThrow(Error);
    expect(build).toThrow(matcher);
  });

  it("a regex-form PostToolUse matcher whose alternatives all begin mcp__rks is not mixed and still yields one afterMCPExecution entry", () => {
    const matcher = "mcp__rks.*rag.*|mcp__rks.*orchestrator.*";
    const command = "node track-rag-results.mjs";
    const reg = buildCursorHookRegistration({ PostToolUse: group(matcher, command) });
    expect(reg.hooks.afterMCPExecution).toEqual([
      { command: `node ${CURSOR_ADAPTER_REL} --server rks --event afterMCPExecution --matcher '${matcher}' -- ${command}`, failClosed: true },
    ]);
    expect(reg.hooks.postToolUse).toEqual([]);
    expect(reg.hooks.preToolUse).toEqual([]);
    expect(reg.hooks.beforeMCPExecution).toEqual([]);
  });

  it("every rks hook in the real registration appears in an entry for each tool family its matcher names", () => {
    const claude = realRegistration();
    const reg = buildCursorHookRegistration(claude);
    const events = {
      PreToolUse: { native: "preToolUse", mcp: "beforeMCPExecution" },
      PostToolUse: { native: "postToolUse", mcp: "afterMCPExecution" },
    };
    let checked = 0;
    for (const [claudeEvent, cursor] of Object.entries(events)) {
      for (const g of claude[claudeEvent] ?? []) {
        const alts = topLevelAlternatives(g.matcher || "");
        const families = [];
        if (alts.some((a) => !a.includes("mcp__"))) families.push(cursor.native);
        if (alts.some((a) => a.startsWith("mcp__rks"))) families.push(cursor.mcp);
        for (const h of g.hooks ?? []) {
          for (const event of families) {
            expect(endsWithHook(reg.hooks[event], h.command), `${claudeEvent} '${g.matcher}' -> ${event}: ${h.command}`).toBe(true);
            checked++;
          }
        }
      }
    }
    expect(checked).toBeGreaterThan(0);
  });

  it("the real registration output is unchanged from the pre-change partition rule", () => {
    const claude = realRegistration();
    expect(buildCursorHookRegistration(claude)).toEqual(legacyRegistration(claude));
  });

  it("a grouped PreToolUse matcher mcp__rks__(a|b) is not mixed and yields one beforeMCPExecution entry per hook", () => {
    const matcher = "mcp__rks__(rks_plan|rks_exec)";
    const commands = ["node grouped-pre-1.mjs", "node grouped-pre-2.mjs"];
    const reg = buildCursorHookRegistration({ PreToolUse: groupOf(matcher, commands) });
    expect(reg.hooks.beforeMCPExecution).toEqual(
      commands.map((c) => ({ command: `node ${CURSOR_ADAPTER_REL} --server rks --matcher '${matcher}' -- ${c}`, failClosed: true })),
    );
    expect(reg.hooks.preToolUse).toEqual([]);
  });

  it("a grouped PostToolUse matcher mcp__rks__(a|b) is not mixed and yields one afterMCPExecution entry per hook", () => {
    const matcher = "mcp__rks__(rks_plan|rks_exec)";
    const commands = ["node grouped-post-1.mjs", "node grouped-post-2.mjs"];
    const reg = buildCursorHookRegistration({ PostToolUse: groupOf(matcher, commands) });
    expect(reg.hooks.afterMCPExecution).toEqual(
      commands.map((c) => ({
        command: `node ${CURSOR_ADAPTER_REL} --server rks --event afterMCPExecution --matcher '${matcher}' -- ${c}`,
        failClosed: true,
      })),
    );
    expect(reg.hooks.postToolUse).toEqual([]);
  });

  it("a top-level mix of a native name and a grouped mcp__rks matcher throws an Error naming its matcher", () => {
    const matcher = "Write|mcp__rks__(a|b)";
    const build = () => buildCursorHookRegistration({ PreToolUse: group(matcher, "node mixed-grouped.mjs") });
    expect(build).toThrow(Error);
    expect(build).toThrow(matcher);
  });

  it("a mix inside a group is still refused, while a group of mcp__rks names only is not", () => {
    const build = (matcher) => () => buildCursorHookRegistration({ PreToolUse: group(matcher, "node mixed-inside.mjs") });
    expect(build("(Bash|mcp__rks__rks_git_commit)")).toThrow("(Bash|mcp__rks__rks_git_commit)");
    expect(build("((Write|mcp__rks__a)|mcp__rks__b)")).toThrow("((Write|mcp__rks__a)|mcp__rks__b)");
    expect(build("(mcp__rks__a|mcp__rks__b)")().hooks.beforeMCPExecution).toHaveLength(1);
    const post = buildCursorHookRegistration({ PostToolUse: group("(mcp__rks__a|mcp__rks__b)", "node grouped-post.mjs") });
    expect(post.hooks.afterMCPExecution).toHaveLength(1);
  });

  it("a regex-form PreToolUse matcher whose alternatives all begin mcp__rks yields one beforeMCPExecution entry per hook", () => {
    const matcher = "mcp__rks.*rag.*|mcp__rks.*orchestrator.*";
    const commands = ["node regex-pre-1.mjs", "node regex-pre-2.mjs"];
    const reg = buildCursorHookRegistration({ PreToolUse: groupOf(matcher, commands) });
    expect(reg.hooks.beforeMCPExecution).toEqual(
      commands.map((c) => ({ command: `node ${CURSOR_ADAPTER_REL} --server rks --matcher '${matcher}' -- ${c}`, failClosed: true })),
    );
    expect(reg.hooks.preToolUse).toEqual([]);
    expect(reg.hooks.postToolUse).toEqual([]);
    expect(reg.hooks.afterMCPExecution).toEqual([]);
  });

  it("cursor-hooks.mjs imports only node built-ins", () => {
    const src = fs.readFileSync(path.join(REPO_ROOT, "packages", "cli", "src", "project", "cursor-hooks.mjs"), "utf8");
    const specifiers = [...src.matchAll(/^\s*import\s[^;]*?from\s+["']([^"']+)["']/gm)].map((m) => m[1]);
    expect(specifiers.length).toBeGreaterThan(0);
    expect(specifiers.filter((s) => !s.startsWith("node:"))).toEqual([]);
    expect(src).not.toMatch(/\bimport\s*\(/);
    expect(src).not.toMatch(/\brequire\s*\(/);
  });
});
