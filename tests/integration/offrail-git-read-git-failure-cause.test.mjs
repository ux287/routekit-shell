/**
 * backlog.fix.offrail-git-read-refusals-withhold-git-error-text (AC5, AC6): a failed git call's cause is
 * reported as one code from a closed, fixed set (GIT_FAILURE_CAUSE_CODES), decided in the server by
 * classifyGitFailure from git's stderr, and the returned refusal carries only that code: no part of stderr
 * or of the error's message, for a recognised and for an unrecognised failure alike. execFileSync is a
 * mock that refuses by default, so no git and no other subprocess runs; fs spies are restored before any
 * expect runs.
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
  classifyGitFailure,
  GIT_FAILURE_CAUSES,
  GIT_FAILURE_CAUSE_CODES,
  GIT_FAILURE_SCAN_CHARS,
  assertNoProgramConfig,
  offRailGitRead,
  OffRailGitReadError,
  GIT_CANDIDATES,
} from "../../packages/mcp-rks/src/shared/offrail-git-read.mjs";

const NL = String.fromCharCode(10);
// Secret-shaped, built at runtime so that no secret-shaped literal sits in this source.
const TOKENISH = String.fromCharCode(103, 104, 112, 95) + "Q".repeat(36);
const PRIVATE_DIR = ["", "srv", "private", TOKENISH].join("/");
const made = [];
const realExists = fs.existsSync;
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
  const pad = path.join(tmp("ogfc-out-"), "scratchpad");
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

/** Shaped like execFileSync's error: the message repeats git's stderr after Command failed, as Node's does. */
function gitError(stderr, { status = 128, signal = null, code = null } = {}) {
  const err = new Error(`Command failed: ${gitBin} --no-pager ${PRIVATE_DIR}` + NL + String(stderr));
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

/** show's git calls in order: config, rev-parse (commit), rev-parse (blob), cat-file. The named call throws err. */
function scriptGit(failAt, err) {
  let revParses = 0;
  execFileSync.mockImplementation((bin, args) => {
    let step = stepOf(args);
    if (step === "rev-parse") {
      revParses += 1;
      step = revParses === 1 ? "rev-parse-commit" : "rev-parse-blob";
    }
    if (step === failAt) throw err;
    if (step === "config") return "";
    if (step === "rev-parse-commit" || step === "rev-parse-blob") return "a".repeat(40) + NL;
    if (step === "cat-file") return Buffer.from("blob" + NL);
    return noGit();
  });
}

function spyGitBinary() {
  return vi.spyOn(fs, "existsSync").mockImplementation((p) => (p === gitBin ? true : realExists(p)));
}

const session = () => ({ sessionId: "ogfc-session", startedAt: new Date().toISOString() });
const owner = () => ({ status: "held", holderKey: "offrail:ogfc", store: "disk", offRail: true });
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

describe("the closed set of git failure causes", () => {
  it("AC5 names exactly these cause codes, in this order, frozen, with unrecognised last", () => {
    expect(GIT_FAILURE_CAUSE_CODES).toEqual([
      "dubious_ownership",
      "not_a_repository",
      "bad_config",
      "path_not_in_rev",
      "unknown_revision",
      "ambiguous_argument",
      "bad_revision",
      "needed_single_revision",
      "bad_object",
      "unrecognised",
    ]);
    expect(Object.isFrozen(GIT_FAILURE_CAUSE_CODES)).toBe(true);
    expect(Object.isFrozen(GIT_FAILURE_CAUSES)).toBe(true);
    expect(GIT_FAILURE_CAUSES.every((c) => Object.isFrozen(c))).toBe(true);
    expect(GIT_FAILURE_CAUSES.map((c) => c.code)).toEqual(GIT_FAILURE_CAUSE_CODES.slice(0, -1));
    expect(new Set(GIT_FAILURE_CAUSE_CODES).size).toBe(GIT_FAILURE_CAUSE_CODES.length);
    expect(GIT_FAILURE_SCAN_CHARS).toBe(8192);
  });

  it("AC5 maps each failure the module's git calls can report to its code, first match wins", () => {
    const samples = [
      "fatal: detected dubious ownership in repository at '/srv/x'",
      "fatal: unsafe repository ('/srv/x' is owned by someone else)",
      "fatal: not a git repository (or any of the parent directories): .git",
      "fatal: bad config line 3 in file .git/config",
      "fatal: bad numeric config value 'x' for 'core.bigfilethreshold' in file .git/config: invalid unit",
      "fatal: bad boolean config value 'x' for 'core.bare'",
      "fatal: path 'docs/a.md' does not exist in 'HEAD'",
      "fatal: path 'docs/a.md' exists on disk, but not in 'HEAD'",
      "fatal: ambiguous argument 'nope': unknown revision or path not in the working tree.",
      "fatal: ambiguous argument 'a': both revision and filename",
      "fatal: bad revision 'nope'",
      "fatal: Needed a single revision",
      "fatal: Not a valid object name 0000",
      "fatal: bad object 0000",
      "fatal: invalid object name 'nope'.",
      "fatal: failed to unpack tree object 0000",
    ];
    expect(samples.map((stderr) => classifyGitFailure({ stderr: stderr + NL }))).toEqual([
      "dubious_ownership",
      "dubious_ownership",
      "not_a_repository",
      "bad_config",
      "bad_config",
      "bad_config",
      "path_not_in_rev",
      "path_not_in_rev",
      "unknown_revision",
      "ambiguous_argument",
      "bad_revision",
      "needed_single_revision",
      "bad_object",
      "bad_object",
      "bad_object",
      "bad_object",
    ]);
    expect(classifyGitFailure({ stderr: Buffer.from("fatal: bad revision 'nope'" + NL) })).toBe("bad_revision");
    expect(classifyGitFailure(gitError("fatal: Needed a single revision" + NL))).toBe("needed_single_revision");
  });

  it("AC5 reports unrecognised when stderr is absent, empty, unmatched, unreadable or past the scan window, and never reads the message", () => {
    const messageOnly = Object.assign(new Error("fatal: not a git repository (or any of the parent directories): .git"), { stderr: "" });
    const throwingStderr = new Error("m");
    Object.defineProperty(throwingStderr, "stderr", {
      get() {
        throw new Error(TOKENISH);
      },
    });
    const throwingAll = new Proxy({}, {
      get() {
        throw new Error(TOKENISH);
      },
    });
    expect(classifyGitFailure(null)).toBe("unrecognised");
    expect(classifyGitFailure(undefined)).toBe("unrecognised");
    expect(classifyGitFailure("fatal: bad revision 'nope'")).toBe("unrecognised");
    expect(classifyGitFailure({})).toBe("unrecognised");
    expect(classifyGitFailure({ stderr: "" })).toBe("unrecognised");
    expect(classifyGitFailure({ stderr: 42 })).toBe("unrecognised");
    expect(classifyGitFailure({ stderr: `fatal: ${TOKENISH} at ${PRIVATE_DIR}` })).toBe("unrecognised");
    expect(classifyGitFailure(messageOnly)).toBe("unrecognised");
    expect(classifyGitFailure(throwingStderr)).toBe("unrecognised");
    expect(classifyGitFailure(throwingAll)).toBe("unrecognised");
    expect(classifyGitFailure({ stderr: "x".repeat(GIT_FAILURE_SCAN_CHARS) + "fatal: bad revision 'nope'" })).toBe("unrecognised");
    expect(classifyGitFailure({ stderr: "x".repeat(GIT_FAILURE_SCAN_CHARS - 40) + "fatal: bad revision 'nope'" })).toBe("bad_revision");
  });
});

describe("rks_offrail_git_read returns the cause code and none of git's text", () => {
  it("AC6 a recognised failure returns its code and the exit status, and no part of stderr or the message", () => {
    const root = tmp("ogfc-root-");
    const out = scratchOut("show.bin");
    scriptGit("rev-parse-blob", gitError(`fatal: path '${PRIVATE_DIR}/README.md' does not exist in 'HEAD'` + NL));
    const existsSpy = spyGitBinary();
    const res = show(root, out);
    const gitCalls = execFileSync.mock.calls.length;
    existsSpy.mockRestore();
    const text = JSON.stringify(res);
    expect(gitCalls).toBe(3);
    expect(res).toEqual({ ok: false, reason: "git_failed", message: "git rev-parse failed: exit status 128; cause path_not_in_rev", gitCause: "path_not_in_rev" });
    expect(text.includes(TOKENISH)).toBe(false);
    expect(text.includes(PRIVATE_DIR)).toBe(false);
    expect(text.includes("does not exist")).toBe(false);
    expect(text.includes("fatal")).toBe(false);
    expect(fs.existsSync(out)).toBe(false);
  });

  it("AC6 an unrecognised failure returns unrecognised, and no part of stderr or the message", () => {
    const root = tmp("ogfc-root-");
    const out = scratchOut("show.bin");
    scriptGit("rev-parse-commit", gitError(`error: ${TOKENISH} rejected at ${PRIVATE_DIR}` + NL, { status: 1 }));
    const existsSpy = spyGitBinary();
    const res = show(root, out);
    const gitCalls = execFileSync.mock.calls.length;
    existsSpy.mockRestore();
    const text = JSON.stringify(res);
    expect(gitCalls).toBe(2);
    expect(res).toEqual({ ok: false, reason: "git_failed", message: "git rev-parse failed: exit status 1; cause unrecognised", gitCause: "unrecognised" });
    expect(text.includes(TOKENISH)).toBe(false);
    expect(text.includes(PRIVATE_DIR)).toBe(false);
    expect(text.includes("rejected")).toBe(false);
    expect(fs.existsSync(out)).toBe(false);
  });

  it("AC6 a Buffer stderr from cat-file is classified and withheld", () => {
    const root = tmp("ogfc-root-");
    const out = scratchOut("show.bin");
    scriptGit("cat-file", gitError(Buffer.from(`fatal: Not a valid object name ${TOKENISH}` + NL)));
    const existsSpy = spyGitBinary();
    const res = show(root, out);
    const gitCalls = execFileSync.mock.calls.length;
    existsSpy.mockRestore();
    const text = JSON.stringify(res);
    expect(gitCalls).toBe(4);
    expect(res).toEqual({ ok: false, reason: "git_failed", message: "git cat-file failed: exit status 128; cause bad_object", gitCause: "bad_object" });
    expect(text.includes(TOKENISH)).toBe(false);
    expect(text.includes("valid object")).toBe(false);
    expect(fs.existsSync(out)).toBe(false);
  });

  it("AC6 a failed config read returns its code and none of git's text, thrown and relayed", () => {
    const root = tmp("ogfc-root-");
    const out = scratchOut("show.bin");
    const configError = gitError(`fatal: bad config line 1 in file ${PRIVATE_DIR}/.git/config` + NL);
    execFileSync.mockImplementation(() => {
      throw configError;
    });
    const directSpy = spyGitBinary();
    const thrown = caught(() => assertNoProgramConfig(root));
    directSpy.mockRestore();
    scriptGit("config", configError);
    const showSpy = spyGitBinary();
    const res = show(root, out);
    showSpy.mockRestore();
    const text = JSON.stringify(res);
    expect(thrown).toBeInstanceOf(OffRailGitReadError);
    expect(thrown.reason).toBe("git_failed");
    expect(thrown.message).toBe("git config could not be read: exit status 128; cause bad_config");
    expect(thrown.gitCause).toBe("bad_config");
    expect(thrown.message.includes(TOKENISH)).toBe(false);
    expect(res).toEqual({ ok: false, reason: "git_failed", message: "git config could not be read: exit status 128; cause bad_config", gitCause: "bad_config" });
    expect(text.includes(TOKENISH)).toBe(false);
    expect(text.includes(PRIVATE_DIR)).toBe(false);
    expect(text.includes("bad config line")).toBe(false);
    expect(fs.existsSync(out)).toBe(false);
  });
});
