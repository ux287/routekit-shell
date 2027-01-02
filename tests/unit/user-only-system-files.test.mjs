import { describe, it, expect, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import {
  USER_ONLY_SYSTEM_FILE_PATTERNS,
  isUserOnlySystemFile,
  isRailServedSystemFile,
  railNamedFor,
} from "../../packages/hooks/lib/user-only-system-files.mjs";

// backlog.feat.system-file-signed-apply-rail: the one Class 1 definition and the hook that uses it.
// Hook runs are subprocesses: every spawnSync passes timeout: 15_000.
const REPO_ROOT = path.resolve(import.meta.dirname, "../..");
const HOOK = path.join(REPO_ROOT, "packages/hooks/system/protect-system-files.mjs");
const LIB = path.join(REPO_ROOT, "packages/hooks/lib/user-only-system-files.mjs");
const HOOK_TIMEOUT = 15_000;
const WRITE_TOOLS = ["Edit", "Write", "MultiEdit", "NotebookEdit"];

const CLASS_1 = [
  "CLAUDE.md",
  "docs/CLAUDE.md",
  "templates/generic/CLAUDE.md",
  ".claude/settings.json",
  ".claude/settings.local.json",
  "pkg/.claude/settings.json",
  ".env",
  ".env.local",
  "config/.env.production",
  ".ENV",
];
const NOT_CLASS_1 = [
  "src/app.js",
  "CLAUDE.md.bak",
  "claude.md",
  "notes/CLAUDE-notes.md",
  ".claude/commands/x.md",
  ".env.example",
  "config/.env.example",
  "envfile",
];

const temps = [];
afterEach(() => {
  for (const p of temps.splice(0)) fs.rmSync(p, { recursive: true, force: true });
});

function tempDir(tag) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `user-only-${tag}-`));
  temps.push(dir);
  return dir;
}

/** A project directory; routekit when it holds packages/mcp-rks/package.json. */
function project(kind) {
  const dir = tempDir(kind);
  if (kind === "routekit") {
    fs.mkdirSync(path.join(dir, "packages", "mcp-rks"), { recursive: true });
    fs.writeFileSync(path.join(dir, "packages", "mcp-rks", "package.json"), "{}\n");
  }
  return dir;
}

/** A lone copy of the hook in <dir>/system/, with lib/ holding libText (or no lib/ when null). */
function hookCopy(libText) {
  const dir = tempDir("hook");
  fs.mkdirSync(path.join(dir, "system"), { recursive: true });
  fs.copyFileSync(HOOK, path.join(dir, "system", "protect-system-files.mjs"));
  if (libText !== null) {
    fs.mkdirSync(path.join(dir, "lib"), { recursive: true });
    fs.writeFileSync(path.join(dir, "lib", "user-only-system-files.mjs"), libText);
  }
  return path.join(dir, "system", "protect-system-files.mjs");
}

function runHook(hookPath, projectDir, rel, tool = "Write") {
  const field = tool === "NotebookEdit" ? "notebook_path" : "file_path";
  const payload = { tool_name: tool, tool_input: { [field]: path.join(projectDir, rel), content: "x\n" } };
  const r = spawnSync(process.execPath, [hookPath], {
    input: JSON.stringify(payload),
    encoding: "utf8",
    env: { ...process.env, CLAUDE_PROJECT_DIR: projectDir },
    timeout: HOOK_TIMEOUT,
  });
  return { status: r.status, stderr: r.stderr || "" };
}

describe("user-only system files", () => {
  it("matches exactly the hook's Class 1 set over the corpus", () => {
    const lone = hookCopy(null);
    const dir = project("child");
    for (const rel of [...CLASS_1, ...NOT_CLASS_1]) {
      const inline = runHook(lone, dir, rel).status === 2;
      expect(isUserOnlySystemFile(rel), rel).toBe(inline);
    }
    for (const rel of CLASS_1) expect(isUserOnlySystemFile(rel), rel).toBe(true);
    for (const rel of NOT_CLASS_1) expect(isUserOnlySystemFile(rel), rel).toBe(false);
    expect(USER_ONLY_SYSTEM_FILE_PATTERNS).toHaveLength(5);
    expect(Object.isFrozen(USER_ONLY_SYSTEM_FILE_PATTERNS)).toBe(true);
  }, 120_000);

  it("normalizes absolute and backslash paths and rejects non-strings", () => {
    expect(isUserOnlySystemFile("/home/u/repo/CLAUDE.md")).toBe(true);
    expect(isUserOnlySystemFile("C:\\repo\\.claude\\settings.json")).toBe(true);
    expect(isUserOnlySystemFile("docs\\CLAUDE.md")).toBe(true);
    expect(isUserOnlySystemFile("C:\\repo\\src\\app.js")).toBe(false);
    for (const v of [null, undefined, 42, "", {}, []]) expect(isUserOnlySystemFile(v)).toBe(false);
    expect(isRailServedSystemFile(".env.local")).toBe(false);
    expect(isRailServedSystemFile("CLAUDE.md")).toBe(true);
  });

  it("the hook with the lib present denies every Class 1 path to every write tool", () => {
    const dir = project("child");
    for (const tool of WRITE_TOOLS) {
      for (const rel of ["CLAUDE.md", ".claude/settings.json", ".env.local"]) {
        expect(runHook(HOOK, dir, rel, tool).status, `${tool} ${rel}`).toBe(2);
      }
    }
    expect(runHook(HOOK, dir, "src/app.js").status).toBe(0);
  }, 120_000);

  it("the hook without the lib, or with a malformed lib, still denies Class 1 paths", () => {
    const dir = project("routekit");
    const variants = [hookCopy(null), hookCopy("export const nothing = 1;\n"), hookCopy("this is not javascript {\n")];
    const failures = [];
    let runs = 0;
    for (const hookPath of variants) {
      for (const rel of CLASS_1) {
        const r = runHook(hookPath, dir, rel);
        runs += 1;
        if (r.status !== 2 || !r.stderr.includes("protected system file")) failures.push(`${hookPath} ${rel} ${r.status}`);
      }
    }
    expect(runs).toBe(variants.length * CLASS_1.length);
    expect(failures).toEqual([]);
  }, 180_000);

  it("the hook source keeps builtin-only static imports and a guarded dynamic lib import", () => {
    const src = fs.readFileSync(HOOK, "utf8");
    const specifiers = [...src.matchAll(/^import\s[^;]*?from\s+"([^"]+)";/gm)].map((m) => m[1]);
    expect(specifiers.length).toBeGreaterThan(0);
    for (const s of specifiers) expect(s.startsWith("node:"), s).toBe(true);
    expect(src).toContain("async function loadUserOnlyLib()");
    const at = src.indexOf("../lib/user-only-system-files.mjs");
    expect(at).toBeGreaterThan(0);
    const tryAt = src.lastIndexOf("try {", at);
    const fnAt = src.indexOf("async function loadUserOnlyLib()");
    expect(tryAt).toBeGreaterThan(fnAt);
    expect(src).toContain("const PROTECTED_PATTERNS = [");
    expect(src).toContain("if (inlineRefuses || libRefuses) {");
  });

  it("in a routekit copy the Class 1 refusal names the rail and the user's own editor", () => {
    const dir = project("routekit");
    for (const rel of ["CLAUDE.md", "docs/CLAUDE.md", ".claude/settings.json"]) {
      const r = runHook(HOOK, dir, rel);
      expect(r.status, rel).toBe(2);
      expect(r.stderr).toContain("rks_system_file_propose");
      expect(r.stderr).toContain("routekit system-file apply <storyId>");
      expect(r.stderr).toContain("own editor");
    }
    const env = runHook(HOOK, dir, ".env.local");
    expect(env.status).toBe(2);
    expect(env.stderr).not.toContain("rks_system_file_propose");
    expect(env.stderr).toContain("own editor");
  }, 120_000);

  it("in a child the settings refusal names only the user's own editor and root CLAUDE.md names the rail", () => {
    const dir = project("child");
    const settings = runHook(HOOK, dir, ".claude/settings.json");
    expect(settings.status).toBe(2);
    expect(settings.stderr).not.toContain("rks_system_file_propose");
    expect(settings.stderr).toContain("own editor");
    const root = runHook(HOOK, dir, "CLAUDE.md");
    expect(root.status).toBe(2);
    expect(root.stderr).toContain("rks_system_file_propose");
    const nested = runHook(HOOK, dir, "docs/CLAUDE.md");
    expect(nested.status).toBe(2);
    expect(nested.stderr).not.toContain("rks_system_file_propose");
  }, 120_000);

  it("railNamedFor names the rail only where the rail serves the path", () => {
    expect(railNamedFor("CLAUDE.md", "routekit")).toBe(true);
    expect(railNamedFor("docs/CLAUDE.md", "routekit")).toBe(true);
    expect(railNamedFor(".claude/settings.json", "routekit")).toBe(true);
    expect(railNamedFor(".env", "routekit")).toBe(false);
    expect(railNamedFor("CLAUDE.md", "child")).toBe(true);
    expect(railNamedFor("docs/CLAUDE.md", "child")).toBe(false);
    expect(railNamedFor(".claude/settings.json", "child")).toBe(false);
    expect(railNamedFor("CLAUDE.md", undefined)).toBe(false);
    expect(railNamedFor("CLAUDE.md", "other")).toBe(false);
    expect(railNamedFor("src/app.js", "routekit")).toBe(false);
  });

  it("an environment-file refusal names neither rail route in a routekit copy or a child", () => {
    const outcomes = [];
    for (const kind of ["routekit", "child"]) {
      const dir = project(kind);
      for (const rel of [".env", "config/.env.production"]) {
        const r = runHook(HOOK, dir, rel);
        outcomes.push({
          kind,
          rel,
          status: r.status,
          refused: r.stderr.includes("is a protected system file"),
          editor: r.stderr.includes("own editor"),
          propose: r.stderr.includes("rks_system_file_propose"),
          apply: r.stderr.includes("routekit system-file apply"),
        });
      }
    }
    const expected = ["routekit", "child"].flatMap((kind) =>
      [".env", "config/.env.production"].map((rel) => ({ kind, rel, status: 2, refused: true, editor: true, propose: false, apply: false }))
    );
    expect(outcomes).toEqual(expected);
    // Positive control: in the same routekit fixture shape, root CLAUDE.md names both rail routes.
    const control = runHook(HOOK, project("routekit"), "CLAUDE.md");
    expect(control.status).toBe(2);
    expect(control.stderr).toContain("rks_system_file_propose");
    expect(control.stderr).toContain("routekit system-file apply");
  }, 120_000);

  // The template seed copies are written by scripts/sync-hooks.mjs (run during the off-rail session and again by
  // rks_guardrails_on's hook deploy); the story never lists them. The installed .routekit/hooks copy is compared
  // only outside an off-rail session, when the hooks are in place.
  it("the three lib copies and the three hook copies are byte-identical", () => {
    const pairs = [
      [LIB, "lib/user-only-system-files.mjs"],
      [HOOK, "system/protect-system-files.mjs"],
    ];
    const offRail = fs.existsSync(path.join(REPO_ROOT, ".routekit", "hooks.bak"));
    const mismatched = [];
    const compared = [];
    for (const [canonical, rel] of pairs) {
      const want = fs.readFileSync(canonical);
      const copies = [path.join(REPO_ROOT, "templates/generic/.routekit/hooks", rel)];
      if (!offRail) copies.push(path.join(REPO_ROOT, ".routekit/hooks", rel));
      for (const copy of copies) {
        compared.push(copy);
        if (!fs.existsSync(copy) || !fs.readFileSync(copy).equals(want)) mismatched.push(copy);
      }
    }
    expect(compared.length).toBeGreaterThanOrEqual(pairs.length);
    expect(mismatched).toEqual([]);
  });
});
