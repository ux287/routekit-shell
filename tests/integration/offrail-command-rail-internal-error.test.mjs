/**
 * backlog.fix.offrail-run-refusal-hides-internal-errors: guardrailsRunCommand relays the reason, message
 * and entries of a CommandScopeError or OffRailGitReadError only. Any other throw from runScopedCommand
 * becomes run_failed naming the class and code, never the thrown message. Sessions are opened by the real
 * rks_guardrails_off in a temp git repository (fixtures, whose git calls carry a timeout); every spawn of
 * the command itself is injected, so this file starts no subprocess of its own.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { guardrailsRunCommand } from "../../packages/mcp-rks/src/server/guardrails-audit.mjs";
import { resolveScratchpadOutput, OffRailGitReadError } from "../../packages/mcp-rks/src/shared/offrail-git-read.mjs";
import { CommandScopeError } from "../../packages/mcp-rks/src/shared/offrail-command-scope.mjs";
import {
  TEST_TIMEOUT, AC1_TEST_FILES, OK_SCRIPT,
  isolateEnv, cleanupFixtures, makeProject, openSession, ownerLease, recordingSpawn, commandsSection, caught,
} from "./offrail-command-rail.fixtures.mjs";

let restoreEnv = null;
beforeEach(() => {
  restoreEnv = isolateEnv();
});
afterEach(() => {
  restoreEnv?.();
  restoreEnv = null;
  cleanupFixtures();
});

const PRINT = { id: "print", argv: ["node", OK_SCRIPT] };

const run = (dir, commandId, deps = {}, extra = {}) => guardrailsRunCommand(dir, { commandId, token: "fixture-token", ...extra }, { checkLease: ownerLease, ...deps });

async function opened(project = {}) {
  const dir = makeProject(project);
  const res = await openSession(dir);
  if (!res.ok) throw new Error(`fixture session did not open: ${res.reason}: ${res.message}`);
  return dir;
}

/** An injected spawn that records the run's private HOME, then throws the given value. */
function throwingSpawn(thrown, homes = []) {
  return (bin, args, opts) => {
    homes.push(opts.env.HOME);
    throw thrown;
  };
}

describe("rks_offrail_run relays its own refusals", () => {
  it("AC1 relays a CommandScopeError's reason, message and entries for missing frozen test files", async () => {
    const dir = await opened();
    const { spawn, calls } = recordingSpawn();
    const res = run(dir, "vitest", { spawn });
    expect(res).toEqual({
      ok: false,
      reason: "test_file_missing",
      message: "A frozen test file failed the run-time check; nothing was run.",
      commandId: "vitest",
      entries: AC1_TEST_FILES.map((p) => ({ entry: p, reason: "does not exist" })),
    });
    expect(calls).toHaveLength(0);
  }, TEST_TIMEOUT);

  it("AC2 relays an OffRailGitReadError's reason and message for an outputPath outside the OS temp dir", async () => {
    const dir = await opened({ extraBody: commandsSection([PRINT]) });
    const outside = path.join(path.parse(os.tmpdir()).root, "out.txt");
    const direct = caught(() => resolveScratchpadOutput(outside, dir));
    expect([direct instanceof OffRailGitReadError, direct?.reason]).toEqual([true, "invalid_output_path"]);
    const { spawn, calls } = recordingSpawn();
    const res = run(dir, "print", { spawn }, { outputPath: outside });
    expect(res).toEqual({ ok: false, reason: "invalid_output_path", message: direct.message, commandId: "print" });
    expect(calls).toHaveLength(0);
  }, TEST_TIMEOUT);
});

describe("rks_offrail_run withholds internal errors", () => {
  it("AC3 reports a plain Error with code EACCES as run_failed naming Error (EACCES) and none of its message", async () => {
    const dir = await opened({ extraBody: commandsSection([PRINT]) });
    const marker = path.join(os.tmpdir(), "rks-internal-error-marker", "private.file");
    const thrown = Object.assign(new Error(`EACCES: permission denied, open '${marker}'`), { code: "EACCES" });
    const homes = [];
    const res = run(dir, "print", { spawn: throwingSpawn(thrown, homes) });
    expect(res).toMatchObject({ ok: false, reason: "run_failed", commandId: "print" });
    expect(Object.keys(res).sort()).toEqual(["commandId", "message", "ok", "reason"]);
    expect(res.message.includes("Error (EACCES)")).toBe(true);
    const text = JSON.stringify(res);
    expect([text.includes(marker), text.includes("permission denied"), text.includes("rks-internal-error-marker")]).toEqual([false, false, false]);
    expect(homes).toHaveLength(1);
    expect(fs.existsSync(homes[0])).toBe(false);
  }, TEST_TIMEOUT);

  it("AC4 reports a thrown string and a badly named error class as unknown with no code", async () => {
    const dir = await opened({ extraBody: commandsSection([PRINT]) });
    class Bad_Name extends Error {}
    const fromString = run(dir, "print", { spawn: throwingSpawn("internal-string-marker at /srv/private/path") });
    const fromBadName = run(dir, "print", { spawn: throwingSpawn(new Bad_Name("bad-name-marker at /srv/private/path")) });
    const stringText = JSON.stringify(fromString);
    const badNameText = JSON.stringify(fromBadName);
    expect([fromString.reason, fromBadName.reason]).toEqual(["run_failed", "run_failed"]);
    expect([fromString.message.includes("internal error: unknown."), fromBadName.message.includes("internal error: unknown.")]).toEqual([true, true]);
    expect([/\([A-Z][A-Z0-9_]*\)/.test(fromString.message), /\([A-Z][A-Z0-9_]*\)/.test(fromBadName.message)]).toEqual([false, false]);
    expect([stringText.includes("internal-string-marker"), stringText.includes("/srv/private/path"), stringText.includes("String")]).toEqual([false, false, false]);
    expect([badNameText.includes("bad-name-marker"), badNameText.includes("/srv/private/path"), badNameText.includes("Bad_Name")]).toEqual([false, false, false]);
  }, TEST_TIMEOUT);

  it("AC5 reports an error carrying its own reason but neither rail class as run_failed", async () => {
    const dir = await opened({ extraBody: commandsSection([PRINT]) });
    const thrown = Object.assign(new Error("reason-carrier-marker"), {
      reason: "test_file_missing",
      entries: [{ entry: "tests/unit/x.test.mjs", reason: "does not exist" }],
    });
    expect([thrown instanceof CommandScopeError, thrown instanceof OffRailGitReadError]).toEqual([false, false]);
    const res = run(dir, "print", { spawn: throwingSpawn(thrown) });
    expect(res).toMatchObject({ ok: false, reason: "run_failed", commandId: "print" });
    expect(Object.hasOwn(res, "entries")).toBe(false);
    expect(JSON.stringify(res).includes("reason-carrier-marker")).toBe(false);
  }, TEST_TIMEOUT);
});
