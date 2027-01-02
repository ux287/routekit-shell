/**
 * backlog.feat.offrail-command-rail: runScopedCommand output, masking, private HOME and spawn errors,
 * called directly with an injected spawn in a plain temp root (no git, nothing spawned). Secret-shaped
 * values are assembled at runtime; every leak assertion is a boolean, so no failure message prints one.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runScopedCommand, fixedCommandEnv, RUN_HOME_PREFIX, INLINE_STREAM_CAP_BYTES } from "../../packages/mcp-rks/src/shared/offrail-command-scope.mjs";
import { partitionByConfigAllTiers } from "../../packages/mcp-rks/src/exec/command-runner.mjs";
import { DECLARED, isolateEnv, cleanupFixtures, makePlainRoot, scratchOut, recordingSpawn, caught, tempDir } from "./offrail-command-rail.fixtures.mjs";

let root;
let restoreEnv = null;
beforeEach(() => {
  restoreEnv = isolateEnv();
  root = makePlainRoot();
});
afterEach(() => {
  restoreEnv?.();
  restoreEnv = null;
  cleanupFixtures();
});

const sha256 = (bytes) => crypto.createHash("sha256").update(bytes).digest("hex");
const answer = (stdout, stderr = "") => recordingSpawn(() => ({ status: 0, signal: null, stdout: Buffer.from(stdout), stderr: Buffer.from(stderr) }));
const ALNUM = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";

function runtimeToken() {
  const body = Array.from(crypto.randomBytes(36), (b) => ALNUM[b % ALNUM.length]).join("");
  return { token: ["ghp", "_", body].join(""), body };
}

/** The last INLINE_STREAM_CAP_BYTES of this raw stream begin 10 characters into the token. */
function straddling(token) {
  return `${" ".repeat(1000)}${token}\n${" ".repeat(INLINE_STREAM_CAP_BYTES + 10 - token.length - 1)}`;
}

/** [whole token present, in-cap fragment present, any 12-character piece of the body present]. */
function leaks(text, token, body) {
  const pieces = Array.from({ length: body.length - 11 }, (_, i) => body.slice(i, i + 12));
  return [text.includes(token), text.includes(token.slice(10)), pieces.some((p) => text.includes(p))];
}

describe("rks_offrail_run output", () => {
  it("returns each stream's last 32 KiB of masked bytes with truncated and the masked byte count", () => {
    const ESC = String.fromCharCode(27);
    const over = "ok line\n".repeat(5000);
    const exact = "x\n".repeat(INLINE_STREAM_CAP_BYTES / 2);
    const { spawn } = answer(`${ESC}[31m${over}${ESC}[0m`, exact);
    const res = runScopedCommand(root, DECLARED, { spawn });
    expect(res.stdout).toEqual({ text: over.slice(over.length - INLINE_STREAM_CAP_BYTES), bytes: over.length, truncated: true });
    expect(res.stderr).toEqual({ text: exact, bytes: INLINE_STREAM_CAP_BYTES, truncated: false });
    expect(Object.hasOwn(res, "raw")).toBe(false);
  });

  it("writes only the masked output to a new 0600 outputPath file with a matching sha256", () => {
    const out = scratchOut();
    const { spawn } = answer("out-text\n", "err-text\n");
    const res = runScopedCommand(root, DECLARED, { spawn, outputPath: out });
    const target = path.join(fs.realpathSync(path.dirname(out)), path.basename(out));
    const bytes = fs.readFileSync(target);
    expect(bytes.toString("utf8")).toBe("out-text\nerr-text\n");
    expect(fs.statSync(target).mode & 0o777).toBe(0o600);
    expect({ outputPath: res.outputPath, outputBytes: res.outputBytes, outputSha256: res.outputSha256 }).toEqual({ outputPath: target, outputBytes: bytes.length, outputSha256: sha256(bytes) });
  });

  it("refuses invalid_output_path for every out-of-scratchpad path using the imported resolveScratchpadOutput", () => {
    const outside = tempDir("offrail-command-rail-noscratch");
    fs.mkdirSync(path.join(root, "scratchpad"));
    const linkBase = tempDir("offrail-command-rail-link");
    fs.symlinkSync(path.join(root, "scratchpad"), path.join(linkBase, "scratchpad"));
    const CASES = [
      ["relative", "scratchpad/out.txt"],
      ["parent missing", path.join(outside, "missing", "scratchpad", "out.txt")],
      ["outside the OS temp dir", path.join(path.parse(os.tmpdir()).root, "out.txt")],
      ["inside the project root", path.join(root, "scratchpad", "out.txt")],
      ["no scratchpad segment", path.join(outside, "out.txt")],
      ["symlinked parent into the project", path.join(linkBase, "scratchpad", "out.txt")],
    ];
    const { spawn, calls } = recordingSpawn();
    const observed = CASES.map(([name, p]) => [name, caught(() => runScopedCommand(root, DECLARED, { spawn, outputPath: p }))?.reason]);
    expect(observed).toEqual(CASES.map(([name]) => [name, "invalid_output_path"]));
    expect(calls).toHaveLength(0);
    expect(CASES.map(([, p]) => p).filter((p) => path.isAbsolute(p) && fs.existsSync(p))).toEqual([]);
    const src = fs.readFileSync(new URL("../../packages/mcp-rks/src/shared/offrail-command-scope.mjs", import.meta.url), "utf8");
    expect(/import \{[^}]*\bresolveScratchpadOutput\b[^}]*\} from "\.\/offrail-git-read\.mjs";/.test(src)).toBe(true);
    expect(/function\s+resolveScratchpadOutput\b/.test(src)).toBe(false);
  });

  it("returns the run result with outputWriteError output_exists and leaves the existing file or symlink untouched", () => {
    const fileOut = scratchOut("existing.txt");
    fs.writeFileSync(fileOut, "keep\n");
    const linkOut = scratchOut("link.txt");
    const linkTarget = path.join(tempDir("offrail-command-rail-target"), "target.txt");
    fs.writeFileSync(linkTarget, "target\n");
    fs.symlinkSync(linkTarget, linkOut);
    const { spawn } = answer("new output\n");
    const results = [fileOut, linkOut].map((p) => runScopedCommand(root, DECLARED, { spawn, outputPath: p }));
    expect(results.map((r) => [r.ok, r.reason, r.outputWriteError?.reason, Object.hasOwn(r, "outputPath")])).toEqual([[false, "output_write_failed", "output_exists", false], [false, "output_write_failed", "output_exists", false]]);
    expect(fs.readFileSync(fileOut, "utf8")).toBe("keep\n");
    expect([fs.lstatSync(linkOut).isSymbolicLink(), fs.readlinkSync(linkOut), fs.readFileSync(linkTarget, "utf8")]).toEqual([true, linkTarget, "target\n"]);
  });

  it("returns outputWriteError invalid_output_path and writes nothing when the outputPath parent is swapped for a symlink or removed during the run", () => {
    const decoy = tempDir("offrail-command-rail-decoy");
    const swappedOut = scratchOut();
    const swappedDir = fs.realpathSync(path.dirname(swappedOut));
    const movedDir = `${swappedDir}-moved`;
    const removedOut = scratchOut();
    const removedDir = fs.realpathSync(path.dirname(removedOut));
    const swap = recordingSpawn(() => {
      fs.renameSync(swappedDir, movedDir);
      fs.symlinkSync(decoy, swappedDir);
      return { status: 0, signal: null, stdout: Buffer.from("run output\n") };
    });
    const remove = recordingSpawn(() => {
      fs.rmSync(removedDir, { recursive: true, force: true });
      return { status: 0, signal: null, stdout: Buffer.from("run output\n") };
    });
    const results = [
      runScopedCommand(root, DECLARED, { spawn: swap.spawn, outputPath: swappedOut }),
      runScopedCommand(root, DECLARED, { spawn: remove.spawn, outputPath: removedOut }),
    ];
    expect(results.map((r) => [r.ok, r.reason, r.outputWriteError?.reason])).toEqual([[false, "output_write_failed", "invalid_output_path"], [false, "output_write_failed", "invalid_output_path"]]);
    expect([swap.calls.length, remove.calls.length]).toEqual([1, 1]);
    expect([fs.readdirSync(decoy), fs.readdirSync(movedDir), fs.existsSync(removedDir)]).toEqual([[], [], false]);
    const src = fs.readFileSync(new URL("../../packages/mcp-rks/src/shared/offrail-command-scope.mjs", import.meta.url), "utf8");
    expect(/import \{[^}]*\bwriteNew\b[^}]*\} from "\.\/offrail-git-read\.mjs";/.test(src)).toBe(true);
    expect(/function\s+writeNew\b/.test(src)).toBe(false);
  });
});

describe("rks_offrail_run masking", () => {
  it("runScopedCommand masks a token straddling the cap before the cap, whole and as its in-cap fragment", () => {
    const { token, body } = runtimeToken();
    const raw = straddling(token);
    expect(raw.slice(raw.length - INLINE_STREAM_CAP_BYTES).startsWith(token.slice(10))).toBe(true);
    const { spawn } = answer(raw, raw);
    const res = runScopedCommand(root, DECLARED, { spawn });
    expect(leaks(res.stdout.text, token, body)).toEqual([false, false, false]);
    expect(leaks(res.stderr.text, token, body)).toEqual([false, false, false]);
  });

  it("the outputPath file and the result never contain the raw token", () => {
    const { token, body } = runtimeToken();
    const raw = straddling(token);
    const out = scratchOut();
    const { spawn } = answer(raw, raw);
    const res = runScopedCommand(root, DECLARED, { spawn, outputPath: out });
    const bytes = fs.readFileSync(res.outputPath);
    expect(leaks(bytes.toString("utf8"), token, body)).toEqual([false, false, false]);
    expect(res.outputSha256 === sha256(bytes)).toBe(true);
    expect(Object.hasOwn(res, "raw")).toBe(false);
    expect(JSON.stringify(res).includes(token)).toBe(false);
  });
});

describe("rks_offrail_run private HOME", () => {
  const ENV_KEYS = ["FORCE_COLOR", "GIT_CONFIG_GLOBAL", "GIT_CONFIG_NOSYSTEM", "GIT_TERMINAL_PROMPT", "HOME", "LC_ALL", "NO_COLOR", "PATH", "TMPDIR", "XDG_CACHE_HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME"];

  it("gives each run its own new 0700 HOME holding TMPDIR and the XDG directories, and removes it after the run", () => {
    const seen = [];
    const spawn = (bin, args, opts) => {
      let mode = null;
      try {
        mode = fs.statSync(opts.env.HOME).mode & 0o777;
      } catch {
        mode = null;
      }
      seen.push({ env: { ...opts.env }, mode, tmpExists: fs.existsSync(opts.env.TMPDIR) });
      return { status: 0, signal: null, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
    };
    const first = runScopedCommand(root, DECLARED, { spawn });
    const second = runScopedCommand(root, DECLARED, { spawn });
    expect([first.ok, second.ok]).toEqual([true, true]);
    expect(seen).toHaveLength(2);
    expect(seen.map((s) => Object.keys(s.env).sort())).toEqual([ENV_KEYS, ENV_KEYS]);
    expect(RUN_HOME_PREFIX).toBe("rks-offrail-run-home-");
    const homes = seen.map((s) => s.env.HOME);
    expect(new Set(homes).size).toBe(2);
    expect(homes.filter((h) => path.dirname(h) !== os.tmpdir() || !path.basename(h).startsWith(RUN_HOME_PREFIX))).toEqual([]);
    expect(seen.map((s) => [s.mode, s.tmpExists])).toEqual([[0o700, true], [0o700, true]]);
    expect(seen.map((s) => [s.env.TMPDIR, s.env.XDG_CONFIG_HOME, s.env.XDG_CACHE_HOME, s.env.XDG_DATA_HOME])).toEqual(
      homes.map((h) => [path.join(h, "tmp"), path.join(h, ".config"), path.join(h, ".cache"), path.join(h, ".local", "share")]),
    );
    expect(homes.filter((h) => fs.existsSync(h))).toEqual([]);
  });

  it("removes the private HOME when the run times out", () => {
    let home = null;
    const spawn = (bin, args, opts) => {
      home = opts.env.HOME;
      const error = Object.assign(new Error("spawnSync ETIMEDOUT"), { code: "ETIMEDOUT" });
      return { status: null, signal: "SIGKILL", error, stdout: Buffer.from("partial\n"), stderr: Buffer.alloc(0) };
    };
    const result = runScopedCommand(root, DECLARED, { spawn, timeout: 10 });
    expect(result).toMatchObject({ ok: false, reason: "timeout", timedOut: true, error: "ETIMEDOUT" });
    expect(result.runs.map((r) => r.error)).toEqual(["ETIMEDOUT"]);
    expect(typeof home).toBe("string");
    expect(fs.existsSync(home)).toBe(false);
  });

  it("fixedCommandEnv refuses without an absolute private HOME", () => {
    expect(caught(() => fixedCommandEnv())?.reason).toBe("private_home_required");
    expect(caught(() => fixedCommandEnv("relative/home"))?.reason).toBe("private_home_required");
  });

  it("fixedCommandEnv returns exactly the twelve fixed keys with their values and no CI key", () => {
    const home = path.join(os.tmpdir(), "rks-offrail-env-fixture-home");
    const execPath = path.join(path.parse(os.tmpdir()).root, "opt", "node", "bin", "node");
    const env = fixedCommandEnv(home, execPath);
    expect(ENV_KEYS).toHaveLength(12);
    expect(Object.keys(env).sort()).toEqual(ENV_KEYS);
    expect(Object.hasOwn(env, "CI")).toBe(false);
    expect(env).toEqual({
      PATH: [path.dirname(execPath), "/usr/local/bin", "/usr/bin", "/bin"].join(":"),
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
  });

  it("removes the private HOME after a non-zero exit", () => {
    const homes = [];
    const spawn = (bin, args, opts) => {
      homes.push(opts.env.HOME);
      return { status: 3, signal: null, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
    };
    const result = runScopedCommand(root, DECLARED, { spawn });
    expect(result).toMatchObject({ ok: false, exitCode: 3, error: null });
    expect(result.runs.map((r) => r.error)).toEqual([null]);
    expect(homes).toHaveLength(1);
    expect(homes.filter((h) => typeof h !== "string" || fs.existsSync(h))).toEqual([]);
  });
});

describe("rks_offrail_run spawn errors", () => {
  function erroringSpawn(code, homes, extra = {}) {
    return (bin, args, opts) => {
      homes.push(opts.env.HOME);
      const error = Object.assign(new Error(`spawnSync ${code}`), { code });
      return { status: null, signal: null, error, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), ...extra };
    };
  }

  it("names ENOBUFS output_too_large, marks the output truncated and writes no outputPath file", () => {
    const out = scratchOut();
    const homes = [];
    const spawn = erroringSpawn("ENOBUFS", homes, { signal: "SIGKILL", stdout: Buffer.from("partial\n") });
    const result = runScopedCommand(root, DECLARED, { spawn, outputPath: out });
    expect(result).toMatchObject({ ok: false, reason: "output_too_large", outputTruncated: true, error: "ENOBUFS" });
    expect(result.runs.map((r) => r.error)).toEqual(["ENOBUFS"]);
    expect(result.stdout.text).toBe("partial\n");
    expect(fs.readdirSync(path.dirname(out))).toEqual([]);
    expect(["outputPath", "outputBytes", "outputSha256"].filter((k) => Object.hasOwn(result, k))).toEqual([]);
    expect(homes).toHaveLength(1);
    expect(homes.filter((h) => typeof h !== "string" || fs.existsSync(h))).toEqual([]);
  });

  it("names EACCES spawn_failed and removes the private HOME", () => {
    const homes = [];
    const spawn = erroringSpawn("EACCES", homes);
    const result = runScopedCommand(root, DECLARED, { spawn });
    expect(result).toMatchObject({ ok: false, reason: "spawn_failed", error: "EACCES" });
    expect(result.runs.map((r) => r.error)).toEqual(["EACCES"]);
    expect(homes).toHaveLength(1);
    expect(homes.filter((h) => typeof h !== "string" || fs.existsSync(h))).toEqual([]);
  });

  it("a spawn error in the first vitest partition stops the second", () => {
    const files = ["tests/unit/a.test.mjs", "tests/integration/b.test.mjs"];
    for (const f of files) {
      fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true });
      fs.writeFileSync(path.join(root, f), "");
    }
    expect(partitionByConfigAllTiers(root, files).filter((p) => p.paths.length > 0)).toHaveLength(2);
    const entry = { id: "vitest", source: "testFiles", testFiles: files };
    const observed = ["ENOBUFS", "EACCES"].map((code) => {
      const homes = [];
      const result = runScopedCommand(root, entry, { spawn: erroringSpawn(code, homes) });
      return { code, calls: homes.length, runs: result.runs.length, reason: result.reason, ok: result.ok, homesLeft: homes.filter((h) => typeof h !== "string" || fs.existsSync(h)).length };
    });
    expect(observed).toEqual([
      { code: "ENOBUFS", calls: 1, runs: 1, reason: "output_too_large", ok: false, homesLeft: 0 },
      { code: "EACCES", calls: 1, runs: 1, reason: "spawn_failed", ok: false, homesLeft: 0 },
    ]);
  });
});
