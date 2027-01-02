/**
 * backlog.fix.read-tier-guard-hooks-fail-closed-on-runtime-error
 *
 * Every read-tier PreToolUse guard, in every copy, denies (exit 2, empty stdout, fixed stderr that names
 * the hook and carries no thrown text and no stdin content) on empty stdin, non-JSON stdin, a JSON value
 * that is not an object, and a throw injected after the payload parse. Every deny row has a control with
 * real input. Fixtures are a best reading of the hooks: Build may adjust a payload or root setup so the
 * injected throw is reached, never an assertion.
 */
import { describe, it, expect, afterAll } from "vitest";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
// An off-rail session relocates .routekit/hooks tiers into .routekit/hooks.bak; only then is the deployed copy skipped.
const OFF_RAIL = fs.existsSync(path.join(REPO_ROOT, ".routekit", "hooks.bak"));
const CANONICAL = path.join("packages", "hooks");
const COPIES = [CANONICAL, path.join("templates", "generic", ".routekit", "hooks")].concat(
  OFF_RAIL ? [] : [path.join(".routekit", "hooks")],
);
const SPAWN_TIMEOUT_MS = 15_000;
const SESSION = "rtg-inject-session";

const tmpDirs = [];
afterAll(() => {
  for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true });
});
function mkTemp(prefix) {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(d);
  return d;
}
function makeRoot() {
  const root = mkTemp("rtg-root-");
  fs.mkdirSync(path.join(root, "src"), { recursive: true });
  fs.writeFileSync(path.join(root, "src", "existing.txt"), "present\n");
  return root;
}
const call = (tool_name, tool_input) => ({ hook_event_name: "PreToolUse", tool_name, tool_input, session_id: SESSION });

// [hook basename, well-formed payload for a tool the hook's registered matcher names, no governor token]
const GUARDS = [
  ["check-dependency-security", () => call("Bash", { command: "echo rtg-control" })],
  ["enforce-architecture", (root) => call("Write", { file_path: path.join(root, "src", "new.mjs"), content: "x\n" })],
  ["enforce-dendron-note-creation", (root) => call("Write", { file_path: path.join(root, "src", "new.md"), content: "x\n" })],
  ["enforce-orchestration", (root) => call("Read", { file_path: path.join(root, "src", "existing.txt") })],
  ["enforce-rag-discovery", (root) => call("Glob", { pattern: "**/*.txt", path: root })],
  ["enforce-rag-for-search", () => call("Bash", { command: "echo rtg-control" })],
  ["enforce-read-provenance", () => call("Bash", { command: "echo rtg-control" })],
  ["redirect-glob-to-agent", (root) => call("Glob", { pattern: "**/*.txt", path: root })],
  ["redirect-grep-to-agent", (root) => call("Grep", { pattern: "present", path: root })],
  ["redirect-rag-tools-to-agent", () => call("mcp__rks__rks_rag_query", { query: "where" })],
  ["redirect-read-bash-to-agent", () => call("Bash", { command: "ls" })],
  ["redirect-read-to-agent", (root) => call("Read", { file_path: path.join(root, "src", "missing.txt") })],
  ["redirect-task-explore-to-agent", () => call("Task", { subagent_type: "general-purpose", description: "x", prompt: "x" })],
  ["redirect-webfetch-to-governor", () => call("WebFetch", { url: "https://example.com/", prompt: "x" })],
  ["redirect-websearch-to-agent", () => call("WebSearch", { query: "x" })],
];
const OFF_SET = call("TodoWrite", { todos: [] });
const hookFile = (copy, name) => path.join(REPO_ROOT, copy, "read", `${name}.mjs`);

function run(file, root, input, { preload, env = {} } = {}) {
  const args = preload ? ["--import", pathToFileURL(preload).href, file] : [file];
  const r = spawnSync(process.execPath, args, {
    input: typeof input === "string" ? input : JSON.stringify(input),
    encoding: "utf8",
    env: { PATH: process.env.PATH ?? "", HOME: root, CLAUDE_PROJECT_DIR: root, ...env },
    timeout: SPAWN_TIMEOUT_MS,
  });
  return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "", error: r.error };
}

const PRELOADS = mkTemp("rtg-preload-");
const INJECT = path.join(PRELOADS, "inject-after-parse.mjs");
fs.writeFileSync(
  INJECT,
  [
    'import fs from "node:fs";',
    "const realExit = process.exit;",
    "process.exit = function (code) {",
    '  if (code === 2 && process.env.RTG_EXIT_FILE) fs.writeFileSync(process.env.RTG_EXIT_FILE, String(new Error("rtg-exit").stack));',
    "  return realExit.call(process, code);",
    "};",
    "const parse = JSON.parse;",
    "JSON.parse = function (text, reviver) {",
    "  const value = parse.call(JSON, text, reviver);",
    `  if (!value || typeof value !== "object" || Array.isArray(value) || value.session_id !== ${JSON.stringify(SESSION)}) return value;`,
    '  fs.writeFileSync(process.env.RTG_PARSED_FILE, "parsed");',
    '  if (process.env.RTG_INJECT_MODE !== "throw") return value;',
    "  return new Proxy(value, {",
    "    get(target, prop, receiver) {",
    '      if (typeof prop !== "string" || prop === "tool_name" || prop === "then") return Reflect.get(target, prop, receiver);',
    "      fs.writeFileSync(process.env.RTG_THREW_FILE, prop);",
    "      throw new Error(process.env.RTG_INJECT_MESSAGE);",
    "    },",
    "  });",
    "};",
    "",
  ].join("\n"),
);
const LSTAT = path.join(PRELOADS, "lstat-fails.mjs");
fs.writeFileSync(
  LSTAT,
  [
    'import fs from "node:fs";',
    'import { syncBuiltinESMExports } from "node:module";',
    "const real = fs.lstatSync;",
    "fs.lstatSync = function (p, ...rest) {",
    "  if (String(p) === process.env.RTG_LSTAT_TARGET) {",
    "    fs.writeFileSync(process.env.RTG_THREW_FILE, process.env.RTG_LSTAT_CODE);",
    '    const e = new Error(process.env.RTG_LSTAT_CODE + ": " + process.env.RTG_INJECT_MESSAGE);',
    "    e.code = process.env.RTG_LSTAT_CODE;",
    "    throw e;",
    "  }",
    "  return real.call(this, p, ...rest);",
    "};",
    "syncBuiltinESMExports();",
    "",
  ].join("\n"),
);

const FAIL_CLOSED = /fail-closed/i;
const DISABLE = /disable|hooks\.bak|guardrails[ _-]?off|RKS_GUARDRAILS/i;
const STACK = /^\s+at\s/m;
const THROWN = /Unexpected token|Unexpected end of JSON|is not valid JSON|Cannot read propert|Cannot destructure|is not a function|is not iterable/i;

function denyProblems(label, name, r, forbidden = []) {
  const p = [];
  if (r.error) p.push(`${label}: spawn error ${r.error.code}`);
  if (r.status !== 2) p.push(`${label}: exit ${r.status}`);
  if (r.stdout !== "") p.push(`${label}: stdout not empty`);
  if (!r.stderr.includes(name)) p.push(`${label}: stderr does not name ${name}`);
  if (!FAIL_CLOSED.test(r.stderr)) p.push(`${label}: stderr does not state the fail-closed refusal`);
  if (DISABLE.test(r.stderr)) p.push(`${label}: stderr carries a disable instruction`);
  if (STACK.test(r.stderr)) p.push(`${label}: stderr carries a stack frame`);
  if (THROWN.test(r.stderr)) p.push(`${label}: stderr carries thrown text`);
  for (const s of forbidden) if (r.stderr.includes(s)) p.push(`${label}: stderr carries ${s}`);
  return p;
}
function controlProblems(label, r, denied) {
  const p = [];
  if (r.error) p.push(`${label} control: spawn error ${r.error.code}`);
  if (FAIL_CLOSED.test(r.stderr)) p.push(`${label} control: real input printed the fail-closed refusal`);
  if (denied && r.stderr === denied.stderr) p.push(`${label} control: same stderr as the error run`);
  return p;
}
function forEachGuard(fn) {
  const problems = [];
  for (const copy of COPIES) for (const [name, payload] of GUARDS) problems.push(...fn(copy, name, payload, `${copy}/read/${name}`));
  return problems;
}

describe("read-tier guards fail closed", () => {
  it("empty stdin exits 2 with empty stdout and a fixed fail-closed stderr, every guard and copy", () => {
    expect(
      forEachGuard((copy, name, payload, label) => {
        const root = makeRoot();
        const denied = run(hookFile(copy, name), root, "");
        const control = run(hookFile(copy, name), root, payload(root));
        return [...denyProblems(`${label} empty`, name, denied), ...controlProblems(`${label} empty`, control, denied)];
      }),
    ).toEqual([]);
  }, 300_000);

  it("non-JSON stdin exits 2, and the stderr is the same for two inputs and carries neither", () => {
    const A = "{not json RTG-STDIN-MARKER-A";
    const B = "{not json RTG-STDIN-MARKER-B";
    expect(
      forEachGuard((copy, name, payload, label) => {
        const root = makeRoot();
        const a = run(hookFile(copy, name), root, A);
        const b = run(hookFile(copy, name), root, B);
        const control = run(hookFile(copy, name), root, payload(root));
        const p = [
          ...denyProblems(`${label} non-JSON A`, name, a, ["RTG-STDIN-MARKER", "not json"]),
          ...denyProblems(`${label} non-JSON B`, name, b, ["RTG-STDIN-MARKER", "not json"]),
        ];
        if (a.stderr !== b.stderr) p.push(`${label} non-JSON: stderr differs between two inputs`);
        return [...p, ...controlProblems(`${label} non-JSON`, control, a)];
      }),
    ).toEqual([]);
  }, 300_000);

  it("a JSON value that is not an object exits 2 with empty stdout and a fixed stderr", () => {
    const VALUES = ["null", "42", JSON.stringify("RTG-STDIN-MARKER-S"), "true", "[]"];
    expect(
      forEachGuard((copy, name, payload, label) => {
        const root = makeRoot();
        const p = [];
        for (const v of [...VALUES, JSON.stringify([payload(root)])]) {
          p.push(...denyProblems(`${label} ${v.slice(0, 24)}`, name, run(hookFile(copy, name), root, v), ["RTG-STDIN-MARKER"]));
        }
        const control = run(hookFile(copy, name), root, payload(root));
        return [...p, ...controlProblems(`${label} non-object`, control, null)];
      }),
    ).toEqual([]);
  }, 600_000);

  it("a throw injected after the parse exits 2 with a fixed stderr, and the pass-through control keeps the hook's own decision", () => {
    expect(
      forEachGuard((copy, name, payload, label) => {
        const root = makeRoot();
        const marks = mkTemp("rtg-mark-");
        const file = hookFile(copy, name);
        const input = payload(root);
        const files = (tag) => ({
          RTG_PARSED_FILE: path.join(marks, `parsed-${tag}`),
          RTG_THREW_FILE: path.join(marks, `threw-${tag}`),
          RTG_EXIT_FILE: path.join(marks, `exit-${tag}`),
        });
        const inject = (tag, message) =>
          run(file, root, input, { preload: INJECT, env: { ...files(tag), RTG_INJECT_MODE: "throw", RTG_INJECT_MESSAGE: message } });
        const a = inject("a", "RTG-INJECTED-MARKER-A");
        const b = inject("b", "RTG-INJECTED-MARKER-B");
        const pass = run(file, root, input, { preload: INJECT, env: { ...files("pass"), RTG_INJECT_MODE: "pass" } });
        const plain = run(file, root, input);
        const p = [
          ...denyProblems(`${label} injected A`, name, a, ["RTG-INJECTED-MARKER"]),
          ...denyProblems(`${label} injected B`, name, b, ["RTG-INJECTED-MARKER"]),
        ];
        for (const tag of ["a", "b"]) if (!fs.existsSync(files(tag).RTG_THREW_FILE)) p.push(`${label}: injected throw ${tag} was never reached`);
        // The deny must come from the hook's own main().catch, not from a helper that swallowed the throw.
        const catchLines = fs.readFileSync(file, "utf8").split("\n").flatMap((l, i) => (l.includes("main().catch(") ? [i + 1] : []));
        if (catchLines.length !== 1) p.push(`${label}: ${catchLines.length} main().catch( lines, expected 1`);
        for (const tag of ["a", "b"]) {
          const exitFile = files(tag).RTG_EXIT_FILE;
          const stack = fs.existsSync(exitFile) ? fs.readFileSync(exitFile, "utf8") : "";
          if (catchLines.length === 1 && !stack.includes(`/read/${name}.mjs:${catchLines[0]}:`)) {
            p.push(`${label}: injected throw ${tag} was not denied through main().catch at line ${catchLines[0]}`);
          }
        }
        if (a.stderr !== b.stderr) p.push(`${label}: stderr differs between two thrown messages`);
        if (!fs.existsSync(files("pass").RTG_PARSED_FILE)) p.push(`${label} control: the payload parse was not observed`);
        if (pass.status !== plain.status || (pass.stdout === "") !== (plain.stdout === "")) {
          p.push(`${label} control: pass-through exit ${pass.status} differs from the plain run ${plain.status}`);
        }
        return [...p, ...controlProblems(`${label} injected`, pass, a)];
      }),
    ).toEqual([]);
  }, 600_000);

  it("a tool outside the hook's set exits 0 with no stdout, every guard and copy", () => {
    expect(
      forEachGuard((copy, name, _payload, label) => {
        const r = run(hookFile(copy, name), makeRoot(), OFF_SET);
        return !r.error && r.status === 0 && r.stdout === "" ? [] : [`${label}: exit ${r.status}, stdout ${JSON.stringify(r.stdout.slice(0, 80))}`];
      }),
    ).toEqual([]);
  }, 300_000);

  it("redirect-rag-tools-to-agent settles the governor-token allow before isGuardrailsOff()", () => {
    const TOKEN_ALLOW = "if (toolInput._governorToken) process.exit(0);";
    const OFF_ALLOW = "if (isGuardrailsOff()) process.exit(0);";
    const isCode = (l) => !/^\s*(\/\/|\/\*|\*|import\b)/.test(l);
    const orderProblems = (label, lines) => {
      const at = (stmt) => lines.flatMap((l, i) => (l.trim() === stmt ? [i] : []));
      const tokens = at(TOKEN_ALLOW);
      const offs = at(OFF_ALLOW);
      const firstOffCall = lines.findIndex((l) => isCode(l) && l.includes("isGuardrailsOff("));
      const q = [];
      if (tokens.length !== 1 || offs.length !== 1) q.push(`${label}: ${tokens.length} token allow statements, ${offs.length} guardrails-off allow statements`);
      else if (tokens[0] > offs[0]) q.push(`${label}: token allow at line index ${tokens[0]}, guardrails-off allow at ${offs[0]}`);
      if (offs.length === 1 && firstOffCall !== offs[0]) q.push(`${label}: first isGuardrailsOff( call at line index ${firstOffCall}, not the guardrails-off allow at ${offs[0]}`);
      return q;
    };
    expect(orderProblems("control", ["  " + OFF_ALLOW, "  " + TOKEN_ALLOW]), "negative control: a reversed order is flagged").toHaveLength(1);
    expect(orderProblems("control", ["  // isGuardrailsOff() named in a comment", "  " + TOKEN_ALLOW, "  " + OFF_ALLOW]), "positive control: a comment is not a call").toEqual([]);
    const p = [];
    for (const copy of COPIES) {
      const file = hookFile(copy, "redirect-rag-tools-to-agent");
      const lines = fs.readFileSync(file, "utf8").split("\n");
      p.push(...orderProblems(copy, lines));
      const root = makeRoot();
      for (const tool of ["mcp__rks__rks_rag_query", "mcp__rks__rks_kg_query"]) {
        const r = run(file, root, call(tool, { query: "x", _governorToken: "rtg-token" }));
        if (r.error || r.status !== 0 || r.stdout !== "") p.push(`${copy} ${tool}: exit ${r.status}`);
      }
    }
    expect(p).toEqual([]);
  }, 60_000);
});

describe("redirect-read-to-agent presence probe", () => {
  it("a lstat failure other than ENOENT denies with a fixed stderr, and ENOENT keeps the nonexistent-path allow", () => {
    const p = [];
    for (const copy of COPIES) {
      const file = hookFile(copy, "redirect-read-to-agent");
      const src = fs.readFileSync(file, "utf8");
      if (!src.includes("lstatSync(absolutePath)")) p.push(`${copy}: no lstatSync(absolutePath) probe`);
      if (src.includes("existsSync(absolutePath)")) p.push(`${copy}: existsSync(absolutePath) still present`);
      const root = makeRoot();
      const marks = mkTemp("rtg-mark-");
      const target = path.join(root, "src", "probe-target.txt");
      const payload = call("Read", { file_path: target });
      const env = (code) => ({ RTG_LSTAT_TARGET: target, RTG_LSTAT_CODE: code, RTG_THREW_FILE: path.join(marks, code), RTG_INJECT_MESSAGE: "RTG-INJECTED-MARKER" });
      const plain = run(file, root, payload);
      if (plain.error || plain.status !== 0 || plain.stdout !== "") p.push(`${copy}: nonexistent-path control exit ${plain.status}`);
      for (const code of ["EIO", "EACCES", "ELOOP"]) {
        const r = run(file, root, payload, { preload: LSTAT, env: env(code) });
        if (!fs.existsSync(path.join(marks, code))) p.push(`${copy} ${code}: probe not reached`);
        p.push(...denyProblems(`${copy} ${code}`, "redirect-read-to-agent", r, [code, target, "probe-target", "RTG-INJECTED-MARKER"]));
      }
      const enoent = run(file, root, payload, { preload: LSTAT, env: env("ENOENT") });
      if (!fs.existsSync(path.join(marks, "ENOENT"))) p.push(`${copy} ENOENT: probe not reached`);
      if (enoent.status !== plain.status || enoent.stdout !== plain.stdout) p.push(`${copy} ENOENT: exit ${enoent.status} differs from the nonexistent-path decision ${plain.status}`);
    }
    expect(p).toEqual([]);
  }, 120_000);
});

describe("read-tier guard source and copies", () => {
  it("no copy carries the fail-open comment, and every appendFileSync( line masks with redactValueSecretsOnly(", () => {
    const unmasked = (src) => src.split("\n").filter((l) => l.includes("appendFileSync(") && !l.includes("redactValueSecretsOnly("));
    // The one appendFileSync( line the read tier may hold, verbatim, so a swap for another masked line is caught.
    const PROVENANCE_APPEND = "fs.appendFileSync(logPath, JSON.stringify(redactValueSecretsOnly({ ...event, ts: new Date().toISOString() })) + '\\n');";
    expect(unmasked("x\nfs.appendFileSync(p, line);\n"), "positive control: the scanner flags an unmasked line").toHaveLength(1);
    const p = [];
    for (const copy of COPIES) {
      for (const [name] of GUARDS) {
        const src = fs.readFileSync(hookFile(copy, name), "utf8");
        if (src.includes("On error, allow to avoid blocking work")) p.push(`${copy}/${name}: fail-open comment`);
        const appends = src.split("\n").filter((l) => l.includes("appendFileSync("));
        if (name !== "enforce-read-provenance" && appends.length) p.push(`${copy}/${name}: appendFileSync( present`);
        if (appends.length > 1 || unmasked(src).length) p.push(`${copy}/${name}: extra or unmasked appendFileSync(`);
        if (name === "enforce-read-provenance" && (appends.length !== 1 || appends[0].trim() !== PROVENANCE_APPEND)) {
          p.push(`${copy}/${name}: the one appendFileSync( line is not the pinned masked log write`);
        }
      }
    }
    expect(p).toEqual([]);
  });

  it("keeps the payload parse statement, the stand-aside line after it, and no process.exit(2) before the guarded load", () => {
    const ORDERED = ["enforce-architecture", "enforce-rag-discovery", "enforce-rag-for-search", "enforce-read-provenance"];
    const STAND_ASIDE_AFTER_PARSE = ["enforce-rag-discovery", "enforce-rag-for-search", "enforce-read-provenance"];
    const p = [];
    for (const copy of COPIES) {
      for (const name of ORDERED) {
        const src = fs.readFileSync(hookFile(copy, name), "utf8");
        const lines = src.split("\n");
        const parse = lines.findIndex((l) => /hookData = JSON\.parse\(input\)/.test(l));
        if (parse < 0) {
          p.push(`${copy}/${name}: hookData = JSON.parse(input) missing`);
          continue;
        }
        const load = src.indexOf("await import(");
        const exit2 = src.indexOf("process.exit(2)");
        if (load >= 0 && exit2 >= 0 && exit2 < load) p.push(`${copy}/${name}: a process.exit(2) precedes the first await import(`);
        if (STAND_ASIDE_AFTER_PARSE.includes(name) && !lines[parse + 1].includes("shouldStandAside(")) {
          p.push(`${copy}/${name}: the stand-aside call is no longer on the line after the parse`);
        }
      }
    }
    expect(p).toEqual([]);
  });

  it("template and deployed copies are byte-identical to canonical, and sync-hooks --check is clean", () => {
    const p = [];
    for (const copy of COPIES.slice(1)) {
      for (const [name] of GUARDS) {
        if (!fs.readFileSync(hookFile(copy, name)).equals(fs.readFileSync(hookFile(CANONICAL, name)))) p.push(`${copy}/read/${name}.mjs`);
      }
    }
    expect(p).toEqual([]);
    if (!OFF_RAIL) {
      const r = spawnSync(process.execPath, [path.join(REPO_ROOT, "scripts", "sync-hooks.mjs"), "--check"], {
        cwd: REPO_ROOT,
        encoding: "utf8",
        timeout: 60_000,
      });
      expect([r.status, r.error]).toEqual([0, undefined]);
    }
  }, 90_000);
});
