/**
 * backlog.fix.offrail-git-read-write-failure-cleanup: writeNew removes the file it created when the
 * write after the exclusive open fails, and resolveScratchpadOutput's unresolvable OS temp dir branch
 * refuses. fs.writeFileSync, fs.unlinkSync and os.tmpdir are spied on and restored in every test.
 * execFileSync is wrapped around the real one so a refusal can assert that no git ran. No git
 * repository is created and no developer config is read.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

vi.mock("node:child_process", async (importOriginal) => {
  const real = await importOriginal();
  return { ...real, execFileSync: vi.fn(real.execFileSync) };
});

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { writeNew, resolveScratchpadOutput, offRailGitRead, OffRailGitReadError } from "../../packages/mcp-rks/src/shared/offrail-git-read.mjs";

const NL = "\n";
const made = [];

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

function diskFull() {
  const e = new Error("simulated disk full");
  e.code = "ENOSPC";
  return e;
}

const session = () => ({ sessionId: "ogwf-session", startedAt: new Date().toISOString() });
const owner = () => ({ status: "held", holderKey: "offrail:ogwf", store: "disk", offRail: true });
const read = (root, input) =>
  offRailGitRead(root, input, { token: "tok-owner", leaseRoot: root }, { getActiveSession: session, checkLease: owner });

beforeEach(() => {
  execFileSync.mockClear();
});
afterEach(() => {
  for (const d of made.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

describe("offrail git read write failure cleanup", () => {
  it("writeNew refuses write_failed and leaves no file when the write after the exclusive open fails", () => {
    const dir = tmp("ogwf-fail-");
    const target = path.join(dir, "out.bin");
    const spy = vi.spyOn(fs, "writeFileSync").mockImplementationOnce(() => {
      throw diskFull();
    });
    const err = caught(() => writeNew(target, Buffer.from("partial" + NL)));
    const calls = spy.mock.calls.length;
    spy.mockRestore();
    expect(calls).toBe(1);
    expect(err).toBeInstanceOf(OffRailGitReadError);
    expect(err.reason).toBe("write_failed");
    expect(err.message).toContain(`Could not write ${target}: Error (ENOSPC)`);
    expect(err.message).not.toContain("simulated disk full");
    expect(err.message).toContain(`; the partial file at ${target} was removed.`);
    expect(err.message).not.toContain("could not be removed");
    expect(fs.existsSync(target)).toBe(false);
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it("writeNew still refuses write_failed when the cleanup unlink also fails", () => {
    const dir = tmp("ogwf-unlink-");
    const target = path.join(dir, "out.bin");
    const writeSpy = vi.spyOn(fs, "writeFileSync").mockImplementationOnce(() => {
      throw diskFull();
    });
    const unlinkSpy = vi.spyOn(fs, "unlinkSync").mockImplementationOnce(() => {
      throw new Error("simulated unlink failure");
    });
    const err = caught(() => writeNew(target, Buffer.from("partial" + NL)));
    const unlinkCalls = unlinkSpy.mock.calls.length;
    writeSpy.mockRestore();
    unlinkSpy.mockRestore();
    expect(err).toBeInstanceOf(OffRailGitReadError);
    expect(err.reason).toBe("write_failed");
    expect(err.message).toContain(`Could not write ${target}: Error (ENOSPC)`);
    expect(err.message).not.toContain("simulated disk full");
    expect(unlinkCalls).toBe(1);
    expect(err.message).toContain(`; the partial file at ${target} could not be removed: Error`);
    expect(err.message).not.toContain("simulated unlink failure");
    expect(err.message).not.toContain("was removed");
    expect(fs.existsSync(target)).toBe(true);
  });

  it("an unresolvable OS temp dir refuses invalid_output_path from resolveScratchpadOutput and offRailGitRead relays it without running git", () => {
    const pad = path.join(tmp("ogwf-out-"), "scratchpad");
    fs.mkdirSync(pad);
    const root = tmp("ogwf-root-");
    const missingTmp = path.join(tmp("ogwf-gone-"), "no-such-tmp");
    const out = path.join(pad, "tmpdir.patch");
    const spy = vi.spyOn(os, "tmpdir").mockReturnValue(missingTmp);
    const err = caught(() => resolveScratchpadOutput(out, root));
    const res = read(root, { action: "diff", outputPath: out });
    const tmpdirCalls = spy.mock.calls.length;
    spy.mockRestore();
    expect(tmpdirCalls).toBeGreaterThan(0);
    expect(err).toBeInstanceOf(OffRailGitReadError);
    expect(err.reason).toBe("invalid_output_path");
    expect(err.message).toBe("The OS temporary directory could not be resolved; nothing was written.");
    expect(res).toMatchObject({ ok: false, reason: "invalid_output_path", message: "The OS temporary directory could not be resolved; nothing was written." });
    expect(fs.existsSync(out)).toBe(false);
    expect(execFileSync).not.toHaveBeenCalled();
  });
});

describe("offrail git read close failure cleanup", () => {
  // The real closeSync, taken before any spy is installed. A failing close closes the descriptor
  // first and then throws, so no test leaks a file descriptor.
  const realClose = fs.closeSync;
  const failingClose = (fd) => {
    realClose(fd);
    const e = new Error("simulated close failure at " + path.join(os.tmpdir(), "node-detail"));
    e.code = "EIO";
    throw e;
  };
  // Close failures with no valid upper-case code: each is named unknown, never by its text.
  const lowerCodeClose = (fd) => {
    realClose(fd);
    const e = new Error("simulated close failure with a lower-case code");
    e.code = "eio";
    throw e;
  };
  const stringClose = (fd) => {
    realClose(fd);
    throw "simulated close failure thrown as a string";
  };

  it("writeNew refuses write_failed, removes the file and names both failures when the write and then the close fail", () => {
    const dir = tmp("ogcf-both-");
    const target = path.join(dir, "out.bin");
    const writeSpy = vi.spyOn(fs, "writeFileSync").mockImplementationOnce(() => {
      throw diskFull();
    });
    const closeSpy = vi.spyOn(fs, "closeSync").mockImplementationOnce(failingClose);
    const err = caught(() => writeNew(target, Buffer.from("partial" + NL)));
    const closeCalls = closeSpy.mock.calls.length;
    writeSpy.mockRestore();
    closeSpy.mockRestore();
    expect(closeCalls).toBe(1);
    expect(err).toBeInstanceOf(OffRailGitReadError);
    expect(err.reason).toBe("write_failed");
    expect(err.message).toContain(`Could not write ${target}`);
    expect(err.message).toContain("; closing it also failed (EIO)");
    expect(err.message).not.toContain("simulated close failure");
    expect(err.message).toContain(`; the partial file at ${target} was removed.`);
    expect(fs.existsSync(target)).toBe(false);
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it("writeNew refuses write_failed and removes the file when the write succeeds but the close fails", () => {
    const dir = tmp("ogcf-close-");
    const target = path.join(dir, "out.bin");
    const closeSpy = vi.spyOn(fs, "closeSync").mockImplementationOnce(failingClose);
    const err = caught(() => writeNew(target, Buffer.from("complete" + NL)));
    const closeCalls = closeSpy.mock.calls.length;
    closeSpy.mockRestore();
    expect(closeCalls).toBe(1);
    expect(err).toBeInstanceOf(OffRailGitReadError);
    expect(err.reason).toBe("write_failed");
    expect(err.message).toContain(`Could not close ${target} after writing it (EIO)`);
    expect(err.message).not.toContain("simulated close failure");
    expect(err.message).not.toContain("Could not write");
    expect(err.message).toContain(`; the partial file at ${target} was removed.`);
    expect(fs.existsSync(target)).toBe(false);
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it("writeNew names the close failure unknown when the close error carries no upper-case code", () => {
    const dir = tmp("ogcf-unknown-");
    const lowerTarget = path.join(dir, "lower.bin");
    const stringTarget = path.join(dir, "string.bin");
    const lowerSpy = vi.spyOn(fs, "closeSync").mockImplementationOnce(lowerCodeClose);
    const lowerErr = caught(() => writeNew(lowerTarget, Buffer.from("complete" + NL)));
    lowerSpy.mockRestore();
    const stringSpy = vi.spyOn(fs, "closeSync").mockImplementationOnce(stringClose);
    const stringErr = caught(() => writeNew(stringTarget, Buffer.from("complete" + NL)));
    stringSpy.mockRestore();
    expect(lowerErr).toBeInstanceOf(OffRailGitReadError);
    expect(lowerErr.reason).toBe("write_failed");
    expect(lowerErr.message).toContain(`Could not close ${lowerTarget} after writing it (unknown)`);
    expect(lowerErr.message).not.toContain("simulated close failure");
    expect(stringErr).toBeInstanceOf(OffRailGitReadError);
    expect(stringErr.reason).toBe("write_failed");
    expect(stringErr.message).toContain(`Could not close ${stringTarget} after writing it (unknown)`);
    expect(stringErr.message).not.toContain("simulated close failure");
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it("writeNew reports that the file could not be removed when the close and then the cleanup unlink fail", () => {
    const dir = tmp("ogcf-unlink-");
    const target = path.join(dir, "out.bin");
    const closeSpy = vi.spyOn(fs, "closeSync").mockImplementationOnce(failingClose);
    const unlinkSpy = vi.spyOn(fs, "unlinkSync").mockImplementationOnce(() => {
      throw new Error("simulated unlink failure");
    });
    const err = caught(() => writeNew(target, Buffer.from("complete" + NL)));
    const unlinkCalls = unlinkSpy.mock.calls.length;
    closeSpy.mockRestore();
    unlinkSpy.mockRestore();
    expect(unlinkCalls).toBe(1);
    expect(err).toBeInstanceOf(OffRailGitReadError);
    expect(err.reason).toBe("write_failed");
    expect(err.message).toContain(`Could not close ${target} after writing it (EIO)`);
    expect(err.message).not.toContain("simulated close failure");
    expect(err.message).toContain(`; the partial file at ${target} could not be removed`);
    expect(err.message).not.toContain("was removed");
    expect(fs.existsSync(target)).toBe(true);
  });

  it("writeNew still creates the file with exactly the given bytes and mode 0600 when the write and close succeed", () => {
    const dir = tmp("ogcf-ok-");
    const target = path.join(dir, "out.bin");
    const bytes = Buffer.from("whole" + NL);
    const err = caught(() => writeNew(target, bytes));
    expect(err).toBeNull();
    expect(fs.readFileSync(target).equals(bytes)).toBe(true);
    expect(fs.statSync(target).mode & 0o777).toBe(0o600);
  });

  it("writeNew keeps its output_exists, invalid_output_path and open-failure write_failed refusals", () => {
    const dir = tmp("ogcf-refuse-");
    const existing = path.join(dir, "exists.bin");
    fs.writeFileSync(existing, "kept" + NL);
    const existsErr = caught(() => writeNew(existing, Buffer.from("new" + NL)));
    const missingParent = path.join(dir, "no-such-dir", "out.bin");
    const parentErr = caught(() => writeNew(missingParent, Buffer.from("new" + NL)));
    const openTarget = path.join(dir, "open.bin");
    const openSpy = vi.spyOn(fs, "openSync").mockImplementationOnce(() => {
      const e = new Error("simulated open failure");
      e.code = "EACCES";
      throw e;
    });
    const openErr = caught(() => writeNew(openTarget, Buffer.from("new" + NL)));
    openSpy.mockRestore();
    expect(existsErr).toBeInstanceOf(OffRailGitReadError);
    expect(existsErr.reason).toBe("output_exists");
    expect(existsErr.message).toBe(`${existing} already exists; nothing was overwritten.`);
    expect(fs.readFileSync(existing, "utf8")).toBe("kept" + NL);
    expect(parentErr).toBeInstanceOf(OffRailGitReadError);
    expect(parentErr.reason).toBe("invalid_output_path");
    expect(parentErr.message).toBe(`The parent directory of ${missingParent} no longer exists; nothing was written.`);
    expect(openErr).toBeInstanceOf(OffRailGitReadError);
    expect(openErr.reason).toBe("write_failed");
    expect(openErr.message).toContain(`Could not write ${openTarget}`);
    expect(fs.existsSync(openTarget)).toBe(false);
  });
});
