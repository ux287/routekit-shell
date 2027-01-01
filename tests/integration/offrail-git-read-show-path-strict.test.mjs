/**
 * backlog.fix.offrail-git-read-show-path-strict: offRailShow refuses C1 control characters and lone
 * UTF-16 surrogates as invalid_path. Every node:child_process function that can start a program is
 * wrapped around the real one, so "no program ran" does not depend on the module using execFileSync.
 * The temp repo uses a temp HOME, GIT_CONFIG_NOSYSTEM=1 and GIT_CONFIG_GLOBAL=/dev/null.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

vi.mock("node:child_process", async (importOriginal) => {
  const real = await importOriginal();
  const names = ["execFileSync", "execSync", "spawnSync", "execFile", "exec", "spawn", "fork"];
  const wrapped = {};
  for (const n of names) wrapped[n] = vi.fn(real[n]);
  return { ...real, ...wrapped };
});

import * as cp from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { offRailGitRead } from "../../packages/mcp-rks/src/shared/offrail-git-read.mjs";

const SPAWNERS = ["execFileSync", "execSync", "spawnSync", "execFile", "exec", "spawn", "fork"];
const TIMEOUT_MS = 30000;
const made = [];

function tmp(prefix) {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  made.push(d);
  return d;
}

function scratchpad() {
  const d = path.join(tmp("ogrx-out-"), "scratchpad");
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
  const r = cp.spawnSync("git", argv, { cwd, encoding: "utf8", timeout: TIMEOUT_MS, env });
  if (r.status !== 0) throw new Error("git " + args.join(" ") + " failed: " + r.stderr);
  return r.stdout;
}

function makeRepo(files) {
  const home = tmp("ogrx-home-");
  const dir = tmp("ogrx-repo-");
  git(dir, home, "init", "-q");
  for (const [name, body] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), body);
  git(dir, home, "add", "-A");
  git(dir, home, "commit", "-q", "-m", "init");
  return dir;
}

const clearSpawners = () => SPAWNERS.forEach((n) => cp[n].mockClear());
const spawned = () => SPAWNERS.filter((n) => cp[n].mock.calls.length > 0);
const session = () => ({ sessionId: "ogrx-session", startedAt: new Date().toISOString() });
const owner = () => ({ status: "held", holderKey: "offrail:ogrx", store: "disk", offRail: true });
const read = (root, input) =>
  offRailGitRead(root, input, { token: "tok-owner", leaseRoot: root }, { getActiveSession: session, checkLease: owner });

function refuseAll(paths, label) {
  const root = tmp("ogrx-root-");
  const pad = scratchpad();
  clearSpawners();
  const reasons = [];
  const controlMessages = [];
  const written = [];
  paths.forEach((p, i) => {
    const out = path.join(pad, label + "-" + i + ".txt");
    const res = read(root, { action: "show", rev: "HEAD", path: p, outputPath: out });
    reasons.push(res.ok === false ? res.reason : "ok");
    controlMessages.push(String(res.message || "").includes("control character"));
    if (fs.existsSync(out)) written.push(out);
  });
  return { reasons, controlMessages, written, spawned: spawned() };
}

beforeEach(() => {
  clearSpawners();
});
afterEach(() => {
  for (const d of made.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

describe("offRailShow strict path characters", () => {
  it("refuses invalid_path for C1 control characters U+0080, U+0085 and U+009F without starting any program", () => {
    const r = refuseAll(["a\u0080b.txt", "a\u0085b.txt", "dir/a\u009fb.txt"], "c1");
    expect(r.reasons).toEqual(["invalid_path", "invalid_path", "invalid_path"]);
    expect(r.controlMessages).toEqual([true, true, true]);
    expect(r.written).toEqual([]);
    expect(r.spawned).toEqual([]);
  });

  it("refuses invalid_path for lone high and low surrogates without starting any program", () => {
    const r = refuseAll(["a\ud800b.txt", "trailing\ud83d", "a\udc00b.txt", "\ude00lead.txt"], "surrogate");
    expect(r.reasons).toEqual(["invalid_path", "invalid_path", "invalid_path", "invalid_path"]);
    expect(r.controlMessages).toEqual([true, true, true, true]);
    expect(r.written).toEqual([]);
    expect(r.spawned).toEqual([]);
  });

  it("still reads a path with U+00A0, a non-ASCII letter or a valid surrogate pair, and the wrapped spawner observes git", () => {
    const names = ["a\u00a0b.txt", "caf\u00e9.txt", "\ud83d\ude00.txt"];
    const files = {};
    names.forEach((n, i) => {
      files[n] = "content " + i + "\n";
    });
    const dir = makeRepo(files);
    const pad = scratchpad();
    clearSpawners();
    const seen = names.map((n, i) => {
      const out = path.join(pad, "ok-" + i + ".txt");
      const res = read(dir, { action: "show", rev: "HEAD", path: n, outputPath: out });
      const body = fs.existsSync(out) ? fs.readFileSync(out, "utf8") : null;
      return { ok: res.ok, action: res.action, path: res.path, body };
    });
    expect(seen).toEqual(names.map((n, i) => ({ ok: true, action: "show", path: n, body: "content " + i + "\n" })));
    expect(cp.execFileSync).toHaveBeenCalled();
  });
});
