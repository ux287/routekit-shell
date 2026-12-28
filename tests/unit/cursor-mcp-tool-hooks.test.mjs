/**
 * backlog.feat.cursor-mcp-tool-hooks — Cursor beforeMCPExecution registration, writer and adapter.
 *
 * Temp dirs only (fs.mkdtempSync under os.tmpdir(), removed in afterEach). The adapter is always
 * driven as a subprocess, and every spawnSync call passes an explicit timeout.
 */
import { describe, it, expect, afterEach } from "vitest";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildHookRegistration } from "../../packages/cli/src/project/bootstrap.mjs";
import { CONTENT_ONLY_RUNTIME_PATHS } from "../../packages/cli/src/project/content-only.mjs";
import {
  CURSOR_ADAPTER_REL,
  CURSOR_HOOKS_REL,
  buildCursorHookRegistration,
  ensureCursorHooks,
} from "../../packages/cli/src/project/cursor-hooks.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const ADAPTER = path.join(REPO_ROOT, "packages", "hooks", "lib", "cursor-hook-adapter.mjs");
const SPAWN_TIMEOUT = 15_000;
const offRail = fs.existsSync(path.join(REPO_ROOT, ".routekit", "hooks.bak"));
const RAG_MATCHER = "mcp__rks__rks_rag_query|mcp__rks__rks_kg_query";
const SPIKE_INPUT = { projectId: "routekit-shell-core", query: "q" };
const SPIKE_PAYLOAD = { tool_name: "rks_rag_query", tool_input: JSON.stringify(SPIKE_INPUT), mcp_server_name: "rks" };

const SYNTHETIC = {
  PreToolUse: [
    { matcher: "Read", hooks: [{ type: "command", command: "node read-hook.mjs" }] },
    { matcher: "mcp__github__create_pull_request|mcp__github__merge_pull_request", hooks: [{ type: "command", command: "node gh-hook.mjs" }] },
    { matcher: RAG_MATCHER, hooks: [{ type: "command", command: "node rag-a.mjs" }, { type: "command", command: "node rag-b.mjs" }] },
  ],
  PostToolUse: [{ matcher: "mcp__rks__rks_agent_research", hooks: [{ type: "command", command: "node post-hook.mjs" }] }],
};

let tempDirs = [];
afterEach(() => {
  for (const d of tempDirs) fs.rmSync(d, { recursive: true, force: true });
  tempDirs = [];
});

function mkTemp(prefix = "rks-cursor-mcp-hooks-") {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tempDirs.push(d);
  return d;
}

const hooksFile = (root) => path.join(root, CURSOR_HOOKS_REL);

function writeHooksFile(root, text) {
  fs.mkdirSync(path.dirname(hooksFile(root)), { recursive: true });
  fs.writeFileSync(hooksFile(root), text);
}

/** Writes a hook script; when it runs it records its stdin to <dir>/received.json, then runs `tail`. */
function writeHook(dir, tail = "") {
  const file = path.join(dir, "hook.mjs");
  const marker = path.join(dir, "received.json");
  fs.writeFileSync(
    file,
    `import fs from "node:fs";\nlet s = "";\nprocess.stdin.on("data", (c) => (s += c));\nprocess.stdin.on("end", () => {\n  fs.writeFileSync(${JSON.stringify(marker)}, s);\n  ${tail}\n});\n`,
  );
  return { file, marker };
}

function runAdapterCli(matcher, hookFile, payload) {
  const r = spawnSync(process.execPath, [ADAPTER, "--server", "rks", "--matcher", matcher, "--", "node", hookFile], {
    input: typeof payload === "string" ? payload : JSON.stringify(payload),
    encoding: "utf8",
    timeout: SPAWN_TIMEOUT,
  });
  if (r.error) throw r.error;
  return r;
}

function decisionOf(r) {
  expect(r.status, `${r.stdout}\n${r.stderr}`).toBe(0);
  return JSON.parse(r.stdout);
}

describe("buildCursorHookRegistration", () => {
  it("emits one failClosed beforeMCPExecution adapter entry per hook in each mcp__rks__ PreToolUse group of the real registration", () => {
    const manifest = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, ".routekit", "hooks-manifest.json"), "utf8"));
    const claude = buildHookRegistration(manifest);
    const rksGroups = claude.PreToolUse.filter((g) => g.matcher.includes("mcp__rks__"));
    expect(rksGroups.some((g) => g.matcher.split("|").includes("mcp__rks__rks_rag_query"))).toBe(true);
    const expected = rksGroups.flatMap((g) => g.hooks.map((h) => ({ matcher: g.matcher, command: h.command })));
    const entries = buildCursorHookRegistration(claude).hooks.beforeMCPExecution;
    expect(entries).toHaveLength(expected.length);
    expected.forEach((exp, i) => {
      expect(entries[i].failClosed).toBe(true);
      expect(entries[i].command).toContain(`${CURSOR_ADAPTER_REL} --server rks`);
      expect(entries[i].command).toContain(`--matcher '${exp.matcher}'`);
      expect(entries[i].command.endsWith(`-- ${exp.command}`)).toBe(true);
    });
  });

  it("skips mcp__github__, non-MCP and PostToolUse groups in the beforeMCPExecution entries", () => {
    const reg = buildCursorHookRegistration(SYNTHETIC);
    expect(Object.keys(reg.hooks)).toEqual(["beforeMCPExecution", "preToolUse", "postToolUse", "afterMCPExecution"]);
    const commands = reg.hooks.beforeMCPExecution.map((e) => e.command);
    expect(commands).toHaveLength(2);
    expect(commands.filter((c) => c.endsWith("-- node rag-a.mjs") || c.endsWith("-- node rag-b.mjs"))).toHaveLength(2);
    expect(commands.filter((c) => /gh-hook|read-hook|post-hook/.test(c))).toEqual([]);
  });
});

describe("ensureCursorHooks", () => {
  it("preserves every non-rks entry in every event and replaces stale rks-owned entries", () => {
    const root = mkTemp();
    const userPre = { command: "node .cursor/hooks/user-pre.mjs" };
    const userMcp = { command: "node .cursor/hooks/user-mcp.mjs" };
    const stale = { command: `node ${CURSOR_ADAPTER_REL} --server rks --matcher 'old' -- node old-hook.mjs`, failClosed: true };
    writeHooksFile(root, JSON.stringify({ version: 1, hooks: { preToolUse: [userPre], beforeMCPExecution: [userMcp, stale] } }));
    const r = ensureCursorHooks({ projectRoot: root, claudeHooks: SYNTHETIC });
    expect(r.status).toBe("updated");
    const out = JSON.parse(fs.readFileSync(hooksFile(root), "utf8"));
    expect(out.hooks.preToolUse).toEqual([userPre, ...buildCursorHookRegistration(SYNTHETIC).hooks.preToolUse]);
    expect(out.hooks.beforeMCPExecution).toEqual([userMcp, ...buildCursorHookRegistration(SYNTHETIC).hooks.beforeMCPExecution]);
    expect(out.hooks.beforeMCPExecution.filter((e) => e.command.includes("old-hook.mjs"))).toEqual([]);
  });

  it("a second run with the same input leaves the file byte-identical and reports present", () => {
    const root = mkTemp();
    expect(ensureCursorHooks({ projectRoot: root, claudeHooks: SYNTHETIC }).status).toBe("created");
    const first = fs.readFileSync(hooksFile(root), "utf8");
    expect(ensureCursorHooks({ projectRoot: root, claudeHooks: SYNTHETIC }).status).toBe("present");
    expect(fs.readFileSync(hooksFile(root), "utf8")).toBe(first);
  });

  it("an unparseable existing .cursor/hooks.json is not overwritten and is reported invalid", () => {
    const root = mkTemp();
    const garbage = "{ not json";
    writeHooksFile(root, garbage);
    expect(ensureCursorHooks({ projectRoot: root, claudeHooks: SYNTHETIC }).status).toBe("invalid");
    expect(fs.readFileSync(hooksFile(root), "utf8")).toBe(garbage);
  });

  it("a parsed .cursor/hooks.json that is not an object or has a non-array event value is not overwritten and is reported invalid", () => {
    const bodies = ["[]", "null", JSON.stringify({ hooks: [] }), JSON.stringify({ version: 1, hooks: { beforeMCPExecution: {} } })];
    const results = [];
    for (const body of bodies) {
      const root = mkTemp();
      writeHooksFile(root, body);
      const status = ensureCursorHooks({ projectRoot: root, claudeHooks: SYNTHETIC }).status;
      results.push({ body, status, after: fs.readFileSync(hooksFile(root), "utf8") });
    }
    // Collect inside the loop, assert once outside it (iteration_only_assertion).
    expect(results).toEqual(bodies.map((body) => ({ body, status: "invalid", after: body })));
  });
});

describe("cursor-hook-adapter", () => {
  it("a payload for another MCP server is allowed without running the hook", () => {
    const dir = mkTemp();
    const hook = writeHook(dir);
    const r = runAdapterCli(RAG_MATCHER, hook.file, { ...SPIKE_PAYLOAD, mcp_server_name: "github" });
    expect(decisionOf(r)).toEqual({ permission: "allow" });
    expect(fs.existsSync(hook.marker)).toBe(false);
  });

  it("the spike-shaped rks payload reaches the hook as mcp__rks__rks_rag_query with the parsed tool_input object", () => {
    const dir = mkTemp();
    const hook = writeHook(dir);
    const r = runAdapterCli(RAG_MATCHER, hook.file, SPIKE_PAYLOAD);
    expect(decisionOf(r)).toEqual({ permission: "allow" });
    const received = JSON.parse(fs.readFileSync(hook.marker, "utf8"));
    expect(received.tool_name).toBe("mcp__rks__rks_rag_query");
    expect(received.tool_input).toEqual(SPIKE_INPUT);
  });

  it("a hookSpecificOutput deny becomes a Cursor deny with the REDIRECT ORDER in agent_message", () => {
    const dir = mkTemp();
    const out = {
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: "REDIRECT ORDER: Route to Governor.",
        additionalContext: "GOVERNOR ROUTING: rks_agent_research",
      },
    };
    const hook = writeHook(dir, `process.stdout.write(${JSON.stringify(JSON.stringify(out))});`);
    const d = decisionOf(runAdapterCli(RAG_MATCHER, hook.file, SPIKE_PAYLOAD));
    expect(d.permission).toBe("deny");
    expect(d.user_message).toBe("REDIRECT ORDER: Route to Governor.");
    expect(d.agent_message).toContain("REDIRECT ORDER: Route to Governor.");
    expect(d.agent_message).toContain("GOVERNOR ROUTING: rks_agent_research");
  });

  it("an exit-2 hook becomes a Cursor deny carrying stderr", () => {
    const dir = mkTemp();
    const hook = writeHook(dir, `process.stderr.write("blocked by test hook"); process.exit(2);`);
    const d = decisionOf(runAdapterCli(RAG_MATCHER, hook.file, SPIKE_PAYLOAD));
    expect(d.permission).toBe("deny");
    expect(d.user_message).toContain("blocked by test hook");
    expect(d.agent_message).toContain("blocked by test hook");
  });

  it("a tool name the matcher does not fully match is allowed without running the hook", () => {
    const dir = mkTemp();
    const hook = writeHook(dir);
    const r = runAdapterCli("mcp__rks__rks_rag", hook.file, SPIKE_PAYLOAD);
    expect(decisionOf(r)).toEqual({ permission: "allow" });
    expect(fs.existsSync(hook.marker)).toBe(false);
  });

  it("an unparseable tool_input string for an rks call is denied without running the hook", () => {
    const dir = mkTemp();
    const hook = writeHook(dir);
    const d = decisionOf(runAdapterCli(RAG_MATCHER, hook.file, { ...SPIKE_PAYLOAD, tool_input: "{not json" }));
    expect(d.permission).toBe("deny");
    expect(fs.existsSync(hook.marker)).toBe(false);
  });

  it("a hook exit status other than 0 or 2 makes the adapter exit non-zero", () => {
    const dir = mkTemp();
    const hook = writeHook(dir, "process.exit(3);");
    const r = runAdapterCli(RAG_MATCHER, hook.file, SPIKE_PAYLOAD);
    expect(r.status).not.toBe(0);
  });

  it("a hook script under a directory whose name contains a space is run and its decision returned", () => {
    // ARCH round 1, Item 1: the hook argv after -- must be spawned as-is (shell: false), never re-joined.
    const dir = path.join(mkTemp("rks cursor hooks "), "dir with space");
    fs.mkdirSync(dir, { recursive: true });
    const hook = writeHook(dir, `process.stderr.write("spaced hook ran"); process.exit(2);`);
    const d = decisionOf(runAdapterCli(RAG_MATCHER, hook.file, SPIKE_PAYLOAD));
    expect(fs.existsSync(hook.marker)).toBe(true);
    expect(d.permission).toBe("deny");
    expect(d.agent_message).toContain("spaced hook ran");
  });

  it("a hook that fails to spawn yields a deny with a message naming it", () => {
    const missing = path.join(mkTemp(), "no-such-hook-binary");
    const r = spawnSync(process.execPath, [ADAPTER, "--server", "rks", "--matcher", RAG_MATCHER, "--", missing], {
      input: JSON.stringify(SPIKE_PAYLOAD),
      encoding: "utf8",
      timeout: SPAWN_TIMEOUT,
    });
    if (r.error) throw r.error;
    const d = decisionOf(r);
    expect(d.permission).toBe("deny");
    expect(d.agent_message).toContain("no-such-hook-binary");
  });

  it("an unparseable stdin payload is denied with a message, not a crash", () => {
    const hook = writeHook(mkTemp());
    const r = spawnSync(process.execPath, [ADAPTER, "--server", "rks", "--matcher", RAG_MATCHER, "--", "node", hook.file], {
      input: "{not json",
      encoding: "utf8",
      timeout: SPAWN_TIMEOUT,
    });
    if (r.error) throw r.error;
    expect(r.status).toBe(0);
    expect(decisionOf(r)).toEqual({
      permission: "deny",
      user_message: "rks: unparseable beforeMCPExecution payload",
      agent_message: "rks: unparseable beforeMCPExecution payload",
    });
    expect(fs.existsSync(hook.marker)).toBe(false);
  });

  it("an invalid matcher is denied with a message naming it, without running the hook", () => {
    const hook = writeHook(mkTemp());
    const r = runAdapterCli("mcp__rks__(", hook.file, SPIKE_PAYLOAD);
    expect(r.status).toBe(0);
    const d = decisionOf(r);
    expect(d.permission).toBe("deny");
    expect(d.agent_message).toContain("mcp__rks__(");
    expect(fs.existsSync(hook.marker)).toBe(false);
  });
});

describe("cursor-hook-adapter copies", () => {
  it("the template and deployed cursor-hook-adapter.mjs copies match the canonical file", () => {
    const canonical = fs.readFileSync(ADAPTER);
    // sync-hooks --check skips lib/, so lib parity is asserted here (precedent: cursor-hooks-shell-tool-name.test.mjs).
    const template = fs.readFileSync(path.join(REPO_ROOT, "templates", "generic", ".routekit", "hooks", "lib", "cursor-hook-adapter.mjs"));
    expect(template.equals(canonical)).toBe(true);
    // The deployed tree may be relocated to hooks.bak during an off-rail session; check it only when hooks.bak is absent.
    if (!offRail) {
      const deployed = fs.readFileSync(path.join(REPO_ROOT, ".routekit", "hooks", "lib", "cursor-hook-adapter.mjs"));
      expect(deployed.equals(canonical)).toBe(true);
    }
  });
});

describe("content-only exclude", () => {
  it("CONTENT_ONLY_RUNTIME_PATHS lists /.cursor/hooks.json", () => {
    expect(CONTENT_ONLY_RUNTIME_PATHS).toContain("/.cursor/hooks.json");
  });
});
