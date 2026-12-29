/**
 * backlog.fix.gitignore-cursor-hook-capture-log
 *
 * The Cursor hook payload-capture spike log (.cursor/hook-capture.jsonl) is local data and
 * must never be committed or published. The rule is an exact path: .cursor/mcp.json and
 * .cursor/rules/ stay trackable. Ignore semantics are checked through git itself
 * (check-ignore --no-index, so tracked status does not mask the rule), and the raw exit
 * status is asserted (0 ignored, 1 not ignored) so exit 128 never reads as "not ignored".
 */
import { describe, it, expect } from "vitest";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const GIT_TIMEOUT = 15_000;

function checkIgnoreStatus(relPath, spawnFn = spawnSync) {
  const r = spawnFn("git", ["check-ignore", "--no-index", "-q", relPath], {
    cwd: ROOT,
    timeout: GIT_TIMEOUT,
    encoding: "utf-8",
  });
  if (r.error) throw new Error(`git check-ignore failed for ${relPath}: ${r.error.message}`);
  if (r.status === null && r.signal) throw new Error(`git check-ignore for ${relPath} was terminated by signal ${r.signal}`);
  return r.status;
}

function activeRules() {
  return readFileSync(path.join(ROOT, ".gitignore"), "utf-8")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith("#"));
}

describe("gitignore — Cursor hook-capture log", () => {
  it("contains the exact-path rule /.cursor/hook-capture.jsonl", () => {
    expect(activeRules()).toContain("/.cursor/hook-capture.jsonl");
  });

  it("ignores .cursor/hook-capture.jsonl", () => {
    expect(checkIgnoreStatus(".cursor/hook-capture.jsonl")).toBe(0);
  });

  it("does not ignore .cursor/mcp.json", () => {
    expect(checkIgnoreStatus(".cursor/mcp.json")).toBe(1);
  });

  it("does not ignore .cursor/rules/rks-shell-dispatcher.mdc", () => {
    expect(checkIgnoreStatus(".cursor/rules/rks-shell-dispatcher.mdc")).toBe(1);
  });

  it("has no bare .cursor directory rule", () => {
    const bare = new Set([".cursor", ".cursor/", "/.cursor", "/.cursor/", ".cursor/*", "/.cursor/*", ".cursor/**", "/.cursor/**"]);
    expect(activeRules().filter((r) => bare.has(r))).toEqual([]);
  });
});

describe("checkIgnoreStatus spawn failure detail", () => {
  it("throws with the relPath and spawn error message when the spawn result carries an error", () => {
    const spawnFn = () => ({ status: null, signal: null, error: new Error("spawn git ENOENT") });
    expect(() => checkIgnoreStatus(".cursor/hook-capture.jsonl", spawnFn)).toThrow(".cursor/hook-capture.jsonl");
    expect(() => checkIgnoreStatus(".cursor/hook-capture.jsonl", spawnFn)).toThrow("spawn git ENOENT");
  });

  it("throws with the relPath and terminating signal when the spawn result has a signal and no status", () => {
    const spawnFn = () => ({ status: null, signal: "SIGTERM" });
    expect(() => checkIgnoreStatus(".cursor/mcp.json", spawnFn)).toThrow(".cursor/mcp.json");
    expect(() => checkIgnoreStatus(".cursor/mcp.json", spawnFn)).toThrow("SIGTERM");
  });

  it("returns exit status 0 and 1 unchanged when the spawn result has no error and no signal", () => {
    expect(checkIgnoreStatus(".cursor/hook-capture.jsonl", () => ({ status: 0, signal: null }))).toBe(0);
    expect(checkIgnoreStatus(".cursor/mcp.json", () => ({ status: 1, signal: null }))).toBe(1);
  });
});
