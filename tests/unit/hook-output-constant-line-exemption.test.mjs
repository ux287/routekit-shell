/**
 * backlog.fix.keyless-remedy-line-not-a-secret-source
 *
 * The hook-authored "Subscription route:" remedy line is not a secret source of its own. Only an
 * instruction strictly equal to an entry of HOOK_AUTHORED_CONSTANT_LINES is left out of secret-source
 * derivation, and it is still masked by secret words from every other source.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { redactValueSecretsOnly } from "../../packages/hooks/lib/redact.mjs";
import { isOffRailSession, deployedEqualsCommitted } from "../helpers/off-rail-deployed-hooks.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const CANONICAL = path.join(ROOT, "packages", "hooks", "system", "hook-output.mjs");
const DEPLOYED = path.join(ROOT, ".routekit", "hooks", "system", "hook-output.mjs");
const TEMPLATE = path.join(ROOT, "templates", "generic", ".routekit", "hooks", "system", "hook-output.mjs");
const READ_DIRS = [
  path.join(ROOT, "packages", "hooks", "read"),
  path.join(ROOT, "templates", "generic", ".routekit", "hooks", "read"),
];
const READ_HOOKS = [
  ["redirect-read-bash-to-agent.mjs", { tool_name: "Bash", tool_input: { command: "cat packages/mcp-rks/src/server.mjs" } }],
  ["redirect-read-to-agent.mjs", { tool_name: "Read", tool_input: { file_path: "packages/mcp-rks/src/server.mjs" } }],
  ["redirect-grep-to-agent.mjs", { tool_name: "Grep", tool_input: { pattern: "foo" } }],
];
const SITE_RE = /^\s*("Subscription route:[^"\n]*"),?\s*$/m;
const SPAWN_TIMEOUT_MS = 15_000;
const AGENT = "mcp__rks__rks_agent_research";
const FLAG = "RKS_SUBSCRIPTION_CREDENTIAL=1";

const tmpDirs = [];
function tmp(prefix) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(d);
  return d;
}

function tempHomeEnv() {
  const home = tmp("krl-home-");
  const xdg = path.join(home, ".config");
  fs.mkdirSync(xdg, { recursive: true });
  return { HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: xdg };
}

// True keyless: no API key, no opt-in, no status file in the empty temp project.
function keylessEnv(dir) {
  const env = { ...process.env, CLAUDE_PROJECT_DIR: dir, ...tempHomeEnv() };
  for (const k of ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "RKS_SUBSCRIPTION_CREDENTIAL", "RKS_GUARDRAILS", "ROUTEKIT_PROJECT_ROOT"]) {
    delete env[k];
  }
  return env;
}

function leaves(value, out = []) {
  if (typeof value === "string") out.push(value);
  else if (Array.isArray(value)) for (const v of value) leaves(v, out);
  else if (value && typeof value === "object") for (const v of Object.values(value)) leaves(v, out);
  return out;
}

function outputLines(stdout) {
  let texts;
  try {
    texts = leaves(JSON.parse(stdout));
  } catch {
    texts = [stdout];
  }
  return texts.join("\n").split("\n");
}

let ho;
const savedEnv = {};

beforeAll(async () => {
  const dir = tmp("krl-proj-");
  for (const k of ["CLAUDE_PROJECT_DIR", "ROUTEKIT_PROJECT_ROOT"]) savedEnv[k] = process.env[k];
  // PROJECT_DIR resolves at module load, so telemetry from buildRedirectOutput lands in the temp project.
  process.env.CLAUDE_PROJECT_DIR = dir;
  process.env.ROUTEKIT_PROJECT_ROOT = dir;
  vi.resetModules();
  ho = await import("../../packages/hooks/system/hook-output.mjs");
});

afterAll(() => {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true });
});

function build(opts) {
  return ho.buildRedirectOutput({ agent: AGENT, project: "p", ...opts });
}

function contextOf(out) {
  return out.hookSpecificOutput.additionalContext;
}

function subscriptionLine(out) {
  return contextOf(out).split("\n").find((l) => l.includes("Subscription route:")) ?? null;
}

describe("keyless remedy line: hook-authored constant list", () => {
  it("HOOK_AUTHORED_CONSTANT_LINES is a frozen list holding exactly one entry", () => {
    const list = ho.HOOK_AUTHORED_CONSTANT_LINES;
    expect(Array.isArray(list)).toBe(true);
    expect(Object.isFrozen(list)).toBe(true);
    expect(list).toHaveLength(1);
    expect(list[0].startsWith("Subscription route:")).toBe(true);
    expect(list[0]).toContain(FLAG);
  });

  it("the entry equals the Subscription route line at all six read-hook sites", () => {
    const entry = ho.HOOK_AUTHORED_CONSTANT_LINES[0];
    const mismatches = [];
    let checked = 0;
    for (const dir of READ_DIRS) {
      for (const [file] of READ_HOOKS) {
        const src = fs.readFileSync(path.join(dir, file), "utf8");
        const all = src.match(new RegExp(SITE_RE.source, "gm")) ?? [];
        const m = src.match(SITE_RE);
        const text = m ? JSON.parse(m[1]) : null;
        if (all.length !== 1 || text !== entry) mismatches.push(path.join(dir, file));
        checked++;
      }
    }
    expect(checked).toBe(6);
    expect(mismatches).toEqual([]);
  });
});

describe("keyless remedy line: buildRedirectOutput secret-source derivation", () => {
  it("an instruction strictly equal to the entry is emitted unmasked", () => {
    const entry = ho.HOOK_AUTHORED_CONSTANT_LINES[0];
    const out = build({
      reason: "Keyless mode (no LLM credential): the Research Agent is unavailable.",
      agentParams: { projectId: "p", query: "q" },
      instructions: ["Keyless mode (no LLM credential): the Research Agent is unavailable.", entry],
    });
    expect(subscriptionLine(out)).toBe(entry);
    expect(contextOf(out)).toContain(FLAG);
    expect(JSON.stringify(out)).not.toContain("[REDACTED]");
  });

  it("an instruction differing from the entry by one character is still a secret source", () => {
    const entry = ho.HOOK_AUTHORED_CONSTANT_LINES[0];
    const variant = entry.slice(0, -1) + "!";
    expect(variant).not.toBe(entry);
    expect(variant.length).toBe(entry.length);
    const out = build({ reason: "r", agentParams: { projectId: "p" }, instructions: [variant] });
    expect(contextOf(out)).toContain("[REDACTED]");
    expect(contextOf(out)).not.toContain(FLAG);
  });

  it("an instruction containing the entry with other text is still a secret source", () => {
    const entry = ho.HOOK_AUTHORED_CONSTANT_LINES[0];
    const superset = `Note: ${entry}`;
    const out = build({ reason: "r", agentParams: { projectId: "p" }, instructions: [superset] });
    expect(contextOf(out)).toContain("[REDACTED]");
    expect(contextOf(out)).not.toContain(FLAG);
  });

  it("the exempt line is masked by a secret word from reason, agentParams or a non-exempt instruction", () => {
    const entry = ho.HOOK_AUTHORED_CONSTANT_LINES[0];
    const fromReason = build({ reason: `export ${FLAG}`, agentParams: { projectId: "p" }, instructions: [entry] });
    const fromParams = build({ reason: "r", agentParams: { projectId: "p", note: FLAG }, instructions: [entry] });
    const fromInstruction = build({ reason: "r", agentParams: { projectId: "p" }, instructions: [`run ${FLAG} now`, entry] });
    expect(subscriptionLine(fromReason)).toContain("set [REDACTED] (environment");
    expect(contextOf(fromReason)).not.toContain(FLAG);
    expect(subscriptionLine(fromParams)).toContain("set [REDACTED] (environment");
    expect(contextOf(fromParams)).not.toContain(FLAG);
    expect(subscriptionLine(fromInstruction)).toContain("set [REDACTED] (environment");
    expect(contextOf(fromInstruction)).not.toContain(FLAG);
  });

  it("caller-derived secrets are masked as before", () => {
    const entry = ho.HOOK_AUTHORED_CONSTANT_LINES[0];
    const V1 = "krlBearerValue0123456789abcdef";
    const V2 = "krlParamValue0123456789abcdef";
    const V3 = "krlInstrValue0123456789abcdef";
    const out = build({
      reason: `cat x.txt Authorization: Bearer ${V1}`,
      agentParams: { projectId: "p", command: `API_KEY=${V2} run` },
      instructions: [`export API_KEY=${V3}`, entry],
    });
    const s = JSON.stringify(out);
    expect(s).not.toContain(V1);
    expect(s).not.toContain(V2);
    expect(s).not.toContain(V3);
    expect(s).toContain("[REDACTED]");
    expect(subscriptionLine(out)).toBe(entry);
  });
});

describe("keyless remedy line: redactor and copies", () => {
  it("redactValueSecretsOnly still masks RKS_SUBSCRIPTION_CREDENTIAL=1", () => {
    expect(redactValueSecretsOnly(FLAG)).toBe("RKS_SUBSCRIPTION_CREDENTIAL=[REDACTED]");
  });

  it("the three hook-output.mjs copies are byte-identical", () => {
    const canonical = fs.readFileSync(CANONICAL);
    expect(fs.readFileSync(TEMPLATE).equals(canonical)).toBe(true);
    // During an off-rail session (isOffRailSession: .routekit/hooks.bak and .rks/active-scope.json present;
    // CI is not consulted) the deployed tree is written by rks_guardrails_on's hook deploy from packages/hooks,
    // not by the session. Until then the deployed copy must still be exactly HEAD's committed copy. Any other
    // content fails, off-rail included; outside off-rail, CI included, it must equal canonical.
    // @see backlog.fix.offrail-deployed-hook-witnesses-session-state
    if (isOffRailSession(ROOT)) {
      expect(deployedEqualsCommitted(ROOT, "system/hook-output.mjs")).toBe(true);
    } else {
      expect(fs.readFileSync(DEPLOYED).equals(canonical)).toBe(true);
    }
  });
});

describe("keyless remedy line: true keyless read hooks", () => {
  it("each read hook emits RKS_SUBSCRIPTION_CREDENTIAL=1 and an unmasked Subscription route line", () => {
    const results = [];
    for (const [file, hookData] of READ_HOOKS) {
      const dir = fs.realpathSync(tmp("krl-kl-"));
      // The Read case targets this file; it must exist, because a Read of a nonexistent path is
      // admitted silently (backlog.fix.read-hook-nonexistent-path-create).
      fs.mkdirSync(path.join(dir, "packages", "mcp-rks", "src"), { recursive: true });
      fs.writeFileSync(path.join(dir, "packages", "mcp-rks", "src", "server.mjs"), "export {};\n");
      const res = spawnSync(process.execPath, [path.join(ROOT, "packages", "hooks", "read", file)], {
        input: JSON.stringify(hookData),
        encoding: "utf8",
        timeout: SPAWN_TIMEOUT_MS,
        env: keylessEnv(dir),
      });
      const stdout = res.stdout ?? "";
      const line = outputLines(stdout).find((l) => l.includes("Subscription route:")) ?? null;
      results.push({
        file,
        error: res.error ? String(res.error.message) : null,
        hasFlag: `${stdout}${res.stderr ?? ""}`.includes(FLAG),
        line,
      });
    }
    expect(results).toHaveLength(3);
    expect(results.filter((r) => r.error !== null)).toEqual([]);
    expect(results.filter((r) => !r.hasFlag).map((r) => r.file)).toEqual([]);
    expect(results.filter((r) => r.line === null || r.line.includes("[REDACTED]")).map((r) => r.file)).toEqual([]);
  });
});
