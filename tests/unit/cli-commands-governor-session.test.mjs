// CREATE FILE: tests/unit/cli-commands-governor-session.test.mjs
/**
 * backlog.fix.cli-commands-open-governor-session
 *
 * routekit analyze reaches a protected rks tool only through a Governor session it opens and ends
 * (withGovernorSession), and only in a session that init created (mode "new"); routekit plan (every
 * planning form), routekit exec and routekit apply are refused. No subprocess is spawned: the
 * handlers are driven with an injected runGovernedCommand over a fake MCP client, process.exit is
 * stubbed to throw, and routekit.js, plan.js, exec.js and mcp/index.js are checked as text. HOME, USERPROFILE and XDG_CONFIG_HOME point under
 * os.tmpdir() for every test; no .env, /etc/routekit, ~/.ssh or ~/.config/routekit is read.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

// plan.js imports listRuns from the planner module; the AC7 --list case asserts the call.
vi.mock("../../packages/cli/src/planner/index.js", () => ({ listRuns: vi.fn(() => ({ text: "" })) }));

import { withGovernorSession, toolRefusal, buildServerEnv } from "../../packages/cli/src/cli/call.js";
import { handleAnalyzeCommand } from "../../packages/cli/src/cli/analyze.js";
import { handlePlanCommand } from "../../packages/cli/src/cli/plan.js";
import { handleExecCommand } from "../../packages/cli/src/cli/exec.js";
import * as mcpIndex from "../../packages/cli/src/mcp/index.js";
import { listRuns } from "../../packages/cli/src/planner/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../..");
const read = (rel) => fs.readFileSync(path.join(REPO_ROOT, rel), "utf8");
const CLI_SRC = read("packages/cli/bin/routekit.js");
const EXEC_SRC = read("packages/cli/src/cli/exec.js");
const INDEX_SRC = read("packages/cli/src/mcp/index.js");
const PLAN_SRC = read("packages/cli/src/cli/plan.js");

const TOKEN = "tok-cli-1";
const PROJECT = "proj-cli";
const STORY = "backlog.fix.example-story";
const text = (obj) => ({ content: [{ type: "text", text: JSON.stringify(obj) }] });

class ExitCalled extends Error {
  constructor(code) {
    super(`process.exit(${code})`);
    this.code = code;
  }
}

// Records every tools/call. Defaults: init issues TOKEN with mode "new" (a session this call
// created), end is ok, any other tool is ok.
function fakeClient(overrides = {}) {
  const calls = [];
  return {
    calls,
    async callTool({ name, arguments: args }) {
      calls.push({ name, args });
      const o = overrides[name];
      if (typeof o === "function") return o(args);
      if (o !== undefined) return o;
      if (name === "rks_governor_init") return text({ ok: true, token: TOKEN, state: "init", mode: "new" });
      if (name === "rks_governor_end") return text({ ok: true, ended: true });
      return text({ ok: true, tool: name });
    },
  };
}

// Stands in for routekit.js runGovernedCommand: same session wrapper, fake client, no spawn.
const governedOver = (client) => vi.fn((opts, fn) => withGovernorSession({ client, ...opts }, fn));

async function exitCodeOf(promise) {
  try {
    await promise;
  } catch (err) {
    if (err instanceof ExitCalled) return err.code;
    throw err;
  }
  return undefined;
}

let tmp;
let savedEnv;
let errors;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "rks-cli-gov-"));
  savedEnv = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME };
  process.env.HOME = path.join(tmp, "home");
  process.env.USERPROFILE = path.join(tmp, "home");
  process.env.XDG_CONFIG_HOME = path.join(tmp, "home", ".config");
  errors = [];
  vi.spyOn(process, "exit").mockImplementation((code) => {
    throw new ExitCalled(code);
  });
  vi.spyOn(console, "error").mockImplementation((...args) => {
    errors.push(args.map(String).join(" "));
  });
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(process.stdout, "write").mockImplementation(() => true);
});

afterEach(() => {
  vi.restoreAllMocks();
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe("toolRefusal", () => {
  it("classifies ok, isError, auto-route, refused, missing-text, non-JSON, non-object, no-ok-field, error-field and missing results", () => {
    expect(toolRefusal(text({ ok: true }))).toBeNull();
    expect(toolRefusal({ isError: true, content: [] })).toBe("tool_error");
    expect(toolRefusal(text({ _autoRouted: true, ok: true }))).toBe("auto_routed");
    expect(toolRefusal(text({ ok: false, reason: "chain_violation" }))).toBe("chain_violation");
    expect(toolRefusal(text({ ok: false }))).toBe("tool_error");
    expect(toolRefusal({ content: [] })).toBe("unverifiable_payload");
    expect(toolRefusal({ content: [{ type: "text", text: "not json {" }] })).toBe("unverifiable_payload");
    expect(toolRefusal({ content: [{ type: "text", text: "[1,2]" }] })).toBe("unverifiable_payload");
    expect(toolRefusal({ content: [{ type: "text", text: "null" }] })).toBe("unverifiable_payload");
    expect(toolRefusal(text({}))).toBe("unverifiable_payload");
    expect(toolRefusal(text({ ok: true, error: "x" }))).toBe("tool_error");
    expect(toolRefusal(text({ error: "x" }))).toBe("tool_error");
    expect(toolRefusal(null)).toBe("no_result");
  });
});

describe("AC1 spawn path", () => {
  it("routekit.js has no callMcpTool and spawns mcp-rks only through buildServerEnv and defaultConnect, and plan.js spawns nothing", () => {
    expect(PLAN_SRC).not.toContain("callMcpTool");
    expect(PLAN_SRC).not.toContain("defaultConnect");
    expect(PLAN_SRC).not.toContain("StdioClientTransport");
    expect(PLAN_SRC).not.toMatch(/\bspawn(?:Sync)?\(/);
    expect(CLI_SRC).not.toContain("callMcpTool");
    expect(CLI_SRC).not.toContain("env: { ...process.env }");
    expect(CLI_SRC).not.toContain("new StdioClientTransport");
    expect(CLI_SRC).toMatch(/buildServerEnv\(process\.env,/);
    expect(CLI_SRC).toMatch(/defaultConnect\(\{\s*SHELL_ROOT,\s*env\s*\}\)/);
  });
});

describe("AC2 routekit analyze", () => {
  it("calls rks_governor_init as a story session with no problemId, rks_analyze with the token, then rks_governor_end", async () => {
    const client = fakeClient();
    const code = await exitCodeOf(handleAnalyzeCommand({ args: ["analyze", PROJECT], runGovernedCommand: governedOver(client) }));
    expect(code).toBe(0);
    expect(client.calls.map((c) => c.name)).toEqual(["rks_governor_init", "rks_analyze", "rks_governor_end"]);
    const [init, analyze, end] = client.calls;
    expect(init.args).toEqual({ projectId: PROJECT, flowType: "story", via: "call" });
    expect("problemId" in init.args).toBe(false);
    expect(analyze.args).toEqual({ projectId: PROJECT, _governorToken: TOKEN });
    expect(end.args).toEqual({ projectId: PROJECT, _governorToken: TOKEN });
  });

  it("exits 1 when rks_analyze is refused or rks_governor_end fails", async () => {
    const refused = fakeClient({ rks_analyze: text({ ok: false, reason: "chain_violation" }) });
    const refusedCode = await exitCodeOf(handleAnalyzeCommand({ args: ["analyze", PROJECT], runGovernedCommand: governedOver(refused) }));
    const endFails = fakeClient({ rks_governor_end: text({ ok: false, reason: "end_blocked" }) });
    const endFailsCode = await exitCodeOf(handleAnalyzeCommand({ args: ["analyze", PROJECT], runGovernedCommand: governedOver(endFails) }));
    expect(refusedCode).toBe(1);
    expect(refused.calls.map((c) => c.name)).toEqual(["rks_governor_init", "rks_analyze", "rks_governor_end"]);
    expect(endFailsCode).toBe(1);
    expect(errors.join("\n")).toContain("chain_violation");
    expect(errors.join("\n")).toContain("end_blocked");
  });
});

describe("AC3 routekit plan with a story id refused", () => {
  it("--problem storyId and a bare storyId exit 1 with plan_ungoverned, call no session runner and read no stdin", async () => {
    const runGovernedCommand = vi.fn();
    const readStdin = vi.fn(async () => "");
    const base = { SHELL_ROOT: tmp, readStdin, runGovernedCommand, printPlanHelp: () => {} };
    const problemCode = await exitCodeOf(handlePlanCommand({ ...base, args: ["plan", PROJECT, "--problem", STORY], kv: { problem: STORY } }));
    const bareCode = await exitCodeOf(handlePlanCommand({ ...base, args: ["plan", PROJECT, STORY], kv: {} }));
    expect(problemCode).toBe(1);
    expect(bareCode).toBe(1);
    expect(errors.filter((e) => e.includes("plan_ungoverned"))).toHaveLength(2);
    expect(runGovernedCommand).not.toHaveBeenCalled();
    expect(readStdin).not.toHaveBeenCalled();
    expect(PLAN_SRC).not.toContain("callMcpTool");
    expect(PLAN_SRC).not.toContain("runGovernedCommand");
  });
});

describe("AC4 no token", () => {
  it("makes no protected call and no rks_governor_end, and exits 1 with the init reason on stderr", async () => {
    const client = fakeClient({ rks_governor_init: text({ ok: false, reason: "project_leased" }) });
    const code = await exitCodeOf(handleAnalyzeCommand({ args: ["analyze", PROJECT], runGovernedCommand: governedOver(client) }));
    expect(code).toBe(1);
    expect(client.calls.map((c) => c.name)).toEqual(["rks_governor_init"]);
    expect(errors.join("\n")).toContain("project_leased");
    // The server's reason is the session's top-level reason, not only inside the raw result payload.
    const reportText = errors.find((e) => e.includes('"command": "analyze"'));
    expect(reportText).toBeDefined();
    const report = JSON.parse(reportText);
    expect(report.reason).toBe("project_leased");
    expect(report.result).toEqual({ ok: false, reason: "project_leased" });
    expect(report.sessionEnd).toBeNull();
  });
});

describe("AC5 throw after token", () => {
  it("still calls rks_governor_end exactly once with the token and exits 1", async () => {
    const client = fakeClient({
      rks_analyze: () => {
        throw new Error("transport closed");
      },
    });
    const code = await exitCodeOf(handleAnalyzeCommand({ args: ["analyze", PROJECT], runGovernedCommand: governedOver(client) }));
    const ends = client.calls.filter((c) => c.name === "rks_governor_end");
    expect(code).toBe(1);
    expect(ends).toHaveLength(1);
    expect(ends[0].args).toEqual({ projectId: PROJECT, _governorToken: TOKEN });
  });
});

describe("AC6 token cannot be replaced", () => {
  it("callTool sets projectId and _governorToken after the caller's arguments", async () => {
    const client = fakeClient();
    const out = await withGovernorSession({ client, projectId: PROJECT, flowType: "story" }, async (callTool) =>
      callTool("rks_analyze", { projectId: "other-project", _governorToken: "forged-token", extra: 1 }),
    );
    const analyze = client.calls.find((c) => c.name === "rks_analyze");
    expect(out.ok).toBe(true);
    expect(analyze.args).toEqual({ projectId: PROJECT, _governorToken: TOKEN, extra: 1 });
    expect(out.sessionEnd.ok).toBe(true);
  });
});

describe("AC7 free-text plan refused", () => {
  it("free text and stdin problem exit 1 with plan_ungoverned, open no session and write no run folder, and --list still exits 0", async () => {
    const runGovernedCommand = vi.fn();
    const readStdin = vi.fn(async () => "stdin task text");
    const base = { SHELL_ROOT: tmp, readStdin, runGovernedCommand, printPlanHelp: () => {} };
    const freeTextCode = await exitCodeOf(
      handlePlanCommand({ ...base, args: ["plan", PROJECT, "--label=smoke-ci", "Smoke planner input"], kv: { label: "smoke-ci" } }),
    );
    const stdinCode = await exitCodeOf(handlePlanCommand({ ...base, args: ["plan", PROJECT, "--problem", "-"], kv: { problem: "-" } }));
    expect(freeTextCode).toBe(1);
    expect(stdinCode).toBe(1);
    expect(errors.filter((e) => e.includes("plan_ungoverned"))).toHaveLength(2);
    expect(runGovernedCommand).not.toHaveBeenCalled();
    expect(readStdin).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(tmp, ".rks", "runs"))).toBe(false);
    vi.mocked(listRuns).mockImplementation(() => ({ entries: [], text: "No runs found." }));
    const listCode = await exitCodeOf(handlePlanCommand({ ...base, args: ["plan", PROJECT, "--list"], kv: { list: true } }));
    expect(listCode).toBe(0);
    expect(listRuns).toHaveBeenCalledWith(tmp, PROJECT);
  });
});

describe("AC8 routekit exec refused", () => {
  it("exits 1 with exec_ungoverned, keeps the exit-2 usage line, and exec.js imports and spawns nothing", async () => {
    const deps = { SHELL_ROOT: tmp, readStdin: async () => "", ensureDir: () => {} };
    const refusedCode = await exitCodeOf(handleExecCommand({ ...deps, kv: { project: PROJECT, label: "some-label" } }));
    const usageCode = await exitCodeOf(handleExecCommand({ ...deps, kv: { project: PROJECT } }));
    expect(refusedCode).toBe(1);
    expect(errors.join("\n")).toContain("exec_ungoverned");
    expect(usageCode).toBe(2);
    expect(errors.join("\n")).toContain("usage: routekit exec --project <id> --label <label>");
    expect(EXEC_SRC).not.toMatch(/^\s*import\s/m);
    expect(EXEC_SRC).not.toMatch(/\bspawn(?:Sync)?\(/);
    expect(EXEC_SRC).not.toContain("process.env.RKS_EXEC_EXTRA_CMDS");
  });
});

describe("AC9 routekit apply refused", () => {
  it("the apply branch exits 1 with apply_ungoverned and routekit.js imports nothing from mcp-rks server.mjs", () => {
    const start = CLI_SRC.indexOf('if (cmd === "apply") {');
    const end = CLI_SRC.indexOf('if (cmd === "exec") {', start);
    const block = CLI_SRC.slice(start, end);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    expect(block).toContain("apply_ungoverned");
    expect(block).toContain("process.exit(1)");
    expect(block).not.toContain("runApplyTool(");
    expect(CLI_SRC).not.toMatch(/from\s*["'][^"']*mcp-rks\/src\/server\.mjs["']/);
    expect(CLI_SRC).not.toMatch(/import\s*\{[^}]*\brunApplyTool\b/);
  });
});

describe("AC10 mcp index", () => {
  it("re-exports the session helpers from call.js and neither re-exports callMcpTool nor imports routekit.js", () => {
    expect(INDEX_SRC).not.toMatch(/export\s*\{[^}]*\bcallMcpTool\b/);
    expect(INDEX_SRC).not.toMatch(/from\s*["'][^"']*bin\/routekit\.js["']/);
    expect("callMcpTool" in mcpIndex).toBe(false);
    expect(typeof mcpIndex.withGovernorSession).toBe("function");
    expect(typeof mcpIndex.toolRefusal).toBe("function");
    expect(typeof mcpIndex.defaultConnect).toBe("function");
    expect(typeof mcpIndex.buildServerEnv).toBe("function");
  });
});

describe("AC12 no bypass variable", () => {
  it("no routekit file sets a token-gate bypass variable and buildServerEnv strips every one", () => {
    const files = [
      "packages/cli/bin/routekit.js",
      "packages/cli/src/cli/call.js",
      "packages/cli/src/cli/plan.js",
      "packages/cli/src/cli/analyze.js",
      "packages/cli/src/cli/exec.js",
      "packages/cli/src/mcp/index.js",
    ];
    const setsBypass =
      /\b(?:process\.)?env(?:\.(?:RKS_SKIP_PREFLIGHT|RKS_TEST_MODE)|\[\s*["'](?:RKS_SKIP_PREFLIGHT|RKS_TEST_MODE)["']\s*\])\s*=(?!=)|NODE_ENV\s*[:=]\s*["']test["']/;
    const offenders = files.filter((rel) => setsBypass.test(read(rel)));
    expect(offenders).toEqual([]);
    const { env } = buildServerEnv(
      { RKS_SKIP_PREFLIGHT: "1", RKS_TEST_MODE: "1", NODE_ENV: "test", RKS_VIA: "dispatch" },
      { projectId: PROJECT, projectRoot: tmp },
    );
    expect(env).not.toHaveProperty("RKS_SKIP_PREFLIGHT");
    expect(env).not.toHaveProperty("RKS_TEST_MODE");
    expect(env).not.toHaveProperty("NODE_ENV");
    expect(env.RKS_VIA).toBe("call");
  });
});

describe("AC13 only a session init created", () => {
  it("a resumed init and a refused init carrying a token run no command, end no session and report no token", async () => {
    const resumed = fakeClient({ rks_governor_init: text({ ok: true, token: TOKEN, mode: "resumed", state: "planned" }) });
    const resumedFn = vi.fn(async () => "ran");
    const resumedOut = await withGovernorSession({ client: resumed, projectId: PROJECT, flowType: "story" }, resumedFn);
    const blocked = fakeClient({ rks_governor_init: text({ ok: false, reason: "stale_reset_blocked", token: TOKEN }) });
    const blockedFn = vi.fn(async () => "ran");
    const blockedOut = await withGovernorSession({ client: blocked, projectId: PROJECT, flowType: "story" }, blockedFn);
    const viaVerb = fakeClient({ rks_governor_init: text({ ok: true, token: TOKEN, mode: "resumed", state: "planned" }) });
    const viaVerbCode = await exitCodeOf(handleAnalyzeCommand({ args: ["analyze", PROJECT], runGovernedCommand: governedOver(viaVerb) }));
    expect(resumedFn).not.toHaveBeenCalled();
    expect(resumed.calls.map((c) => c.name)).toEqual(["rks_governor_init"]);
    expect(resumedOut.ok).toBe(false);
    expect(resumedOut.reason).toBe("init_not_new");
    expect(resumedOut.sessionEnd).toBeNull();
    expect(resumedOut.result).toEqual({ ok: true, mode: "resumed", state: "planned" });
    expect(JSON.stringify(resumedOut)).not.toContain(TOKEN);
    expect(blockedFn).not.toHaveBeenCalled();
    expect(blocked.calls.map((c) => c.name)).toEqual(["rks_governor_init"]);
    expect(blockedOut.ok).toBe(false);
    expect(blockedOut.reason).toBe("stale_reset_blocked");
    expect(blockedOut.sessionEnd).toBeNull();
    expect(blockedOut.result).toEqual({ ok: false, reason: "stale_reset_blocked" });
    expect(JSON.stringify(blockedOut)).not.toContain(TOKEN);
    expect(viaVerbCode).toBe(1);
    expect(viaVerb.calls.map((c) => c.name)).toEqual(["rks_governor_init"]);
    expect(errors.join("\n")).toContain("init_not_new");
    expect(errors.join("\n")).not.toContain(TOKEN);
  });
});

describe("AC15 runGovernedCommand", () => {
  it("is not exported, binds an inherited root only to its own projectId, reports connect_failed and keeps the report on a close failure", async () => {
    expect(CLI_SRC).toMatch(/^async function runGovernedCommand\(/m);
    expect(CLI_SRC).not.toMatch(/export\s+(?:async\s+)?function\s+runGovernedCommand\b/);
    expect(CLI_SRC).not.toMatch(/export\s*\{[^}]*\brunGovernedCommand\b/);
    expect(CLI_SRC).toContain("process.env.ROUTEKIT_PROJECT_ID === projectId ? inheritedRoot : null");
    expect(CLI_SRC).toContain("getProjectById(projectId, SHELL_ROOT)");
    expect(CLI_SRC).toMatch(/conn = await defaultConnect\(\{ SHELL_ROOT, env \}\);\s*\} catch \(err\) \{\s*return failed\("connect_failed"/);
    expect(CLI_SRC).toMatch(/try \{\s*await conn\.close\(\);\s*\} catch \(err\) \{[^}]*report = \{ \.\.\.report, closeError:/);
    const runGovernedCommand = vi.fn(async () => ({ ok: false, reason: "connect_failed", error: "could not start mcp-rks: boom", result: null, sessionEnd: null }));
    const code = await exitCodeOf(handleAnalyzeCommand({ args: ["analyze", PROJECT], runGovernedCommand }));
    expect(code).toBe(1);
    expect(runGovernedCommand).toHaveBeenCalledWith({ projectId: PROJECT, flowType: "story" }, expect.any(Function));
    const reportText = errors.find((e) => e.includes('"command": "analyze"'));
    expect(reportText).toBeDefined();
    expect(JSON.parse(reportText).reason).toBe("connect_failed");
  });
});
