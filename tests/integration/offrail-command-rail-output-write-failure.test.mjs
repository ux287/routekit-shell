/**
 * backlog.fix.offrail-run-keeps-result-when-output-write-fails: when the outputPath file cannot be
 * written after the command ran, runScopedCommand (and rks_offrail_run through guardrailsRunCommand)
 * returns the run result with ok false and outputWriteError, and a message built from what the run
 * observed. Only an OffRailGitReadError's reason and message are relayed in outputWriteError; any other
 * throw is reported by class name and code only. Command spawns are injected; fixture git calls carry a
 * timeout (offrail-command-rail.fixtures.mjs).
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { runScopedCommand } from "../../packages/mcp-rks/src/shared/offrail-command-scope.mjs";
import { guardrailsRunCommand } from "../../packages/mcp-rks/src/server/guardrails-audit.mjs";
import {
  TEST_TIMEOUT, DECLARED, OK_SCRIPT,
  isolateEnv, cleanupFixtures, makePlainRoot, makeProject, openSession, ownerLease, commandsSection, scratchOut, recordingSpawn,
} from "./offrail-command-rail.fixtures.mjs";

let root;
let restoreEnv = null;
beforeEach(() => {
  restoreEnv = isolateEnv();
  root = makePlainRoot();
});
afterEach(() => {
  restoreEnv?.();
  restoreEnv = null;
  cleanupFixtures();
});

const sha256 = (bytes) => crypto.createHash("sha256").update(bytes).digest("hex");
const printing = (stdout) => recordingSpawn(() => ({ status: 0, signal: null, stdout: Buffer.from(stdout), stderr: Buffer.alloc(0) }));
const OUTPUT_KEYS = ["outputPath", "outputBytes", "outputSha256"];

function existingOut() {
  const out = scratchOut("existing.txt");
  fs.writeFileSync(out, "keep\n");
  return out;
}

/**
 * Run DECLARED with writeNew made to throw `thrown`: once the injected spawn has run, path.dirname throws
 * it for the output file, which writeNew's first line passes to it outside any try. The spy is restored
 * on every path.
 */
function runWithWriteThrow(thrown, name) {
  const out = scratchOut(name);
  let armed = false;
  const realDirname = path.dirname;
  const spy = vi.spyOn(path, "dirname").mockImplementation((p) => {
    if (armed && typeof p === "string" && p.endsWith(name)) throw thrown;
    return realDirname.call(path, p);
  });
  const { spawn, calls } = recordingSpawn(() => {
    armed = true;
    return { status: 0, signal: null, stdout: Buffer.from("printed\n") };
  });
  try {
    return { res: runScopedCommand(root, DECLARED, { spawn, outputPath: out }), calls, out };
  } finally {
    spy.mockRestore();
  }
}

describe("rks_offrail_run output write failure", () => {
  it("AC1 an existing outputPath file returns the run result with output_write_failed and leaves the file unchanged", () => {
    const out = existingOut();
    const { spawn, calls } = printing("printed\n");
    const res = runScopedCommand(root, DECLARED, { spawn, outputPath: out });
    expect(calls).toHaveLength(1);
    expect(res).toMatchObject({ ok: false, reason: "output_write_failed", exitCode: 0, commandId: "print" });
    expect(res.outputWriteError?.reason).toBe("output_exists");
    expect(res.outputWriteError?.message.endsWith("already exists; nothing was overwritten.")).toBe(true);
    expect(res.runs).toHaveLength(1);
    expect(res.stdout.text).toBe("printed\n");
    expect([res.message.includes("The command ran"), res.message.includes("exit code 0")]).toEqual([true, true]);
    expect(OUTPUT_KEYS.filter((k) => Object.hasOwn(res, k))).toEqual([]);
    expect(fs.readFileSync(out, "utf8")).toBe("keep\n");
  });

  it("AC2 guardrailsRunCommand returns the run result and not a refusal when the output file exists", async () => {
    const dir = makeProject({ extraBody: commandsSection([{ id: "print", argv: ["node", OK_SCRIPT] }]) });
    const opened = await openSession(dir);
    expect(opened.ok).toBe(true);
    const out = existingOut();
    const { spawn, calls } = printing("printed\n");
    const res = guardrailsRunCommand(dir, { commandId: "print", token: "fixture-token", outputPath: out }, { checkLease: ownerLease, spawn });
    expect(calls).toHaveLength(1);
    expect(res).toMatchObject({ ok: false, reason: "output_write_failed", commandId: "print", exitCode: 0 });
    expect(res.outputWriteError?.reason).toBe("output_exists");
    expect(res.runs).toHaveLength(1);
    expect(res.stdout.text).toBe("printed\n");
    expect(res.message.includes("The command ran")).toBe(true);
    expect(fs.readFileSync(out, "utf8")).toBe("keep\n");
  }, TEST_TIMEOUT);

  it("AC3 a spawn_failed run keeps its reason and message and adds outputWriteError", () => {
    const out = existingOut();
    const spawn = () => ({ status: null, signal: null, error: Object.assign(new Error("spawnSync EACCES"), { code: "EACCES" }), stdout: Buffer.from("partial\n"), stderr: Buffer.alloc(0) });
    const res = runScopedCommand(root, DECLARED, { spawn, outputPath: out });
    expect(res).toMatchObject({ ok: false, reason: "spawn_failed", error: "EACCES" });
    expect(res.outputWriteError?.reason).toBe("output_exists");
    expect([res.message.includes("spawn_failed: spawn error EACCES"), res.message.includes("The command was attempted and failed (spawn error EACCES) after 0 of 1 partition(s) started"), res.message.includes("The command ran")]).toEqual([true, true, false]);
    expect(res.stdout.text).toBe("partial\n");
    expect(fs.readFileSync(out, "utf8")).toBe("keep\n");
  });

  it("AC4 a written output file keeps outputPath, outputBytes and outputSha256 with no outputWriteError", () => {
    const out = scratchOut();
    const { spawn } = printing("written\n");
    const res = runScopedCommand(root, DECLARED, { spawn, outputPath: out });
    const bytes = fs.readFileSync(res.outputPath);
    expect(res.ok).toBe(true);
    expect(bytes.toString("utf8")).toBe("written\n");
    expect({ outputBytes: res.outputBytes, outputSha256: res.outputSha256 }).toEqual({ outputBytes: bytes.length, outputSha256: sha256(bytes) });
    expect(Object.hasOwn(res, "outputWriteError")).toBe(false);
  });

  it("AC6 a non-rail error thrown by the output write is reported by class and code only", () => {
    const thrown = Object.assign(new TypeError("EIO: i/o error, close '/srv/private/non-rail-detail-marker'"), { code: "EIO", reason: "output_exists" });
    const fromError = runWithWriteThrow(thrown, "non-rail-error.txt");
    const fromString = runWithWriteThrow("string-marker at /srv/private/path", "non-rail-string.txt");
    expect([fromError.calls.length, fromString.calls.length]).toEqual([1, 1]);
    expect(fromError.res).toMatchObject({ ok: false, reason: "output_write_failed", exitCode: 0 });
    expect(fromError.res.outputWriteError).toEqual({ reason: "write_failed", message: "The output file could not be written because of an internal error: TypeError (EIO). Nothing in this field comes from the error's message." });
    expect(fromString.res.outputWriteError).toEqual({ reason: "write_failed", message: "The output file could not be written because of an internal error: unknown. Nothing in this field comes from the error's message." });
    const errorText = JSON.stringify(fromError.res);
    const stringText = JSON.stringify(fromString.res);
    expect([errorText.includes("non-rail-detail-marker"), errorText.includes("i/o error"), errorText.includes("output_exists")]).toEqual([false, false, false]);
    expect([stringText.includes("string-marker"), stringText.includes("/srv/private/path")]).toEqual([false, false]);
    expect(fromError.res.message.includes("The command ran (exit code 0), but its output file was not written (write_failed)")).toBe(true);
    expect([fs.existsSync(fromError.out), fs.existsSync(fromString.out)]).toEqual([false, false]);
  });
});
