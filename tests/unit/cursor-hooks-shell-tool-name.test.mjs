/**
 * backlog.feat.cursor-hooks-shell-tool-name — rks hooks govern Cursor's Shell tool as Bash.
 *
 * Every hook spawn runs the canonical packages/hooks source (or a temp copy of it) against a fresh
 * fs.mkdtempSync root under os.tmpdir(), removed in afterEach. Every spawnSync call passes an explicit
 * timeout, and a spawn error is thrown so it fails the test instead of reading as an allow.
 */
import { describe, it, expect, afterEach } from "vitest";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  CURSOR_TO_CLAUDE_TOOL_NAMES,
  normalizeToolName,
  normalizeHookPayload,
} from "../../packages/hooks/lib/cursor-tool-name.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const HOOKS_SRC = path.join(REPO_ROOT, "packages", "hooks");
const hookPath = (rel) => path.join(HOOKS_SRC, ...rel.split("/"));
const SPAWN_TIMEOUT = 15_000;
const SYNC_TIMEOUT = 60_000;
// Off-rail (guardrails-off) sessions relocate hooks to .routekit/hooks.bak and sync-hooks skips .routekit/hooks regen,
// so --check is legitimately red mid-session. Precedent: hook-telemetry-redaction.test.mjs and the retirement test for the flat-layout preflight hook.
const offRail = fs.existsSync(path.join(REPO_ROOT, ".routekit", "hooks.bak"));
const PROTECTED_CMD = "npx json -I -f .rks/project.json -e 'x=1'";

let tempDirs = [];
afterEach(() => {
  for (const d of tempDirs) fs.rmSync(d, { recursive: true, force: true });
  tempDirs = [];
});

function mkTemp(prefix = "rks-cursor-shell-") {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tempDirs.push(d);
  return d;
}

function makeRoot({ offRail = false, git = false } = {}) {
  const root = mkTemp();
  fs.mkdirSync(path.join(root, ".rks", "rag"), { recursive: true });
  if (offRail) fs.mkdirSync(path.join(root, ".routekit", "hooks.bak"), { recursive: true });
  if (git) {
    for (const args of [
      ["init", "-q", "-b", "main"],
      ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false",
        "commit", "-q", "--allow-empty", "-m", "init"],
    ]) {
      const r = spawnSync("git", args, { cwd: root, env: hermeticEnv(), encoding: "utf8", timeout: SPAWN_TIMEOUT });
      if (r.error) throw r.error;
      if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
    }
  }
  return root;
}

const payload = (toolName, toolInput) => ({ tool_name: toolName, tool_input: toolInput });

/**
 * Hermetic env against the developer's git setup (backlog.fix.shell-bash-git-read-verb-external-program-exec):
 * every GIT_ variable, PAGER and any inherited CLAUDE_PROJECT_DIR removed, HOME and XDG_CONFIG_HOME in a temp
 * dir, GIT_CONFIG_NOSYSTEM=1. GIT_CONFIG_GLOBAL is not used: the shell Bash hook treats it as a redirect trigger.
 */
function hermeticEnv() {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (k.startsWith("GIT_") || k === "PAGER" || k === "CLAUDE_PROJECT_DIR") continue;
    env[k] = v;
  }
  const home = mkTemp("rks-cursor-home-");
  env.HOME = home;
  env.XDG_CONFIG_HOME = path.join(home, ".config");
  env.GIT_CONFIG_NOSYSTEM = "1";
  return env;
}

function runHook(file, hookPayload, { projectDir, env = {}, hermetic = false }) {
  const result = spawnSync(process.execPath, [file], {
    input: JSON.stringify(hookPayload),
    encoding: "utf8",
    cwd: projectDir,
    env: { ...(hermetic ? hermeticEnv() : process.env), CLAUDE_PROJECT_DIR: projectDir, ...env },
    timeout: SPAWN_TIMEOUT,
  });
  if (result.error) throw result.error;
  let out = null;
  try {
    out = JSON.parse(result.stdout);
  } catch {
    out = null;
  }
  return {
    code: result.status,
    stdout: result.stdout,
    decision: out?.hookSpecificOutput?.permissionDecision ?? null,
    reason: out?.hookSpecificOutput?.permissionDecisionReason ?? "",
  };
}

/** Run one tool_input as Bash and as Shell; each run gets its own fresh root, masked in the output. */
function runBoth(rel, toolInput, { root = {}, env = {} } = {}) {
  return ["Bash", "Shell"].map((toolName) => {
    const projectDir = makeRoot(root);
    const r = runHook(hookPath(rel), payload(toolName, toolInput), { projectDir, env });
    const mask = (s) => s.split(projectDir).join("<ROOT>");
    return { ...r, stdout: mask(r.stdout), reason: mask(r.reason) };
  });
}

describe("normalizeToolName", () => {
  it("maps Shell to Bash", () => {
    expect(normalizeToolName("Shell")).toBe("Bash");
    expect(CURSOR_TO_CLAUDE_TOOL_NAMES).toEqual({ Shell: "Bash" });
  });

  it("passes Claude names, mcp names, undefined and null through unchanged", () => {
    for (const name of ["Bash", "Read", "Write", "Edit", "Grep", "Glob", "Task", "mcp__rks__dendron_create_note"]) {
      expect(normalizeToolName(name), name).toBe(name);
    }
    expect(normalizeToolName(undefined)).toBeUndefined();
    expect(normalizeToolName(null)).toBeNull();
  });
});

describe("normalizeHookPayload", () => {
  it("rewrites a Shell payload to Bash and records original_tool_name", () => {
    const out = normalizeHookPayload({ tool_name: "Shell", tool_input: { command: "ls" } });
    expect(out.tool_name).toBe("Bash");
    expect(out.original_tool_name).toBe("Shell");
    expect(out.tool_input).toEqual({ command: "ls" });
  });

  it("adds no original_tool_name to a Claude-named payload", () => {
    const out = normalizeHookPayload({ tool_name: "Bash", tool_input: { command: "ls" } });
    expect(out.tool_name).toBe("Bash");
    expect(Object.prototype.hasOwnProperty.call(out, "original_tool_name")).toBe(false);
  });

  it("does not mutate the input payload", () => {
    const input = { tool_name: "Shell", tool_input: { command: "ls" } };
    normalizeHookPayload(input);
    expect(input.tool_name).toBe("Shell");
    expect(Object.prototype.hasOwnProperty.call(input, "original_tool_name")).toBe(false);
  });
});

describe("readHookInput", () => {
  it("returns the normalized payload for a Shell stdin payload", () => {
    const root = makeRoot();
    const moduleUrl = pathToFileURL(hookPath("system/hook-output.mjs")).href;
    const script = [
      `import { readHookInput } from ${JSON.stringify(moduleUrl)};`,
      "const data = await readHookInput();",
      "process.stdout.write(JSON.stringify(data));",
    ].join("\n");
    const r = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
      input: JSON.stringify(payload("Shell", { command: "ls packages" })),
      encoding: "utf8",
      cwd: root,
      env: { ...process.env, CLAUDE_PROJECT_DIR: root },
      timeout: SPAWN_TIMEOUT,
    });
    if (r.error) throw r.error;
    expect(r.status, r.stderr).toBe(0);
    const data = JSON.parse(r.stdout);
    expect(data.tool_name).toBe("Bash");
    expect(data.original_tool_name).toBe("Shell");
    expect(data.tool_input).toEqual({ command: "ls packages" });
  });
});

describe("redirect-bash-to-governor under Shell", () => {
  const GUARDRAILS_ON = { RKS_GUARDRAILS: "on", RKS_PROJECT_ID: "test-project" };
  const run = (root, toolName, command) =>
    runHook(
      hookPath("write/redirect-bash-to-governor.mjs"),
      { ...payload(toolName, { command, working_directory: root }), cwd: root },
      { projectDir: root, env: GUARDRAILS_ON, hermetic: true },
    );

  it("denies ls packages the same as Bash", () => {
    const root = makeRoot();
    const bash = run(root, "Bash", "ls packages");
    const shell = run(root, "Shell", "ls packages");
    expect(bash.decision).toBe("deny");
    expect(shell.code).toBe(bash.code);
    expect(shell.decision).toBe("deny");
  });

  it("allows git branch --show-current and denies git status the same as Bash", () => {
    const root = makeRoot({ git: true });
    const allowed = ["Bash", "Shell"].map((toolName) => {
      const r = run(root, toolName, "git branch --show-current");
      return { toolName, code: r.code, stdout: r.stdout };
    });
    expect(allowed).toEqual([
      { toolName: "Bash", code: 0, stdout: "" },
      { toolName: "Shell", code: 0, stdout: "" },
    ]);
    const bash = run(root, "Bash", "git status");
    const shell = run(root, "Shell", "git status");
    expect(bash.decision).toBe("deny");
    expect(shell.decision).toBe("deny");
    expect(shell.code).toBe(bash.code);
    expect(shell.decision).toBe(bash.decision);
  });

  it("denies git branch --show-current the same as Bash when the repo config sets core.pager", () => {
    const clean = makeRoot({ git: true });
    for (const toolName of ["Bash", "Shell"]) {
      const r = run(clean, toolName, "git branch --show-current");
      expect({ toolName, code: r.code, stdout: r.stdout }).toEqual({ toolName, code: 0, stdout: "" });
    }
    const root = makeRoot({ git: true });
    const cfg = spawnSync("git", ["config", "core.pager", "cat"], { cwd: root, env: hermeticEnv(), encoding: "utf8", timeout: SPAWN_TIMEOUT });
    if (cfg.error) throw cfg.error;
    expect(cfg.status, cfg.stderr).toBe(0);
    const bash = run(root, "Bash", "git branch --show-current");
    const shell = run(root, "Shell", "git branch --show-current");
    expect(bash.decision).toBe("deny");
    expect(shell.decision).toBe("deny");
    expect(shell.code).toBe(bash.code);
  });
});

describe("block-vitest-background under Shell", () => {
  it("denies a background vitest run the same as Bash", () => {
    const [bash, shell] = runBoth("system/block-vitest-background.mjs", { command: "npx vitest run", run_in_background: true });
    expect(bash.decision).toBe("deny");
    expect(shell).toEqual(bash);
  });
});

describe("block-git-during-off-rail under Shell", () => {
  const OFF_RAIL_ENV = { RKS_GUARDRAILS: "" };

  it("denies a protected-path command off-rail the same as Bash", () => {
    const [bash, shell] = runBoth("system/block-git-during-off-rail.mjs", { command: PROTECTED_CMD }, {
      root: { offRail: true },
      env: OFF_RAIL_ENV,
    });
    expect(bash.code).toBe(0);
    expect(bash.decision).toBe("deny");
    expect(shell).toEqual(bash);
  });

  it("still denies a protected-path Shell command when copied alone", () => {
    const tmp = mkTemp("rks-cursor-shell-hooks-");
    fs.mkdirSync(path.join(tmp, "system"), { recursive: true });
    const lone = path.join(tmp, "system", "block-git-during-off-rail.mjs");
    fs.copyFileSync(hookPath("system/block-git-during-off-rail.mjs"), lone);
    expect(fs.existsSync(path.join(tmp, "lib"))).toBe(false);
    const root = makeRoot({ offRail: true });
    const r = runHook(lone, payload("Shell", { command: PROTECTED_CMD }), { projectDir: root, env: OFF_RAIL_ENV });
    expect(r.code).toBe(0);
    expect(r.decision).toBe("deny");
  });
});

describe("self-parsing Bash-keyed hooks", () => {
  const BENIGN = { command: "echo cursor-parity" };
  const CASES = [
    { rel: "read/check-dependency-security.mjs", input: BENIGN },
    { rel: "read/enforce-rag-discovery.mjs", input: BENIGN },
    { rel: "read/enforce-rag-for-search.mjs", input: BENIGN },
    { rel: "read/enforce-read-provenance.mjs", input: BENIGN },
    { rel: "read/monitor-context.mjs", input: BENIGN },
    { rel: "system/block-concurrent-vitest.mjs", input: { command: "npx vitest run" }, env: { RKS_MOCK_VITEST_RUNNING: "1" }, deny: true },
    { rel: "system/block-vitest-background.mjs", input: { command: "npx vitest run", run_in_background: true }, deny: true },
    { rel: "system/block-git-during-off-rail.mjs", input: { command: PROTECTED_CMD }, root: { offRail: true }, env: { RKS_GUARDRAILS: "" }, deny: true },
    { rel: "system/rag-embed-on-commit.mjs", input: BENIGN },
    { rel: "write/enforce-branch-workflow.mjs", input: { command: "git commit -m x" }, root: { git: true } },
    { rel: "write/enforce-git-workflow.mjs", input: { command: "git push origin main" }, root: { git: true } },
  ];

  it("every edited hook decides a Shell payload the same as the identical Bash payload", () => {
    const failures = [];
    // Hooks that load cursor-tool-name by guarded await import (fail-closed module load).
    // backlog.fix.read-write-tier-hooks-fail-open-on-module-load converts these three;
    // backlog.fix.guard-hooks-module-load-fail-closed-remainder adds its own hooks to this set.
    const GUARDED_TOOL_NAME_LOAD = new Set([
      "read/enforce-read-provenance.mjs",
      "write/enforce-branch-workflow.mjs",
      "write/enforce-git-workflow.mjs",
    ]);
    const STATIC_TOOL_NAME_IMPORT = /^\s*(?:import|export)\s[^;(]*?\bfrom\s*["'][^"']*cursor-tool-name[^"']*["']|^\s*import\s*["'][^"']*cursor-tool-name/m;
    const TOOL_NAME_AWAIT_LOAD = /\{\s*normalizeToolName\s*\}\s*=\s*await\s+import\(\s*["']\.\.\/lib\/cursor-tool-name\.mjs["']\s*\)/;
    // backlog.fix.system-tier-guard-hooks-fail-closed-on-error: the two vitest hooks load cursor-tool-name by guarded await import.
    GUARDED_TOOL_NAME_LOAD.add("system/block-concurrent-vitest.mjs");
    GUARDED_TOOL_NAME_LOAD.add("system/block-vitest-background.mjs");
    for (const c of CASES) {
      const src = fs.readFileSync(hookPath(c.rel), "utf8");
      if (c.rel === "system/block-git-during-off-rail.mjs") {
        if (!src.includes('hookData.tool_name !== "Shell"')) failures.push(`${c.rel}: no inline Shell check`);
        if (/^\s*import\s[^(]*cursor-tool-name/m.test(src)) failures.push(`${c.rel}: static import of cursor-tool-name`);
      } else if (GUARDED_TOOL_NAME_LOAD.has(c.rel)) {
        if (STATIC_TOOL_NAME_IMPORT.test(src)) failures.push(`${c.rel}: static import of cursor-tool-name`);
        const load = src.search(TOOL_NAME_AWAIT_LOAD);
        const tries = load < 0 ? [] : [...src.slice(0, load).matchAll(/\btry\s*\{/g)];
        const tryAt = tries.length ? tries[tries.length - 1].index : -1;
        if (load < 0 || tryAt < 0 || /\bcatch\b/.test(src.slice(tryAt, load))) {
          failures.push(`${c.rel}: no guarded normalizeToolName load`);
        }
        if (!src.includes("normalizeToolName(hookData.tool_name)")) failures.push(`${c.rel}: no normalizeToolName(hookData.tool_name) call`);
      } else {
        if (!/^import \{ normalizeToolName \} from ["']\.\.\/lib\/cursor-tool-name\.mjs["'];?$/m.test(src)) {
          failures.push(`${c.rel}: no normalizeToolName import`);
        }
        if (!src.includes("normalizeToolName(hookData.tool_name)")) failures.push(`${c.rel}: no normalizeToolName(hookData.tool_name) call`);
      }
      const [bash, shell] = runBoth(c.rel, c.input, { root: c.root, env: c.env });
      if (c.deny && bash.decision !== "deny") failures.push(`${c.rel}: Bash payload not denied (${bash.decision})`);
      if (shell.code !== bash.code || shell.stdout !== bash.stdout) {
        failures.push(`${c.rel}: Shell ${JSON.stringify({ code: shell.code, stdout: shell.stdout })} differs from Bash ${JSON.stringify({ code: bash.code, stdout: bash.stdout })}`);
      }
    }
    expect(CASES).toHaveLength(11);
    expect(failures).toEqual([]);
  }, 120_000);
});

describe("generated hook copies", () => {
  it.skipIf(offRail)("node scripts/sync-hooks.mjs --check exits 0", () => {
    const r = spawnSync(process.execPath, [path.join(REPO_ROOT, "scripts", "sync-hooks.mjs"), "--check"], {
      cwd: REPO_ROOT,
      encoding: "utf8",
      timeout: SYNC_TIMEOUT,
    });
    if (r.error) throw r.error;
    expect(r.status, `${r.stdout}\n${r.stderr}`).toBe(0);
  }, 90_000);

  it("the template and deployed cursor-tool-name.mjs copies match the canonical file", () => {
    const canonical = fs.readFileSync(hookPath("lib/cursor-tool-name.mjs"));
    // sync-hooks --check skips lib/, so lib parity is asserted here (precedent: bash-protected-rks-config.test.mjs).
    const template = fs.readFileSync(path.join(REPO_ROOT, "templates", "generic", ".routekit", "hooks", "lib", "cursor-tool-name.mjs"));
    expect(template.equals(canonical)).toBe(true);
    // The deployed tree may be relocated to hooks.bak during an off-rail session; check it only when hooks.bak is absent.
    if (!offRail) {
      const deployed = fs.readFileSync(path.join(REPO_ROOT, ".routekit", "hooks", "lib", "cursor-tool-name.mjs"));
      expect(deployed.equals(canonical)).toBe(true);
    }
  }, 90_000);
});
