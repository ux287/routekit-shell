/**
 * backlog.fix.offrail-git-read-show-path-strict: offRailShow's refusal order is pinned. Every refusal
 * here happens before any git call, and every node:child_process function that can start a program is
 * wrapped, so "no program ran" does not depend on the module using execFileSync. No git repository is
 * created and no developer config is read.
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
const made = [];

function tmp(prefix) {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  made.push(d);
  return d;
}

function scratchpad() {
  const d = path.join(tmp("ogro-out-"), "scratchpad");
  fs.mkdirSync(d);
  return d;
}

const spawned = () => SPAWNERS.filter((n) => cp[n].mock.calls.length > 0);
const session = () => ({ sessionId: "ogro-session", startedAt: new Date().toISOString() });
const owner = () => ({ status: "held", holderKey: "offrail:ogro", store: "disk", offRail: true });
const read = (root, input) =>
  offRailGitRead(root, input, { token: "tok-owner", leaseRoot: root }, { getActiveSession: session, checkLease: owner });

beforeEach(() => {
  SPAWNERS.forEach((n) => cp[n].mockClear());
});
afterEach(() => {
  for (const d of made.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

describe("offRailShow refusal order", () => {
  it("an invalid rev refuses invalid_rev before a C1 or dot-dot path is checked", () => {
    const root = tmp("ogro-root-");
    const out = path.join(scratchpad(), "rev.txt");
    expect(read(root, { action: "show", rev: "-bad", path: "a\u0085b.txt", outputPath: out })).toMatchObject({ ok: false, reason: "invalid_rev" });
    expect(read(root, { action: "show", rev: "HEAD..main", path: "../a\nb.txt", outputPath: out })).toMatchObject({ ok: false, reason: "invalid_rev" });
    expect(fs.existsSync(out)).toBe(false);
    expect(spawned()).toEqual([]);
  });

  it("a dot-dot segment with a newline refuses invalid_path from the dot-dot rule, not the control-character rule", () => {
    const root = tmp("ogro-root-");
    const out = path.join(scratchpad(), "dotdot.txt");
    const res = read(root, { action: "show", rev: "HEAD", path: "x/../a\nb.txt", outputPath: out });
    expect(res).toMatchObject({ ok: false, reason: "invalid_path" });
    expect(res.message).toContain("'..' segment");
    expect(res.message).not.toContain("control character");
    expect(fs.existsSync(out)).toBe(false);
    expect(spawned()).toEqual([]);
  });

  it("a bad path refuses before outputPath is checked: invalid_path or secret_path, never invalid_output_path", () => {
    const root = tmp("ogro-root-");
    const relOut = "relative-out.txt";
    const inProject = path.join(root, "scratchpad", "in-project.txt");
    const cases = [
      { path: "a\nb.txt", outputPath: relOut, reason: "invalid_path" },
      { path: ":a.txt", outputPath: relOut, reason: "invalid_path" },
      { path: "a\u0085b.txt", outputPath: inProject, reason: "invalid_path" },
      { path: ".Env.local", outputPath: relOut, reason: "secret_path" },
      { path: "config/.ENV", outputPath: inProject, reason: "secret_path" },
    ];
    const got = cases.map((c) => read(root, { action: "show", rev: "HEAD", path: c.path, outputPath: c.outputPath }).reason);
    expect(got).toEqual(cases.map((c) => c.reason));
    const control = [relOut, inProject].map((o) => read(root, { action: "show", rev: "HEAD", path: "a.txt", outputPath: o }).reason);
    expect(control).toEqual(["invalid_output_path", "invalid_output_path"]);
    expect(fs.existsSync(path.join(root, "scratchpad"))).toBe(false);
    expect(spawned()).toEqual([]);
  });
});
