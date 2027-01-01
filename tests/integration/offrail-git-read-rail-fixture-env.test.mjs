/**
 * backlog.fix.offrail-git-read-fixture-git-config-nosystem: the shared off-rail git read fixture's git
 * helper (git() in offrail-git-read-rail.fixtures.mjs) must not read the system git config, whatever
 * GIT_CONFIG_NOSYSTEM value the test process inherits, and must keep its temp HOME. A temp file named
 * by GIT_CONFIG_SYSTEM stands in for the system config, and a temp directory stands in for the
 * inherited HOME, so no real system or user git config is read by this file.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach } from "vitest";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { git, removeFixtureHome, TIMEOUT_MS } from "./offrail-git-read-rail.fixtures.mjs";

const ENV_KEYS = ["GIT_CONFIG_SYSTEM", "GIT_CONFIG_NOSYSTEM", "GIT_CONFIG_GLOBAL", "HOME", "USERPROFILE", "XDG_CONFIG_HOME"];
const saved = {};
let dir;
let standInHome;
let systemConfig;

function restoreEnv() {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
}

function pointAtStandIns(nosystem) {
  delete process.env.GIT_CONFIG_GLOBAL;
  process.env.GIT_CONFIG_SYSTEM = systemConfig;
  process.env.HOME = standInHome;
  process.env.USERPROFILE = standInHome;
  process.env.XDG_CONFIG_HOME = path.join(standInHome, ".config");
  if (nosystem === undefined) delete process.env.GIT_CONFIG_NOSYSTEM;
  else process.env.GIT_CONFIG_NOSYSTEM = nosystem;
}

beforeAll(() => {
  for (const k of ENV_KEYS) saved[k] = process.env[k];
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ogr-nosystem-")));
  standInHome = path.join(dir, "home");
  fs.mkdirSync(path.join(standInHome, ".config", "git"), { recursive: true });
  fs.writeFileSync(path.join(standInHome, ".gitconfig"), "[ogrhome]\n\tmarker = present\n");
  fs.writeFileSync(path.join(standInHome, ".config", "git", "config"), "[ogrxdg]\n\tmarker = present\n");
  systemConfig = path.join(dir, "system-gitconfig");
  fs.writeFileSync(systemConfig, "[ogrsystem]\n\tmarker = present\n");
});

afterEach(() => {
  restoreEnv();
});

afterAll(() => {
  restoreEnv();
  removeFixtureHome();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("offrail-git-read-rail fixture git env", () => {
  it("control: a git process without GIT_CONFIG_NOSYSTEM reads the system and HOME stand-ins", () => {
    pointAtStandIns(undefined);
    const r = spawnSync("git", ["config", "--list"], { cwd: dir, encoding: "utf8", timeout: TIMEOUT_MS, env: { ...process.env } });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("ogrsystem.marker=present");
    expect(r.stdout).toContain("ogrhome.marker=present");
  });

  it("fixture git does not read system config when GIT_CONFIG_NOSYSTEM is not inherited", () => {
    pointAtStandIns(undefined);
    const out = git(dir, "config", "--list");
    expect(out).toContain("user.name=qa");
    expect(out).not.toContain("ogrsystem.marker");
  });

  it("fixture git does not read system config when an inherited GIT_CONFIG_NOSYSTEM is 0", () => {
    pointAtStandIns("0");
    const out = git(dir, "config", "--list");
    expect(out).toContain("user.name=qa");
    expect(out).not.toContain("ogrsystem.marker");
  });

  it("fixture git keeps its temp HOME and XDG_CONFIG_HOME over the inherited values", () => {
    pointAtStandIns(undefined);
    const out = git(dir, "config", "--list");
    expect(out).toContain("user.name=qa");
    expect(out).not.toContain("ogrhome.marker");
    expect(out).not.toContain("ogrxdg.marker");
  });
});
