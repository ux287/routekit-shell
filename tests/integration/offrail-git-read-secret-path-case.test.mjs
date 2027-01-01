/**
 * backlog.fix.offrail-git-read-secret-path-case-insensitive: show and diff refuse an upper-case env
 * basename, against real temp git repositories. Fixture git runs through spawnSync with a temp HOME,
 * GIT_CONFIG_NOSYSTEM, GIT_CONFIG_GLOBAL=/dev/null and a timeout, so no developer or system config
 * is read. The env-named file is created inside the temp repository; no real env file is read.
 */
import { describe, it, expect, afterEach } from "vitest";
import { spawnSync } from "node:child_process";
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
  const d = path.join(tmp("ogre-out-"), "scratchpad");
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
  const home = tmp("ogre-home-");
  const dir = tmp("ogre-repo-");
  git(dir, home, "init", "-q");
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), text);
  }
  git(dir, home, "add", ".");
  git(dir, home, "commit", "-q", "-m", "base");
  return dir;
}

const session = () => ({ sessionId: "ogre-session", startedAt: new Date().toISOString() });
const owner = () => ({ status: "held", holderKey: "offrail:ogre", store: "disk", offRail: true });
const read = (root, input) =>
  offRailGitRead(root, input, { token: "tok-owner", leaseRoot: root }, { getActiveSession: session, checkLease: owner });

afterEach(() => {
  for (const d of made.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

describe("offrail git read secret path case", () => {
  it("show and diff refuse secret_path for an upper-case env basename", () => {
    const dir = makeRepo({ "a.txt": "a" + NL });
    const marker = "upper case env marker";
    fs.writeFileSync(path.join(dir, ".Env"), marker + NL);
    const pad = scratchpad();
    const showOut = path.join(pad, "upper.out");
    const diffOut = path.join(pad, "upper.patch");
    const show = read(dir, { action: "show", rev: "HEAD", path: ".ENV", outputPath: showOut });
    const diff = read(dir, { action: "diff", outputPath: diffOut });
    expect(show).toMatchObject({ ok: false, reason: "secret_path" });
    expect(diff).toMatchObject({ ok: false, reason: "secret_path", paths: [".Env"] });
    expect(fs.existsSync(showOut)).toBe(false);
    expect(fs.existsSync(diffOut)).toBe(false);
    expect(JSON.stringify(diff)).not.toContain(marker);
  });
});
