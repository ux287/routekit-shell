/**
 * backlog.fix.offrail-git-read-metadata-buffer-too-large: the metadata buffer and the overflow
 * mapping, against real temp git repositories. execFileSync is wrapped around the real implementation
 * so a test can inspect its options or inject one failure. Fixture git runs through spawnSync with a
 * temp HOME, GIT_CONFIG_NOSYSTEM, GIT_CONFIG_GLOBAL=/dev/null and a timeout, so no developer or
 * system config is read.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

vi.mock("node:child_process", async (importOriginal) => {
  const real = await importOriginal();
  return { ...real, execFileSync: vi.fn(real.execFileSync) };
});

import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { assertNoProgramConfig, offRailGitRead, OffRailGitReadError } from "../../packages/mcp-rks/src/shared/offrail-git-read.mjs";

const NL = "\n";
const TIMEOUT_MS = 15_000;
const made = [];

function tmp(prefix) {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  made.push(d);
  return d;
}

function scratchpad() {
  const d = path.join(tmp("ogrm-out-"), "scratchpad");
  fs.mkdirSync(d);
  return d;
}

function git(cwd, home, ...args) {
  const env = {
    PATH: process.env.PATH,
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: path.join(home, ".config"),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
  };
  const argv = ["-c", "user.email=qa@example.invalid", "-c", "user.name=qa", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args];
  const r = spawnSync("git", argv, { cwd, encoding: "utf8", timeout: TIMEOUT_MS, env });
  if (r.status !== 0) throw new Error(`fixture git ${args.join(" ")} failed: ${r.stderr || r.error}`);
  return r.stdout;
}

function makeRepo(files) {
  const home = tmp("ogrm-home-");
  const dir = tmp("ogrm-repo-");
  git(dir, home, "init", "-q");
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), text);
  }
  git(dir, home, "add", ".");
  git(dir, home, "commit", "-q", "-m", "base");
  return dir;
}

const session = () => ({ sessionId: "ogrm-session", startedAt: new Date().toISOString() });
const owner = () => ({ status: "held", holderKey: "offrail:ogrm", store: "disk", offRail: true });
const read = (root, input, deps = {}) =>
  offRailGitRead(root, input, { token: "tok-owner", leaseRoot: root }, { getActiveSession: session, checkLease: owner, ...deps });

function attempt(fn) {
  try {
    fn();
    return { threw: false };
  } catch (err) {
    return { threw: true, typed: err instanceof OffRailGitReadError, reason: err?.reason };
  }
}

const refused = (reason) => ({ threw: true, typed: true, reason });

function failWith(code) {
  return () => {
    const err = new Error(`simulated failure ${code}`);
    err.code = code;
    throw err;
  };
}

beforeEach(() => {
  execFileSync.mockClear();
});
afterEach(() => {
  for (const d of made.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

describe("offrail git read metadata buffer", () => {
  it("offRailDiff with a tiny metaMaxBufferBytes refuses too_large and writes no output file", () => {
    const dir = makeRepo({ "a.txt": "a" + NL });
    fs.writeFileSync(path.join(dir, "a.txt"), "a changed" + NL);
    fs.writeFileSync(path.join(dir, "new.txt"), "untracked" + NL);
    const pad = scratchpad();
    const out = path.join(pad, "meta.patch");
    const res = read(dir, { action: "diff", outputPath: out }, { metaMaxBufferBytes: 1 });
    expect(res).toMatchObject({ ok: false, reason: "too_large" });
    expect(fs.existsSync(out)).toBe(false);
    // Control: the same diff under the default metadata buffer succeeds, so the injected buffer is what refused.
    const controlOut = path.join(pad, "meta-control.patch");
    expect(read(dir, { action: "diff", outputPath: controlOut }).ok).toBe(true);
    expect(fs.existsSync(controlOut)).toBe(true);
  });

  it("assertNoProgramConfig refuses too_large when its config read overflows a given maxBuffer, and passes no maxBuffer when none is given", () => {
    const dir = makeRepo({ "a.txt": "a" + NL });
    expect(attempt(() => assertNoProgramConfig(dir, null, { maxBuffer: 1 }))).toEqual(refused("too_large"));
    execFileSync.mockClear();
    expect(attempt(() => assertNoProgramConfig(dir))).toEqual({ threw: false });
    const configCalls = execFileSync.mock.calls.filter(([, args]) => Array.isArray(args) && args.includes("config"));
    expect(configCalls.length).toBe(1);
    expect(Object.prototype.hasOwnProperty.call(configCalls[0][2], "maxBuffer")).toBe(false);
  });

  it("an overflow under either code from the config read or from runGit refuses too_large, and another code still refuses git_failed", async () => {
    const { execFileSync: realExec } = await vi.importActual("node:child_process");
    const dir = makeRepo({ "a.txt": "a" + NL });
    const pad = scratchpad();
    const codes = ["ENOBUFS", "ERR_CHILD_PROCESS_STDIO_MAXBUFFER", "EPIPE"];
    const outcomes = codes.map((code, i) => {
      // The config read is the first execFileSync call of assertNoProgramConfig.
      execFileSync.mockImplementationOnce(failWith(code));
      const config = attempt(() => assertNoProgramConfig(dir)).reason;
      // In show, the config read runs for real and the next call (rev-parse, through runGit) fails.
      execFileSync.mockImplementationOnce(realExec).mockImplementationOnce(failWith(code));
      const out = path.join(pad, `code-${i}.out`);
      const show = read(dir, { action: "show", rev: "HEAD", path: "a.txt", outputPath: out });
      return { code, config, show: show.reason, file: fs.existsSync(out) };
    });
    expect(outcomes).toEqual([
      { code: "ENOBUFS", config: "too_large", show: "too_large", file: false },
      { code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER", config: "too_large", show: "too_large", file: false },
      { code: "EPIPE", config: "git_failed", show: "git_failed", file: false },
    ]);
  });
});
