/**
 * backlog.feat.offrail-git-read-rail: admission sets, the read-only and remote lanes, the advertised
 * schema (read from the golden that mcp-surface-characterization pins to the live server), the zod
 * schema source, PROGRAM_CONFIG_KEYS parity with the shell hook, the secret-path rule and the exports.
 * Unit tier: no spawn; server.mjs and the hook are read as text only.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  COMMON_TOOL_NAMES,
  STATE_BYPASS_TOOL_NAMES,
  UNPROTECTED_TOOL_NAMES,
  READ_ONLY_EXEMPT_TOOL_NAMES,
} from "../../packages/mcp-rks/src/shared/admission-table.mjs";
import { READ_ONLY_TOOLS, REMOTE_LANE_TOOLS, decideLane, readLanePolicy } from "../../packages/mcp-rks/src/shared/lane-policy.mjs";
import * as ogr from "../../packages/mcp-rks/src/shared/offrail-git-read.mjs";

const TOOL = "rks_offrail_git_read";
const NL = "\n";
const readRel = (rel) => readFileSync(new URL(rel, import.meta.url), "utf8");

describe("rks_offrail_git_read admission", () => {
  it("AC10 is in COMMON and STATE_BYPASS and not in UNPROTECTED, READ_ONLY_EXEMPT or REMOTE_LANE_TOOLS", () => {
    expect(COMMON_TOOL_NAMES).toContain(TOOL);
    expect(STATE_BYPASS_TOOL_NAMES).toContain(TOOL);
    expect(UNPROTECTED_TOOL_NAMES).not.toContain(TOOL);
    expect(READ_ONLY_EXEMPT_TOOL_NAMES).not.toContain(TOOL);
    expect(REMOTE_LANE_TOOLS.has(TOOL)).toBe(false);
    expect(decideLane({ lane: "remote", policy: readLanePolicy({}), tool: TOOL, args: {}, tokenValid: true, bootProjectId: "p" })).not.toBeNull();
  });

  it("read-only lane refuses it with lane_read_only", () => {
    expect(READ_ONLY_TOOLS.has(TOOL)).toBe(false);
    const policy = readLanePolicy({ lanes: { dispatch: "read-only" } });
    expect(decideLane({ lane: "dispatch", policy, tool: TOOL, args: {} })).toMatchObject({ ok: false, reason: "lane_read_only" });
    // Control: a READ_ONLY_TOOLS member on the same lane is admitted.
    expect(decideLane({ lane: "dispatch", policy, tool: "rks_git_state", args: {} })).toBeNull();
  });

  it("AC10 advertised input schema is projectId, action, outputPath, optional rev and path, and _governorToken", () => {
    const golden = JSON.parse(readRel("../integration/fixtures/mcp-surface.golden.json"));
    const entry = golden.tools.find((t) => t.name === TOOL);
    expect(entry).toBeDefined();
    expect(Object.keys(entry.inputSchema.properties).sort()).toEqual(["_governorToken", "action", "outputPath", "path", "projectId", "rev"]);
    expect([...entry.inputSchema.required].sort()).toEqual(["action", "outputPath", "projectId"]);
    expect(entry.inputSchema.properties.action.enum).toEqual(["diff", "show"]);
    const server = readRel("../../packages/mcp-rks/src/server.mjs");
    const start = server.indexOf("const offRailGitReadSchema = z.object({");
    expect(start).toBeGreaterThan(-1);
    const body = server.slice(start, server.indexOf(NL + "});", start));
    const keys = body.split(NL).slice(1).map((l) => l.match(/^ {2}([A-Za-z_][A-Za-z0-9_]*):/)?.[1]).filter(Boolean);
    expect(keys).toEqual(["projectId", "action", "outputPath", "rev", "path"]);
    expect(server).toContain("  rks_offrail_git_read: offRailGitReadSchema,");
    expect(server).not.toContain("export const offRailGitReadSchema");
  });

  it("AC11 PROGRAM_CONFIG_KEYS matches the hook GIT_PROGRAM_CONFIG_KEYS and core.fsmonitor semantics", () => {
    const hook = readRel("../../packages/hooks/write/redirect-bash-to-governor.mjs");
    const start = hook.indexOf("const GIT_PROGRAM_CONFIG_KEYS = [");
    expect(start).toBeGreaterThan(-1);
    const lines = hook.slice(start, hook.indexOf(NL + "];", start)).split(NL).slice(1).map((l) => l.trim()).filter((l) => l.startsWith("/"));
    const hookKeys = lines.map((l) => {
      const end = l.lastIndexOf("/");
      return [l.slice(1, end), l.slice(end + 1).replace(",", "")];
    });
    expect(hookKeys.length).toBeGreaterThan(0);
    expect(ogr.PROGRAM_CONFIG_KEYS.map((re) => [re.source, re.flags])).toEqual(hookKeys);
    const notPrograms = ["false", "FALSE", " false ", "False"];
    const programs = ["true", "/usr/local/bin/watchman-hook", ""];
    expect(notPrograms.map((v) => ogr.isProgramConfigEntry("core.fsmonitor", v))).toEqual([false, false, false, false]);
    expect(programs.map((v) => ogr.isProgramConfigEntry("core.fsmonitor", v))).toEqual([true, true, true]);
  });

  it("the secret-path rule matches .env and .env.* basenames only", () => {
    const secret = [".env", "sub/.env", ".env.local", "a/b/.env.production"];
    const notSecret = [".envrc", "env", "a.env", "sub/env.local", ".environment"];
    expect(Object.fromEntries(secret.map((p) => [p, ogr.isSecretPath(p)]))).toEqual(Object.fromEntries(secret.map((p) => [p, true])));
    expect(Object.fromEntries(notSecret.map((p) => [p, ogr.isSecretPath(p)]))).toEqual(Object.fromEntries(notSecret.map((p) => [p, false])));
  });

  it("exports the helpers dependants import", () => {
    const fns = ["resolveScratchpadOutput", "fixedGitEnv", "resolveGitBinary", "assertNoProgramConfig", "isProgramConfigEntry", "isSecretPath", "assertActiveSession", "assertOffRailOwner", "offRailGitRead", "createPrivateHome", "removePrivateHome", "privateHomeXdg"];
    expect(Object.fromEntries(fns.map((name) => [name, typeof ogr[name]]))).toEqual(Object.fromEntries(fns.map((name) => [name, "function"])));
    expect(ogr.PRIVATE_HOME_PREFIX).toBe("rks-offrail-git-home-");
    expect(Array.isArray(ogr.PROGRAM_CONFIG_KEYS)).toBe(true);
    expect(ogr.GIT_CANDIDATES).toEqual(["/usr/bin/git", "/usr/local/bin/git", "/opt/homebrew/bin/git"]);
    expect(ogr.OUTPUT_CAP_BYTES).toBe(64 * 1024 * 1024);
    expect(Array.isArray(ogr.GIT_OVERRIDES)).toBe(true);
    class Sub extends ogr.OffRailGitReadError {}
    const err = new Sub("program_config_present", "m", { keys: ["core.pager"] });
    expect(err).toBeInstanceOf(Error);
    expect(err.reason).toBe("program_config_present");
    expect(err.keys).toEqual(["core.pager"]);
  });

  it("AC15 GIT_OVERRIDES is --no-pager followed by the seven -c hardening overrides", () => {
    expect(ogr.GIT_OVERRIDES).toEqual([
      "--no-pager",
      "-c", "core.fsmonitor=false",
      "-c", "core.hooksPath=/dev/null",
      "-c", "core.quotePath=false",
      "-c", "credential.helper=",
      "-c", "protocol.ext.allow=never",
      "-c", "gc.auto=0",
      "-c", "maintenance.auto=false",
    ]);
  });

  it("AC15 fixedGitEnv extra adds only the temporary-index keys and refuses any other key with env_key_not_allowed", () => {
    // fixedGitEnv only checks that home is absolute; this directory is never created and nothing is spawned.
    const home = path.join(os.tmpdir(), "rks-ogr-unit-home-not-created");
    const attempt = (extra) => {
      try {
        return { env: ogr.fixedGitEnv(home, extra) };
      } catch (err) {
        return { error: err instanceof ogr.OffRailGitReadError, reason: err?.reason, keys: err?.keys };
      }
    };
    const refusal = (keys) => ({ error: true, reason: "env_key_not_allowed", keys });
    const refusedExtras = [
      { HOME: "/x" },
      { GIT_CONFIG_GLOBAL: "/x" },
      { XDG_CONFIG_HOME: "/x" },
      { GIT_CONFIG_NOSYSTEM: "0" },
      { PATH: "/x" },
      { GIT_INDEX_FILE: "/x/index", HOME: "/x" },
    ];
    // Collected first, asserted once: six attempts, each refused naming only the refused key.
    const outcomes = refusedExtras.map((extra) => attempt(extra));
    expect(outcomes).toHaveLength(6);
    expect(outcomes).toEqual([
      refusal(["HOME"]),
      refusal(["GIT_CONFIG_GLOBAL"]),
      refusal(["XDG_CONFIG_HOME"]),
      refusal(["GIT_CONFIG_NOSYSTEM"]),
      refusal(["PATH"]),
      refusal(["HOME"]),
    ]);
    const base = ogr.fixedGitEnv(home);
    expect(Object.keys(base).sort()).toEqual(["GIT_CONFIG_GLOBAL", "GIT_CONFIG_NOSYSTEM", "GIT_NO_REPLACE_OBJECTS", "GIT_OPTIONAL_LOCKS", "GIT_TERMINAL_PROMPT", "HOME", "LC_ALL", "XDG_CACHE_HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME"]);
    expect(base.HOME).toBe(home);
    const index = path.join(home, "index");
    // Exactly the ten fixed keys plus GIT_INDEX_FILE, every fixed value unchanged.
    expect(ogr.fixedGitEnv(home, { GIT_INDEX_FILE: index })).toEqual({ ...base, GIT_INDEX_FILE: index });
    const temp = { GIT_INDEX_FILE: index, GIT_OBJECT_DIRECTORY: path.join(home, "objects"), GIT_ALTERNATE_OBJECT_DIRECTORIES: "/repo/.git/objects" };
    expect(ogr.fixedGitEnv(home, temp)).toEqual({ ...base, ...temp });
  });
});
