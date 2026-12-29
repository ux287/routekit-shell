/**
 * backlog.fix.test-run-large-output-reported-as-timeout: a chatty test run is not killed and called
 * a timeout, and a stopped run is reported under its real cause.
 *
 * spawnSync passes through to the real one unless a test overrides a single call. Every real spawn is
 * bounded: runProjectTests forwards `timeout` to spawnSync's timeout option.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "child_process";
import { makeTempDir } from "../helpers/tmp.mjs";
import { runProjectTests } from "../../packages/mcp-rks/src/exec/command-runner.mjs";

vi.mock("child_process", async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, spawnSync: vi.fn(actual.spawnSync) };
});

const SPAWN_TIMEOUT = 15_000;
const TWO_MB = 2 * 1024 * 1024;
const MIN_LIMIT = 64 * 1024 * 1024;
const TAIL = "END_OF_RUN";
const NAMES_OUTPUT_LIMIT = /output.?limit/i;
const PYTEST_OUT = [
  "=========================== short test summary info ============================",
  "PASSED tests/test_a.py::test_ok",
  "===== 1 passed in 0.01s =====",
].join("\n");

const roots = [];
let errSpy;

/** A temp project whose declared testCommand is the given one. */
function project(testCommand) {
  const root = makeTempDir("output-limit");
  roots.push(root);
  fs.mkdirSync(path.join(root, ".rks"), { recursive: true });
  fs.writeFileSync(path.join(root, ".rks", "project.json"), JSON.stringify({ testCommand }));
  return root;
}

/** A temp project whose test command is a real node script with this source. */
function nodeProject(source) {
  const root = project({ cmd: process.execPath, args: ["emit.cjs"] });
  fs.writeFileSync(path.join(root, "emit.cjs"), source);
  return root;
}

/** Prints 2 MB and a tail marker, then exits with `code` once stdout has drained. */
const printsTwoMb = (code) =>
  `process.exitCode = ${code}; process.stdout.write("x".repeat(${TWO_MB}) + "\\n${TAIL}\\n");`;

const run = (root, timeout = SPAWN_TIMEOUT) =>
  runProjectTests(root, { timeout, collectTestResults: { reportDir: path.join(root, "out") } });

const spawnError = (code) => Object.assign(new Error(`spawnSync pytest ${code}`), { code });

beforeEach(() => {
  spawnSync.mockClear();
  errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  errSpy.mockRestore();
  for (const r of roots.splice(0)) fs.rmSync(r, { recursive: true, force: true });
});

describe("runProjectTests: large output", () => {
  it("a command that prints 2 MB and exits 0 passes with exit code 0 and its full output", () => {
    const r = run(nodeProject(printsTwoMb(0)));
    expect(r.summary).toBe("all tests passed");
    expect(r.passed).toBe(true);
    expect(r.exitCode).toBe(0);
    expect(r.output.length).toBeGreaterThan(TWO_MB);
    expect(r.output.trimEnd().endsWith(TAIL)).toBe(true);
  });

  it("a command that prints 2 MB and exits 1 fails with exit code 1 and its full output", () => {
    const r = run(nodeProject(printsTwoMb(1)));
    expect(r.summary).toBe("tests failed");
    expect(r.passed).toBe(false);
    expect(r.exitCode).toBe(1);
    expect(r.output.length).toBeGreaterThan(TWO_MB);
    expect(r.output.trimEnd().endsWith(TAIL)).toBe(true);
  });

  it("the test spawn sets an output limit of at least 64 MB", () => {
    const r = run(nodeProject("process.exitCode = 0;"));
    expect(r.passed).toBe(true);
    expect(spawnSync.mock.calls[0][2].maxBuffer).toBeGreaterThanOrEqual(MIN_LIMIT);
  });
});

describe("runProjectTests: the cause of a stopped run", () => {
  it("a command that outlives its timeout is reported as timeout with unavailable results", () => {
    const r = run(nodeProject("setTimeout(() => {}, 60000);"), 500);
    expect(r.passed).toBe(false);
    expect(r.summary).toBe("timeout");
    expect(r.testResults).toMatchObject({ available: false, reason: "timeout" });
  });

  it("ETIMEDOUT without a signal is still a timeout", () => {
    const root = project({ cmd: "pytest", args: ["-q"] });
    spawnSync.mockReturnValueOnce({ status: 143, signal: null, stdout: PYTEST_OUT, stderr: "", error: spawnError("ETIMEDOUT") });
    const r = run(root);
    expect(r.passed).toBe(false);
    expect(r.summary).toBe("timeout");
    expect(r.testResults).toMatchObject({ available: false, reason: "timeout" });
  });

  it("a run stopped by the output limit is not passed and names the output limit, not a timeout", async () => {
    const { spawnSync: realSpawnSync } = await vi.importActual("child_process");
    const root = nodeProject(printsTwoMb(0));
    // The real overflow, reached cheaply: the same spawn with a 1 KB limit.
    let observed;
    spawnSync.mockImplementationOnce((cmd, args, opts) => {
      observed = realSpawnSync(cmd, args, { ...opts, maxBuffer: 1024 });
      return observed;
    });
    const r = run(root);
    expect(observed.error.code).toBe("ENOBUFS");
    expect(r.passed).toBe(false);
    expect(r.summary).toMatch(NAMES_OUTPUT_LIMIT);
    expect(r.testResults.available).toBe(false);
    expect(r.testResults.reason).toMatch(NAMES_OUTPUT_LIMIT);
    expect(`${r.summary} ${r.testResults.reason} ${r.output}`).not.toMatch(/time.?out|timed out/i);
  });

  it("an output-limit stop whose child still exits 0 is not passed and its results are unavailable", () => {
    const root = project({ cmd: "pytest", args: ["-q"] });
    spawnSync.mockReturnValueOnce({ status: 0, signal: null, stdout: PYTEST_OUT, stderr: "", error: spawnError("ENOBUFS") });
    const r = run(root);
    expect(r.passed).toBe(false);
    expect(r.summary).toMatch(NAMES_OUTPUT_LIMIT);
    expect(r.testResults.available).toBe(false);
    expect(r.testResults.reason).toMatch(NAMES_OUTPUT_LIMIT);
  });

  it("SIGTERM with no spawn error is not passed, its results are unavailable and the output limit is not blamed", () => {
    const root = project({ cmd: "pytest", args: ["-q"] });
    spawnSync.mockReturnValueOnce({ status: null, signal: "SIGTERM", stdout: PYTEST_OUT, stderr: "" });
    const r = run(root);
    expect(r.passed).toBe(false);
    expect(r.testResults.available).toBe(false);
    expect(`${r.summary} ${r.testResults.reason}`).not.toMatch(NAMES_OUTPUT_LIMIT);
  });
});
