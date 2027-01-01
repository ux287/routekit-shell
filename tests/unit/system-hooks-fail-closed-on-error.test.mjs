/**
 * backlog.fix.system-hooks-fail-closed-on-error
 *
 * The three system-tier protection hooks stay active during an off-rail session. Their error paths
 * deny (exit 2, stderr naming the hook and the fail-closed refusal) wherever the hook's protection
 * applies, and allow only where it is positively established that it does not apply (lstat ENOENT
 * on .rks/active-scope.json or .routekit/hooks.bak).
 *
 * Every hook runs as a real subprocess with CLAUDE_PROJECT_DIR and HOME set to a throwaway root.
 * Library-failure cases run a temp copy of packages/hooks/{system,lib} with one file mutated.
 */
import { describe, it, expect, afterAll } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isBuiltin } from "node:module";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { isOffRailSession, deployedEqualsCommitted } from "../helpers/off-rail-deployed-hooks.mjs";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const HOOKS = path.join(REPO, "packages", "hooks");
const PROTECT = path.join(HOOKS, "system", "protect-system-files.mjs");
const ENFORCE = path.join(HOOKS, "system", "enforce-targetfile-scope.mjs");
const BLOCK_GIT = path.join(HOOKS, "system", "block-git-during-off-rail.mjs");
const HOOK_FILES = ["protect-system-files.mjs", "enforce-targetfile-scope.mjs", "block-git-during-off-rail.mjs"];
const CANONICAL_DIR = path.join("packages", "hooks", "system");
const COPY_DIRS = [
  path.join(".routekit", "hooks", "system"),
  path.join("templates", "generic", ".routekit", "hooks", "system"),
];
const FAIL_OPEN_TEXTS = [
  "On error, allow to avoid blocking work",
  "Corrupt scope file — allow to avoid blocking work",
  "which exits 0 (allow).",
];
// Same grammar as tests/unit/cursor-imported-hook-stand-aside.test.mjs.
const STATIC_IMPORT = /^\s*import\s[^(]*?from\s+["']([^"']+)["']/gm;
const STAND_ASIDE_DYNAMIC_IMPORT = /await import\(\s*["']\.\.\/lib\/cursor-import-stand-aside\.mjs["']\s*\)/;
const FAIL_CLOSED = /fail-closed/i;
const UNPARSEABLE = "{not json";
const SCOPED = { tier: "build-only", writeMode: "scoped", allowedFiles: ["src/allowed.mjs"], problemId: "backlog.fix.x", sessionId: "s1" };
const ALLOWED_EDIT = { tool_name: "Edit", tool_input: { file_path: "src/allowed.mjs" } };
const NOTES_EDIT = { tool_name: "Edit", tool_input: { file_path: "notes/x.md" } };
const SRC_WRITE = { tool_name: "Write", tool_input: { file_path: "src/allowed.mjs", content: "x" } };
const GIT_COMMIT = { tool_name: "Bash", tool_input: { command: "git commit -m x" } };
const SCOPE_REL = path.join(".rks", "active-scope.json");
const BAK_REL = path.join(".routekit", "hooks.bak");
const DENIED = { spawnError: null, status: 2, namesHook: true, failClosed: true };
const THROWING_HOOK_OUTPUT = [
  "export function buildRedirectOutput(o) { return o; }",
  "export function denyWithRedirect() { process.exit(0); }",
  "export function getProjectId() { throw new Error('injected getProjectId failure'); }",
  "",
].join("\n");

const tmpDirs = [];
function mkTemp(prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}
afterAll(() => {
  for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
});

function makeRoot({ offRail = false, scope } = {}) {
  const root = mkTemp("shfc-root-");
  if (offRail) fs.mkdirSync(path.join(root, BAK_REL), { recursive: true });
  if (scope !== undefined) {
    fs.mkdirSync(path.join(root, ".rks"), { recursive: true });
    fs.writeFileSync(path.join(root, SCOPE_REL), typeof scope === "string" ? scope : JSON.stringify(scope));
  }
  return root;
}

/** A root whose rel path is a symlink: "self" points at its own path (ELOOP when followed), "dangling" at a path never created. */
function rootWithLink(rel, kind) {
  const root = makeRoot();
  const p = path.join(root, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.symlinkSync(kind === "self" ? p : path.join(root, "never-created"), p);
  return root;
}

function runHook(hookFile, root, payload) {
  const res = spawnSync(process.execPath, [hookFile], {
    cwd: root,
    input: typeof payload === "string" ? payload : JSON.stringify(payload),
    encoding: "utf8",
    env: { PATH: process.env.PATH ?? "", HOME: root, CLAUDE_PROJECT_DIR: root },
    timeout: 15_000,
  });
  return { error: res.error, status: res.status, stdout: res.stdout ?? "", stderr: res.stderr ?? "" };
}

/** The observable outcome of one run, compared whole so a failing case prints every field. */
function outcome(r, hookName) {
  return {
    spawnError: r.error ? String(r.error) : null,
    status: r.status,
    namesHook: r.stderr.includes(hookName),
    failClosed: FAIL_CLOSED.test(r.stderr),
  };
}

function decisionOf(stdout) {
  try {
    return JSON.parse(stdout).hookSpecificOutput.permissionDecision;
  } catch {
    return null;
  }
}

/** Denied by either form: exit 2, or exit 0 with a PreToolUse permissionDecision deny on stdout. */
function denied(r) {
  return r.status === 2 || (r.status === 0 && decisionOf(r.stdout) === "deny");
}

/** Temp copy of packages/hooks/{system,lib}, mutated before use. Returns the copy's hooks dir. */
function hooksCopy(mutate) {
  const dir = path.join(mkTemp("shfc-hooks-"), "hooks");
  for (const sub of ["system", "lib"]) fs.cpSync(path.join(HOOKS, sub), path.join(dir, sub), { recursive: true });
  mutate(dir);
  return dir;
}

/** Runs a mutated copy of enforce-targetfile-scope on ALLOWED_EDIT with a scoped scope file and with none. */
function enforceLibCase(mutate) {
  const hook = path.join(hooksCopy(mutate), "system", "enforce-targetfile-scope.mjs");
  return {
    scoped: runHook(hook, makeRoot({ scope: SCOPED }), ALLOWED_EDIT),
    noScope: runHook(hook, makeRoot(), ALLOWED_EDIT),
  };
}

describe("protect-system-files fail-closed on error", () => {
  it("exits 2 on unparseable stdin while on-rail", () => {
    const root = makeRoot();
    expect(fs.existsSync(path.join(root, BAK_REL))).toBe(false);
    // Control: a well-formed non-write payload is allowed, so the deny below comes from the parse failure.
    expect(runHook(PROTECT, root, { tool_name: "Read", tool_input: { file_path: "a.txt" } }).status).toBe(0);
    expect(outcome(runHook(PROTECT, root, UNPARSEABLE), "protect-system-files")).toEqual(DENIED);
  });

  it("exits 2 on unparseable stdin while off-rail", () => {
    const root = makeRoot({ offRail: true });
    expect(fs.existsSync(path.join(root, BAK_REL))).toBe(true);
    expect(outcome(runHook(PROTECT, root, UNPARSEABLE), "protect-system-files")).toEqual(DENIED);
  });

  it("exits 2 when main throws on a null payload", () => {
    const r = runHook(PROTECT, makeRoot(), "null");
    expect(outcome(r, "protect-system-files")).toEqual(DENIED);
    expect(r.stdout).toBe("");
  });
});

describe("enforce-targetfile-scope fail-closed on error", () => {
  it("exits 2 on unparseable stdin while the scope file exists", () => {
    const root = makeRoot({ scope: SCOPED });
    // Control: the same root allows a well-formed in-scope Edit.
    expect(runHook(ENFORCE, root, ALLOWED_EDIT).status).toBe(0);
    expect(outcome(runHook(ENFORCE, root, UNPARSEABLE), "enforce-targetfile-scope")).toEqual(DENIED);
  });

  it("exits 2 when main throws on an Edit payload without tool_input while the scope file exists", () => {
    const root = makeRoot({ scope: SCOPED });
    expect(runHook(ENFORCE, root, ALLOWED_EDIT).status).toBe(0);
    expect(outcome(runHook(ENFORCE, root, { tool_name: "Edit" }), "enforce-targetfile-scope")).toEqual(DENIED);
  });

  it("exits 0 on unparseable stdin while the scope file is absent", () => {
    const root = makeRoot();
    expect(fs.existsSync(path.join(root, SCOPE_REL))).toBe(false);
    const r = runHook(ENFORCE, root, UNPARSEABLE);
    expect(r.error).toBeUndefined();
    expect(r.status).toBe(0);
  });

  it("exits 2 on unparseable stdin when the scope-file probe cannot establish absence", () => {
    const self = rootWithLink(SCOPE_REL, "self");
    const dangling = rootWithLink(SCOPE_REL, "dangling");
    // existsSync reads both links as absent; the hook must not.
    expect([fs.existsSync(path.join(self, SCOPE_REL)), fs.existsSync(path.join(dangling, SCOPE_REL))]).toEqual([false, false]);
    expect(outcome(runHook(ENFORCE, self, UNPARSEABLE), "enforce-targetfile-scope")).toEqual(DENIED);
    expect(outcome(runHook(ENFORCE, dangling, UNPARSEABLE), "enforce-targetfile-scope")).toEqual(DENIED);
  });

  it("exits 2 on an Edit or Write when the scope file is not valid JSON, including an always-allowed target", () => {
    // Control: notes/ is ALWAYS_ALLOWED under a valid scoped scope.
    expect(runHook(ENFORCE, makeRoot({ scope: SCOPED }), NOTES_EDIT).status).toBe(0);
    const corrupt = makeRoot({ scope: "{not json" });
    expect(outcome(runHook(ENFORCE, corrupt, NOTES_EDIT), "enforce-targetfile-scope")).toEqual(DENIED);
    expect(outcome(runHook(ENFORCE, corrupt, SRC_WRITE), "enforce-targetfile-scope")).toEqual(DENIED);
  });

  it("exits 2 on an Edit or Write when the scope file is a self-referential or dangling symlink", () => {
    const self = rootWithLink(SCOPE_REL, "self");
    const dangling = rootWithLink(SCOPE_REL, "dangling");
    expect(outcome(runHook(ENFORCE, self, NOTES_EDIT), "enforce-targetfile-scope")).toEqual(DENIED);
    expect(outcome(runHook(ENFORCE, self, SRC_WRITE), "enforce-targetfile-scope")).toEqual(DENIED);
    expect(outcome(runHook(ENFORCE, dangling, NOTES_EDIT), "enforce-targetfile-scope")).toEqual(DENIED);
    expect(outcome(runHook(ENFORCE, dangling, SRC_WRITE), "enforce-targetfile-scope")).toEqual(DENIED);
  });
});

describe("enforce-targetfile-scope fail-closed on a lib load failure", () => {
  it("exits 2 naming the module when lib/redact.mjs is deleted", () => {
    // Control: the intact canonical tree allows this Edit under this scope.
    expect(runHook(ENFORCE, makeRoot({ scope: SCOPED }), ALLOWED_EDIT).status).toBe(0);
    const { scoped, noScope } = enforceLibCase((dir) => fs.rmSync(path.join(dir, "lib", "redact.mjs")));
    expect(outcome(scoped, "enforce-targetfile-scope")).toEqual(DENIED);
    expect(scoped.stderr).toContain("lib/redact.mjs");
    expect(outcome(noScope, "enforce-targetfile-scope")).toEqual(DENIED);
    expect(noScope.stderr).toContain("lib/redact.mjs");
  });

  it("exits 2 naming the module when lib/cursor-import-stand-aside.mjs is deleted", () => {
    const { scoped, noScope } = enforceLibCase((dir) => fs.rmSync(path.join(dir, "lib", "cursor-import-stand-aside.mjs")));
    expect(outcome(scoped, "enforce-targetfile-scope")).toEqual(DENIED);
    expect(scoped.stderr).toContain("lib/cursor-import-stand-aside.mjs");
    expect(outcome(noScope, "enforce-targetfile-scope")).toEqual(DENIED);
    expect(noScope.stderr).toContain("lib/cursor-import-stand-aside.mjs");
  });

  it("exits 2 naming the module when a lib throws on load", () => {
    const { scoped, noScope } = enforceLibCase((dir) =>
      fs.writeFileSync(path.join(dir, "lib", "redact.mjs"), "throw new Error('injected load failure');\n"));
    expect(outcome(scoped, "enforce-targetfile-scope")).toEqual(DENIED);
    expect(scoped.stderr).toContain("lib/redact.mjs");
    expect(outcome(noScope, "enforce-targetfile-scope")).toEqual(DENIED);
    expect(noScope.stderr).toContain("lib/redact.mjs");
  });

  it("exits 2 naming the module when a lib lacks its exported function", () => {
    const { scoped, noScope } = enforceLibCase((dir) =>
      fs.writeFileSync(path.join(dir, "lib", "cursor-import-stand-aside.mjs"), "export const OTHER = 1;\n"));
    expect(outcome(scoped, "enforce-targetfile-scope")).toEqual(DENIED);
    expect(scoped.stderr).toContain("lib/cursor-import-stand-aside.mjs");
    expect(outcome(noScope, "enforce-targetfile-scope")).toEqual(DENIED);
    expect(noScope.stderr).toContain("lib/cursor-import-stand-aside.mjs");
  });

  it("exits 2 on a non-Edit/Write payload when a lib fails to load and no scope file exists", () => {
    const read = { tool_name: "Read", tool_input: { file_path: "a.txt" } };
    // Control: the intact canonical tree allows this payload with no scope file.
    expect(runHook(ENFORCE, makeRoot(), read).status).toBe(0);
    const hook = path.join(hooksCopy((dir) => fs.rmSync(path.join(dir, "lib", "redact.mjs"))), "system", "enforce-targetfile-scope.mjs");
    const r = runHook(hook, makeRoot(), read);
    expect(outcome(r, "enforce-targetfile-scope")).toEqual(DENIED);
    expect(r.stderr).toContain("lib/redact.mjs");
  });

  it("exits 2 on unparseable stdin when a lib fails to load and no scope file exists", () => {
    // Control: the intact canonical tree allows unparseable stdin with no scope file.
    expect(runHook(ENFORCE, makeRoot(), UNPARSEABLE).status).toBe(0);
    const hook = path.join(hooksCopy((dir) => fs.rmSync(path.join(dir, "lib", "cursor-import-stand-aside.mjs"))), "system", "enforce-targetfile-scope.mjs");
    const r = runHook(hook, makeRoot(), UNPARSEABLE);
    expect(outcome(r, "enforce-targetfile-scope")).toEqual(DENIED);
    expect(r.stderr).toContain("lib/cursor-import-stand-aside.mjs");
  });
});

describe("block-git-during-off-rail fail-closed on error", () => {
  it("exits 2 on unparseable stdin while off-rail", () => {
    const root = makeRoot({ offRail: true });
    // Control: the same root denies git commit through the normal path.
    expect(denied(runHook(BLOCK_GIT, root, GIT_COMMIT))).toBe(true);
    const r = runHook(BLOCK_GIT, root, UNPARSEABLE);
    expect(outcome(r, "block-git-during-off-rail")).toEqual(DENIED);
    expect(r.stdout).toBe("");
  });

  it("exits 2 when main throws while off-rail", () => {
    const hooks = hooksCopy((dir) => fs.writeFileSync(path.join(dir, "system", "hook-output.mjs"), THROWING_HOOK_OUTPUT));
    const root = makeRoot({ offRail: true });
    // Control: the canonical tree reaches the ship routing for this command and denies there.
    expect(decisionOf(runHook(BLOCK_GIT, root, GIT_COMMIT).stdout)).toBe("deny");
    const r = runHook(path.join(hooks, "system", "block-git-during-off-rail.mjs"), root, GIT_COMMIT);
    expect(outcome(r, "block-git-during-off-rail")).toEqual(DENIED);
    expect(r.stderr).not.toContain("injected getProjectId failure");
    expect(r.stdout).toBe("");
  });

  it("exits 0 on unparseable stdin while on-rail", () => {
    const root = makeRoot();
    expect(fs.existsSync(path.join(root, BAK_REL))).toBe(false);
    const r = runHook(BLOCK_GIT, root, UNPARSEABLE);
    expect(r.status).toBe(0);
    expect(r.stdout).toBe("");
  });

  it("exits 2 on unparseable stdin when the off-rail probe cannot establish inactivity", () => {
    const self = rootWithLink(BAK_REL, "self");
    const dangling = rootWithLink(BAK_REL, "dangling");
    expect([fs.existsSync(path.join(self, BAK_REL)), fs.existsSync(path.join(dangling, BAK_REL))]).toEqual([false, false]);
    expect(outcome(runHook(BLOCK_GIT, self, UNPARSEABLE), "block-git-during-off-rail")).toEqual(DENIED);
    expect(outcome(runHook(BLOCK_GIT, dangling, UNPARSEABLE), "block-git-during-off-rail")).toEqual(DENIED);
  });

  it("exits 2 on a null payload while off-rail and 0 while on-rail", () => {
    const off = runHook(BLOCK_GIT, makeRoot({ offRail: true }), "null");
    const on = runHook(BLOCK_GIT, makeRoot(), "null");
    expect(outcome(off, "block-git-during-off-rail")).toEqual(DENIED);
    expect(on.status).toBe(0);
    expect(on.stdout).toBe("");
  });

  it("writes nothing to stdout on its fail-closed denies", () => {
    const root = makeRoot({ offRail: true });
    const runs = [UNPARSEABLE, "null", "42"].map((payload) => runHook(BLOCK_GIT, root, payload));
    expect(runs.map((r) => r.status)).toEqual([2, 2, 2]);
    expect(runs.map((r) => r.stdout)).toEqual(["", "", ""]);
  });

  it("denies git commit while hooks.bak is a self-referential or dangling symlink", () => {
    // Control: with no hooks.bak the command passes through with exit 0 and empty stdout.
    const onRail = runHook(BLOCK_GIT, makeRoot(), GIT_COMMIT);
    expect([onRail.status, onRail.stdout]).toEqual([0, ""]);
    const self = runHook(BLOCK_GIT, rootWithLink(BAK_REL, "self"), GIT_COMMIT);
    const dangling = runHook(BLOCK_GIT, rootWithLink(BAK_REL, "dangling"), GIT_COMMIT);
    expect([denied(self), denied(dangling)]).toEqual([true, true]);
  });
});

describe("system hook copies", () => {
  it("no copy carries the fail-open comment", () => {
    const failures = [];
    let read = 0;
    for (const dir of [CANONICAL_DIR, ...COPY_DIRS]) {
      for (const name of HOOK_FILES) {
        const src = fs.readFileSync(path.join(REPO, dir, name), "utf8");
        read++;
        for (const text of FAIL_OPEN_TEXTS) if (src.includes(text)) failures.push(`${path.join(dir, name)} contains ${text}`);
      }
    }
    expect(read).toBe(9);
    expect(failures).toEqual([]);
  });

  it("deployed and template copies are byte-identical to packages/hooks/system", () => {
    const mismatched = [];
    let compared = 0;
    for (const dir of COPY_DIRS) {
      for (const name of HOOK_FILES) {
        const canonical = fs.readFileSync(path.join(REPO, CANONICAL_DIR, name));
        const copy = fs.readFileSync(path.join(REPO, dir, name));
        compared++;
        // backlog.fix.offrail-bash-refuses-env-settings-policy-writes: the system tier stays in .routekit/hooks
        // during an off-rail session, and the rks_guardrails_on hook deploy writes it from packages/hooks. Until
        // then a deployed copy (COPY_DIRS[0]) may still be HEAD's committed copy; any other content is a
        // mismatch. The template copies must always equal canonical.
        const offRailHead = () => dir === COPY_DIRS[0] && isOffRailSession(REPO) && deployedEqualsCommitted(REPO, `system/${name}`);
        if (!copy.equals(canonical) && !offRailHead()) mismatched.push(path.join(dir, name));
      }
    }
    expect(compared).toBe(6);
    expect(mismatched).toEqual([]);
  });

  it("the three hooks have only builtin static imports and load the stand-aside predicate dynamically", () => {
    const failures = [];
    const counts = [];
    for (const name of HOOK_FILES) {
      const src = fs.readFileSync(path.join(REPO, CANONICAL_DIR, name), "utf8");
      const specs = [...src.matchAll(STATIC_IMPORT)].map((m) => m[1]);
      counts.push(specs.length);
      for (const spec of specs) if (!isBuiltin(spec)) failures.push(`${name}: static import ${spec}`);
      if (!STAND_ASIDE_DYNAMIC_IMPORT.test(src)) failures.push(`${name}: no dynamic import of ../lib/cursor-import-stand-aside.mjs`);
    }
    expect(counts.every((n) => n > 0)).toBe(true);
    expect(failures).toEqual([]);
  });
});
