/**
 * backlog.feat.offrail-git-read-rail: rks_offrail_git_read against real git repositories (1 of 3:
 * diff and show results, the real index, ownership, the open-session check and the output path).
 * Integration tier: real git and real temp directories. Every fixture git call has an explicit
 * timeout; the module's own git calls carry GIT_TIMEOUT_MS. execFileSync is wrapped around the real
 * implementation so each test sees exactly which git calls the module made. Shared fixtures live in
 * offrail-git-read-rail.fixtures.mjs.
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
import { offRailGitRead } from "../../packages/mcp-rks/src/shared/offrail-git-read.mjs";
import { guardrailsGitRead } from "../../packages/mcp-rks/src/server/guardrails-audit.mjs";
import {
  NL, BIN, git, tmp, scratchpad, makeRepo, dirtyRepo, session, owner, read, SHOW, DIFF,
  diffTemps, indexBytes, looseObjects, sha256, removeMade, removeFixtureHome,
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
  it("AC1 diff patch covers staged, unstaged, deleted, binary and untracked changes, excludes ignored files, and applies to base", () => {
    const { dir, base } = dirtyRepo();
    const out = path.join(scratchpad(), "work.patch");
    const res = read(dir, { ...DIFF, outputPath: out });
    expect(res).toMatchObject({ ok: true, action: "diff", outputPath: out, base });
    const patch = fs.readFileSync(out, "utf8");
    const changed = ["a.txt", "b.txt", "del.txt", "bin.dat", "new.txt"];
    expect(changed.filter((p) => !patch.includes(`diff --git a/${p} b/${p}`))).toEqual([]);
    expect(patch).toContain("GIT binary patch");
    expect(patch).not.toContain("ignored.txt");
    const clean = tmp("ogr-clean-");
    git(clean, "clone", "-q", dir, ".");
    git(clean, "checkout", "-q", base);
    git(clean, "apply", "--check", out);
  });

  it("AC1 diff files carry status and before/after blob ids and sha256/bytes match the written patch", () => {
    const { dir } = dirtyRepo();
    const out = path.join(scratchpad(), "work.patch");
    const res = read(dir, { ...DIFF, outputPath: out });
    expect(res.ok).toBe(true);
    const byPath = Object.fromEntries(res.files.map((f) => [f.path, f]));
    expect(Object.keys(byPath).sort()).toEqual(["a.txt", "b.txt", "bin.dat", "del.txt", "new.txt"]);
    expect(Object.fromEntries(res.files.map((f) => [f.path, f.status]))).toEqual({ "a.txt": "M", "b.txt": "M", "bin.dat": "M", "del.txt": "D", "new.txt": "A" });
    const atHead = ["a.txt", "b.txt", "bin.dat", "del.txt"];
    const inTree = ["a.txt", "b.txt", "bin.dat", "new.txt"];
    expect(atHead.map((p) => byPath[p].beforeBlob)).toEqual(atHead.map((p) => git(dir, "rev-parse", `HEAD:${p}`).trim()));
    expect(byPath["new.txt"].beforeBlob).toBeNull();
    expect(inTree.map((p) => byPath[p].afterBlob)).toEqual(inTree.map((p) => git(dir, "hash-object", p).trim()));
    expect(byPath["del.txt"].afterBlob).toBeNull();
    const bytes = fs.readFileSync(out);
    expect(res.bytes).toBe(bytes.length);
    expect(res.sha256).toBe(sha256(bytes));
  });

  it("AC2 diff success leaves the real index and loose objects unchanged and removes its temporary directory", () => {
    const { dir } = dirtyRepo();
    const index = indexBytes(dir);
    const objects = looseObjects(dir);
    const temps = diffTemps();
    expect(read(dir, { ...DIFF, outputPath: path.join(scratchpad(), "work.patch") }).ok).toBe(true);
    expect(indexBytes(dir).equals(index)).toBe(true);
    expect(looseObjects(dir)).toEqual(objects);
    expect(diffTemps()).toEqual(temps);
  });

  it("AC2 diff refusal after temp setup leaves the real index and loose objects unchanged and removes its temporary directory", () => {
    const { dir } = dirtyRepo();
    const out = path.join(scratchpad(), "exists.patch");
    fs.writeFileSync(out, "keep" + NL);
    const index = indexBytes(dir);
    const objects = looseObjects(dir);
    const temps = diffTemps();
    expect(read(dir, { ...DIFF, outputPath: out })).toMatchObject({ ok: false, reason: "output_exists" });
    // The refusal came after the temporary index existed: temp-index calls were made.
    expect(execFileSync.mock.calls.some(([, , opts]) => Boolean(opts?.env?.GIT_INDEX_FILE))).toBe(true);
    expect(fs.readFileSync(out, "utf8")).toBe("keep" + NL);
    expect(indexBytes(dir).equals(index)).toBe(true);
    expect(looseObjects(dir)).toEqual(objects);
    expect(diffTemps()).toEqual(temps);
  });

  it("AC3 show writes exact text and binary bytes with resolved rev and blob", () => {
    const { dir, base } = makeRepo();
    const pad = scratchpad();
    const results = [];
    for (const [p, expected] of [["a.txt", Buffer.from("a base" + NL)], ["bin.dat", BIN]]) {
      const out = path.join(pad, `${p}.out`);
      const res = read(dir, { action: "show", rev: "HEAD", path: p, outputPath: out });
      const written = fs.existsSync(out) ? fs.readFileSync(out) : Buffer.alloc(0);
      results.push({ p, out, res, written, expected, blob: git(dir, "rev-parse", `HEAD:${p}`).trim() });
    }
    // Asserted once, after the loop: both reads ran (iteration count) and each matched.
    expect(results).toHaveLength(2);
    expect(results.map(({ res }) => ({ ok: res.ok, action: res.action, rev: res.rev, path: res.path, outputPath: res.outputPath, blob: res.blob }))).toEqual(
      results.map(({ p, out, blob }) => ({ ok: true, action: "show", rev: base, path: p, outputPath: out, blob })),
    );
    expect(results.map(({ written, expected }) => written.equals(expected))).toEqual([true, true]);
    expect(results.map(({ res }) => [res.bytes, res.sha256])).toEqual(results.map(({ written }) => [written.length, sha256(written)]));
  });

  it("AC4 non-owners are refused not_off_rail_owner with no git spawn and no file", () => {
    const { dir } = dirtyRepo();
    const pad = scratchpad();
    const cases = [
      [null, owner],
      ["tok", () => ({ status: "not_held" })],
      ["tok", () => ({ status: "held", holderKey: "story:x", store: "disk", offRail: false })],
      ["tok", () => { throw new Error("lease store unreadable"); }],
    ];
    const outcomes = [];
    cases.forEach(([token, checkLease], i) => {
      for (const input of [DIFF, SHOW]) {
        const out = path.join(pad, `owner-${i}-${input.action}.out`);
        const res = offRailGitRead(dir, { ...input, outputPath: out }, { token, leaseRoot: dir }, { getActiveSession: session, checkLease });
        outcomes.push({ label: `case ${i} ${input.action}`, ok: res.ok, reason: res.reason, file: fs.existsSync(out) });
      }
    });
    // Asserted once, after the loop: 4 cases x 2 actions ran and every one refused without a file.
    expect(outcomes).toHaveLength(8);
    expect(outcomes).toEqual(outcomes.map(({ label }) => ({ label, ok: false, reason: "not_off_rail_owner", file: false })));
    expect(execFileSync).not.toHaveBeenCalled();
  });

  it("AC4 no open off-rail session refuses no_active_offrail_session before the lease is checked", () => {
    const { dir } = dirtyRepo();
    const pad = scratchpad();
    const checkLease = vi.fn(owner);
    const variants = [{ getActiveSession: () => null }, {}, { getActiveSession: () => { throw new Error("log unreadable"); } }];
    const outcomes = [];
    variants.forEach((variant, i) => {
      for (const input of [DIFF, SHOW]) {
        const out = path.join(pad, `nosession-${i}-${input.action}.out`);
        const res = offRailGitRead(dir, { ...input, outputPath: out }, { token: "tok-owner", leaseRoot: dir }, { checkLease, ...variant });
        outcomes.push({ label: `variant ${i} ${input.action}`, ok: res.ok, reason: res.reason, file: fs.existsSync(out) });
      }
    });
    // Asserted once, after the loop: 3 variants x 2 actions ran and every one refused without a file.
    expect(outcomes).toHaveLength(6);
    expect(outcomes).toEqual(outcomes.map(({ label }) => ({ label, ok: false, reason: "no_active_offrail_session", file: false })));
    expect(checkLease).not.toHaveBeenCalled();
    expect(execFileSync).not.toHaveBeenCalled();
  });

  it("guardrailsGitRead refuses no_active_offrail_session without an open session in the log and reads with one", () => {
    const { dir } = dirtyRepo();
    const pad = scratchpad();
    const checkLease = vi.fn(owner);
    const noneOut = path.join(pad, "none.out");
    const none = guardrailsGitRead(dir, { ...SHOW, outputPath: noneOut, token: "tok-owner", leaseRoot: dir }, { checkLease });
    expect(none).toMatchObject({ ok: false, reason: "no_active_offrail_session" });
    expect(checkLease).not.toHaveBeenCalled();
    expect(fs.existsSync(noneOut)).toBe(false);
    fs.mkdirSync(path.join(dir, ".rks"), { recursive: true });
    fs.writeFileSync(path.join(dir, ".rks", "guardrails-off-sessions.jsonl"), JSON.stringify({ sessionId: "ogr-1", startedAt: new Date().toISOString() }) + NL);
    const res = guardrailsGitRead(dir, { ...SHOW, outputPath: path.join(pad, "open.out"), token: "tok-owner", leaseRoot: dir }, { checkLease });
    expect(res).toMatchObject({ ok: true, action: "show" });
    expect(checkLease).toHaveBeenCalledWith({ projectRoot: dir, token: "tok-owner" });
  });

  it("AC5 outputPath outside a temp scratchpad or inside the project refuses invalid_output_path", () => {
    const { dir } = dirtyRepo();
    fs.mkdirSync(path.join(dir, "scratchpad"));
    fs.mkdirSync(path.join(dir, "inner"));
    const linkBase = tmp("ogr-link-");
    fs.symlinkSync(path.join(dir, "inner"), path.join(linkBase, "scratchpad"));
    const root = path.parse(os.tmpdir()).root;
    const cases = [
      ["relative", "scratchpad/out.patch", null],
      ["missing parent", path.join(scratchpad(), "missing", "out.patch"), null],
      ["outside the temp dir", path.join(root, "rks-ogr-never.patch"), path.join(root, "rks-ogr-never.patch")],
      ["inside the project", path.join(dir, "scratchpad", "out.patch"), path.join(dir, "scratchpad", "out.patch")],
      ["symlinked scratchpad into the project", path.join(linkBase, "scratchpad", "out.patch"), path.join(dir, "inner", "out.patch")],
    ];
    // The no-segment case is meaningful only when the OS temp dir itself has no scratchpad segment.
    if (!fs.realpathSync(os.tmpdir()).split(path.sep).includes("scratchpad")) {
      const plain = tmp("ogr-plain-");
      cases.push(["no scratchpad segment", path.join(plain, "out.patch"), path.join(plain, "out.patch")]);
    }
    const outcomes = [];
    for (const [label, outputPath, realTarget] of cases) {
      for (const input of [DIFF, SHOW]) {
        const res = read(dir, { ...input, outputPath });
        outcomes.push({ label: `${label} ${input.action}`, ok: res.ok, reason: res.reason, file: realTarget ? fs.existsSync(realTarget) : false });
      }
    }
    // Asserted once, after the loop: 5 or 6 cases (the no-segment case is conditional) x 2 actions ran.
    expect([5, 6]).toContain(cases.length);
    expect(outcomes).toHaveLength(cases.length * 2);
    expect(outcomes).toEqual(outcomes.map(({ label }) => ({ label, ok: false, reason: "invalid_output_path", file: false })));
  });

  it("AC5 existing file or symlink refuses output_exists untouched and a new file is mode 0600", () => {
    const { dir } = makeRepo();
    const pad = scratchpad();
    const existing = path.join(pad, "existing.out");
    fs.writeFileSync(existing, "keep" + NL);
    const target = path.join(tmp("ogr-target-"), "target.txt");
    fs.writeFileSync(target, "target" + NL);
    const link = path.join(pad, "link.out");
    fs.symlinkSync(target, link);
    const outcomes = [];
    for (const input of [DIFF, SHOW]) {
      for (const out of [existing, link]) {
        const res = read(dir, { ...input, outputPath: out });
        outcomes.push({ label: `${input.action} ${path.basename(out)}`, ok: res.ok, reason: res.reason });
      }
    }
    // Asserted once, after the loop: 2 actions x 2 existing paths ran and every one refused.
    expect(outcomes).toHaveLength(4);
    expect(outcomes).toEqual(outcomes.map(({ label }) => ({ label, ok: false, reason: "output_exists" })));
    expect(fs.readFileSync(existing, "utf8")).toBe("keep" + NL);
    expect(fs.readlinkSync(link)).toBe(target);
    expect(fs.readFileSync(target, "utf8")).toBe("target" + NL);
    const fresh = path.join(pad, "fresh.out");
    expect(read(dir, { ...SHOW, outputPath: fresh }).ok).toBe(true);
    expect(fs.statSync(fresh).mode & 0o777).toBe(0o600);
  });

});
