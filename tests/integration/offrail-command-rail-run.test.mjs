/**
 * backlog.feat.offrail-command-rail: rks_offrail_run (guardrailsRunCommand) ownership, scope, the
 * run-time test-file check and spawn, on a session opened by the real rks_guardrails_off in a temp git
 * repository. HOME, USERPROFILE and XDG_CONFIG_HOME point at a temp directory (isolateEnv). Real spawns
 * carry an explicit timeout; every other spawn is injected.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { guardrailsRunCommand } from "../../packages/mcp-rks/src/server/guardrails-audit.mjs";
import { RUN_TIMEOUT_MS, INLINE_STREAM_CAP_BYTES, RUN_HOME_PREFIX } from "../../packages/mcp-rks/src/shared/offrail-command-scope.mjs";
import { partitionByConfigAllTiers } from "../../packages/mcp-rks/src/exec/command-runner.mjs";
import {
  TEST_TIMEOUT, SCOPE_FILE, AC1_TEST_FILES, OK_SCRIPT,
  isolateEnv, cleanupFixtures, makeProject, openSession, ownerLease, recordingSpawn, commandsSection, tempDir, listTree,
} from "./offrail-command-rail.fixtures.mjs";

let restoreEnv = null;
beforeEach(() => {
  restoreEnv = isolateEnv();
});
afterEach(() => {
  restoreEnv?.();
  restoreEnv = null;
  cleanupFixtures();
});

const ENV_KEYS = ["FORCE_COLOR", "GIT_CONFIG_GLOBAL", "GIT_CONFIG_NOSYSTEM", "GIT_TERMINAL_PROMPT", "HOME", "LC_ALL", "NO_COLOR", "PATH", "TMPDIR", "XDG_CACHE_HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME"];
const PRINT = { id: "print", argv: ["node", OK_SCRIPT] };

const run = (dir, commandId, deps = {}, extra = {}) => guardrailsRunCommand(dir, { commandId, token: "fixture-token", ...extra }, { checkLease: ownerLease, ...deps });

async function opened(project = {}) {
  const dir = makeProject(project);
  const res = await openSession(dir);
  if (!res.ok) throw new Error(`fixture session did not open: ${res.reason}: ${res.message}`);
  return dir;
}

function putFile(dir, rel, text = "") {
  fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), text);
}

describe("rks_offrail_run ownership", () => {
  it("refuses not_off_rail_owner for every non-owner token and a throwing checkLease, spawning nothing", async () => {
    const dir = await opened();
    const before = listTree(dir);
    const { spawn, calls } = recordingSpawn();
    const CALLERS = [
      { name: "no token", token: null, checkLease: ownerLease },
      { name: "token with no live session", token: "t", checkLease: () => ({ status: "none" }) },
      { name: "live token not holding the lease", token: "t", checkLease: () => ({ status: "held_by_other", offRail: true }) },
      { name: "lease held but not off-rail", token: "t", checkLease: () => ({ status: "held", offRail: false }) },
      { name: "checkLease throws", token: "t", checkLease: () => { throw new Error("lease store unreadable"); } },
    ];
    const observed = CALLERS.map((c) => ({ name: c.name, reason: guardrailsRunCommand(dir, { commandId: "vitest", token: c.token }, { checkLease: c.checkLease, spawn }).reason }));
    expect(observed).toEqual(CALLERS.map((c) => ({ name: c.name, reason: "not_off_rail_owner" })));
    expect(calls).toHaveLength(0);
    expect(listTree(dir)).toEqual(before);
  }, TEST_TIMEOUT);

  it("refuses no_active_offrail_session with no off-rail session", () => {
    const dir = makeProject();
    const { spawn, calls } = recordingSpawn();
    expect(run(dir, "vitest", { spawn })).toMatchObject({ ok: false, reason: "no_active_offrail_session" });
    expect(calls).toHaveLength(0);
  }, TEST_TIMEOUT);
});

describe("rks_offrail_run scope", () => {
  it("refuses command_not_in_scope for an unrecorded id and names the story amendment", async () => {
    const dir = await opened();
    const { spawn, calls } = recordingSpawn();
    const res = run(dir, "not-recorded", { spawn });
    expect(res).toMatchObject({ ok: false, reason: "command_not_in_scope" });
    expect([res.message.includes("## Off-rail Commands"), /re-run ARCH/.test(res.message)]).toEqual([true, true]);
    expect(calls).toHaveLength(0);
  }, TEST_TIMEOUT);

  it("refuses no_command_scope for a missing, unparseable or commands-less scope file", async () => {
    const dir = await opened();
    const file = path.join(dir, SCOPE_FILE);
    const original = fs.readFileSync(file, "utf8");
    const { spawn, calls } = recordingSpawn();
    const VARIANTS = [
      ["missing", () => fs.rmSync(file)],
      ["unparseable", () => fs.writeFileSync(file, "{ not json")],
      ["no commands array", () => {
        const s = JSON.parse(original);
        delete s.commands;
        fs.writeFileSync(file, JSON.stringify(s));
      }],
    ];
    const observed = [];
    for (const [name, mutate] of VARIANTS) {
      fs.writeFileSync(file, original);
      mutate();
      observed.push([name, run(dir, "vitest", { spawn }).reason]);
    }
    expect(observed).toEqual(VARIANTS.map(([name]) => [name, "no_command_scope"]));
    expect(calls).toHaveLength(0);
  }, TEST_TIMEOUT);

  it("refuses command_scope_tampered when the recorded commands or the frozen test-file list changed after guardrails off", async () => {
    const dir = await opened({ extraBody: commandsSection([PRINT]) });
    const file = path.join(dir, SCOPE_FILE);
    const original = fs.readFileSync(file, "utf8");
    const { spawn, calls } = recordingSpawn();
    const VARIANTS = [
      ["argv edited", "print", (s) => s.commands.find((c) => c.id === "print").argv.push("--extra")],
      ["entry appended", "print", (s) => s.commands.push({ id: "extra", source: "story", argv: ["node", OK_SCRIPT] })],
      ["test file added", "vitest", (s) => s.commands.find((c) => c.id === "vitest").testFiles.push("tests/unit/c.test.mjs")],
      ["test file removed", "vitest", (s) => s.commands.find((c) => c.id === "vitest").testFiles.pop()],
    ];
    const observed = [];
    for (const [name, id, mutate] of VARIANTS) {
      const s = JSON.parse(original);
      mutate(s);
      fs.writeFileSync(file, JSON.stringify(s, null, 2));
      observed.push([name, run(dir, id, { spawn }).reason]);
    }
    expect(observed).toEqual(VARIANTS.map(([name]) => [name, "command_scope_tampered"]));
    expect(calls).toHaveLength(0);
  }, TEST_TIMEOUT);
});

describe("rks_offrail_run run-time test-file check", () => {
  it("refuses test_file_missing naming every missing path and spawns nothing", async () => {
    const dir = await opened();
    const { spawn, calls } = recordingSpawn();
    const res = run(dir, "vitest", { spawn });
    expect(res).toMatchObject({ ok: false, reason: "test_file_missing" });
    expect(res.entries).toEqual(AC1_TEST_FILES.map((p) => ({ entry: p, reason: "does not exist" })));
    expect(calls).toHaveLength(0);
  }, TEST_TIMEOUT);

  it("refuses test_file_invalid for a symlink, a directory and a real path outside the root and spawns nothing", async () => {
    const LINK = "tests/unit/link.test.mjs";
    const DIR = "tests/unit/dir.test.mjs";
    const OUTSIDE = "tests/integration/outside/c.test.mjs";
    const dir = await opened({ testFiles: [LINK, DIR, OUTSIDE] });
    putFile(dir, "tests/unit/real.test.mjs");
    fs.symlinkSync(path.join(dir, "tests/unit/real.test.mjs"), path.join(dir, LINK));
    fs.mkdirSync(path.join(dir, DIR), { recursive: true });
    const external = tempDir("offrail-command-rail-external");
    fs.writeFileSync(path.join(external, "c.test.mjs"), "");
    fs.mkdirSync(path.join(dir, "tests/integration"), { recursive: true });
    fs.symlinkSync(external, path.join(dir, "tests/integration/outside"));
    const { spawn, calls } = recordingSpawn();
    const res = run(dir, "vitest", { spawn });
    expect(res).toMatchObject({ ok: false, reason: "test_file_invalid" });
    expect(res.entries).toEqual([
      { entry: LINK, reason: "is a symlink" },
      { entry: DIR, reason: "not a regular file" },
      { entry: OUTSIDE, reason: "resolves outside the project root" },
    ]);
    expect(calls).toHaveLength(0);
  }, TEST_TIMEOUT);

  it("spawns one run per partition in order from the frozen list only", async () => {
    const dir = await opened();
    for (const p of AC1_TEST_FILES) putFile(dir, p);
    const { spawn, calls } = recordingSpawn();
    const res = run(dir, "vitest", { spawn });
    const expected = [
      ["node", "node_modules/vitest/vitest.mjs", "run", "--config", "vitest.config.unit.mjs", "--no-allowOnly", "tests/unit/a.test.mjs"],
      ["node", "node_modules/vitest/vitest.mjs", "run", "--config", "vitest.config.mock.mjs", "--no-allowOnly", "tests/integration/b.test.mjs"],
    ];
    expect(calls.map((c) => [c.bin, c.args])).toEqual(expected.map((argv) => [process.execPath, argv.slice(1)]));
    expect(calls.map((c) => c.args.filter((a) => a === "--no-allowOnly").length)).toEqual([1, 1]);
    expect(calls.map((c) => c.args.indexOf("--no-allowOnly"))).toEqual([4, 4]);
    const parts = partitionByConfigAllTiers(dir, [...AC1_TEST_FILES]).filter((p) => p.paths.length > 0);
    expect(parts.map((p) => [p.tier, p.config])).toEqual(res.runs.map((r) => [r.tier, r.argv[4]]));
    expect(calls.flatMap((c) => c.args).filter((a) => a.startsWith("tests/") && !AC1_TEST_FILES.includes(a))).toEqual([]);
    expect(res).toMatchObject({ ok: true, commandId: "vitest", argv: null, error: null });
    expect(res.runs).toEqual(parts.map((p, i) => ({ tier: p.tier, argv: expected[i], exitCode: 0, signal: null, timedOut: false, error: null })));
  }, TEST_TIMEOUT);
});

describe("rks_offrail_run spawn", () => {
  it("runs only a recorded id with process.execPath, no shell and the observed exit status", async () => {
    const argv = ["node", OK_SCRIPT, "--flag"];
    const dir = await opened({ extraBody: commandsSection([{ id: "print", argv }]) });
    const passing = recordingSpawn();
    const res = run(dir, "print", { spawn: passing.spawn });
    expect(passing.calls).toHaveLength(1);
    const [call] = passing.calls;
    expect([call.bin, call.args, call.opts.cwd, call.opts.shell, call.opts.stdio]).toEqual([process.execPath, argv.slice(1), dir, false, ["ignore", "pipe", "pipe"]]);
    expect(res).toMatchObject({ ok: true, commandId: "print", source: "story", argv, exitCode: 0, error: null });
    expect(res.runs).toEqual([{ tier: null, argv, exitCode: 0, signal: null, timedOut: false, error: null }]);
    const failing = recordingSpawn(() => ({ status: 3, signal: null }));
    const failed = run(dir, "print", { spawn: failing.spawn });
    expect(failing.calls).toHaveLength(1);
    expect(failed).toMatchObject({ ok: false, exitCode: 3, error: null });
  }, TEST_TIMEOUT);

  it("gives the child exactly the fixed environment with its private HOME and inherits nothing, not even CI=1", async () => {
    const PRINT_ENV = [
      "import fs from \"node:fs\";",
      "let homeMode = null;",
      "try { homeMode = fs.statSync(process.env.HOME).mode & 0o777; } catch { homeMode = null; }",
      "const tmpExists = fs.existsSync(process.env.TMPDIR || \"\");",
      "fs.writeSync(1, JSON.stringify({ env: process.env, execPath: process.execPath, homeMode, tmpExists }));",
      "",
    ].join("\n");
    const dir = await opened({ files: { "scripts/print-env.mjs": PRINT_ENV }, extraBody: commandsSection([{ id: "print-env", argv: ["node", "scripts/print-env.mjs"] }]) });
    const traps = tempDir("offrail-command-rail-traps");
    const markers = ["node-options", "shadow-node", "shell-env"].map((m) => path.join(traps, `${m}.marker`));
    fs.writeFileSync(path.join(traps, "marker.cjs"), `require("node:fs").writeFileSync(${JSON.stringify(markers[0])}, "x");\n`);
    const shadow = path.join(traps, "bin");
    fs.mkdirSync(shadow);
    fs.writeFileSync(path.join(shadow, "node"), ["#!/bin/sh", `touch '${markers[1]}'`, ""].join("\n"), { mode: 0o755 });
    fs.writeFileSync(path.join(traps, "shell-env.sh"), [`touch '${markers[2]}'`, ""].join("\n"));
    const HOSTILE = {
      NODE_OPTIONS: `--require ${path.join(traps, "marker.cjs")}`,
      BASH_ENV: path.join(traps, "shell-env.sh"),
      CLAUDE_ENV_FILE: path.join(traps, "shell-env.sh"),
      GIT_EXTERNAL_DIFF: path.join(traps, "shell-env.sh"),
      PAGER: path.join(traps, "shell-env.sh"),
      GIT_DIR: path.join(traps, "not-a-repo"),
      CI: "1",
      PATH: `${shadow}${path.delimiter}${process.env.PATH ?? ""}`,
    };
    const saved = Object.fromEntries(Object.keys(HOSTILE).map((k) => [k, process.env[k]]));
    let res = null;
    try {
      Object.assign(process.env, HOSTILE);
      res = run(dir, "print-env", { timeout: 60_000 });
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
    expect(res).toMatchObject({ ok: true, error: null });
    const printed = JSON.parse(res.stdout.text);
    const home = printed.env.HOME;
    expect(Object.keys(printed.env).sort()).toEqual(ENV_KEYS);
    expect(Object.hasOwn(printed.env, "CI")).toBe(false);
    expect(printed.env).toEqual({
      PATH: [path.dirname(process.execPath), "/usr/local/bin", "/usr/bin", "/bin"].join(":"),
      HOME: home,
      TMPDIR: path.join(home, "tmp"),
      XDG_CONFIG_HOME: path.join(home, ".config"),
      XDG_CACHE_HOME: path.join(home, ".cache"),
      XDG_DATA_HOME: path.join(home, ".local", "share"),
      LC_ALL: "C",
      NO_COLOR: "1",
      FORCE_COLOR: "0",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_TERMINAL_PROMPT: "0",
    });
    expect([path.dirname(home) === os.tmpdir(), path.basename(home).startsWith(RUN_HOME_PREFIX), home !== os.tmpdir()]).toEqual([true, true, true]);
    expect([printed.homeMode, printed.tmpExists, printed.execPath]).toEqual([0o700, true, process.execPath]);
    expect(markers.filter((m) => fs.existsSync(m))).toEqual([]);
    expect(fs.existsSync(home)).toBe(false);
  }, TEST_TIMEOUT);

  it("passes shell metacharacter arguments literally", async () => {
    const ARGS = ["import fs from \"node:fs\";", "fs.writeSync(1, JSON.stringify(process.argv.slice(2)));", ""].join("\n");
    const literal = ["; touch marker-semicolon", "$(touch marker-substitution)"];
    const dir = await opened({ files: { "scripts/args.mjs": ARGS }, extraBody: commandsSection([{ id: "args", argv: ["node", "scripts/args.mjs", ...literal] }]) });
    const res = run(dir, "args", { timeout: 60_000 });
    expect(res).toMatchObject({ ok: true });
    expect(JSON.parse(res.stdout.text)).toEqual(literal);
    expect(["marker-semicolon", "marker-substitution"].filter((m) => fs.existsSync(path.join(dir, m)))).toEqual([]);
  }, TEST_TIMEOUT);

  it("uses a 300000 ms SIGKILL timeout and a 32 KiB inline cap", async () => {
    expect([RUN_TIMEOUT_MS, INLINE_STREAM_CAP_BYTES]).toEqual([300000, 32768]);
    const dir = await opened({ extraBody: commandsSection([PRINT]) });
    const { spawn, calls } = recordingSpawn();
    run(dir, "print", { spawn });
    expect(calls.map((c) => [c.opts.timeout, c.opts.killSignal])).toEqual([[RUN_TIMEOUT_MS, "SIGKILL"]]);
  }, TEST_TIMEOUT);

  it("returns timeout with partial masked output and stops further partitions when the command overruns", async () => {
    const SLOW = ["import fs from \"node:fs\";", "fs.writeSync(1, \"partial-output\\n\");", "setTimeout(() => {}, 30000);", ""].join("\n");
    const dir = await opened({ files: { "scripts/slow.mjs": SLOW }, extraBody: commandsSection([{ id: "slow", argv: ["node", "scripts/slow.mjs"] }]) });
    const res = run(dir, "slow", { timeout: 1000 });
    expect(res).toMatchObject({ ok: false, reason: "timeout", timedOut: true, error: "ETIMEDOUT" });
    expect(res.runs.map((r) => r.error)).toEqual(["ETIMEDOUT"]);
    expect(res.stdout.text.includes("partial-output")).toBe(true);
    for (const p of AC1_TEST_FILES) putFile(dir, p);
    const timeoutError = Object.assign(new Error("spawnSync ETIMEDOUT"), { code: "ETIMEDOUT" });
    const { spawn, calls } = recordingSpawn(() => ({ status: null, signal: "SIGKILL", error: timeoutError, stdout: Buffer.from("cut\n") }));
    const partitioned = run(dir, "vitest", { spawn });
    expect(calls).toHaveLength(1);
    expect(partitioned).toMatchObject({ ok: false, reason: "timeout", timedOut: true });
    expect(partitioned.runs).toHaveLength(1);
  }, TEST_TIMEOUT);
});
