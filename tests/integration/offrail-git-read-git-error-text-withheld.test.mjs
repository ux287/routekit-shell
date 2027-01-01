/**
 * backlog.fix.offrail-git-read-refusals-withhold-git-error-text: rks_offrail_git_read refusals carry no
 * raw git or Node error text. runGit's git_failed and too_large messages and the config-read refusal name
 * the git step and the exit status, signal and code only (describeGitFailure), never git's stderr or the
 * error's message. offRailGitRead relays an OffRailGitReadError as before and reports any other thrown
 * value as reason error with its class and code only. execFileSync is a mock that refuses by default, so
 * no git and no other subprocess runs; fs spies are restored before any expect runs.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

vi.mock("node:child_process", async (importOriginal) => {
  const real = await importOriginal();
  return { ...real, execFileSync: vi.fn() };
});

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  describeGitFailure,
  assertNoProgramConfig,
  offRailGitRead,
  OffRailGitReadError,
  GIT_CANDIDATES,
  PRIVATE_HOME_PREFIX,
} from "../../packages/mcp-rks/src/shared/offrail-git-read.mjs";

const NL = "\n";
const MARKER = "rks-withheld-git-marker";
const made = [];
const realExists = fs.existsSync;
const realMkdtemp = fs.mkdtempSync;
const gitBin = GIT_CANDIDATES[0];

function noGit() {
  throw new Error("no git call is expected here");
}

function tmp(prefix) {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  made.push(d);
  return d;
}

function scratchOut(name) {
  const pad = path.join(tmp("ogwt-out-"), "scratchpad");
  fs.mkdirSync(pad);
  return path.join(pad, name);
}

function caught(fn) {
  try {
    fn();
    return null;
  } catch (err) {
    return err;
  }
}

/** Shaped like execFileSync's error: Command failed plus git's stderr in the message, and stderr, status, signal. */
function gitError({ status = 128, signal = null, code = null } = {}) {
  const stderr = `fatal: ${MARKER} at /srv/private/repo` + NL;
  const err = new Error(`Command failed: ${gitBin} --no-pager ${MARKER}` + NL + stderr);
  Object.assign(err, { status, signal, stderr });
  if (code) err.code = code;
  return err;
}

function stepOf(args) {
  if (args.includes("config")) return "config";
  if (args.includes("cat-file")) return "cat-file";
  if (args.includes("rev-parse")) return "rev-parse";
  return "other";
}

/** show's git calls in order: config, rev-parse (commit), rev-parse (blob), cat-file. The named step throws err. */
function scriptGit(failAt, err) {
  execFileSync.mockImplementation((bin, args) => {
    const step = stepOf(args);
    if (step === failAt) throw err;
    if (step === "config") return "";
    if (step === "rev-parse") return "a".repeat(40) + NL;
    if (step === "cat-file") return Buffer.from("blob" + NL);
    return noGit();
  });
}

function spyGitBinary() {
  return vi.spyOn(fs, "existsSync").mockImplementation((p) => (p === gitBin ? true : realExists(p)));
}

const session = () => ({ sessionId: "ogwt-session", startedAt: new Date().toISOString() });
const owner = () => ({ status: "held", holderKey: "offrail:ogwt", store: "disk", offRail: true });
const show = (root, outputPath) =>
  offRailGitRead(
    root,
    { action: "show", rev: "HEAD", path: "README.md", outputPath },
    { token: "tok-owner", leaseRoot: root },
    { getActiveSession: session, checkLease: owner },
  );

beforeEach(() => {
  execFileSync.mockReset();
  execFileSync.mockImplementation(noGit);
});
afterEach(() => {
  for (const d of made.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

describe("describeGitFailure", () => {
  it("AC1 names the exit status, the signal and the code of a failed git call", () => {
    expect(describeGitFailure(gitError())).toBe("exit status 128");
    expect(describeGitFailure(Object.assign(new Error("m"), { status: null, signal: "SIGTERM", code: "ETIMEDOUT" }))).toBe("signal SIGTERM, ETIMEDOUT");
    expect(describeGitFailure(Object.assign(new Error("m"), { status: null, signal: "SIGTERM", code: "ENOBUFS" }))).toBe("signal SIGTERM, ENOBUFS");
    expect(describeGitFailure(Object.assign(new Error("m"), { status: 1, code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" }))).toBe("exit status 1, ERR_CHILD_PROCESS_STDIO_MAXBUFFER");
    expect(describeGitFailure(Object.assign(new Error("m"), { code: "ENOENT" }))).toBe("ENOENT");
  });

  it("AC1 reports unknown for a primitive or an empty object and drops a status, signal or code of the wrong shape", () => {
    expect(describeGitFailure(`${MARKER} at /srv/private/repo`)).toBe("unknown");
    expect(describeGitFailure(null)).toBe("unknown");
    expect(describeGitFailure(undefined)).toBe("unknown");
    expect(describeGitFailure(42)).toBe("unknown");
    expect(describeGitFailure({})).toBe("unknown");
    expect(describeGitFailure({ status: 1.5, signal: "sigterm", code: "enoent" })).toBe("unknown");
    expect(describeGitFailure({ status: "128", signal: `SIG${MARKER}`, code: "E".repeat(65) })).toBe("unknown");
  });

  it("AC1 reports unknown when a read throws and never reads stderr or the message", () => {
    const throwingStatus = new Error("m");
    Object.defineProperty(throwingStatus, "status", {
      get() {
        throw new Error(MARKER);
      },
    });
    const throwingAll = new Proxy({}, {
      get() {
        throw new Error(MARKER);
      },
    });
    const throwingText = Object.assign(new Error("m"), { status: 1 });
    Object.defineProperty(throwingText, "message", {
      get() {
        throw new Error(MARKER);
      },
    });
    Object.defineProperty(throwingText, "stderr", {
      get() {
        throw new Error(MARKER);
      },
    });
    expect(describeGitFailure(throwingStatus)).toBe("unknown");
    expect(describeGitFailure(throwingAll)).toBe("unknown");
    expect(describeGitFailure(throwingText)).toBe("exit status 1");
  });
});

describe("runGit refusals withhold git's output", () => {
  it("AC1 a failed rev-parse refuses git_failed naming the step and the exit status only", () => {
    const root = tmp("ogwt-root-");
    const out = scratchOut("show.bin");
    scriptGit("rev-parse", gitError());
    const existsSpy = spyGitBinary();
    const res = show(root, out);
    const gitCalls = execFileSync.mock.calls.length;
    existsSpy.mockRestore();
    expect(gitCalls).toBe(2);
    expect(res).toEqual({ ok: false, reason: "git_failed", message: "git rev-parse failed: exit status 128; cause unrecognised", gitCause: "unrecognised" });
    expect(JSON.stringify(res).includes(MARKER)).toBe(false);
    expect(fs.existsSync(out)).toBe(false);
  });

  it("AC1 a cat-file maxBuffer overflow refuses too_large naming the signal and the code only", () => {
    const root = tmp("ogwt-root-");
    const out = scratchOut("show.bin");
    scriptGit("cat-file", gitError({ status: null, signal: "SIGTERM", code: "ENOBUFS" }));
    const existsSpy = spyGitBinary();
    const res = show(root, out);
    const gitCalls = execFileSync.mock.calls.length;
    existsSpy.mockRestore();
    expect(gitCalls).toBe(4);
    expect(res).toEqual({ ok: false, reason: "too_large", message: "git cat-file failed: signal SIGTERM, ENOBUFS; cause unrecognised", gitCause: "unrecognised" });
    expect(JSON.stringify(res).includes(MARKER)).toBe(false);
    expect(fs.existsSync(out)).toBe(false);
  });

  it("AC1 a failure with no stderr does not fall back to the error's message", () => {
    const root = tmp("ogwt-root-");
    const out = scratchOut("show.bin");
    const err = Object.assign(new Error(`spawnSync ${gitBin} ETIMEDOUT ${MARKER}`), { status: null, signal: "SIGTERM", code: "ETIMEDOUT", stderr: "" });
    scriptGit("rev-parse", err);
    const existsSpy = spyGitBinary();
    const res = show(root, out);
    existsSpy.mockRestore();
    expect(res).toEqual({ ok: false, reason: "git_failed", message: "git rev-parse failed: signal SIGTERM, ETIMEDOUT; cause unrecognised", gitCause: "unrecognised" });
    expect(JSON.stringify(res).includes(MARKER)).toBe(false);
  });
});

describe("the config read withholds git's output", () => {
  it("AC2 assertNoProgramConfig refuses git_failed naming the exit status only", () => {
    const root = tmp("ogwt-root-");
    execFileSync.mockImplementation(() => {
      throw gitError({ status: 1 });
    });
    const existsSpy = spyGitBinary();
    const err = caught(() => assertNoProgramConfig(root));
    const gitCalls = execFileSync.mock.calls.length;
    existsSpy.mockRestore();
    expect(gitCalls).toBe(1);
    expect(err).toBeInstanceOf(OffRailGitReadError);
    expect(err.reason).toBe("git_failed");
    expect(err.message).toBe("git config could not be read: exit status 1; cause unrecognised");
    expect(err.gitCause).toBe("unrecognised");
    expect(err.message.includes(MARKER)).toBe(false);
  });

  it("AC2 rks_offrail_git_read show relays a config-read overflow as too_large with the signal and code only", () => {
    const root = tmp("ogwt-root-");
    const out = scratchOut("show.bin");
    scriptGit("config", gitError({ status: null, signal: "SIGTERM", code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" }));
    const existsSpy = spyGitBinary();
    const res = show(root, out);
    const gitCalls = execFileSync.mock.calls.length;
    existsSpy.mockRestore();
    expect(gitCalls).toBe(1);
    expect(res).toEqual({ ok: false, reason: "too_large", message: "git config could not be read: signal SIGTERM, ERR_CHILD_PROCESS_STDIO_MAXBUFFER; cause unrecognised", gitCause: "unrecognised" });
    expect(JSON.stringify(res).includes(MARKER)).toBe(false);
    expect(fs.existsSync(out)).toBe(false);
  });
});

describe("offRailGitRead relays only its own refusals' text", () => {
  it("AC3 a foreign thrown error is reported as reason error with its class and code only", () => {
    const root = tmp("ogwt-root-");
    const out = scratchOut("show.bin");
    const mkdtempSpy = vi.spyOn(fs, "mkdtempSync").mockImplementation((prefix, ...rest) => {
      if (String(prefix).includes(PRIVATE_HOME_PREFIX)) {
        throw Object.assign(new Error(`EACCES: ${MARKER} mkdtemp '${prefix}'`), { code: "EACCES", reason: "secret_path", keys: [MARKER], paths: [MARKER] });
      }
      return realMkdtemp(prefix, ...rest);
    });
    const res = show(root, out);
    const gitCalls = execFileSync.mock.calls.length;
    mkdtempSpy.mockRestore();
    expect(gitCalls).toBe(0);
    expect(res).toEqual({ ok: false, reason: "error", message: "rks_offrail_git_read stopped on an unexpected error: Error (EACCES)" });
    expect(JSON.stringify(res).includes(MARKER)).toBe(false);
    expect(fs.existsSync(out)).toBe(false);
  });

  it("AC3 a thrown primitive is reported as reason error naming an unknown class", () => {
    const root = tmp("ogwt-root-");
    const out = scratchOut("show.bin");
    const mkdtempSpy = vi.spyOn(fs, "mkdtempSync").mockImplementation((prefix, ...rest) => {
      if (String(prefix).includes(PRIVATE_HOME_PREFIX)) throw `${MARKER} at /srv/private/repo`;
      return realMkdtemp(prefix, ...rest);
    });
    const res = show(root, out);
    mkdtempSpy.mockRestore();
    expect(res).toEqual({ ok: false, reason: "error", message: "rks_offrail_git_read stopped on an unexpected error: unknown" });
    expect(JSON.stringify(res).includes(MARKER)).toBe(false);
  });

  it("AC4 the module's own refusals keep their reason, message, keys and paths", () => {
    const root = tmp("ogwt-root-");
    const out = scratchOut("show.bin");
    execFileSync.mockImplementation((bin, args) => {
      if (stepOf(args) === "config") return "core.pager" + NL + "less" + "\u0000";
      return noGit();
    });
    const existsSpy = spyGitBinary();
    const program = show(root, out);
    existsSpy.mockRestore();
    const invalid = offRailGitRead(root, { action: "log" }, { token: "tok-owner", leaseRoot: root }, { getActiveSession: session, checkLease: owner });
    const noSession = offRailGitRead(root, { action: "show" }, { token: "tok-owner", leaseRoot: root }, {});
    expect(program).toEqual({
      ok: false,
      reason: "program_config_present",
      message: "The repository config sets program-running keys (core.pager); nothing was run.",
      keys: ["core.pager"],
    });
    expect(invalid).toEqual({ ok: false, reason: "invalid_action", message: "action must be 'diff' or 'show'." });
    expect(noSession).toEqual({
      ok: false,
      reason: "no_active_offrail_session",
      message: "No off-rail session is active. rks_offrail_git_read reads only while guardrails are off (after rks_guardrails_off).",
    });
    expect(fs.existsSync(out)).toBe(false);
  });
});
