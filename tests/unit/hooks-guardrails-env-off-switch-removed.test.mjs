/**
 * backlog.fix.hooks-guardrails-env-off-switch-removed
 *
 * RKS_GUARDRAILS=off in the hook process environment used to make 15 redirect hooks and 4 enforce
 * hooks exit 0 and allow every call. The governed way off-rail is rks_guardrails_off, which relocates
 * the read and write hooks to hooks.bak: a hook that runs is on. These tests pin that each hook gives
 * the same decision with RKS_GUARDRAILS=off as with it unset on a call it governs, and that no copy of
 * the hook trees reads the variable.
 *
 * Every hook spawn uses the canonical packages/hooks copy, a fresh fs.mkdtempSync root under
 * os.tmpdir() (HOME and XDG_CONFIG_HOME inside it, removed in afterAll) and an explicit spawnSync
 * timeout. A spawn error throws, so a timeout can never read as a matching decision. Loops collect
 * their results and each test asserts once after the loop.
 *
 * Run:
 *   npx vitest run --config vitest.config.unit.mjs tests/unit/hooks-guardrails-env-off-switch-removed.test.mjs
 */
import { describe, it, expect, afterAll } from "vitest";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  isOffRailSession,
  committedDeployedHook,
  deployedEqualsCommitted,
  offRailSyncCheckProblems,
  DEPLOYED_DRIFT_PREFIX,
} from "../helpers/off-rail-deployed-hooks.mjs";
import * as offRailHelper from "../helpers/off-rail-deployed-hooks.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const CANONICAL = path.join(REPO_ROOT, "packages", "hooks");
const TEMPLATE = path.join(REPO_ROOT, "templates", "generic", ".routekit", "hooks");
const DEPLOYED = path.join(REPO_ROOT, ".routekit", "hooks");
const BAK = path.join(REPO_ROOT, ".routekit", "hooks.bak");
// During an off-rail session (isOffRailSession: .routekit/hooks.bak and .rks/active-scope.json present;
// CI is not consulted) rks_guardrails_off has relocated the deployed read and write tiers to .routekit/hooks.bak,
// and the deployed system tier is rewritten only by rks_guardrails_on's hook deploy. TREES are the trees
// whose every copy must already carry the change; the deployed tree joins them in CI and outside an
// off-rail session. During one it is still checked: the scans below walk it and tolerate a hit only in a
// deployed file byte-equal to HEAD, and the byte-identity case asserts the off-rail layout.
const offRail = isOffRailSession(REPO_ROOT);
const TREES = [["canonical", CANONICAL], ["template", TEMPLATE]].concat(offRail ? [] : [["deployed", DEPLOYED]]);
const SCANNED = [["canonical", CANONICAL], ["template", TEMPLATE], ["deployed", DEPLOYED]];
/** A scan hit is tolerated only off-rail, only in the deployed tree, and only for a file equal to HEAD. */
const toleratedHit = (label, tree, file) =>
  offRail && label === "deployed" && deployedEqualsCommitted(REPO_ROOT, path.relative(tree, file));
const EDITED = [
  "system/hook-output.mjs",
  "read/enforce-orchestration.mjs",
  "read/enforce-rag-discovery.mjs",
  "read/enforce-rag-for-search.mjs",
  "read/enforce-read-provenance.mjs",
];
const DOC = path.join(REPO_ROOT, "notes", "docs.hooks-inventory.md");
const SPAWN_TIMEOUT = 30_000;
const SLOW = 300_000;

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

function writeFile(root, rel, text) {
  const abs = fromRel(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, text);
}

// The keyed state for the rag case. The value is joined at run time, so no line of this file is a
// credential-shaped literal that the ship review's security patterns would match.
const FAKE_CREDENTIAL = ["sk", "ant", "test", "not", "real"].join("-");
const KEYED = { ANTHROPIC_API_KEY: FAKE_CREDENTIAL };
const SESSION = "env-off-switch-session";
const claudeBash = (command) => ({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command }, session_id: SESSION });

// The 15 hooks that call isGuardrailsOff(), each with a payload it refuses with the variable unset.
const REDIRECT_CASES = [
  { rel: "read/redirect-glob-to-agent.mjs", payload: { tool_name: "Glob", tool_input: { pattern: "**/*.ts", path: "src" } } },
  { rel: "read/redirect-grep-to-agent.mjs", payload: { tool_name: "Grep", tool_input: { pattern: "foo", path: "src" } } },
  { rel: "read/redirect-rag-tools-to-agent.mjs", payload: { tool_name: "mcp__rks__rks_rag_query", tool_input: { projectId: "test-project", query: "test query" } }, env: KEYED },
  { rel: "read/redirect-read-bash-to-agent.mjs", payload: { tool_name: "Bash", tool_input: { command: "cat a.md; rm -rf b" } } },
  {
    rel: "read/redirect-read-to-agent.mjs",
    payload: { tool_name: "Read", tool_input: { file_path: "notes/some-explore.md" } },
    setup: (root) => writeFile(root, "notes/some-explore.md", "# x\n"),
  },
  { rel: "read/redirect-task-explore-to-agent.mjs", payload: { tool_name: "Task", tool_input: { subagent_type: "Explore", description: "look around", prompt: "find the thing" } } },
  { rel: "read/redirect-webfetch-to-governor.mjs", payload: { tool_name: "WebFetch", tool_input: { url: "https://example.com", prompt: "x" } } },
  { rel: "read/redirect-websearch-to-agent.mjs", payload: { tool_name: "WebSearch", tool_input: { query: "test search" } } },
  { rel: "write/redirect-bash-to-governor.mjs", payload: { tool_name: "Bash", tool_input: { command: "gh pr merge 5" } } },
  { rel: "write/redirect-dendron-tools-to-agent.mjs", payload: { tool_name: "mcp__rks__dendron_create_note", tool_input: { projectId: "test-project", name: "test-note" } } },
  {
    rel: "write/redirect-edit-to-governor.mjs",
    payload: { tool_name: "Edit", tool_input: { file_path: "src/app.mjs", old_string: "a", new_string: "b" } },
    setup: (root) => writeFile(root, "src/app.mjs", "export const a = 1;\n"),
  },
  { rel: "write/redirect-git-tools-to-agent.mjs", payload: { tool_name: "mcp__rks__rks_git_commit", tool_input: { projectId: "test-project", message: "test commit" } } },
  { rel: "write/redirect-github-tools-to-governor.mjs", payload: { tool_name: "mcp__github__push_files", tool_input: { branch: "main", files: [] } } },
  { rel: "write/redirect-notebookedit-to-governor.mjs", payload: { tool_name: "NotebookEdit", tool_input: { notebook_path: "n.ipynb", new_source: "x" } } },
  { rel: "write/redirect-validate-story-to-agent.mjs", payload: { tool_name: "mcp__rks__rks_validate_story", tool_input: { projectId: "test-project", problemId: "backlog.test" } } },
];

// The 4 read hooks that tested process.env.RKS_GUARDRAILS inline; each exits 2 on its payload when unset.
const ENFORCE_CASES = [
  {
    rel: "read/enforce-orchestration.mjs",
    payload: { tool_name: "Read", tool_input: { file_path: "notes/x.md" } },
    setup: (root) => {
      writeFile(root, ".routekit/enforcement.yaml", "knowledge_paths:\n  - \"^notes/\"\n");
      writeFile(root, "notes/x.md", "a\n");
    },
  },
  { rel: "read/enforce-rag-discovery.mjs", payload: claudeBash("find . -name x") },
  { rel: "read/enforce-rag-for-search.mjs", payload: claudeBash("grep foo src/") },
  { rel: "read/enforce-read-provenance.mjs", payload: claudeBash("git show HEAD") },
];

const ALL_CASES = REDIRECT_CASES.concat(ENFORCE_CASES);

const STRIPPED = [
  "ANTHROPIC_API_KEY", "OPENAI_API_KEY", "RKS_SUBSCRIPTION_CREDENTIAL", "RKS_GUARDRAILS", "CLAUDE_PROJECT_DIR",
  "ROUTEKIT_PROJECT_ROOT", "CURSOR_PROJECT_DIR", "RKS_CURSOR_NATIVE_HOOK", "PAGER",
];

/** Hermetic env for one spawn. variant is "unset", "on" or "off". */
function hookEnv(root, home, caseEnv, variant) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (k.startsWith("GIT_") || STRIPPED.includes(k)) continue;
    env[k] = v;
  }
  Object.assign(env, caseEnv ?? {}, {
    CLAUDE_PROJECT_DIR: root,
    ROUTEKIT_PROJECT_ROOT: root,
    RKS_PROJECT_ID: "test-project",
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: path.join(home, ".config"),
    GIT_CONFIG_NOSYSTEM: "1",
  });
  if (variant !== "unset") env.RKS_GUARDRAILS = variant;
  return env;
}

/** pass: exit 0, empty stdout. deny: exit 0 with permissionDecision deny. exit-2: exit 2. */
function classify(r) {
  const stdout = (r.stdout ?? "").trim();
  if (r.status === 2) return "exit-2";
  if (r.status === 0 && stdout === "") return "pass";
  let out = null;
  try { out = JSON.parse(stdout); } catch { return `unparsed:${r.status}`; }
  const decision = out?.hookSpecificOutput?.permissionDecision ?? "";
  if (r.status === 0 && decision === "deny") return "deny";
  return `other:${r.status}:${decision}`;
}

/** Runs one case in a fresh root under one RKS_GUARDRAILS variant and returns its decision. */
function decide(c, variant) {
  const root = mkTemp("rks-env-off-root-");
  fs.mkdirSync(path.join(root, ".rks"), { recursive: true });
  if (c.setup) c.setup(root);
  const home = mkTemp("rks-env-off-home-");
  const r = spawnSync(process.execPath, [fromRel(CANONICAL, c.rel)], { cwd: root, input: JSON.stringify(c.payload), encoding: "utf8", env: hookEnv(root, home, c.env, variant), timeout: SPAWN_TIMEOUT });
  if (r.error) throw r.error;
  return classify(r);
}

function listMjs(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) listMjs(p, out);
    else if (e.name.endsWith(".mjs")) out.push(p);
  }
  return out;
}

describe("RKS_GUARDRAILS=off is not an off switch for the read and write hooks", () => {
  it("each of the 15 redirect hooks refuses its governed call with RKS_GUARDRAILS=off exactly as with it unset", () => {
    const rows = REDIRECT_CASES.map((c) => [c.rel, decide(c, "unset"), decide(c, "off")]);
    expect(REDIRECT_CASES).toHaveLength(15);
    // Positive control: with the variable unset every payload is refused, so equality is not vacuous.
    expect(rows.map(([rel, unset]) => [rel, unset === "pass" ? "pass" : "refused"])).toEqual(REDIRECT_CASES.map((c) => [c.rel, "refused"]));
    expect(rows.map(([rel, , off]) => [rel, off])).toEqual(rows.map(([rel, unset]) => [rel, unset]));
  }, SLOW);

  it("each of the 4 enforce hooks exits 2 on its governed call with RKS_GUARDRAILS=off as with it unset", () => {
    const rows = ENFORCE_CASES.map((c) => [c.rel, decide(c, "unset"), decide(c, "off")]);
    expect(ENFORCE_CASES).toHaveLength(4);
    expect(rows).toEqual(ENFORCE_CASES.map((c) => [c.rel, "exit-2", "exit-2"]));
  }, SLOW);

  it("with RKS_GUARDRAILS=on each of the 19 hooks gives the same decision as with it unset", () => {
    const rows = ALL_CASES.map((c) => [c.rel, decide(c, "unset"), decide(c, "on")]);
    expect(ALL_CASES).toHaveLength(19);
    expect(rows.map(([rel, , on]) => [rel, on])).toEqual(rows.map(([rel, unset]) => [rel, unset]));
    expect(rows.filter(([, unset]) => unset === "pass")).toEqual([]);
  }, SLOW);
});

describe("the hook trees no longer read RKS_GUARDRAILS", () => {
  it("no .mjs file in any hook tree contains RKS_GUARDRAILS", () => {
    const hits = [];
    const counts = [];
    for (const [label, tree] of SCANNED) {
      const files = listMjs(tree);
      counts.push([label, files.some((f) => f.endsWith(path.join("system", "hook-output.mjs")))]);
      for (const f of files) {
        if (!fs.readFileSync(f, "utf8").includes("RKS_GUARDRAILS")) continue;
        if (!toleratedHit(label, tree, f)) hits.push(path.relative(REPO_ROOT, f));
      }
    }
    // Positive control: each walk reached the tree's system/hook-output.mjs (the system tier is never
    // relocated, so the deployed walk reaches it off-rail too).
    expect(counts).toEqual(SCANNED.map(([label]) => [label, true]));
    expect(hits).toEqual([]);
  });

  it("no file in any hook tree holds the line // Check guardrails escape hatch", () => {
    const hits = [];
    let scanned = 0;
    for (const [label, tree] of SCANNED) {
      for (const f of listMjs(tree)) {
        scanned++;
        const lines = fs.readFileSync(f, "utf8").split("\n");
        if (!lines.some((l) => l.trim() === "// Check guardrails escape hatch")) continue;
        if (!toleratedHit(label, tree, f)) hits.push(path.relative(REPO_ROOT, f));
      }
    }
    expect(scanned).toBeGreaterThan(0);
    expect(hits).toEqual([]);
  });

  it("system/hook-output.mjs and the four read enforce hooks are byte-identical across the hook trees", () => {
    const mismatches = [];
    for (const rel of EDITED) {
      const canonical = fs.readFileSync(fromRel(CANONICAL, rel));
      for (const [label, tree] of TREES) {
        if (!fs.readFileSync(fromRel(tree, rel)).equals(canonical)) mismatches.push(`${label} ${rel}`);
      }
    }
    // Off-rail the deployed tree is not in TREES and is checked here instead: its system/hook-output.mjs
    // equals HEAD's committed bytes exactly, and each read enforce hook sits under
    // .routekit/hooks.bak/read, not under .routekit/hooks/read, byte-equal to HEAD's committed
    // .routekit/hooks/read copy: rks_guardrails_off moves the deployed copy and sync-hooks does not rewrite it.
    // @see backlog.fix.offrail-deployed-hook-witnesses-session-state
    const READS = EDITED.filter((rel) => rel.startsWith("read/"));
    const offRailRows = [];
    if (offRail) {
      offRailRows.push(["system/hook-output.mjs", deployedEqualsCommitted(REPO_ROOT, "system/hook-output.mjs")]);
      for (const rel of READS) {
        const relocated = fromRel(BAK, rel);
        const relocatedExists = fs.existsSync(relocated);
        offRailRows.push([
          rel,
          fs.existsSync(fromRel(DEPLOYED, rel)),
          relocatedExists,
          relocatedExists && fs.readFileSync(relocated).equals(committedDeployedHook(REPO_ROOT, rel)),
        ]);
      }
    }
    const expectedOffRail = [["system/hook-output.mjs", true]].concat(READS.map((rel) => [rel, false, true, true]));
    expect(READS).toHaveLength(4);
    expect(TREES.length).toBe(offRail ? 2 : 3);
    expect(mismatches).toEqual([]);
    expect(offRailRows).toEqual(offRail ? expectedOffRail : []);
  });

  it("isGuardrailsOff() returns false in every copy of system/hook-output.mjs whatever RKS_GUARDRAILS holds", async () => {
    const saved = process.env.RKS_GUARDRAILS;
    const results = [];
    try {
      for (const [label, tree] of TREES) {
        const mod = await import(pathToFileURL(fromRel(tree, "system/hook-output.mjs")).href);
        process.env.RKS_GUARDRAILS = "off";
        const off = mod.isGuardrailsOff();
        process.env.RKS_GUARDRAILS = "on";
        const on = mod.isGuardrailsOff();
        delete process.env.RKS_GUARDRAILS;
        const unset = mod.isGuardrailsOff();
        results.push([label, typeof mod.isGuardrailsOff, off, on, unset]);
      }
    } finally {
      if (saved === undefined) delete process.env.RKS_GUARDRAILS;
      else process.env.RKS_GUARDRAILS = saved;
    }
    expect(results).toEqual(TREES.map(([label]) => [label, "function", false, false, false]));
  });

  it("the doc comment directly above isGuardrailsOff does not call it an escape hatch, in every copy", () => {
    const rows = TREES.map(([label, tree]) => {
      const src = fs.readFileSync(fromRel(tree, "system/hook-output.mjs"), "utf8");
      const fnAt = src.indexOf("export function isGuardrailsOff(");
      const docAt = fnAt === -1 ? -1 : src.lastIndexOf("/**", fnAt);
      const doc = docAt === -1 ? "" : src.slice(docAt, fnAt);
      return [label, fnAt > -1, docAt > -1, /escape hatch/i.test(doc)];
    });
    expect(rows).toEqual(TREES.map(([label]) => [label, true, true, false]));
  });
});

describe("documentation", () => {
  // notes/docs.hooks-inventory.md may be absent on the public mirror; wherever it is present this runs.
  it.skipIf(!fs.existsSync(DOC))("docs.hooks-inventory marks both RKS_GUARDRAILS=off examples as removed and names rks_guardrails_off", () => {
    const lines = fs.readFileSync(DOC, "utf8").split("\n");
    const bypassAt = lines.findIndex((l) => l.startsWith("**Bypass:**"));
    const perSessionAt = lines.findIndex((l) => l.trim() === "### Per-Session");
    const bypassLine = bypassAt === -1 ? "" : lines[bypassAt];
    const perSessionPara = perSessionAt === -1 ? "" : (lines.slice(perSessionAt + 1).find((l) => l.trim() !== "") ?? "");
    const check = (text) => [text.includes("RKS_GUARDRAILS=off"), text.includes("has no effect"), text.includes("rks_guardrails_off")];
    expect([bypassAt > -1, perSessionAt > -1]).toEqual([true, true]);
    expect(check(bypassLine)).toEqual([true, true, true]);
    expect(check(perSessionPara)).toEqual([true, true, true]);
  });
});

// CI never takes the off-rail branch, so the tolerance itself is exercised here against throwaway roots.
describe("the off-rail tolerance helper (tests/helpers/off-rail-deployed-hooks.mjs)", () => {
  /** Runs git in a throwaway repository with a hermetic HOME and no inherited GIT_* variables; any failure throws. */
  function git(root, home, args) {
    const env = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (!k.startsWith("GIT_")) env[k] = v;
    }
    Object.assign(env, { HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: path.join(home, ".config"), GIT_CONFIG_NOSYSTEM: "1" });
    const r = spawnSync("git", ["-c", "user.name=rks-test", "-c", "user.email=rks-test@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd: root, env, encoding: "utf8", timeout: SPAWN_TIMEOUT });
    if (r.error) throw r.error;
    if (r.status !== 0) throw new Error(`git ${args.join(" ")} exited ${r.status}: ${r.stderr}`);
  }

  /** A repository whose HEAD holds .routekit/hooks/system/a.mjs and b.mjs; b.mjs is then changed on disk. */
  function seedRepo() {
    const root = mkTemp("rks-env-off-git-");
    const home = mkTemp("rks-env-off-git-home-");
    writeFile(root, ".routekit/hooks/system/a.mjs", "export const a = 1;\n");
    writeFile(root, ".routekit/hooks/system/b.mjs", "export const b = 1;\n");
    git(root, home, ["init", "-q"]);
    git(root, home, ["add", "-A"]);
    git(root, home, ["commit", "-q", "-m", "seed"]);
    writeFile(root, ".routekit/hooks/system/b.mjs", "export const b = 2;\n");
    return root;
  }

  it("isOffRailSession is true exactly when .routekit/hooks.bak and .rks/active-scope.json are both present, whatever CI holds", () => {
    const root = mkTemp("rks-env-off-markers-");
    const bak = path.join(root, ".routekit", "hooks.bak");
    const scope = path.join(root, ".rks", "active-scope.json");
    const ciStates = [["CI unset", undefined], ["CI=true", "true"], ["CI empty", ""]];
    const states = [];
    const saved = process.env.CI;
    try {
      for (const [label, value] of ciStates) {
        if (value === undefined) delete process.env.CI;
        else process.env.CI = value;
        fs.rmSync(bak, { recursive: true, force: true });
        fs.rmSync(scope, { force: true });
        states.push([label, "neither", isOffRailSession(root)]);
        fs.mkdirSync(bak, { recursive: true });
        states.push([label, "hooks.bak only", isOffRailSession(root)]);
        fs.rmSync(bak, { recursive: true, force: true });
        writeFile(root, ".rks/active-scope.json", "{}\n");
        states.push([label, "active-scope.json only", isOffRailSession(root)]);
        fs.mkdirSync(bak, { recursive: true });
        states.push([label, "both", isOffRailSession(root)]);
      }
    } finally {
      if (saved === undefined) delete process.env.CI;
      else process.env.CI = saved;
    }
    expect(states).toEqual(ciStates.flatMap(([label]) => [
      [label, "neither", false],
      [label, "hooks.bak only", false],
      [label, "active-scope.json only", false],
      [label, "both", true],
    ]));
  });

  it("offRailSyncCheckProblems accepts a failing --check only for deployed drift on files byte-equal to HEAD", () => {
    const root = seedRepo();
    const count = (status, lines) => offRailSyncCheckProblems(root, { status, stderr: lines.map((l) => l + "\n").join("") }).length;
    const drift = (f) => DEPLOYED_DRIFT_PREFIX + f;
    const rows = [
      ["exit 0", count(0, [])],
      ["deployed drift on a file equal to HEAD", count(1, [drift("system/a.mjs")])],
      ["deployed drift on a file that differs from HEAD", count(1, [drift("system/b.mjs")])],
      ["canonical-template line", count(1, ["DRIFT: [canonical\u2194template] content differs: system/a.mjs"])],
      ["deployed orphan line", count(1, ["DRIFT: [.routekit/hooks] orphan (deployed-only, no packages/hooks source): system/a.mjs"])],
      ["template tree line", count(1, ["DRIFT: [templates/generic/.routekit/hooks] content drift (deployed != packages/hooks): system/a.mjs"])],
      ["tolerated line beside a refused line", count(1, [drift("system/a.mjs"), "DRIFT: [canonical\u2194template] missing from dest: system/a.mjs"])],
      ["exit 1 with an empty stderr", count(1, [])],
      ["exit 2", count(2, [drift("system/a.mjs")])],
      ["spawn error", offRailSyncCheckProblems(root, { status: null, stderr: "", error: new Error("spawnSync node ETIMEDOUT") }).length],
    ];
    expect(rows).toEqual([
      ["exit 0", 0],
      ["deployed drift on a file equal to HEAD", 0],
      ["deployed drift on a file that differs from HEAD", 1],
      ["canonical-template line", 1],
      ["deployed orphan line", 1],
      ["template tree line", 1],
      ["tolerated line beside a refused line", 1],
      ["exit 1 with an empty stderr", 1],
      ["exit 2", 1],
      ["spawn error", 1],
    ]);
  }, SLOW);

  it("deployedEqualsCommitted accepts only HEAD bytes, rejects a deployed copy equal to a canonical that differs from HEAD, and a failed HEAD lookup throws", () => {
    const root = seedRepo();
    writeFile(root, "packages/hooks/system/a.mjs", "export const a = 9;\n");
    writeFile(root, "packages/hooks/system/b.mjs", "export const b = 2;\n");
    writeFile(root, ".routekit/hooks/system/untracked.mjs", "export const u = 1;\n");
    const rows = [
      ["deployed equals HEAD, canonical differs", deployedEqualsCommitted(root, "system/a.mjs")],
      ["deployed equals canonical, not HEAD", deployedEqualsCommitted(root, "system/b.mjs")],
    ];
    writeFile(root, "packages/hooks/system/b.mjs", "export const b = 3;\n");
    rows.push(["deployed equals neither", deployedEqualsCommitted(root, "system/b.mjs")]);
    let lookupError = null;
    try {
      deployedEqualsCommitted(root, "system/untracked.mjs");
    } catch (err) {
      lookupError = err;
    }
    expect(rows).toEqual([
      ["deployed equals HEAD, canonical differs", true],
      ["deployed equals canonical, not HEAD", false],
      ["deployed equals neither", false],
    ]);
    expect(lookupError).toBeInstanceOf(Error);
    expect(Object.keys(offRailHelper)).toContain("deployedEqualsCommitted");
    expect(Object.keys(offRailHelper)).not.toContain("deployedEqualsCanonicalOrCommitted");
  }, SLOW);

  it("the deployed-hook witness files read no CI variable and call no canonical-or-committed helper", () => {
    const CI_READ = "process.env" + ".CI";
    const TOLERANT = "deployedEquals" + "CanonicalOrCommitted";
    const witnesses = [
      "tests/unit/block-git-off-rail-global-option.test.mjs",
      "tests/unit/block-git-off-rail-looking-commands.test.mjs",
      "tests/unit/block-git-off-rail-tag-classification.test.mjs",
      "tests/unit/block-git-off-rail-text-mention.test.mjs",
      "tests/unit/offrail-bash-deny-undeclared-commands.test.mjs",
      "tests/unit/offrail-bash-refuses-env-settings-policy-writes.test.mjs",
      "tests/unit/protect-rks-state-and-mcp-json.test.mjs",
      "tests/unit/hook-output-constant-line-exemption.test.mjs",
      "tests/unit/read-provenance-exempt-prefix-scan.test.mjs",
      "tests/unit/read-provenance-git-classifier.test.mjs",
      "tests/unit/redirect-bash-ci-allowlist.test.mjs",
    ];
    const hits = [];
    for (const rel of witnesses) {
      const src = fs.readFileSync(path.join(REPO_ROOT, rel), "utf8");
      if (src.includes(CI_READ)) hits.push([rel, CI_READ]);
      if (src.includes(TOLERANT)) hits.push([rel, TOLERANT]);
    }
    expect(hits).toEqual([]);
    expect(isOffRailSession.toString()).not.toContain(CI_READ);
  });
});
