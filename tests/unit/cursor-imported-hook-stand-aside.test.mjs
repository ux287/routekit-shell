/**
 * backlog.feat.cursor-imported-hook-stand-aside — an imported Claude-format rks hook stands aside under
 * Cursor only where a native rks adapter entry in .cursor/hooks.json covers it.
 *
 * Every spawn runs the canonical packages/hooks source, a temp copy of it, or a probe that imports the
 * canonical hook-output.mjs, against a fresh fs.mkdtempSync root under os.tmpdir(), removed in afterEach.
 * Every spawnSync passes an explicit timeout, and a spawn error is thrown so it fails the test instead of
 * reading as an allow.
 */
import { describe, it, expect, afterEach, vi } from "vitest";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isBuiltin } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { buildHookRegistration } from "../../packages/cli/src/project/bootstrap.mjs";
import { ensureCursorHooks } from "../../packages/cli/src/project/cursor-hooks.mjs";
import { CURSOR_NATIVE_HOOK_ENV, shouldStandAside } from "../../packages/hooks/lib/cursor-import-stand-aside.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const HOOKS_SRC = path.join(REPO_ROOT, "packages", "hooks");
const hookPath = (rel) => path.join(HOOKS_SRC, ...rel.split("/"));
const ADAPTER = hookPath("lib/cursor-hook-adapter.mjs");
const HOOK_OUTPUT_URL = pathToFileURL(hookPath("system/hook-output.mjs")).href;
const SPAWN_TIMEOUT = 15_000;
const SYNC_TIMEOUT = 60_000;
// Off-rail sessions relocate hooks to .routekit/hooks.bak; deployed-copy checks are skipped then
// (precedent: cursor-hooks-shell-tool-name.test.mjs).
const offRail = fs.existsSync(path.join(REPO_ROOT, ".routekit", "hooks.bak"));
const CURSOR_VERSION = "3.33.23";
const PROTECTED_CMD = "npx json -I -f .rks/project.json -e 'x=1'";
const OFF_RAIL_ENV = { RKS_GUARDRAILS: "" };
const ADAPTER_CMD = "node .routekit/hooks/lib/cursor-hook-adapter.mjs";
const GIT_TOOLS_HOOK = "write/redirect-git-tools-to-agent.mjs";
const ENFORCE_GIT_HOOK = "write/enforce-git-workflow.mjs";
const BLOCK_GIT_HOOK = "system/block-git-during-off-rail.mjs";
const PROTECT_HOOK = "system/protect-system-files.mjs";
const STAND_ASIDE_DYNAMIC_IMPORT = /await import\(\s*["']\.\.\/lib\/cursor-import-stand-aside\.mjs["']\s*\)/;
const GIT_TOOLS_MATCHER = "mcp__rks__rks_git_commit|mcp__rks__rks_git_branch";
const STATIC_IMPORT = /^\s*import\s[^(]*?from\s+["']([^"']+)["']/gm;

const hookCommand = (rel) => `node "$CLAUDE_PROJECT_DIR"/.routekit/hooks/${rel}`;
const entry = (opts, rel) => ({ command: `${ADAPTER_CMD} ${opts} -- ${hookCommand(rel)}`, failClosed: true });
const MCP_ENTRY = entry(`--server rks --matcher '${GIT_TOOLS_MATCHER}'`, GIT_TOOLS_HOOK);
const BASE = { version: 1, hooks: { beforeMCPExecution: [MCP_ENTRY] } };
const BLOCK_GIT_COVER = { version: 1, hooks: { preToolUse: [entry("--event preToolUse --matcher 'Bash'", BLOCK_GIT_HOOK)] } };
// Mirrors the Claude registration of protect-system-files (bootstrap.mjs matcher "Edit|Write").
const PROTECT_COVER = { version: 1, hooks: { preToolUse: [entry("--event preToolUse --matcher 'Edit|Write'", PROTECT_HOOK)] } };
const MCP_PAYLOAD = { hook_event_name: "preToolUse", tool_name: "MCP:rks_git_commit", tool_input: {}, cursor_version: CURSOR_VERSION };
const SHELL_PAYLOAD = { hook_event_name: "preToolUse", tool_name: "Shell", tool_input: { command: "git status" }, cursor_version: CURSOR_VERSION };
const BLOCK_GIT_PAYLOAD = { hook_event_name: "preToolUse", tool_name: "Shell", tool_input: { command: PROTECTED_CMD }, cursor_version: CURSOR_VERSION };
const PROTECT_PAYLOAD = { hook_event_name: "preToolUse", tool_name: "Write", tool_input: { file_path: ".rks/project.json", content: "{}" }, cursor_version: CURSOR_VERSION };

let tempDirs = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const d of tempDirs) fs.rmSync(d, { recursive: true, force: true });
  tempDirs = [];
});

function mkTemp(prefix = "rks-stand-aside-") {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tempDirs.push(d);
  return d;
}

function makeRoot({ offRail: off = false } = {}) {
  const root = mkTemp();
  fs.mkdirSync(path.join(root, ".rks", "rag"), { recursive: true });
  if (off) fs.mkdirSync(path.join(root, ".routekit", "hooks.bak"), { recursive: true });
  return root;
}

function writeCursorHooks(root, value) {
  fs.mkdirSync(path.join(root, ".cursor"), { recursive: true });
  const text = typeof value === "string" ? value : JSON.stringify(value, null, 2);
  fs.writeFileSync(path.join(root, ".cursor", "hooks.json"), text);
}

function loadManifest() {
  return JSON.parse(fs.readFileSync(path.join(REPO_ROOT, ".routekit", "hooks-manifest.json"), "utf8"));
}

function writeGeneratedCursorHooks(root) {
  ensureCursorHooks({ projectRoot: root, claudeHooks: buildHookRegistration(loadManifest()) });
}

function standAside(root, payload, rel, env = {}) {
  return shouldStandAside({ payload, hookPath: path.join(root, ".routekit", "hooks", ...rel.split("/")), env, projectDir: root });
}

function hookEnv(root, extra = {}) {
  const env = { ...process.env, CLAUDE_PROJECT_DIR: root, CURSOR_PROJECT_DIR: root, ...extra };
  if (!(CURSOR_NATIVE_HOOK_ENV in extra)) delete env[CURSOR_NATIVE_HOOK_ENV];
  return env;
}

function spawnNode(args, { root, input, env }) {
  const r = spawnSync(process.execPath, args, {
    input: typeof input === "string" ? input : JSON.stringify(input),
    encoding: "utf8",
    cwd: root,
    env,
    timeout: SPAWN_TIMEOUT,
  });
  if (r.error) throw r.error;
  return r;
}

function decisionOf(stdout) {
  try {
    return JSON.parse(stdout)?.hookSpecificOutput?.permissionDecision ?? null;
  } catch {
    return null;
  }
}

/** A probe hook at <root>/probe-hooks/<rel> that reads stdin through the canonical readHookInput. */
function writeProbe(root, rel, tail = "process.stdout.write(JSON.stringify(data));") {
  const file = path.join(root, "probe-hooks", ...rel.split("/"));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `import { readHookInput } from ${JSON.stringify(HOOK_OUTPUT_URL)};\nconst data = await readHookInput();\n${tail}\n`);
  return file;
}

describe("shouldStandAside — Claude Code payloads (AC1)", () => {
  it("returns false for a payload with no cursor_version without reading .cursor/hooks.json", () => {
    const root = makeRoot();
    writeGeneratedCursorHooks(root);
    const { cursor_version: _cv, ...claudePayload } = MCP_PAYLOAD;
    const spy = vi.spyOn(fs, "readFileSync");
    const readsHooksJson = () => spy.mock.calls.some(([p]) => String(p).endsWith(path.join(".cursor", "hooks.json")));
    expect(standAside(root, claudePayload, GIT_TOOLS_HOOK)).toBe(false);
    expect(standAside(root, { ...MCP_PAYLOAD, cursor_version: "" }, GIT_TOOLS_HOOK)).toBe(false);
    expect(readsHooksJson()).toBe(false);
    // Control: the same root and hook path with cursor_version is covered, and the file is read.
    expect(standAside(root, MCP_PAYLOAD, GIT_TOOLS_HOOK)).toBe(true);
    expect(readsHooksJson()).toBe(true);
  });

  it("a covered hook spawned with a Claude Code payload still denies", () => {
    const root = makeRoot({ offRail: true });
    writeCursorHooks(root, BLOCK_GIT_COVER);
    const claude = { hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: PROTECTED_CMD } };
    const r = spawnNode([hookPath(BLOCK_GIT_HOOK)], { root, input: claude, env: hookEnv(root, OFF_RAIL_ENV) });
    expect(r.status, r.stderr).toBe(0);
    expect(decisionOf(r.stdout)).toBe("deny");
  });
});

describe("natively run hooks never stand aside (AC2)", () => {
  it("returns false when RKS_CURSOR_NATIVE_HOOK is 1 even for a covered cursor_version payload", () => {
    expect(CURSOR_NATIVE_HOOK_ENV).toBe("RKS_CURSOR_NATIVE_HOOK");
    const root = makeRoot();
    writeGeneratedCursorHooks(root);
    expect(standAside(root, MCP_PAYLOAD, GIT_TOOLS_HOOK, {})).toBe(true);
    expect(standAside(root, MCP_PAYLOAD, GIT_TOOLS_HOOK, { RKS_CURSOR_NATIVE_HOOK: "1" })).toBe(false);
  });

  it("runAdapter spawns the hook with RKS_CURSOR_NATIVE_HOOK=1 added to the inherited env and a denying hook still denies", () => {
    const root = makeRoot();
    writeGeneratedCursorHooks(root);
    const marker = path.join(root, "env.json");
    const tail = [
      "const nodeFs = await import(\"node:fs\");",
      `nodeFs.writeFileSync(${JSON.stringify(marker)}, JSON.stringify({ native: process.env.RKS_CURSOR_NATIVE_HOOK ?? null, sentinel: process.env.RKS_STAND_ASIDE_SENTINEL ?? null }));`,
      "process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: \"PreToolUse\", permissionDecision: \"deny\", permissionDecisionReason: \"probe deny\" } }));",
    ].join("\n");
    const probe = writeProbe(root, GIT_TOOLS_HOOK, tail);
    const cursorPayload = { tool_name: "rks_git_commit", tool_input: JSON.stringify({ projectId: "p" }), mcp_server_name: "rks", cursor_version: CURSOR_VERSION };
    const r = spawnNode([ADAPTER, "--server", "rks", "--matcher", "mcp__rks__rks_git_commit", "--", "node", probe], {
      root,
      input: cursorPayload,
      env: hookEnv(root, { RKS_STAND_ASIDE_SENTINEL: "kept" }),
    });
    expect(r.status, r.stderr).toBe(0);
    expect(JSON.parse(r.stdout).permission).toBe("deny");
    expect(JSON.parse(fs.readFileSync(marker, "utf8"))).toEqual({ native: "1", sentinel: "kept" });
  });
});

describe("no stand-aside without native coverage (AC3)", () => {
  it("returns false for every uncovered configuration while the base configuration returns true", () => {
    const control = makeRoot();
    writeCursorHooks(control, BASE);
    expect(standAside(control, MCP_PAYLOAD, GIT_TOOLS_HOOK)).toBe(true);
    const CASES = [
      { name: "hooks.json absent", hooks: undefined },
      { name: "hooks.json unparseable", hooks: "{ not json" },
      { name: "no array under the native event", hooks: { version: 1, hooks: { beforeMCPExecution: {} } } },
      { name: "no rks-owned entry", hooks: { version: 1, hooks: { beforeMCPExecution: [{ command: `node other-adapter.mjs --server rks --matcher '${GIT_TOOLS_MATCHER}' -- ${hookCommand(GIT_TOOLS_HOOK)}` }] } } },
      { name: "entry names a different hook script", hooks: { version: 1, hooks: { beforeMCPExecution: [entry(`--server rks --matcher '${GIT_TOOLS_MATCHER}'`, "write/redirect-dendron-tools-to-agent.mjs")] } } },
      { name: "entry sits under a different event", hooks: { version: 1, hooks: { beforeMCPExecution: [], afterMCPExecution: [MCP_ENTRY] } } },
      { name: "entry carries a different --event", hooks: { version: 1, hooks: { beforeMCPExecution: [entry(`--event afterMCPExecution --server rks --matcher '${GIT_TOOLS_MATCHER}'`, GIT_TOOLS_HOOK)] } } },
      { name: "non-MCP entry without --event", hooks: { version: 1, hooks: { preToolUse: [entry("--matcher 'Bash'", ENFORCE_GIT_HOOK)] } }, payload: SHELL_PAYLOAD, rel: ENFORCE_GIT_HOOK },
      { name: "matcher does not match the tool", hooks: { version: 1, hooks: { beforeMCPExecution: [entry("--server rks --matcher 'mcp__rks__rks_tag'", GIT_TOOLS_HOOK)] } } },
      { name: "invalid matcher regex", hooks: { version: 1, hooks: { beforeMCPExecution: [entry("--server rks --matcher '('", GIT_TOOLS_HOOK)] } } },
      { name: "mcp_server_name differs from --server", hooks: BASE, payload: { ...MCP_PAYLOAD, mcp_server_name: "other" } },
      { name: "hook_event_name PreToolUse", hooks: BASE, payload: { ...MCP_PAYLOAD, hook_event_name: "PreToolUse" } },
      { name: "hook_event_name beforeMCPExecution", hooks: BASE, payload: { ...MCP_PAYLOAD, hook_event_name: "beforeMCPExecution" } },
    ];
    const failures = [];
    for (const c of CASES) {
      const root = makeRoot();
      if (c.hooks !== undefined) writeCursorHooks(root, c.hooks);
      if (standAside(root, c.payload ?? MCP_PAYLOAD, c.rel ?? GIT_TOOLS_HOOK) !== false) failures.push(c.name);
    }
    expect(failures).toEqual([]);
  });
});

describe("stand-aside when covered (AC4)", () => {
  it("an MCP run-A payload is covered by the generated beforeMCPExecution entry", () => {
    const root = makeRoot();
    writeGeneratedCursorHooks(root);
    expect(standAside(root, MCP_PAYLOAD, GIT_TOOLS_HOOK)).toBe(true);
  });

  it("a Shell payload is covered by a preToolUse Bash entry", () => {
    const root = makeRoot();
    writeCursorHooks(root, { version: 1, hooks: { preToolUse: [entry("--event preToolUse --matcher 'Bash'", ENFORCE_GIT_HOOK)] } });
    expect(standAside(root, SHELL_PAYLOAD, ENFORCE_GIT_HOOK)).toBe(true);
  });

  it("a postToolUse payload is covered only by an entry carrying the matching --event", () => {
    const root = makeRoot();
    writeCursorHooks(root, {
      version: 1,
      hooks: {
        postToolUse: [entry("--event postToolUse --matcher 'Bash'", ENFORCE_GIT_HOOK)],
        afterMCPExecution: [entry(`--event afterMCPExecution --server rks --matcher '${GIT_TOOLS_MATCHER}'`, GIT_TOOLS_HOOK)],
      },
    });
    expect(standAside(root, { ...SHELL_PAYLOAD, hook_event_name: "postToolUse" }, ENFORCE_GIT_HOOK)).toBe(true);
    expect(standAside(root, { ...MCP_PAYLOAD, hook_event_name: "postToolUse" }, GIT_TOOLS_HOOK)).toBe(true);
    const noEvent = makeRoot();
    writeCursorHooks(noEvent, { version: 1, hooks: { afterMCPExecution: [MCP_ENTRY] } });
    expect(standAside(noEvent, { ...MCP_PAYLOAD, hook_event_name: "postToolUse" }, GIT_TOOLS_HOOK)).toBe(false);
  });

  it("coverage does not depend on option order: --server before --event covers a postToolUse MCP payload", () => {
    // The order backlog.feat.cursor-native-hook-registration emits for afterMCPExecution entries.
    const opts = `--server rks --event afterMCPExecution --matcher '${GIT_TOOLS_MATCHER}'`;
    const root = makeRoot();
    writeCursorHooks(root, { version: 1, hooks: { afterMCPExecution: [entry(opts, GIT_TOOLS_HOOK)] } });
    expect(standAside(root, { ...MCP_PAYLOAD, hook_event_name: "postToolUse" }, GIT_TOOLS_HOOK)).toBe(true);
    // Control: the same option string naming a different hook script does not cover it.
    const other = makeRoot();
    writeCursorHooks(other, { version: 1, hooks: { afterMCPExecution: [entry(opts, ENFORCE_GIT_HOOK)] } });
    expect(standAside(other, { ...MCP_PAYLOAD, hook_event_name: "postToolUse" }, GIT_TOOLS_HOOK)).toBe(false);
  });
});

describe("every coverable hook consults the rule (AC5)", () => {
  it("each hook named by buildHookRegistration reads stdin through readHookInput or calls shouldStandAside", () => {
    const registration = buildHookRegistration(loadManifest());
    const rels = new Set();
    for (const groups of Object.values(registration)) {
      for (const group of Array.isArray(groups) ? groups : []) {
        for (const hook of group.hooks || []) {
          const m = /\.routekit\/hooks\/([\w./-]+\.mjs)/.exec(hook.command || "");
          if (m) rels.add(m[1]);
        }
      }
    }
    expect(rels.size).toBeGreaterThanOrEqual(24);
    const failures = [];
    for (const rel of rels) {
      const src = fs.readFileSync(hookPath(rel), "utf8");
      if (!src.includes("readHookInput(") && !src.includes("shouldStandAside(")) failures.push(rel);
    }
    expect(failures).toEqual([]);
  });

  it("a covered imported block-git-during-off-rail exits 0 with empty stdout", () => {
    const root = makeRoot({ offRail: true });
    writeCursorHooks(root, BLOCK_GIT_COVER);
    const covered = spawnNode([hookPath(BLOCK_GIT_HOOK)], { root, input: BLOCK_GIT_PAYLOAD, env: hookEnv(root, OFF_RAIL_ENV) });
    expect(covered.status, covered.stderr).toBe(0);
    expect(covered.stdout).toBe("");
    // Control: the same spawn run natively by the adapter (marker set) still denies.
    const native = spawnNode([hookPath(BLOCK_GIT_HOOK)], {
      root,
      input: BLOCK_GIT_PAYLOAD,
      env: hookEnv(root, { ...OFF_RAIL_ENV, RKS_CURSOR_NATIVE_HOOK: "1" }),
    });
    expect(native.status, native.stderr).toBe(0);
    expect(decisionOf(native.stdout)).toBe("deny");
  });

  it("readHookInput exits 0 with no output for a covered payload and returns the normalized payload otherwise", () => {
    const root = makeRoot();
    writeGeneratedCursorHooks(root);
    const probe = writeProbe(root, GIT_TOOLS_HOOK);
    const covered = spawnNode([probe], { root, input: MCP_PAYLOAD, env: hookEnv(root) });
    expect(covered.status, covered.stderr).toBe(0);
    expect(covered.stdout).toBe("");
    const { cursor_version: _cv, ...claudeShaped } = MCP_PAYLOAD;
    const uncovered = spawnNode([probe], { root, input: claudeShaped, env: hookEnv(root) });
    expect(uncovered.status, uncovered.stderr).toBe(0);
    expect(JSON.parse(uncovered.stdout)).toMatchObject({ hook_event_name: "preToolUse", tool_name: "MCP:rks_git_commit" });
  });
});

describe("guarded hooks stay loadable alone (AC6)", () => {
  it("block-git-during-off-rail and protect-system-files keep builtin-only static imports and load the predicate dynamically", () => {
    const failures = [];
    for (const rel of [BLOCK_GIT_HOOK, PROTECT_HOOK]) {
      const src = fs.readFileSync(hookPath(rel), "utf8");
      const specs = [...src.matchAll(STATIC_IMPORT)].map((m) => m[1]);
      if (specs.length === 0) failures.push(`${rel}: no static import found`);
      for (const s of specs) if (!isBuiltin(s)) failures.push(`${rel}: static import ${s}`);
      if (!STAND_ASIDE_DYNAMIC_IMPORT.test(src)) failures.push(`${rel}: no dynamic import of ../lib/cursor-import-stand-aside.mjs`);
    }
    expect(failures).toEqual([]);
  });

  it("block-git-during-off-rail copied alone still denies a covered cursor_version payload", () => {
    const tmp = mkTemp("rks-stand-aside-hooks-");
    fs.mkdirSync(path.join(tmp, "system"), { recursive: true });
    const lone = path.join(tmp, "system", "block-git-during-off-rail.mjs");
    fs.copyFileSync(hookPath(BLOCK_GIT_HOOK), lone);
    expect(fs.existsSync(path.join(tmp, "lib"))).toBe(false);
    const root = makeRoot({ offRail: true });
    writeCursorHooks(root, BLOCK_GIT_COVER);
    const r = spawnNode([lone], { root, input: BLOCK_GIT_PAYLOAD, env: hookEnv(root, OFF_RAIL_ENV) });
    expect(r.status, r.stderr).toBe(0);
    expect(decisionOf(r.stdout)).toBe("deny");
  });

  it("protect-system-files copied alone still denies a covered cursor_version Write to .rks/project.json", () => {
    const tmp = mkTemp("rks-stand-aside-hooks-");
    fs.mkdirSync(path.join(tmp, "system"), { recursive: true });
    const lone = path.join(tmp, "system", "protect-system-files.mjs");
    fs.copyFileSync(hookPath(PROTECT_HOOK), lone);
    expect(fs.existsSync(path.join(tmp, "lib"))).toBe(false);
    const root = makeRoot();
    writeCursorHooks(root, PROTECT_COVER);
    // No lib/: the stand-aside import fails, so the hook must not stand aside. A static import would
    // crash the load (exit 1) and a guard that turned the failure into an allow would exit 0.
    const r = spawnNode([lone], { root, input: PROTECT_PAYLOAD, env: hookEnv(root) });
    expect(r.status, r.stderr).toBe(2);
    expect(r.stderr).toContain("protected-rks-paths.mjs");
    // Control: with the canonical lib copied beside it, the same covered payload stands aside, so the
    // deny above came from the failed-import path and not from a payload the entry does not cover.
    fs.cpSync(hookPath("lib"), path.join(tmp, "lib"), { recursive: true });
    const covered = spawnNode([lone], { root, input: PROTECT_PAYLOAD, env: hookEnv(root) });
    expect(covered.status, covered.stderr).toBe(0);
    expect(covered.stdout).toBe("");
  });
});

describe("stand-aside module and copies (AC7)", () => {
  it("cursor-import-stand-aside.mjs statically imports only node builtins and ./cursor-tool-name.mjs", () => {
    const src = fs.readFileSync(hookPath("lib/cursor-import-stand-aside.mjs"), "utf8");
    const specs = [...src.matchAll(STATIC_IMPORT)].map((m) => m[1]);
    expect(specs.length).toBeGreaterThan(0);
    expect(specs.filter((s) => !isBuiltin(s) && s !== "./cursor-tool-name.mjs")).toEqual([]);
  });

  it("the template and deployed cursor-import-stand-aside.mjs copies match the canonical file", () => {
    const canonical = fs.readFileSync(hookPath("lib/cursor-import-stand-aside.mjs"));
    // sync-hooks --check skips lib/, so lib parity is asserted here (precedent: cursor-hooks-shell-tool-name.test.mjs).
    const template = fs.readFileSync(path.join(REPO_ROOT, "templates", "generic", ".routekit", "hooks", "lib", "cursor-import-stand-aside.mjs"));
    expect(template.equals(canonical)).toBe(true);
    if (!offRail) {
      const deployed = fs.readFileSync(path.join(REPO_ROOT, ".routekit", "hooks", "lib", "cursor-import-stand-aside.mjs"));
      expect(deployed.equals(canonical)).toBe(true);
    }
  });

  it.skipIf(offRail)("node scripts/sync-hooks.mjs --check exits 0", () => {
    const r = spawnSync(process.execPath, [path.join(REPO_ROOT, "scripts", "sync-hooks.mjs"), "--check"], {
      cwd: REPO_ROOT,
      encoding: "utf8",
      timeout: SYNC_TIMEOUT,
    });
    if (r.error) throw r.error;
    expect(r.status, `${r.stdout}\n${r.stderr}`).toBe(0);
  }, 90_000);
});
