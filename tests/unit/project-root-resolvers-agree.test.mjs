// backlog.feat.mcp-boot-root-validity.root-resolvers-agree — AC4, AC6
//
// Pure modules, no server. Every case pins ROUTEKIT_PROJECT_ROOT / RKS_PROJECT_ROOT /
// CLAUDE_PROJECT_DIR / HOME to temporary fixture paths and restores them after each test.
// os.homedir() reads HOME on POSIX; the AC6 cases assert that before relying on it.
import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { envProjectRoot } from "../../packages/mcp-rks/src/project-context.mjs";
import { getProjectRoot } from "../../packages/mcp-rks/src/shared/path-utils.mjs";

const ROOT_KEYS = ["ROUTEKIT_PROJECT_ROOT", "RKS_PROJECT_ROOT", "CLAUDE_PROJECT_DIR"];
const ENV_KEYS = [...ROOT_KEYS, "HOME"];
const SERVER_SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../packages/mcp-rks/src/server.mjs");

const tmpBase = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "project-root-resolvers-")));
const projectRoot = path.join(tmpBase, "project");
fs.mkdirSync(projectRoot, { recursive: true });
const otherDir = path.join(tmpBase, "other");
fs.mkdirSync(otherDir, { recursive: true });
const missingRoot = path.join(tmpBase, "does-not-exist");
const homeDir = path.join(tmpBase, "home");
fs.mkdirSync(path.join(homeDir, "x"), { recursive: true });

let saved;
beforeEach(() => {
  saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  for (const k of ROOT_KEYS) delete process.env[k];
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  vi.restoreAllMocks();
});
afterAll(() => {
  try { fs.rmSync(tmpBase, { recursive: true, force: true }); } catch { /* best-effort */ }
});

function setRootEnv(env) {
  for (const k of ROOT_KEYS) delete process.env[k];
  Object.assign(process.env, env);
}

describe("root resolvers agree when envProjectRoot resolves", () => {
  it("ROUTEKIT_PROJECT_ROOT set: both resolvers return it", () => {
    setRootEnv({ ROUTEKIT_PROJECT_ROOT: projectRoot });
    expect(envProjectRoot()).toBe(projectRoot);
    expect(getProjectRoot()).toBe(projectRoot);
  });

  it("RKS_PROJECT_ROOT alone: both resolvers return it", () => {
    setRootEnv({ RKS_PROJECT_ROOT: projectRoot });
    expect(envProjectRoot()).toBe(projectRoot);
    expect(getProjectRoot()).toBe(projectRoot);
  });

  it("ROUTEKIT_PROJECT_ROOT with a differing CLAUDE_PROJECT_DIR: both resolvers return ROUTEKIT_PROJECT_ROOT", () => {
    setRootEnv({ ROUTEKIT_PROJECT_ROOT: projectRoot, CLAUDE_PROJECT_DIR: otherDir });
    expect(envProjectRoot()).toBe(projectRoot);
    expect(getProjectRoot()).toBe(projectRoot);
  });

  it("RKS_PROJECT_ROOT with a differing CLAUDE_PROJECT_DIR: both resolvers return RKS_PROJECT_ROOT", () => {
    setRootEnv({ RKS_PROJECT_ROOT: projectRoot, CLAUDE_PROJECT_DIR: otherDir });
    expect(envProjectRoot()).toBe(projectRoot);
    expect(getProjectRoot()).toBe(projectRoot);
  });
});

describe("fallback order when envProjectRoot is null", () => {
  it("a nonexistent ROUTEKIT_PROJECT_ROOT with CLAUDE_PROJECT_DIR set: envProjectRoot is null and getProjectRoot returns CLAUDE_PROJECT_DIR, never the nonexistent path", () => {
    setRootEnv({ ROUTEKIT_PROJECT_ROOT: missingRoot, CLAUDE_PROJECT_DIR: otherDir });
    expect(envProjectRoot()).toBeNull();
    expect(getProjectRoot()).toBe(otherDir);
    expect(getProjectRoot()).not.toBe(missingRoot);
  });

  it("a nonexistent ROUTEKIT_PROJECT_ROOT with no CLAUDE_PROJECT_DIR: getProjectRoot returns process.cwd()", () => {
    setRootEnv({ ROUTEKIT_PROJECT_ROOT: missingRoot });
    expect(envProjectRoot()).toBeNull();
    expect(getProjectRoot()).toBe(process.cwd());
    expect(getProjectRoot()).not.toBe(missingRoot);
  });

  it("no root variable and CLAUDE_PROJECT_DIR set: getProjectRoot returns CLAUDE_PROJECT_DIR", () => {
    setRootEnv({ CLAUDE_PROJECT_DIR: otherDir });
    expect(envProjectRoot()).toBeNull();
    expect(getProjectRoot()).toBe(otherDir);
  });
});

describe("tilde expansion", () => {
  it("ROUTEKIT_PROJECT_ROOT=~/x resolves to path.join(os.homedir(), 'x') in both resolvers, never <cwd>/~/x", () => {
    process.env.HOME = homeDir;
    setRootEnv({ ROUTEKIT_PROJECT_ROOT: "~/x" });
    const expected = path.join(os.homedir(), "x");
    expect(expected).toBe(path.join(homeDir, "x"));
    expect(envProjectRoot()).toBe(expected);
    expect(getProjectRoot()).toBe(expected);
    expect(envProjectRoot()).not.toBe(path.resolve(process.cwd(), "~/x"));
    expect(getProjectRoot()).not.toBe(path.resolve(process.cwd(), "~/x"));
  });

  it("ROUTEKIT_PROJECT_ROOT=~ resolves to os.homedir() in both resolvers", () => {
    process.env.HOME = homeDir;
    setRootEnv({ ROUTEKIT_PROJECT_ROOT: "~" });
    expect(os.homedir()).toBe(homeDir);
    expect(envProjectRoot()).toBe(os.homedir());
    expect(getProjectRoot()).toBe(os.homedir());
  });
});

describe("tilde expansion edge cases", () => {
  it("RKS_PROJECT_ROOT=~/x is expanded the same way", () => {
    process.env.HOME = homeDir;
    setRootEnv({ RKS_PROJECT_ROOT: "~/x" });
    expect(envProjectRoot()).toBe(path.join(homeDir, "x"));
    expect(getProjectRoot()).toBe(path.join(homeDir, "x"));
  });

  it("a ~/missing value that does not exist is null, and getProjectRoot falls back instead of returning <cwd>/~/missing", () => {
    process.env.HOME = homeDir;
    setRootEnv({ ROUTEKIT_PROJECT_ROOT: "~/missing", CLAUDE_PROJECT_DIR: otherDir });
    expect(envProjectRoot()).toBeNull();
    expect(getProjectRoot()).toBe(otherDir);
  });

  it("a ~user form is not expanded", () => {
    process.env.HOME = homeDir;
    setRootEnv({ ROUTEKIT_PROJECT_ROOT: "~nobody-rks-test/x", CLAUDE_PROJECT_DIR: otherDir });
    expect(envProjectRoot()).toBeNull();
    expect(getProjectRoot()).not.toContain(homeDir);
  });
});

describe("bootServer uses the shared resolver", () => {
  it("server.mjs resolves bootServer's project root with getProjectRoot() and keeps no inline ROUTEKIT_PROJECT_ROOT || CLAUDE_PROJECT_DIR resolver", () => {
    const src = fs.readFileSync(SERVER_SRC, "utf8");
    expect(src).toMatch(/const projectRoot = getProjectRoot\(\);/);
    expect(src).toMatch(/import\s*\{[^}]*\bgetProjectRoot\b[^}]*\}\s*from\s*["']\.\/shared\/path-utils\.mjs["']/);
    expect(src).not.toContain("process.env.ROUTEKIT_PROJECT_ROOT || process.env.CLAUDE_PROJECT_DIR");
  });
});

describe("redirecting unit tests clear ambient root variables", () => {
  it("session-state, write-ledger, read-classification and git-provenance-removal tests delete ROUTEKIT_PROJECT_ROOT and RKS_PROJECT_ROOT before setting CLAUDE_PROJECT_DIR", () => {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const files = [
      "session-state.test.mjs",
      "write-ledger.test.mjs",
      "read-classification.test.mjs",
      "git-provenance-removal.test.mjs",
    ];
    // Collect every violation inside the loop and assert once after it, so no
    // assertion lives only inside a loop body (iteration_only_assertion).
    const violations = [];
    for (const name of files) {
      const src = fs.readFileSync(path.join(here, name), "utf8");
      const setAt = src.indexOf("process.env.CLAUDE_PROJECT_DIR = TEST_PROJECT_DIR;");
      if (setAt === -1) {
        violations.push(name + ": no CLAUDE_PROJECT_DIR = TEST_PROJECT_DIR line");
        continue;
      }
      for (const key of ["ROUTEKIT_PROJECT_ROOT", "RKS_PROJECT_ROOT"]) {
        const delAt = src.indexOf("delete process.env." + key + ";");
        if (delAt === -1) violations.push(name + ": no delete of " + key);
        else if (delAt > setAt) violations.push(name + ": delete of " + key + " comes after the CLAUDE_PROJECT_DIR line");
      }
    }
    expect(files).toHaveLength(4);
    expect(violations).toEqual([]);
  });
});

describe("stale root warning is emitted once per path", () => {
  it("a repeated nonexistent ROUTEKIT_PROJECT_ROOT logs one warning, and a different missing path logs its own", () => {
    const first = path.join(tmpBase, "warn-once-a");
    const second = path.join(tmpBase, "warn-once-b");
    const warningsFor = (p) => console.error.mock.calls.filter((args) => String(args[0]).includes(p)).length;
    setRootEnv({ ROUTEKIT_PROJECT_ROOT: first });
    expect(envProjectRoot()).toBeNull();
    expect(envProjectRoot()).toBeNull();
    expect(envProjectRoot()).toBeNull();
    expect(warningsFor(first)).toBe(1);
    setRootEnv({ ROUTEKIT_PROJECT_ROOT: second });
    expect(envProjectRoot()).toBeNull();
    expect(warningsFor(second)).toBe(1);
  });
});
