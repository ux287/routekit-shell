/**
 * backlog.fix.governor-end-cancels-session-plan-worker: rks_governor_end stops the ending session's
 * own in-flight plan worker and records the run as ended by session end (unit tier).
 *
 * Worker stand-ins are real node processes spawned WITHOUT detached: they share this process's
 * session and process group, the topology backlog.fix.plan-worker-macos-no-new-session gives the
 * worker on macOS. Nothing in this file or in governor-end.mjs signals a process group (no
 * negative pid), so the tests are safe in that topology and model it. The stand-in worker spawns
 * one child (the claude stand-in, in the worker's group as after
 * backlog.fix.claude-cli-child-process-tree-reaping) and, like the real worker, ends that child
 * from its SIGTERM handler, so a SIGKILL-first terminator would leave the child running and fail
 * AC7. Every top-level spawn carries a timeout: option (SPAWN_TIMEOUT_MS) and a setTimeout kill guard
 * cleared on close; the stand-in script's own inner spawn sits inside a string literal, and that inner
 * child exits on its own after SPAWN_TIMEOUT_MS (a lifetime guard for an orphaned child).
 *
 * backlog.fix.governor-end-reaps-surviving-plan-descendants adds the describe "rks_governor_end reaps
 * plan-worker descendants that outlive the worker". Seam tests inject listProcessStarts (the start-time
 * reader) so their identity checks never depend on the host process table. The confirm bound
 * PLAN_WORKER_KILL_CONFIRM_MS (2_000, module-private in governor-end.mjs) is pinned below as 2000.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { TREE_TERMINATION_MAX_MS } from "../../packages/mcp-rks/src/llm/claude-cli/transport.mjs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { handleGovernorInit } from "../../packages/mcp-rks/src/tools/governor-init.mjs";
import { handleGovernorEnd } from "../../packages/mcp-rks/src/tools/governor-end.mjs";
import { getSession, setProjectRoot, resetToken, setToken } from "../../packages/mcp-rks/src/shared/governor-token.mjs";
import { sessionRefFromToken } from "../../packages/mcp-rks/src/shared/commit-provenance.mjs";
import { buildPendingPlanMarker, buildSessionEndedMarkerUpdate, isOwnedDoneResult, writeOwnedPendingPlanMarkerUpdate } from "../../packages/mcp-rks/src/server/plan-marker.mjs";
import { classifyMarkerFailure } from "../../packages/mcp-rks/src/server/failure-classification.mjs";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const PROJECT = "governor-end-plan-worker-fixture";
const SPAWN_TIMEOUT_MS = 15_000;
const RUN_ID = "run-A";
const POSIX = process.platform !== "win32";
let root;
let workers = [];
let childPids = [];

const markerPath = () => path.join(root, ".rks", "pending-plan.json");
const writeMarker = (m) => {
  fs.mkdirSync(path.dirname(markerPath()), { recursive: true });
  fs.writeFileSync(markerPath(), JSON.stringify(m, null, 2));
};
const readMarker = () => JSON.parse(fs.readFileSync(markerPath(), "utf8"));
const isAlive = (pid) => {
  try { process.kill(pid, 0); return true; } catch { return false; }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(pred, ms = 5_000) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (pred()) return true;
    await sleep(25);
  }
  return pred();
}

async function openSession() {
  const r = await handleGovernorInit({ projectId: PROJECT, flowType: "open" });
  expect(r.ok).toBe(true);
  return r.token;
}

const runMarker = (owner, pid, extra = {}) => ({
  ...buildPendingPlanMarker({
    planKey: `${PROJECT}:backlog.fix.example`,
    projectId: PROJECT,
    problemId: "backlog.fix.example",
    startedAt: Date.now(),
    pid,
    sessionRef: owner ? sessionRefFromToken(owner) : null,
    runId: RUN_ID,
  }),
  ...extra,
});

// A stand-in plan worker, spawned WITHOUT detached. It starts one child (the claude stand-in)
// and, when cooperative, ends that child from its SIGTERM handler and exits, as the real worker
// does through terminateActiveChildren. With ignoreTerm it ignores SIGTERM entirely.
// The SIGTERM handler is installed before the child pid file is written, so liveWorker()
// returns only once the handler is in place.
// With orphanChildOnTerm it exits on SIGTERM WITHOUT stopping its child, leaving the child orphaned.
function spawnWorker({ ignoreTerm = false, orphanChildOnTerm = false } = {}) {
  const childPidFile = path.join(root, `child-${workers.length}.pid`);
  const onTerm = ignoreTerm
    ? "process.on('SIGTERM', () => {});"
    : orphanChildOnTerm
      ? "process.on('SIGTERM', () => process.exit(0));"
      : "process.on('SIGTERM', () => { try { process.kill(c.pid, 'SIGTERM'); } catch {} c.on('exit', () => process.exit(0)); setTimeout(() => process.exit(0), 2000); });";
  const script = [
    "const { spawn } = require('node:child_process');",
    "const fs = require('node:fs');",
    `const c = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000); setTimeout(() => process.exit(0), ${SPAWN_TIMEOUT_MS})'], { stdio: 'ignore' });`,
    onTerm,
    "fs.writeFileSync(process.argv[1], String(c.pid));",
    "setInterval(() => {}, 1000);",
  ].join("\n");
  const proc = spawn(process.execPath, ["-e", script, childPidFile], { stdio: "ignore", timeout: SPAWN_TIMEOUT_MS });
  const exited = new Promise((resolve) => {
    const timer = setTimeout(() => {
      try { process.kill(proc.pid, "SIGKILL"); } catch { /* already gone */ }
      resolve({ timedOut: true });
    }, SPAWN_TIMEOUT_MS);
    proc.on("close", (code, signal) => { clearTimeout(timer); resolve({ code, signal }); });
  });
  workers.push(proc);
  return { proc, exited, childPidFile };
}

async function liveWorker(opts) {
  const w = spawnWorker(opts);
  expect(await waitFor(() => fs.existsSync(w.childPidFile) && fs.readFileSync(w.childPidFile, "utf8").length > 0)).toBe(true);
  w.childPid = Number(fs.readFileSync(w.childPidFile, "utf8"));
  childPids.push(w.childPid);
  return w;
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "rks-governor-end-plan-worker-"));
  setProjectRoot(root);
  try { resetToken(); setToken(null); } catch { /* fresh module */ }
});

afterEach(() => {
  for (const pid of [...childPids, ...workers.map((w) => w.pid)]) {
    try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ }
  }
  workers = [];
  childPids = [];
  try { resetToken(); setToken(null); } catch { /* ignore */ }
});

describe.skipIf(!POSIX)("rks_governor_end cancels the ending session's plan worker", () => {
  it("AC1 buildPendingPlanMarker round-trips the session reference and defaults it to null", async () => {
    const token = await openSession();
    const ref = sessionRefFromToken(token);
    const base = { planKey: "k", projectId: PROJECT, problemId: "p", startedAt: 1, pid: 4242 };
    const m = JSON.parse(JSON.stringify(buildPendingPlanMarker({ ...base, sessionRef: ref })));
    expect(m.sessionRef).toBe(ref);
    expect(m.sessionRef).not.toBe(token);
    expect(JSON.stringify(m)).not.toContain(token);
    expect(buildPendingPlanMarker(base).sessionRef).toBeNull();
  });

  it("AC2 ending the owning session terminates its live worker and records the run as session_ended", async () => {
    const token = await openSession();
    const w = await liveWorker();
    writeMarker(runMarker(token, w.proc.pid));
    const r = await handleGovernorEnd({ projectId: PROJECT }, token);
    expect(r).toMatchObject({ ok: true, ended: true });
    expect((await w.exited).timedOut).toBeUndefined();
    expect(readMarker()).toMatchObject({ done: true, ok: false, failureClass: "session_ended", pid: w.proc.pid });
    expect(r.planRun.signalsSent[0]).toBe("SIGTERM");
  });

  it("AC7 ending the owning session also terminates the worker's child process", async () => {
    const token = await openSession();
    const w = await liveWorker();
    expect(isAlive(w.childPid)).toBe(true);
    writeMarker(runMarker(token, w.proc.pid));
    await handleGovernorEnd({ projectId: PROJECT }, token);
    await w.exited;
    expect(await waitFor(() => !isAlive(w.childPid))).toBe(true);
  });

  it("AC8 governor-end.mjs signals no process group, uses no /proc and bounds its wait with TREE_TERMINATION_MAX_MS, and governance.mjs awaits it", () => {
    const src = fs.readFileSync(path.join(REPO, "packages/mcp-rks/src/tools/governor-end.mjs"), "utf8");
    const gov = fs.readFileSync(path.join(REPO, "packages/mcp-rks/src/server/handlers/governance.mjs"), "utf8");
    expect(src).toContain("TREE_TERMINATION_MAX_MS");
    expect(src).not.toContain("/proc");
    expect(src).not.toMatch(/kill\(\s*-/);
    expect(gov).toContain("await handleGovernorEnd(");
  });

  it("AC3 a run owned by a different session keeps its live worker and an unchanged marker", async () => {
    const ending = await openSession();
    const owner = await openSession();
    const w = await liveWorker();
    writeMarker(runMarker(owner, w.proc.pid));
    const before = fs.readFileSync(markerPath(), "utf8");
    const r = await handleGovernorEnd({ projectId: PROJECT }, ending);
    expect(r.ended).toBe(true);
    expect(r.planRun).toMatchObject({ owned: false });
    expect(isAlive(w.proc.pid)).toBe(true);
    expect(isAlive(w.childPid)).toBe(true);
    expect(fs.readFileSync(markerPath(), "utf8")).toBe(before);
  });

  it("AC4 the response reports owned, worker pid, found-alive and gone-after observations", async () => {
    const token = await openSession();
    const w = await liveWorker();
    writeMarker(runMarker(token, w.proc.pid));
    const r = await handleGovernorEnd({ projectId: PROJECT }, token);
    expect(r.planRun).toMatchObject({ owned: true, pid: w.proc.pid, foundAlive: true, goneAfter: true });
  });

  it("AC4 an owned not-done run whose worker is already dead is recorded session_ended with found-alive false", async () => {
    const token = await openSession();
    const w = await liveWorker();
    process.kill(w.proc.pid, "SIGKILL");
    await w.exited;
    writeMarker(runMarker(token, w.proc.pid));
    const r = await handleGovernorEnd({ projectId: PROJECT }, token);
    expect(r.planRun).toMatchObject({ owned: true, pid: w.proc.pid, foundAlive: false });
    expect(readMarker()).toMatchObject({ done: true, ok: false, failureClass: "session_ended", pid: w.proc.pid });
  });

  it("AC5 a session with no pending-plan marker returns today's fields plus an owned-false report", async () => {
    const token = await openSession();
    const before = { ...getSession(token) };
    const r = await handleGovernorEnd({ projectId: PROJECT }, token);
    expect(r).toMatchObject({ ok: true, ended: true, flowType: before.flowType, state: before.state });
    expect(r).toHaveProperty("lease");
    expect(r.planRun).toMatchObject({ owned: false });
    expect(fs.existsSync(markerPath())).toBe(false);
  });

  it("AC5 an owned run that is already done leaves the marker unchanged", async () => {
    const token = await openSession();
    const w = await liveWorker();
    writeMarker(runMarker(token, w.proc.pid, { done: true, ok: true, completedAt: Date.now() }));
    const before = fs.readFileSync(markerPath(), "utf8");
    const r = await handleGovernorEnd({ projectId: PROJECT }, token);
    expect(r.ended).toBe(true);
    expect(isAlive(w.proc.pid)).toBe(true);
    expect(fs.readFileSync(markerPath(), "utf8")).toBe(before);
  });

  it("end_blocked, project_mismatch and session_not_live never terminate a worker or modify the marker", async () => {
    const token = await openSession();
    const w = await liveWorker();
    writeMarker(runMarker(token, w.proc.pid));
    const before = fs.readFileSync(markerPath(), "utf8");

    getSession(token).guardrailsDisabled = true;
    expect(await handleGovernorEnd({ projectId: PROJECT }, token)).toMatchObject({ ok: false, reason: "end_blocked" });
    getSession(token).guardrailsDisabled = false;

    expect(await handleGovernorEnd({ projectId: "other-project" }, token)).toMatchObject({ ok: false, reason: "project_mismatch" });
    expect(fs.readFileSync(markerPath(), "utf8")).toBe(before);

    writeMarker(runMarker("no-such-token", w.proc.pid));
    const beforeStale = fs.readFileSync(markerPath(), "utf8");
    expect(await handleGovernorEnd({ projectId: PROJECT }, "no-such-token")).toMatchObject({ ok: true, ended: false, reason: "session_not_live" });
    expect(fs.readFileSync(markerPath(), "utf8")).toBe(beforeStale);

    expect(isAlive(w.proc.pid)).toBe(true);
    expect(isAlive(w.childPid)).toBe(true);
  });

  it("AC6 classifyMarkerFailure maps a session-ended marker to the session_ended class and its operator message", () => {
    const marker = runMarker(null, 4242, { done: true, ok: false, failureClass: "session_ended", resultRunId: RUN_ID });
    const c = classifyMarkerFailure(marker);
    expect(c.failureClass).toBe("session_ended");
    expect(c.message).toMatch(/session/i);
  });

  it("AC2 the session_ended record is written through the shared helper and carries the marker's run identity", async () => {
    const token = await openSession();
    const w = await liveWorker();
    writeMarker(runMarker(token, w.proc.pid));
    await handleGovernorEnd({ projectId: PROJECT }, token);
    const m = readMarker();
    expect(m).toMatchObject({ runId: RUN_ID, resultRunId: RUN_ID, failureClass: "session_ended" });
    expect(isOwnedDoneResult(m)).toBe(true);
  });

  it("AC8 sends SIGTERM to the worker pid first and SIGKILL only after waiting at least TREE_TERMINATION_MAX_MS", async () => {
    const token = await openSession();
    writeMarker(runMarker(token, 4242));
    const calls = [];
    let slept = 0;
    const killedPids = new Set();
    const r = await handleGovernorEnd({ projectId: PROJECT }, token, {
      killImpl: (pid, sig) => { calls.push([pid, sig, slept]); if (sig === "SIGKILL") killedPids.add(pid); },
      isAlive: (pid) => !killedPids.has(pid),
      sleep: async (ms) => { slept += ms; },
      listProcesses: () => " 4242     1\n 4250  4242\n",
      listProcessStarts: () => " 4242 Mon Dec  7 09:59:59 2026\n 4250 Mon Dec  7 10:00:00 2026\n",
    });
    expect(calls[0]).toEqual([4242, "SIGTERM", 0]);
    const firstKill = calls.find(([, sig]) => sig === "SIGKILL");
    expect(firstKill[2]).toBeGreaterThanOrEqual(TREE_TERMINATION_MAX_MS);
    expect(calls.filter(([pid]) => pid <= 0)).toEqual([]);
    expect(calls.filter(([, sig]) => sig === "SIGKILL").map(([pid]) => pid)).toEqual([4242, 4250]);
    expect(r.planRun).toMatchObject({ owned: true, pid: 4242, foundAlive: true, goneAfter: true, signalsSent: ["SIGTERM", "SIGKILL"] });
  });

  it("AC8 a worker that ignores SIGTERM is SIGKILLed after the wait together with the claude stand-in it started", async () => {
    const token = await openSession();
    const w = await liveWorker({ ignoreTerm: true });
    writeMarker(runMarker(token, w.proc.pid));
    const r = await handleGovernorEnd({ projectId: PROJECT }, token, { termWaitMs: 300 });
    await w.exited;
    expect(await waitFor(() => !isAlive(w.childPid))).toBe(true);
    expect(r.planRun).toMatchObject({ owned: true, foundAlive: true, goneAfter: true, signalsSent: ["SIGTERM", "SIGKILL"] });
  });
});

describe.skipIf(!POSIX)("rks_governor_end keeps a plan that succeeded during the termination wait", () => {
  it("a done ok:true record written by the worker during the wait is kept and reported as kept_success", async () => {
    const token = await openSession();
    writeMarker(runMarker(token, 4242));
    let finished = false;
    const calls = [];
    const r = await handleGovernorEnd({ projectId: PROJECT }, token, {
      killImpl: (pid, sig) => { calls.push([pid, sig]); },
      isAlive: () => !finished,
      // The worker's interrupted planner call returns success and writes its own done record.
      sleep: async () => {
        if (!finished) {
          writeOwnedPendingPlanMarkerUpdate(markerPath(), RUN_ID, { done: true, ok: true, completedAt: 1 });
          finished = true;
        }
      },
      listProcesses: () => " 4242     1\n",
    });
    const success = fs.readFileSync(markerPath(), "utf8");
    expect(readMarker()).toMatchObject({ done: true, ok: true, runId: RUN_ID, resultRunId: RUN_ID });
    expect(readMarker()).not.toHaveProperty("failureClass");
    expect(isOwnedDoneResult(readMarker())).toBe(true);
    expect(fs.readFileSync(markerPath(), "utf8")).toBe(success);
    expect(calls).toEqual([[4242, "SIGTERM"]]);
    expect(r).toMatchObject({ ok: true, ended: true });
    expect(r.planRun).toMatchObject({ owned: true, pid: 4242, foundAlive: true, goneAfter: true, markerUpdate: "kept_success", signalsSent: ["SIGTERM"] });
  });

  it("a done ok:false record written during the wait is replaced by session_ended", async () => {
    const token = await openSession();
    writeMarker(runMarker(token, 4242));
    let finished = false;
    const r = await handleGovernorEnd({ projectId: PROJECT }, token, {
      killImpl: () => {},
      isAlive: () => !finished,
      sleep: async () => {
        if (!finished) {
          writeOwnedPendingPlanMarkerUpdate(markerPath(), RUN_ID, { done: true, ok: false, error: "interrupted", completedAt: 1 });
          finished = true;
        }
      },
      listProcesses: () => " 4242     1\n",
    });
    expect(readMarker()).toMatchObject({ done: true, ok: false, failureClass: "session_ended", runId: RUN_ID, resultRunId: RUN_ID });
    expect(r.planRun).toMatchObject({ owned: true, markerUpdate: "written" });
  });
});

// ── backlog.fix.governor-end-reaps-surviving-plan-descendants ─────────────────────────────
const LSTART = "Mon Dec  7 10:00:00 2026";
const OTHER_LSTART = "Mon Dec  7 10:00:07 2026";
/** PLAN_WORKER_KILL_CONFIRM_MS in governor-end.mjs (module-private, not exported). */
const KILL_CONFIRM_MS = 2000;

/**
 * Fake process world for the seams. The worker 4242 dies after its SIGTERM unless workerOutlives
 * (then it dies after its SIGKILL). Every other pid is alive until it receives SIGKILL, and stays
 * alive after it when listed in staysAliveAfterKill. `calls` records [pid, sig, virtualSleepSoFar].
 */
function fakeWorld({ workerOutlives = false, staysAliveAfterKill = [], neverAlive = [] } = {}) {
  const calls = [];
  const state = { slept: 0 };
  const termed = new Set();
  const killed = new Set();
  return {
    calls,
    state,
    killImpl: (pid, sig) => {
      calls.push([pid, sig, state.slept]);
      if (sig === "SIGTERM") termed.add(pid);
      if (sig === "SIGKILL") killed.add(pid);
    },
    isAlive: (pid) => {
      if (neverAlive.includes(pid)) return false;
      if (pid === 4242) return workerOutlives ? !killed.has(pid) : !termed.has(pid);
      if (staysAliveAfterKill.includes(pid)) return true;
      return !killed.has(pid);
    },
    sleep: async (ms) => { state.slept += ms; },
  };
}

const sleptAfterKillOf = (world, pid) => {
  const k = world.calls.find(([p, sig]) => p === pid && sig === "SIGKILL");
  return world.state.slept - k[2];
};

describe.skipIf(!POSIX)("rks_governor_end reaps plan-worker descendants that outlive the worker", () => {
  it("a descendant still alive with its recorded start time is SIGKILLed after the worker exits within the wait and is not listed once it dies", async () => {
    const token = await openSession();
    writeMarker(runMarker(token, 4242));
    const world = fakeWorld();
    const r = await handleGovernorEnd({ projectId: PROJECT }, token, {
      killImpl: world.killImpl, isAlive: world.isAlive, sleep: world.sleep,
      listProcesses: () => " 4242     1\n 4250  4242\n",
      listProcessStarts: () => ` 4250 ${LSTART}\n`,
    });
    expect(world.calls.filter(([pid, sig]) => pid === 4250 && sig === "SIGKILL")).toHaveLength(1);
    expect(sleptAfterKillOf(world, 4250)).toBeLessThan(KILL_CONFIRM_MS);
    expect(r.planRun.descendants).toEqual({ recorded: 1, killed: 1, survivingAfter: [] });
    expect(r.planRun).toMatchObject({ goneAfter: true, signalsSent: ["SIGTERM"] });
    expect(readMarker().terminated).toBe(true);
  });

  it("a descendant whose start time changed receives no signal and is listed in survivingAfter", async () => {
    const token = await openSession();
    writeMarker(runMarker(token, 4242));
    const world = fakeWorld();
    let reads = 0;
    const r = await handleGovernorEnd({ projectId: PROJECT }, token, {
      killImpl: world.killImpl, isAlive: world.isAlive, sleep: world.sleep,
      listProcesses: () => " 4242     1\n 4250  4242\n",
      listProcessStarts: () => (reads++ === 0 ? ` 4250 ${LSTART}\n` : ` 4250 ${OTHER_LSTART}\n`),
    });
    expect(reads).toBe(2);
    expect(world.calls.filter(([pid]) => pid === 4250)).toEqual([]);
    expect(r.planRun.descendants.survivingAfter).toContain(4250);
    expect(r.planRun.descendants.killed).toBe(0);
  });

  it("a descendant whose start time cannot be read receives no signal and is listed in survivingAfter", async () => {
    for (const listProcessStarts of [
      () => { throw new Error("ps: lstart: keyword not found"); },
      () => " 4242 Mon Dec  7 09:59:59 2026\n 9999 Mon Dec  7 10:00:00 2026\n",
    ]) {
      const token = await openSession();
      writeMarker(runMarker(token, 4242));
      const world = fakeWorld();
      const r = await handleGovernorEnd({ projectId: PROJECT }, token, {
        killImpl: world.killImpl, isAlive: world.isAlive, sleep: world.sleep,
        listProcesses: () => " 4242     1\n 4250  4242\n",
        listProcessStarts,
      });
      expect(world.calls.filter(([pid]) => pid === 4250)).toEqual([]);
      expect(r.planRun.descendants.survivingAfter).toContain(4250);
      expect(readMarker().terminated).toBe(false);
    }
  });

  it("a worker that outlives the wait is SIGKILLed and only identity-confirmed descendants are SIGKILLed", async () => {
    const token = await openSession();
    writeMarker(runMarker(token, 4242));
    const world = fakeWorld({ workerOutlives: true });
    let reads = 0;
    const r = await handleGovernorEnd({ projectId: PROJECT }, token, {
      killImpl: world.killImpl, isAlive: world.isAlive, sleep: world.sleep,
      listProcesses: () => " 4242     1\n 4250  4242\n 4251  4242\n",
      listProcessStarts: () => (reads++ === 0
        ? ` 4250 ${LSTART}\n 4251 ${LSTART}\n`
        : ` 4250 ${LSTART}\n 4251 ${OTHER_LSTART}\n`),
    });
    const workerKill = world.calls.find(([pid, sig]) => pid === 4242 && sig === "SIGKILL");
    expect(workerKill[2]).toBeGreaterThanOrEqual(TREE_TERMINATION_MAX_MS);
    expect(world.calls.filter(([pid, sig]) => pid === 4250 && sig === "SIGKILL")).toHaveLength(1);
    expect(world.calls.filter(([pid]) => pid === 4251)).toEqual([]);
    expect(r.planRun).toMatchObject({ goneAfter: true, signalsSent: ["SIGTERM", "SIGKILL"] });
    expect(r.planRun.descendants).toEqual({ recorded: 2, killed: 1, survivingAfter: [4251] });
  });

  it("an untrusted worker pid sends no signal, reports goneAfter null and writes terminated null", async () => {
    const token = await openSession();
    writeMarker(runMarker(token, process.pid));
    const calls = [];
    const r = await handleGovernorEnd({ projectId: PROJECT }, token, {
      killImpl: (pid, sig) => { calls.push([pid, sig]); },
      isAlive: () => true,
      sleep: async () => {},
      listProcesses: () => ` ${process.pid}     1\n 4250  ${process.pid}\n`,
      listProcessStarts: () => ` 4250 ${LSTART}\n`,
    });
    expect(calls).toEqual([]);
    expect(r.planRun).toMatchObject({ owned: true, goneAfter: null, pidTrusted: false });
    const m = readMarker();
    expect(m).toHaveProperty("terminated");
    expect(m.terminated).toBeNull();
  });

  it("buildSessionEndedMarkerUpdate writes terminated null for goneAfter null and keeps true and false", () => {
    expect(buildSessionEndedMarkerUpdate({ goneAfter: null }).terminated).toBeNull();
    expect(buildSessionEndedMarkerUpdate({ goneAfter: true }).terminated).toBe(true);
    expect(buildSessionEndedMarkerUpdate({ goneAfter: false }).terminated).toBe(false);
  });

  it("the marker records terminated false when a recorded descendant stays alive through the confirm poll and true when it dies", async () => {
    for (const survives of [true, false]) {
      const token = await openSession();
      writeMarker(runMarker(token, 4242));
      const world = fakeWorld({ staysAliveAfterKill: survives ? [4250] : [] });
      await handleGovernorEnd({ projectId: PROJECT }, token, {
        killImpl: world.killImpl, isAlive: world.isAlive, sleep: world.sleep,
        listProcesses: () => " 4242     1\n 4250  4242\n",
        listProcessStarts: () => ` 4250 ${LSTART}\n`,
      });
      expect(world.calls.filter(([pid, sig]) => pid === 4250 && sig === "SIGKILL")).toHaveLength(1);
      if (survives) {
        expect(sleptAfterKillOf(world, 4250)).toBeGreaterThanOrEqual(KILL_CONFIRM_MS);
        expect(readMarker().terminated).toBe(false);
      } else {
        expect(readMarker().terminated).toBe(true);
      }
    }
  });

  it("no kill targets pid 0 or below or this process even when the process table lists them as descendants", async () => {
    for (const workerOutlives of [false, true]) {
      const token = await openSession();
      writeMarker(runMarker(token, 4242));
      const world = fakeWorld({ workerOutlives });
      const r = await handleGovernorEnd({ projectId: PROJECT }, token, {
        killImpl: world.killImpl, isAlive: world.isAlive, sleep: world.sleep,
        listProcesses: () => ` 4242     1\n    0  4242\n ${process.pid}  4242\n 4250  4242\n`,
        listProcessStarts: () => `    0 ${LSTART}\n ${process.pid} ${LSTART}\n 4250 ${LSTART}\n`,
      });
      expect(world.calls.filter(([pid]) => pid <= 0 || pid === process.pid)).toEqual([]);
      expect(world.calls.filter(([pid, sig]) => pid === 4250 && sig === "SIGKILL")).toHaveLength(1);
      expect(r.planRun.descendants.recorded).toBe(1);
    }
  });

  it("a real worker that exits on SIGTERM without stopping its child has that child SIGKILLed and observed gone within a bounded poll", async () => {
    const token = await openSession();
    const w = await liveWorker({ orphanChildOnTerm: true });
    try {
      expect(isAlive(w.childPid)).toBe(true);
      writeMarker(runMarker(token, w.proc.pid));
      const r = await handleGovernorEnd({ projectId: PROJECT }, token, { termWaitMs: 300 });
      expect(r.planRun).toMatchObject({ owned: true, foundAlive: true, signalsSent: ["SIGTERM"] });
      expect(r.planRun.descendants.killed).toBe(1);
      let gone = false;
      for (let waited = 0; waited <= 2000; waited += 50) {
        if (!isAlive(w.childPid)) { gone = true; break; }
        await sleep(50);
      }
      expect(gone).toBe(true);
    } finally {
      for (const pid of [w.childPid, w.proc.pid]) {
        try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ }
      }
    }
  });

  it("the default start-time reader is one ps read with separate -A -o pid= -o lstart= arguments bounded by a timeout", () => {
    const src = fs.readFileSync(path.join(REPO, "packages/mcp-rks/src/tools/governor-end.mjs"), "utf8");
    const q = `["']`;
    const reader = new RegExp(
      `execFileSync\\(\\s*${q}ps${q}\\s*,\\s*\\[\\s*${q}-A${q}\\s*,\\s*${q}-o${q}\\s*,\\s*${q}pid=${q}\\s*,\\s*${q}-o${q}\\s*,\\s*${q}lstart=${q}\\s*\\]\\s*,\\s*\\{[^}]*\\btimeout\\s*:`,
    );
    expect(src).toMatch(reader);
    expect(src.match(new RegExp(`execFileSync\\(\\s*${q}ps${q}`, "g"))).toHaveLength(1);
    expect(src).not.toContain("pid=,lstart=");
    expect(src).not.toContain("/proc");
  });

  it("a descendant still signalable at the confirm bound is listed in survivingAfter and still counted as killed", async () => {
    const token = await openSession();
    writeMarker(runMarker(token, 4242));
    const world = fakeWorld({ staysAliveAfterKill: [4250] });
    const r = await handleGovernorEnd({ projectId: PROJECT }, token, {
      killImpl: world.killImpl, isAlive: world.isAlive, sleep: world.sleep,
      listProcesses: () => " 4242     1\n 4250  4242\n",
      listProcessStarts: () => ` 4250 ${LSTART}\n`,
    });
    expect(r.planRun.descendants.survivingAfter).toEqual([4250]);
    expect(r.planRun.descendants.killed).toBe(1);
    expect(r.planRun.goneAfter).toBe(true);
  });
});
