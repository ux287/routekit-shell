/**
 * backlog.fix.offrail-git-read-output-write-integrity: writeNew and resolveScratchpadOutput against
 * real temp directories. execFileSync is wrapped around the real implementation so a test can assert
 * that a refusal ran no git. No git repository is created and no developer config is read.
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

function scratchpad() {
  const d = path.join(tmp("ogrw-out-"), "scratchpad");
  fs.mkdirSync(d);
  return d;
}

const session = () => ({ sessionId: "ogrw-session", startedAt: new Date().toISOString() });
const owner = () => ({ status: "held", holderKey: "offrail:ogrw", store: "disk", offRail: true });
const read = (root, input) =>
  offRailGitRead(root, input, { token: "tok-owner", leaseRoot: root }, { getActiveSession: session, checkLease: owner });

function attempt(fn) {
  try {
    fn();
    return { threw: false };
  } catch (err) {
    return { threw: true, typed: err instanceof OffRailGitReadError, reason: err?.reason };
  }
}

const refused = (reason) => ({ threw: true, typed: true, reason });

beforeEach(() => {
  execFileSync.mockClear();
});
afterEach(() => {
  for (const d of made.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

describe("offrail git read output write integrity", () => {
  it("writeNew refuses invalid_output_path when the target parent is a symlink to a directory and creates nothing at its destination", () => {
    const base = tmp("ogrw-link-");
    const real = path.join(base, "real");
    fs.mkdirSync(real);
    const link = path.join(base, "link");
    fs.symlinkSync(real, link, "dir");
    expect(typeof writeNew).toBe("function");
    expect(attempt(() => writeNew(path.join(link, "out.txt"), Buffer.from("x" + NL)))).toEqual(refused("invalid_output_path"));
    expect(fs.readdirSync(real)).toEqual([]);
  });

  it("writeNew refuses invalid_output_path when the target parent does not exist", () => {
    const base = tmp("ogrw-missing-");
    const target = path.join(base, "gone", "out.txt");
    expect(attempt(() => writeNew(target, Buffer.from("x" + NL)))).toEqual(refused("invalid_output_path"));
    expect(fs.existsSync(path.join(base, "gone"))).toBe(false);
  });

  it("writeNew creates a new file with the exact bytes and mode 0600", () => {
    const dir = tmp("ogrw-new-");
    const target = path.join(dir, "out.bin");
    const bytes = Buffer.from([0, 1, 2, 255, 10, 13, 128]);
    writeNew(target, bytes);
    expect(fs.readFileSync(target).equals(bytes)).toBe(true);
    expect(fs.statSync(target).mode & 0o777).toBe(0o600);
  });

  it("writeNew refuses output_exists for an existing file, a symlink and a dangling symlink and leaves each entry unchanged", () => {
    const dir = tmp("ogrw-exists-");
    const file = path.join(dir, "file.txt");
    fs.writeFileSync(file, "keep" + NL);
    const victim = path.join(dir, "victim.txt");
    fs.writeFileSync(victim, "victim" + NL);
    const live = path.join(dir, "live-link");
    fs.symlinkSync(victim, live);
    const nowhere = path.join(dir, "nowhere.txt");
    const dangling = path.join(dir, "dangling-link");
    fs.symlinkSync(nowhere, dangling);
    const outcomes = [file, live, dangling].map((t) => attempt(() => writeNew(t, Buffer.from("new" + NL))));
    expect(outcomes).toEqual([refused("output_exists"), refused("output_exists"), refused("output_exists")]);
    expect(fs.readFileSync(file, "utf8")).toBe("keep" + NL);
    expect(fs.readFileSync(victim, "utf8")).toBe("victim" + NL);
    expect(fs.lstatSync(live).isSymbolicLink()).toBe(true);
    expect(fs.lstatSync(dangling).isSymbolicLink()).toBe(true);
    expect(fs.existsSync(nowhere)).toBe(false);
  });

  it("a missing project root refuses invalid_output_path from resolveScratchpadOutput and offRailGitRead relays it", () => {
    const pad = scratchpad();
    const missingRoot = path.join(tmp("ogrw-root-"), "no-such-root");
    const out = path.join(pad, "missing-root.patch");
    expect(attempt(() => resolveScratchpadOutput(out, missingRoot))).toEqual(refused("invalid_output_path"));
    const res = read(missingRoot, { action: "diff", outputPath: out });
    expect(res).toMatchObject({ ok: false, reason: "invalid_output_path" });
    expect(fs.existsSync(out)).toBe(false);
    expect(execFileSync).not.toHaveBeenCalled();
  });
});
