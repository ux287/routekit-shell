/**
 * backlog.fix.read-write-tier-hooks-fail-open-on-module-load
 *
 * The 19 read- and write-tier PreToolUse guards keep builtin-only static imports and load every project
 * module by guarded `await import(`. A module that is deleted, throws at evaluation or lacks the bound
 * export makes the guard exit 2 (never 1, which Claude Code treats as an allow, and never 0), with a
 * fixed stderr reason and empty stdout. Every case has a control with the real module.
 *
 * Every guard runs as a real subprocess from a temp copy of a hooks tree (canonical, template and, when
 * not off-rail, deployed), with CLAUDE_PROJECT_DIR, HOME, USERPROFILE and XDG_CONFIG_HOME set under a throwaway
 * root in os.tmpdir().
 */
import { describe, it, expect, afterAll } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isBuiltin } from "node:module";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const CANONICAL = path.join(REPO, "packages", "hooks");
const TEMPLATE = path.join(REPO, "templates", "generic", ".routekit", "hooks");
const DEPLOYED = path.join(REPO, ".routekit", "hooks");
// Off-rail sessions relocate hooks to .routekit/hooks.bak; deployed-copy checks are skipped then.
const offRail = fs.existsSync(path.join(REPO, ".routekit", "hooks.bak"));
const COPIES = [["canonical", CANONICAL], ["template", TEMPLATE]].concat(offRail ? [] : [["deployed", DEPLOYED]]);
const SPAWN_TIMEOUT = 15_000;
const SYNC_TIMEOUT = 60_000;
const SLOW = 900_000;

const HO = "system/hook-output.mjs";
const SA = "lib/cursor-import-stand-aside.mjs";
const CTN = "lib/cursor-tool-name.mjs";
const CP = "system/credential-presence.mjs";
const REDACT = "lib/redact.mjs";
const YAML = "lib/js-yaml.mjs";
const PTC = "lib/project-test-command.mjs";
const SW = "lib/shell-words.mjs";
const RC = "lib/read-classification.mjs";
const SS = "lib/session-state.mjs";
// Static imports of the shared modules at the base tree: a failure in a right-hand module fails the left.
const DEPENDS = { [HO]: [CTN, SA, CP, REDACT], [SA]: [CTN] };
const HO_DEPS = DEPENDS[HO];

const pre = (tool_name, tool_input) => ({ hook_event_name: "PreToolUse", tool_name, tool_input, session_id: "rwt-session" });
// Project modules each guard statically imported at the base tree (@3314872d1), and a payload for a tool
// its registered matcher covers that the intact guard does not answer with exit 2.
const GUARDS = {
  "read/enforce-dendron-note-creation.mjs": { modules: [SA, HO], payload: pre("mcp__rks__dendron_create_note", { filename: "research.x", content: "x" }) },
  "read/enforce-read-provenance.mjs": { modules: [CTN, YAML, RC, SS, REDACT, HO], payload: pre("Read", { file_path: "CLAUDE.md" }) },
  "read/redirect-glob-to-agent.mjs": { modules: [HO], payload: pre("Glob", { pattern: "**/*.md" }) },
  "read/redirect-grep-to-agent.mjs": { modules: [HO, RC], payload: pre("Grep", { pattern: "x" }) },
  "read/redirect-rag-tools-to-agent.mjs": { modules: [HO], payload: pre("mcp__rks__rks_rag_query", { query: "x" }) },
  "read/redirect-read-bash-to-agent.mjs": { modules: [HO, SW], payload: pre("Bash", { command: "git status" }) },
  "read/redirect-read-to-agent.mjs": { modules: [SA, SS, HO], payload: pre("Read", { file_path: "CLAUDE.md" }) },
  "read/redirect-task-explore-to-agent.mjs": { modules: [HO], payload: pre("Task", { subagent_type: "Explore", prompt: "x" }) },
  "read/redirect-webfetch-to-governor.mjs": { modules: [HO], payload: pre("WebFetch", { url: "https://example.com", prompt: "x" }) },
  "read/redirect-websearch-to-agent.mjs": { modules: [HO], payload: pre("WebSearch", { query: "x" }) },
  "write/redirect-bash-to-governor.mjs": { modules: [HO, SW], payload: pre("Bash", { command: "git branch --show-current" }) },
  "write/redirect-dendron-tools-to-agent.mjs": { modules: [HO], payload: pre("mcp__rks__dendron_edit_note", { filename: "x", patches: [] }) },
  "write/redirect-edit-to-governor.mjs": { modules: [HO], payload: pre("Edit", { file_path: "src/app.mjs", old_string: "a", new_string: "b" }) },
  "write/redirect-git-tools-to-agent.mjs": { modules: [HO], payload: pre("mcp__rks__rks_git_commit", { projectId: "x", message: "x" }) },
  "write/redirect-github-tools-to-governor.mjs": { modules: [HO], payload: pre("mcp__github__list_issues", { owner: "o", repo: "r" }) },
  "write/redirect-notebookedit-to-governor.mjs": { modules: [HO], payload: pre("NotebookEdit", { notebook_path: "n.ipynb", new_source: "x" }) },
  "write/redirect-validate-story-to-agent.mjs": { modules: [HO], payload: pre("mcp__rks__rks_validate_story", { problemId: "x" }) },
  "write/enforce-branch-workflow.mjs": { modules: [SA, CTN, YAML, PTC], payload: pre("Bash", { command: "git status" }) },
  "write/enforce-git-workflow.mjs": { modules: [SA, CTN, YAML, PTC], payload: pre("Bash", { command: "git status" }) },
};
const GUARD_RELS = Object.keys(GUARDS);
const HO_GUARDS = GUARD_RELS.filter((rel) => GUARDS[rel].modules.includes(HO));
// Guard x module rows in the direct load-failure matrix for one copy.
const MODULE_ROWS = GUARD_RELS.reduce((n, rel) => n + GUARDS[rel].modules.length, 0);
const DIRECT_STAND_ASIDE = [
  "read/enforce-dendron-note-creation.mjs", "read/redirect-read-to-agent.mjs", "write/enforce-branch-workflow.mjs", "write/enforce-git-workflow.mjs",
];
// Names the guards bind from project modules; none may be called as a member expression.
const BOUND_NAMES = [
  "appendTelemetry", "buildRedirectOutput", "denyWithRedirect", "emitAgentLaunch", "emitGuardrailBump", "emitOutageFallthrough",
  "getProjectId", "hasLlmCredential", "isGuardrailsOff", "isKeyless", "isKeylessNotesTarget", "isResearchAgentOutage", "readHookInput",
  "maskSecretWords", "shouldStandAside", "normalizeToolName", "scanShellWords", "readProjectTestCommand", "resolveGateCommand",
  "runGateCommand", "renderCommand", "commitIsGateExempt", "hasValidProvenance", "recordRead", "getRecentReads", "classifyReadIntent",
  "redactValueSecretsOnly", "isHarnessSessionOutputPath",
];
const STAND_ASIDE_DYNAMIC_IMPORT = /await import\(\s*["']\.\.\/lib\/cursor-import-stand-aside\.mjs["']\s*\)/;
const STATIC_FROM = /^\s*(?:import|export)\s[^(;]*?from\s+["']([^"']+)["']/gm;
const SIDE_EFFECT_IMPORT = /^\s*import\s+["']([^"']+)["']/gm;
const LOAD_FAILURE_TEXT = "could not load";
const FORBIDDEN_ADVICE = /disable|hooks\.bak|guardrails[ _-]?off|RKS_GUARDRAILS/i;
const MARKER = ["rwt", "load", "marker", String(process.pid)].join("-");
const MUTATIONS = {
  deleted: null,
  throws: "throw new Error(\"injected load failure " + MARKER + "\");\n",
  noExport: "export const OTHER = 1;\n",
};
const KINDS = Object.keys(MUTATIONS);
const ENV_EXTRA = { ANTHROPIC_API_KEY: "test-sentinel-not-a-key" };

const tmpDirs = [];
function mkTemp(prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}
afterAll(() => {
  for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
});

const fromRel = (base, rel) => path.join(base, ...rel.split("/"));
const readRel = (base, rel) => fs.readFileSync(fromRel(base, rel), "utf8");
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function staticSpecifiers(src) {
  return [...src.matchAll(STATIC_FROM), ...src.matchAll(SIDE_EFFECT_IMPORT)].map((m) => m[1]);
}

/** A copy of one hooks tree (read, write, system, lib) at dest or a fresh temp dir. Returns its hooks dir. */
function treeCopy(src, dest) {
  const dir = dest ?? path.join(mkTemp("rwt-hooks-"), "hooks");
  for (const sub of ["read", "write", "system", "lib"]) fs.cpSync(path.join(src, sub), path.join(dir, sub), { recursive: true });
  return dir;
}

function makeRoot() {
  const root = mkTemp("rwt-root-");
  fs.writeFileSync(path.join(root, "CLAUDE.md"), "# probe\n");
  fs.mkdirSync(path.join(root, "src"), { recursive: true });
  fs.writeFileSync(path.join(root, "src", "app.mjs"), "export const a = 1;\n");
  return root;
}

/** HOME, USERPROFILE and XDG_CONFIG_HOME under a temp dir; spread last so nothing before it overrides them. */
function tempHomeEnv(home) {
  if (!home.startsWith(fs.realpathSync(os.tmpdir()))) throw new Error("temp home outside os.tmpdir(): " + home);
  return { HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: path.join(home, ".config") };
}

function runHook(file, root, input) {
  const res = spawnSync(process.execPath, [file], {
    cwd: root,
    input: typeof input === "string" ? input : JSON.stringify(input),
    encoding: "utf8",
    env: { PATH: process.env.PATH ?? "", CLAUDE_PROJECT_DIR: root, ...ENV_EXTRA, ...tempHomeEnv(root) },
    timeout: SPAWN_TIMEOUT,
  });
  // The root path and its basename (hooks derive the projectId from it) differ per temp root.
  const scrub = (s) => (s ?? "").split(root).join("<root>").split(path.basename(root)).join("<root>");
  return { error: res.error ? String(res.error) : null, status: res.status, stdout: scrub(res.stdout), stderr: scrub(res.stderr) };
}

/** Applies one mutation to tree/rel, runs fn, and restores the file byte for byte. */
function withMutation(tree, rel, kind, fn) {
  const file = fromRel(tree, rel);
  const saved = fs.readFileSync(file);
  try {
    if (MUTATIONS[kind] === null) fs.rmSync(file);
    else fs.writeFileSync(file, MUTATIONS[kind]);
    return fn();
  } finally {
    fs.writeFileSync(file, saved);
  }
}

/** Modules a guard may name when mod is the mutated one: mod, or a module it loads that imports mod. */
function acceptableNames(guardRel, mod) {
  return [mod, ...GUARDS[guardRel].modules.filter((m) => (DEPENDS[m] ?? []).includes(mod))];
}

function deniedOnLoad(r) {
  return r.error === null && r.status === 2 && r.stdout === "";
}

function stderrProblems(r, guardRel, names) {
  const problems = [];
  if (!r.stderr.includes(path.basename(guardRel, ".mjs"))) problems.push("does not name the hook");
  if (!names.some((n) => r.stderr.includes(n))) problems.push("names none of " + names.join(", "));
  if (!r.stderr.includes(LOAD_FAILURE_TEXT)) problems.push("lacks " + LOAD_FAILURE_TEXT);
  if (!/fail-closed/i.test(r.stderr)) problems.push("lacks fail-closed");
  if (FORBIDDEN_ADVICE.test(r.stderr)) problems.push("carries a disable instruction");
  if (r.stderr.includes(MARKER) || r.stderr.includes("injected load failure")) problems.push("prints thrown text");
  return problems;
}

function statusProblems(r) {
  return deniedOnLoad(r) ? [] : ["status " + r.status + ", stdout " + JSON.stringify(r.stdout.slice(0, 80))];
}

/** Runs every guard x module for one mutation kind in each copy; returns the failures and the run count. */
function directMatrix(kind, copies, check) {
  const failures = [];
  let runs = 0;
  for (const [label, src] of copies) {
    const tree = treeCopy(src);
    const root = makeRoot();
    for (const rel of GUARD_RELS) {
      for (const mod of GUARDS[rel].modules) {
        runs++;
        const r = withMutation(tree, mod, kind, () => runHook(fromRel(tree, rel), root, GUARDS[rel].payload));
        for (const p of check(r, rel, mod)) failures.push(label + " " + rel + " " + mod + " " + kind + ": " + p);
      }
    }
  }
  return { failures, runs };
}

function findFiles(dir, name, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) findFiles(p, name, out);
    else if (e.name === name) out.push(p);
  }
  return out;
}

function telemetryDirsWritten(root) {
  return [path.join(root, ".routekit", "telemetry"), path.join(root, ".rks", "telemetry")]
    .filter((d) => fs.existsSync(d) && fs.readdirSync(d).length > 0);
}

describe("static imports and guarded loads", () => {
  it("the 19 target hooks have builtin-only static imports in every copy", () => {
    const sample = "import fs from \"fs\";\nimport {\n  a,\n  b,\n} from \"../system/hook-output.mjs\";\n";
    expect(staticSpecifiers(sample).sort()).toEqual(["../system/hook-output.mjs", "fs"]);
    expect(staticSpecifiers(sample).filter((s) => !isBuiltin(s))).toEqual(["../system/hook-output.mjs"]);
    expect(GUARD_RELS).toHaveLength(19);
    expect(MODULE_ROWS).toBe(36);
    const failures = [];
    let compared = 0;
    for (const [label, base] of COPIES) {
      for (const rel of GUARD_RELS) {
        compared++;
        for (const s of staticSpecifiers(readRel(base, rel))) if (!isBuiltin(s)) failures.push(label + " " + rel + ": static import " + s);
      }
    }
    expect(compared).toBe(19 * COPIES.length);
    expect(failures).toEqual([]);
  });

  it("each target hook loads its base-tree project modules by await import", () => {
    const failures = [];
    let checked = 0;
    for (const rel of GUARD_RELS) {
      const src = readRel(CANONICAL, rel);
      for (const mod of GUARDS[rel].modules) {
        checked++;
        const re = new RegExp("await import\\(\\s*[\"']\\.\\./" + escapeRe(mod) + "[\"']\\s*\\)");
        if (!re.test(src)) failures.push(rel + ": no await import of ../" + mod);
      }
    }
    for (const rel of DIRECT_STAND_ASIDE) {
      checked++;
      if (!STAND_ASIDE_DYNAMIC_IMPORT.test(readRel(CANONICAL, rel))) failures.push(rel + ": no STAND_ASIDE_DYNAMIC_IMPORT");
    }
    expect(checked).toBe(MODULE_ROWS + DIRECT_STAND_ASIDE.length);
    expect(failures).toEqual([]);
  });

  it("no recorded binding is called as a member expression", () => {
    const failures = [];
    let scanned = 0;
    for (const rel of GUARD_RELS) {
      scanned++;
      const src = readRel(CANONICAL, rel);
      // Positive control: every guard calls at least one recorded name by name.
      if (!BOUND_NAMES.some((n) => src.includes(n + "("))) failures.push(rel + ": calls no recorded name");
      for (const name of BOUND_NAMES) if (src.includes("." + name + "(")) failures.push(rel + ": ." + name + "(");
    }
    expect(scanned).toBe(19);
    expect(failures).toEqual([]);
  });

  it("redirect-bash-to-governor names each relative specifier once, as an await import argument", () => {
    const src = readRel(CANONICAL, "write/redirect-bash-to-governor.mjs");
    // Outside the loop: the hook keeps no non-builtin static import specifier.
    expect(staticSpecifiers(src).filter((s) => !isBuiltin(s))).toEqual([]);
    const SPECS = ["../system/hook-output.mjs", "../lib/shell-words.mjs"];
    const rows = [];
    for (const spec of SPECS) {
      const literal = JSON.stringify(spec);
      rows.push([spec, src.split(literal).length - 1, new RegExp("await import\\(\\s*" + escapeRe(literal) + "\\s*\\)").test(src)]);
    }
    // Asserted after the loop: one row per specifier, each occurring once and as an await import argument.
    expect(rows).toHaveLength(2);
    expect(rows).toEqual(SPECS.map((spec) => [spec, 1, true]));
  });

  it("redirect-read-bash-to-agent stays importable with synchronous exports", async () => {
    const mod = await import(pathToFileURL(fromRel(CANONICAL, "read/redirect-read-bash-to-agent.mjs")).href);
    const EXPORTS = ["classifyBashCommand", "denyReasonFor", "denyOptionsFor"];
    expect(typeof mod.loadProjectAllowConfig).toBe("undefined");
    const exportTypes = [];
    for (const name of EXPORTS) exportTypes.push([name, typeof mod[name]]);
    expect(exportTypes).toHaveLength(3);
    expect(exportTypes).toEqual(EXPORTS.map((name) => [name, "function"]));
    const r = mod.classifyBashCommand("git status", undefined, makeRoot());
    expect(r).not.toBeInstanceOf(Promise);
    expect(r).not.toBeNull();
    expect(typeof r).toBe("object");
  });
});

describe("direct module load failure", () => {
  it("a deleted module exits 2 in every copy", () => {
    expect(directMatrix("deleted", COPIES, statusProblems)).toEqual({ failures: [], runs: MODULE_ROWS * COPIES.length });
  }, SLOW);

  it("a module that throws at evaluation exits 2 in every copy", () => {
    expect(directMatrix("throws", COPIES, statusProblems)).toEqual({ failures: [], runs: MODULE_ROWS * COPIES.length });
  }, SLOW);

  it("a module without the bound exports exits 2 in every copy", () => {
    expect(directMatrix("noExport", COPIES, statusProblems)).toEqual({ failures: [], runs: MODULE_ROWS * COPIES.length });
  }, SLOW);

  it("control: the unmutated copy gives the canonical result and no load-failure text", () => {
    const canonicalTree = treeCopy(CANONICAL);
    const failures = [];
    let runs = 0;
    for (const [label, src] of COPIES) {
      const tree = treeCopy(src);
      for (const rel of GUARD_RELS) {
        runs++;
        const r = runHook(fromRel(tree, rel), makeRoot(), GUARDS[rel].payload);
        const c = runHook(fromRel(canonicalTree, rel), makeRoot(), GUARDS[rel].payload);
        if (r.error !== null) failures.push(label + " " + rel + ": " + r.error);
        if (r.status === 2) failures.push(label + " " + rel + ": control payload exits 2");
        if (r.stderr.includes(LOAD_FAILURE_TEXT)) failures.push(label + " " + rel + ": control prints " + LOAD_FAILURE_TEXT);
        if (r.status !== c.status || r.stdout !== c.stdout) failures.push(label + " " + rel + ": differs from canonical (" + r.status + " vs " + c.status + ")");
      }
    }
    expect(runs).toBe(19 * COPIES.length);
    expect(failures).toEqual([]);
  }, SLOW);

  it("fail-closed stderr names the hook and module and carries no thrown text or disable instruction", () => {
    const results = [];
    for (const kind of KINDS) {
      results.push(directMatrix(kind, [["canonical", CANONICAL]], (r, rel, mod) => stderrProblems(r, rel, acceptableNames(rel, mod))));
    }
    expect(results).toHaveLength(KINDS.length);
    expect(results).toEqual(KINDS.map(() => ({ failures: [], runs: MODULE_ROWS })));
  }, SLOW);

  it("no telemetry is written on a load failure", () => {
    const tree = treeCopy(CANONICAL);
    const failRoot = makeRoot();
    const statuses = [];
    let runs = 0;
    for (const kind of KINDS) {
      for (const rel of GUARD_RELS) {
        for (const mod of GUARDS[rel].modules) {
          runs++;
          const r = withMutation(tree, mod, kind, () => runHook(fromRel(tree, rel), failRoot, GUARDS[rel].payload));
          if (r.status !== 2) statuses.push(rel + " " + mod + " " + kind + ": " + r.status);
        }
      }
    }
    expect(runs).toBe(KINDS.length * MODULE_ROWS);
    expect(statuses).toEqual([]);
    expect(telemetryDirsWritten(failRoot)).toEqual([]);
    expect(findFiles(failRoot, "provenance-blocks.log")).toEqual([]);
    // Positive control: the intact guard denying a Read writes its telemetry record in a sibling root.
    const okRoot = makeRoot();
    const ok = runHook(fromRel(tree, "read/redirect-read-to-agent.mjs"), okRoot, pre("Read", { file_path: "src/app.mjs" }));
    expect(ok.stderr).not.toContain(LOAD_FAILURE_TEXT);
    const dirs = telemetryDirsWritten(okRoot);
    expect(dirs.length).toBeGreaterThan(0);
    const bytes = dirs.flatMap((d) => fs.readdirSync(d).map((f) => fs.readFileSync(path.join(d, f), "utf8"))).join("\n");
    expect(bytes).toContain("redirect-read-to-agent");
  }, SLOW);
});

describe("transitive and stdin load failure", () => {
  it("a failed hook-output dependency exits 2 in every hook-output guard and copy", () => {
    expect(HO_GUARDS).toHaveLength(17);
    const failures = [];
    let runs = 0;
    for (const [label, src] of COPIES) {
      const tree = treeCopy(src);
      const root = makeRoot();
      for (const dep of HO_DEPS) {
        for (const kind of KINDS) {
          for (const rel of HO_GUARDS) {
            runs++;
            const r = withMutation(tree, dep, kind, () => runHook(fromRel(tree, rel), root, GUARDS[rel].payload));
            const names = [HO, ...acceptableNames(rel, dep)];
            if (!deniedOnLoad(r)) failures.push(label + " " + rel + " " + dep + " " + kind + ": status " + r.status);
            else if (!names.some((n) => r.stderr.includes(n))) failures.push(label + " " + rel + " " + dep + " " + kind + ": stderr names none of " + names.join(", "));
          }
        }
      }
      for (const rel of HO_GUARDS) {
        runs++;
        const c = runHook(fromRel(tree, rel), makeRoot(), GUARDS[rel].payload);
        if (c.status === 2 || c.stderr.includes(LOAD_FAILURE_TEXT)) failures.push(label + " " + rel + ": control status " + c.status);
      }
    }
    expect(runs).toBe(COPIES.length * HO_GUARDS.length * (HO_DEPS.length * KINDS.length + 1));
    expect(failures).toEqual([]);
  }, SLOW);

  it("empty and malformed stdin exit 2 when a module fails to load", () => {
    const failures = [];
    let runs = 0;
    for (const [label, src] of COPIES) {
      const tree = treeCopy(src);
      for (const rel of GUARD_RELS) {
        const mod = GUARDS[rel].modules.includes(HO) ? HO : SA;
        for (const input of ["", "{not json"]) {
          runs++;
          const r = withMutation(tree, mod, "deleted", () => runHook(fromRel(tree, rel), makeRoot(), input));
          if (!deniedOnLoad(r)) failures.push(label + " " + rel + " " + JSON.stringify(input) + ": status " + r.status);
          const c = runHook(fromRel(tree, rel), makeRoot(), input);
          if (c.stderr.includes(LOAD_FAILURE_TEXT)) failures.push(label + " " + rel + " " + JSON.stringify(input) + ": control prints " + LOAD_FAILURE_TEXT);
        }
      }
    }
    expect(runs).toBe(COPIES.length * GUARD_RELS.length * 2);
    expect(failures).toEqual([]);
  }, SLOW);
});

describe("relocation and copies", () => {
  it("guarded loads resolve from a tree relocated under hooks.bak", () => {
    const RELOCATED = ["read/redirect-read-to-agent.mjs", "write/redirect-edit-to-governor.mjs"];
    const root = makeRoot();
    const bak = treeCopy(CANONICAL, path.join(root, ".routekit", "hooks.bak"));
    const reference = makeRoot();
    treeCopy(CANONICAL, path.join(reference, ".routekit", "hooks.bak"));
    const canonicalTree = treeCopy(CANONICAL);
    // Outside the loop: the relocated tree holds system/hook-output.mjs before removal.
    expect(fs.existsSync(fromRel(bak, HO))).toBe(true);
    const before = [];
    for (const rel of RELOCATED) {
      const r = runHook(fromRel(bak, rel), root, GUARDS[rel].payload);
      const c = runHook(fromRel(canonicalTree, rel), reference, GUARDS[rel].payload);
      before.push([rel, r.stderr.includes(LOAD_FAILURE_TEXT), r.status, r.stdout, c.status, c.stdout]);
    }
    // Asserted after the loop: no load-failure text, and status and stdout equal the canonical run.
    expect(before).toHaveLength(RELOCATED.length);
    expect(before.map(([rel, loadFailure, status, stdout]) => [rel, loadFailure, status, stdout]))
      .toEqual(before.map(([rel, , , , cStatus, cStdout]) => [rel, false, cStatus, cStdout]));
    fs.rmSync(fromRel(bak, HO));
    expect(fs.existsSync(fromRel(bak, HO))).toBe(false);
    const after = [];
    for (const rel of RELOCATED) {
      const r = runHook(fromRel(bak, rel), root, GUARDS[rel].payload);
      after.push([rel, deniedOnLoad(r), r.stderr.includes(HO)]);
    }
    // Asserted after the loop: each relocated guard denies on load and names system/hook-output.mjs.
    expect(after).toHaveLength(RELOCATED.length);
    expect(after).toEqual(RELOCATED.map((rel) => [rel, true, true]));
  }, 120_000);

  it("template and deployed copies are byte-identical and sync-hooks --check exits 0", () => {
    const mismatched = [];
    let compared = 0;
    for (const [label, base] of COPIES.slice(1)) {
      for (const rel of [...GUARD_RELS, HO]) {
        compared++;
        if (!fs.readFileSync(fromRel(base, rel)).equals(fs.readFileSync(fromRel(CANONICAL, rel)))) mismatched.push(label + " " + rel);
      }
    }
    expect(compared).toBe(20 * (COPIES.length - 1));
    expect(mismatched).toEqual([]);
    if (!offRail) {
      const home = mkTemp("rwt-home-");
      const r = spawnSync(process.execPath, [path.join(REPO, "scripts", "sync-hooks.mjs"), "--check"], {
        cwd: REPO,
        encoding: "utf8",
        timeout: SYNC_TIMEOUT,
        env: { ...process.env, ...tempHomeEnv(home) },
      });
      if (r.error) throw r.error;
      expect(r.status, r.stdout + "\n" + r.stderr).toBe(0);
    }
  }, 90_000);
});
