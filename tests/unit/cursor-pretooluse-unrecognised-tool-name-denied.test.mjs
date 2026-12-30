/**
 * backlog.fix.cursor-pretooluse-unrecognised-tool-name-denied: the Cursor preToolUse adapter denies a tool name
 * rks does not recognise before the matcher test, denies a write-family call with no usable path, and leaves
 * recognised names, MCP: names, the observer paths and beforeMCPExecution unchanged.
 */
import { afterEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runAdapter } from "../../packages/hooks/lib/cursor-hook-adapter.mjs";
import {
  CURSOR_TO_CLAUDE_TOOL_NAMES,
  RECOGNISED_TOOL_NAMES,
  isRecognisedToolName,
  normalizeToolName,
} from "../../packages/hooks/lib/cursor-tool-name.mjs";

const PRE = ["--event", "preToolUse", "--matcher"];
const POST = ["--event", "postToolUse", "--matcher"];
const RECOGNISED = [
  "Bash", "Edit", "EnterPlanMode", "ExitPlanMode", "Glob", "Grep",
  "NotebookEdit", "Read", "Task", "WebFetch", "WebSearch", "Write",
];
const AC2_NAMES = ["Shell", ...RECOGNISED];
const PATH_INPUT = { file_path: "/abs/project/a.txt", notebook_path: "/abs/project/a.ipynb", content: "x" };
const SPIKE_WRITE = {
  hook_event_name: "preToolUse",
  tool_name: "Write",
  tool_input: { file_path: "/abs/project/hello.txt", content: "hello\n" },
};
const NO_TOOL_NAME = "rks: preToolUse payload has no string tool_name";

const temps = [];
afterEach(() => {
  while (temps.length) fs.rmSync(temps.pop(), { recursive: true, force: true });
});

function writeHook(tail = "") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rks-cursor-unrecognised-"));
  temps.push(dir);
  const marker = path.join(dir, "received.json");
  const file = path.join(dir, "hook.mjs");
  fs.writeFileSync(
    file,
    ['import fs from "node:fs";', `fs.writeFileSync(${JSON.stringify(marker)}, fs.readFileSync(0, "utf8"));`, tail].join("\n"),
  );
  return { file, marker };
}
const ran = (hook) => fs.existsSync(hook.marker);
const received = (hook) => JSON.parse(fs.readFileSync(hook.marker, "utf8"));
const run = (opts, hook, payload) =>
  runAdapter([...opts, "--", process.execPath, hook.file], JSON.stringify(payload));

// Returns "" when decision is a deny whose user_message and agent_message both contain text, else the reason.
function denyNamingFailure(decision, text) {
  if (decision?.permission !== "deny") return `expected deny, got ${JSON.stringify(decision)}`;
  if (!String(decision.user_message).includes(text)) return `user_message does not name ${text}`;
  if (!String(decision.agent_message).includes(text)) return `agent_message does not name ${text}`;
  return "";
}

// Names a path field as a whole token, so "path" is not satisfied by a message that only names file_path.
function denyNamingFieldFailure(decision, field) {
  const token = new RegExp(`(^|[^A-Za-z_])${field}($|[^A-Za-z_])`);
  if (decision?.permission !== "deny") return `expected deny, got ${JSON.stringify(decision)}`;
  if (!token.test(String(decision.user_message))) return `user_message does not name ${field}`;
  if (!token.test(String(decision.agent_message))) return `agent_message does not name ${field}`;
  return "";
}

describe("cursor preToolUse unrecognised tool names", () => {
  it("Delete, StrReplace and MultiEdit are denied naming the tool by every entry without running the hook", () => {
    const failures = [];
    let cases = 0;
    for (const name of ["Delete", "StrReplace", "MultiEdit"]) {
      for (const matcher of ["Edit|Write", "Bash", "Read", name]) {
        cases += 1;
        const hook = writeHook();
        const d = run([...PRE, matcher], hook, { hook_event_name: "preToolUse", tool_name: name, tool_input: PATH_INPUT });
        const why = denyNamingFailure(d, name);
        if (why) failures.push(`${name} @ ${matcher}: ${why}`);
        if (ran(hook)) failures.push(`${name} @ ${matcher}: hook ran`);
      }
    }
    expect(failures).toEqual([]);
    expect(cases).toBe(12);
  });

  it("PowerShell and Monitor are denied naming the tool, including by an entry whose matcher is exactly that tool", () => {
    const failures = [];
    let cases = 0;
    for (const name of ["PowerShell", "Monitor"]) {
      for (const matcher of [name, "Bash", "Edit|Write"]) {
        cases += 1;
        const hook = writeHook();
        const d = run([...PRE, matcher], hook, { hook_event_name: "preToolUse", tool_name: name, tool_input: { command: "x" } });
        const why = denyNamingFailure(d, name);
        if (why) failures.push(`${name} @ ${matcher}: ${why}`);
        if (ran(hook)) failures.push(`${name} @ ${matcher}: hook ran`);
      }
    }
    expect(failures).toEqual([]);
    expect(cases).toBe(6);
  });
});

describe("cursor preToolUse recognised tool names", () => {
  it("each recognised name runs a matching entry's hook with the normalized tool_name and the same tool_input", () => {
    const seen = [];
    for (const name of AC2_NAMES) {
      const normalized = normalizeToolName(name);
      const hook = writeHook();
      const d = run([...PRE, normalized], hook, { hook_event_name: "preToolUse", tool_name: name, tool_input: PATH_INPUT });
      const got = ran(hook) ? received(hook) : {};
      seen.push({ name, decision: d, event: got.hook_event_name, tool: got.tool_name, input: got.tool_input });
    }
    expect(seen).toHaveLength(13);
    expect(seen).toEqual(
      AC2_NAMES.map((name) => ({ name, decision: { permission: "allow" }, event: "PreToolUse", tool: normalizeToolName(name), input: PATH_INPUT })),
    );
  });

  it("a matching hook's exit-2 deny is mapped through toCursorDecision", () => {
    const hook = writeHook('process.stderr.write("blocked by test hook"); process.exit(2);');
    const d = run([...PRE, "Edit|Write"], hook, SPIKE_WRITE);
    expect(d).toEqual({ permission: "deny", user_message: "blocked by test hook", agent_message: "blocked by test hook" });
  });

  it("a recognised name on a non-matching entry is allowed without running the hook", () => {
    const seen = [];
    for (const name of AC2_NAMES) {
      const hook = writeHook();
      const d = run([...PRE, "NoSuchEntryTool"], hook, { hook_event_name: "preToolUse", tool_name: name, tool_input: PATH_INPUT });
      seen.push({ name, decision: d, ran: ran(hook) });
    }
    expect(seen).toHaveLength(13);
    expect(seen).toEqual(AC2_NAMES.map((name) => ({ name, decision: { permission: "allow" }, ran: false })));
  });
});

describe("cursor preToolUse MCP and malformed names", () => {
  it("an MCP:-prefixed tool_name is allowed without running the hook on any matcher", () => {
    const matchers = [".*", "Edit|Write", "Bash"];
    const seen = [];
    for (const matcher of matchers) {
      const hook = writeHook();
      const d = run([...PRE, matcher], hook, { hook_event_name: "preToolUse", tool_name: "MCP:rks_project_get", tool_input: {} });
      seen.push({ matcher, decision: d, ran: ran(hook) });
    }
    expect(seen).toHaveLength(3);
    expect(seen).toEqual(matchers.map((matcher) => ({ matcher, decision: { permission: "allow" }, ran: false })));
  });

  it("a payload with no string tool_name is denied with the existing message", () => {
    const payloads = [{ tool_input: {} }, { tool_name: null, tool_input: {} }, { tool_name: 42, tool_input: {} }];
    const seen = [];
    for (const payload of payloads) {
      const hook = writeHook();
      const d = run([...PRE, ".*"], hook, payload);
      seen.push({ decision: d, ran: ran(hook) });
    }
    expect(seen).toHaveLength(3);
    expect(seen).toEqual(
      payloads.map(() => ({ decision: { permission: "deny", user_message: NO_TOOL_NAME, agent_message: NO_TOOL_NAME }, ran: false })),
    );
  });
});

describe("cursor preToolUse write-family path", () => {
  const BAD_FILE_PATH_INPUTS = [{ content: "x" }, { file_path: "", content: "x" }, { file_path: 42, content: "x" }, { file_path: null, content: "x" }];

  it("a Write with no, empty or non-string file_path is denied naming file_path without running the hook", () => {
    const failures = [];
    let cases = 0;
    for (const tool_input of BAD_FILE_PATH_INPUTS) {
      cases += 1;
      const hook = writeHook();
      const d = run([...PRE, "Edit|Write"], hook, { hook_event_name: "preToolUse", tool_name: "Write", tool_input });
      const why = denyNamingFailure(d, "file_path");
      if (why) failures.push(`${JSON.stringify(tool_input)}: ${why}`);
      if (ran(hook)) failures.push(`${JSON.stringify(tool_input)}: hook ran`);
    }
    expect(failures).toEqual([]);
    expect(cases).toBe(4);
  });

  it("an Edit with no, empty or non-string file_path is denied naming file_path without running the hook", () => {
    const failures = [];
    let cases = 0;
    for (const tool_input of BAD_FILE_PATH_INPUTS) {
      cases += 1;
      const hook = writeHook();
      const d = run([...PRE, "Edit|Write"], hook, { hook_event_name: "preToolUse", tool_name: "Edit", tool_input });
      const why = denyNamingFailure(d, "file_path");
      if (why) failures.push(`${JSON.stringify(tool_input)}: ${why}`);
      if (ran(hook)) failures.push(`${JSON.stringify(tool_input)}: hook ran`);
    }
    expect(failures).toEqual([]);
    expect(cases).toBe(4);
  });

  it("a NotebookEdit with no, empty or non-string notebook_path is denied naming notebook_path without running the hook, even with a valid file_path", () => {
    const BAD_NOTEBOOK_PATH_INPUTS = [
      { new_source: "x" },
      { notebook_path: "", new_source: "x" },
      { notebook_path: 42, new_source: "x" },
      { notebook_path: null, new_source: "x" },
      { file_path: "/abs/project/a.ipynb", new_source: "x" },
    ];
    const failures = [];
    let cases = 0;
    for (const tool_input of BAD_NOTEBOOK_PATH_INPUTS) {
      cases += 1;
      const hook = writeHook();
      const d = run([...PRE, "NotebookEdit"], hook, { hook_event_name: "preToolUse", tool_name: "NotebookEdit", tool_input });
      const why = denyNamingFailure(d, "notebook_path");
      if (why) failures.push(`${JSON.stringify(tool_input)}: ${why}`);
      if (ran(hook)) failures.push(`${JSON.stringify(tool_input)}: hook ran`);
    }
    expect(failures).toEqual([]);
    expect(cases).toBe(5);
  });

  it("a write-family call with a valid own path field and another present path field that is empty or not a string is denied naming that field without running the hook", () => {
    const OWN = {
      Write: { file_path: "/abs/project/a.txt", content: "x" },
      Edit: { file_path: "/abs/project/a.txt", old_string: "a", new_string: "b" },
      NotebookEdit: { notebook_path: "/abs/project/a.ipynb", new_source: "x" },
    };
    const MATCHER = { Write: "Edit|Write", Edit: "Edit|Write", NotebookEdit: "NotebookEdit" };
    const failures = [];
    let cases = 0;
    for (const [name, own] of Object.entries(OWN)) {
      for (const field of ["file_path", "notebook_path", "path"]) {
        if (field in own) continue;
        for (const bad of ["", 42, null]) {
          cases += 1;
          const hook = writeHook();
          const d = run([...PRE, MATCHER[name]], hook, { hook_event_name: "preToolUse", tool_name: name, tool_input: { ...own, [field]: bad } });
          const why = denyNamingFieldFailure(d, field);
          if (why) failures.push(`${name} ${field}=${JSON.stringify(bad)}: ${why}`);
          if (ran(hook)) failures.push(`${name} ${field}=${JSON.stringify(bad)}: hook ran`);
        }
      }
    }
    expect(failures).toEqual([]);
    expect(cases).toBe(18);
  });

  it("a pathless Write is denied naming file_path by an entry whose matcher does not match Write, without running the hook", () => {
    const failures = [];
    let cases = 0;
    for (const matcher of ["Bash", "Read", "Edit|Write"]) {
      cases += 1;
      const hook = writeHook();
      const d = run([...PRE, matcher], hook, { hook_event_name: "preToolUse", tool_name: "Write", tool_input: { content: "x" } });
      const why = denyNamingFailure(d, "file_path");
      if (why) failures.push(`${matcher}: ${why}`);
      if (ran(hook)) failures.push(`${matcher}: hook ran`);
    }
    expect(failures).toEqual([]);
    expect(cases).toBe(3);
  });

  it("the spike-captured Write payload reaches an Edit|Write hook as Write with the same tool_input", () => {
    const hook = writeHook();
    const d = run([...PRE, "Edit|Write"], hook, SPIKE_WRITE);
    expect(d).toEqual({ permission: "allow" });
    const got = received(hook);
    expect(got.tool_name).toBe("Write");
    expect(got.tool_input).toEqual(SPIKE_WRITE.tool_input);
  });
});

describe("cursor-tool-name recognised set", () => {
  it("RECOGNISED_TOOL_NAMES is a frozen array of exactly the twelve normalized names", () => {
    expect(Array.isArray(RECOGNISED_TOOL_NAMES)).toBe(true);
    expect(Object.isFrozen(RECOGNISED_TOOL_NAMES)).toBe(true);
    expect([...RECOGNISED_TOOL_NAMES].sort()).toEqual([...RECOGNISED].sort());
  });

  it("isRecognisedToolName accepts every recognised name and rejects every other value", () => {
    for (const name of AC2_NAMES) expect(isRecognisedToolName(name)).toBe(true);
    for (const value of ["Delete", "StrReplace", "MultiEdit", "PowerShell", "Monitor", "", 42, null, undefined, {}]) {
      expect(isRecognisedToolName(value)).toBe(false);
    }
  });

  it("normalizeToolName and CURSOR_TO_CLAUDE_TOOL_NAMES are unchanged", () => {
    expect(normalizeToolName("Delete")).toBe("Delete");
    expect(normalizeToolName("Shell")).toBe("Bash");
    expect(CURSOR_TO_CLAUDE_TOOL_NAMES).toEqual({ Shell: "Bash" });
    expect(Object.isFrozen(CURSOR_TO_CLAUDE_TOOL_NAMES)).toBe(true);
  });
});

describe("cursor observer and MCP paths unchanged", () => {
  it("postToolUse runs the hook for an unrecognised tool name and outputs an empty object", () => {
    const hook = writeHook();
    const d = run([...POST, ".*"], hook, { hook_event_name: "postToolUse", tool_name: "Delete", tool_input: { path: "/abs/project/a.txt" }, tool_output: "{}" });
    expect(d).toEqual({});
    const got = received(hook);
    expect(got.hook_event_name).toBe("PostToolUse");
    expect(got.tool_name).toBe("Delete");
  });

  it("beforeMCPExecution still runs an rks tool whose name is outside the recognised set", () => {
    const hook = writeHook();
    const d = runAdapter(
      ["--server", "rks", "--matcher", "mcp__rks__rks_rag_query", "--", process.execPath, hook.file],
      JSON.stringify({ tool_name: "rks_rag_query", tool_input: JSON.stringify({ query: "q" }), mcp_server_name: "rks" }),
    );
    expect(d).toEqual({ permission: "allow" });
    const got = received(hook);
    expect(got.tool_name).toBe("mcp__rks__rks_rag_query");
    expect(got.tool_input).toEqual({ query: "q" });
  });

  it("afterMCPExecution still runs the hook for an rks tool and outputs an empty object", () => {
    const hook = writeHook();
    const d = runAdapter(
      ["--server", "rks", "--event", "afterMCPExecution", "--matcher", "mcp__rks__rks_rag_query", "--", process.execPath, hook.file],
      JSON.stringify({ tool_name: "rks_rag_query", tool_input: "{}", result_json: "{}", mcp_server_name: "rks" }),
    );
    expect(d).toEqual({});
    expect(received(hook).tool_name).toBe("mcp__rks__rks_rag_query");
  });
});
