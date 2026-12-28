/**
 * backlog.feat.cursor-native-hook-registration — native Cursor preToolUse, postToolUse and
 * afterMCPExecution entries in .cursor/hooks.json, and the adapter's --event translation.
 *
 * Temp dirs only (fs.mkdtempSync under os.tmpdir(), removed in afterEach). The adapter is always
 * driven as a subprocess, every spawnSync call passes an explicit timeout, and a spawn error is
 * thrown so it fails the test instead of reading as an allow.
 */
import { describe, it, expect, afterEach } from "vitest";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildHookRegistration } from "../../packages/cli/src/project/bootstrap.mjs";
import {
  CURSOR_ADAPTER_REL,
  CURSOR_HOOKS_REL,
  buildCursorHookRegistration,
  ensureCursorHooks,
} from "../../packages/cli/src/project/cursor-hooks.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const ADAPTER = path.join(REPO_ROOT, "packages", "hooks", "lib", "cursor-hook-adapter.mjs");
const SPAWN_TIMEOUT = 15_000;
const RAG_MATCHER = "mcp__rks__rks_rag_query|mcp__rks__rks_kg_query";
const RESEARCH_MATCHER = "mcp__rks__rks_agent_research";

// Payload shapes captured by the Cursor spike (.cursor/hook-capture.jsonl, Cursor 3.33.23).
const SHELL_PAYLOAD = {
  hook_event_name: "preToolUse",
  tool_name: "Shell",
  tool_input: { command: "git status", cwd: "", timeout: 30000 },
  tool_use_id: "7951e420",
  cursor_version: "3.33.23",
};
const READ_PAYLOAD = {
  hook_event_name: "preToolUse",
  tool_name: "Read",
  tool_input: { file_path: "/home/user/project/.cursor/hook-edit-test.txt" },
  tool_use_id: "call-6e32cdef",
  cursor_version: "3.33.23",
};
const MCP_PRE_PAYLOAD = {
  hook_event_name: "preToolUse",
  tool_name: "MCP:rks_project_get",
  tool_input: { projectId: "routekit-shell-core" },
  tool_use_id: "ca7eeaa3",
  cursor_version: "3.33.23",
};
const WRITE_OUTPUT = { file_path: "/home/user/project/.cursor/hook-edit-test.txt", success: true };
const POST_WRITE_PAYLOAD = {
  hook_event_name: "postToolUse",
  tool_name: "Write",
  tool_input: { file_path: WRITE_OUTPUT.file_path, content: "hello\n" },
  tool_output: JSON.stringify(WRITE_OUTPUT),
  tool_use_id: "call-6e32cdef",
  cursor_version: "3.33.23",
};
const RESULT_JSON = { content: [{ type: "text", text: "answer" }] };
const AFTER_MCP_PAYLOAD = {
  hook_event_name: "afterMCPExecution",
  tool_name: "rks_agent_research",
  tool_input: JSON.stringify({ projectId: "routekit-shell-core", query: "q" }),
  mcp_server_name: "rks",
  result_json: RESULT_JSON,
  cursor_version: "3.33.23",
};

const NATIVE = {
  PreToolUse: [
    { matcher: "Bash", hooks: [{ type: "command", command: "node bash-a.mjs" }, { type: "command", command: "node bash-b.mjs" }] },
    { matcher: "Read|Grep", hooks: [{ type: "command", command: "node read-hook.mjs" }] },
    { matcher: "mcp__github__create_pull_request", hooks: [{ type: "command", command: "node gh-pre.mjs" }] },
    { matcher: RAG_MATCHER, hooks: [{ type: "command", command: "node rag-a.mjs" }] },
  ],
  PostToolUse: [
    { matcher: "Write|Edit", hooks: [{ type: "command", command: "node post-write.mjs" }] },
    { matcher: RESEARCH_MATCHER, hooks: [{ type: "command", command: "node post-research.mjs" }] },
    { matcher: "mcp__github__merge_pull_request", hooks: [{ type: "command", command: "node gh-post.mjs" }] },
  ],
};

const preEntry = (matcher, command) => ({
  command: `node ${CURSOR_ADAPTER_REL} --event preToolUse --matcher '${matcher}' -- ${command}`,
  failClosed: true,
});
const postEntry = (matcher, command) => ({
  command: `node ${CURSOR_ADAPTER_REL} --event postToolUse --matcher '${matcher}' -- ${command}`,
  failClosed: true,
});
const afterMcpEntry = (matcher, command) => ({
  command: `node ${CURSOR_ADAPTER_REL} --server rks --event afterMCPExecution --matcher '${matcher}' -- ${command}`,
  failClosed: true,
});
// The shipped beforeMCPExecution entry form (cursor-hooks.mjs before this story).
const shippedMcpEntry = (matcher, command) => ({
  command: `node ${CURSOR_ADAPTER_REL} --server rks --matcher '${matcher}' -- ${command}`,
  failClosed: true,
});

function realRegistration() {
  const manifest = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, ".routekit", "hooks-manifest.json"), "utf8"));
  return buildHookRegistration(manifest);
}

function groupsOf(claude, event, keep) {
  return (claude[event] || []).filter((g) => keep(g.matcher || ""));
}

let tempDirs = [];
afterEach(() => {
  for (const d of tempDirs) fs.rmSync(d, { recursive: true, force: true });
  tempDirs = [];
});

function mkTemp(prefix = "rks-cursor-native-hooks-") {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tempDirs.push(d);
  return d;
}

const hooksFile = (root) => path.join(root, CURSOR_HOOKS_REL);

function writeHooksFile(root, value) {
  fs.mkdirSync(path.dirname(hooksFile(root)), { recursive: true });
  fs.writeFileSync(hooksFile(root), JSON.stringify(value, null, 2));
}

/** A hook that records its stdin and its RKS_CURSOR_NATIVE_HOOK env value, then runs `tail`. */
function writeHook(dir, tail = "") {
  const file = path.join(dir, "hook.mjs");
  const marker = path.join(dir, "received.json");
  const envMarker = path.join(dir, "env.txt");
  const src = [
    'import fs from "node:fs";',
    'let s = "";',
    'process.stdin.on("data", (c) => (s += c));',
    'process.stdin.on("end", () => {',
    `  fs.writeFileSync(${JSON.stringify(marker)}, s);`,
    `  fs.writeFileSync(${JSON.stringify(envMarker)}, process.env.RKS_CURSOR_NATIVE_HOOK ?? "");`,
    `  ${tail}`,
    "});",
  ].join("\n");
  fs.writeFileSync(file, src);
  return { file, marker, envMarker };
}

function runAdapterCli(args, hookFile, payload) {
  const env = { ...process.env };
  delete env.RKS_CURSOR_NATIVE_HOOK;
  const r = spawnSync(process.execPath, [ADAPTER, ...args, "--", "node", hookFile], {
    input: typeof payload === "string" ? payload : JSON.stringify(payload),
    encoding: "utf8",
    env,
    timeout: SPAWN_TIMEOUT,
  });
  if (r.error) throw r.error;
  return r;
}

function outputOf(r) {
  expect(r.status, `${r.stdout}\n${r.stderr}`).toBe(0);
  return JSON.parse(r.stdout);
}

const receivedBy = (hook) => JSON.parse(fs.readFileSync(hook.marker, "utf8"));

const PRE = ["--event", "preToolUse", "--matcher"];
const POST = ["--event", "postToolUse", "--matcher"];
const AFTER = ["--server", "rks", "--event", "afterMCPExecution", "--matcher"];

describe("cursor native registration - builder", () => {
  it("every entry on every event carries failClosed true", () => {
    const entries = [realRegistration(), NATIVE].flatMap((claude) => Object.values(buildCursorHookRegistration(claude).hooks).flat());
    expect(entries.length).toBeGreaterThan(0);
    expect(entries.filter((e) => e.failClosed !== true)).toEqual([]);
  });

  it("emits exactly one preToolUse entry per hook in each non-MCP PreToolUse group", () => {
    expect(buildCursorHookRegistration(NATIVE).hooks.preToolUse).toEqual([
      preEntry("Bash", "node bash-a.mjs"),
      preEntry("Bash", "node bash-b.mjs"),
      preEntry("Read|Grep", "node read-hook.mjs"),
    ]);
    const claude = realRegistration();
    const expected = groupsOf(claude, "PreToolUse", (m) => !m.includes("mcp__")).flatMap((g) => g.hooks.map((h) => preEntry(g.matcher || "", h.command)));
    expect(buildCursorHookRegistration(claude).hooks.preToolUse ?? []).toEqual(expected);
  });

  it("emits exactly one postToolUse entry per hook in each non-MCP PostToolUse group", () => {
    expect(buildCursorHookRegistration(NATIVE).hooks.postToolUse).toEqual([postEntry("Write|Edit", "node post-write.mjs")]);
    const claude = realRegistration();
    const expected = groupsOf(claude, "PostToolUse", (m) => !m.includes("mcp__")).flatMap((g) => g.hooks.map((h) => postEntry(g.matcher || "", h.command)));
    expect(buildCursorHookRegistration(claude).hooks.postToolUse ?? []).toEqual(expected);
  });

  it("emits exactly one afterMCPExecution entry per hook in each mcp__rks PostToolUse group", () => {
    expect(buildCursorHookRegistration(NATIVE).hooks.afterMCPExecution).toEqual([afterMcpEntry(RESEARCH_MATCHER, "node post-research.mjs")]);
    const claude = realRegistration();
    const expected = groupsOf(claude, "PostToolUse", (m) => m.startsWith("mcp__rks")).flatMap((g) => g.hooks.map((h) => afterMcpEntry(g.matcher, h.command)));
    expect(buildCursorHookRegistration(claude).hooks.afterMCPExecution ?? []).toEqual(expected);
  });

  it("a group naming another MCP server produces no entry on any event", () => {
    const commands = Object.values(buildCursorHookRegistration(NATIVE).hooks).flat().map((e) => e.command);
    expect(commands).toHaveLength(6);
    expect(commands.filter((c) => /gh-pre|gh-post/.test(c))).toEqual([]);
  });

  it("beforeMCPExecution entries are byte-identical to the shipped builder output", () => {
    expect(JSON.stringify(buildCursorHookRegistration(NATIVE).hooks.beforeMCPExecution)).toBe(
      JSON.stringify([shippedMcpEntry(RAG_MATCHER, "node rag-a.mjs")]),
    );
    const claude = realRegistration();
    const expected = groupsOf(claude, "PreToolUse", (m) => m.includes("mcp__rks__")).flatMap((g) => g.hooks.map((h) => shippedMcpEntry(g.matcher, h.command)));
    expect(expected.length).toBeGreaterThan(0);
    expect(JSON.stringify(buildCursorHookRegistration(claude).hooks.beforeMCPExecution)).toBe(JSON.stringify(expected));
  });
});

describe("cursor native registration - adapter preToolUse", () => {
  it("the spike Shell payload reaches a Bash-matched hook as Bash with hook_event_name PreToolUse and the same tool_input", () => {
    const hook = writeHook(mkTemp());
    expect(outputOf(runAdapterCli([...PRE, "Bash"], hook.file, SHELL_PAYLOAD))).toEqual({ permission: "allow" });
    const got = receivedBy(hook);
    expect(got.tool_name).toBe("Bash");
    expect(got.hook_event_name).toBe("PreToolUse");
    expect(got.tool_input).toEqual(SHELL_PAYLOAD.tool_input);
  });

  it("a hookSpecificOutput deny becomes a Cursor deny with additionalContext in agent_message", () => {
    const out = {
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: "REDIRECT ORDER: Route to Governor.",
        additionalContext: "GOVERNOR ROUTING: rks_agent_git",
      },
    };
    const hook = writeHook(mkTemp(), `process.stdout.write(${JSON.stringify(JSON.stringify(out))});`);
    const d = outputOf(runAdapterCli([...PRE, "Bash"], hook.file, SHELL_PAYLOAD));
    expect(d.permission).toBe("deny");
    expect(d.user_message).toBe("REDIRECT ORDER: Route to Governor.");
    expect(d.agent_message).toContain("GOVERNOR ROUTING: rks_agent_git");
  });

  it("the spike Read payload reaches a Read-matched hook and its exit-2 deny becomes a Cursor deny", () => {
    const hook = writeHook(mkTemp(), 'process.stderr.write("read blocked by test hook"); process.exit(2);');
    const d = outputOf(runAdapterCli([...PRE, "Read"], hook.file, READ_PAYLOAD));
    expect(d.permission).toBe("deny");
    expect(d.agent_message).toContain("read blocked by test hook");
    expect(receivedBy(hook).tool_name).toBe("Read");
  });

  it("the Read payload with matcher Bash is allowed without running the hook", () => {
    const hook = writeHook(mkTemp());
    expect(outputOf(runAdapterCli([...PRE, "Bash"], hook.file, READ_PAYLOAD))).toEqual({ permission: "allow" });
    expect(fs.existsSync(hook.marker)).toBe(false);
  });

  it("an MCP-prefixed tool_name is allowed without running the hook", () => {
    const hook = writeHook(mkTemp());
    expect(outputOf(runAdapterCli([...PRE, ".*"], hook.file, MCP_PRE_PAYLOAD))).toEqual({ permission: "allow" });
    expect(fs.existsSync(hook.marker)).toBe(false);
  });
});

describe("cursor native registration - adapter observer events", () => {
  it("postToolUse passes a JSON-string tool_output as parsed tool_response and outputs an empty object", () => {
    const hook = writeHook(mkTemp());
    expect(outputOf(runAdapterCli([...POST, "Write|Edit"], hook.file, POST_WRITE_PAYLOAD))).toEqual({});
    const got = receivedBy(hook);
    expect(got.hook_event_name).toBe("PostToolUse");
    expect(got.tool_name).toBe("Write");
    expect(got.tool_response).toEqual(WRITE_OUTPUT);
  });

  it("afterMCPExecution for another MCP server outputs an empty object without running the hook", () => {
    const hook = writeHook(mkTemp());
    expect(outputOf(runAdapterCli([...AFTER, ".*"], hook.file, { ...AFTER_MCP_PAYLOAD, mcp_server_name: "github" }))).toEqual({});
    expect(fs.existsSync(hook.marker)).toBe(false);
  });

  it("afterMCPExecution for rks runs the hook with the mcp__rks__ tool name and result_json as tool_response", () => {
    const hook = writeHook(mkTemp());
    expect(outputOf(runAdapterCli([...AFTER, RESEARCH_MATCHER], hook.file, AFTER_MCP_PAYLOAD))).toEqual({});
    const got = receivedBy(hook);
    expect(got.tool_name).toBe("mcp__rks__rks_agent_research");
    expect(got.hook_event_name).toBe("PostToolUse");
    expect(got.tool_response).toEqual(RESULT_JSON);
  });

  it("a hook exit status other than 0 or 2 makes the adapter exit non-zero on postToolUse and afterMCPExecution", () => {
    const cases = [
      { event: "postToolUse", args: [...POST, "Write|Edit"], payload: POST_WRITE_PAYLOAD },
      { event: "afterMCPExecution", args: [...AFTER, RESEARCH_MATCHER], payload: AFTER_MCP_PAYLOAD },
    ];
    const results = [];
    for (const c of cases) {
      const hook = writeHook(mkTemp(), "process.exit(3);");
      const r = runAdapterCli(c.args, hook.file, c.payload);
      results.push({ event: c.event, nonZero: typeof r.status === "number" && r.status !== 0, ran: fs.existsSync(hook.marker) });
    }
    // Collect inside the loop, assert once outside it (iteration_only_assertion).
    expect(results).toEqual(cases.map((c) => ({ event: c.event, nonZero: true, ran: true })));
  });

  it("hooks run on every --event receive RKS_CURSOR_NATIVE_HOOK=1", () => {
    const cases = [
      { args: [...PRE, "Bash"], payload: SHELL_PAYLOAD },
      { args: [...POST, "Write|Edit"], payload: POST_WRITE_PAYLOAD },
      { args: [...AFTER, RESEARCH_MATCHER], payload: AFTER_MCP_PAYLOAD },
    ];
    const envs = [];
    for (const c of cases) {
      const hook = writeHook(mkTemp());
      const r = runAdapterCli(c.args, hook.file, c.payload);
      envs.push({ status: r.status, env: fs.existsSync(hook.envMarker) ? fs.readFileSync(hook.envMarker, "utf8") : null });
    }
    // Collect inside the loop, assert once outside it (iteration_only_assertion).
    expect(envs).toEqual(cases.map(() => ({ status: 0, env: "1" })));
  });
});

/** Spawns the adapter with an arbitrary hook argv (or none) and returns the raw result. */
function runAdapterRaw(args, hookArgv, stdinText) {
  const env = { ...process.env };
  delete env.RKS_CURSOR_NATIVE_HOOK;
  const r = spawnSync(process.execPath, [ADAPTER, ...args, "--", ...hookArgv], {
    input: stdinText,
    encoding: "utf8",
    env,
    timeout: SPAWN_TIMEOUT,
  });
  if (r.error) throw r.error;
  return r;
}

describe("cursor native registration - adapter --event error paths", () => {
  it("preToolUse denies a payload whose tool_name is missing, null or not a string, and a null payload, without running the hook", () => {
    const { tool_name, ...noToolName } = SHELL_PAYLOAD;
    const inputs = [
      JSON.stringify(noToolName),
      JSON.stringify({ ...SHELL_PAYLOAD, tool_name: null }),
      JSON.stringify({ ...SHELL_PAYLOAD, tool_name: 42 }),
      "null",
    ];
    const results = [];
    for (const input of inputs) {
      const hook = writeHook(mkTemp());
      const r = runAdapterRaw([...PRE, ".*"], ["node", hook.file], input);
      const out = r.status === 0 ? JSON.parse(r.stdout) : null;
      results.push({
        status: r.status,
        permission: out?.permission,
        userMessage: Boolean(out?.user_message),
        agentMessage: Boolean(out?.agent_message),
        ran: fs.existsSync(hook.marker),
      });
    }
    expect(results).toEqual(inputs.map(() => ({ status: 0, permission: "deny", userMessage: true, agentMessage: true, ran: false })));
  });

  it("preToolUse with unparseable stdin outputs a deny without running the hook", () => {
    const hook = writeHook(mkTemp());
    const d = outputOf(runAdapterRaw([...PRE, "Bash"], ["node", hook.file], "{not json"));
    expect(d.permission).toBe("deny");
    expect(d.agent_message).toContain("unparseable preToolUse payload");
    expect(fs.existsSync(hook.marker)).toBe(false);
  });

  it("postToolUse and afterMCPExecution with unparseable stdin exit non-zero without running the hook", () => {
    const cases = [
      { event: "postToolUse", args: [...POST, "Write|Edit"] },
      { event: "afterMCPExecution", args: [...AFTER, RESEARCH_MATCHER] },
    ];
    const results = [];
    for (const c of cases) {
      const hook = writeHook(mkTemp());
      const r = runAdapterRaw(c.args, ["node", hook.file], "{not json");
      results.push({ event: c.event, nonZero: typeof r.status === "number" && r.status !== 0, ran: fs.existsSync(hook.marker) });
    }
    expect(results).toEqual(cases.map((c) => ({ event: c.event, nonZero: true, ran: false })));
  });

  it("preToolUse with an invalid matcher outputs a deny naming the matcher without running the hook", () => {
    const hook = writeHook(mkTemp());
    const d = outputOf(runAdapterRaw([...PRE, "Bash("], ["node", hook.file], JSON.stringify(SHELL_PAYLOAD)));
    expect(d.permission).toBe("deny");
    expect(d.agent_message).toContain("invalid hook matcher");
    expect(d.agent_message).toContain("Bash(");
    expect(fs.existsSync(hook.marker)).toBe(false);
  });

  it("preToolUse whose hook cannot be spawned outputs a deny saying the hook did not complete", () => {
    const missing = path.join(mkTemp(), "no-such-hook-executable");
    const d = outputOf(runAdapterRaw([...PRE, "Bash"], [missing], JSON.stringify(SHELL_PAYLOAD)));
    expect(d.permission).toBe("deny");
    expect(d.agent_message).toContain("did not complete");
  });

  it("an unknown --event value makes the adapter exit non-zero", () => {
    const hook = writeHook(mkTemp());
    const r = runAdapterRaw(["--event", "notAnEvent", "--matcher", ".*"], ["node", hook.file], JSON.stringify(SHELL_PAYLOAD));
    expect(typeof r.status).toBe("number");
    expect(r.status).not.toBe(0);
    expect(fs.existsSync(hook.marker)).toBe(false);
  });

  it("a hook exit 2 on postToolUse and afterMCPExecution still yields exit 0 and an empty object", () => {
    const cases = [
      { event: "postToolUse", args: [...POST, "Write|Edit"], payload: POST_WRITE_PAYLOAD },
      { event: "afterMCPExecution", args: [...AFTER, RESEARCH_MATCHER], payload: AFTER_MCP_PAYLOAD },
    ];
    const results = [];
    for (const c of cases) {
      const hook = writeHook(mkTemp(), 'process.stderr.write("feedback"); process.exit(2);');
      const r = runAdapterCli(c.args, hook.file, c.payload);
      results.push({ event: c.event, status: r.status, out: r.status === 0 ? JSON.parse(r.stdout) : null, ran: fs.existsSync(hook.marker) });
    }
    expect(results).toEqual(cases.map((c) => ({ event: c.event, status: 0, out: {}, ran: true })));
  });
});

describe("cursor native registration - ensureCursorHooks", () => {
  const stale = (event) => ({ command: `node ${CURSOR_ADAPTER_REL} --event ${event} --matcher 'old' -- node old-hook.mjs`, failClosed: true });
  const userPre = { command: "node .cursor/hooks/user-pre.mjs" };
  const userEdit = { command: "node .cursor/hooks/user-edit.mjs" };
  const existing = {
    version: 1,
    hooks: {
      preToolUse: [userPre, stale("preToolUse")],
      afterFileEdit: [userEdit, stale("afterFileEdit")],
      beforeShellExecution: [stale("beforeShellExecution")],
    },
  };

  it("removes rks-owned entries from every event including one the builder does not emit and keeps user entries in place", () => {
    const root = mkTemp();
    writeHooksFile(root, existing);
    expect(ensureCursorHooks({ projectRoot: root, claudeHooks: NATIVE }).status).toBe("updated");
    const out = JSON.parse(fs.readFileSync(hooksFile(root), "utf8"));
    expect(out.hooks.preToolUse).toEqual([userPre, ...buildCursorHookRegistration(NATIVE).hooks.preToolUse]);
    expect(out.hooks.afterFileEdit).toEqual([userEdit]);
    expect(Object.values(out.hooks).flat().filter((e) => String(e.command).includes("old-hook.mjs"))).toEqual([]);
  });

  it("a second run with no input change reports present and leaves the file byte-identical", () => {
    const root = mkTemp();
    writeHooksFile(root, existing);
    expect(ensureCursorHooks({ projectRoot: root, claudeHooks: NATIVE }).status).toBe("updated");
    const first = fs.readFileSync(hooksFile(root), "utf8");
    expect(ensureCursorHooks({ projectRoot: root, claudeHooks: NATIVE }).status).toBe("present");
    expect(fs.readFileSync(hooksFile(root), "utf8")).toBe(first);
  });
});
