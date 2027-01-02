/**
 * backlog.fix.offrail-git-read-raw-listing-buffer-test: the raw listing call of offRailDiff honours
 * metaMaxBufferBytes on its own. The buffer is chosen from lengths measured in the temp repo, so the
 * name lists fit and only the raw listing overflows. execFileSync is wrapped around the real one to
 * record each git call. The temp repo uses a temp HOME, GIT_CONFIG_NOSYSTEM=1 and
 * GIT_CONFIG_GLOBAL=/dev/null; no developer config is read.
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
import { offRailGitRead } from "../../packages/mcp-rks/src/shared/offrail-git-read.mjs";

const TIMEOUT_MS = 30000;
const made = [];

function tmp(prefix) {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  made.push(d);
  return d;
}

function scratchpad() {
  const d = path.join(tmp("ogrl-out-"), "scratchpad");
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
  if (r.status !== 0) throw new Error("git " + args.join(" ") + " failed: " + r.stderr);
  return r.stdout;
}

function modifiedRepo() {
  const home = tmp("ogrl-home-");
  const dir = tmp("ogrl-repo-");
  git(dir, home, "init", "-q");
  fs.writeFileSync(path.join(dir, "a.txt"), "one\n");
  git(dir, home, "add", "-A");
  git(dir, home, "commit", "-q", "-m", "init");
  fs.writeFileSync(path.join(dir, "a.txt"), "two\n");
  return { dir, home };
}

function measure(dir, home) {
  const len = (...args) => Buffer.byteLength(git(dir, home, ...args));
  return {
    nameLen: len("diff", "HEAD", "--name-only", "-z", "--no-renames"),
    untrackedLen: len("ls-files", "-z", "--others", "--exclude-standard"),
    rawLen: len("diff", "HEAD", "--raw", "-z", "--no-renames", "--no-abbrev"),
  };
}

const session = () => ({ sessionId: "ogrl-session", startedAt: new Date().toISOString() });
const owner = () => ({ status: "held", holderKey: "offrail:ogrl", store: "disk", offRail: true });
const read = (root, input, extra = {}) =>
  offRailGitRead(root, input, { token: "tok-owner", leaseRoot: root }, { getActiveSession: session, checkLease: owner, ...extra });

beforeEach(() => {
  execFileSync.mockClear();
});
afterEach(() => {
  for (const d of made.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

describe("offRailDiff raw listing metadata buffer", () => {
  it("a buffer the name lists fit but the raw listing does not refuses too_large at the --raw call", () => {
    const { dir, home } = modifiedRepo();
    const { nameLen, untrackedLen, rawLen } = measure(dir, home);
    const meta = Math.max(nameLen, untrackedLen) + 16;
    expect(meta).toBeLessThan(rawLen);
    const out = path.join(scratchpad(), "raw.patch");
    execFileSync.mockClear();
    const res = read(dir, { action: "diff", outputPath: out }, { metaMaxBufferBytes: meta });
    expect(res).toMatchObject({ ok: false, reason: "too_large" });
    expect(fs.existsSync(out)).toBe(false);
    const argvs = execFileSync.mock.calls.map((c) => c[1]);
    const rawIdx = argvs.findIndex((a) => a.includes("--raw"));
    const nameIdx = argvs.findIndex((a) => a.includes("--name-only"));
    expect(nameIdx).toBeGreaterThan(-1);
    expect(rawIdx).toBeGreaterThan(nameIdx);
    expect(rawIdx).toBe(argvs.length - 1);
    expect(execFileSync.mock.calls[rawIdx][2].maxBuffer).toBe(meta);
    expect(argvs.some((a) => a.includes("--binary"))).toBe(false);
  });

  it("positive control: a buffer larger than the raw listing lets the same diff succeed", () => {
    const { dir, home } = modifiedRepo();
    const { rawLen } = measure(dir, home);
    const out = path.join(scratchpad(), "ok.patch");
    const res = read(dir, { action: "diff", outputPath: out }, { metaMaxBufferBytes: rawLen + 64 });
    expect(res).toMatchObject({ ok: true, action: "diff" });
    expect(res.files.map((f) => f.path)).toEqual(["a.txt"]);
    expect(fs.existsSync(out)).toBe(true);
  });
});
