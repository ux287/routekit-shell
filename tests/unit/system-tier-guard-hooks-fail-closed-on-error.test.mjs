/**
 * backlog.fix.system-tier-guard-hooks-fail-closed-on-error
 *
 * block-concurrent-vitest, block-vitest-background and block-plan-mode deny on every error path:
 * exit 2, empty stdout, fixed stderr (no thrown text, no stdin content), in every copy.
 * Every spawnSync carries a timeout; every it() carries an explicit vitest timeout.
 * No assertion sits only inside a loop: each test collects observations in its loops and asserts
 * once after them, including the expected iteration count.
 * Every spawned node process gets HOME, USERPROFILE and XDG_CONFIG_HOME under os.tmpdir(),
 * applied after any process.env spread.
 */
import { describe, it, expect, afterAll } from "vitest";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isBuiltin } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const SPAWN_TIMEOUT = 15_000;
const SYNC_TIMEOUT = 60_000;
const IT_TIMEOUT = 180_000;
// Off-rail sessions relocate tiers to .routekit/hooks.bak and sync-hooks skips regen: deployed copy checked only on-rail.
const offRail = fs.existsSync(path.join(REPO, ".routekit", "hooks.bak"));

const HOOKS = ["block-concurrent-vitest", "block-vitest-background", "block-plan-mode"];
const VITEST_HOOKS = ["block-concurrent-vitest", "block-vitest-background"];
const CANON = path.join(REPO, "packages", "hooks");
const COPY_ROOTS = [
  CANON,
  path.join(REPO, "templates", "generic", ".routekit", "hooks"),
  ...(offRail ? [] : [path.join(REPO, ".routekit", "hooks")]),
];
const copies = (names = HOOKS) =>
  COPY_ROOTS.flatMap((root) => names.map((name) => ({ name, root, file: path.join(root, "system", `${name}.mjs`) })));

const SESSION_MARKER = "SYSTIER-SESSION-MARKER";
const IN_SET = {
  "block-concurrent-vitest": { session_id: SESSION_MARKER, tool_name: "Bash", tool_input: { command: "npx vitest run" } },
  "block-vitest-background": { session_id: SESSION_MARKER, tool_name: "Bash", tool_input: { command: "npx vitest run", run_in_background: true } },
  "block-plan-mode": { session_id: SESSION_MARKER, tool_name: "EnterPlanMode", tool_input: {} },
};
const BASH_LS = { session_id: SESSION_MARKER, tool_name: "Bash", tool_input: { command: "ls" } };
const EDIT = { session_id: SESSION_MARKER, tool_name: "Edit", tool_input: { file_path: "x" } };
const READ = { session_id: SESSION_MARKER, tool_name: "Read", tool_input: { file_path: "x" } };
const PLAN_REDIRECT =
  "Plan mode is not used in rks projects.\n" +
  "Use one of the following instead:\n" +
  "  /research — to investigate a question or design a solution\n" +
  "  /pipeline — to build new functionality end-to-end\n";
const BACKGROUND_REASON =
  "BLOCKED: vitest run must be called synchronously. Use a single foreground call with a timeout. See CLAUDE.md § Test Execution.";
const THROWN_TEXT = [
  /Unexpected token/, /Unexpected end of JSON/, /is not valid JSON/, /Cannot read propert/, /Cannot destructure/,
  /is not a function/, /is not iterable/, /ERR_MODULE_NOT_FOUND/, /Cannot find module/, /does not provide an export/, /ENOENT/,
];
const DISABLE = /disable|hooks\.bak|guardrails[ _-]?off|RKS_GUARDRAILS/i;

const tmpDirs = [];
afterAll(() => {
  for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true });
});
function mkTemp(prefix) {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(d);
  return d;
}

// Temp HOME for every spawn, applied after any process.env spread.
const TEMP_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "systier-home-"));
tmpDirs.push(TEMP_HOME);
const HOME_ENV = { HOME: TEMP_HOME, USERPROFILE: TEMP_HOME, XDG_CONFIG_HOME: path.join(TEMP_HOME, ".config") };

/** A directory holding a stub pgrep with a chosen exit status and stdout. */
function pgrepDir(status, out = "") {
  const dir = mkTemp("systier-pgrep-");
  const f = path.join(dir, "pgrep");
  fs.writeFileSync(f, `#!/bin/sh\n${out ? `printf '%s\\n' '${out}'\n` : ""}exit ${status}\n`);
  fs.chmodSync(f, 0o755);
  return dir;
}
let noMatchDir = null;
function pathFor(pgrep) {
  if (pgrep === "missing") return mkTemp("systier-emptypath-");
  if (pgrep === "nomatch") return `${(noMatchDir ??= pgrepDir(1))}${path.delimiter}${process.env.PATH ?? ""}`;
  return `${pgrep}${path.delimiter}${process.env.PATH ?? ""}`;
}

function hookEnv(root, pgrep, extra) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (k === "RKS_MOCK_VITEST_RUNNING" || k === "CLAUDE_PROJECT_DIR" || k === "NODE_OPTIONS") continue;
    env[k] = v;
  }
  return { ...env, ...extra, CLAUDE_PROJECT_DIR: root, PATH: pathFor(pgrep), ...HOME_ENV };
}

function run(file, stdin, { root = mkTemp("systier-root-"), pgrep = "nomatch", preload = null, env = {} } = {}) {
  const args = preload ? ["--import", pathToFileURL(preload).href, file] : [file];
  const r = spawnSync(process.execPath, args, {
    input: typeof stdin === "string" ? stdin : JSON.stringify(stdin),
    encoding: "utf8",
    cwd: root,
    env: hookEnv(root, pgrep, env),
    timeout: SPAWN_TIMEOUT,
  });
  if (r.error) throw r.error;
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

/** Deny-path observations, compared after the loop against DENY. */
function denyFacts(r, name, forbidden = []) {
  return {
    status: r.status,
    stdout: r.stdout,
    namesHook: r.stderr.includes(name),
    failClosed: /fail-closed/i.test(r.stderr),
    disableHint: DISABLE.test(r.stderr),
    stackFrame: /\n\s+at\s/.test(r.stderr),
    thrownText: THROWN_TEXT.filter((re) => re.test(r.stderr)).map(String),
    leaked: forbidden.filter((s) => r.stderr.includes(s)),
  };
}
const DENY = { status: 2, stdout: "", namesHook: true, failClosed: true, disableHint: false, stackFrame: false, thrownText: [], leaked: [] };

/** In-set control in the same root: no fail-closed refusal, and a stderr different from the error run. */
function controlFacts(file, name, root, errStderr) {
  const ok = run(file, IN_SET[name], { root });
  return { failClosed: /fail-closed/i.test(ok.stderr), sameAsError: ok.stderr === errStderr };
}
const CONTROL = { failClosed: false, sameAsError: false };

/** --import preload: JSON.parse returns a throwing Proxy for the marked stdin payload only. */
function writePreload() {
  const f = path.join(mkTemp("systier-preload-"), "inject.mjs");
  fs.writeFileSync(f, [
    'import fs from "node:fs";',
    "const mode = process.env.SYSTIER_MODE;",
    'const message = process.env.SYSTIER_MESSAGE ?? "";',
    "const reached = process.env.SYSTIER_REACHED;",
    "const parsed = process.env.SYSTIER_PARSED;",
    'const allowed = new Set((process.env.SYSTIER_ALLOWED ?? "").split(",").filter(Boolean));',
    "const realParse = JSON.parse;",
    "JSON.parse = function (text, reviver) {",
    "  const value = realParse.call(JSON, text, reviver);",
    `  if (!value || typeof value !== "object" || Array.isArray(value) || value.session_id !== ${JSON.stringify(SESSION_MARKER)}) return value;`,
    '  fs.writeFileSync(parsed, "1");',
    '  if (mode !== "throw") return value;',
    "  return new Proxy(value, {",
    "    get(target, key, receiver) {",
    '      if (typeof key === "string" && !allowed.has(key)) {',
    '        fs.writeFileSync(reached, "1");',
    "        throw new Error(message);",
    "      }",
    "      return Reflect.get(target, key, receiver);",
    "    },",
    "  });",
    "};",
    "",
  ].join("\n"));
  return f;
}
const allowedKeys = (name) => (name === "block-plan-mode" ? "" : "tool_input");
function inject(preload, file, payload, { root, mode, message, allowed, pgrep = "nomatch" }) {
  const flags = mkTemp("systier-flags-");
  const reached = path.join(flags, "reached");
  const parsed = path.join(flags, "parsed");
  const r = run(file, payload, {
    root, pgrep, preload,
    env: { SYSTIER_MODE: mode, SYSTIER_MESSAGE: message, SYSTIER_REACHED: reached, SYSTIER_PARSED: parsed, SYSTIER_ALLOWED: allowed },
  });
  return { ...r, reached: fs.existsSync(reached), parsed: fs.existsSync(parsed) };
}

/** Static import / export-from specifiers, single- and multi-line. */
function staticSpecifiers(src) {
  const re = /^\s*(?:import|export)\s+(?:[^'"();]*?\s*from\s*)?["']([^"']+)["']/gm;
  return [...src.matchAll(re)].map((m) => m[1]);
}

describe("system-tier guards fail closed", () => {
  it("empty stdin exits 2 with empty stdout and a fixed fail-closed stderr, every guard and copy", () => {
    const seen = [];
    for (const c of copies()) {
      const root = mkTemp("systier-root-");
      const r = run(c.file, "", { root });
      seen.push({ file: c.file, deny: denyFacts(r, c.name), control: controlFacts(c.file, c.name, root, r.stderr) });
    }
    expect(seen).toHaveLength(offRail ? 6 : 9);
    expect(seen).toEqual(copies().map((c) => ({ file: c.file, deny: DENY, control: CONTROL })));
  }, IT_TIMEOUT);

  it("non-JSON stdin exits 2, and the stderr is the same for two inputs and carries neither", () => {
    const seen = [];
    for (const c of copies()) {
      const root = mkTemp("systier-root-");
      const a = run(c.file, "{not json SYSTIER-STDIN-MARKER-A", { root });
      const b = run(c.file, "{not json SYSTIER-STDIN-MARKER-B", { root });
      const forbidden = ["SYSTIER-STDIN-MARKER", "not json"];
      seen.push({
        file: c.file,
        deny: [denyFacts(a, c.name, forbidden), denyFacts(b, c.name, forbidden)],
        sameStderr: a.stderr === b.stderr,
        control: controlFacts(c.file, c.name, root, a.stderr),
      });
    }
    expect(seen).toHaveLength(offRail ? 6 : 9);
    expect(seen).toEqual(copies().map((c) => ({ file: c.file, deny: [DENY, DENY], sameStderr: true, control: CONTROL })));
  }, IT_TIMEOUT);

  it("a JSON value that is not an object exits 2 with empty stdout and a fixed stderr", () => {
    const seen = [];
    for (const c of copies()) {
      const root = mkTemp("systier-root-");
      const inputs = ["null", "42", JSON.stringify("SYSTIER-STRING-MARKER"), "true", "[]", JSON.stringify([IN_SET[c.name]])];
      const results = inputs.map((input) => run(c.file, input, { root }));
      seen.push({
        file: c.file,
        deny: results.map((r) => denyFacts(r, c.name, ["SYSTIER-STRING-MARKER", SESSION_MARKER])),
        control: controlFacts(c.file, c.name, root, results[results.length - 1].stderr),
      });
    }
    expect(seen).toHaveLength(offRail ? 6 : 9);
    expect(seen).toEqual(copies().map((c) => ({ file: c.file, deny: Array(6).fill(DENY), control: CONTROL })));
  }, IT_TIMEOUT);

  it("a throw injected after the parse exits 2 with a fixed stderr, and the pass-through control keeps the hook's own decision", () => {
    const preload = writePreload();
    const cases = [
      ...copies().map((c) => ({ ...c, payload: IN_SET[c.name] })),
      ...copies(["block-plan-mode"]).map((c) => ({ ...c, payload: READ })),
    ];
    const seen = [];
    for (const c of cases) {
      const root = mkTemp("systier-root-");
      const allowed = allowedKeys(c.name);
      const msgA = `SYSTIER-THROW-A-${process.pid}`;
      const msgB = `SYSTIER-THROW-B-${Date.now()}`;
      const a = inject(preload, c.file, c.payload, { root, mode: "throw", message: msgA, allowed });
      const b = inject(preload, c.file, c.payload, { root, mode: "throw", message: msgB, allowed });
      const plain = run(c.file, c.payload, { root });
      const pass = inject(preload, c.file, c.payload, { root, mode: "pass", message: msgA, allowed });
      seen.push({
        file: c.file,
        tool: c.payload.tool_name,
        deny: [a, b].map((r) => ({ ...denyFacts(r, c.name, [msgA, msgB, SESSION_MARKER]), reached: r.reached })),
        sameStderr: a.stderr === b.stderr,
        pass: {
          parsed: pass.parsed,
          reached: pass.reached,
          sameStatus: pass.status === plain.status,
          sameStdoutEmptiness: (pass.stdout === "") === (plain.stdout === ""),
          failClosed: /fail-closed/i.test(pass.stderr),
          sameAsInjected: pass.stderr === a.stderr,
        },
      });
    }
    const injectedDeny = { ...DENY, reached: true };
    const passOk = { parsed: true, reached: false, sameStatus: true, sameStdoutEmptiness: true, failClosed: false, sameAsInjected: false };
    expect(seen).toHaveLength(offRail ? 8 : 12);
    expect(seen).toEqual(cases.map((c) => ({ file: c.file, tool: c.payload.tool_name, deny: [injectedDeny, injectedDeny], sameStderr: true, pass: passOk })));
  }, IT_TIMEOUT);

  it("with the injected throw armed, a Bash command without vitest run still exits 0 with no stdout", () => {
    const preload = writePreload();
    const seen = [];
    const expected = [];
    for (const c of copies(VITEST_HOOKS)) {
      const pgreps = c.name === "block-concurrent-vitest" ? ["nomatch", "missing"] : ["nomatch"];
      for (const pgrep of pgreps) {
        for (const payload of [BASH_LS, EDIT]) {
          const r = inject(preload, c.file, payload, { mode: "throw", message: "SYSTIER-ARMED", allowed: "tool_input", pgrep });
          const id = `${c.file} ${payload.tool_name} ${pgrep}`;
          seen.push({ id, status: r.status, stdout: r.stdout, parsed: r.parsed });
          expected.push({ id, status: 0, stdout: "", parsed: true });
        }
      }
    }
    expect(seen).toHaveLength(offRail ? 12 : 18);
    expect(seen).toEqual(expected);
  }, IT_TIMEOUT);

  it("a call outside the hook's protection exits 0 with no stdout, and block-plan-mode keeps its redirect", () => {
    const seen = [];
    const expected = [];
    for (const c of copies(VITEST_HOOKS)) {
      const pgreps = c.name === "block-concurrent-vitest" ? ["nomatch", "missing"] : ["nomatch"];
      for (const pgrep of pgreps) {
        for (const payload of [BASH_LS, EDIT]) {
          const r = run(c.file, payload, { pgrep });
          const id = `${c.file} ${payload.tool_name} ${pgrep}`;
          seen.push({ id, status: r.status, stdout: r.stdout });
          expected.push({ id, status: 0, stdout: "" });
        }
      }
    }
    const plans = [];
    for (const c of copies(["block-plan-mode"])) {
      const read = run(c.file, { tool_name: "Read" });
      const plan = run(c.file, { tool_name: "EnterPlanMode" });
      plans.push({
        file: c.file,
        read: { status: read.status, stdout: read.stdout, stderr: read.stderr },
        plan: { status: plan.status, stdout: plan.stdout, stderr: plan.stderr, failClosed: /fail-closed/i.test(plan.stderr) },
      });
    }
    expect(seen).toHaveLength(offRail ? 12 : 18);
    expect(seen).toEqual(expected);
    expect(plans).toHaveLength(offRail ? 2 : 3);
    expect(plans).toEqual(copies(["block-plan-mode"]).map((c) => ({
      file: c.file,
      read: { status: 0, stdout: "", stderr: "" },
      plan: { status: 2, stdout: "", stderr: PLAN_REDIRECT, failClosed: false },
    })));
  }, IT_TIMEOUT);
});

describe("vitest hooks lib load", () => {
  it("an absent, export-less or throwing cursor-tool-name.mjs denies a vitest run and allows any other command", () => {
    const seen = [];
    const expected = [];
    for (const root of COPY_ROOTS) {
      for (const name of VITEST_HOOKS) {
        for (const variant of ["absent", "no-export", "throws"]) {
          const tree = mkTemp("systier-tree-");
          fs.mkdirSync(path.join(tree, "system"), { recursive: true });
          fs.copyFileSync(path.join(root, "system", `${name}.mjs`), path.join(tree, "system", `${name}.mjs`));
          fs.cpSync(path.join(root, "lib"), path.join(tree, "lib"), { recursive: true });
          const lib = path.join(tree, "lib", "cursor-tool-name.mjs");
          if (variant === "absent") fs.rmSync(lib, { force: true });
          if (variant === "no-export") fs.writeFileSync(lib, "export const unrelated = 1;\n");
          if (variant === "throws") fs.writeFileSync(lib, 'throw new Error("SYSTIER-LIB-MARKER");\n');
          const file = path.join(tree, "system", `${name}.mjs`);
          const denied = run(file, IN_SET[name]);
          const other = run(file, BASH_LS);
          const id = `${root} ${name} ${variant}`;
          seen.push({
            id,
            deny: denyFacts(denied, name, [tree, "lib/cursor-tool-name", "cursor-tool-name.mjs", "SYSTIER-LIB-MARKER", SESSION_MARKER]),
            namesModule: denied.stderr.includes("cursor-tool-name"),
            other: { status: other.status, stdout: other.stdout },
          });
          expected.push({ id, deny: DENY, namesModule: true, other: { status: 0, stdout: "" } });
        }
      }
    }
    expect(seen).toHaveLength(offRail ? 12 : 18);
    expect(seen).toEqual(expected);
  }, IT_TIMEOUT);
});

describe("block-concurrent-vitest pgrep probe", () => {
  it("a pgrep that cannot run or exits other than 0 or 1 denies, and exit 1 and exit 0 keep today's decisions", () => {
    const seen = [];
    for (const c of copies(["block-concurrent-vitest"])) {
      const missing = run(c.file, IN_SET[c.name], { pgrep: "missing" });
      const odd = run(c.file, IN_SET[c.name], { pgrep: pgrepDir(3, "SYSTIER-PGREP-OUT") });
      const ls = run(c.file, BASH_LS, { pgrep: "missing" });
      const none = run(c.file, IN_SET[c.name], { pgrep: pgrepDir(1) });
      const running = run(c.file, IN_SET[c.name], { pgrep: pgrepDir(0, String(process.pid)) });
      const out = JSON.parse(running.stdout || "{}").hookSpecificOutput ?? {};
      seen.push({
        file: c.file,
        missing: { ...denyFacts(missing, c.name, [`${path.sep}pgrep`, "spawnSync", SESSION_MARKER]), namesPgrep: missing.stderr.includes("pgrep") },
        odd: { ...denyFacts(odd, c.name, [`${path.sep}pgrep`, "spawnSync", "SYSTIER-PGREP-OUT", SESSION_MARKER]), namesPgrep: odd.stderr.includes("pgrep") },
        ls: { status: ls.status, stdout: ls.stdout },
        none: { status: none.status, stdout: none.stdout },
        running: { status: running.status, event: out.hookEventName ?? null, decision: out.permissionDecision ?? null },
      });
    }
    expect(seen).toHaveLength(offRail ? 2 : 3);
    expect(seen).toEqual(copies(["block-concurrent-vitest"]).map((c) => ({
      file: c.file,
      missing: { ...DENY, namesPgrep: true },
      odd: { ...DENY, namesPgrep: true },
      ls: { status: 0, stdout: "" },
      none: { status: 0, stdout: "" },
      running: { status: 0, event: "PreToolUse", decision: "deny" },
    })));
  }, IT_TIMEOUT);
});

describe("block-vitest-background decisions", () => {
  it("a background vitest run is still denied with the JSON deny and a foreground run is allowed", () => {
    const seen = [];
    for (const c of copies(["block-vitest-background"])) {
      const bg = run(c.file, IN_SET[c.name]);
      const out = JSON.parse(bg.stdout || "{}").hookSpecificOutput ?? {};
      const fg = run(c.file, { tool_name: "Bash", tool_input: { command: "npx vitest run" } });
      seen.push({
        file: c.file,
        bg: { status: bg.status, decision: out.permissionDecision ?? null, reason: out.permissionDecisionReason ?? null },
        fg: { status: fg.status, stdout: fg.stdout },
      });
    }
    expect(seen).toHaveLength(offRail ? 2 : 3);
    expect(seen).toEqual(copies(["block-vitest-background"]).map((c) => ({
      file: c.file,
      bg: { status: 0, decision: "deny", reason: BACKGROUND_REASON },
      fg: { status: 0, stdout: "" },
    })));
  }, IT_TIMEOUT);
});

describe("system-tier guard source and copies", () => {
  it("every static import is a Node builtin, no appendFileSync(, and the vitest hooks still call normalizeToolName(hookData.tool_name)", () => {
    const single = 'import { normalizeToolName } from "../lib/cursor-tool-name.mjs";';
    const multi = 'import {\n  normalizeToolName,\n} from "../lib/cursor-tool-name.mjs";';
    expect(staticSpecifiers(single)).toEqual(["../lib/cursor-tool-name.mjs"]);
    expect(staticSpecifiers(multi)).toEqual(["../lib/cursor-tool-name.mjs"]);
    expect(isBuiltin("../lib/cursor-tool-name.mjs")).toBe(false);
    expect("fs.appendFileSync(p, line);".includes("appendFileSync(")).toBe(true);
    const seen = [];
    for (const c of copies()) {
      const src = fs.readFileSync(c.file, "utf8");
      seen.push({
        file: c.file,
        nonBuiltin: staticSpecifiers(src).filter((spec) => !isBuiltin(spec)),
        appendFileSync: src.includes("appendFileSync("),
        callsNormalize: VITEST_HOOKS.includes(c.name) ? src.includes("normalizeToolName(hookData.tool_name)") : null,
      });
    }
    expect(seen).toHaveLength(offRail ? 6 : 9);
    expect(seen).toEqual(copies().map((c) => ({
      file: c.file,
      nonBuiltin: [],
      appendFileSync: false,
      callsNormalize: VITEST_HOOKS.includes(c.name) ? true : null,
    })));
  }, IT_TIMEOUT);

  it("template and deployed copies are byte-identical to canonical, and sync-hooks --check is clean", () => {
    const seen = [];
    for (const c of copies()) {
      if (c.root === CANON) continue;
      const canon = fs.readFileSync(path.join(CANON, "system", `${c.name}.mjs`));
      seen.push({ file: c.file, identical: fs.readFileSync(c.file).equals(canon) });
    }
    expect(seen).toHaveLength(offRail ? 3 : 6);
    expect(seen).toEqual(copies().filter((c) => c.root !== CANON).map((c) => ({ file: c.file, identical: true })));
    let sync = { status: "skipped (off-rail)", output: "" };
    if (!offRail) {
      const r = spawnSync(process.execPath, [path.join(REPO, "scripts", "sync-hooks.mjs"), "--check"], {
        cwd: REPO,
        encoding: "utf8",
        env: { ...process.env, ...HOME_ENV },
        timeout: SYNC_TIMEOUT,
      });
      if (r.error) throw r.error;
      sync = { status: r.status, output: `${r.stdout}\n${r.stderr}` };
    }
    expect(sync.status, sync.output).toBe(offRail ? "skipped (off-rail)" : 0);
  }, IT_TIMEOUT);
});
