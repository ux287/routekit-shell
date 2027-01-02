/**
 * backlog.feat.offrail-git-read-rail: rks_offrail_git_read against real git repositories (2 of 3:
 * hostile server environment, repository program config, argument validation, the hardened
 * invocation and the private per-read HOME). Integration tier: real git and real temp directories.
 * execFileSync is wrapped around the real implementation so each test sees exactly which git calls
 * the module made. Shared fixtures live in offrail-git-read-rail.fixtures.mjs.
 */
import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from "vitest";

vi.mock("node:child_process", async (importOriginal) => {
  const real = await importOriginal();
  return { ...real, execFileSync: vi.fn(real.execFileSync) };
});

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fixedGitEnv, GIT_CANDIDATES, PRIVATE_HOME_PREFIX } from "../../packages/mcp-rks/src/shared/offrail-git-read.mjs";
import {
  NL, OVERRIDES, TEMP_ENV, HOSTILE_ENV, PROGRAM_KEYS, git, tmp, scratchpad, makeRepo, dirtyRepo,
  read, SHOW, DIFF, hasPair, markerProgram, removeMade, removeFixtureHome,
} from "./offrail-git-read-rail.fixtures.mjs";

beforeEach(() => {
  execFileSync.mockClear();
});
afterEach(() => {
  removeMade();
});
afterAll(() => {
  removeFixtureHome();
});

describe("rks_offrail_git_read", () => {
  it("AC6 hostile server environment runs no marker program", () => {
    const { dir } = dirtyRepo();
    const pad = scratchpad();
    const { dir: mdir, marker, prog } = markerProgram();
    const shadow = path.join(mdir, "bin");
    fs.mkdirSync(shadow);
    fs.copyFileSync(prog, path.join(shadow, "git"));
    fs.chmodSync(path.join(shadow, "git"), 0o755);
    const globalCfg = path.join(mdir, "global.gitconfig");
    git(mdir, "config", "-f", globalCfg, "diff.external", prog);
    const saved = Object.fromEntries(HOSTILE_ENV.map((k) => [k, process.env[k]]));
    Object.assign(process.env, {
      GIT_EXTERNAL_DIFF: prog,
      GIT_PAGER: prog,
      PAGER: prog,
      GIT_CONFIG_PARAMETERS: `'diff.external'='${prog}'`,
      GIT_CONFIG_GLOBAL: globalCfg,
      PATH: `${shadow}${path.delimiter}${process.env.PATH}`,
    });
    let diff;
    let show;
    try {
      diff = read(dir, { ...DIFF, outputPath: path.join(pad, "hostile.patch") });
      show = read(dir, { ...SHOW, outputPath: path.join(pad, "hostile.out") });
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
    expect(diff.ok).toBe(true);
    expect(show.ok).toBe(true);
    expect(fs.existsSync(marker)).toBe(false);
  });

  it("AC7 repository program config refuses program_config_present and runs no marker program", () => {
    const { dir: mdir, marker, prog } = markerProgram();
    const pad = scratchpad();
    const outcomes = [];
    PROGRAM_KEYS.forEach((key, k) => {
      for (const via of ["direct", "include"]) {
        const { dir } = dirtyRepo();
        if (via === "direct") {
          git(dir, "config", key, prog);
        } else {
          const inc = path.join(mdir, `inc-${k}.gitconfig`);
          git(mdir, "config", "-f", inc, key, prog);
          git(dir, "config", "include.path", inc);
        }
        // No fixture git runs in this repo after the key is set.
        for (const input of [DIFF, SHOW]) {
          const out = path.join(pad, `cfg-${k}-${via}-${input.action}.out`);
          const res = read(dir, { ...input, outputPath: out });
          outcomes.push({ label: `${key} ${via} ${input.action}`, ok: res.ok, reason: res.reason, namesKey: Array.isArray(res.keys) && res.keys.includes(key.toLowerCase()), file: fs.existsSync(out) });
        }
      }
    });
    // Asserted once, after the loops: 13 keys x 2 routes x 2 actions ran and every one refused.
    expect(PROGRAM_KEYS).toHaveLength(13);
    expect(outcomes).toHaveLength(PROGRAM_KEYS.length * 4);
    expect(outcomes).toEqual(outcomes.map(({ label }) => ({ label, ok: false, reason: "program_config_present", namesKey: true, file: false })));
    expect(fs.existsSync(marker)).toBe(false);
  }, 180_000);

  it("AC8 invalid rev, invalid path and secret path refuse without spawning git", () => {
    const { dir } = makeRepo();
    const pad = scratchpad();
    const cases = [
      ...["-p", "HEAD..main", "--output=x"].map((rev) => [{ rev, path: "a.txt" }, "invalid_rev"]),
      ...["/etc/passwd", "../x", "a/../../b"].map((p) => [{ rev: "HEAD", path: p }, "invalid_path"]),
      ...[".env", "sub/.env.local"].map((p) => [{ rev: "HEAD", path: p }, "secret_path"]),
    ];
    const outcomes = cases.map(([args], i) => {
      const out = path.join(pad, `arg-${i}.out`);
      const res = read(dir, { action: "show", ...args, outputPath: out });
      return { label: JSON.stringify(args), ok: res.ok, reason: res.reason, file: fs.existsSync(out) };
    });
    // Asserted once, after the loop: all 8 argument cases ran, each with its own expected reason.
    expect(outcomes).toHaveLength(8);
    expect(outcomes).toEqual(cases.map(([args, reason]) => ({ label: JSON.stringify(args), ok: false, reason, file: false })));
    expect(execFileSync).not.toHaveBeenCalled();
  });

  it("every git spawn uses a fixed binary, a fixed environment and the hardening overrides", () => {
    const { dir } = dirtyRepo();
    const pad = scratchpad();
    process.env.RKS_OGR_LEAK_PROBE = "leak";
    let diffRes;
    let showRes;
    try {
      diffRes = read(dir, { ...DIFF, outputPath: path.join(pad, "h.patch") });
      showRes = read(dir, { ...SHOW, outputPath: path.join(pad, "h.out") });
    } finally {
      delete process.env.RKS_OGR_LEAK_PROBE;
    }
    expect(diffRes.ok).toBe(true);
    expect(showRes.ok).toBe(true);
    const fixed = fixedGitEnv(path.join(os.tmpdir(), "ogr-probe-home"));
    expect(Object.keys(fixed).sort()).toEqual(["GIT_CONFIG_GLOBAL", "GIT_CONFIG_NOSYSTEM", "GIT_NO_REPLACE_OBJECTS", "GIT_OPTIONAL_LOCKS", "GIT_TERMINAL_PROMPT", "HOME", "LC_ALL", "XDG_CACHE_HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME"]);
    // HOME and the XDG keys vary per read (a private HOME each); every other fixed key is constant.
    const HOME_KEYS = ["HOME", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME"];
    const allowedEnv = new Set([...Object.keys(fixed), ...TEMP_ENV]);
    const homesSeen = [];
    const CONFIG_READ = ["--no-pager", "config", "--list", "--includes", "-z"];
    const calls = execFileSync.mock.calls;
    const violations = [];
    let configReads = 0;
    let diffCalls = 0;
    for (const [bin, argv, opts] of calls) {
      const cmd = argv.join(" ");
      if (!GIT_CANDIDATES.includes(bin)) violations.push(`binary ${bin}: ${cmd}`);
      if ((opts?.shell ?? false) !== false) violations.push(`shell: ${cmd}`);
      if (argv[0] !== "--no-pager") violations.push(`first argument: ${cmd}`);
      if (!opts?.env) violations.push(`inherited env: ${cmd}`);
      for (const k of Object.keys(opts?.env ?? {})) if (!allowedEnv.has(k)) violations.push(`env key ${k}: ${cmd}`);
      for (const [k, v] of Object.entries(fixed)) if (!HOME_KEYS.includes(k) && opts?.env?.[k] !== v) violations.push(`env ${k}: ${cmd}`);
      const home = opts?.env?.HOME;
      homesSeen.push(home);
      if (typeof home !== "string" || path.dirname(home) !== os.tmpdir() || !path.basename(home).startsWith(PRIVATE_HOME_PREFIX)) {
        violations.push(`HOME not a private home under the temp dir: ${cmd}`);
      } else {
        const own = fixedGitEnv(home);
        for (const k of HOME_KEYS) if (opts.env[k] !== own[k]) violations.push(`env ${k} not inside HOME: ${cmd}`);
      }
      if (argv[1] === "config") {
        configReads += 1;
        if (JSON.stringify(argv) !== JSON.stringify(CONFIG_READ)) violations.push(`config read: ${cmd}`);
        continue;
      }
      for (const pair of OVERRIDES) if (!hasPair(argv, pair)) violations.push(`missing -c ${pair}: ${cmd}`);
      if (argv.includes("diff")) {
        diffCalls += 1;
        for (const flag of ["--no-ext-diff", "--no-textconv"]) if (!argv.includes(flag)) violations.push(`missing ${flag}: ${cmd}`);
      }
    }
    // Asserted once, after the loop: calls were made, none violated (RKS_OGR_LEAK_PROBE included), and the expected kinds ran.
    // Exact count: diff = config, rev-parse HEAD, name-only diff, ls-files, git-path objects, read-tree, add, --raw diff, --binary diff (9); show = config, rev-parse commit, rev-parse blob, cat-file (4).
    expect(calls.length).toBe(13);
    expect(violations).toEqual([]);
    expect(configReads).toBe(2);
    expect(diffCalls).toBe(3);
    // One private HOME per read (diff, show), none left behind.
    const homes = [...new Set(homesSeen)];
    expect(homes).toHaveLength(2);
    expect(homes.filter((h) => typeof h === "string" && fs.existsSync(h))).toEqual([]);
  });

  it("AC17 each read runs under its own new 0700 HOME, so dotfiles planted in the temp dir are not read, and the HOME is removed", () => {
    const { dir } = dirtyRepo();
    // A test-owned stand-in for a shared temp dir: os.tmpdir() reads TMPDIR on each call.
    const shared = tmp("ogr-shared-tmp-");
    fs.mkdirSync(path.join(shared, ".config", "git"), { recursive: true });
    // Planted per-user git files. With HOME = the temp dir, these would hide a.txt's text hunk and drop new.txt.
    fs.writeFileSync(path.join(shared, ".config", "git", "attributes"), "*.txt -diff" + NL);
    fs.writeFileSync(path.join(shared, ".config", "git", "ignore"), "new.txt" + NL);
    const pad = path.join(shared, "out", "scratchpad");
    fs.mkdirSync(pad, { recursive: true });
    fs.writeFileSync(path.join(pad, "exists.patch"), "keep" + NL);
    const realImpl = execFileSync.getMockImplementation();
    const seen = [];
    execFileSync.mockImplementation((bin, argv, opts) => {
      const home = opts?.env?.HOME;
      let mode = null;
      try {
        mode = fs.statSync(home).mode & 0o777;
      } catch {
        mode = null;
      }
      seen.push({ home, mode, xdg: opts?.env?.XDG_CONFIG_HOME });
      return realImpl(bin, argv, opts);
    });
    const savedTmp = process.env.TMPDIR;
    process.env.TMPDIR = shared;
    let diff;
    let show;
    let refused;
    // seen.length after each read, so each read's own git calls can be grouped after the reads.
    const marks = [0];
    try {
      diff = read(dir, { ...DIFF, outputPath: path.join(pad, "planted.patch") });
      marks.push(seen.length);
      show = read(dir, { ...SHOW, outputPath: path.join(pad, "planted.out") });
      marks.push(seen.length);
      refused = read(dir, { ...DIFF, outputPath: path.join(pad, "exists.patch") });
      marks.push(seen.length);
    } finally {
      if (savedTmp === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = savedTmp;
      execFileSync.mockImplementation(realImpl);
    }
    let noHome = null;
    try {
      fixedGitEnv();
    } catch (e) {
      noHome = e;
    }
    expect(diff.ok).toBe(true);
    expect(show.ok).toBe(true);
    expect(refused).toMatchObject({ ok: false, reason: "output_exists" });
    const patch = fs.readFileSync(path.join(pad, "planted.patch"), "utf8");
    expect(patch).toContain("+a staged");
    expect(patch).toContain("diff --git a/new.txt b/new.txt");
    expect(diff.files.map((f) => f.path)).toContain("new.txt");
    // Per read (diff, show, refused diff): every git call of that read used one HOME, and each read made calls.
    expect(marks).toHaveLength(4);
    const perRead = [0, 1, 2].map((r) => [...new Set(seen.slice(marks[r], marks[r + 1]).map((s) => s.home))]);
    expect(perRead.map((hs) => hs.length)).toEqual([1, 1, 1]);
    // Across reads: three distinct HOMEs, so no two reads shared one.
    const homes = [...new Set(seen.map((s) => s.home))];
    expect(homes).toHaveLength(3);
    expect(homes.filter((h) => typeof h !== "string" || path.dirname(h) !== shared || !path.basename(h).startsWith(PRIVATE_HOME_PREFIX))).toEqual([]);
    expect(seen.filter((s) => s.mode !== 0o700 || s.xdg !== path.join(s.home, ".config"))).toEqual([]);
    expect(homes.filter((h) => fs.existsSync(h))).toEqual([]);
    expect(fs.readdirSync(shared).filter((n) => n.startsWith(PRIVATE_HOME_PREFIX))).toEqual([]);
    expect(noHome?.reason).toBe("private_home_required");
  });

});
