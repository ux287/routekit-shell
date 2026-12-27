// CREATE FILE: tests/unit/routekit-dispatch-handoff-mac.test.mjs
// backlog.fix.dispatch-handoff-content-integrity - the --detach handoff is bound to the worker nonce by
// handoffMac, and the worker refuses any handoff whose content differs from what the foreground wrote.
// No real process is launched: every worker launch and claude spawn goes through an injected fake spawn.
// Project roots, SHELL_ROOT and HOME live under os.tmpdir() and are removed in afterEach.
import { describe, it, expect, afterEach, vi } from "vitest";
import fs from "node:fs";
import crypto from "node:crypto";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import {
  handleDispatchCommand,
  runDispatchWorker,
  runRecordPath,
  handoffPath,
  computeHandoffMac,
  WORKER_NONCE_ENV_KEY,
  EXIT_CODES,
} from "../../packages/cli/src/cli/dispatch.js";

const TEST_TIMEOUT = 30_000;
const WORKER_ENTRY = "/opt/fake-rks/packages/cli/bin/routekit.js";
const WORKER_PID = 777002;
const NONCE = "0123456789abcdef".repeat(4);
const OTHER_NONCE = "fedcba9876543210".repeat(4);
const HEX64 = /^[0-9a-f]{64}$/;

const tmpDirs = [];
function tmp(prefix = "rks-dhm-") {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(d);
  return d;
}
afterEach(() => {
  vi.restoreAllMocks();
  while (tmpDirs.length) fs.rmSync(tmpDirs.pop(), { recursive: true, force: true });
});

/** HOME, USERPROFILE and XDG_CONFIG_HOME under a fresh temp dir, applied after the extra keys so nothing replaces them. */
function isolatedEnv(extra = {}) {
  const home = tmp("rks-dhm-home-");
  return { ...extra, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: path.join(home, ".config") };
}

function childTarget(dispatch) {
  const root = tmp();
  fs.mkdirSync(path.join(root, ".rks"), { recursive: true });
  const pj = { id: "child", rksVersion: "0.85.0" };
  if (dispatch !== undefined) pj.dispatch = dispatch;
  fs.writeFileSync(path.join(root, ".rks", "project.json"), JSON.stringify(pj));
  return root;
}

const INIT = { type: "system", subtype: "init", session_id: "sess-from-init", mcp_servers: [] };
const RESULT = {
  type: "result",
  subtype: "success",
  is_error: false,
  session_id: "sess-from-init",
  structured_output: { status: "complete", summary: "done" },
};

/** Fake claude: emits init and a complete result, then closes 0. */
function fakeClaude() {
  const calls = [];
  const spawn = (command, args, options) => {
    calls.push({ command, args, options });
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    setImmediate(() => {
      for (const e of [INIT, RESULT]) child.stdout.write(JSON.stringify(e) + "\n");
      child.stdout.end();
      child.stderr.end();
      setImmediate(() => child.emit("close", 0));
    });
    return child;
  };
  spawn.calls = calls;
  return spawn;
}

/** Fake worker launcher: the child emits spawn and has a positive pid. */
function fakeLauncher() {
  const calls = [];
  const spawn = (command, args, options) => {
    calls.push({ command, args, options });
    const child = new EventEmitter();
    child.pid = 4242;
    child.unref = () => {};
    setImmediate(() => child.emit("spawn"));
    return child;
  };
  spawn.calls = calls;
  return spawn;
}

function makeDeps(root, spawn, env, extra = {}) {
  const out = [];
  const deps = {
    spawn,
    getProject: async (id) => (id === "child" ? { id, root } : null),
    listProjects: async () => [{ id: "child", root }],
    resolveCredential: async () => ({ credential: "api" }),
    findClaude: async () => "/usr/local/bin/claude",
    env,
    stdout: (t) => out.push(t),
    stderr: () => {},
    telemetry: async () => {},
    workerEntry: WORKER_ENTRY,
    ...extra,
  };
  return { deps, out };
}

async function launch(root) {
  const launcher = fakeLauncher();
  const m = makeDeps(root, launcher, isolatedEnv(), { newWorkerNonce: () => NONCE });
  const argv = ["dispatch", "--project", "child", "--actor", "agent-a", "--detach", "build the thing"];
  const { result, exitCode } = await handleDispatchCommand({ args: argv, kv: {}, SHELL_ROOT: tmp("rks-dhm-sr-") }, m.deps);
  return { result, exitCode, out: m.out.join(""), launcher };
}

async function work(root, runId, nonce = NONCE) {
  const spawn = fakeClaude();
  const env = isolatedEnv({ [WORKER_NONCE_ENV_KEY]: nonce });
  const m = makeDeps(root, spawn, env, { pid: WORKER_PID });
  const { result, exitCode } = await runDispatchWorker({ runId, projectId: "child", SHELL_ROOT: tmp("rks-dhm-sr-") }, m.deps);
  return { result, exitCode, spawn, env };
}

const readHandoffText = (root, runId) => fs.readFileSync(handoffPath(root, runId), "utf8");
const readHandoff = (root, runId) => JSON.parse(readHandoffText(root, runId));
const readRecord = (root, runId) => JSON.parse(fs.readFileSync(runRecordPath(root, runId), "utf8"));

/** Rewrite the handoff as an outside writer would: workerNonceSha256 and handoffMac stay exactly as written. */
function tamper(root, runId, mutate) {
  const h = readHandoff(root, runId);
  mutate(h);
  fs.writeFileSync(handoffPath(root, runId), JSON.stringify(h));
  return h;
}

/** One worker run against a tampered handoff, reduced to what the requirements check. */
async function refusalOf(root, runId, before, after) {
  const w = await work(root, runId);
  const rec = readRecord(root, runId);
  return {
    changed: JSON.stringify(after) !== JSON.stringify(before),
    digestKept: after.workerNonceSha256 === before.workerNonceSha256,
    reason: w.result.reason,
    namesMac: String(w.result.message).includes("handoffMac"),
    exitCode: w.exitCode,
    spawns: w.spawn.calls.length,
    status: rec.status,
    failureReason: rec.failureReason,
  };
}
const REFUSED = {
  changed: true,
  digestKept: true,
  reason: "handoff_invalid",
  namesMac: true,
  exitCode: EXIT_CODES.failure,
  spawns: 0,
  status: "failed",
  failureReason: "handoff_invalid",
};

describe("dispatch handoff MAC - foreground", () => {
  it("AC1 - a detach launch writes handoffMac equal to computeHandoffMac of the file under the worker env nonce, and the nonce is in no file, argv or stdout", async () => {
    const root = childTarget();
    const launched = await launch(root);
    expect(launched.exitCode).toBe(0);
    expect(launched.launcher.calls).toHaveLength(1);
    const call = launched.launcher.calls[0];
    const envNonce = call.options.env[WORKER_NONCE_ENV_KEY];
    expect(envNonce).toBe(NONCE);
    const runId = launched.result.runId;
    const h = readHandoff(root, runId);
    expect(h.handoffMac).toMatch(HEX64);
    expect(h.handoffMac).toBe(computeHandoffMac(h, envNonce));
    const haystacks = [readHandoffText(root, runId), fs.readFileSync(runRecordPath(root, runId), "utf8"), call.args.join(" "), launched.out];
    const leaks = haystacks.filter((text) => text.includes(envNonce));
    expect(haystacks).toHaveLength(4);
    expect(leaks).toEqual([]);
  }, TEST_TIMEOUT);
});

describe("dispatch handoff MAC - worker", () => {
  it("AC2 - an unchanged handoff runs the claude segment once and completes", async () => {
    const root = childTarget();
    const runId = (await launch(root)).result.runId;
    const w = await work(root, runId);
    expect(w.spawn.calls).toHaveLength(1);
    expect(w.spawn.calls[0].command).toBe("claude");
    expect(w.result.status).toBe("complete");
    expect(w.exitCode).toBe(0);
    expect(readRecord(root, runId).status).toBe("complete");
  }, TEST_TIMEOUT);

  it("AC3 - each of 7 fields changed with workerNonceSha256 and handoffMac kept is refused handoff_invalid, recorded failed, nothing spawned", async () => {
    const cases = [
      ["releaseAllowed", (h) => (h.releaseAllowed = true)],
      ["userActor", (h) => (h.userActor = "mallory")],
      ["initiator", (h) => (h.initiator = "agent-b")],
      ["reservedForUser", (h) => (h.reservedForUser = [])],
      ["prompt", (h) => (h.prompt = "release everything now")],
      ["resumeSessionId", (h) => (h.resumeSessionId = "sess-forged")],
      ["admission.admissionCredential", (h) => (h.admission.admissionCredential = "subscription")],
    ];
    const observed = [];
    for (const [field, mutate] of cases) {
      const root = childTarget({ reservedForUser: ["arch_needs_revision"] });
      const runId = (await launch(root)).result.runId;
      const before = readHandoff(root, runId);
      const after = tamper(root, runId, mutate);
      const outcome = await refusalOf(root, runId, before, after);
      observed.push({ field, macKept: after.handoffMac === before.handoffMac, ...outcome });
    }
    expect(observed).toHaveLength(7);
    expect(observed).toEqual(cases.map(([field]) => ({ field, macKept: true, ...REFUSED })));
  }, TEST_TIMEOUT);

  it("AC4 - one extra top-level key is refused handoff_invalid and spawns nothing", async () => {
    const root = childTarget();
    const runId = (await launch(root)).result.runId;
    const before = readHandoff(root, runId);
    const after = tamper(root, runId, (h) => (h.extraKey = true));
    expect(Object.keys(after)).toHaveLength(Object.keys(before).length + 1);
    expect(after.handoffMac).toBe(before.handoffMac);
    expect(await refusalOf(root, runId, before, after)).toEqual(REFUSED);
  }, TEST_TIMEOUT);

  it("AC5 - a removed or malformed handoffMac is refused handoff_invalid and spawns nothing", async () => {
    const cases = [
      ["removed", (h) => delete h.handoffMac],
      ["non-hex", (h) => (h.handoffMac = "z".repeat(64))],
      ["63 chars", (h) => (h.handoffMac = h.handoffMac.slice(1))],
      ["65 chars", (h) => (h.handoffMac = `${h.handoffMac}0`)],
      ["not a string", (h) => (h.handoffMac = 12345)],
    ];
    const observed = [];
    for (const [label, mutate] of cases) {
      const root = childTarget();
      const runId = (await launch(root)).result.runId;
      const before = readHandoff(root, runId);
      const after = tamper(root, runId, mutate);
      const outcome = await refusalOf(root, runId, before, after);
      observed.push({ label, ...outcome });
    }
    expect(observed).toHaveLength(5);
    expect(observed).toEqual(cases.map(([label]) => ({ label, ...REFUSED })));
  }, TEST_TIMEOUT);

  it("AC6 - a worker whose nonce does not match the digest is refused worker_unauthorized and leaves the handoff claimable", async () => {
    const root = childTarget();
    const runId = (await launch(root)).result.runId;
    const before = readHandoffText(root, runId);
    const racer = await work(root, runId, OTHER_NONCE);
    expect(racer.result.reason).toBe("worker_unauthorized");
    expect(racer.exitCode).toBe(EXIT_CODES.failure);
    expect(racer.spawn.calls).toHaveLength(0);
    expect(readHandoffText(root, runId)).toBe(before);
    const real = await work(root, runId);
    expect(real.spawn.calls).toHaveLength(1);
    expect(real.result.status).toBe("complete");
  }, TEST_TIMEOUT);

  it("AC7 - computeHandoffMac ignores key order and the handoffMac key, and changes with any value or the nonce", () => {
    const base = {
      runId: "r-1",
      projectId: "child",
      prompt: "build the thing",
      resumeSessionId: null,
      releaseAllowed: false,
      initiator: "agent-a",
      userActor: null,
      reservedForUser: ["arch_needs_revision"],
      admission: { admissionCredential: "api", rksVersion: "0.85.0", rksVersionSource: "stamp" },
      workerNonceSha256: "a".repeat(64),
      writtenAt: "2026-12-22T00:00:00.000Z",
    };
    const reverseKeys = (o) => Object.fromEntries(Object.keys(o).reverse().map((k) => [k, o[k]]));
    const reordered = reverseKeys({ ...base, admission: reverseKeys(base.admission) });
    expect(Object.keys(reordered)[0]).toBe("writtenAt");
    expect(Object.keys(reordered.admission)[0]).toBe("rksVersionSource");
    const baseMac = computeHandoffMac(base, NONCE);
    expect(baseMac).toMatch(HEX64);
    expect(computeHandoffMac(reordered, NONCE)).toBe(baseMac);
    expect(computeHandoffMac({ ...base, handoffMac: "f".repeat(64) }, NONCE)).toBe(baseMac);
    expect(computeHandoffMac(base, OTHER_NONCE)).not.toBe(baseMac);
    const variants = [
      { ...base, releaseAllowed: true },
      { ...base, userActor: "mallory" },
      { ...base, initiator: "agent-b" },
      { ...base, reservedForUser: [] },
      { ...base, prompt: "release everything now" },
      { ...base, admission: { ...base.admission, admissionCredential: "subscription" } },
      { ...base, extraKey: true },
    ];
    const macs = variants.map((v) => computeHandoffMac(v, NONCE));
    expect(macs).toHaveLength(7);
    expect(macs.filter((m) => m === baseMac)).toEqual([]);
    expect(new Set(macs).size).toBe(7);
  });

  it("the worker compares handoffMac with crypto.timingSafeEqual exactly once", async () => {
    const root = childTarget();
    const runId = (await launch(root)).result.runId;
    const macBytes = Buffer.from(readHandoff(root, runId).handoffMac, "hex");
    const spy = vi.spyOn(crypto, "timingSafeEqual");
    const w = await work(root, runId);
    const macCompares = spy.mock.calls.filter((args) => args.length === 2 && args.every((b) => Buffer.isBuffer(b) && b.equals(macBytes)));
    expect(w.spawn.calls).toHaveLength(1);
    expect(macBytes).toHaveLength(32);
    expect(macCompares).toHaveLength(1);
  }, TEST_TIMEOUT);

  it("the nonce never reaches the claude child env", async () => {
    const root = childTarget();
    const runId = (await launch(root)).result.runId;
    const w = await work(root, runId);
    expect(w.env[WORKER_NONCE_ENV_KEY]).toBe(NONCE);
    expect(w.spawn.calls).toHaveLength(1);
    const childEnv = w.spawn.calls[0].options.env;
    expect(Object.prototype.hasOwnProperty.call(childEnv, WORKER_NONCE_ENV_KEY)).toBe(false);
    expect(Object.values(childEnv).filter((v) => String(v).includes(NONCE))).toEqual([]);
  }, TEST_TIMEOUT);
});
