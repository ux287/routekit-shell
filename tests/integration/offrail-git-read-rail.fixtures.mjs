/**
 * backlog.feat.offrail-git-read-rail: shared fixtures for the three rks_offrail_git_read integration
 * files (offrail-git-read-rail.test.mjs, offrail-git-read-rail-hardening.test.mjs and
 * offrail-git-read-rail-limits.test.mjs). Not a test file: its name does not end in .test.mjs, so no
 * vitest tier collects it. Every importing test file mocks node:child_process before this module
 * loads, so offRailGitRead below runs under that file's execFileSync wrapper.
 */
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { offRailGitRead } from "../../packages/mcp-rks/src/shared/offrail-git-read.mjs";

export const NL = "\n";
export const TIMEOUT_MS = 15_000;
export const BIN = Buffer.from([0, 1, 2, 3, 255, 0, 7, 128]);
export const BIN2 = Buffer.from([0, 9, 8, 255, 254, 0, 1, 2, 3]);
export const OVERRIDES = ["core.fsmonitor=false", "core.hooksPath=/dev/null", "core.quotePath=false", "credential.helper=", "protocol.ext.allow=never", "gc.auto=0", "maintenance.auto=false"];
export const TEMP_ENV = ["GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES"];
export const HOSTILE_ENV = ["GIT_EXTERNAL_DIFF", "GIT_PAGER", "PAGER", "GIT_CONFIG_PARAMETERS", "GIT_CONFIG_GLOBAL", "PATH"];
export const PROGRAM_KEYS = ["diff.external", "diff.ogr.command", "diff.ogr.textconv", "filter.ogr.clean", "filter.ogr.process", "filter.ogr.smudge", "core.pager", "pager.diff", "log.showSignature", "gpg.program", "gpg.ssh.program", "submodule.ogr.url", "core.fsmonitor"];

/**
 * Temp HOME for every fixture git process: HOME, USERPROFILE and XDG_CONFIG_HOME point under
 * os.tmpdir() and are applied after the process.env spread, so the developer's ~/.gitconfig and
 * XDG git config are never read. The module's own git calls use fixedGitEnv(home), built from
 * nothing, with a private per-read HOME (AC17).
 */
const FIXTURE_HOME = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ogr-home-")));
const fixtureEnv = () => ({
  ...process.env,
  HOME: FIXTURE_HOME,
  USERPROFILE: FIXTURE_HOME,
  XDG_CONFIG_HOME: path.join(FIXTURE_HOME, ".config"),
  GIT_CONFIG_NOSYSTEM: "1",
});
/** Each test file calls this from its afterAll. */
export function removeFixtureHome() {
  fs.rmSync(FIXTURE_HOME, { recursive: true, force: true });
}

/** Fixture git: never the developer's config, hooks or signing; always a temp HOME and a timeout. */
export function git(cwd, ...args) {
  const r = spawnSync("git", ["-c", "user.email=qa@example.invalid", "-c", "user.name=qa", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args], { cwd, encoding: "utf8", timeout: TIMEOUT_MS, env: fixtureEnv() });
  if (r.status !== 0) throw new Error(`fixture git ${args.join(" ")} failed: ${r.stderr || r.error}`);
  return r.stdout;
}

const made = [];
export function tmp(prefix) {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  made.push(d);
  return d;
}
/** Each test file calls this from its afterEach. */
export function removeMade() {
  for (const d of made.splice(0)) fs.rmSync(d, { recursive: true, force: true });
}
export function scratchpad() {
  const d = path.join(tmp("ogr-out-"), "scratchpad");
  fs.mkdirSync(d);
  return d;
}
export function makeRepo(extra = {}) {
  const dir = tmp("ogr-repo-");
  git(dir, "init", "-q");
  const files = { ".gitignore": "ignored.txt" + NL, "a.txt": "a base" + NL, "b.txt": "b base" + NL, "del.txt": "to delete" + NL, ...extra };
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), text);
  }
  fs.writeFileSync(path.join(dir, "bin.dat"), BIN);
  git(dir, "add", ".");
  git(dir, "commit", "-q", "-m", "base");
  return { dir, base: git(dir, "rev-parse", "HEAD").trim() };
}
export function dirtyRepo(extra = {}) {
  const repo = makeRepo(extra);
  const { dir } = repo;
  fs.writeFileSync(path.join(dir, "a.txt"), "a staged" + NL);
  git(dir, "add", "a.txt");
  fs.writeFileSync(path.join(dir, "b.txt"), "b unstaged" + NL);
  fs.rmSync(path.join(dir, "del.txt"));
  fs.writeFileSync(path.join(dir, "bin.dat"), BIN2);
  fs.writeFileSync(path.join(dir, "new.txt"), "untracked" + NL);
  fs.writeFileSync(path.join(dir, "ignored.txt"), "ignored" + NL);
  return repo;
}

export const session = () => ({ sessionId: "ogr-session", startedAt: new Date().toISOString() });
export const owner = () => ({ status: "held", holderKey: "offrail:ogr", store: "disk", offRail: true });
export const read = (root, input, deps = {}) =>
  offRailGitRead(root, input, { token: "tok-owner", leaseRoot: root }, { getActiveSession: session, checkLease: owner, ...deps });
export const SHOW = { action: "show", rev: "HEAD", path: "a.txt" };
export const DIFF = { action: "diff" };

export const diffTemps = () => fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith("rks-offrail-diff-")).sort();
export const indexBytes = (dir) => fs.readFileSync(path.join(dir, ".git", "index"));
export function looseObjects(dir) {
  const objects = path.join(dir, ".git", "objects");
  return fs.readdirSync(objects)
    .filter((d) => /^[0-9a-f]{2}$/.test(d))
    .flatMap((d) => fs.readdirSync(path.join(objects, d)).map((f) => d + f))
    .sort();
}
export const sha256 = (buf) => crypto.createHash("sha256").update(buf).digest("hex");
export const hasPair = (argv, value) => argv.some((a, i) => a === "-c" && argv[i + 1] === value);
export function markerProgram() {
  const dir = tmp("ogr-marker-");
  const marker = path.join(dir, "ran");
  const prog = path.join(dir, "hostile.sh");
  fs.writeFileSync(prog, ["#!/bin/sh", `echo ran > "${marker}"`, "exit 0", ""].join(NL), { mode: 0o755 });
  return { dir, marker, prog };
}
