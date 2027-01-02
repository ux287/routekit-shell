/**
 * backlog.fix.offrail-run-masks-joined-partition-output: runScopedCommand masks the joined raw capture of
 * every vitest partition once, so a secret-shaped value whose bytes span two partitions is masked. Called
 * directly with an injected spawn in a plain temp root (no git, nothing spawned). The value is assembled at
 * run time and every leak assertion is a boolean, so no failure message prints it.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { runScopedCommand } from "../../packages/mcp-rks/src/shared/offrail-command-scope.mjs";
import { partitionByConfigAllTiers } from "../../packages/mcp-rks/src/exec/command-runner.mjs";
import { isolateEnv, cleanupFixtures, makePlainRoot, scratchOut, recordingSpawn } from "./offrail-command-rail.fixtures.mjs";

const FILES = Object.freeze(["tests/unit/a.test.mjs", "tests/integration/b.test.mjs"]);
const ALNUM = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
const RUN_KEYS = Object.freeze(["argv", "error", "exitCode", "signal", "tier", "timedOut"]);
/** Cut inside the prefix: neither piece is secret-shaped on its own, only the joined value is. */
const SPLIT = 2;

let root;
let restoreEnv = null;
beforeEach(() => {
  restoreEnv = isolateEnv();
  root = makePlainRoot();
  for (const f of FILES) {
    fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true });
    fs.writeFileSync(path.join(root, f), "");
  }
});
afterEach(() => {
  restoreEnv?.();
  restoreEnv = null;
  cleanupFixtures();
});

function runtimeValue() {
  const body = Array.from(crypto.randomBytes(36), (b) => ALNUM[b % ALNUM.length]).join("");
  return { value: ["ghp", "_", body].join(""), body };
}

/** [whole value present, any 12-character piece of its body present]. */
function leaks(text, value, body) {
  const pieces = Array.from({ length: body.length - 11 }, (_, i) => body.slice(i, i + 12));
  return [text.includes(value), pieces.some((p) => text.includes(p))];
}

/** An injected spawn answering partition i with streams[i]. */
function partitionSpawn(streams) {
  return recordingSpawn((i) => ({
    status: 0,
    signal: null,
    stdout: Buffer.from(streams[i]?.stdout ?? ""),
    stderr: Buffer.from(streams[i]?.stderr ?? ""),
  }));
}

const vitestEntry = () => ({ id: "vitest", source: "testFiles", testFiles: [...FILES] });

describe("rks_offrail_run joined-partition masking", () => {
  it("masks a value whose bytes span two partitions stdout, inline and in the outputPath file", () => {
    expect(partitionByConfigAllTiers(root, [...FILES]).filter((p) => p.paths.length > 0)).toHaveLength(2);
    const { value, body } = runtimeValue();
    const { spawn, calls } = partitionSpawn([
      { stdout: `first partition\n${value.slice(0, SPLIT)}` },
      { stdout: `${value.slice(SPLIT)}\nsecond partition\n` },
    ]);
    const res = runScopedCommand(root, vitestEntry(), { spawn, outputPath: scratchOut() });
    expect(calls).toHaveLength(2);
    expect(res.runs).toHaveLength(2);
    expect(leaks(res.stdout.text, value, body)).toEqual([false, false]);
    expect(leaks(fs.readFileSync(res.outputPath, "utf8"), value, body)).toEqual([false, false]);
  });

  it("masks a value whose bytes span two partitions stderr, inline and in the outputPath file", () => {
    const { value, body } = runtimeValue();
    const { spawn, calls } = partitionSpawn([
      { stderr: `first partition\n${value.slice(0, SPLIT)}` },
      { stderr: `${value.slice(SPLIT)}\nsecond partition\n` },
    ]);
    const res = runScopedCommand(root, vitestEntry(), { spawn, outputPath: scratchOut() });
    expect(calls).toHaveLength(2);
    expect(leaks(res.stderr.text, value, body)).toEqual([false, false]);
    expect(leaks(fs.readFileSync(res.outputPath, "utf8"), value, body)).toEqual([false, false]);
  });

  it("still masks a value wholly inside one partition and keeps plain output in partition order", () => {
    const { value, body } = runtimeValue();
    const { spawn, calls } = partitionSpawn([
      // " end" keeps a non-line-break character after the value: the GH_TOKEN rule continues a token body
      // across a line break followed by alphanumerics, so a bare newline here would let the joined mask
      // swallow the next partition's leading word (over-masking, not a leak).
      { stdout: `alpha out\n${value} end\n`, stderr: "alpha err\n" },
      { stdout: "beta out\n", stderr: `beta err\n${value}\n` },
    ]);
    const res = runScopedCommand(root, vitestEntry(), { spawn });
    expect(calls).toHaveLength(2);
    expect(leaks(res.stdout.text, value, body)).toEqual([false, false]);
    expect(leaks(res.stderr.text, value, body)).toEqual([false, false]);
    expect(res.stdout.text.startsWith("alpha out\n")).toBe(true);
    expect(res.stdout.text.endsWith("beta out\n")).toBe(true);
    expect(res.stdout.text.endsWith(" end\nbeta out\n")).toBe(true);
    expect(res.stderr.text.startsWith("alpha err\nbeta err\n")).toBe(true);
  });

  it("no runs entry and no other result key carries a raw capture", () => {
    const { value, body } = runtimeValue();
    const { spawn } = partitionSpawn([
      { stdout: `one\n${value.slice(0, SPLIT)}`, stderr: `one\n${value.slice(0, SPLIT)}` },
      { stdout: `${value.slice(SPLIT)}\ntwo\n`, stderr: `${value.slice(SPLIT)}\ntwo\n` },
    ]);
    const res = runScopedCommand(root, vitestEntry(), { spawn, outputPath: scratchOut() });
    expect(res.runs.map((r) => Object.keys(r).sort())).toEqual([[...RUN_KEYS], [...RUN_KEYS]]);
    expect(Object.keys(res).filter((k) => /raw/i.test(k))).toEqual([]);
    expect(leaks(JSON.stringify(res), value, body)).toEqual([false, false]);
  });
});
