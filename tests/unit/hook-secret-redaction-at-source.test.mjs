/**
 * backlog.fix.hook-secret-redaction-at-source
 *
 * V is synthetic and assembled at runtime; no token-shaped literal is committed. "Carries V"
 * means V whole or any prefix of V of 4 or more characters. Every such prefix starts with
 * FRAG, so asserting FRAG is absent covers a value cut by a 60- or 80-character slice as well
 * as a whole one.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isBuiltin } from "node:module";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const HOOKS = path.join(REPO, "packages", "hooks");
const PROVENANCE = path.join("read", "enforce-read-provenance.mjs");
const RAG = path.join("read", "enforce-rag-for-search.mjs");
const SPAWN_TIMEOUT = 15_000;
const SLOW = 240_000;

const V = ["Qz", "Xv", "SYNTH", "bearer", "0123456789"].join("");
const FRAG = V.slice(0, 4);

const COPIES = [
  path.join(REPO, "packages", "telemetry", "src", "redact.mjs"),
  path.join(HOOKS, "lib", "redact.mjs"),
  path.join(REPO, "templates", "generic", ".routekit", "hooks", "lib", "redact.mjs"),
];

const SECRET_INPUTS = [
  `Bearer < ${V}`,
  `Bearer <<< ${V}`,
  `Bearer > ${V}`,
  `Bearer "${V}"`,
  `Bearer '${V}'`,
  `Authorization: Basic ${V}`,
  `Authorization: Token ${V}`,
  `Authorization=Basic ${V}`,
  `-H "Authorization: Bearer ${V}"`,
];
const PROSE = [
  "Bearer tokens are sent in the Authorization header",
  "Send a Bearer token.",
  "Basic authentication is weak",
  "Token budget exceeded",
];
const PLAIN = ["notes/x.md", "packages/hooks/lib/redact.mjs", "cat notes/b.md ; echo done"];

const BLOCK_POLICY =
  "provenance_enforcement:\n  enabled: true\n  mode: block\n  strict_rag_paths:\n    - /notes/\n  runtime_paths:\n    - package.json\n";
// A blocked read of an existing strict-path note, so every prefixed run writes a log entry and a block message.
const PREFIX = "cat notes/b.md ; ";
const CMDS = [
  `sed -i s/a/b/ notes/x.md Bearer ${V}`,
  `awk '{print}' notes/x.md Bearer ${V}`,
  `echo Authorization: Bearer < ${V}`,
  `cat x.txt Authorization: Bearer ${V}`,
];
const KEYWORDS = ["Bearer ", "Bearer < ", "Authorization: Basic "];

const HEAD_SPECIFIERS = {
  "read/enforce-read-provenance.mjs": [
    "../lib/cursor-tool-name.mjs",
    "../lib/js-yaml.mjs",
    "../lib/read-classification.mjs",
    "../lib/session-state.mjs",
    "../lib/redact.mjs",
    "../system/hook-output.mjs",
  ],
  "read/enforce-rag-for-search.mjs": ["../lib/cursor-tool-name.mjs", "../system/hook-output.mjs"],
  "system/hook-output.mjs": [
    "../lib/cursor-tool-name.mjs",
    "../lib/cursor-import-stand-aside.mjs",
    "./credential-presence.mjs",
    "../lib/redact.mjs",
  ],
};
const STATIC_IMPORT = /^import\s[^;]*?\sfrom\s+["']([^"']+)["']/gm;
// Lines 11, 12 and 13 (1-based) of enforce-rag-for-search.mjs, which the source story's AC12 keeps byte-unchanged.
const RAG_LINES_11_TO_13 = [
  'import { normalizeToolName } from "../lib/cursor-tool-name.mjs";',
  'import path from "path";',
  'import { appendTelemetry } from "../system/hook-output.mjs";',
];

const ENV_KEYS = ["CLAUDE_PROJECT_DIR", "ROUTEKIT_PROJECT_ROOT"];
const savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
const tmpDirs = [];

// Every spawned node process runs with a temp HOME, spread after process.env (and after any extra env),
// so no host user config (~/.claude, ~/.config, ~/.gitconfig) can reach the hooks under test.
const SANDBOX_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "hsr-home-"));
tmpDirs.push(SANDBOX_HOME);
const HOME_ENV = {
  HOME: SANDBOX_HOME,
  USERPROFILE: SANDBOX_HOME,
  XDG_CONFIG_HOME: path.join(SANDBOX_HOME, ".config"),
};

function tmpProject(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  fs.mkdirSync(path.join(dir, ".routekit", "telemetry"), { recursive: true });
  fs.mkdirSync(path.join(dir, ".rks", "telemetry"), { recursive: true });
  fs.mkdirSync(path.join(dir, "notes"), { recursive: true });
  fs.writeFileSync(path.join(dir, ".routekit", "read-policy.yaml"), BLOCK_POLICY);
  fs.writeFileSync(path.join(dir, "notes", "b.md"), "# b\n");
  return dir;
}

afterEach(() => {
  vi.doUnmock("../../packages/hooks/lib/redact.mjs");
  vi.resetModules();
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
});

afterAll(() => {
  for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true });
});

const read = (file) => (fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "");
const provenanceLog = (dir) => path.join(dir, ".routekit", "telemetry", "provenance-blocks.log");
const eventsFile = (dir) =>
  path.join(dir, ".rks", "telemetry", `events-${new Date().toISOString().slice(0, 10)}.jsonl`);
const sessionState = (dir) => path.join(dir, ".rks", "session", "state.json");
const entries = (dir) => read(provenanceLog(dir)).split("\n").filter(Boolean).map((l) => JSON.parse(l));
const bash = (command) => ({ tool_name: "Bash", tool_input: { command }, session_id: "hsr-session" });
const pickDecision = (e) => ({ allowed: e.allowed, reason: e.reason, tool: e.tool });

// Collected-failure form (backlog.fix.hook-secret-redaction-test-hardening, P5): a loop inside an it
// callback records each failed predicate as a label naming the iteration and the predicate; after the loop
// the test asserts the labels toEqual([]) and the exact iteration count, so no expect runs only in a loop.
function collector() {
  const fails = [];
  return {
    fails,
    check(ok, label) {
      if (!ok) fails.push(label);
    },
  };
}
// String predicates for the collected form; a non-string fails both, as toContain / not.toContain would.
const has = (s, part) => typeof s === "string" && s.includes(part);
const lacks = (s, part) => typeof s === "string" && !s.includes(part);

function runHook(hooksRoot, rel, dir, envelope, extraEnv = {}) {
  return spawnSync(process.execPath, [path.join(hooksRoot, rel)], {
    input: JSON.stringify(envelope),
    encoding: "utf8",
    timeout: SPAWN_TIMEOUT,
    env: { ...process.env, CLAUDE_PROJECT_DIR: dir, ROUTEKIT_PROJECT_ROOT: dir, RKS_GUARDRAILS: "on", ...extraEnv, ...HOME_ENV },
  });
}

// Commands that put exactly k characters of V inside the first `window` characters.
function straddle(lead, window) {
  const out = [];
  for (const kw of KEYWORDS) {
    for (let k = 1; k <= V.length; k++) {
      const n = window - k - lead.length - kw.length;
      if (n < 1) continue;
      out.push({ kw, k, window, command: lead + "x".repeat(n - 1) + " " + kw + V });
    }
  }
  return out;
}

async function loadHookOutput(dir) {
  process.env.CLAUDE_PROJECT_DIR = dir;
  process.env.ROUTEKIT_PROJECT_ROOT = dir;
  return import("../../packages/hooks/system/hook-output.mjs");
}

describe("hook-secret-redaction-at-source: redactor core", () => {
  it("every source copy masks a separated or quoted Bearer value and any Authorization scheme credential", async () => {
    expect(COPIES).toHaveLength(3);
    expect(SECRET_INPUTS).toHaveLength(9);
    let checked = 0;
    const { fails, check } = collector();
    for (const file of COPIES) {
      const mod = await import(pathToFileURL(file).href);
      for (const input of SECRET_INPUTS) {
        check(lacks(mod.redactStringSecretsOnly(input), FRAG), `${file}: ${input}: redactStringSecretsOnly carries FRAG`);
        check(lacks(mod.redactString(input), FRAG), `${file}: ${input}: redactString carries FRAG`);
        checked++;
      }
    }
    expect(fails).toEqual([]);
    expect(checked).toBe(COPIES.length * SECRET_INPUTS.length);
  });

  it("the Authorization scheme word stays visible", async () => {
    expect(COPIES).toHaveLength(3);
    let checked = 0;
    const { fails, check } = collector();
    for (const file of COPIES) {
      const mod = await import(pathToFileURL(file).href);
      for (const scheme of ["Basic", "Token"]) {
        const input = `Authorization: ${scheme} ${V}`;
        for (const out of [mod.redactStringSecretsOnly(input), mod.redactString(input)]) {
          check(has(out, `Authorization: ${scheme}`), `${file}: ${scheme}: scheme word missing`);
          check(lacks(out, FRAG), `${file}: ${scheme}: carries FRAG`);
          checked++;
        }
      }
    }
    expect(fails).toEqual([]);
    expect(checked).toBe(COPIES.length * 2 * 2);
  });

  it("prose and ordinary paths are returned unchanged", async () => {
    expect(PROSE).toHaveLength(4);
    expect(PLAIN).toHaveLength(3);
    let checked = 0;
    let plainChecked = 0;
    const { fails, check } = collector();
    for (const file of COPIES) {
      const mod = await import(pathToFileURL(file).href);
      for (const s of PROSE) {
        check(mod.redactStringSecretsOnly(s) === s, `${file}: ${s}: redactStringSecretsOnly changed prose`);
        check(mod.redactString(s) === s, `${file}: ${s}: redactString changed prose`);
        checked++;
      }
      for (const s of PLAIN) {
        check(mod.redactStringSecretsOnly(s) === s, `${file}: ${s}: redactStringSecretsOnly changed a plain path`);
        plainChecked++;
      }
    }
    expect(fails).toEqual([]);
    expect(checked).toBe(COPIES.length * PROSE.length);
    expect(plainChecked).toBe(COPIES.length * PLAIN.length);
  });

  it("the vendored and template copies are byte-identical to the telemetry source and import nothing", () => {
    const [source, vendored, seed] = COPIES.map((f) => fs.readFileSync(f, "utf8"));
    expect(vendored).toBe(source);
    expect(seed).toBe(source);
    expect(vendored).not.toMatch(/^\s*import\s/m);
    expect(vendored).not.toMatch(/\bimport\s*\(/);
  });
});

describe("hook-secret-redaction-at-source: enforce-read-provenance sinks", () => {
  it("provenance-blocks.log carries no V for any AC3 command", () => {
    expect(CMDS).toHaveLength(4);
    let checked = 0;
    const { fails, check } = collector();
    for (const cmd of CMDS) {
      for (const command of [cmd, PREFIX + cmd]) {
        const dir = tmpProject("hsr-log-");
        const res = runHook(HOOKS, PROVENANCE, dir, bash(command));
        check(res.error === undefined, `${command}: spawn error ${res.error}`);
        const log = read(provenanceLog(dir));
        check(lacks(log, FRAG), `${command}: log carries FRAG`);
        if (command !== cmd) check(log.trim().length > 0, `${command}: log is empty`);
        checked++;
      }
    }
    expect(fails).toEqual([]);
    expect(checked).toBe(2 * CMDS.length);
  }, SLOW);

  it("a non-secret operand stays unmasked in the log and on stderr", () => {
    const dir = tmpProject("hsr-fp-");
    const res = runHook(HOOKS, PROVENANCE, dir, bash(PREFIX + CMDS[3]));
    const all = entries(dir);
    expect(all.some((e) => e.path === "notes/b.md")).toBe(true);
    expect(all.some((e) => typeof e.bashCommand === "string" && e.bashCommand.startsWith("cat notes/b.md"))).toBe(true);
    expect(res.stderr).toContain("notes/b.md");
  }, SLOW);

  it("block-message stderr carries no V and is non-empty", () => {
    expect(CMDS).toHaveLength(4);
    let checked = 0;
    const { fails, check } = collector();
    for (const cmd of CMDS) {
      const dir = tmpProject("hsr-err-");
      const res = runHook(HOOKS, PROVENANCE, dir, bash(PREFIX + cmd));
      check(typeof res.stderr === "string" && res.stderr.length > 0, `${cmd}: stderr is empty`);
      check(lacks(res.stderr, FRAG), `${cmd}: stderr carries FRAG`);
      checked++;
    }
    expect(fails).toEqual([]);
    expect(checked).toBe(CMDS.length);
  }, SLOW);

  it("session state read by getRecentReads carries no V", () => {
    expect(CMDS).toHaveLength(4);
    let checked = 0;
    const { fails, check } = collector();
    for (const cmd of CMDS) {
      const dir = tmpProject("hsr-state-");
      runHook(HOOKS, PROVENANCE, dir, bash(PREFIX + cmd));
      const state = read(sessionState(dir));
      check(has(state, "notes/b.md"), `${cmd}: state lacks notes/b.md`);
      check(lacks(state, FRAG), `${cmd}: state carries FRAG`);
      checked++;
    }
    expect(fails).toEqual([]);
    expect(checked).toBe(CMDS.length);
  }, SLOW);

  it("masking changes no decision against a non-secret control", () => {
    expect(CMDS).toHaveLength(4);
    let checked = 0;
    const { fails, check } = collector();
    for (const cmd of CMDS) {
      const control = cmd.replace("Authorization: ", "").replace("Bearer", "Xearer");
      const secretDir = tmpProject("hsr-dec-s-");
      const controlDir = tmpProject("hsr-dec-c-");
      const a = runHook(HOOKS, PROVENANCE, secretDir, bash(PREFIX + cmd));
      const b = runHook(HOOKS, PROVENANCE, controlDir, bash(PREFIX + control));
      check(a.status === 2, `${cmd}: secret status ${a.status}, expected 2`);
      check(a.status === b.status, `${cmd}: secret status ${a.status} != control status ${b.status}`);
      check(
        isDeepStrictEqual(entries(secretDir).map(pickDecision), entries(controlDir).map(pickDecision)),
        `${cmd}: secret entries differ from control entries`,
      );
      checked++;
    }
    expect(fails).toEqual([]);
    expect(checked).toBe(CMDS.length);
  }, SLOW);

  it("an outage fallthrough for a blocked read whose operand holds V writes no V to the events file", () => {
    const dir = tmpProject("hsr-outage-");
    fs.writeFileSync(path.join(dir, "notes", V), "# v\n");
    fs.writeFileSync(
      path.join(dir, ".rks", "telemetry", "research-agent-outage.json"),
      JSON.stringify({ timestamp: new Date().toISOString(), category: "billing" }),
    );
    const res = runHook(HOOKS, PROVENANCE, dir, bash(`cat notes/${V} Authorization: Bearer ${V}`), { RKS_GUARDRAILS: "" });
    expect(res.error).toBeUndefined();
    const events = read(eventsFile(dir));
    expect(events).toContain("research_agent_outage_fallthrough");
    expect(events).not.toContain(FRAG);
  }, SLOW);
});

// Source story AC7, pinned (backlog.fix.hook-secret-redaction-test-hardening A1). Captured at build time from the
// parent of d777b9cd, commit 8d61796055b19cc952c84b6c82381fa0e2809d65: that commit's whole packages/hooks tree was
// extracted with git archive into os.tmpdir(), and its read/enforce-read-provenance.mjs was run with runHook on
// PREFIX + cmd for each CMDS entry, each in a fresh tmpProject (BLOCK_POLICY). Recorded: the exit status and each
// provenance-blocks.log entry's allowed, reason and tool, in order. Today's canonical hook gave the same table.
const HEAD_DECISIONS = [
  { status: 2, entries: [{ allowed: false, reason: "unknown", tool: "Bash(read)" }, { allowed: false, reason: "unknown", tool: "Bash(edit)" }] },
  { status: 2, entries: [{ allowed: false, reason: "unknown", tool: "Bash(read)" }, { allowed: false, reason: "unknown", tool: "Bash(edit)" }] },
  { status: 2, entries: [{ allowed: false, reason: "unknown", tool: "Bash(read)" }] },
  { status: 2, entries: [{ allowed: false, reason: "unknown", tool: "Bash(read)" }, { allowed: false, reason: "unknown", tool: "Bash(read)" }] },
];

describe("hook-secret-redaction-at-source: decisions match HEAD", () => {
  let identityHooks;

  beforeAll(() => {
    // A copy of packages/hooks whose redactValueSecretsOnly is the identity function: every other export of
    // the real redactor is re-exported unchanged, so the stub isolates masking alone.
    identityHooks = path.join(tmpProject("hsr-identity-tree-"), "hooks");
    fs.cpSync(HOOKS, identityHooks, { recursive: true });
    fs.renameSync(path.join(identityHooks, "lib", "redact.mjs"), path.join(identityHooks, "lib", "redact-real.mjs"));
    fs.writeFileSync(
      path.join(identityHooks, "lib", "redact.mjs"),
      'export * from "./redact-real.mjs";\nexport function redactValueSecretsOnly(value) { return value; }\n',
    );
  }, SLOW);

  it("each AC3 command's exit status and allowed, reason and tool entries equal the table captured at the parent of d777b9cd", () => {
    expect(CMDS).toHaveLength(4);
    expect(HEAD_DECISIONS).toHaveLength(4);
    const got = [];
    const errors = [];
    for (const cmd of CMDS) {
      const dir = tmpProject("hsr-head-");
      const res = runHook(HOOKS, PROVENANCE, dir, bash(PREFIX + cmd));
      if (res.error !== undefined) errors.push(`${cmd}: spawn error ${res.error}`);
      got.push({ status: res.status, entries: entries(dir).map(pickDecision) });
    }
    // Asserted once after the loop over the collected rows, with the run count.
    expect(errors).toEqual([]);
    expect(got).toHaveLength(4);
    expect(got).toEqual(HEAD_DECISIONS);
  }, SLOW);

  it("an identity-redaction stub tree yields the same decisions as the canonical hook for each AC3 secret command", () => {
    expect(CMDS).toHaveLength(4);
    const rows = [];
    const errors = [];
    let stubEntries = 0;
    let stubLogsWithValue = 0;
    for (const cmd of CMDS) {
      const canonDir = tmpProject("hsr-id-canon-");
      const stubDir = tmpProject("hsr-id-stub-");
      const canon = runHook(HOOKS, PROVENANCE, canonDir, bash(PREFIX + cmd));
      const stub = runHook(identityHooks, PROVENANCE, stubDir, bash(PREFIX + cmd));
      if (canon.error !== undefined) errors.push(`${cmd}: canonical spawn error ${canon.error}`);
      if (stub.error !== undefined) errors.push(`${cmd}: stub spawn error ${stub.error}`);
      const stubList = entries(stubDir).map(pickDecision);
      stubEntries += stubList.length;
      if (read(provenanceLog(stubDir)).includes(FRAG)) stubLogsWithValue++;
      rows.push([cmd, { status: stub.status, entries: stubList }, { status: canon.status, entries: entries(canonDir).map(pickDecision) }]);
    }
    // Asserted once after the loop: same secret command in both runs, same status and same entries.
    expect(errors).toEqual([]);
    expect(rows).toHaveLength(4);
    expect(rows.map(([cmd, stub]) => [cmd, stub])).toEqual(rows.map(([cmd, , canon]) => [cmd, canon]));
    // Positive controls: the stub runs wrote entries, and the identity redactor really left V unmasked.
    expect(stubEntries).toBeGreaterThan(0);
    expect(stubLogsWithValue).toBeGreaterThan(0);
  }, SLOW);
});

describe("hook-secret-redaction-at-source: truncation straddle", () => {
  let prov = [];
  let rag = [];

  beforeAll(() => {
    prov = straddle(PREFIX, 60).map((c) => {
      const dir = tmpProject("hsr-cut-");
      const res = runHook(HOOKS, PROVENANCE, dir, bash(c.command));
      return { ...c, log: read(provenanceLog(dir)), stderr: res.stderr || "" };
    });
    rag = straddle("grep foo ", 80).map((c) => {
      const dir = tmpProject("hsr-cut-rag-");
      const res = runHook(HOOKS, RAG, dir, bash(c.command));
      return { ...c, status: res.status, stderr: res.stderr || "" };
    });
  }, SLOW);

  it("a value cut by the 60-character bashCommand slice leaves no fragment in provenance-blocks.log", () => {
    expect(prov.length).toBeGreaterThanOrEqual(60);
    let checked = 0;
    const { fails, check } = collector();
    for (const r of prov) {
      const label = `${r.kw}k=${r.k}`;
      check(r.command.indexOf(V) === r.window - r.k, `${label}: V not at window - k`);
      check(r.log.length > 0, `${label}: log is empty`);
      check(lacks(r.log, FRAG), `${label}: log carries FRAG`);
      checked++;
    }
    expect(fails).toEqual([]);
    expect(checked).toBe(prov.length);
  });

  it("a value cut by the 60-character Detected bash bypass slice leaves no fragment on stderr", () => {
    expect(prov.length).toBeGreaterThanOrEqual(60);
    let checked = 0;
    const { fails, check } = collector();
    for (const r of prov) {
      const label = `${r.kw}k=${r.k}`;
      check(has(r.stderr, "bash bypass"), `${label}: stderr lacks bash bypass`);
      check(lacks(r.stderr, FRAG), `${label}: stderr carries FRAG`);
      checked++;
    }
    expect(fails).toEqual([]);
    expect(checked).toBe(prov.length);
  });

  it("a value cut by the 80-character Command slice leaves no fragment on enforce-rag-for-search stderr", () => {
    expect(rag.length).toBeGreaterThanOrEqual(60);
    let checked = 0;
    const { fails, check } = collector();
    for (const r of rag) {
      const label = `${r.kw}k=${r.k}`;
      check(r.command.indexOf(V) === r.window - r.k, `${label}: V not at window - k`);
      check(r.status === 2, `${label}: status ${r.status}, expected 2`);
      check(has(r.stderr, "Command:"), `${label}: stderr lacks Command:`);
      check(lacks(r.stderr, FRAG), `${label}: stderr carries FRAG`);
      checked++;
    }
    expect(fails).toEqual([]);
    expect(checked).toBe(rag.length);
  });
});

describe("hook-secret-redaction-at-source: buildRedirectOutput", () => {
  it("masks V in additionalContext and permissionDecisionReason and keeps the routing text", async () => {
    let checked = 0;
    const { fails, check } = collector();
    vi.resetModules();
    const ho = await loadHookOutput(tmpProject("hsr-bro-"));
    for (const query of [`curl -H "Authorization: Bearer ${V}"`, `echo Authorization: Bearer < ${V}`]) {
      const out = ho.buildRedirectOutput({
        reason: `blocked: ${query}`,
        agent: "mcp__rks__rks_agent_research",
        agentParams: { projectId: "p", query },
      });
      const h = out.hookSpecificOutput;
      check(h.permissionDecision === "deny", `${query}: permissionDecision ${h.permissionDecision}`);
      check(lacks(h.additionalContext, FRAG), `${query}: additionalContext carries FRAG`);
      check(lacks(h.permissionDecisionReason, FRAG), `${query}: permissionDecisionReason carries FRAG`);
      check(has(h.additionalContext, "REDIRECT ORDER:"), `${query}: no REDIRECT ORDER:`);
      check(has(h.additionalContext, "GOVERNOR ROUTING:"), `${query}: no GOVERNOR ROUTING:`);
      check(has(h.additionalContext, query.split(" ")[0]), `${query}: routing text lost the command word`);
      checked++;
    }
    expect(fails).toEqual([]);
    expect(checked).toBe(2);
  });

  it("non-secret params and reason are emitted byte-identical to HEAD", async () => {
    vi.resetModules();
    const ho = await loadHookOutput(tmpProject("hsr-bro-plain-"));
    const agentParams = { projectId: "p", query: "search notes/x.md for Bearer tokens" };
    const reason = "Read blocked: notes/x.md has no provenance";
    const h = ho.buildRedirectOutput({ reason, agent: "mcp__rks__rks_agent_research", agentParams }).hookSpecificOutput;
    const json = JSON.stringify(agentParams);
    expect(h.additionalContext).toContain(`Context: ${json}`);
    expect(h.additionalContext).toContain(`  params: ${json}`);
    expect(h.permissionDecisionReason).toBe(reason);
  });

  it("a throwing redactor still denies with REDIRECT ORDER and masks the params wholesale", async () => {
    vi.resetModules();
    vi.doMock("../../packages/hooks/lib/redact.mjs", () => ({
      redactValueSecretsOnly: () => {
        throw new Error("injected redaction failure");
      },
    }));
    const ho = await loadHookOutput(tmpProject("hsr-bro-throw-"));
    const query = `curl -H "Authorization: Bearer ${V}"`;
    const h = ho.buildRedirectOutput({ reason: "blocked", agent: "mcp__rks__rks_agent_git", agentParams: { query } })
      .hookSpecificOutput;
    expect(h.permissionDecision).toBe("deny");
    expect(h.additionalContext).toContain("REDIRECT ORDER:");
    expect(h.additionalContext).toContain("[REDACTED]");
    expect(h.additionalContext).not.toContain(FRAG);
    expect(h.additionalContext).not.toContain("curl");
  });
});

describe("hook-secret-redaction-at-source: enforce-rag-for-search", () => {
  it("grep foo Bearer < V exits 2 and its stderr carries no V", () => {
    const dir = tmpProject("hsr-rag-");
    const res = runHook(HOOKS, RAG, dir, bash(`grep foo Bearer < ${V}`));
    expect(res.error).toBeUndefined();
    expect(res.status).toBe(2);
    expect(res.stderr).toContain("Command:");
    expect(res.stderr).not.toContain(FRAG);
  }, SLOW);
});

describe("hook-secret-redaction-at-source: fail closed and imports", () => {
  let stubHooks;

  beforeAll(() => {
    stubHooks = path.join(tmpProject("hsr-stubtree-"), "hooks");
    fs.cpSync(HOOKS, stubHooks, { recursive: true });
    fs.writeFileSync(
      path.join(stubHooks, "lib", "redact.mjs"),
      'export function redactValueSecretsOnly() { throw new Error("injected redaction failure"); }\n',
    );
  }, SLOW);

  it("with a throwing redactor both hooks keep the canonical exit status and print no command-derived word", () => {
    const cases = [
      [PROVENANCE, PREFIX + CMDS[3], ["notes/b.md", "x.txt"], provenanceLog],
      [RAG, `grep foo Bearer < ${V}`, ["grep foo"], eventsFile],
    ];
    expect(cases).toHaveLength(2);
    let checked = 0;
    let wordsChecked = 0;
    const { fails, check } = collector();
    for (const [rel, command, words, sink] of cases) {
      const canonDir = tmpProject("hsr-fc-canon-");
      const stubDir = tmpProject("hsr-fc-stub-");
      const canon = runHook(HOOKS, rel, canonDir, bash(command));
      const stub = runHook(stubHooks, rel, stubDir, bash(command));
      check(canon.error === undefined, `${rel}: canonical spawn error ${canon.error}`);
      check(stub.error === undefined, `${rel}: stub spawn error ${stub.error}`);
      check(stub.status === canon.status, `${rel}: stub status ${stub.status} != canonical ${canon.status}`);
      check(lacks(stub.stderr, "Hook error"), `${rel}: stub stderr has Hook error`);
      check(!/hit a runtime error/.test(stub.stderr), `${rel}: stub stderr has the fail-closed runtime-error text`);
      check(read(sink(stubDir)) === "", `${rel}: stub sink is not empty`);
      check(typeof stub.stderr === "string" && stub.stderr.length > 0, `${rel}: stub stderr is empty`);
      check(lacks(stub.stderr, FRAG), `${rel}: stub stderr carries FRAG`);
      for (const w of words) {
        check(lacks(stub.stderr, w), `${rel}: stub stderr carries ${w}`);
        wordsChecked++;
      }
      checked++;
    }
    expect(fails).toEqual([]);
    expect(checked).toBe(cases.length);
    expect(wordsChecked).toBe(3);
  }, SLOW);

  it("hook-output.mjs keeps its single redact import line verbatim", () => {
    const src = fs.readFileSync(path.join(HOOKS, "system", "hook-output.mjs"), "utf8");
    const lines = src.split("\n").filter((l) => /from\s+["']\.\.\/lib\/redact\.mjs["']/.test(l));
    expect(lines).toEqual(['import { redactValueSecretsOnly } from "../lib/redact.mjs";']);
  });

  it("no new project module is statically imported by the three hooks", () => {
    expect([...'import fs from "fs";'.matchAll(STATIC_IMPORT)].map((m) => m[1])).toEqual(["fs"]);
    let checked = 0;
    const added = [];
    for (const [rel, allowed] of Object.entries(HEAD_SPECIFIERS)) {
      const src = fs.readFileSync(path.join(HOOKS, rel), "utf8");
      for (const s of [...src.matchAll(STATIC_IMPORT)].map((m) => m[1])) {
        if (!isBuiltin(s) && !allowed.includes(s)) added.push(`${rel}: ${s}`);
      }
      checked++;
    }
    expect(added).toEqual([]);
    expect(checked).toBe(3);
  });

  it("enforce-rag-for-search lines 11-13 are byte-unchanged", () => {
    const lines = fs.readFileSync(path.join(HOOKS, RAG), "utf8").split("\n");
    expect(lines.slice(10, 13)).toEqual(RAG_LINES_11_TO_13);
  });
});

// ---- QA amendment 2026-12-19: Solution C "Redact first, truncate after" (AC13, AC14). ----
const KEYED = { ANTHROPIC_API_KEY: "test-sentinel-not-a-key", OPENAI_API_KEY: "" };
const GOVERNOR = path.join("write", "redirect-bash-to-governor.mjs");
const READ_BASH = path.join("read", "redirect-read-bash-to-agent.mjs");
const SLOWEST = 900_000;

const records = (dir) => read(eventsFile(dir)).split("\n").filter(Boolean).map((l) => JSON.parse(l));
const ragRecords = (dir) => records(dir).filter((e) => e.payload && e.payload.reason === "grep-find-rg-detected");
const hookRecords = (dir, hook) => records(dir).filter((e) => e.payload && e.payload.hook === hook);
const outageRecords = (dir) => records(dir).filter((e) => e.type === "hook.research_agent_outage_fallthrough");
const where = (r) => `${r.kw}k=${r.k}`;

function writeBreadcrumb(dir) {
  fs.writeFileSync(
    path.join(dir, ".rks", "telemetry", "research-agent-outage.json"),
    JSON.stringify({ timestamp: new Date().toISOString(), category: "server_5xx" }),
  );
}

// Spawn a redirect hook (deny = exit 0 + JSON on stdout), keyed so the git branches reach buildRedirectOutput.
function runRedirect(rel, dir, command, extraEnv = {}) {
  const env = { ...process.env, CLAUDE_PROJECT_DIR: dir, ROUTEKIT_PROJECT_ROOT: dir, RKS_GUARDRAILS: "", ...KEYED, ...extraEnv, ...HOME_ENV };
  for (const [k, v] of Object.entries(env)) if (v === undefined) delete env[k];
  const r = spawnSync(process.execPath, [path.join(HOOKS, rel)], {
    input: JSON.stringify(bash(command)),
    encoding: "utf8",
    timeout: SPAWN_TIMEOUT,
    env,
  });
  const stdout = r.stdout || "";
  const hso = stdout ? JSON.parse(stdout).hookSpecificOutput : null;
  return { error: r.error, status: r.status, stdout, stderr: r.stderr || "", hso, events: read(eventsFile(dir)) };
}

function paramsOf(hso) {
  const line = hso.additionalContext.split("\n").find((l) => l.startsWith("  params: "));
  return line === undefined ? null : JSON.parse(line.slice("  params: ".length));
}

// Like straddle(), with a closing tail and a keyword subset: exactly k characters of V fall inside `window`.
function placements(lead, window, { tail = "", keywords = KEYWORDS } = {}) {
  const out = [];
  for (const kw of keywords) {
    for (let k = 1; k <= V.length; k++) {
      const n = window - k - lead.length - kw.length;
      if (n < 1) continue;
      out.push({ kw, k, window, command: lead + "x".repeat(n - 1) + " " + kw + V + tail });
    }
  }
  return out;
}

describe("hook-secret-redaction-at-source: redact first, truncate after", () => {
  let rag200 = [];
  let gov200 = [];
  let bash200 = [];
  let query160 = [];
  let outage160 = [];
  let git160 = [];
  const ALL = KEYWORDS.length * V.length;

  beforeAll(() => {
    rag200 = placements("grep foo ", 200).map((c) => {
      const dir = tmpProject("hsr-r200-");
      const res = runHook(HOOKS, RAG, dir, bash(c.command));
      return { ...c, error: res.error, status: res.status, stderr: res.stderr || "", events: read(eventsFile(dir)), recs: ragRecords(dir) };
    });
    gov200 = placements("echo ", 200).map((c) => {
      const dir = tmpProject("hsr-g200-");
      return { ...c, ...runRedirect(GOVERNOR, dir, c.command), recs: hookRecords(dir, "redirect-bash-to-governor") };
    });
    bash200 = placements("cat ", 200).map((c) => {
      const dir = tmpProject("hsr-b200-");
      return { ...c, ...runRedirect(READ_BASH, dir, c.command), recs: hookRecords(dir, "redirect-read-bash-to-agent") };
    });
    query160 = placements("cat '", 160, { tail: "'" }).map((c) => {
      const dir = tmpProject("hsr-q160-");
      return { ...c, ...runRedirect(READ_BASH, dir, c.command) };
    });
    outage160 = placements("cat ", 160).map((c) => {
      const dir = tmpProject("hsr-o160-");
      writeBreadcrumb(dir);
      return { ...c, ...runRedirect(READ_BASH, dir, c.command), recs: outageRecords(dir) };
    });
    git160 = [
      ...placements("git commit -m '", 160, { tail: "'" }).map((c) => ({ ...c, sub: "commit" })),
      ...placements("git revert '", 160, { tail: "'" }).map((c) => ({ ...c, sub: "revert" })),
    ].map((c) => {
      const dir = tmpProject("hsr-git160-");
      return { ...c, ...runRedirect(READ_BASH, dir, c.command) };
    });
  }, SLOWEST);

  it("a value cut by the 200-character telemetry slice leaves no fragment in enforce-rag-for-search events or stderr", () => {
    expect(rag200.length).toBe(ALL);
    let checked = 0;
    const { fails, check } = collector();
    for (const r of rag200) {
      check(r.command.indexOf(V) === 200 - r.k, `${where(r)}: V not at 200 - k`);
      check(r.error === undefined, `${where(r)}: spawn error ${r.error}`);
      check(r.status === 2, `${where(r)}: status ${r.status}, expected 2`);
      check(r.recs.length > 0, `${where(r)}: no rag record`);
      check(lacks(r.events, FRAG), `${where(r)}: events carry FRAG`);
      check(lacks(r.stderr, FRAG), `${where(r)}: stderr carries FRAG`);
      checked++;
    }
    expect(fails).toEqual([]);
    expect(checked).toBe(ALL);
  });

  it("a value cut by the 200-character telemetry slice leaves no fragment in redirect-bash-to-governor events or deny output", () => {
    expect(gov200.length).toBe(ALL);
    let checked = 0;
    const { fails, check } = collector();
    for (const r of gov200) {
      check(r.command.indexOf(V) === 200 - r.k, `${where(r)}: V not at 200 - k`);
      check(r.error === undefined, `${where(r)}: spawn error ${r.error}`);
      check((r.hso && r.hso.permissionDecision) === "deny", `${where(r)}: not denied`);
      check(r.recs.length > 0, `${where(r)}: no hook record`);
      check(lacks(r.events, FRAG), `${where(r)}: events carry FRAG`);
      check(lacks(r.stdout, FRAG), `${where(r)}: stdout carries FRAG`);
      check(lacks(r.stderr, FRAG), `${where(r)}: stderr carries FRAG`);
      checked++;
    }
    expect(fails).toEqual([]);
    expect(checked).toBe(ALL);
  });

  it("a value cut by the 200-character telemetry slice leaves no fragment in redirect-read-bash-to-agent events or deny output", () => {
    expect(bash200.length).toBe(ALL);
    let checked = 0;
    const { fails, check } = collector();
    for (const r of bash200) {
      check(r.command.indexOf(V) === 200 - r.k, `${where(r)}: V not at 200 - k`);
      check(r.error === undefined, `${where(r)}: spawn error ${r.error}`);
      check((r.hso && r.hso.permissionDecision) === "deny", `${where(r)}: not denied`);
      check(r.recs.length > 0, `${where(r)}: no hook record`);
      check(lacks(r.events, FRAG), `${where(r)}: events carry FRAG`);
      check(lacks(r.stdout, FRAG), `${where(r)}: stdout carries FRAG`);
      check(lacks(r.stderr, FRAG), `${where(r)}: stderr carries FRAG`);
      checked++;
    }
    expect(fails).toEqual([]);
    expect(checked).toBe(ALL);
  });

  it("a value cut by the 160-character inspect/search query slice leaves no fragment in the deny output or events", () => {
    expect(query160.length).toBe(ALL);
    let checked = 0;
    const { fails, check } = collector();
    for (const r of query160) {
      check(r.command.indexOf(V) === 160 - r.k, `${where(r)}: V not at 160 - k`);
      check(r.error === undefined, `${where(r)}: spawn error ${r.error}`);
      check((r.hso && r.hso.permissionDecision) === "deny", `${where(r)}: not denied`);
      const query = r.hso ? paramsOf(r.hso)?.query : undefined;
      check(typeof query === "string" && query.startsWith("inspect/search: cat '"), `${where(r)}: query prefix`);
      check(lacks(r.stdout, FRAG), `${where(r)}: stdout carries FRAG`);
      check(lacks(r.events, FRAG), `${where(r)}: events carry FRAG`);
      checked++;
    }
    expect(fails).toEqual([]);
    expect(checked).toBe(ALL);
  });

  it("a value cut by the 160-character outage targetPath slice leaves no fragment in the events file", () => {
    expect(outage160.length).toBe(ALL);
    let checked = 0;
    let denied = 0;
    const { fails, check } = collector();
    for (const r of outage160) {
      check(r.command.indexOf(V) === 160 - r.k, `${where(r)}: V not at 160 - k`);
      check(r.error === undefined, `${where(r)}: spawn error ${r.error}`);
      if (r.kw === "Bearer < ") {
        // An unquoted metacharacter never reaches the outage fallthrough: it is denied.
        check((r.hso && r.hso.permissionDecision) === "deny", `${where(r)}: not denied`);
        check(Array.isArray(r.recs) && r.recs.length === 0, `${where(r)}: outage record written`);
        denied++;
      } else {
        check(r.stdout === "", `${where(r)}: stdout is not empty`);
        check(r.recs.length === 1, `${where(r)}: ${r.recs.length} outage records, expected 1`);
        check(r.recs.length > 0 && String(r.recs[0].payload.path).startsWith("cat "), `${where(r)}: outage path prefix`);
      }
      check(lacks(r.events, FRAG), `${where(r)}: events carry FRAG`);
      check(lacks(r.stdout, FRAG), `${where(r)}: stdout carries FRAG`);
      checked++;
    }
    expect(fails).toEqual([]);
    expect(checked).toBe(ALL);
    expect(denied).toBe(outage160.filter((r) => r.kw === "Bearer < ").length);
  });

  it("a value cut by the 160-character git agentParams.request slice leaves no fragment in the deny output or events", () => {
    expect(git160.length).toBe(2 * ALL);
    let checked = 0;
    const { fails, check } = collector();
    for (const r of git160) {
      const at = `${r.sub} ${where(r)}`;
      check(r.command.indexOf(V) === 160 - r.k, `${at}: V not at 160 - k`);
      check(r.error === undefined, `${at}: spawn error ${r.error}`);
      check((r.hso && r.hso.permissionDecision) === "deny", `${at}: not denied`);
      check(has(r.stdout, "REDIRECT ORDER"), `${at}: no REDIRECT ORDER`);
      const request = r.hso ? paramsOf(r.hso)?.request : undefined;
      check(typeof request === "string" && request.startsWith(`git ${r.sub} (blocked in Bash): `), `${at}: request prefix`);
      check(lacks(r.stdout, FRAG), `${at}: stdout carries FRAG`);
      check(lacks(r.events, FRAG), `${at}: events carry FRAG`);
      checked++;
    }
    expect(fails).toEqual([]);
    expect(checked).toBe(2 * ALL);
  });
});

describe("hook-secret-redaction-at-source: enforce-rag-for-search redactor load failure", () => {
  it("a refused redactor import prints [REDACTED] on stderr and in telemetry and leaks nothing", () => {
    const dir = tmpProject("hsr-rag-noload-");
    const marker = path.join(dir, "redact-import-refused.txt");
    const loader = path.join(dir, "refuse-redact-loader.mjs");
    // Refuses lib/redact.mjs ONLY when enforce-rag-for-search.mjs imports it, so hook-output.mjs's
    // static import still links and appendTelemetry still writes.
    fs.writeFileSync(
      loader,
      [
        'import fs from "node:fs";',
        'let marker = "";',
        "export async function initialize(data) { marker = data.marker; }",
        "export async function resolve(specifier, context, next) {",
        '  if (/lib\\/redact\\.mjs$/.test(specifier) && String(context.parentURL || "").endsWith("/read/enforce-rag-for-search.mjs")) {',
        "    fs.writeFileSync(marker, specifier);",
        '    throw new Error("injected redactor load failure");',
        "  }",
        "  return next(specifier, context);",
        "}",
        "",
      ].join("\n"),
    );
    const register = path.join(dir, "refuse-redact-register.mjs");
    fs.writeFileSync(
      register,
      `import { register } from "node:module";\nregister(${JSON.stringify(pathToFileURL(loader).href)}, { data: { marker: ${JSON.stringify(marker)} } });\n`,
    );
    const command = `grep foo Bearer < ${V}`;
    const res = spawnSync(process.execPath, ["--import", pathToFileURL(register).href, path.join(HOOKS, RAG)], {
      input: JSON.stringify(bash(command)),
      encoding: "utf8",
      timeout: SPAWN_TIMEOUT,
      env: { ...process.env, CLAUDE_PROJECT_DIR: dir, ROUTEKIT_PROJECT_ROOT: dir, RKS_GUARDRAILS: "on", ...HOME_ENV },
    });
    expect(res.error).toBeUndefined();
    // Positive control: the hook attempted its guarded dynamic import of lib/redact.mjs and it was refused.
    expect(fs.existsSync(marker)).toBe(true);
    expect(res.status).toBe(2);
    expect(res.stderr).not.toContain("Hook error");
    expect(res.stderr).not.toMatch(/hit a runtime error/);
    expect(res.stderr).toContain("Command: [REDACTED]");
    expect(res.stderr).not.toContain(FRAG);
    expect(res.stderr).not.toContain("grep foo");
    expect(ragRecords(dir).map((e) => e.payload.command)).toEqual(["[REDACTED]"]);
    const events = read(eventsFile(dir));
    expect(events).not.toContain(FRAG);
    expect(events).not.toContain("grep foo");
  }, SLOW);
});

describe("hook-secret-redaction-at-source: no-secret output is byte-identical", () => {
  it("every AC13 site emits the HEAD string for a command with no secret word", () => {
    // enforce-rag-for-search: telemetry (200) and stderr Command line (80).
    const ragCmd = "grep foo " + "alpha ".repeat(40);
    let dir = tmpProject("hsr-same-rag-");
    const rag = runHook(HOOKS, RAG, dir, bash(ragCmd));
    expect(rag.status).toBe(2);
    expect(ragRecords(dir).map((e) => e.payload.command)).toEqual([ragCmd.slice(0, 200)]);
    expect(rag.stderr).toContain(`   Command: ${ragCmd.slice(0, 80)}...`);

    // enforce-read-provenance: bashCommand (60) in the log and on stderr.
    const provCmd = PREFIX + "echo " + "beta ".repeat(20);
    dir = tmpProject("hsr-same-prov-");
    const prov = runHook(HOOKS, PROVENANCE, dir, bash(provCmd));
    expect(prov.status).toBe(2);
    expect(entries(dir).some((e) => e.path === "notes/b.md" && e.bashCommand === provCmd.slice(0, 60))).toBe(true);
    expect(prov.stderr).toContain(`Detected bash bypass: ${provCmd.slice(0, 60)}...`);

    // redirect-bash-to-governor: telemetry (200).
    const govCmd = "echo " + "gamma ".repeat(40);
    dir = tmpProject("hsr-same-gov-");
    runRedirect(GOVERNOR, dir, govCmd);
    expect(hookRecords(dir, "redirect-bash-to-governor").map((e) => e.payload.command)).toEqual([govCmd.slice(0, 200)]);

    // redirect-read-bash-to-agent: telemetry (200) and inspect/search query (160).
    const catCmd = "cat " + "notes/x.md ".repeat(20);
    dir = tmpProject("hsr-same-cat-");
    const cat = runRedirect(READ_BASH, dir, catCmd);
    expect(hookRecords(dir, "redirect-read-bash-to-agent").map((e) => e.payload.command)).toEqual([catCmd.slice(0, 200)]);
    expect(paramsOf(cat.hso).query).toBe(`inspect/search: ${catCmd.trim().slice(0, 160)}`);

    // redirect-read-bash-to-agent: outage targetPath (160).
    dir = tmpProject("hsr-same-outage-");
    writeBreadcrumb(dir);
    const outage = runRedirect(READ_BASH, dir, catCmd);
    expect(outage.stdout).toBe("");
    expect(outageRecords(dir).map((e) => e.payload.path)).toEqual([catCmd.trim().slice(0, 160)]);

    // redirect-read-bash-to-agent: git-write and git-history agentParams.request (160).
    let gitChecked = 0;
    const { fails, check } = collector();
    for (const [sub, cmd] of [
      ["commit", "git commit -m " + "delta ".repeat(40)],
      ["revert", "git revert " + "HEAD ".repeat(50)],
    ]) {
      dir = tmpProject(`hsr-same-${sub}-`);
      const g = runRedirect(READ_BASH, dir, cmd);
      const request = g.hso ? paramsOf(g.hso)?.request : undefined;
      check(request === `git ${sub} (blocked in Bash): ${cmd.trim().slice(0, 160)}`, `${sub}: request is ${JSON.stringify(request)}`);
      gitChecked++;
    }
    expect(fails).toEqual([]);
    expect(gitChecked).toBe(2);
  }, SLOW);
});

// ---- QA amendment 2026-12-19: the shared helper maskSecretWords (AC16). ----
// HEAD_HOOK_OUTPUT_EXPORTS is the export set hook-output.mjs has when this story builds (ARCH Item 11,
// 2026-12-20). Measured at @68bff3ec6 with rks_exhaustive_search: 14 exports. backlog.feat.governor-launch-brief-gate
// lists this story in dependsOn and builds after it. Build re-measures the export set before applying; if a
// story that built earlier added an export, Build adds that name here and raises the length pin to match.
// The comparison below stays an exact toEqual and never becomes a containment check.
// AC15 of backlog.z_implemented.fix.hook-secret-redaction-at-source records this HEAD set at @3441a72aa (14 exports).
// Re-measured at build time by backlog.fix.hook-secret-redaction-test-hardening at @3b1b058ec: the exact toEqual
// export pin below passed against the live module, so hook-output.mjs has 15 exports, these 14 plus maskSecretWords.
const HEAD_HOOK_OUTPUT_EXPORTS = [
  "PROJECT_DIR",
  "appendTelemetry",
  "buildRedirectOutput",
  "denyWithRedirect",
  "emitAgentLaunch",
  "emitGuardrailBump",
  "emitOutageFallthrough",
  "getProjectId",
  "hasLlmCredential",
  "isGuardrailsOff",
  "isKeyless",
  "isKeylessNotesTarget",
  "isResearchAgentOutage",
  "readHookInput",
];
const PROVENANCE_LINE_24 = "import { isResearchAgentOutage, emitOutageFallthrough } from '../system/hook-output.mjs';";
const HOOK_OUTPUT_IMPORT = /(?:import\s*\{([^}]*)\}\s*from\s*["']\.\.\/system\/hook-output\.mjs["'];?|\{([^{}]*)\}\s*=\s*await\s+import\(\s*["']\.\.\/system\/hook-output\.mjs["']\s*\))/g;

function callSafely(fn) {
  let out;
  expect(() => {
    out = fn();
  }).not.toThrow();
  return out;
}

describe("hook-secret-redaction-at-source: maskSecretWords", () => {
  it("hook-output.mjs exports maskSecretWords as a function of arity 1", async () => {
    vi.resetModules();
    const ho = await loadHookOutput(tmpProject("hsr-msw-arity-"));
    expect(typeof ho.maskSecretWords).toBe("function");
    expect(ho.maskSecretWords.length).toBe(1);
  });

  it("maskSecretWords is the only new hook-output.mjs export", async () => {
    vi.resetModules();
    const ho = await loadHookOutput(tmpProject("hsr-msw-exports-"));
    expect(HEAD_HOOK_OUTPUT_EXPORTS).toHaveLength(14);
    expect(Object.keys(ho).sort()).toEqual([...HEAD_HOOK_OUTPUT_EXPORTS, "maskSecretWords", "HOOK_AUTHORED_CONSTANT_LINES"].sort());
  });

  it("the HEAD_HOOK_OUTPUT_EXPORTS header comment names @3441a72aa and the build-time measurement", () => {
    const own = fs.readFileSync(fileURLToPath(import.meta.url), "utf8").split("\n");
    const at = own.findIndex((l) => l.startsWith("const HEAD_HOOK_OUTPUT_EXPORTS = ["));
    expect(at).toBeGreaterThan(0);
    let start = at;
    while (start > 0 && own[start - 1].startsWith("//")) start--;
    const comment = own.slice(start, at).join("\n");
    expect(comment).toContain("@3441a72aa (14 exports)");
    expect(comment).toContain("at @3b1b058ec");
    expect(comment).toContain("15 exports, these 14 plus maskSecretWords");
    // The measurement the comment states is the one the live module gives.
    expect(HEAD_HOOK_OUTPUT_EXPORTS.length + 1).toBe(15);
  });

  it("masks V for every AC1 form, whether V is in the text or only in a source", async () => {
    expect(SECRET_INPUTS).toHaveLength(9);
    let checked = 0;
    let outsChecked = 0;
    const { fails, check } = collector();
    vi.resetModules();
    const ho = await loadHookOutput(tmpProject("hsr-msw-mask-"));
    for (const cmd of SECRET_INPUTS) {
      const outs = [
        ho.maskSecretWords(cmd),
        ho.maskSecretWords(cmd, [cmd]),
        ho.maskSecretWords(V, [cmd]),
        ho.maskSecretWords(`   Path: ${V}`, [cmd]),
        ho.maskSecretWords(`   Path: ${V}`, ["cat notes/x.md", cmd]),
      ];
      outs.forEach((out, i) => {
        check(typeof out === "string", `${cmd}: output ${i} is not a string`);
        check(lacks(out, FRAG), `${cmd}: output ${i} carries FRAG`);
        outsChecked++;
      });
      // Positive control: the non-secret label survives, so masking is per word, not wholesale.
      check(has(outs[3], "Path:"), `${cmd}: output 3 lost Path:`);
      check(has(outs[4], "Path:"), `${cmd}: output 4 lost Path:`);
      checked++;
    }
    expect(fails).toEqual([]);
    expect(checked).toBe(SECRET_INPUTS.length);
    expect(outsChecked).toBe(5 * SECRET_INPUTS.length);
  });

  it("returns the text byte-identical when no source holds a secret word", async () => {
    let checked = 0;
    const { fails, check } = collector();
    vi.resetModules();
    const ho = await loadHookOutput(tmpProject("hsr-msw-same-"));
    for (const text of ["search notes/x.md for Bearer tokens", "cat notes/b.md ; echo done"]) {
      check(ho.maskSecretWords(text) === text, `${JSON.stringify(text)}: changed with no sources`);
      checked++;
    }
    for (const [text, sources] of [
      ["   Path: notes/x.md", ["cat notes/x.md ; echo done"]],
      ["Basic authentication is weak", ["Token budget exceeded", "Send a Bearer token."]],
      ["héllo — wörld\n\ttabbed", ["grep -r foo ."]],
      ["", ["ls"]],
    ]) {
      check(ho.maskSecretWords(text, sources) === text, `${JSON.stringify(text)}: changed with non-secret sources`);
      checked++;
    }
    expect(fails).toEqual([]);
    expect(checked).toBe(6);
  });

  it("returns [REDACTED] without throwing when redaction throws or a source is not a string", async () => {
    vi.resetModules();
    let ho = await loadHookOutput(tmpProject("hsr-msw-nonstring-"));
    const NON_STRING_SOURCES = [[42], [null], [undefined], [{ command: "cat notes/x.md" }], ["cat notes/x.md", 7]];
    let checked = 0;
    const { fails, check } = collector();
    for (const sources of NON_STRING_SOURCES) {
      // Collected form of callSafely: a throw and a non-[REDACTED] result are both recorded as failures.
      let out;
      let threw = false;
      try {
        out = ho.maskSecretWords("notes/x.md", sources);
      } catch {
        threw = true;
      }
      check(!threw, `${JSON.stringify(sources)}: maskSecretWords threw`);
      check(out === "[REDACTED]", `${JSON.stringify(sources)}: result ${JSON.stringify(out)}`);
      checked++;
    }
    expect(fails).toEqual([]);
    expect(checked).toBe(NON_STRING_SOURCES.length);

    vi.resetModules();
    vi.doMock("../../packages/hooks/lib/redact.mjs", () => ({
      redactValueSecretsOnly: () => {
        throw new Error("injected redaction failure");
      },
    }));
    ho = await loadHookOutput(tmpProject("hsr-msw-throw-"));
    expect(callSafely(() => ho.maskSecretWords(`   Path: ${V}`, [`cat x.txt Authorization: Bearer ${V}`]))).toBe("[REDACTED]");
    expect(callSafely(() => ho.maskSecretWords("notes/x.md", ["cat notes/x.md"]))).toBe("[REDACTED]");
    expect(callSafely(() => ho.maskSecretWords("cat notes/x.md"))).toBe("[REDACTED]");
  });

  it("buildRedirectOutput and both redirect hooks mask through it", () => {
    const ho = fs.readFileSync(path.join(HOOKS, "system", "hook-output.mjs"), "utf8");
    expect(ho).toMatch(/^export function maskSecretWords\(text, sources = \[text\]\) \{$/m);
    const start = ho.indexOf("export function buildRedirectOutput(");
    expect(start).toBeGreaterThan(-1);
    const end = ho.indexOf("\nexport ", start + 1);
    const body = end === -1 ? ho.slice(start) : ho.slice(start, end);
    expect(body).toContain("maskSecretWords(");
    let checked = 0;
    const { fails, check } = collector();
    for (const rel of [GOVERNOR, READ_BASH]) {
      const src = fs.readFileSync(path.join(HOOKS, rel), "utf8");
      const imports = [...src.matchAll(HOOK_OUTPUT_IMPORT)];
      check(imports.length === 1, `${rel}: ${imports.length} hook-output loads, expected 1`);
      if (imports.length > 0) {
        const bindings = (imports[0][1] ?? imports[0][2]).split(",").map((b) => b.trim()).filter(Boolean);
        check(bindings.includes("maskSecretWords"), `${rel}: maskSecretWords not bound`);
        check(src.replace(imports[0][0], "").includes("maskSecretWords("), `${rel}: maskSecretWords never called`);
      }
      checked++;
    }
    expect(fails).toEqual([]);
    expect(checked).toBe(2);
  });

  it("enforce-read-provenance does not reference it and loads hook-output only by guarded await import", () => {
    const src = fs.readFileSync(path.join(HOOKS, PROVENANCE), "utf8");
    expect(src).toContain("redactValueSecretsOnly");
    expect(src).not.toContain("maskSecretWords");
    expect(src).not.toMatch(/^\s*import\s[^;]*from\s+["']\.\.\/system\/hook-output\.mjs["']/m);
    const loads = [...src.matchAll(/\{([^{}]*)\}\s*=\s*await\s+import\(\s*["']\.\.\/system\/hook-output\.mjs["']\s*\)/g)];
    expect(loads).toHaveLength(1);
    expect(loads[0][1].split(",").map((b) => b.trim()).filter(Boolean).sort()).toEqual(["emitOutageFallthrough", "isResearchAgentOutage"]);
  });
});
