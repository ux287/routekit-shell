/**
 * backlog.fix.offrail-git-read-show-path-validation: the show-path refusals against real temp git
 * repositories. execFileSync is wrapped around the real implementation so a test can assert that a
 * refusal ran no git. Fixture git runs through spawnSync with a temp HOME, GIT_CONFIG_NOSYSTEM,
 * GIT_CONFIG_GLOBAL=/dev/null and a timeout, so no developer or system config is read.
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

const NL = "\n";
const TIMEOUT_MS = 15_000;
const made = [];

function tmp(prefix) {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  made.push(d);
  return d;
}

function scratchpad() {
  const d = path.join(tmp("ogrs-out-"), "scratchpad");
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
  const home = tmp("ogrs-home-");
  const dir = tmp("ogrs-repo-");
  git(dir, home, "init", "-q");
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), text);
  }
  git(dir, home, "add", ".");
  git(dir, home, "commit", "-q", "-m", "base");
  return dir;
}

const session = () => ({ sessionId: "ogrs-session", startedAt: new Date().toISOString() });
const owner = () => ({ status: "held", holderKey: "offrail:ogrs", store: "disk", offRail: true });
const read = (root, input) =>
  offRailGitRead(root, input, { token: "tok-owner", leaseRoot: root }, { getActiveSession: session, checkLease: owner });

function showAll(dir, pad, paths, label) {
  return paths.map((p, i) => {
    const out = path.join(pad, `${label}-${i}.out`);
    const res = read(dir, { action: "show", rev: "HEAD", path: p, outputPath: out });
    return { path: JSON.stringify(p), ok: res.ok, reason: res.reason, file: fs.existsSync(out) };
  });
}

beforeEach(() => {
  execFileSync.mockClear();
});
afterEach(() => {
  for (const d of made.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

describe("offrail git read show path validation", () => {
  it("offRailShow refuses invalid_path for control characters and a leading colon without running git, and a nested path still reads", () => {
    const dir = makeRepo({ "a.txt": "a" + NL, "sub/dir/n.txt": "nested" + NL });
    const pad = scratchpad();
    execFileSync.mockClear();
    const bad = ["a\nb.txt", "a\u0000b.txt", "a\tb.txt", "a\u007fb.txt", ":a.txt", ":/a.txt"];
    const outcomes = showAll(dir, pad, bad, "bad");
    // Collected first, asserted once: every bad path ran and refused, and no git ran for any of them.
    expect(outcomes).toEqual(bad.map((p) => ({ path: JSON.stringify(p), ok: false, reason: "invalid_path", file: false })));
    expect(execFileSync).not.toHaveBeenCalled();
    const out = path.join(pad, "nested.out");
    const ok = read(dir, { action: "show", rev: "HEAD", path: "sub/dir/n.txt", outputPath: out });
    expect(ok).toMatchObject({ ok: true, path: "sub/dir/n.txt" });
    expect(fs.readFileSync(out, "utf8")).toBe("nested" + NL);
  });

  it("a secret path with a leading colon or a control character still refuses secret_path without running git", () => {
    const dir = makeRepo({ "a.txt": "a" + NL });
    const pad = scratchpad();
    execFileSync.mockClear();
    const secret = [":sub/.env", ":a/b/.env.local", ".env.local\t", "sub/.env.local\n"];
    const outcomes = showAll(dir, pad, secret, "secret");
    expect(outcomes).toEqual(secret.map((p) => ({ path: JSON.stringify(p), ok: false, reason: "secret_path", file: false })));
    expect(execFileSync).not.toHaveBeenCalled();
  });
});
