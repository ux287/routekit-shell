/**
 * backlog.fix.child-read-gating-parity
 *
 * Children register the five read-side hooks the shell registers, enforce-read-provenance blocks when no
 * .routekit/read-policy.yaml exists, and enforce-rag-discovery, enforce-rag-for-search,
 * enforce-read-provenance and track-rag-results consult the Cursor stand-aside rule through a guarded
 * dynamic load. In the three PreToolUse guards a failed load exits 2 on every payload; in the
 * PostToolUse tracker a failed load only skips stand-aside.
 *
 * Real-repo files are READ only. Every spawn runs packages/hooks source, or a temp copy of it, against a
 * fresh fs.mkdtempSync root under os.tmpdir(), removed in afterAll. Every spawnSync passes an explicit
 * timeout, and a spawn error is thrown so it fails the test instead of reading as an allow.
 * HOME (with USERPROFILE and XDG_CONFIG_HOME) is a fresh temp dir under os.tmpdir() for every spawn this
 * file makes, set after the process.env spread and after any per-call override; run() throws before
 * spawning if HOME is the real home or lies outside os.tmpdir(). No assertion sits only inside a loop:
 * each loop collects its results, or a checked list, and the test asserts on them after the loop.
 */
import { describe, it, expect, afterAll } from "vitest";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  AGENT_PROVENANCE_TOOLS,
  buildHookRegistration,
  ensureHookRegistration,
  loadHookManifest,
} from "../../packages/cli/src/project/bootstrap.mjs";
import { buildCursorHookRegistration, CURSOR_ADAPTER_REL } from "../../packages/cli/src/project/cursor-hooks.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const HOOKS = path.join(REPO_ROOT, "packages", "hooks");
const SPAWN_TIMEOUT = 15_000;
// Off-rail sessions relocate .routekit/hooks to hooks.bak; deployed-copy checks are skipped then.
const offRail = fs.existsSync(path.join(REPO_ROOT, ".routekit", "hooks.bak"));
const manifest = loadHookManifest(REPO_ROOT);
const BUILDS = [["manifest", manifest], ["null", null]];
const CURSOR_VERSION = "3.33.23";
const STAND_ASIDE_REL = "lib/cursor-import-stand-aside.mjs";
const STATIC_IMPORT = /^\s*import\s[^(]*?from\s+["']([^"']+)["']/gm;
const STAND_ASIDE_DYNAMIC_IMPORT = /await import\(\s*["']\.\.\/lib\/cursor-import-stand-aside\.mjs["']\s*\)/;
const RAG_MATCHER = "mcp__rks.*rag.*|mcp__rks.*orchestrator.*";
// AC12: adjacency of the groups this story adds, never the whole ordered list. The complete ordered
// PreToolUse/PostToolUse matcher lists are pinned only in tests/unit/remove-guardrails-gate.test.mjs (AC13).
// Each predicate returns null when the property holds, else the reason it fails.
const PROV_MATCHER = "Read|Grep|Glob|Bash";
const occurrences = (list, value) => list.filter((x) => x === value).length;
const matchersOf = (groups) => groups.map((g) => g.matcher);
function provenanceGroupAdjacency(pre) {
  const n = occurrences(pre, PROV_MATCHER);
  if (n !== 1) return `${PROV_MATCHER} appears ${n} times`;
  return pre[pre.indexOf(PROV_MATCHER) - 1] === "Read|Grep|Glob" ? null : `${PROV_MATCHER} not directly after Read|Grep|Glob`;
}
function webFetchAdjacency(pre) {
  const n = occurrences(pre, "WebFetch");
  if (n !== 1) return `WebFetch appears ${n} times`;
  const at = pre.indexOf("WebFetch");
  if (pre[at - 1] !== "WebSearch") return "WebFetch not directly after WebSearch";
  return pre.indexOf("Bash") > at ? null : "WebFetch not before Bash";
}
function ragFirstAdjacency(post) {
  const n = occurrences(post, RAG_MATCHER);
  if (n !== 1) return `rag matcher appears ${n} times`;
  if (post[0] !== RAG_MATCHER) return "rag matcher not at PostToolUse index 0";
  return post[1] === AGENT_PROVENANCE_TOOLS[0] ? null : "rag matcher not directly before the first AGENT_PROVENANCE_TOOLS group";
}
// AC2: commands that may precede enforce-read-provenance in the Read|Grep|Glob|Bash group because they never
// emit an allow. Empty at this story's build; a story that joins the group ahead of it adds its command here,
// with its own evidence that the command never allows.
const NEVER_ALLOWS = [];
function provenanceRunsFirst(commands, provCmd) {
  const n = occurrences(commands, provCmd);
  if (n !== 1) return `enforce-read-provenance appears ${n} times`;
  const ahead = commands.slice(0, commands.indexOf(provCmd)).filter((c) => !NEVER_ALLOWS.includes(c));
  return ahead.length === 0 ? null : `could-allow commands before enforce-read-provenance: ${ahead.join(", ")}`;
}
const NEW_HOOKS = ["enforce-rag-discovery", "enforce-read-provenance", "redirect-webfetch-to-governor", "enforce-rag-for-search", "track-rag-results"];
// The Bash group's commands at HEAD (bootstrap.mjs :656-:660).
const HEAD_BASH = ["redirect-read-bash-to-agent", "block-git-during-off-rail", "enforce-git-workflow", "enforce-branch-workflow", "check-dependency-security"];
const FOUR = ["enforce-rag-discovery", "enforce-rag-for-search", "enforce-read-provenance", "track-rag-results"];
// Static import specifiers of each hook at HEAD (story "Load-failure posture" table): none added, none removed.
const HEAD_STATIC = {
  "enforce-rag-discovery": ["../lib/cursor-tool-name.mjs", "path"],
  "enforce-rag-for-search": ["../lib/cursor-tool-name.mjs", "path", "../system/hook-output.mjs"],
  // backlog.fix.read-write-tier-hooks-fail-open-on-module-load: builtins only; project modules load by guarded await import.
  "enforce-read-provenance": ["fs", "path"],
  "track-rag-results": ["fs", "path", "../lib/session-state.mjs"],
};
const COPY_DIRS = [path.join("packages", "hooks", "read"), path.join("templates", "generic", ".routekit", "hooks", "read")]
  .concat(offRail ? [] : [path.join(".routekit", "hooks", "read")]);

const PROV = "read/enforce-read-provenance.mjs";
const TRACK = "read/track-rag-results.mjs";
const GUARDS = [
  { rel: "read/enforce-rag-discovery.mjs", deny: "find . -name x" },
  { rel: "read/enforce-rag-for-search.mjs", deny: "grep foo src/" },
  { rel: PROV, deny: "git show HEAD" },
];
const SESSION = "crgp-session";
const ALLOWED = { hook_event_name: "PreToolUse", tool_name: "WebSearch", tool_input: { query: "x" }, session_id: SESSION };
const claudeBash = (command) => ({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command }, session_id: SESSION });
const cursorShell = (command) => ({ hook_event_name: "preToolUse", tool_name: "Shell", tool_input: { command }, cursor_version: CURSOR_VERSION, session_id: SESSION });
const ragPayload = (extra = {}) => ({
  tool_name: "rks_rag_query",
  tool_input: { q: "where", result: { results: [{ path: "src/found.mjs" }] } },
  ...extra,
});
const cursorRag = () => ragPayload({ hook_event_name: "postToolUse", cursor_version: CURSOR_VERSION });
const TRACKED = "Tracked RAG paths: src/found.mjs";

const tmpDirs = [];
function mkTemp(prefix) {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(d);
  return d;
}
afterAll(() => {
  for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true });
});

function makeRoot() {
  const root = mkTemp("crgp-root-");
  fs.mkdirSync(path.join(root, ".rks"), { recursive: true });
  return root;
}
function writeFile(root, rel, text = "x\n") {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, text);
  return abs;
}
const canonical = (rel) => path.join(HOOKS, ...rel.split("/"));
const inTree = (tree, rel) => path.join(tree, ...rel.split("/"));
const readPayload = (root, rel) => ({ hook_event_name: "PreToolUse", tool_name: "Read", tool_input: { file_path: path.join(root, rel) }, session_id: SESSION, cwd: root });

const TMP_ROOT = fs.realpathSync(os.tmpdir());
// HOME for every spawn is a fresh temp dir, never the real home, so the spawned node process (and any git
// it starts) reads no user config. It is set after the process.env spread and after `extra`, so nothing
// can put the real HOME back.
function hookEnv(root, extra = {}) {
  const home = mkTemp("crgp-home-");
  const env = {
    ...process.env, CLAUDE_PROJECT_DIR: root, CURSOR_PROJECT_DIR: root, ROUTEKIT_PROJECT_ROOT: root, RKS_GUARDRAILS: "on", ...extra,
    HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: path.join(home, ".config"), GIT_CONFIG_NOSYSTEM: "1",
  };
  delete env.GIT_CONFIG_GLOBAL;
  if (!("RKS_CURSOR_NATIVE_HOOK" in extra)) delete env.RKS_CURSOR_NATIVE_HOOK;
  return env;
}
function run(hookFile, root, input, extra = {}) {
  const env = hookEnv(root, extra);
  // Fail the test, never spawn, when HOME is not a fresh temp dir.
  if (env.HOME === os.homedir() || !env.HOME.startsWith(TMP_ROOT + path.sep)) throw new Error(`spawn HOME is not a temp dir: ${env.HOME}`);
  const r = spawnSync(process.execPath, [hookFile], {
    cwd: root,
    input: typeof input === "string" ? input : JSON.stringify(input),
    encoding: "utf8",
    env,
    timeout: SPAWN_TIMEOUT,
  });
  if (r.error) throw r.error;
  return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}

/** A .cursor/hooks.json whose single native adapter entry runs `rel` for `event` and `matcher`. */
function cover(root, event, matcher, rel) {
  const command = `node ${CURSOR_ADAPTER_REL} --event ${event} --matcher '${matcher}' -- node "$CLAUDE_PROJECT_DIR"/.routekit/hooks/${rel}`;
  fs.mkdirSync(path.join(root, ".cursor"), { recursive: true });
  fs.writeFileSync(path.join(root, ".cursor", "hooks.json"), JSON.stringify({ version: 1, hooks: { [event]: [{ command, failClosed: true }] } }, null, 2));
}

/** A temp copy of packages/hooks, mutated before use. Returns the copy's hooks dir. */
function hooksCopy(mutate) {
  const dir = path.join(mkTemp("crgp-hooks-"), "hooks");
  fs.cpSync(HOOKS, dir, { recursive: true });
  if (mutate) mutate(dir);
  return dir;
}
const DELETED = (dir) => fs.rmSync(path.join(dir, "lib", "cursor-import-stand-aside.mjs"));
const THROWS = (dir) => fs.writeFileSync(path.join(dir, "lib", "cursor-import-stand-aside.mjs"), "throw new Error('injected load failure');\n");
const NON_FUNCTION = (dir) => fs.writeFileSync(path.join(dir, "lib", "cursor-import-stand-aside.mjs"), "export const shouldStandAside = 1;\n");

// The command buildHookRegistration emits: tiered from the manifest, flat for null.
function cmd(m, name) {
  const rel = m ? m[name].path : `${name}.mjs`;
  return `node "$CLAUDE_PROJECT_DIR"/.routekit/hooks/${rel}`;
}
const commandsOf = (group) => group.hooks.map((h) => h.command);
const countOf = (s, needle) => s.split(needle).length - 1;

function listLiteral(src, opener) {
  const start = src.indexOf(opener);
  expect(start, opener).toBeGreaterThan(-1);
  const end = src.indexOf("]", start + opener.length);
  return [...src.slice(start + opener.length, end).matchAll(/["']([^"']+)["']/g)].map((m) => m[1]);
}
const redirectDefaults = () => listLiteral(fs.readFileSync(canonical("read/redirect-read-to-agent.mjs"), "utf8"), "const defaults = [");

function lastProvenanceReason(root) {
  const log = path.join(root, ".routekit", "telemetry", "provenance-blocks.log");
  const lines = fs.readFileSync(log, "utf8").trim().split("\n");
  return JSON.parse(lines[lines.length - 1]);
}

function ragPaths(root) {
  const file = path.join(root, ".rks", "session", "state.json");
  if (!fs.existsSync(file)) return [];
  return (JSON.parse(fs.readFileSync(file, "utf8")).ragSourcedPaths || []).map((p) => String(p.path).split(root + path.sep).join(""));
}

describe("child read gating registration", () => {
  it("Read|Grep|Glob group holds enforce-orchestration then enforce-rag-discovery", () => {
    const results = BUILDS.map(([label, m]) => {
      const pre = buildHookRegistration(m).PreToolUse;
      const groups = pre.filter((g) => g.matcher === "Read|Grep|Glob");
      return {
        label,
        // Control: cmd() reproduces the command form the builder emits for an existing hook.
        control: commandsOf(pre.find((g) => g.matcher === "Read")),
        groups: groups.length,
        commands: groups.map(commandsOf),
      };
    });
    expect(results.map((r) => r.label)).toEqual(["manifest", "null"]);
    expect(results).toEqual(BUILDS.map(([label, m]) => ({
      label,
      control: [cmd(m, "redirect-read-to-agent")],
      groups: 1,
      commands: [[cmd(m, "enforce-orchestration"), cmd(m, "enforce-rag-discovery")]],
    })));
  });

  it("one Read|Grep|Glob|Bash group holds enforce-read-provenance ahead of any command that could allow", () => {
    const results = BUILDS.map(([label, m]) => {
      const groups = buildHookRegistration(m).PreToolUse.filter((g) => g.matcher === PROV_MATCHER);
      const verdict = groups.length === 1 ? provenanceRunsFirst(commandsOf(groups[0]), cmd(m, "enforce-read-provenance")) : "not one group";
      return [label, groups.length, verdict];
    });
    expect(results).toEqual([["manifest", 1, null], ["null", 1, null]]);
    // Positive control: a command after enforce-read-provenance is admitted.
    const prov = cmd(manifest, "enforce-read-provenance");
    const other = cmd(manifest, "redirect-read-to-agent");
    expect(provenanceRunsFirst([prov, other], prov)).toBeNull();
    // Mutation controls: a could-allow command ahead of it, a duplicate and an absence are each reported.
    expect(provenanceRunsFirst([other, prov], prov)).toBe(`could-allow commands before enforce-read-provenance: ${other}`);
    expect(provenanceRunsFirst([prov, prov], prov)).toBe("enforce-read-provenance appears 2 times");
    expect(provenanceRunsFirst([other], prov)).toBe("enforce-read-provenance appears 0 times");
  });

  it("one WebFetch group holds only redirect-webfetch-to-governor", () => {
    const results = BUILDS.map(([label, m]) => [label, buildHookRegistration(m).PreToolUse.filter((g) => g.matcher === "WebFetch").map(commandsOf)]);
    expect(results.map(([label]) => label)).toEqual(["manifest", "null"]);
    // [build, commands of every WebFetch group]: exactly one group, holding only redirect-webfetch-to-governor.
    expect(results).toEqual(BUILDS.map(([label, m]) => [label, [[cmd(m, "redirect-webfetch-to-governor")]]]));
  });

  it("Bash group adds enforce-rag-for-search and keeps every prior command", () => {
    const results = BUILDS.map(([label, m]) => {
      const groups = buildHookRegistration(m).PreToolUse.filter((g) => g.matcher === "Bash");
      const c = groups.length === 1 ? commandsOf(groups[0]) : [];
      const at = c.indexOf(cmd(m, "enforce-rag-for-search"));
      return {
        label,
        groups: groups.length,
        missing: HEAD_BASH.filter((name) => !c.includes(cmd(m, name))),
        ragSearchPresent: at > -1,
        beforeDependencyCheck: at > -1 && at < c.indexOf(cmd(m, "check-dependency-security")),
      };
    });
    expect(HEAD_BASH).toHaveLength(5);
    expect(results).toEqual(BUILDS.map(([label]) => ({ label, groups: 1, missing: [], ragSearchPresent: true, beforeDependencyCheck: true })));
  });

  it("PostToolUse index 0 rag group holds only track-rag-results", () => {
    const results = BUILDS.map(([label, m]) => {
      const first = buildHookRegistration(m).PostToolUse[0];
      return [label, first.matcher, commandsOf(first)];
    });
    expect(results.map(([label]) => label)).toEqual(["manifest", "null"]);
    expect(results).toEqual(BUILDS.map(([label, m]) => [label, RAG_MATCHER, [cmd(m, "track-rag-results")]]));
  });

  it("Read|Grep|Glob|Bash appears once, directly after Read|Grep|Glob, in both builds", () => {
    const results = BUILDS.map(([label, m]) => [label, provenanceGroupAdjacency(matchersOf(buildHookRegistration(m).PreToolUse))]);
    expect(results).toEqual([["manifest", null], ["null", null]]);
    // Positive control: a synthetic list with the stated neighbour passes.
    expect(provenanceGroupAdjacency(["Task", "Read|Grep|Glob", PROV_MATCHER, "Edit|Write"])).toBeNull();
    // Mutation controls on the real list: moved to the end, duplicated, removed.
    const pre = matchersOf(buildHookRegistration(manifest).PreToolUse);
    const moved = pre.filter((x) => x !== PROV_MATCHER).concat(PROV_MATCHER);
    expect(provenanceGroupAdjacency(moved)).toBe(`${PROV_MATCHER} not directly after Read|Grep|Glob`);
    expect(provenanceGroupAdjacency([...pre, PROV_MATCHER])).toBe(`${PROV_MATCHER} appears 2 times`);
    expect(provenanceGroupAdjacency(pre.filter((x) => x !== PROV_MATCHER))).toBe(`${PROV_MATCHER} appears 0 times`);
  });

  it("WebFetch appears once, directly after WebSearch and before Bash, in both builds", () => {
    const results = BUILDS.map(([label, m]) => [label, webFetchAdjacency(matchersOf(buildHookRegistration(m).PreToolUse))]);
    expect(results).toEqual([["manifest", null], ["null", null]]);
    // Positive control: a synthetic list with the stated neighbours passes.
    expect(webFetchAdjacency(["WebSearch", "WebFetch", "Bash"])).toBeNull();
    // Mutation controls: swapped with WebSearch, after Bash, duplicated, removed.
    const pre = matchersOf(buildHookRegistration(manifest).PreToolUse);
    const at = pre.indexOf("WebFetch");
    const swapped = [...pre.slice(0, at - 1), "WebFetch", "WebSearch", ...pre.slice(at + 1)];
    expect(webFetchAdjacency(swapped)).toBe("WebFetch not directly after WebSearch");
    expect(webFetchAdjacency(["Bash", "WebSearch", "WebFetch"])).toBe("WebFetch not before Bash");
    expect(webFetchAdjacency([...pre, "WebFetch"])).toBe("WebFetch appears 2 times");
    expect(webFetchAdjacency(pre.filter((x) => x !== "WebFetch"))).toBe("WebFetch appears 0 times");
  });

  it("the rag group appears once, at PostToolUse index 0, directly before the first AGENT_PROVENANCE_TOOLS group, in both builds", () => {
    const results = BUILDS.map(([label, m]) => [label, ragFirstAdjacency(matchersOf(buildHookRegistration(m).PostToolUse))]);
    expect(results).toEqual([["manifest", null], ["null", null]]);
    // Positive control: a synthetic list with the stated order passes.
    expect(ragFirstAdjacency([RAG_MATCHER, AGENT_PROVENANCE_TOOLS[0], "Edit|Write"])).toBeNull();
    // Mutation controls: moved to the end, a group inserted after it, duplicated, removed.
    const post = matchersOf(buildHookRegistration(manifest).PostToolUse);
    const rest = post.filter((x) => x !== RAG_MATCHER);
    expect(ragFirstAdjacency([...rest, RAG_MATCHER])).toBe("rag matcher not at PostToolUse index 0");
    expect(ragFirstAdjacency([RAG_MATCHER, "Edit|Write", ...rest])).toBe("rag matcher not directly before the first AGENT_PROVENANCE_TOOLS group");
    expect(ragFirstAdjacency([...post, RAG_MATCHER])).toBe("rag matcher appears 2 times");
    expect(ragFirstAdjacency(rest)).toBe("rag matcher appears 0 times");
  });

  it("each registered read hook appears in exactly one group and one PreToolUse group names WebFetch", () => {
    const rows = [];
    const perBuild = [];
    for (const [label, m] of BUILDS) {
      const hooks = buildHookRegistration(m);
      const groups = [...hooks.PreToolUse, ...hooks.PostToolUse];
      const all = groups.flatMap(commandsOf);
      for (const name of NEW_HOOKS) {
        rows.push([`${label} ${name}`, groups.filter((g) => commandsOf(g).includes(cmd(m, name))).length, all.filter((c) => c === cmd(m, name)).length]);
      }
      perBuild.push([label, hooks.PreToolUse.filter((g) => String(g.matcher).split("|").includes("WebFetch")).length, hooks.PreToolUse.filter((g) => g.matcher === PROV_MATCHER).length]);
    }
    // [build hook, groups holding it, occurrences]: every build and hook pair, each exactly 1.
    expect(rows).toEqual(BUILDS.flatMap(([label]) => NEW_HOOKS.map((name) => [`${label} ${name}`, 1, 1])));
    // [build, groups naming WebFetch, Read|Grep|Glob|Bash groups]
    expect(perBuild).toEqual(BUILDS.map(([label]) => [label, 1, 1]));
  });

  it("Cursor derivation does not throw and carries every new hook", () => {
    const claude = buildHookRegistration(manifest);
    let reg;
    expect(() => { reg = buildCursorHookRegistration(claude); }).not.toThrow();
    const pre = reg.hooks.preToolUse ?? [];
    const counts = [
      ["Read|Grep|Glob", "enforce-rag-discovery"],
      ["Read|Grep|Glob|Bash", "enforce-read-provenance"],
      ["WebFetch", "redirect-webfetch-to-governor"],
      ["Bash", "enforce-rag-for-search"],
    ].map(([matcher, name]) => [name, pre.filter((e) => e.command.endsWith(`-- ${cmd(manifest, name)}`) && e.command.includes(`--matcher '${matcher}'`)).length]);
    expect(counts).toEqual([["enforce-rag-discovery", 1], ["enforce-read-provenance", 1], ["redirect-webfetch-to-governor", 1], ["enforce-rag-for-search", 1]]);
    const after = (reg.hooks.afterMCPExecution ?? []).filter((e) => e.command.endsWith(`-- ${cmd(manifest, "track-rag-results")}`));
    expect(after).toHaveLength(1);
    expect(after[0].command).toContain(`--matcher '${RAG_MATCHER}'`);
  });

  it("ensureHookRegistration writes the new hooks and keeps every non-hooks key", () => {
    const root = mkTemp("crgp-child-");
    fs.mkdirSync(path.join(root, ".rks"), { recursive: true });
    fs.mkdirSync(path.join(root, ".claude"), { recursive: true });
    const settingsPath = path.join(root, ".claude", "settings.json");
    const others = { env: { RKS_GUARDRAILS: "on" }, permissions: { allow: ["Read"], deny: [] }, custom: { keep: 1 } };
    const old = { PreToolUse: [{ matcher: "Read", hooks: [{ type: "command", command: cmd(manifest, "redirect-read-to-agent") }] }] };
    fs.writeFileSync(settingsPath, JSON.stringify({ ...others, hooks: old }, null, 2));
    expect(ensureHookRegistration({ settingsPath, manifest }).changed).toBe(true);
    const written = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
    expect(written.hooks).toEqual(buildHookRegistration(manifest));
    const all = [...written.hooks.PreToolUse, ...written.hooks.PostToolUse].flatMap(commandsOf);
    expect(NEW_HOOKS).toHaveLength(5);
    expect(NEW_HOOKS.map((name) => [name, all.includes(cmd(manifest, name))])).toEqual(NEW_HOOKS.map((name) => [name, true]));
    const { hooks: _hooks, ...rest } = written;
    expect(rest).toEqual(others);
  });
});

describe("enforce-read-provenance absent-policy default", () => {
  it("refuses an unprovenanced Read of an existing non-source file with exit 2", () => {
    const root = makeRoot();
    writeFile(root, "README.md");
    writeFile(root, "CLAUDE.md");
    expect(fs.existsSync(path.join(root, ".routekit", "read-policy.yaml"))).toBe(false);
    // Control: a runtime path in the same root is admitted, so the refusal below comes from classification.
    expect(run(canonical(PROV), root, readPayload(root, "CLAUDE.md")).status).toBe(0);
    const r = run(canonical(PROV), root, readPayload(root, "README.md"));
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("File operation blocked");
  });

  it("refuses Bash git show HEAD with exit 2", () => {
    const root = makeRoot();
    // Control: git status names no read and is admitted.
    expect(run(canonical(PROV), root, claudeBash("git status")).status).toBe(0);
    expect(run(canonical(PROV), root, claudeBash("git show HEAD")).status).toBe(2);
  });

  it("absent-policy runtime_paths equal redirect-read-to-agent default list", () => {
    const src = fs.readFileSync(canonical(PROV), "utf8");
    const provList = listLiteral(src.slice(src.indexOf("function loadConfig()")), "runtime_paths:");
    const redirect = redirectDefaults();
    expect(redirect.length).toBeGreaterThan(0);
    expect(new Set(provList).size).toBe(provList.length);
    expect([...provList].sort()).toEqual([...redirect].sort());
  });

  it("admits a file matching every redirect-read-to-agent default entry", () => {
    const failures = [];
    const checked = [];
    for (const entry of redirectDefaults()) {
      checked.push(entry);
      const rel = entry.replace("*", "sample.md");
      const root = makeRoot();
      writeFile(root, rel);
      const payload = readPayload(root, rel);
      const b = run(canonical(PROV), root, payload);
      if (b.status !== 0) failures.push(`${entry}: enforce-read-provenance exit ${b.status}`);
      else if (lastProvenanceReason(root).reason !== "runtime_config") failures.push(`${entry}: reason ${lastProvenanceReason(root).reason}`);
      const a = run(canonical("read/redirect-read-to-agent.mjs"), root, payload);
      if (a.status !== 0 || a.stdout.includes('"permissionDecision":"deny"')) failures.push(`${entry}: redirect-read-to-agent denied`);
    }
    expect(checked.length).toBeGreaterThan(0);
    expect(checked).toEqual(redirectDefaults());
    expect(failures).toEqual([]);
  });

  it("a present policy file decides mode and runtime paths", () => {
    const warn = makeRoot();
    writeFile(warn, "README.md");
    writeFile(warn, ".routekit/read-policy.yaml", "provenance_enforcement:\n  enabled: true\n  mode: warn\n  runtime_paths:\n    - package.json\n");
    expect(run(canonical(PROV), warn, readPayload(warn, "README.md")).status).toBe(0);
    const block = makeRoot();
    writeFile(block, "CLAUDE.md");
    writeFile(block, ".rks/prompts/governor-ship.md");
    writeFile(block, ".routekit/read-policy.yaml", "provenance_enforcement:\n  enabled: true\n  mode: block\n  runtime_paths:\n    - CLAUDE.md\n");
    expect(run(canonical(PROV), block, readPayload(block, "CLAUDE.md")).status).toBe(0);
    expect(run(canonical(PROV), block, readPayload(block, ".rks/prompts/governor-ship.md")).status).toBe(2);
  });
});

describe("stand-aside with the module loadable (AC16)", () => {
  it("malformed stdin exits 0 with empty stdout and the parse catch is unchanged", () => {
    const rels = [TRACK];
    const results = rels.map((rel) => {
      const r = run(canonical(rel), makeRoot(), "{not json");
      const lines = fs.readFileSync(canonical(rel), "utf8").split("\n");
      const parse = lines.findIndex((l) => /hookData = JSON\.parse\(/.test(l));
      return {
        rel,
        status: r.status,
        stdout: r.stdout,
        parseFound: parse > -1,
        standAsideAfterParse: parse > -1 && lines[parse + 1].includes("shouldStandAside(") && lines[parse + 1].includes("process.exit(0)"),
        catchUnchanged: parse > -1 && /^\} catch( \(e\))? \{$/.test(lines[parse + 2].trim()) && lines[parse + 3].trim() === "process.exit(0);",
      };
    });
    expect(results).toHaveLength(1);
    expect(results).toEqual(rels.map((rel) => ({ rel, status: 0, stdout: "", parseFound: true, standAsideAfterParse: true, catchUnchanged: true })));
  });

  it("malformed stdin to the three guards exits 2 with empty stdout and the stand-aside call stays directly after the parse", () => {
    const rels = GUARDS.map((g) => g.rel);
    expect(rels).toEqual(["read/enforce-rag-discovery.mjs", "read/enforce-rag-for-search.mjs", PROV]);
    const results = rels.map((rel) => {
      const r = run(canonical(rel), makeRoot(), "{not json");
      const lines = fs.readFileSync(canonical(rel), "utf8").split("\n");
      const parse = lines.findIndex((l) => /hookData = JSON\.parse\(/.test(l));
      return {
        rel,
        status: r.status,
        stdout: r.stdout,
        failClosed: /fail-closed/i.test(r.stderr),
        parseFound: parse > -1,
        standAsideAfterParse: parse > -1 && lines[parse + 1].includes("shouldStandAside(") && lines[parse + 1].includes("process.exit(0)"),
        catchLine: parse > -1 && /^\} catch( \(e\))? \{$/.test(lines[parse + 2].trim()),
        catchDenies: parse > -1 && lines[parse + 3].trim() === "denyOnRuntimeError();",
      };
    });
    expect(results).toHaveLength(3);
    expect(results).toEqual(rels.map((rel) => ({ rel, status: 2, stdout: "", failClosed: true, parseFound: true, standAsideAfterParse: true, catchLine: true, catchDenies: true })));
  });

  it("a payload without cursor_version gets the hook's own decision", () => {
    const results = GUARDS.map((g) => {
      const root = makeRoot();
      cover(root, "preToolUse", "Bash", g.rel);
      return [g.rel, run(canonical(g.rel), root, claudeBash(g.deny)).status, run(canonical(g.rel), root, ALLOWED).status];
    });
    expect(results).toHaveLength(3);
    expect(results).toEqual(GUARDS.map((g) => [g.rel, 2, 0]));
    const root = makeRoot();
    cover(root, "postToolUse", "rks_rag_query", TRACK);
    const r = run(canonical(TRACK), root, ragPayload());
    expect(r.status).toBe(0);
    expect(r.stderr).toContain(TRACKED);
  });

  it("an uncovered Cursor payload gets the hook's own decision", () => {
    const results = GUARDS.map((g) => {
      const none = makeRoot();
      const other = makeRoot();
      cover(other, "preToolUse", "Bash", "read/monitor-context.mjs");
      return [g.rel, run(canonical(g.rel), none, cursorShell(g.deny)).status, run(canonical(g.rel), other, cursorShell(g.deny)).status];
    });
    expect(results).toHaveLength(3);
    // [hook, no hooks.json, other script]
    expect(results).toEqual(GUARDS.map((g) => [g.rel, 2, 2]));
    const none = makeRoot();
    expect(run(canonical(TRACK), none, cursorRag()).stderr).toContain(TRACKED);
    const other = makeRoot();
    cover(other, "postToolUse", "rks_rag_query", "read/monitor-context.mjs");
    expect(run(canonical(TRACK), other, cursorRag()).stderr).toContain(TRACKED);
  });

  it("RKS_CURSOR_NATIVE_HOOK=1 never stands aside", () => {
    const results = GUARDS.map((g) => {
      const root = makeRoot();
      cover(root, "preToolUse", "Bash", g.rel);
      return [g.rel, run(canonical(g.rel), root, cursorShell(g.deny), { RKS_CURSOR_NATIVE_HOOK: "1" }).status];
    });
    expect(results).toHaveLength(3);
    expect(results).toEqual(GUARDS.map((g) => [g.rel, 2]));
    const root = makeRoot();
    cover(root, "postToolUse", "rks_rag_query", TRACK);
    expect(run(canonical(TRACK), root, cursorRag(), { RKS_CURSOR_NATIVE_HOOK: "1" }).stderr).toContain(TRACKED);
  });

  it("a covered Cursor payload exits 0 with empty stdout", () => {
    const results = GUARDS.map((g) => {
      const root = makeRoot();
      cover(root, "preToolUse", "Bash", g.rel);
      const r = run(canonical(g.rel), root, cursorShell(g.deny));
      return [g.rel, r.status, r.stdout];
    });
    expect(results).toHaveLength(3);
    expect(results).toEqual(GUARDS.map((g) => [g.rel, 0, ""]));
    const root = makeRoot();
    cover(root, "postToolUse", "rks_rag_query", TRACK);
    const r = run(canonical(TRACK), root, cursorRag());
    expect([r.status, r.stdout]).toEqual([0, ""]);
    expect(r.stderr).not.toContain(TRACKED);
    expect(ragPaths(root)).toEqual([]);
  });
});

describe("failed stand-aside load (AC18, AC19)", () => {
  const payloadsFor = (g) => [
    ["otherwise allowed", ALLOWED],
    ["otherwise denied", claudeBash(g.deny)],
    ["malformed", "{not json"],
    ["empty", ""],
    ["covered cursor", cursorShell(g.deny)],
  ];

  it("a non-function shouldStandAside export exits 2 in the three guards for every payload", () => {
    const tree = hooksCopy(NON_FUNCTION);
    const failures = [];
    const checked = [];
    for (const g of GUARDS) {
      const root = makeRoot();
      cover(root, "preToolUse", "Bash", g.rel);
      for (const [label, payload] of payloadsFor(g)) {
        checked.push(`${g.rel} ${label}`);
        const r = run(inTree(tree, g.rel), root, payload);
        if (r.status !== 2 || !r.stderr.includes(STAND_ASIDE_REL)) failures.push(`${g.rel} ${label}: exit ${r.status}`);
      }
    }
    expect(checked).toHaveLength(15);
    expect(checked).toEqual(GUARDS.flatMap((g) => payloadsFor(g).map(([label]) => `${g.rel} ${label}`)));
    expect(failures).toEqual([]);
  });

  it("enforce-rag-discovery exits 2 when the module is deleted or throws on evaluation", () => {
    const g = GUARDS[0];
    const failures = [];
    const checked = [];
    for (const [kind, mutate] of [["deleted", DELETED], ["throws", THROWS]]) {
      const tree = hooksCopy(mutate);
      const root = makeRoot();
      cover(root, "preToolUse", "Bash", g.rel);
      for (const [label, payload] of payloadsFor(g)) {
        checked.push(`${kind} ${label}`);
        const r = run(inTree(tree, g.rel), root, payload);
        if (r.status !== 2 || !r.stderr.includes(STAND_ASIDE_REL)) failures.push(`${kind} ${label}: exit ${r.status}`);
      }
    }
    expect(checked).toHaveLength(10);
    expect(checked).toEqual(["deleted", "throws"].flatMap((kind) => payloadsFor(g).map(([label]) => `${kind} ${label}`)));
    expect(failures).toEqual([]);
  });

  it("control: the canonical lib gives the AC16 results for the same spawns", () => {
    const tree = hooksCopy();
    const results = GUARDS.map((g) => {
      const root = makeRoot();
      cover(root, "preToolUse", "Bash", g.rel);
      const allowed = run(inTree(tree, g.rel), root, ALLOWED).status;
      const denied = run(inTree(tree, g.rel), root, claudeBash(g.deny)).status;
      const covered = run(inTree(tree, g.rel), root, cursorShell(g.deny));
      // [hook, otherwise allowed, otherwise denied, covered cursor status, covered cursor stdout]
      return [g.rel, allowed, denied, covered.status, covered.stdout];
    });
    expect(results).toHaveLength(3);
    expect(results).toEqual(GUARDS.map((g) => [g.rel, 0, 2, 0, ""]));
  });

  it("track-rag-results keeps canonical behaviour on every failed load and never exits 2", () => {
    const stubs = [];
    const canons = [];
    for (const [kind, mutate] of [["deleted", DELETED], ["throws", THROWS], ["non-function", NON_FUNCTION]]) {
      const tree = hooksCopy(mutate);
      for (const [label, payload] of [["rag result", ragPayload()], ["malformed", "{not json"], ["empty", ""]]) {
        const canonRoot = makeRoot();
        const stubRoot = makeRoot();
        const canon = run(canonical(TRACK), canonRoot, payload);
        const stub = run(inTree(tree, TRACK), stubRoot, payload);
        canons.push({ kind, label, status: canon.status, stdout: canon.stdout, paths: ragPaths(canonRoot) });
        stubs.push({ kind, label, status: stub.status, stdout: stub.stdout, paths: ragPaths(stubRoot) });
      }
    }
    expect(stubs.map((s) => `${s.kind} ${s.label}`)).toEqual(["deleted", "throws", "non-function"].flatMap((k) => ["rag result", "malformed", "empty"].map((l) => `${k} ${l}`)));
    expect(stubs).toEqual(canons);
    expect(stubs.filter((s) => s.status === 2)).toEqual([]);
  });

  it("the guarded load resolves from a tree relocated under hooks.bak", () => {
    const bak = path.join(mkTemp("crgp-bak-"), ".routekit", "hooks.bak");
    fs.mkdirSync(path.dirname(bak), { recursive: true });
    fs.cpSync(HOOKS, bak, { recursive: true });
    const results = GUARDS.map((g) => [g.rel, run(inTree(bak, g.rel), makeRoot(), ALLOWED).status]);
    expect(results).toHaveLength(3);
    expect(results).toEqual(GUARDS.map((g) => [g.rel, 0]));
    expect(run(inTree(bak, TRACK), makeRoot(), ragPayload()).status).toBe(0);
    // Negative control: without hooks.bak/lib/cursor-import-stand-aside.mjs the same spawn is refused,
    // so the exit 0 above came from a load resolved inside hooks.bak.
    DELETED(bak);
    const r = run(inTree(bak, GUARDS[0].rel), makeRoot(), ALLOWED);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain(STAND_ASIDE_REL);
  });
});

describe("hook source and copies (AC13, AC20)", () => {
  it("remove-guardrails-gate lists carry each new matcher once and keep toEqual", () => {
    const src = fs.readFileSync(path.join(REPO_ROOT, "tests", "unit", "remove-guardrails-gate.test.mjs"), "utf8");
    const preStart = src.indexOf("const PRE_MATCHERS = [");
    expect(preStart).toBeGreaterThan(-1);
    const pre = src.slice(preStart, src.indexOf("];", preStart) + 2);
    expect(countOf(pre, "'Read|Grep|Glob|Bash'")).toBe(1);
    expect(countOf(pre, "'WebFetch'")).toBe(1);
    expect(src).toMatch(/const POST_MATCHERS = \[\s*'mcp__rks\.\*rag\.\*\|mcp__rks\.\*orchestrator\.\*',\s*\.\.\.AGENT_PROVENANCE_TOOLS,/);
    expect(countOf(src, RAG_MATCHER)).toBe(1);
    expect(countOf(src, ".toEqual(PRE_MATCHERS);")).toBe(1);
    expect(countOf(src, ".toEqual(POST_MATCHERS);")).toBe(1);
    expect(src).toContain("['manifest', () => buildHookRegistration(manifest)],");
    expect(src).toContain("['null (flat fallback)', () => buildHookRegistration(null)],");
    expect(src).not.toMatch(/arrayContaining\(\s*(PRE|POST)_MATCHERS/);
  });

  it("no static stand-aside import and the static import set equals HEAD", () => {
    const failures = [];
    let checked = 0;
    for (const dir of COPY_DIRS) {
      for (const name of FOUR) {
        const src = fs.readFileSync(path.join(REPO_ROOT, dir, `${name}.mjs`), "utf8");
        checked++;
        const specs = [...src.matchAll(STATIC_IMPORT)].map((m) => m[1]);
        if (specs.includes("../lib/cursor-import-stand-aside.mjs")) failures.push(`${dir}/${name}: static stand-aside import`);
        if (JSON.stringify([...specs].sort()) !== JSON.stringify([...HEAD_STATIC[name]].sort())) failures.push(`${dir}/${name}: static imports ${specs.join(", ")}`);
      }
    }
    expect(COPY_DIRS).toHaveLength(offRail ? 2 : 3);
    expect(checked).toBe(COPY_DIRS.length * FOUR.length);
    expect(failures).toEqual([]);
  });

  it("each copy matches STAND_ASIDE_DYNAMIC_IMPORT and the guards load before the parse", () => {
    const failures = [];
    let checked = 0;
    for (const dir of COPY_DIRS) {
      for (const name of FOUR) {
        const src = fs.readFileSync(path.join(REPO_ROOT, dir, `${name}.mjs`), "utf8");
        checked++;
        const dyn = src.search(STAND_ASIDE_DYNAMIC_IMPORT);
        if (dyn < 0) failures.push(`${dir}/${name}: no dynamic import`);
        if (name === "track-rag-results") continue;
        const exit2 = src.indexOf("process.exit(2)");
        const parse = src.indexOf("JSON.parse(");
        if (!(dyn > -1 && dyn < exit2 && exit2 < parse)) failures.push(`${dir}/${name}: load ${dyn}, exit(2) ${exit2}, parse ${parse}`);
      }
    }
    expect(COPY_DIRS).toHaveLength(offRail ? 2 : 3);
    expect(checked).toBe(COPY_DIRS.length * FOUR.length);
    expect(failures).toEqual([]);
  });

  it("deployed and template copies are byte-identical to packages/hooks/read", () => {
    const mismatched = [];
    let compared = 0;
    for (const dir of COPY_DIRS.slice(1)) {
      for (const name of FOUR) {
        const canon = fs.readFileSync(canonical(`read/${name}.mjs`));
        const copy = fs.readFileSync(path.join(REPO_ROOT, dir, `${name}.mjs`));
        compared++;
        if (!copy.equals(canon)) mismatched.push(path.join(dir, `${name}.mjs`));
      }
    }
    expect(compared).toBe(offRail ? 4 : 8);
    expect(mismatched).toEqual([]);
  });
});
