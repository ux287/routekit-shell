// CREATE FILE: tests/unit/dispatch-user-actor-outside-repo.test.mjs
// backlog.fix.dispatch-user-actor-not-from-project-env: the owner's dispatch actor comes only from the
// env passed in or a per-user config file outside the repository, never from a file in the project.
// No test here spawns a subprocess. Every env passed in is a literal object whose HOME, USERPROFILE
// and XDG_CONFIG_HOME are temp dirs under os.tmpdir() or absent, so the real ~/.config/routekit is
// never read; the one process.env stub (vi.stubEnv) also points under os.tmpdir().
import { describe, it, expect, afterEach, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import {
  USER_ACTOR_ENV_KEY,
  USER_CONFIG_FILE,
  userConfigDir,
  userActorConfigPath,
  readUserActorConfig,
  resolveUserActor,
  validateDispatchConfig,
  DISPATCH_USAGE,
} from "../../packages/cli/src/cli/dispatch.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const DISPATCH_SRC = fs.readFileSync(path.join(REPO_ROOT, "packages/cli/src/cli/dispatch.js"), "utf8");
const CLI_SRC = fs.readFileSync(path.join(REPO_ROOT, "packages/cli/bin/routekit.js"), "utf8");

const tmpDirs = [];
function tmp(prefix) {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(d);
  return d;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  while (tmpDirs.length) fs.rmSync(tmpDirs.pop(), { recursive: true, force: true });
});

/** A temp project root whose .env names the actor: the source this story stops reading. */
function projectRoot(dotenv = `${USER_ACTOR_ENV_KEY}=vince\n`) {
  const root = tmp("rks-ua-project-");
  fs.writeFileSync(path.join(root, ".env"), dotenv);
  return root;
}

/** Write <configHome>/routekit/dispatch.json holding text; returns the file path. */
function writeConfig(configHome, text) {
  fs.mkdirSync(path.join(configHome, "routekit"), { recursive: true });
  const file = path.join(configHome, "routekit", USER_CONFIG_FILE);
  fs.writeFileSync(file, text);
  return file;
}

/** The error fn throws, or null when it returns. */
function thrownBy(fn) {
  try {
    fn();
  } catch (e) {
    return e;
  }
  return null;
}

describe("dispatch user actor outside the repository", () => {
  it("AC1: a project .env naming the actor is never read, and no file under projectRoot is read", () => {
    const root = projectRoot();
    const xdg = tmp("rks-ua-xdg-");
    const file = writeConfig(xdg, "{}");
    expect(resolveUserActor({ projectRoot: root, env: {} })).toBeNull();
    const spy = vi.spyOn(fs, "readFileSync");
    const actor = resolveUserActor({ projectRoot: root, env: { XDG_CONFIG_HOME: xdg } });
    const readPaths = spy.mock.calls.map((c) => String(c[0]));
    spy.mockRestore();
    expect(actor).toBeNull();
    expect(readPaths).toContain(file);
    expect(readPaths.filter((p) => p.startsWith(root))).toEqual([]);
  });

  it("AC2: RKS_DISPATCH_USER_ACTOR in env wins over the per-user file", () => {
    const xdg = tmp("rks-ua-xdg-");
    writeConfig(xdg, JSON.stringify({ userActor: "from-file" }));
    const env = { [USER_ACTOR_ENV_KEY]: "from-env", XDG_CONFIG_HOME: xdg };
    expect(resolveUserActor({ projectRoot: projectRoot(), env })).toBe("from-env");
    expect(resolveUserActor({ projectRoot: projectRoot(), env: { XDG_CONFIG_HOME: xdg } })).toBe("from-file");
  });

  it("AC3: XDG_CONFIG_HOME, else HOME, else USERPROFILE locates routekit/dispatch.json", () => {
    const xdg = tmp("rks-ua-xdg-");
    const home = tmp("rks-ua-home-");
    const profile = tmp("rks-ua-profile-");
    writeConfig(xdg, JSON.stringify({ userActor: "xdg-owner" }));
    writeConfig(path.join(home, ".config"), JSON.stringify({ userActor: "home-owner" }));
    writeConfig(path.join(profile, ".config"), JSON.stringify({ userActor: "profile-owner" }));
    const root = projectRoot();
    expect(userConfigDir({ XDG_CONFIG_HOME: xdg, HOME: home })).toBe(path.join(xdg, "routekit"));
    expect(userActorConfigPath({ XDG_CONFIG_HOME: xdg, HOME: home })).toBe(path.join(xdg, "routekit", "dispatch.json"));
    expect(resolveUserActor({ projectRoot: root, env: { XDG_CONFIG_HOME: xdg, HOME: home, USERPROFILE: profile } })).toBe("xdg-owner");
    expect(resolveUserActor({ projectRoot: root, env: { HOME: home, USERPROFILE: profile } })).toBe("home-owner");
    expect(resolveUserActor({ projectRoot: root, env: { XDG_CONFIG_HOME: "relative/cfg", HOME: home } })).toBe("home-owner");
    expect(userActorConfigPath({ XDG_CONFIG_HOME: "relative/cfg", HOME: home })).toBe(path.join(home, ".config", "routekit", "dispatch.json"));
    expect(resolveUserActor({ projectRoot: root, env: { USERPROFILE: profile } })).toBe("profile-owner");
  });

  it("AC3: with no absolute XDG_CONFIG_HOME, HOME or USERPROFILE in env the path is null and no file is read", () => {
    const envs = [{}, { HOME: "relative/home" }, { XDG_CONFIG_HOME: "relative/cfg", USERPROFILE: "relative/profile" }];
    const paths = envs.map((env) => userActorConfigPath(env));
    const dirs = envs.map((env) => userConfigDir(env));
    expect(paths).toEqual([null, null, null]);
    expect(dirs).toEqual([null, null, null]);
    const root = projectRoot();
    const spy = vi.spyOn(fs, "readFileSync");
    const actors = envs.map((env) => resolveUserActor({ projectRoot: root, env }));
    const reads = spy.mock.calls.length;
    spy.mockRestore();
    expect(actors).toEqual([null, null, null]);
    expect(reads).toBe(0);
  });

  it("AC3: the path comes only from the passed env, never os.homedir() or process.env", () => {
    const decoy = tmp("rks-ua-decoy-home-");
    writeConfig(decoy, JSON.stringify({ userActor: "decoy-owner" }));
    writeConfig(path.join(decoy, ".config"), JSON.stringify({ userActor: "decoy-owner" }));
    vi.stubEnv("HOME", decoy);
    vi.stubEnv("USERPROFILE", decoy);
    vi.stubEnv("XDG_CONFIG_HOME", decoy);
    const homedir = vi.spyOn(os, "homedir").mockReturnValue(decoy);
    expect(userConfigDir({})).toBeNull();
    expect(userActorConfigPath({})).toBeNull();
    expect(resolveUserActor({ projectRoot: projectRoot(), env: {} })).toBeNull();
    expect(homedir).not.toHaveBeenCalled();
    expect(DISPATCH_SRC).not.toMatch(/homedir/);
  });

  it("AC4: a per-user file whose path lies inside the project root is refused with invalid_dispatch_config", () => {
    const root = projectRoot();
    const underXdg = writeConfig(path.join(root, "cfg"), JSON.stringify({ userActor: "vince" }));
    const underHome = writeConfig(path.join(root, ".config"), JSON.stringify({ userActor: "vince" }));
    fs.mkdirSync(path.join(root, "linked"), { recursive: true });
    fs.writeFileSync(path.join(root, "linked", USER_CONFIG_FILE), JSON.stringify({ userActor: "vince" }));
    const linkHome = tmp("rks-ua-link-");
    fs.symlinkSync(path.join(root, "linked"), path.join(linkHome, "routekit"), "dir");
    const cases = [
      [{ XDG_CONFIG_HOME: path.join(root, "cfg") }, underXdg],
      [{ HOME: root }, underHome],
      [{ XDG_CONFIG_HOME: linkHome }, path.join(linkHome, "routekit", USER_CONFIG_FILE)],
    ];
    const outcomes = cases.map(([env, file]) => {
      const e = thrownBy(() => resolveUserActor({ projectRoot: root, env }));
      return [e?.reason ?? null, Boolean(e?.message?.includes(file)), Boolean(e?.message?.includes("outside the repository"))];
    });
    expect(outcomes).toHaveLength(3);
    expect(outcomes).toEqual([
      ["invalid_dispatch_config", true, true],
      ["invalid_dispatch_config", true, true],
      ["invalid_dispatch_config", true, true],
    ]);
    const direct = thrownBy(() => readUserActorConfig({ projectRoot: root, env: { XDG_CONFIG_HOME: path.join(root, "cfg") } }));
    expect(direct?.reason).toBe("invalid_dispatch_config");
  });

  it("AC4: an absent dispatch.json under a routekit directory symlinked into the project root is refused by its nearest existing ancestor's real path", () => {
    const root = projectRoot();
    const linked = path.join(root, "linked");
    fs.mkdirSync(linked, { recursive: true });
    const linkHome = tmp("rks-ua-link-absent-");
    fs.symlinkSync(linked, path.join(linkHome, "routekit"), "dir");
    const env = { XDG_CONFIG_HOME: linkHome };
    const file = path.join(linkHome, "routekit", USER_CONFIG_FILE);
    const present = fs.existsSync(file);
    const e = thrownBy(() => resolveUserActor({ projectRoot: root, env }));
    const direct = thrownBy(() => readUserActorConfig({ projectRoot: root, env }));
    expect(present).toBe(false);
    expect(e?.reason).toBe("invalid_dispatch_config");
    expect(e?.message).toContain(file);
    expect(e?.message).toContain("is inside the project root");
    expect(e?.message).toContain("outside the repository");
    expect(e?.message).not.toContain("could not be resolved");
    expect(direct?.reason).toBe("invalid_dispatch_config");
    expect(fs.readdirSync(linked)).toEqual([]);
  });

  it("AC4: a config directory whose real path cannot be resolved (a symlink loop, ELOOP) is refused as unresolved", () => {
    const root = projectRoot();
    const loopHome = tmp("rks-ua-loop-");
    fs.symlinkSync(path.join(loopHome, "routekit"), path.join(loopHome, "routekit"), "dir");
    const env = { XDG_CONFIG_HOME: loopHome };
    const file = path.join(loopHome, "routekit", USER_CONFIG_FILE);
    const loopCode = thrownBy(() => fs.realpathSync(file))?.code ?? null;
    const e = thrownBy(() => resolveUserActor({ projectRoot: root, env }));
    const direct = thrownBy(() => readUserActorConfig({ projectRoot: root, env }));
    expect(loopCode).toBe("ELOOP");
    expect(e?.reason).toBe("invalid_dispatch_config");
    expect(e?.message).toContain(file);
    expect(e?.message).toContain("could not be resolved");
    expect(e?.message).not.toContain("is inside the project root");
    expect(direct?.reason).toBe("invalid_dispatch_config");
    expect(direct?.message).toContain("could not be resolved");
  });

  it("AC5: malformed, non-object, non-string, invalid-actor and unreadable files are refused; absent file or no key gives null", () => {
    const root = projectRoot();
    const bodies = ["{not json", "[]", '"vince"', JSON.stringify({ userActor: 7 }), JSON.stringify({ userActor: "bad;actor" })];
    const reasons = bodies.map((body) => {
      const xdg = tmp("rks-ua-bad-");
      writeConfig(xdg, body);
      return thrownBy(() => resolveUserActor({ projectRoot: root, env: { XDG_CONFIG_HOME: xdg } }))?.reason ?? null;
    });
    const dirXdg = tmp("rks-ua-dir-");
    fs.mkdirSync(path.join(dirXdg, "routekit", USER_CONFIG_FILE), { recursive: true });
    const unreadable = thrownBy(() => resolveUserActor({ projectRoot: root, env: { XDG_CONFIG_HOME: dirXdg } }));
    reasons.push(unreadable?.reason ?? null);
    expect(reasons).toHaveLength(6);
    expect(reasons).toEqual(Array(6).fill("invalid_dispatch_config"));
    expect(unreadable?.message).toContain("could not be read");
    const absent = tmp("rks-ua-absent-");
    const noKey = tmp("rks-ua-nokey-");
    writeConfig(noKey, JSON.stringify({ other: 1 }));
    expect(resolveUserActor({ projectRoot: root, env: { XDG_CONFIG_HOME: absent } })).toBeNull();
    expect(resolveUserActor({ projectRoot: root, env: { XDG_CONFIG_HOME: noKey } })).toBeNull();
    expect(readUserActorConfig({ projectRoot: root, env: { XDG_CONFIG_HOME: absent } })).toEqual({ value: "", source: path.join(absent, "routekit", USER_CONFIG_FILE) });
  });

  it("AC8: validateDispatchConfig refuses userActor naming the env key and the per-user file, not the gitignored .env", () => {
    const r = validateDispatchConfig({ userActor: "x" });
    expect(r).toMatchObject({ ok: false, reason: "invalid_dispatch_config" });
    expect(r.message).toContain("RKS_DISPATCH_USER_ACTOR");
    expect(r.message).toContain("routekit/dispatch.json");
    expect(r.message).not.toContain("gitignored .env");
  });

  it("AC9: DISPATCH_USAGE and the routekit usage line name the env key and the per-user file, not the project .env", () => {
    expect(DISPATCH_USAGE).not.toContain("target project's .env");
    expect(DISPATCH_USAGE).toContain("RKS_DISPATCH_USER_ACTOR");
    expect(DISPATCH_USAGE).toContain("routekit/dispatch.json");
    expect(DISPATCH_USAGE).toContain("never read from the project's .env");
    expect(CLI_SRC).not.toContain("RKS_DISPATCH_USER_ACTOR (.env)");
    expect(CLI_SRC).toContain("~/.config/routekit/dispatch.json");
  });
});
