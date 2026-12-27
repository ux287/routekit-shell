/**
 * backlog.fix.cursor-stand-aside-requires-fail-closed-entry
 *
 * An imported Claude-format rks hook stands aside under Cursor only when a native rks adapter entry in
 * .cursor/hooks.json covers it AND that entry carries failClosed === true. Every row runs against each copy
 * of lib/cursor-import-stand-aside.mjs: packages/hooks (canonical), templates/generic/.routekit/hooks
 * (template) and .routekit/hooks (deployed). The deployed copy is left out only while hooks are relocated to
 * .routekit/hooks.bak (precedent: cursor-imported-hook-stand-aside.test.mjs), and every row asserts how many
 * copies it ran against.
 *
 * Every in-process call passes an absolute projectDir and sets CURSOR_PROJECT_DIR and CLAUDE_PROJECT_DIR to
 * that root. No row counts the hooks that call shouldStandAside or the entries the renderer emits.
 *
 * Roots are fresh fs.mkdtempSync dirs under os.tmpdir(), removed in afterEach. Spawns use a temp HOME, a cwd
 * outside the root, a from-scratch env and an explicit timeout; a spawn error is thrown.
 */
import { describe, it, expect, afterEach } from "vitest";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { buildHookRegistration } from "../../packages/cli/src/project/bootstrap.mjs";
import { ensureCursorHooks } from "../../packages/cli/src/project/cursor-hooks.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const SPAWN_TIMEOUT = 15_000;
const offRail = fs.existsSync(path.join(REPO_ROOT, ".routekit", "hooks.bak"));
const LIB_REL = "lib/cursor-import-stand-aside.mjs";
const TREES = [
  { name: "canonical", dir: path.join(REPO_ROOT, "packages", "hooks") },
  { name: "template", dir: path.join(REPO_ROOT, "templates", "generic", ".routekit", "hooks") },
  ...(offRail ? [] : [{ name: "deployed", dir: path.join(REPO_ROOT, ".routekit", "hooks") }]),
];
const EXPECTED_COPIES = offRail ? 2 : 3;
const inTree = (tree, rel) => path.join(tree.dir, ...rel.split("/"));
const LIBS = await Promise.all(
  TREES.map(async (tree) => ({ name: tree.name, mod: await import(pathToFileURL(inTree(tree, LIB_REL)).href) })),
);

const CURSOR_VERSION = "3.33.23";
const ADAPTER_CMD = "node .routekit/hooks/lib/cursor-hook-adapter.mjs";
const GIT_TOOLS_HOOK = "write/redirect-git-tools-to-agent.mjs";
const ENFORCE_GIT_HOOK = "write/enforce-git-workflow.mjs";
const PROTECT_HOOK = "system/protect-system-files.mjs";
const GIT_TOOLS_MATCHER = "mcp__rks__rks_git_commit|mcp__rks__rks_git_branch";
// Mirrors the Claude registration of protect-system-files (bootstrap.mjs matcher "Edit|Write").
const PROTECT_OPTS = "--event preToolUse --matcher 'Edit|Write'";

const hookCommand = (rel) => `node "$CLAUDE_PROJECT_DIR"/.routekit/hooks/${rel}`;
/** An adapter entry. `extra` carries failClosed; pass {} to omit the key. */
const entry = (opts, rel, extra = { failClosed: true }) => ({ command: `${ADAPTER_CMD} ${opts} -- ${hookCommand(rel)}`, ...extra });
const registration = (event, e) => ({ version: 1, hooks: { [event]: [e] } });

const MCP_PAYLOAD = { hook_event_name: "preToolUse", tool_name: "MCP:rks_git_commit", tool_input: {}, cursor_version: CURSOR_VERSION };
const SHELL_PAYLOAD = { hook_event_name: "preToolUse", tool_name: "Shell", tool_input: { command: "git status" }, cursor_version: CURSOR_VERSION };
const EVENTS = [
  { event: "beforeMCPExecution", opts: `--server rks --matcher '${GIT_TOOLS_MATCHER}'`, rel: GIT_TOOLS_HOOK, payload: MCP_PAYLOAD },
  { event: "preToolUse", opts: "--event preToolUse --matcher 'Bash'", rel: ENFORCE_GIT_HOOK, payload: SHELL_PAYLOAD },
  { event: "postToolUse", opts: "--event postToolUse --matcher 'Bash'", rel: ENFORCE_GIT_HOOK, payload: { ...SHELL_PAYLOAD, hook_event_name: "postToolUse" } },
  {
    event: "afterMCPExecution",
    opts: `--event afterMCPExecution --server rks --matcher '${GIT_TOOLS_MATCHER}'`,
    rel: GIT_TOOLS_HOOK,
    payload: { ...MCP_PAYLOAD, hook_event_name: "postToolUse" },
  },
];
const NOT_TRUE = [
  { name: "missing", extra: {} },
  { name: "false", extra: { failClosed: false } },
  { name: "string \"true\"", extra: { failClosed: "true" } },
  { name: "number 1", extra: { failClosed: 1 } },
  { name: "null", extra: { failClosed: null } },
  { name: "empty object", extra: { failClosed: {} } },
  { name: "empty array", extra: { failClosed: [] } },
];

let tempDirs = [];
afterEach(() => {
  for (const d of tempDirs) fs.rmSync(d, { recursive: true, force: true });
  tempDirs = [];
});

function mkTemp(prefix = "rks-fail-closed-entry-") {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tempDirs.push(d);
  return d;
}

function makeRoot() {
  const root = mkTemp();
  fs.mkdirSync(path.join(root, ".rks", "rag"), { recursive: true });
  return root;
}

function writeCursorHooks(root, value) {
  fs.mkdirSync(path.join(root, ".cursor"), { recursive: true });
  const text = typeof value === "string" ? value : JSON.stringify(value, null, 2);
  fs.writeFileSync(path.join(root, ".cursor", "hooks.json"), text);
}

function rootWith(value) {
  const root = makeRoot();
  writeCursorHooks(root, value);
  return root;
}

function standAside(lib, root, payload, rel) {
  return lib.mod.shouldStandAside({
    payload,
    hookPath: path.join(root, ".routekit", "hooks", ...rel.split("/")),
    env: { CURSOR_PROJECT_DIR: root, CLAUDE_PROJECT_DIR: root },
    projectDir: root,
  });
}

function loadManifest() {
  return JSON.parse(fs.readFileSync(path.join(REPO_ROOT, ".routekit", "hooks-manifest.json"), "utf8"));
}

/** Spawns a hook file with a Cursor Write of <root>/.rks/project.json, from a cwd outside the root. */
function spawnProtect(hookFile, root) {
  const home = mkTemp("rks-fail-closed-home-");
  const cwd = mkTemp("rks-fail-closed-cwd-");
  expect(cwd === root || cwd.startsWith(root + path.sep)).toBe(false);
  const payload = {
    hook_event_name: "preToolUse",
    tool_name: "Write",
    tool_input: { file_path: path.join(root, ".rks", "project.json"), content: "{}" },
    cursor_version: CURSOR_VERSION,
  };
  const r = spawnSync(process.execPath, [hookFile], {
    input: JSON.stringify(payload),
    encoding: "utf8",
    cwd,
    env: { PATH: process.env.PATH ?? "", HOME: home, CLAUDE_PROJECT_DIR: root, CURSOR_PROJECT_DIR: root },
    timeout: SPAWN_TIMEOUT,
  });
  if (r.error) throw r.error;
  return r;
}

describe("a covering entry with failClosed true stands aside (AC1)", () => {
  it("stands aside on all four native events in every lib copy and enforces for the same entry without failClosed", () => {
    expect(LIBS).toHaveLength(EXPECTED_COPIES);
    const failures = [];
    for (const lib of LIBS) {
      for (const c of EVENTS) {
        const covered = rootWith(registration(c.event, entry(c.opts, c.rel)));
        if (standAside(lib, covered, c.payload, c.rel) !== true) failures.push(`${lib.name} ${c.event}: failClosed true did not stand aside`);
        // Negative control: the same entry with the failClosed key removed.
        const bare = rootWith(registration(c.event, entry(c.opts, c.rel, {})));
        if (standAside(lib, bare, c.payload, c.rel) !== false) failures.push(`${lib.name} ${c.event}: missing failClosed stood aside`);
      }
    }
    expect(failures).toEqual([]);
  });
});

describe("failClosed values other than boolean true enforce (AC2)", () => {
  it("missing, false, the string true, 1, null, an empty object and an empty array each enforce on all four events in every lib copy while the true control stands aside", () => {
    expect(LIBS).toHaveLength(EXPECTED_COPIES);
    const failures = [];
    for (const lib of LIBS) {
      for (const c of EVENTS) {
        const control = rootWith(registration(c.event, entry(c.opts, c.rel, { failClosed: true })));
        if (standAside(lib, control, c.payload, c.rel) !== true) failures.push(`${lib.name} ${c.event}: control did not stand aside`);
        for (const v of NOT_TRUE) {
          const root = rootWith(registration(c.event, entry(c.opts, c.rel, v.extra)));
          if (standAside(lib, root, c.payload, c.rel) !== false) failures.push(`${lib.name} ${c.event}: failClosed ${v.name} stood aside`);
        }
      }
    }
    expect(failures).toEqual([]);
  });
});

describe("a malformed hooks.json enforces (AC3)", () => {
  it("unparseable, empty and truncated hooks.json enforce in every lib copy while a well-formed failClosed true control stands aside", () => {
    expect(LIBS).toHaveLength(EXPECTED_COPIES);
    const [c] = EVENTS;
    const wellFormed = JSON.stringify(registration(c.event, entry(c.opts, c.rel)), null, 2);
    const MALFORMED = [
      { name: "unparseable", text: "{ not json" },
      { name: "empty", text: "" },
      { name: "truncated", text: wellFormed.slice(0, Math.floor(wellFormed.length / 2)) },
    ];
    const failures = [];
    for (const lib of LIBS) {
      if (standAside(lib, rootWith(wellFormed), c.payload, c.rel) !== true) failures.push(`${lib.name}: well-formed control did not stand aside`);
      for (const m of MALFORMED) {
        if (standAside(lib, rootWith(m.text), c.payload, c.rel) !== false) failures.push(`${lib.name}: ${m.name} hooks.json stood aside`);
      }
    }
    expect(failures).toEqual([]);
  });
});

describe("a spawned guard hook stands aside only for a failClosed true entry (AC4)", () => {
  it(
    "protect-system-files exits 0 with empty stdout under a failClosed true entry and denies with exit 2 when failClosed is missing, in every hook tree",
    () => {
      expect(TREES).toHaveLength(EXPECTED_COPIES);
      for (const tree of TREES) {
        const hookFile = inTree(tree, PROTECT_HOOK);
        const covered = rootWith(registration("preToolUse", entry(PROTECT_OPTS, PROTECT_HOOK, { failClosed: true })));
        const stood = spawnProtect(hookFile, covered);
        expect(stood.status, `${tree.name}: ${stood.stderr}`).toBe(0);
        expect(stood.stdout, tree.name).toBe("");
        const bare = rootWith(registration("preToolUse", entry(PROTECT_OPTS, PROTECT_HOOK, {})));
        const enforced = spawnProtect(hookFile, bare);
        expect(enforced.status, `${tree.name}: ${enforced.stderr}`).toBe(2);
        expect(enforced.stderr, tree.name).not.toBe("");
        // Baseline: with no .cursor/hooks.json the same payload gets the hook's normal deny.
        const baseline = spawnProtect(hookFile, makeRoot());
        expect(baseline.status, `${tree.name}: ${baseline.stderr}`).toBe(2);
      }
    },
    60_000,
  );
});

describe("the three lib copies stay byte-identical (AC5)", () => {
  it("the template and deployed copies equal the canonical bytes and a one-line drift is detected", () => {
    expect(TREES).toHaveLength(EXPECTED_COPIES);
    const read = (tree) => fs.readFileSync(inTree(tree, LIB_REL));
    const canonical = read(TREES[0]);
    for (const tree of TREES.slice(1)) expect(read(tree).equals(canonical), tree.name).toBe(true);
    // Negative control: the canonical bytes with one failClosed line removed no longer compare equal.
    const text = canonical.toString("utf8");
    const line = text.split("\n").find((l) => l.includes("failClosed"));
    expect(line, "the canonical lib mentions failClosed").toBeDefined();
    const drifted = Buffer.from(text.replace(`${line}\n`, ""), "utf8");
    expect(drifted.equals(canonical)).toBe(false);
  });
});

describe("the generated registration still covers (AC6)", () => {
  it("every rendered entry carries failClosed true and the rendered root stands aside in every lib copy, and stripping failClosed makes it enforce", () => {
    expect(LIBS).toHaveLength(EXPECTED_COPIES);
    const root = makeRoot();
    ensureCursorHooks({ projectRoot: root, claudeHooks: buildHookRegistration(loadManifest()) });
    const rendered = JSON.parse(fs.readFileSync(path.join(root, ".cursor", "hooks.json"), "utf8"));
    const entries = Object.values(rendered.hooks).flat();
    expect(entries.length).toBeGreaterThan(0);
    expect(entries.filter((e) => e.failClosed !== true)).toEqual([]);
    for (const lib of LIBS) expect(standAside(lib, root, MCP_PAYLOAD, GIT_TOOLS_HOOK), lib.name).toBe(true);
    // Negative control: the same rendered registration with failClosed stripped from every entry.
    const strippedHooks = Object.fromEntries(
      Object.entries(rendered.hooks).map(([event, list]) => [event, list.map(({ failClosed: _fc, ...rest }) => rest)]),
    );
    const stripped = rootWith({ ...rendered, hooks: strippedHooks });
    for (const lib of LIBS) expect(standAside(lib, stripped, MCP_PAYLOAD, GIT_TOOLS_HOOK), lib.name).toBe(false);
  });
});

describe("failClosed is an added condition, not a replacement", () => {
  it("a failClosed true entry with a mismatched matcher, --event or event key enforces in every lib copy while matching entries stand aside", () => {
    expect(LIBS).toHaveLength(EXPECTED_COPIES);
    const POST_SHELL = { ...SHELL_PAYLOAD, hook_event_name: "postToolUse" };
    const CASES = [
      { name: "MCP matcher does not match the tool", event: "beforeMCPExecution", e: entry("--server rks --matcher 'mcp__rks__rks_tag'", GIT_TOOLS_HOOK), payload: MCP_PAYLOAD, rel: GIT_TOOLS_HOOK },
      { name: "Shell matcher does not match the tool", event: "preToolUse", e: entry("--event preToolUse --matcher 'Edit|Write'", ENFORCE_GIT_HOOK), payload: SHELL_PAYLOAD, rel: ENFORCE_GIT_HOOK },
      {
        name: "--event differs from the native event",
        event: "beforeMCPExecution",
        e: entry(`--event afterMCPExecution --server rks --matcher '${GIT_TOOLS_MATCHER}'`, GIT_TOOLS_HOOK),
        payload: MCP_PAYLOAD,
        rel: GIT_TOOLS_HOOK,
      },
      {
        name: "entry sits under a different event key",
        event: "afterMCPExecution",
        e: entry(`--event afterMCPExecution --server rks --matcher '${GIT_TOOLS_MATCHER}'`, GIT_TOOLS_HOOK),
        payload: MCP_PAYLOAD,
        rel: GIT_TOOLS_HOOK,
      },
      { name: "postToolUse entry carries --event preToolUse", event: "postToolUse", e: entry("--event preToolUse --matcher 'Bash'", ENFORCE_GIT_HOOK), payload: POST_SHELL, rel: ENFORCE_GIT_HOOK },
    ];
    expect(CASES.filter((c) => c.e.failClosed !== true)).toEqual([]);
    const failures = [];
    for (const lib of LIBS) {
      // Control: the matching failClosed true entry for each event stands aside.
      for (const c of EVENTS) {
        if (standAside(lib, rootWith(registration(c.event, entry(c.opts, c.rel))), c.payload, c.rel) !== true) failures.push(`${lib.name} ${c.event}: control did not stand aside`);
      }
      for (const c of CASES) {
        if (standAside(lib, rootWith(registration(c.event, c.e)), c.payload, c.rel) !== false) failures.push(`${lib.name}: ${c.name} stood aside`);
      }
    }
    expect(failures).toEqual([]);
  });
});
