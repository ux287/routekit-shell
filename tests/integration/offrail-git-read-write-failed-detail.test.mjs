/**
 * backlog.fix.offrail-git-read-write-failed-withholds-error-text: writeNew's write_failed refusals name
 * the target, the failed step and the underlying error's class name and code only, never the error's
 * message, and offRailGitRead (rks_offrail_git_read) relays only that text. fs calls are spied on and
 * restored before any expect runs. execFileSync is a mock that refuses by default, so no git and no other
 * subprocess runs; the show action is driven through offRailGitRead with canned git output.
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
import { writeNew, describeWriteError, offRailGitRead, OffRailGitReadError, GIT_CANDIDATES } from "../../packages/mcp-rks/src/shared/offrail-git-read.mjs";

const NL = "\n";
const MARKER = "rks-withheld-marker";
const made = [];
const realClose = fs.closeSync;
const realOpen = fs.openSync;
const realExists = fs.existsSync;

function noGit() {
  throw new Error("no git call is expected here");
}

function tmp(prefix) {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  made.push(d);
  return d;
}

function caught(fn) {
  try {
    fn();
    return null;
  } catch (err) {
    return err;
  }
}

/** An Error shaped like a Node fs error: code, syscall text and an absolute path in its message. */
function nodeStyleError(code, syscall, where) {
  return Object.assign(new Error(`${code}: ${MARKER} ${syscall} '${where}'`), { code });
}

const session = () => ({ sessionId: "ogwd-session", startedAt: new Date().toISOString() });
const owner = () => ({ status: "held", holderKey: "offrail:ogwd", store: "disk", offRail: true });

beforeEach(() => {
  execFileSync.mockReset();
  execFileSync.mockImplementation(noGit);
});
afterEach(() => {
  for (const d of made.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

describe("writeNew withholds the underlying error text", () => {
  it("AC1 an open failure refuses write_failed naming the target, the class and the code only", () => {
    const dir = tmp("ogwd-open-");
    const target = path.join(dir, "out.bin");
    const openSpy = vi.spyOn(fs, "openSync").mockImplementationOnce(() => {
      throw nodeStyleError("EACCES", "open", path.join(dir, "hidden-dir", "out.bin"));
    });
    const err = caught(() => writeNew(target, Buffer.from("x" + NL)));
    const openCalls = openSpy.mock.calls.length;
    openSpy.mockRestore();
    expect(openCalls).toBe(1);
    expect(err).toBeInstanceOf(OffRailGitReadError);
    expect(err.reason).toBe("write_failed");
    expect(err.message).toBe(`Could not write ${target}: Error (EACCES)`);
    expect(err.message.includes(MARKER)).toBe(false);
    expect(err.message.includes("hidden-dir")).toBe(false);
    expect(fs.existsSync(target)).toBe(false);
  });

  it("AC2 a write failure whose cleanup succeeds names the class and code only and says the file was removed", () => {
    const dir = tmp("ogwd-write-");
    const target = path.join(dir, "out.bin");
    const writeSpy = vi.spyOn(fs, "writeFileSync").mockImplementationOnce(() => {
      throw nodeStyleError("ENOSPC", "write", target);
    });
    const err = caught(() => writeNew(target, Buffer.from("partial" + NL)));
    const writeCalls = writeSpy.mock.calls.length;
    writeSpy.mockRestore();
    expect(writeCalls).toBe(1);
    expect(err).toBeInstanceOf(OffRailGitReadError);
    expect(err.reason).toBe("write_failed");
    expect(err.message).toBe(`Could not write ${target}: Error (ENOSPC); the partial file at ${target} was removed.`);
    expect(err.message.includes(MARKER)).toBe(false);
    expect(fs.existsSync(target)).toBe(false);
  });

  it("AC2 a write failure whose cleanup also fails names each error by class and code only", () => {
    const dir = tmp("ogwd-unlink-");
    const target = path.join(dir, "out.bin");
    const writeSpy = vi.spyOn(fs, "writeFileSync").mockImplementationOnce(() => {
      throw nodeStyleError("ENOSPC", "write", target);
    });
    const unlinkSpy = vi.spyOn(fs, "unlinkSync").mockImplementationOnce(() => {
      throw new Error(`${MARKER} unlink '${target}'`);
    });
    const err = caught(() => writeNew(target, Buffer.from("partial" + NL)));
    const unlinkCalls = unlinkSpy.mock.calls.length;
    writeSpy.mockRestore();
    unlinkSpy.mockRestore();
    expect(unlinkCalls).toBe(1);
    expect(err).toBeInstanceOf(OffRailGitReadError);
    expect(err.reason).toBe("write_failed");
    expect(err.message).toBe(`Could not write ${target}: Error (ENOSPC); the partial file at ${target} could not be removed: Error`);
    expect(err.message.includes(MARKER)).toBe(false);
    expect(fs.existsSync(target)).toBe(true);
  });

  it("AC3 a close failure after a good write keeps the code-only close naming and carries no error text", () => {
    const dir = tmp("ogwd-close-");
    const target = path.join(dir, "out.bin");
    const closeSpy = vi.spyOn(fs, "closeSync").mockImplementationOnce((fd) => {
      realClose(fd);
      throw nodeStyleError("EIO", "close", target);
    });
    const err = caught(() => writeNew(target, Buffer.from("complete" + NL)));
    const closeCalls = closeSpy.mock.calls.length;
    closeSpy.mockRestore();
    expect(closeCalls).toBe(1);
    expect(err).toBeInstanceOf(OffRailGitReadError);
    expect(err.reason).toBe("write_failed");
    expect(err.message).toBe(`Could not close ${target} after writing it (EIO); the partial file at ${target} was removed.`);
    expect(err.message.includes(MARKER)).toBe(false);
    expect(fs.existsSync(target)).toBe(false);
  });

  it("AC3 a write failure followed by a close failure names the write error by class and code and the close failure by code only", () => {
    const dir = tmp("ogwd-both-");
    const target = path.join(dir, "out.bin");
    const writeSpy = vi.spyOn(fs, "writeFileSync").mockImplementationOnce(() => {
      throw nodeStyleError("ENOSPC", "write", target);
    });
    const closeSpy = vi.spyOn(fs, "closeSync").mockImplementationOnce((fd) => {
      realClose(fd);
      throw nodeStyleError("EIO", "close", target);
    });
    const err = caught(() => writeNew(target, Buffer.from("partial" + NL)));
    const closeCalls = closeSpy.mock.calls.length;
    writeSpy.mockRestore();
    closeSpy.mockRestore();
    expect(closeCalls).toBe(1);
    expect(err).toBeInstanceOf(OffRailGitReadError);
    expect(err.reason).toBe("write_failed");
    expect(err.message).toBe(`Could not write ${target}: Error (ENOSPC); closing it also failed (EIO); the partial file at ${target} was removed.`);
    expect(err.message.includes(MARKER)).toBe(false);
    expect(fs.existsSync(target)).toBe(false);
  });

  it("AC3 a close failure whose cleanup also fails names the removal error by class and code only", () => {
    const dir = tmp("ogwd-close-unlink-");
    const target = path.join(dir, "out.bin");
    const closeSpy = vi.spyOn(fs, "closeSync").mockImplementationOnce((fd) => {
      realClose(fd);
      throw nodeStyleError("EIO", "close", target);
    });
    const unlinkSpy = vi.spyOn(fs, "unlinkSync").mockImplementationOnce(() => {
      throw nodeStyleError("EPERM", "unlink", target);
    });
    const err = caught(() => writeNew(target, Buffer.from("complete" + NL)));
    const closeCalls = closeSpy.mock.calls.length;
    const unlinkCalls = unlinkSpy.mock.calls.length;
    closeSpy.mockRestore();
    unlinkSpy.mockRestore();
    expect(closeCalls).toBe(1);
    expect(unlinkCalls).toBe(1);
    expect(err).toBeInstanceOf(OffRailGitReadError);
    expect(err.reason).toBe("write_failed");
    expect(err.message).toBe(`Could not close ${target} after writing it (EIO); the partial file at ${target} could not be removed: Error (EPERM)`);
    expect(err.message.includes(MARKER)).toBe(false);
    expect(fs.existsSync(target)).toBe(true);
  });
});

describe("describeWriteError", () => {
  it("AC4 names an object's letters-only class name and its upper-case code", () => {
    expect(describeWriteError(Object.assign(new Error("m"), { code: "ENOSPC" }))).toBe("Error (ENOSPC)");
    expect(describeWriteError(Object.assign(new TypeError("m"), { code: "ERR_INVALID_ARG_TYPE" }))).toBe("TypeError (ERR_INVALID_ARG_TYPE)");
    expect(describeWriteError(new RangeError("m"))).toBe("RangeError");
  });

  it("AC4 reports unknown for a primitive or an unnamed or badly named class and drops a code that is not an upper-case identifier", () => {
    class Bad_Name extends Error {}
    expect(describeWriteError(`${MARKER} at /srv/private/path`)).toBe("unknown");
    expect(describeWriteError(null)).toBe("unknown");
    expect(describeWriteError(undefined)).toBe("unknown");
    expect(describeWriteError(42)).toBe("unknown");
    expect(describeWriteError(Object.create(null))).toBe("unknown");
    expect(describeWriteError(Object.assign(new Bad_Name("m"), { code: "EIO" }))).toBe("unknown (EIO)");
    expect(describeWriteError(Object.assign(new Error("m"), { code: "enoent" }))).toBe("Error");
    expect(describeWriteError(Object.assign(new Error("m"), { code: -2 }))).toBe("Error");
    expect(describeWriteError(Object.assign(new Error("m"), { code: "E".repeat(65) }))).toBe("Error");
  });

  it("AC4 reports unknown when reading the class or the code throws, and never reads the message", () => {
    const throwingCode = new Error("m");
    Object.defineProperty(throwingCode, "code", {
      get() {
        throw new Error(MARKER);
      },
    });
    const throwingAll = new Proxy({}, {
      get() {
        throw new Error(MARKER);
      },
    });
    const throwingMessage = Object.assign(new Error("m"), { code: "EIO" });
    Object.defineProperty(throwingMessage, "message", {
      get() {
        throw new Error(MARKER);
      },
    });
    expect(describeWriteError(throwingCode)).toBe("unknown");
    expect(describeWriteError(throwingAll)).toBe("unknown");
    expect(describeWriteError(throwingMessage)).toBe("Error (EIO)");
  });
});

describe("rks_offrail_git_read relays only the withheld text", () => {
  it("AC5 offRailGitRead show returns write_failed with the class and code only when the output open fails", () => {
    const root = tmp("ogwd-root-");
    const pad = path.join(tmp("ogwd-out-"), "scratchpad");
    fs.mkdirSync(pad);
    const out = path.join(pad, "show.bin");
    const gitBin = GIT_CANDIDATES[0];
    execFileSync.mockImplementation((bin, args) => {
      if (args.includes("config")) return "";
      if (args.includes("cat-file")) return Buffer.from("blob" + NL);
      if (args.includes("rev-parse")) return "a".repeat(40) + NL;
      return noGit();
    });
    const existsSpy = vi.spyOn(fs, "existsSync").mockImplementation((p) => (p === gitBin ? true : realExists(p)));
    const openSpy = vi.spyOn(fs, "openSync").mockImplementation((p, ...rest) => {
      if (p === out) throw nodeStyleError("EACCES", "open", out);
      return realOpen(p, ...rest);
    });
    const res = offRailGitRead(
      root,
      { action: "show", rev: "HEAD", path: "README.md", outputPath: out },
      { token: "tok-owner", leaseRoot: root },
      { getActiveSession: session, checkLease: owner },
    );
    const gitCalls = execFileSync.mock.calls.length;
    openSpy.mockRestore();
    existsSpy.mockRestore();
    expect(gitCalls).toBe(4);
    expect(res).toEqual({ ok: false, reason: "write_failed", message: `Could not write ${out}: Error (EACCES)` });
    expect(JSON.stringify(res).includes(MARKER)).toBe(false);
    expect(fs.existsSync(out)).toBe(false);
  });
});
