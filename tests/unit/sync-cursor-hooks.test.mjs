/**
 * backlog.fix.cursor-shell-hooks-parity — scripts/sync-cursor-hooks.mjs builds the shell's
 * .cursor/hooks.json from the hooks object of .claude/settings.json, with --check and parityGaps.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  SHELL_SETTINGS_REL,
  parityGaps,
  readShellClaudeHooks,
  renderShellCursorHooks,
  syncShellCursorHooks,
} from "../../scripts/sync-cursor-hooks.mjs";
import { CURSOR_HOOKS_REL } from "../../packages/cli/src/project/cursor-hooks.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const SCRIPT = path.join(REPO_ROOT, "scripts", "sync-cursor-hooks.mjs");
const CURSOR_HOOKS_LIB = path.join(REPO_ROOT, "packages", "cli", "src", "project", "cursor-hooks.mjs");

const EDIT_CMD = "node .routekit/hooks/write/redirect-edit-to-governor.mjs";
const MCP_CMD = "node .routekit/hooks/system/only-in-settings.mjs";
const GITHUB_CMD = "node .routekit/hooks/write/redirect-github-tools-to-governor.mjs";
const POST_CMD = "node .routekit/hooks/read/track-rag-results.mjs";
const REGEX_CMD = "node .routekit/hooks/system/regex-matcher-only.mjs";

function group(matcher, command) {
  return { matcher, hooks: [{ type: "command", command }] };
}

const SETTINGS = {
  hooks: {
    PreToolUse: [
      group("Edit|Write", EDIT_CMD),
      group("mcp__rks__rks_plan", MCP_CMD),
      group("mcp__github__push_files|mcp__github__create_issue", GITHUB_CMD),
    ],
    PostToolUse: [group("Read|Grep|Glob", POST_CMD)],
  },
};

const USER_ENTRY = { command: "node tools/my-own-cursor-hook.mjs", failClosed: false };
const GOVERNOR_HOOKS = [
  "read/enforce-read-provenance.mjs",
  "read/enforce-rag-discovery.mjs",
  "write/redirect-bash-to-governor.mjs",
  "read/enforce-rag-for-search.mjs",
  "read/enforce-architecture.mjs",
];

let tmp;

beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sync-cursor-hooks-")));
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

// Settings every group of which buildCursorHookRegistration covers (no parity gap).
const SETTINGS_COVERABLE = {
  hooks: { PreToolUse: [group("Edit|Write", EDIT_CMD)], PostToolUse: [group("Read|Grep|Glob", POST_CMD)] },
};

function writeSettings(root, settings) {
  const p = path.join(root, SHELL_SETTINGS_REL);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, JSON.stringify(settings, null, 2));
}

function hooksFile(root) {
  return path.join(root, CURSOR_HOOKS_REL);
}

function readCursorHooks(root) {
  return JSON.parse(fs.readFileSync(hooksFile(root), "utf8"));
}

function allCommands(cursorHooks) {
  return Object.values((cursorHooks && cursorHooks.hooks) || {})
    .flat()
    .map((e) => String((e && e.command) || ""));
}

function copyScriptTree(root) {
  const script = path.join(root, "scripts", "sync-cursor-hooks.mjs");
  const lib = path.join(root, "packages", "cli", "src", "project", "cursor-hooks.mjs");
  fs.mkdirSync(path.dirname(script), { recursive: true });
  fs.mkdirSync(path.dirname(lib), { recursive: true });
  fs.copyFileSync(SCRIPT, script);
  fs.copyFileSync(CURSOR_HOOKS_LIB, lib);
  return script;
}

function runCli(scriptPath, args = []) {
  return spawnSync(process.execPath, [scriptPath, ...args], { encoding: "utf8", timeout: 15_000 });
}

describe("readShellClaudeHooks", () => {
  it("returns the PreToolUse and PostToolUse groups of the settings hooks object, and null when the file or hooks object is missing", () => {
    expect(readShellClaudeHooks(tmp)).toBeNull();
    writeSettings(tmp, { permissions: {} });
    expect(readShellClaudeHooks(tmp)).toBeNull();
    writeSettings(tmp, SETTINGS);
    expect(readShellClaudeHooks(tmp)).toEqual({
      PreToolUse: SETTINGS.hooks.PreToolUse,
      PostToolUse: SETTINGS.hooks.PostToolUse,
    });
  });
});

describe("syncShellCursorHooks write mode", () => {
  it("writes .cursor/hooks.json from the settings hooks object and reports written", () => {
    writeSettings(tmp, SETTINGS);
    const r = syncShellCursorHooks({ repoRoot: tmp });
    expect(r.status).toBe("written");
    expect(r.wrote).toBe(true);
    expect(r.gaps).toEqual([]);
    const written = readCursorHooks(tmp);
    const cmds = allCommands(written);
    for (const cmd of [EDIT_CMD, MCP_CMD, POST_CMD]) {
      expect(cmds.some((c) => c.endsWith(`-- ${cmd}`)), cmd).toBe(true);
    }
    expect(cmds.some((c) => c.includes(GITHUB_CMD))).toBe(false);
    const pre = written.hooks.preToolUse || [];
    expect(pre.some((e) => e.command.includes("--matcher 'Edit|Write'") && e.command.endsWith(`-- ${EDIT_CMD}`))).toBe(true);
  });

  it("has no import of buildHookRegistration or bootstrap.mjs", () => {
    const importLines = fs
      .readFileSync(SCRIPT, "utf8")
      .split("\n")
      .filter((l) => /^import\s/.test(l));
    expect(importLines.length).toBeGreaterThan(0);
    for (const l of importLines) {
      expect(l).not.toContain("buildHookRegistration");
      expect(l).not.toContain("bootstrap.mjs");
    }
  });

  it("reports unchanged and does not rewrite an up-to-date .cursor/hooks.json", () => {
    writeSettings(tmp, SETTINGS);
    expect(syncShellCursorHooks({ repoRoot: tmp }).status).toBe("written");
    const file = hooksFile(tmp);
    const old = new Date(2000, 0, 1);
    fs.utimesSync(file, old, old);
    const before = fs.readFileSync(file, "utf8");
    const r = syncShellCursorHooks({ repoRoot: tmp });
    expect(r.status).toBe("unchanged");
    expect(r.wrote).toBe(false);
    expect(Math.round(fs.statSync(file).mtimeMs)).toBe(old.getTime());
    expect(fs.readFileSync(file, "utf8")).toBe(before);
  });

  it("keeps non-rks entries already present in .cursor/hooks.json", () => {
    writeSettings(tmp, SETTINGS);
    fs.mkdirSync(path.dirname(hooksFile(tmp)), { recursive: true });
    const onStop = { command: "node tools/on-stop.mjs" };
    fs.writeFileSync(hooksFile(tmp), `${JSON.stringify({ version: 1, hooks: { preToolUse: [USER_ENTRY], stop: [onStop] } }, null, 2)}\n`);
    syncShellCursorHooks({ repoRoot: tmp });
    const written = readCursorHooks(tmp);
    expect(written.hooks.preToolUse).toContainEqual(USER_ENTRY);
    expect(written.hooks.stop).toEqual([onStop]);
    expect(allCommands(written).some((c) => c.endsWith(`-- ${EDIT_CMD}`))).toBe(true);
  });
});

describe("syncShellCursorHooks check mode", () => {
  it("reports drift and writes nothing when .cursor/hooks.json is missing", () => {
    writeSettings(tmp, SETTINGS);
    const r = syncShellCursorHooks({ repoRoot: tmp, check: true });
    expect(r.status).toBe("drift");
    expect(r.wrote).toBe(false);
    expect(fs.existsSync(hooksFile(tmp))).toBe(false);
  });

  it("reports drift and leaves a stale .cursor/hooks.json byte-identical", () => {
    writeSettings(tmp, SETTINGS);
    fs.mkdirSync(path.dirname(hooksFile(tmp)), { recursive: true });
    const stale = `${JSON.stringify({ version: 1, hooks: { preToolUse: [USER_ENTRY] } }, null, 2)}\n`;
    fs.writeFileSync(hooksFile(tmp), stale);
    expect(syncShellCursorHooks({ repoRoot: tmp, check: true }).status).toBe("drift");
    expect(fs.readFileSync(hooksFile(tmp), "utf8")).toBe(stale);
  });

  it("reports unchanged for a current .cursor/hooks.json", () => {
    writeSettings(tmp, SETTINGS);
    syncShellCursorHooks({ repoRoot: tmp });
    expect(syncShellCursorHooks({ repoRoot: tmp, check: true }).status).toBe("unchanged");
  });

  it("write and check both report source_missing when .claude/settings.json is missing or has no hooks object", () => {
    for (const check of [false, true]) {
      expect(syncShellCursorHooks({ repoRoot: tmp, check }).status).toBe("source_missing");
    }
    writeSettings(tmp, { permissions: {} });
    for (const check of [false, true]) {
      expect(syncShellCursorHooks({ repoRoot: tmp, check }).status).toBe("source_missing");
    }
    expect(fs.existsSync(hooksFile(tmp))).toBe(false);
  });
});

describe("sync-cursor-hooks.mjs CLI", () => {
  it("--check exits 1 and writes nothing when .cursor/hooks.json is missing, and exits 0 once it is current", () => {
    const script = copyScriptTree(tmp);
    writeSettings(tmp, SETTINGS);
    const missing = runCli(script, ["--check"]);
    expect(missing.error).toBeUndefined();
    expect(missing.status).toBe(1);
    expect(fs.existsSync(hooksFile(tmp))).toBe(false);
    const write = runCli(script);
    expect(write.error).toBeUndefined();
    expect(write.status, write.stdout + write.stderr).toBe(0);
    expect(fs.existsSync(hooksFile(tmp))).toBe(true);
    const current = runCli(script, ["--check"]);
    expect(current.error).toBeUndefined();
    expect(current.status, current.stdout + current.stderr).toBe(0);
  });

  it("write and --check both exit 1 when .claude/settings.json is missing or has no hooks object", () => {
    const script = copyScriptTree(tmp);
    for (const args of [[], ["--check"]]) {
      const res = runCli(script, args);
      expect(res.error).toBeUndefined();
      expect(res.status).toBe(1);
    }
    writeSettings(tmp, { permissions: {} });
    for (const args of [[], ["--check"]]) {
      const res = runCli(script, args);
      expect(res.error).toBeUndefined();
      expect(res.status).toBe(1);
    }
    expect(fs.existsSync(hooksFile(tmp))).toBe(false);
  });
});

describe("parityGaps", () => {
  it("returns each uncovered settings command and skips groups naming only non-rks MCP servers", () => {
    const cursorHooks = {
      version: 1,
      hooks: { preToolUse: [{ command: `node adapter --matcher 'Edit|Write' -- ${EDIT_CMD}` }] },
    };
    const gaps = parityGaps({ claudeHooks: SETTINGS.hooks, cursorHooks });
    expect(gaps).toEqual([
      { event: "PreToolUse", matcher: "mcp__rks__rks_plan", command: MCP_CMD },
      { event: "PostToolUse", matcher: "Read|Grep|Glob", command: POST_CMD },
    ]);
    expect(gaps.some((g) => g.command === GITHUB_CMD)).toBe(false);
  });

  it("a settings command with no Cursor entry makes write mode report parity_gap and the CLI exit 1", () => {
    // '.*mcp__rks.*plan.*' is uncovered by design of buildCursorHookRegistration: it contains 'mcp__',
    // so the preToolUse predicate excludes it, and it neither contains 'mcp__rks__' nor begins
    // 'mcp__rks', so the beforeMCPExecution predicate excludes it. It is one MCP-family alternative,
    // so the mixed-matcher check does not throw. It can still match rks plan tools, and it does not
    // begin 'mcp__', so parityGaps does not skip it as another server's matcher.
    writeSettings(tmp, {
      hooks: { PreToolUse: [group("Edit|Write", EDIT_CMD), group(".*mcp__rks.*plan.*", REGEX_CMD)], PostToolUse: [] },
    });
    const r = syncShellCursorHooks({ repoRoot: tmp });
    expect(r.status).toBe("parity_gap");
    expect(r.gaps).toEqual([{ event: "PreToolUse", matcher: ".*mcp__rks.*plan.*", command: REGEX_CMD }]);
    expect(r.wrote).toBe(false);
    expect(fs.existsSync(hooksFile(tmp))).toBe(false);
    const script = copyScriptTree(tmp);
    const res = runCli(script);
    expect(res.error).toBeUndefined();
    expect(res.status).toBe(1);
    expect(res.stdout).toContain(REGEX_CMD);
    expect(res.stdout).toContain("file written: no");
    expect(fs.existsSync(hooksFile(tmp))).toBe(false);
    fs.mkdirSync(path.dirname(hooksFile(tmp)), { recursive: true });
    const existing = `${JSON.stringify({ version: 1, hooks: { preToolUse: [USER_ENTRY] } }, null, 2)}\n`;
    fs.writeFileSync(hooksFile(tmp), existing);
    const again = syncShellCursorHooks({ repoRoot: tmp });
    expect(again.status).toBe("parity_gap");
    expect(again.wrote).toBe(false);
    expect(fs.readFileSync(hooksFile(tmp), "utf8")).toBe(existing);
  });
});

describe("sync-cursor-hooks.mjs CLI outcomes", () => {
  it("settings whose only group no Cursor entry covers report parity_gap and write nothing", () => {
    writeSettings(tmp, { hooks: { PreToolUse: [group(".*mcp__rks.*plan.*", REGEX_CMD)], PostToolUse: [] } });
    const r = syncShellCursorHooks({ repoRoot: tmp });
    expect(r.status).toBe("parity_gap");
    expect(r.gaps).toEqual([{ event: "PreToolUse", matcher: ".*mcp__rks.*plan.*", command: REGEX_CMD }]);
    expect(r.wrote).toBe(false);
    expect(fs.existsSync(hooksFile(tmp))).toBe(false);
  });

  it("prints file written: yes on a write and file written: no on an unchanged rerun", () => {
    writeSettings(tmp, SETTINGS_COVERABLE);
    const script = copyScriptTree(tmp);
    const first = runCli(script);
    const second = runCli(script);
    expect(first.error).toBeUndefined();
    expect(first.status).toBe(0);
    expect(first.stdout).toContain("file written: yes");
    expect(second.status).toBe(0);
    expect(second.stdout).toContain("file written: no");
  });

  it("a mixed matcher makes the CLI exit 1 with file written: no and writes nothing", () => {
    writeSettings(tmp, { hooks: { PreToolUse: [group("Bash|mcp__rks__rks_git_commit", EDIT_CMD)], PostToolUse: [] } });
    const script = copyScriptTree(tmp);
    const res = runCli(script);
    expect(res.error).toBeUndefined();
    expect(res.status).toBe(1);
    expect(res.stdout).toContain("file written: no");
    expect(res.stderr).toContain("Bash|mcp__rks__rks_git_commit");
    expect(fs.existsSync(hooksFile(tmp))).toBe(false);
  });

  it("an unknown argument exits 2 and writes nothing", () => {
    writeSettings(tmp, SETTINGS_COVERABLE);
    const script = copyScriptTree(tmp);
    const res = runCli(script, ["--chek"]);
    expect(res.error).toBeUndefined();
    expect(res.status).toBe(2);
    expect(res.stderr).toContain("--chek");
    expect(fs.existsSync(hooksFile(tmp))).toBe(false);
  });
});

describe("seeded render export", () => {
  // backlog.fix.offrail-admits-rendered-cursor-hooks-json (AC13). Every temp dir lives under `tmp`,
  // which the module-level afterEach removes.
  const sub = (name) => {
    const d = path.join(tmp, name);
    fs.mkdirSync(d, { recursive: true });
    return d;
  };

  function rksOnlyRender() {
    const d = sub("rks-only");
    writeSettings(d, SETTINGS);
    expect(syncShellCursorHooks({ repoRoot: d }).status).toBe("written");
    return fs.readFileSync(hooksFile(d));
  }

  function withUserEntry(bytes) {
    const parsed = JSON.parse(bytes.toString("utf8"));
    parsed.hooks.preToolUse = [...(parsed.hooks.preToolUse || []), USER_ENTRY];
    return Buffer.from(JSON.stringify(parsed, null, 2) + "\n", "utf8");
  }

  /** What the CLI writes into a temp root holding `seed` and `settings`, run from a cwd outside it. */
  function cliWrites(name, seed, settings) {
    const root = sub(`cli-${name}`);
    writeSettings(root, settings);
    if (seed !== null) {
      fs.mkdirSync(path.dirname(hooksFile(root)), { recursive: true });
      fs.writeFileSync(hooksFile(root), seed);
    }
    const script = copyScriptTree(root);
    const res = spawnSync(process.execPath, [script], {
      encoding: "utf8",
      cwd: sub(`cwd-${name}`),
      env: { PATH: process.env.PATH ?? "", HOME: sub(`home-${name}`) },
      timeout: 15_000,
    });
    if (res.error) throw res.error;
    expect(res.status, res.stderr).toBe(0);
    return fs.readFileSync(hooksFile(root));
  }

  function snapshot(root) {
    const out = {};
    const walk = (dir) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) walk(p);
        else out[path.relative(root, p)] = fs.readFileSync(p).toString("base64");
      }
    };
    walk(root);
    return out;
  }

  it("AC13 returns bytes equal to what the CLI writes for the same seed and settings", () => {
    const rksOnly = rksOnlyRender();
    const seeds = [
      { name: "null", seed: null },
      { name: "rks-only", seed: rksOnly },
      { name: "non-rks", seed: withUserEntry(rksOnly) },
    ];
    const repo = sub("repo");
    writeSettings(repo, SETTINGS);
    const mismatches = [];
    const cliOut = {};
    for (const s of seeds) {
      const exported = renderShellCursorHooks({ repoRoot: repo, seed: s.seed });
      cliOut[s.name] = cliWrites(s.name, s.seed, SETTINGS);
      if (exported.status !== "rendered" || !Buffer.isBuffer(exported.bytes) || !exported.bytes.equals(cliOut[s.name])) {
        mismatches.push(s.name);
      }
    }
    expect(mismatches).toEqual([]);
    // Negative control: one settings command changed and the export no longer matches the earlier CLI output.
    const changed = JSON.parse(JSON.stringify(SETTINGS));
    changed.hooks.PreToolUse[0].hooks[0].command = "node .routekit/hooks/write/some-other-hook.mjs";
    writeSettings(repo, changed);
    const after = renderShellCursorHooks({ repoRoot: repo, seed: null });
    expect(after.status).toBe("rendered");
    expect(after.bytes.equals(cliOut.null)).toBe(false);
  });

  it("AC13 returns a status and no bytes for source_missing, invalid and parity_gap", () => {
    const noSettings = sub("no-settings");
    const noHooks = sub("no-hooks");
    writeSettings(noHooks, { permissions: {} });
    const valid = sub("valid");
    writeSettings(valid, SETTINGS_COVERABLE);
    const gap = sub("gap");
    writeSettings(gap, { hooks: { PreToolUse: [group(".*mcp__rks.*plan.*", REGEX_CMD)], PostToolUse: [] } });
    const results = {
      sourceMissingFile: renderShellCursorHooks({ repoRoot: noSettings, seed: null }),
      sourceMissingHooks: renderShellCursorHooks({ repoRoot: noHooks, seed: null }),
      invalid: renderShellCursorHooks({ repoRoot: valid, seed: "{ not json" }),
      parityGap: renderShellCursorHooks({ repoRoot: gap, seed: null }),
    };
    expect(Object.fromEntries(Object.entries(results).map(([k, r]) => [k, [r.status, "bytes" in r]]))).toEqual({
      sourceMissingFile: ["source_missing", false],
      sourceMissingHooks: ["source_missing", false],
      invalid: ["invalid", false],
      parityGap: ["parity_gap", false],
    });
    const ok = renderShellCursorHooks({ repoRoot: valid, seed: null });
    expect(ok.status).toBe("rendered");
    expect(Buffer.isBuffer(ok.bytes)).toBe(true);
  });

  it("AC13 renders from the given seed, not the worktree file, and writes nothing", () => {
    const seed = rksOnlyRender();
    const repo = sub("purity");
    writeSettings(repo, SETTINGS);
    const worktree = withUserEntry(seed);
    fs.mkdirSync(path.dirname(hooksFile(repo)), { recursive: true });
    fs.writeFileSync(hooksFile(repo), worktree);
    expect(worktree.toString("utf8")).toContain(USER_ENTRY.command);
    const before = snapshot(repo);
    const r = renderShellCursorHooks({ repoRoot: repo, seed });
    expect(r.status).toBe("rendered");
    expect(r.bytes.toString("utf8")).not.toContain(USER_ENTRY.command);
    expect(r.bytes.equals(seed)).toBe(true);
    expect(snapshot(repo)).toEqual(before);
  });
});

describe("sync-cursor-hooks hardening", () => {
  const WILDCARD_CMD = "node .routekit/hooks/system/wildcard-matcher.mjs";
  const INVALID_HOOKS = "{ not json";

  function writeHooksFile(root, text) {
    fs.mkdirSync(path.dirname(hooksFile(root)), { recursive: true });
    fs.writeFileSync(hooksFile(root), text);
  }

  it("--check through a symlink to the script exits with the same status as the real path", () => {
    writeSettings(tmp, SETTINGS);
    const script = copyScriptTree(tmp);
    const link = path.join(tmp, "linked-sync.mjs");
    fs.symlinkSync(script, link);
    const real = runCli(script, ["--check"]);
    const linked = runCli(link, ["--check"]);
    expect(real.error).toBeUndefined();
    expect(linked.error).toBeUndefined();
    expect(real.status).toBe(1);
    expect(real.stdout).toContain("drift");
    expect(linked.status).toBe(1);
    expect(linked.stdout).toBe(real.stdout);
    expect(fs.existsSync(hooksFile(tmp))).toBe(false);
  });

  it("parityGaps reports an mcp__.* group and still skips a literal non-rks server group", () => {
    const claudeHooks = {
      PreToolUse: [
        group("mcp__.*", WILDCARD_CMD),
        group("mcp__[a-z]+__rks_plan", REGEX_CMD),
        group("mcp__github__push_files|mcp__github__create_issue", GITHUB_CMD),
        group("mcp__rks-gov__gov_test_run|mcp__claude_ai_Gmail__reply", GITHUB_CMD),
      ],
      PostToolUse: [],
    };
    expect(parityGaps({ claudeHooks, cursorHooks: { version: 1, hooks: {} } })).toEqual([
      { event: "PreToolUse", matcher: "mcp__.*", command: WILDCARD_CMD },
      { event: "PreToolUse", matcher: "mcp__[a-z]+__rks_plan", command: REGEX_CMD },
    ]);
  });

  it("write mode reports parity_gap for an mcp__.* group and writes nothing", () => {
    writeSettings(tmp, { hooks: { PreToolUse: [group("Edit|Write", EDIT_CMD), group("mcp__.*", WILDCARD_CMD)], PostToolUse: [] } });
    const r = syncShellCursorHooks({ repoRoot: tmp });
    expect(r.status).toBe("parity_gap");
    expect(r.gaps).toEqual([{ event: "PreToolUse", matcher: "mcp__.*", command: WILDCARD_CMD }]);
    expect(r.wrote).toBe(false);
    expect(fs.existsSync(hooksFile(tmp))).toBe(false);
  });

  it("removing a hook after a sync reports drift and leaves hooks.json byte-identical", () => {
    writeSettings(tmp, SETTINGS_COVERABLE);
    expect(syncShellCursorHooks({ repoRoot: tmp }).status).toBe("written");
    const synced = fs.readFileSync(hooksFile(tmp));
    writeSettings(tmp, { hooks: { PreToolUse: SETTINGS_COVERABLE.hooks.PreToolUse, PostToolUse: [] } });
    expect(syncShellCursorHooks({ repoRoot: tmp, check: true }).status).toBe("drift");
    expect(fs.readFileSync(hooksFile(tmp)).equals(synced)).toBe(true);
  });

  it("an invalid hooks.json reports invalid in write and check mode and is left byte-identical", () => {
    writeSettings(tmp, SETTINGS_COVERABLE);
    writeHooksFile(tmp, INVALID_HOOKS);
    expect(syncShellCursorHooks({ repoRoot: tmp })).toEqual({ status: "invalid", gaps: [], wrote: false });
    expect(fs.readFileSync(hooksFile(tmp), "utf8")).toBe(INVALID_HOOKS);
    expect(syncShellCursorHooks({ repoRoot: tmp, check: true })).toEqual({ status: "invalid", gaps: [], wrote: false });
    expect(fs.readFileSync(hooksFile(tmp), "utf8")).toBe(INVALID_HOOKS);
  });

  it("an invalid hooks.json makes the CLI exit 1 in write and --check mode and is left byte-identical", () => {
    writeSettings(tmp, SETTINGS_COVERABLE);
    writeHooksFile(tmp, INVALID_HOOKS);
    const script = copyScriptTree(tmp);
    const write = runCli(script);
    const check = runCli(script, ["--check"]);
    expect(write.error).toBeUndefined();
    expect(check.error).toBeUndefined();
    expect(write.status).toBe(1);
    expect(write.stdout).toContain("invalid");
    expect(check.status).toBe(1);
    expect(check.stdout).toContain("invalid");
    expect(fs.readFileSync(hooksFile(tmp), "utf8")).toBe(INVALID_HOOKS);
  });

  it("a throw after the target bytes changed prints file written: yes", () => {
    writeSettings(tmp, SETTINGS_COVERABLE);
    const script = copyScriptTree(tmp);
    // The stub covers every settings command, so the temp render passes; only the write to the real
    // root, recognised by its scripts directory, throws after writing.
    fs.writeFileSync(
      path.join(tmp, "packages", "cli", "src", "project", "cursor-hooks.mjs"),
      `import fs from "node:fs";
import path from "node:path";
export const CURSOR_HOOKS_REL = ${JSON.stringify(CURSOR_HOOKS_REL)};
export function ensureCursorHooks({ projectRoot, claudeHooks }) {
  const commands = Object.values(claudeHooks).flat().flatMap((g) => g.hooks).map((h) => ({ command: "stub -- " + h.command }));
  const file = path.join(projectRoot, CURSOR_HOOKS_REL);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ version: 1, hooks: { preToolUse: commands } }));
  if (fs.existsSync(path.join(projectRoot, "scripts"))) throw new Error("stub failure after the write");
  return { status: "created", path: file };
}
`,
    );
    const res = runCli(script);
    expect(res.error).toBeUndefined();
    expect(res.status).toBe(1);
    expect(res.stdout).toContain("error (file written: yes)");
    expect(res.stderr).toContain("stub failure after the write");
    expect(fs.existsSync(hooksFile(tmp))).toBe(true);
  });

  it("the header comment states only PreToolUse and PostToolUse are read and other events are ignored", () => {
    const src = fs.readFileSync(SCRIPT, "utf8");
    const header = src.slice(0, src.indexOf("*/")).replace(/\s*\n \* ?/g, " ");
    expect(header).toMatch(/Only PreToolUse and PostToolUse are read from \.claude\/settings\.json/);
    expect(header).toMatch(/every other event[^.]* is ignored/);
  });
});

// Renders the shell's real .claude/settings.json into a temp root. The repository .cursor/hooks.json
// is regenerated and committed after this story's build as its own reviewed change, so these tests
// do not read it; the post-build --check against the repository tree is a [process] step.
function renderRepositorySettings(root) {
  const settings = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, SHELL_SETTINGS_REL), "utf8"));
  writeSettings(root, settings);
  return syncShellCursorHooks({ repoRoot: root });
}

describe("repository .claude/settings.json render", () => {
  it("registers redirect-edit-to-governor under preToolUse with matcher Edit|Write and covers the read and write governor hooks", () => {
    const r = renderRepositorySettings(tmp);
    expect(r.status, JSON.stringify(r.gaps)).toBe("written");
    const cursorHooks = readCursorHooks(tmp);
    const editCmd = readShellClaudeHooks(REPO_ROOT)
      .PreToolUse.filter((g) => g.matcher === "Edit|Write")
      .flatMap((g) => g.hooks || [])
      .map((h) => String(h.command || ""))
      .find((c) => c.endsWith("write/redirect-edit-to-governor.mjs"));
    expect(editCmd).toBeTruthy();
    const pre = (cursorHooks.hooks && cursorHooks.hooks.preToolUse) || [];
    expect(
      pre.some((e) => e.command.includes("--matcher 'Edit|Write'") && e.command.endsWith(`-- ${editCmd}`)),
    ).toBe(true);
    const cmds = allCommands(cursorHooks);
    for (const h of GOVERNOR_HOOKS) {
      expect(cmds.some((c) => c.includes(`.routekit/hooks/${h}`)), h).toBe(true);
    }
  });

  it("parityGaps finds no uncovered command between .claude/settings.json and its render", () => {
    const r = renderRepositorySettings(tmp);
    expect(r.gaps).toEqual([]);
    expect(r.status).toBe("written");
    const claudeHooks = readShellClaudeHooks(REPO_ROOT);
    expect(claudeHooks).not.toBeNull();
    expect(parityGaps({ claudeHooks, cursorHooks: readCursorHooks(tmp) })).toEqual([]);
  });
});
