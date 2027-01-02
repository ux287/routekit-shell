/**
 * backlog.feat.offrail-git-read-rail: rks_offrail_git_read against real git repositories (3 of 3:
 * git_unavailable, the output cap, the secret-path rule on diff and no inline content). Integration
 * tier: real git and real temp directories. execFileSync is wrapped around the real implementation
 * so each test sees exactly which git calls the module made. Shared fixtures live in
 * offrail-git-read-rail.fixtures.mjs.
 */
import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from "vitest";

vi.mock("node:child_process", async (importOriginal) => {
  const real = await importOriginal();
  return { ...real, execFileSync: vi.fn(real.execFileSync) };
});

import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { resolveGitBinary, GIT_CANDIDATES, OUTPUT_CAP_BYTES } from "../../packages/mcp-rks/src/shared/offrail-git-read.mjs";
import {
  NL, scratchpad, makeRepo, dirtyRepo, read, SHOW, DIFF, diffTemps, indexBytes, looseObjects,
  removeMade, removeFixtureHome,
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
  it("AC9 no git at any fixed candidate refuses git_unavailable", () => {
    const { dir } = makeRepo();
    const pad = scratchpad();
    const realExists = fs.existsSync;
    const spy = vi.spyOn(fs, "existsSync").mockImplementation((p) => (GIT_CANDIDATES.includes(p) ? false : realExists(p)));
    let err = null;
    const outcomes = [];
    try {
      try {
        resolveGitBinary();
      } catch (e) {
        err = e;
      }
      for (const input of [DIFF, SHOW]) {
        const out = path.join(pad, `nogit-${input.action}.out`);
        const res = read(dir, { ...input, outputPath: out });
        outcomes.push({ action: input.action, ok: res.ok, reason: res.reason, file: realExists(out) });
      }
    } finally {
      spy.mockRestore();
    }
    // Asserted once, after the loop and outside the spy window: both actions ran and refused.
    expect(err?.reason).toBe("git_unavailable");
    expect(outcomes).toEqual([
      { action: "diff", ok: false, reason: "git_unavailable", file: false },
      { action: "show", ok: false, reason: "git_unavailable", file: false },
    ]);
    expect(execFileSync).not.toHaveBeenCalled();
  });

  it("AC9 output over OUTPUT_CAP_BYTES refuses too_large and writes nothing", () => {
    expect(OUTPUT_CAP_BYTES).toBe(64 * 1024 * 1024);
    const { dir } = makeRepo({ "big.txt": "x".repeat(4096) + NL });
    fs.writeFileSync(path.join(dir, "big.txt"), "y".repeat(4096) + NL);
    const pad = scratchpad();
    const cap = { outputCapBytes: 1024 };
    expect(read(dir, { action: "show", rev: "HEAD", path: "big.txt", outputPath: path.join(pad, "big.out") }, cap)).toMatchObject({ ok: false, reason: "too_large" });
    expect(read(dir, { ...DIFF, outputPath: path.join(pad, "big.patch") }, cap)).toMatchObject({ ok: false, reason: "too_large" });
    expect(fs.existsSync(path.join(pad, "big.out"))).toBe(false);
    expect(fs.existsSync(path.join(pad, "big.patch"))).toBe(false);
    // Control: the same reads under the default cap succeed, so the injected cap is what refused.
    expect(read(dir, { action: "show", rev: "HEAD", path: "big.txt", outputPath: path.join(pad, "big2.out") }).ok).toBe(true);
    expect(read(dir, { ...DIFF, outputPath: path.join(pad, "big2.patch") }).ok).toBe(true);
  });

  it("AC12 diff refuses secret_path for a changed tracked or untracked non-ignored env file and writes nothing", () => {
    const pad = scratchpad();
    const tracked = makeRepo({ ".env": "ENVMARK=base" + NL });
    fs.writeFileSync(path.join(tracked.dir, ".env"), "ENVMARK=changed" + NL);
    const untracked = dirtyRepo();
    fs.mkdirSync(path.join(untracked.dir, "sub"));
    fs.writeFileSync(path.join(untracked.dir, "sub", ".env.local"), "ENVMARK=local" + NL);
    const repos = [[tracked.dir, [".env"]], [untracked.dir, ["sub/.env.local"]]];
    const outcomes = repos.map(([dir, expected], i) => {
      const index = indexBytes(dir);
      const objects = looseObjects(dir);
      const temps = diffTemps();
      const out = path.join(pad, `secret-${i}.patch`);
      const res = read(dir, { ...DIFF, outputPath: out });
      return {
        ok: res.ok,
        reason: res.reason,
        paths: res.paths,
        messageNamesEach: expected.every((p) => String(res.message ?? "").includes(p)),
        leaksContent: JSON.stringify(res).includes("ENVMARK="),
        file: fs.existsSync(out),
        indexSame: indexBytes(dir).equals(index),
        objectsSame: JSON.stringify(looseObjects(dir)) === JSON.stringify(objects),
        tempsSame: JSON.stringify(diffTemps()) === JSON.stringify(temps),
      };
    });
    // Asserted once, after the loop: both repos ran and each refused with nothing written or changed.
    expect(outcomes).toHaveLength(2);
    expect(outcomes).toEqual(repos.map(([, expected]) => ({ ok: false, reason: "secret_path", paths: expected, messageNamesEach: true, leaksContent: false, file: false, indexSame: true, objectsSame: true, tempsSame: true })));
  });

  it("AC12 an ignored env file does not refuse and is not in the patch", () => {
    const { dir } = dirtyRepo({ ".gitignore": "ignored.txt" + NL + ".env" + NL });
    fs.writeFileSync(path.join(dir, ".env"), "ENVMARK=ignored" + NL);
    const out = path.join(scratchpad(), "ignored-env.patch");
    const res = read(dir, { ...DIFF, outputPath: out });
    expect(res.ok).toBe(true);
    expect(res.files.map((f) => f.path)).not.toContain(".env");
    expect(fs.readFileSync(out, "utf8")).not.toContain("ENVMARK=ignored");
  });

  it("AC12 the --raw re-check in the temporary index refuses secret_path when the name-only listing misses the path", async () => {
    const { execFileSync: realExec } = await vi.importActual("node:child_process");
    const { dir } = makeRepo({ ".env": "ENVMARK=base" + NL });
    fs.writeFileSync(path.join(dir, ".env"), "ENVMARK=changed" + NL);
    const index = indexBytes(dir);
    const objects = looseObjects(dir);
    const temps = diffTemps();
    const out = path.join(scratchpad(), "raw-recheck.patch");
    // Hide the secret path from the pre-staging listings only (name-only diff and ls-files), so the
    // temporary-index --raw re-check is the only check that can see it.
    execFileSync.mockImplementation((bin, argv, opts) => {
      const res = realExec(bin, argv, opts);
      if (!argv.includes("--name-only") && !argv.includes("ls-files")) return res;
      const text = Buffer.isBuffer(res) ? res.toString("utf8") : String(res);
      const kept = text.split("\0").filter((p) => p !== ".env").join("\0");
      return Buffer.isBuffer(res) ? Buffer.from(kept, "utf8") : kept;
    });
    let res;
    try {
      res = read(dir, { ...DIFF, outputPath: out });
    } finally {
      execFileSync.mockImplementation(realExec);
    }
    expect(res).toMatchObject({ ok: false, reason: "secret_path" });
    expect(res.paths).toContain(".env");
    expect(JSON.stringify(res)).not.toContain("ENVMARK=");
    const argvs = execFileSync.mock.calls.map(([, argv]) => argv);
    // The refusal came from the --raw listing: it ran, and the patch call (--binary) never did.
    expect(argvs.some((a) => a.includes("--raw"))).toBe(true);
    expect(argvs.some((a) => a.includes("--binary"))).toBe(false);
    expect(fs.existsSync(out)).toBe(false);
    expect(indexBytes(dir).equals(index)).toBe(true);
    expect(looseObjects(dir)).toEqual(objects);
    expect(diffTemps()).toEqual(temps);
  });

  it("AC13 no content is returned inline: the marker is in the written file and not in the result", () => {
    const marker = `INLINE-CONTENT-MARKER-${crypto.randomUUID()}`;
    const { dir } = makeRepo({ "m.txt": marker + NL });
    fs.writeFileSync(path.join(dir, "m.txt"), `${marker} changed` + NL);
    fs.writeFileSync(path.join(dir, "n.txt"), `${marker} new` + NL);
    const pad = scratchpad();
    const diffOut = path.join(pad, "m.patch");
    const showOut = path.join(pad, "m.out");
    const diff = read(dir, { ...DIFF, outputPath: diffOut });
    const show = read(dir, { action: "show", rev: "HEAD", path: "m.txt", outputPath: showOut });
    expect(diff.ok).toBe(true);
    expect(show.ok).toBe(true);
    expect(fs.readFileSync(diffOut, "utf8")).toContain(marker);
    expect(fs.readFileSync(showOut, "utf8")).toContain(marker);
    expect(JSON.stringify(diff)).not.toContain(marker);
    expect(JSON.stringify(show)).not.toContain(marker);
    expect(Object.keys(diff).sort()).toEqual(["action", "base", "bytes", "files", "ok", "outputPath", "sha256"]);
    expect(Object.keys(show).sort()).toEqual(["action", "blob", "bytes", "ok", "outputPath", "path", "rev", "sha256"]);
  });
});
