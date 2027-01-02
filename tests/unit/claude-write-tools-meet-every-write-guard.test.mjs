// backlog.fix.claude-write-tools-meet-every-write-guard
// Every Claude tool that can write a file (Edit, Write, MultiEdit, NotebookEdit) meets the same
// write guards. Hooks run only as spawned node processes against mkdtemp roots; registrations are
// read from the repository files and from buildHookRegistration.
import { describe, it, expect, afterAll } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { canonicalHookPath, resolveHookPath } from "../helpers/hook-path.mjs";
import { isOffRailSession, deployedEqualsCommitted } from "../helpers/off-rail-deployed-hooks.mjs";
import { buildHookRegistration, loadHookManifest } from "../../packages/cli/src/project/bootstrap.mjs";
import { buildCursorHookRegistration } from "../../packages/cli/src/project/cursor-hooks.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const SPAWN_TIMEOUT = 15_000;
const SLOW = 120_000;
const TOOLS = ["Edit", "Write", "MultiEdit", "NotebookEdit"];
const PATH_FIELD = { Edit: "file_path", Write: "file_path", MultiEdit: "file_path", NotebookEdit: "notebook_path" };
const PLAN_SCOPE = canonicalHookPath("write/enforce-plan-scope.mjs", REPO_ROOT);
const REDIRECT_EDIT = canonicalHookPath("write/redirect-edit-to-governor.mjs", REPO_ROOT);
const PROTECT = canonicalHookPath("system/protect-system-files.mjs", REPO_ROOT);
const TELEMETRY = canonicalHookPath("system/track-write-telemetry.mjs", REPO_ROOT);
const HOOK_RELS = [
  "write/enforce-plan-scope.mjs",
  "write/redirect-edit-to-governor.mjs",
  "system/protect-system-files.mjs",
  "system/track-write-telemetry.mjs",
];
const KEYED = { ANTHROPIC_API_KEY: "sk-ant-cwt-dummy-key" };
const IN_SCOPE = "src/in-scope.mjs";
const OUT_OF_SCOPE = "src/out-of-scope.mjs";
const RAW_SECRET = "cwtSecretValue0123456789abcdefABCDEF";

const temps = [];
function mkRoot(prefix) {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  temps.push(d);
  return d;
}
afterAll(() => {
  for (const d of temps) fs.rmSync(d, { recursive: true, force: true });
});
function put(root, rel, body) {
  const p = path.join(root, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, body);
}

function inputFor(tool, p) {
  switch (tool) {
    case "Write": return { file_path: p, content: "x" };
    case "Edit": return { file_path: p, old_string: "a", new_string: "b" };
    case "MultiEdit": return { file_path: p, edits: [{ old_string: "a", new_string: "b" }] };
    case "NotebookEdit": return { notebook_path: p, new_source: "x" };
    default: throw new Error(`unknown tool ${tool}`);
  }
}

function pathlessInputs(tool) {
  const field = PATH_FIELD[tool];
  const base = inputFor(tool, "placeholder.mjs");
  const absent = { ...base };
  delete absent[field];
  return [
    ["absent", absent],
    ["empty", { ...base, [field]: "" }],
    ["non-string", { ...base, [field]: 12345 }],
  ];
}

/** HOME, USERPROFILE and XDG_CONFIG_HOME for a spawned process: a mkdtemp dir under os.tmpdir(), spread LAST. */
function tempHome(home) {
  const tmp = fs.realpathSync(os.tmpdir());
  if (!home.startsWith(tmp + path.sep)) throw new Error(`temp HOME ${home} is not under os.tmpdir()`);
  return { HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: path.join(home, ".config") };
}

/** Spawn a hook once. A spawn error (including a timeout) throws, so it never reads as allow. */
function runHook(hook, root, payload, envExtra = {}) {
  const r = spawnSync(process.execPath, [hook], {
    cwd: root,
    input: JSON.stringify(payload),
    encoding: "utf8",
    env: { PATH: process.env.PATH ?? "", CLAUDE_PROJECT_DIR: root, ...envExtra, ...tempHome(root) },
    timeout: SPAWN_TIMEOUT,
  });
  if (r.error) throw new Error(`hook spawn failed (${path.basename(hook)}): ${r.error.message}`);
  return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}

function parsed(stdout) {
  try {
    return JSON.parse(stdout);
  } catch {
    return null;
  }
}
const decisionOf = (stdout) => parsed(stdout)?.hookSpecificOutput?.permissionDecision ?? null;
const contextOf = (stdout) => String(parsed(stdout)?.hookSpecificOutput?.additionalContext ?? "");

/** deny: exit 2, or exit 0 with a PreToolUse permissionDecision deny. allow: exit 0 and no deny. */
function verdict(r) {
  if (r.status === 2) return "deny";
  if (r.status === 0 && decisionOf(r.stdout) === "deny") return "deny";
  if (r.status === 0) return "allow";
  return `status:${r.status}`;
}

function planRoot() {
  const root = mkRoot("cwt-plan-");
  put(root, ".routekit/scope-policy.yaml", "pre_edit_checks:\n  typecheck: false\n  lint: false\n  imports: false\n");
  put(root, "notes/backlog.fix.sample.md", ["---", 'id: "backlog.fix.sample"', "---", "", "## Target Files", "", `- ${IN_SCOPE}`, ""].join("\n"));
  put(root, ".claude/active-plan.json", JSON.stringify({ backlog_note: "notes/backlog.fix.sample.md", approved_by: "qa-fixture" }));
  return root;
}

function scopedRoot() {
  const root = mkRoot("cwt-scoped-");
  put(root, ".rks/active-scope.json", JSON.stringify({ writeMode: "scoped", allowedFiles: [IN_SCOPE], problemId: "backlog.fix.sample", sessionId: "s1" }));
  return root;
}

function directWrites(root) {
  const dir = path.join(root, ".rks", "telemetry");
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((f) => /^events-.*\.jsonl$/.test(f))
    .flatMap((f) => fs.readFileSync(path.join(dir, f), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)))
    .filter((r) => r.type === "dispatcher.direct_write");
}

function writtenPaths(root) {
  const p = path.join(root, ".rks", "session", "state.json");
  if (!fs.existsSync(p)) return [];
  return (JSON.parse(fs.readFileSync(p, "utf8")).writtenPaths || []).map((w) => String(w.path));
}

function bytesUnder(dir) {
  if (!fs.existsSync(dir)) return "";
  let out = "";
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    out += e.isDirectory() ? bytesUnder(p) : fs.readFileSync(p, "utf8");
  }
  return out;
}

const readJson = (rel) => JSON.parse(fs.readFileSync(path.join(REPO_ROOT, rel), "utf8"));
const commandsIn = (groups, matcher) =>
  (groups || []).filter((g) => g.matcher === matcher).flatMap((g) => (g.hooks || []).map((h) => String(h.command || "")));

const PER_TOOL = ["MultiEdit", "NotebookEdit"];
/** Every group whose matcher names the tool, exactly or as one alternative of a|b. One group per tool per site means exactly one such group, with matcher exactly the tool. */
const groupsNaming = (groups, tool) => (groups || []).filter((g) => String(g.matcher ?? "").split("|").includes(tool));
const matchersNaming = (groups, tool) => groupsNaming(groups, tool).map((g) => g.matcher);
/** The commands of the single group naming the tool; empty when the count is not exactly one. */
function singleGroupCommands(groups, tool) {
  const gs = groupsNaming(groups, tool);
  return gs.length === 1 ? (gs[0].hooks || []).map((h) => String(h.command || "")) : [];
}

/**
 * One group per exact matcher, checked with a count (never a union over groups): for each of MultiEdit and
 * NotebookEdit the event holds exactly one group naming the tool, its matcher is exactly the tool, and that single
 * group holds each hook file with the same command string the site's Edit|Write registration uses.
 */
function perToolProblems(hooks, event, hookFiles) {
  const editWrite = commandsIn(hooks[event], "Edit|Write");
  const problems = [];
  for (const tool of PER_TOOL) {
    const groups = groupsNaming(hooks[event], tool);
    if (groups.length !== 1 || groups[0].matcher !== tool) {
      problems.push(`${event} ${tool}: expected exactly one group with matcher exactly ${tool}, found ${JSON.stringify(groups.map((g) => g.matcher))}`);
      continue;
    }
    const perTool = (groups[0].hooks || []).map((h) => String(h.command || ""));
    for (const file of hookFiles) {
      const expected = editWrite.find((c) => c.endsWith(`/${file}`)) ?? null;
      if (!expected || !perTool.includes(expected)) problems.push(`${event} ${tool}: ${file} (expected ${expected})`);
    }
  }
  return problems;
}

// The commands the pre-existing PreToolUse NotebookEdit group held, measured at @e2cea5ea8 (the only command line
// between .claude/settings.json:365 and the next matcher at :374, and between templates/base/.claude/settings.json:221
// and :230). This story joins that group, so it keeps every one of them.
const SHELL_NOTEBOOKEDIT_PRIOR = ['node "$CLAUDE_PROJECT_DIR"/.routekit/hooks/write/redirect-notebookedit-to-governor.mjs'];
const BASE_NOTEBOOKEDIT_PRIOR = ['node "$CLAUDE_PROJECT_DIR"/.routekit/hooks/redirect-notebookedit-to-governor.mjs'];

const EVENTS = ["PreToolUse", "PostToolUse"];
/** [`<event> <tool>`, matchers naming the tool] for each event and each per-tool name, in order. Asserted after collection. */
function perToolMatcherRows(hooks, events) {
  const rows = [];
  for (const event of events) {
    for (const tool of PER_TOOL) rows.push([`${event} ${tool}`, matchersNaming(hooks[event], tool)]);
  }
  return rows;
}
const expectedRows = (events) => events.flatMap((event) => PER_TOOL.map((tool) => [`${event} ${tool}`, [tool]]));

const CURSOR_PAIRS = ["preToolUse MultiEdit", "preToolUse NotebookEdit", "postToolUse MultiEdit", "postToolUse NotebookEdit"];
/** Every command of each Claude per-tool group needs a Cursor entry; checkedPairs names each pair that had commands to check. */
function cursorCoverage(claudeHooks, cursorHooks) {
  const missing = [];
  const checkedPairs = [];
  for (const [event, cursorEvent] of [["PreToolUse", "preToolUse"], ["PostToolUse", "postToolUse"]]) {
    const entries = (cursorHooks.hooks && cursorHooks.hooks[cursorEvent]) || [];
    for (const tool of PER_TOOL) {
      const cmds = commandsIn(claudeHooks[event], tool);
      if (cmds.length > 0) checkedPairs.push(`${cursorEvent} ${tool}`);
      for (const cmd of cmds) {
        const hit = entries.some((e) => String(e.command).includes(`--matcher '${tool}'`) && String(e.command).endsWith(`-- ${cmd}`));
        if (!hit) missing.push(`${cursorEvent} ${tool}: ${cmd}`);
      }
    }
  }
  return { missing, checkedPairs };
}

describe("enforce-plan-scope meets MultiEdit and NotebookEdit", () => {
  it("refuses MultiEdit and NotebookEdit outside the plan scope exactly as Edit", () => {
    const root = planRoot();
    const seen = {};
    for (const tool of TOOLS) {
      const r = runHook(PLAN_SCOPE, root, { tool_name: tool, tool_input: inputFor(tool, OUT_OF_SCOPE) });
      seen[tool] = { status: r.status, stderr: r.stderr };
    }
    expect(seen.Edit.status).toBe(2);
    expect(seen.Edit.stderr).toContain("outside active plan scope");
    expect(seen).toEqual({ Edit: seen.Edit, Write: seen.Edit, MultiEdit: seen.Edit, NotebookEdit: seen.Edit });
  }, SLOW);

  it("admits all four write tools inside the plan scope", () => {
    const root = planRoot();
    const statuses = {};
    for (const tool of TOOLS) statuses[tool] = runHook(PLAN_SCOPE, root, { tool_name: tool, tool_input: inputFor(tool, IN_SCOPE) }).status;
    expect(statuses).toEqual({ Edit: 0, Write: 0, MultiEdit: 0, NotebookEdit: 0 });
    // Control: the same root refuses an out-of-scope Edit.
    expect(runHook(PLAN_SCOPE, root, { tool_name: "Edit", tool_input: inputFor("Edit", OUT_OF_SCOPE) }).status).toBe(2);
  }, SLOW);

  it("refuses a NotebookEdit whose notebook_path is out of scope though its file_path is in scope", () => {
    const root = planRoot();
    const r = runHook(PLAN_SCOPE, root, { tool_name: "NotebookEdit", tool_input: { notebook_path: OUT_OF_SCOPE, file_path: IN_SCOPE, new_source: "x" } });
    expect(r.status).toBe(2);
    expect(r.stderr).toContain(OUT_OF_SCOPE);
  }, SLOW);

  it("refuses a NotebookEdit whose file_path is out of scope though its notebook_path is in scope", () => {
    const root = planRoot();
    const r = runHook(PLAN_SCOPE, root, { tool_name: "NotebookEdit", tool_input: { notebook_path: IN_SCOPE, file_path: OUT_OF_SCOPE, new_source: "x" } });
    expect(r.status).toBe(2);
    expect(r.stderr).toContain(OUT_OF_SCOPE);
    // Control: the same NotebookEdit carrying only the in-scope notebook_path is admitted.
    expect(runHook(PLAN_SCOPE, root, { tool_name: "NotebookEdit", tool_input: inputFor("NotebookEdit", IN_SCOPE) }).status).toBe(0);
  }, SLOW);
});

describe("redirect-edit-to-governor meets MultiEdit and NotebookEdit", () => {
  it("denies all four write tools an out-of-scope source path with the same Governor redirect", () => {
    const root = mkRoot("cwt-redirect-");
    const seen = {};
    for (const tool of TOOLS) {
      const r = runHook(REDIRECT_EDIT, root, { tool_name: tool, tool_input: inputFor(tool, path.join(root, "src", "foo.mjs")) }, KEYED);
      seen[tool] = { verdict: verdict(r), routed: contextOf(r.stdout).includes("GOVERNOR ROUTING") };
    }
    expect(seen.Edit).toEqual({ verdict: "deny", routed: true });
    expect(seen).toEqual({ Edit: seen.Edit, Write: seen.Edit, MultiEdit: seen.Edit, NotebookEdit: seen.Edit });
  }, SLOW);

  it("passes all four write tools through for a path in the active scope", () => {
    const root = scopedRoot();
    const seen = {};
    for (const tool of TOOLS) seen[tool] = verdict(runHook(REDIRECT_EDIT, root, { tool_name: tool, tool_input: inputFor(tool, path.join(root, IN_SCOPE)) }, KEYED));
    expect(seen).toEqual({ Edit: "allow", Write: "allow", MultiEdit: "allow", NotebookEdit: "allow" });
    // Control: the same root denies an out-of-scope Edit.
    expect(verdict(runHook(REDIRECT_EDIT, root, { tool_name: "Edit", tool_input: inputFor("Edit", path.join(root, OUT_OF_SCOPE)) }, KEYED))).toBe("deny");
  }, SLOW);

  it("applies the memory redirect to all four write tools", () => {
    const root = mkRoot("cwt-memory-");
    const memoryPath = path.join(root, ".claude", "projects", "-x-proj", "memory", "note.md");
    const seen = {};
    for (const tool of TOOLS) {
      const r = runHook(REDIRECT_EDIT, root, { tool_name: tool, tool_input: inputFor(tool, memoryPath) }, KEYED);
      seen[tool] = { verdict: verdict(r), memory: contextOf(r.stdout).includes("/memory"), routed: contextOf(r.stdout).includes("GOVERNOR ROUTING") };
    }
    expect(seen.Edit).toEqual({ verdict: "deny", memory: true, routed: false });
    expect(seen).toEqual({ Edit: seen.Edit, Write: seen.Edit, MultiEdit: seen.Edit, NotebookEdit: seen.Edit });
  }, SLOW);

  it("denies a NotebookEdit whose notebook_path is out of scope though its file_path is in scope", () => {
    const root = scopedRoot();
    const r = runHook(REDIRECT_EDIT, root, { tool_name: "NotebookEdit", tool_input: { notebook_path: path.join(root, OUT_OF_SCOPE), file_path: path.join(root, IN_SCOPE), new_source: "x" } }, KEYED);
    expect(verdict(r)).toBe("deny");
    expect(contextOf(r.stdout)).toContain("GOVERNOR ROUTING");
  }, SLOW);

  it("denies a NotebookEdit whose file_path is out of scope though its notebook_path is in scope", () => {
    const root = scopedRoot();
    const r = runHook(REDIRECT_EDIT, root, { tool_name: "NotebookEdit", tool_input: { notebook_path: path.join(root, IN_SCOPE), file_path: path.join(root, OUT_OF_SCOPE), new_source: "x" } }, KEYED);
    expect(verdict(r)).toBe("deny");
    expect(contextOf(r.stdout)).toContain("GOVERNOR ROUTING");
    // Control: the same NotebookEdit carrying only the allowedFiles notebook_path is allowed.
    expect(verdict(runHook(REDIRECT_EDIT, root, { tool_name: "NotebookEdit", tool_input: inputFor("NotebookEdit", path.join(root, IN_SCOPE)) }, KEYED))).toBe("allow");
  }, SLOW);
});

describe("protect-system-files per-tool path field", () => {
  it("refuses a NotebookEdit whose notebook_path is CLAUDE.md and whose file_path is README.md", () => {
    const root = mkRoot("cwt-protect-");
    const r = runHook(PROTECT, root, { tool_name: "NotebookEdit", tool_input: { notebook_path: "CLAUDE.md", file_path: "README.md", new_source: "" } });
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("CLAUDE.md");
    // Control: README.md alone is not protected.
    expect(runHook(PROTECT, root, { tool_name: "Edit", tool_input: inputFor("Edit", "README.md") }).status).toBe(0);
  }, SLOW);

  it("decides MultiEdit exactly as Edit", () => {
    const root = mkRoot("cwt-protect-multi-");
    const targets = ["CLAUDE.md", ".rks/project.json", "src/app.mjs"];
    const edit = targets.map((p) => verdict(runHook(PROTECT, root, { tool_name: "Edit", tool_input: inputFor("Edit", p) })));
    const multi = targets.map((p) => verdict(runHook(PROTECT, root, { tool_name: "MultiEdit", tool_input: inputFor("MultiEdit", p) })));
    expect(edit).toEqual(["deny", "deny", "allow"]);
    expect(multi).toEqual(edit);
  }, SLOW);

  it("refuses an Edit, Write or MultiEdit carrying only tool_input.path, naming the tool and file_path", () => {
    const root = mkRoot("cwt-protect-path-");
    const seen = {};
    for (const tool of ["Edit", "Write", "MultiEdit"]) {
      for (const p of ["CLAUDE.md", "src/app.mjs"]) {
        const r = runHook(PROTECT, root, { tool_name: tool, tool_input: { path: p } });
        const out = r.stderr + r.stdout;
        seen[`${tool} ${p}`] = [r.status, out.includes(tool), out.includes("file_path")];
      }
    }
    expect(Object.keys(seen)).toHaveLength(6);
    expect(Object.values(seen)).toEqual(Array.from({ length: 6 }, () => [2, true, true]));
  }, SLOW);

  it("still refuses CLAUDE.md through file_path, judges an extra path field, and allows src/app.mjs", () => {
    const root = mkRoot("cwt-protect-own-");
    const cases = [
      ["file_path CLAUDE.md", inputFor("Edit", "CLAUDE.md")],
      ["extra path CLAUDE.md", { ...inputFor("Edit", "src/app.mjs"), path: "CLAUDE.md" }],
      ["file_path src/app.mjs", inputFor("Edit", "src/app.mjs")],
    ];
    const seen = {};
    for (const [label, input] of cases) {
      const r = runHook(PROTECT, root, { tool_name: "Edit", tool_input: input });
      seen[label] = [r.status, (r.stderr + r.stdout).includes("CLAUDE.md")];
    }
    expect(Object.keys(seen)).toHaveLength(3);
    expect(seen).toEqual({ "file_path CLAUDE.md": [2, true], "extra path CLAUDE.md": [2, true], "file_path src/app.mjs": [0, false] });
  }, SLOW);

  it("refuses a NotebookEdit whose file_path is CLAUDE.md and whose notebook_path is notebooks/a.ipynb", () => {
    const root = mkRoot("cwt-protect-converse-");
    const r = runHook(PROTECT, root, { tool_name: "NotebookEdit", tool_input: { file_path: "CLAUDE.md", notebook_path: "notebooks/a.ipynb", new_source: "" } });
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("CLAUDE.md");
    // Control: the same NotebookEdit carrying only notebook_path notebooks/a.ipynb is allowed.
    expect(runHook(PROTECT, root, { tool_name: "NotebookEdit", tool_input: inputFor("NotebookEdit", "notebooks/a.ipynb") }).status).toBe(0);
  }, SLOW);
});

describe("pathless write-tool calls are denied", () => {
  it("enforce-plan-scope denies an absent, empty or non-string path for every write tool", () => {
    const root = planRoot();
    const failures = [];
    const checked = [];
    for (const tool of TOOLS) {
      for (const [label, input] of pathlessInputs(tool)) {
        checked.push(`${tool} ${label}`);
        const r = runHook(PLAN_SCOPE, root, { tool_name: tool, tool_input: input });
        const out = r.stderr + r.stdout;
        if (verdict(r) !== "deny" || !out.includes(tool) || !out.includes(PATH_FIELD[tool])) failures.push(`${tool} ${label}: status ${r.status} ${out.slice(0, 200)}`);
      }
    }
    expect(checked).toHaveLength(12);
    expect(failures).toEqual([]);
    expect(runHook(PLAN_SCOPE, root, { tool_name: "Edit", tool_input: inputFor("Edit", IN_SCOPE) }).status).toBe(0);
  }, SLOW);

  it("redirect-edit-to-governor denies an absent, empty or non-string path for every write tool", () => {
    const root = scopedRoot();
    const failures = [];
    const checked = [];
    for (const tool of TOOLS) {
      for (const [label, input] of pathlessInputs(tool)) {
        checked.push(`${tool} ${label}`);
        const r = runHook(REDIRECT_EDIT, root, { tool_name: tool, tool_input: input }, KEYED);
        const out = r.stdout + r.stderr;
        // The hook's own deny form: exit 0 with a permissionDecision deny (memory-write-redirect.test.mjs expects status 0).
        const jsonDeny = r.status === 0 && decisionOf(r.stdout) === "deny";
        if (!jsonDeny || !out.includes(tool) || !out.includes(PATH_FIELD[tool])) failures.push(`${tool} ${label}: status ${r.status} ${out.slice(0, 200)}`);
      }
    }
    expect(checked).toHaveLength(12);
    expect(failures).toEqual([]);
    expect(verdict(runHook(REDIRECT_EDIT, root, { tool_name: "Edit", tool_input: inputFor("Edit", path.join(root, IN_SCOPE)) }, KEYED))).toBe("allow");
  }, SLOW);

  it("protect-system-files denies an absent, empty or non-string path for every write tool", () => {
    const root = mkRoot("cwt-protect-pathless-");
    const failures = [];
    const checked = [];
    for (const tool of TOOLS) {
      for (const [label, input] of pathlessInputs(tool)) {
        checked.push(`${tool} ${label}`);
        const r = runHook(PROTECT, root, { tool_name: tool, tool_input: input });
        const out = r.stderr + r.stdout;
        if (verdict(r) !== "deny" || !out.includes(tool) || !out.includes(PATH_FIELD[tool])) failures.push(`${tool} ${label}: status ${r.status} ${out.slice(0, 200)}`);
      }
    }
    expect(checked).toHaveLength(12);
    expect(failures).toEqual([]);
    expect(runHook(PROTECT, root, { tool_name: "Edit", tool_input: inputFor("Edit", "src/app.mjs") }).status).toBe(0);
  }, SLOW);

  it("every PreToolUse guard denies a NotebookEdit that carries file_path but no notebook_path", () => {
    const payload = { tool_name: "NotebookEdit", tool_input: { file_path: IN_SCOPE, new_source: "x" } };
    const scoped = scopedRoot();
    const redirectPayload = { tool_name: "NotebookEdit", tool_input: { file_path: path.join(scoped, IN_SCOPE), new_source: "x" } };
    const protectRoot = mkRoot("cwt-protect-nb-");
    const verdicts = {
      planScope: verdict(runHook(PLAN_SCOPE, planRoot(), payload)),
      redirect: verdict(runHook(REDIRECT_EDIT, scoped, redirectPayload, KEYED)),
      protect: verdict(runHook(PROTECT, protectRoot, payload)),
    };
    expect(verdicts).toEqual({ planScope: "deny", redirect: "deny", protect: "deny" });
    // Control: the same NotebookEdit with its own field set is allowed by protect-system-files.
    expect(verdict(runHook(PROTECT, protectRoot, { tool_name: "NotebookEdit", tool_input: inputFor("NotebookEdit", "notebooks/a.ipynb") }))).toBe("allow");
  }, SLOW);
});

describe("every present path field is judged", () => {
  it("all three PreToolUse guards deny a path-only payload for Edit, Write and MultiEdit", () => {
    const scoped = scopedRoot();
    const guards = [
      ["enforce-plan-scope", PLAN_SCOPE, planRoot(), IN_SCOPE, {}],
      ["redirect-edit-to-governor", REDIRECT_EDIT, scoped, path.join(scoped, IN_SCOPE), KEYED],
      ["protect-system-files", PROTECT, mkRoot("cwt-protect-pathonly-"), "src/app.mjs", {}],
    ];
    const controls = {};
    const verdicts = {};
    for (const [name, hook, root, good, env] of guards) {
      for (const tool of ["Edit", "Write", "MultiEdit"]) {
        controls[`${name} ${tool}`] = verdict(runHook(hook, root, { tool_name: tool, tool_input: inputFor(tool, good) }, env));
        verdicts[`${name} ${tool}`] = verdict(runHook(hook, root, { tool_name: tool, tool_input: { path: good } }, env));
      }
    }
    expect(Object.keys(verdicts)).toHaveLength(9);
    expect(Object.values(controls)).toEqual(Array(9).fill("allow"));
    expect(Object.values(verdicts)).toEqual(Array(9).fill("deny"));
  }, SLOW);

  it("each PreToolUse guard denies a call carrying an empty or non-string extra path field", () => {
    const scoped = scopedRoot();
    const guards = [
      ["enforce-plan-scope", PLAN_SCOPE, planRoot(), IN_SCOPE, {}],
      ["redirect-edit-to-governor", REDIRECT_EDIT, scoped, path.join(scoped, IN_SCOPE), KEYED],
      ["protect-system-files", PROTECT, mkRoot("cwt-protect-extra-"), "src/app.mjs", {}],
    ];
    const failures = [];
    const checked = [];
    for (const [name, hook, root, good, env] of guards) {
      for (const tool of TOOLS) {
        const valid = inputFor(tool, good);
        // Control: the call with only its own, valid path field is allowed.
        checked.push(`${name} ${tool} control`);
        const control = verdict(runHook(hook, root, { tool_name: tool, tool_input: valid }, env));
        if (control !== "allow") failures.push(`${name} ${tool} control: ${control}`);
        for (const extra of ["file_path", "notebook_path", "path"].filter((f) => f !== PATH_FIELD[tool])) {
          for (const bad of ["", 12345]) {
            checked.push(`${name} ${tool} ${extra}=${JSON.stringify(bad)}`);
            const v = verdict(runHook(hook, root, { tool_name: tool, tool_input: { ...valid, [extra]: bad } }, env));
            if (v !== "deny") failures.push(`${name} ${tool} ${extra}=${JSON.stringify(bad)}: ${v}`);
          }
        }
      }
    }
    // 3 guards x 4 tools x (1 control + 2 extra fields x 2 bad values) = 60 checks.
    expect(checked).toHaveLength(60);
    expect(failures).toEqual([]);
  }, SLOW);
});

describe("track-write-telemetry records MultiEdit and NotebookEdit", () => {
  it("records a MultiEdit write", () => {
    const root = mkRoot("cwt-tel-multi-");
    const r = runHook(TELEMETRY, root, { hook_event_name: "PostToolUse", tool_name: "MultiEdit", tool_input: inputFor("MultiEdit", path.join(root, "src", "multi.mjs")) });
    expect(r.status).toBe(0);
    const writes = directWrites(root);
    expect(writes).toHaveLength(1);
    expect(writes[0].payload.tool).toBe("MultiEdit");
    expect(writes[0].payload.file).toBe("src/multi.mjs");
    expect(writtenPaths(root).some((p) => p.endsWith(path.join("src", "multi.mjs")))).toBe(true);
  }, SLOW);

  it("records a NotebookEdit write", () => {
    const root = mkRoot("cwt-tel-nb-");
    const r = runHook(TELEMETRY, root, { hook_event_name: "PostToolUse", tool_name: "NotebookEdit", tool_input: inputFor("NotebookEdit", path.join(root, "src", "nb.ipynb")) });
    expect(r.status).toBe(0);
    const writes = directWrites(root);
    expect(writes).toHaveLength(1);
    expect(writes[0].payload.tool).toBe("NotebookEdit");
    expect(writes[0].payload.file).toBe("src/nb.ipynb");
    expect(writtenPaths(root).some((p) => p.endsWith(path.join("src", "nb.ipynb")))).toBe(true);
  }, SLOW);

  it("masks MultiEdit and NotebookEdit content as it masks Write", () => {
    const root = mkRoot("cwt-tel-mask-");
    const secretLine = `API_KEY=${RAW_SECRET}`;
    runHook(TELEMETRY, root, { tool_name: "MultiEdit", tool_input: { file_path: path.join(root, "src", "m.mjs"), edits: [{ old_string: "a", new_string: secretLine }] } });
    runHook(TELEMETRY, root, { tool_name: "NotebookEdit", tool_input: { notebook_path: path.join(root, "src", "n.ipynb"), new_source: secretLine } });
    runHook(TELEMETRY, root, { tool_name: "Write", tool_input: { file_path: path.join(root, "src", "w.mjs"), content: secretLine } });
    expect(directWrites(root).map((w) => w.payload.tool).sort()).toEqual(["MultiEdit", "NotebookEdit", "Write"]);
    expect(bytesUnder(path.join(root, ".rks"))).not.toContain(RAW_SECRET);
  }, SLOW);

  it("records nothing when only tool_input.path holds a valid file", () => {
    const root = mkRoot("cwt-tel-pathonly-");
    const real = path.join(root, "src", "real.mjs");
    const statuses = [];
    for (const tool of ["Edit", "Write", "MultiEdit"]) {
      const rest = { ...inputFor(tool, real) };
      delete rest.file_path;
      for (const own of [undefined, { nested: real }, 12345, ""]) {
        const input = own === undefined ? { ...rest, path: real } : { ...rest, file_path: own, path: real };
        statuses.push(runHook(TELEMETRY, root, { hook_event_name: "PostToolUse", tool_name: tool, tool_input: input }).status);
      }
    }
    expect(statuses).toEqual(Array(12).fill(0));
    expect(directWrites(root)).toEqual([]);
    expect(writtenPaths(root)).toEqual([]);
  }, SLOW);

  it("records exactly one direct_write for each write tool's string own field", () => {
    const counts = {};
    for (const tool of TOOLS) {
      const root = mkRoot("cwt-tel-own-");
      const target = path.join(root, "src", tool === "NotebookEdit" ? "nb.ipynb" : "own.mjs");
      const r = runHook(TELEMETRY, root, { hook_event_name: "PostToolUse", tool_name: tool, tool_input: inputFor(tool, target) });
      counts[tool] = [r.status, directWrites(root).length];
    }
    expect(Object.keys(counts)).toHaveLength(4);
    expect(counts).toEqual({ Edit: [0, 1], Write: [0, 1], MultiEdit: [0, 1], NotebookEdit: [0, 1] });
  }, SLOW);

  it("records nothing for a pathless call", () => {
    const root = mkRoot("cwt-tel-pathless-");
    const statuses = [];
    for (const tool of ["MultiEdit", "NotebookEdit"]) {
      for (const [, input] of pathlessInputs(tool)) statuses.push(runHook(TELEMETRY, root, { tool_name: tool, tool_input: input }).status);
    }
    statuses.push(runHook(TELEMETRY, root, { tool_name: "NotebookEdit", tool_input: { file_path: path.join(root, "src", "x.ipynb"), new_source: "x" } }).status);
    expect(statuses).toEqual([0, 0, 0, 0, 0, 0, 0]);
    expect(directWrites(root)).toEqual([]);
    expect(writtenPaths(root)).toEqual([]);
  }, SLOW);
});

describe("shell .claude/settings.json registration", () => {
  it("registers per-tool MultiEdit and NotebookEdit groups", () => {
    const hooks = readJson(".claude/settings.json").hooks;
    const rows = perToolMatcherRows(hooks, EVENTS);
    expect(rows).toHaveLength(4);
    expect(rows).toEqual(expectedRows(EVENTS));
    expect(perToolProblems(hooks, "PreToolUse", ["redirect-edit-to-governor.mjs", "enforce-plan-scope.mjs"])).toEqual([]);
    expect(perToolProblems(hooks, "PostToolUse", ["track-write-telemetry.mjs"])).toEqual([]);
  });

  it("leaves the existing Edit|Write and NotebookEdit groups in place", () => {
    const hooks = readJson(".claude/settings.json").hooks;
    const names = (event, matcher) => commandsIn(hooks[event], matcher).map((c) => c.split("/").pop());
    expect(hooks.PreToolUse.filter((g) => g.matcher === "Edit|Write")).toHaveLength(2);
    expect(hooks.PostToolUse.filter((g) => g.matcher === "Edit|Write")).toHaveLength(2);
    expect(names("PreToolUse", "Edit|Write")).toEqual(expect.arrayContaining([
      "redirect-edit-to-governor.mjs",
      "enforce-targetfile-scope.mjs",
      "enforce-plan-scope.mjs",
      "enforce-architecture.mjs",
      "enforce-dendron-note-creation.mjs",
    ]));
    // The single PreToolUse NotebookEdit group is the pre-existing one, joined: it keeps every command it held.
    expect(matchersNaming(hooks.PreToolUse, "NotebookEdit")).toEqual(["NotebookEdit"]);
    const joined = singleGroupCommands(hooks.PreToolUse, "NotebookEdit");
    expect(SHELL_NOTEBOOKEDIT_PRIOR.filter((c) => !joined.includes(c))).toEqual([]);
    expect(names("PostToolUse", "Edit|Write")).toEqual(expect.arrayContaining(["check-docs-sync.mjs", "track-write-telemetry.mjs"]));
  });
});

describe("buildHookRegistration per-tool groups", () => {
  const tiered = (rel) => `node "$CLAUDE_PROJECT_DIR"/.routekit/hooks/${rel}`;

  it("adds per-tool groups with the tiered hook paths", () => {
    const reg = buildHookRegistration(loadHookManifest(REPO_ROOT));
    const flat = buildHookRegistration(null);
    const rows = [];
    for (const [label, r] of [["manifest", reg], ["null", flat]]) {
      for (const [key, matchers] of perToolMatcherRows(r, EVENTS)) rows.push([`${label} ${key}`, matchers]);
    }
    expect(rows).toHaveLength(8);
    expect(rows).toEqual(["manifest", "null"].flatMap((label) => expectedRows(EVENTS).map(([key, matchers]) => [`${label} ${key}`, matchers])));
    const tieredMissing = [];
    const tieredChecked = [];
    for (const tool of PER_TOOL) {
      tieredChecked.push(tool);
      const pre = singleGroupCommands(reg.PreToolUse, tool);
      const post = singleGroupCommands(reg.PostToolUse, tool);
      for (const cmd of [tiered("system/protect-system-files.mjs"), tiered("write/enforce-plan-scope.mjs")]) {
        if (!pre.includes(cmd)) tieredMissing.push(`PreToolUse ${tool}: ${cmd}`);
      }
      if (!post.includes(tiered("system/track-write-telemetry.mjs"))) tieredMissing.push(`PostToolUse ${tool}: track-write-telemetry`);
    }
    expect(tieredChecked).toEqual(PER_TOOL);
    expect(tieredMissing).toEqual([]);
    expect(perToolProblems(reg, "PreToolUse", ["protect-system-files.mjs", "enforce-plan-scope.mjs"])).toEqual([]);
    expect(perToolProblems(reg, "PostToolUse", ["track-write-telemetry.mjs"])).toEqual([]);
    expect(perToolProblems(flat, "PreToolUse", ["protect-system-files.mjs", "enforce-plan-scope.mjs"])).toEqual([]);
    expect(perToolProblems(flat, "PostToolUse", ["track-write-telemetry.mjs"])).toEqual([]);
  });

  it("derives Cursor entries for the per-tool groups without throwing", () => {
    const reg = buildHookRegistration(loadHookManifest(REPO_ROOT));
    let cursor = null;
    expect(() => {
      cursor = buildCursorHookRegistration(reg);
    }).not.toThrow();
    const coverage = cursorCoverage(reg, cursor);
    expect(coverage.checkedPairs).toEqual(CURSOR_PAIRS);
    expect(coverage.missing).toEqual([]);
  });
});

describe("template registrations", () => {
  it("templates/base registers the per-tool groups in its own path form", () => {
    const hooks = readJson("templates/base/.claude/settings.json").hooks;
    const rows = perToolMatcherRows(hooks, EVENTS);
    expect(rows).toHaveLength(4);
    expect(rows).toEqual(expectedRows(EVENTS));
    expect(perToolProblems(hooks, "PreToolUse", ["protect-system-files.mjs", "redirect-edit-to-governor.mjs", "enforce-plan-scope.mjs"])).toEqual([]);
    expect(perToolProblems(hooks, "PostToolUse", ["track-write-telemetry.mjs"])).toEqual([]);
    // The single PreToolUse NotebookEdit group is the pre-existing one, joined: it keeps every command it held.
    const joined = singleGroupCommands(hooks.PreToolUse, "NotebookEdit");
    expect(BASE_NOTEBOOKEDIT_PRIOR.filter((c) => !joined.includes(c))).toEqual([]);
  });

  it("templates/generic registers enforce-plan-scope in the per-tool groups", () => {
    const hooks = readJson("templates/generic/.claude/settings.json.template").hooks;
    const rows = perToolMatcherRows(hooks, ["PreToolUse"]);
    expect(rows).toHaveLength(2);
    expect(rows).toEqual(expectedRows(["PreToolUse"]));
    expect(perToolProblems(hooks, "PreToolUse", ["enforce-plan-scope.mjs"])).toEqual([]);
  });
});

describe("hook copy parity", () => {
  it("the three copies of each of the four hooks are byte-identical", () => {
    const drifted = [];
    const compared = [];
    for (const rel of HOOK_RELS) {
      compared.push(rel);
      const canonical = fs.readFileSync(path.join(REPO_ROOT, "packages", "hooks", rel));
      const deployedPath = resolveHookPath(rel, REPO_ROOT);
      const deployed = fs.readFileSync(deployedPath);
      const template = fs.readFileSync(path.join(REPO_ROOT, "templates", "generic", ".routekit", "hooks", rel));
      // backlog.fix.offrail-bash-refuses-env-settings-policy-writes: the system tier stays in .routekit/hooks
      // during an off-rail session, and the rks_guardrails_on hook deploy writes it from packages/hooks. Until
      // then a deployed copy read from .routekit/hooks may still be HEAD's committed copy; any other content
      // is drift. A copy resolved from .routekit/hooks.bak, and every template copy, must equal canonical.
      const offRailHead = () => deployedPath === path.resolve(REPO_ROOT, ".routekit/hooks", rel)
        && isOffRailSession(REPO_ROOT) && deployedEqualsCommitted(REPO_ROOT, rel);
      if (!deployed.equals(canonical) && !offRailHead()) drifted.push(`deployed ${rel}`);
      if (!template.equals(canonical)) drifted.push(`template ${rel}`);
    }
    expect(compared).toEqual(HOOK_RELS);
    expect(drifted).toEqual([]);
    const unaware = HOOK_RELS.filter((rel) => {
      const src = fs.readFileSync(path.join(REPO_ROOT, "packages", "hooks", rel), "utf8");
      return !src.includes("MultiEdit") || !src.includes("notebook_path");
    });
    expect(unaware).toEqual([]);
  });
});

describe("shell Cursor registration", () => {
  it("sync-cursor-hooks --check exits 0 against the repository", () => {
    const home = mkRoot("cwt-home-");
    const r = spawnSync(process.execPath, [path.join(REPO_ROOT, "scripts", "sync-cursor-hooks.mjs"), "--check"], {
      cwd: REPO_ROOT,
      encoding: "utf8",
      env: { PATH: process.env.PATH ?? "", ...tempHome(home) },
      timeout: 30_000,
    });
    expect(r.error).toBeUndefined();
    expect(r.status, `${r.stdout}\n${r.stderr}`).toBe(0);
  }, SLOW);

  it("sync-cursor-hooks --check spawn env is PATH plus the temp HOME triple with no process.env spread", () => {
    const src = fs.readFileSync(fileURLToPath(import.meta.url), "utf8");
    const marker = `it("${"sync-cursor-hooks --check " + "exits 0 against the repository"}"`;
    expect(src.split(marker).length - 1).toBe(1);
    const start = src.indexOf(marker);
    const end = src.indexOf("}, SLOW);", start);
    expect(end).toBeGreaterThan(start);
    const body = src.slice(start, end);
    const envLines = body.split("\n").filter((line) => line.trim().startsWith("env:"));
    expect(envLines).toEqual(['      env: { PATH: process.env.PATH ?? "", ...tempHome(home) },']);
    expect(body).not.toContain("..." + "process.env");
  });

  it("sync-cursor-hooks --check env expression has exactly PATH and the temp HOME triple under os.tmpdir()", () => {
    const home = mkRoot("cwt-home-");
    const env = { PATH: process.env.PATH ?? "", ...tempHome(home) };
    const tmp = fs.realpathSync(os.tmpdir());
    const homeKeys = ["HOME", "USERPROFILE", "XDG_CONFIG_HOME"];
    const outside = homeKeys.filter((k) => !String(env[k]).startsWith(tmp + path.sep));
    expect(Object.keys(env).sort()).toEqual(["HOME", "PATH", "USERPROFILE", "XDG_CONFIG_HOME"]);
    expect(homeKeys).toHaveLength(3);
    expect(outside).toEqual([]);
  });

  it("sync-cursor-hooks --check env expression passes no runner credentials to a spawned process", () => {
    const CREDS = { ANTHROPIC_API_KEY: "sk-ant-cwt-env-probe", OPENAI_API_KEY: "sk-cwt-env-probe", RKS_SUBSCRIPTION_CREDENTIAL: "1" };
    const credKeys = Object.keys(CREDS);
    const probe = (env) => {
      const r = spawnSync(process.execPath, ["-e", "process.stdout.write(JSON.stringify(Object.keys(process.env)))"], {
        encoding: "utf8",
        env,
        timeout: SPAWN_TIMEOUT,
      });
      if (r.error) throw new Error(`env probe spawn failed: ${r.error.message}`);
      return { status: r.status, keys: r.status === 0 ? JSON.parse(r.stdout) : [], stderr: r.stderr ?? "" };
    };
    const saved = Object.fromEntries(credKeys.map((k) => [k, process.env[k]]));
    Object.assign(process.env, CREDS);
    let minimal;
    let control;
    try {
      const home = mkRoot("cwt-home-");
      minimal = probe({ PATH: process.env.PATH ?? "", ...tempHome(home) });
      control = probe({ PATH: process.env.PATH ?? "", ...CREDS, ...tempHome(home) });
    } finally {
      for (const k of credKeys) {
        if (saved[k] === undefined) delete process.env[k];
        else process.env[k] = saved[k];
      }
    }
    expect(minimal.status, minimal.stderr).toBe(0);
    expect(control.status, control.stderr).toBe(0);
    expect(credKeys).toHaveLength(3);
    expect(credKeys.filter((k) => minimal.keys.includes(k))).toEqual([]);
    expect(credKeys.filter((k) => control.keys.includes(k))).toEqual(credKeys);
  });

  it("repository .cursor/hooks.json carries the per-tool entries", () => {
    const claude = readJson(".claude/settings.json").hooks;
    const cursor = readJson(".cursor/hooks.json");
    const coverage = cursorCoverage(claude, cursor);
    expect(coverage.checkedPairs).toEqual(CURSOR_PAIRS);
    expect(coverage.missing).toEqual([]);
  });
});

describe("bootstrap #33585 comment", () => {
  it("records #33585 as ruled out and keeps the no-re-collapse instruction", () => {
    const src = fs.readFileSync(path.join(REPO_ROOT, "packages", "cli", "src", "project", "bootstrap.mjs"), "utf8");
    const exportIdx = src.indexOf("export const AGENT_PROVENANCE_TOOLS");
    expect(exportIdx).toBeGreaterThan(-1);
    expect(src).not.toContain("issue #33585: an `a|b|c` matcher binds only its FIRST alternative");
    expect(src).not.toContain("The previous 12-way alternation therefore fired only for rks_agent_run");
    const misplaced = ["#33585", "research.2026.12.19.hook-matcher-alternation", "extract-agent-result-harness-shape", "Do NOT re-collapse"].filter((phrase) => {
      const idx = src.indexOf(phrase);
      return idx < 0 || idx > exportIdx;
    });
    expect(misplaced).toEqual([]);
  });
});

describe("posttooluse test header #33585 comment", () => {
  it("records #33585 as ruled out in the header comments and keeps the describe title", () => {
    const src = fs.readFileSync(path.join(REPO_ROOT, "tests", "unit", "posttooluse-mcp-matcher-registration.test.mjs"), "utf8");
    const stale = [
      "under Claude Code issue #33585, is the one thing the real",
      "PostToolUse matcher binds only its FIRST alternative",
      "writes a permanently dead provenance hook",
    ].filter((phrase) => src.includes(phrase));
    expect(stale).toEqual([]);
    expect(src).toContain("research.2026.12.19.hook-matcher-alternation");
    // Left unchanged: the frozen-inventory comment and the pinned describe title.
    expect(src).toContain(".claude/settings.json immediately BEFORE the #33585 matcher split");
    expect(src).toContain("describe('PostToolUse MCP matcher registration (#33585 alternation split)'");
  });
});
