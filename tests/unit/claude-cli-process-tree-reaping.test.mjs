/**
 * backlog.fix.claude-cli-child-process-tree-reaping
 * runChild terminates the claude child's whole process tree (SIGINT, SIGTERM, then SIGKILL),
 * reports the signals it sent and whether the child's exit was observed, and exposes
 * terminateActiveChildren for the plan worker's signal handler and pre-exit check.
 * Real-process tests run on macOS and Linux and are skipped only on win32.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  runChild, terminateActiveChildren, listDescendantPids,
  KILL_GRACE_MS, FORCE_KILL_MS, PS_TIMEOUT_MS, TREE_TERMINATION_MAX_MS,
} from '../../packages/mcp-rks/src/llm/claude-cli/transport.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const TRANSPORT_SRC = fs.readFileSync(path.join(ROOT, 'packages/mcp-rks/src/llm/claude-cli/transport.mjs'), 'utf8');
const WORKER_SRC = fs.readFileSync(path.join(ROOT, 'packages/mcp-rks/bin/plan-worker.mjs'), 'utf8');
const POSIX = process.platform !== 'win32';

function fakeChild({ pid } = {}) {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stdout.destroy = vi.fn();
  child.stderr = new EventEmitter();
  child.stderr.destroy = vi.fn();
  child.stdin = { end: vi.fn() };
  child.kill = vi.fn(() => true);
  if (pid !== undefined) child.pid = pid;
  return child;
}

function manualTimers() {
  const timers = [];
  const setTimer = vi.fn((fn, ms) => { timers.push({ fn, ms, id: timers.length + 1 }); return timers.length; });
  const clearTimer = vi.fn();
  return { timers, setTimer, clearTimer };
}

// ps -A -o pid=,ppid= output: 4242 is the claude child, 4250 its child, 4251 its grandchild.
const PS_TABLE = '    1     0\n 4242     1\n 4250  4242\n 4251  4250\n 9999     1\n';

function isAlive(pid) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

async function waitDead(pid, ms = 3000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (!isAlive(pid)) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return !isAlive(pid);
}

// The parent prints its grandchild's pid. The grandchild's stdio is ignored, so only a
// signal addressed to the whole tree can end it once the parent is gone.
function treeScript({ ignoreTerm }) {
  const trap = ignoreTerm ? "process.on('SIGINT',()=>{});process.on('SIGTERM',()=>{});" : '';
  const grand = `${trap}setInterval(()=>{},1000)`;
  return `${trap}const { spawn } = require('node:child_process');`
    + `const g = spawn(process.execPath, ['-e', ${JSON.stringify(grand)}], { stdio: 'ignore' });`
    + `process.stdout.write(String(g.pid) + '\\n');setInterval(()=>{},1000);`;
}

const spawnedPids = [];
afterEach(() => {
  for (const pid of spawnedPids.splice(0)) {
    try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
  }
});

function grandPid(res) {
  const pid = Number.parseInt(String(res.stdout).trim(), 10);
  if (Number.isInteger(pid)) spawnedPids.push(pid);
  return pid;
}

describe.skipIf(!POSIX)('runChild process-tree termination (real processes, macOS and Linux)', () => {
  it('on timeout a grandchild of the claude child is not alive after runChild resolves', async () => {
    const res = await runChild({
      binary: process.execPath, args: ['-e', treeScript({ ignoreTerm: false })],
      cwd: ROOT, env: process.env, input: '', timeoutMs: 2000, killGraceMs: 500, forceKillMs: 500,
    });
    const pid = grandPid(res);
    expect(res.timedOut).toBe(true);
    expect(Number.isInteger(pid)).toBe(true);
    expect(await waitDead(pid)).toBe(true);
  }, 15_000);

  it('a tree that ignores SIGINT and SIGTERM receives SIGKILL and its grandchild is not alive after runChild resolves', async () => {
    const res = await runChild({
      binary: process.execPath, args: ['-e', treeScript({ ignoreTerm: true })],
      cwd: ROOT, env: process.env, input: '', timeoutMs: 2000, killGraceMs: 500, forceKillMs: 500,
    });
    const pid = grandPid(res);
    expect(res.signalsSent).toEqual(['SIGINT', 'SIGTERM', 'SIGKILL']);
    expect(res.exitObserved).toBe(true);
    expect(Number.isInteger(pid)).toBe(true);
    expect(await waitDead(pid)).toBe(true);
  }, 15_000);

  it('terminateActiveChildren ends a running child tree and reports its pid, then reports none', async () => {
    let child;
    const pending = runChild({
      // timeout-opt-out: bounded by runChild timeoutMs 10_000, the 15 s vitest timeout and the afterEach SIGKILL sweep
      spawnImpl: (...a) => { child = spawn(...a); return child; },
      binary: process.execPath, args: ['-e', treeScript({ ignoreTerm: false })],
      cwd: ROOT, env: process.env, input: '', timeoutMs: 10_000, killGraceMs: 300, forceKillMs: 300,
    });
    await new Promise((r) => setTimeout(r, 500));
    const terminated = await terminateActiveChildren();
    expect(terminated).toContain(child.pid);
    const res = await pending;
    grandPid(res);
    expect(res.timedOut).toBe(false);
    expect(res.exitObserved).toBe(true);
    expect(res.signalsSent[0]).toBe('SIGINT');
    expect(await terminateActiveChildren()).toEqual([]);
  }, 15_000);
});

describe('runChild signal escalation and result fields (injected spawn)', () => {
  it('on abort on darwin signals the claude child and each descendant by pid, SIGINT then SIGTERM then SIGKILL, never a negative pid', async () => {
    const child = fakeChild({ pid: 4242 });
    const killImpl = vi.fn();
    const listProcesses = vi.fn(() => PS_TABLE);
    const { timers, setTimer, clearTimer } = manualTimers();
    const ac = new AbortController();
    const pending = runChild({
      spawnImpl: () => child, binary: 'claude', args: ['-p'], cwd: ROOT, env: {}, input: 'x',
      timeoutMs: 60_000, signal: ac.signal, killGraceMs: 7, forceKillMs: 11, setTimer, clearTimer, killImpl,
      listProcesses, platform: 'darwin',
    });
    ac.abort();
    expect(killImpl.mock.calls).toEqual([[4242, 'SIGINT'], [4250, 'SIGINT'], [4251, 'SIGINT']]);
    timers.find((t) => t.ms === 7).fn();
    expect(killImpl.mock.calls.slice(3)).toEqual([[4242, 'SIGTERM'], [4250, 'SIGTERM'], [4251, 'SIGTERM']]);
    timers.find((t) => t.ms === 11).fn();
    expect(killImpl.mock.calls.slice(6)).toEqual([[4242, 'SIGKILL'], [4250, 'SIGKILL'], [4251, 'SIGKILL']]);
    expect(killImpl.mock.calls.filter(([pid]) => pid <= 0)).toEqual([]);
    expect(listProcesses).toHaveBeenCalled();
    child.emit('close', null, 'SIGKILL');
    const res = await pending;
    expect(child.kill).not.toHaveBeenCalled();
    expect(res).toMatchObject({ aborted: true, signalsSent: ['SIGINT', 'SIGTERM', 'SIGKILL'], exitObserved: true });
  });

  it('on timeout on linux uses the same pid-by-pid walk', async () => {
    const child = fakeChild({ pid: 4242 });
    const killImpl = vi.fn();
    const { timers, setTimer, clearTimer } = manualTimers();
    const pending = runChild({
      spawnImpl: () => child, binary: 'claude', args: ['-p'], cwd: ROOT, env: {}, input: 'x',
      timeoutMs: 5, killGraceMs: 7, forceKillMs: 11, setTimer, clearTimer, killImpl,
      listProcesses: () => PS_TABLE, platform: 'linux',
    });
    timers.find((t) => t.ms === 5).fn();
    expect(killImpl.mock.calls).toEqual([[4242, 'SIGINT'], [4250, 'SIGINT'], [4251, 'SIGINT']]);
    child.emit('close', null, 'SIGINT');
    const res = await pending;
    expect(child.kill).not.toHaveBeenCalled();
    expect(res).toMatchObject({ timedOut: true, signalsSent: ['SIGINT'], exitObserved: true });
  });

  it('on win32 signals through child.kill only, with no process-table walk', async () => {
    const child = fakeChild({ pid: 4245 });
    const killImpl = vi.fn();
    const listProcesses = vi.fn(() => PS_TABLE);
    const { timers, setTimer, clearTimer } = manualTimers();
    const pending = runChild({
      spawnImpl: () => child, binary: 'claude', args: ['-p'], cwd: ROOT, env: {}, input: 'x',
      timeoutMs: 5, killGraceMs: 7, forceKillMs: 11, setTimer, clearTimer, killImpl,
      listProcesses, platform: 'win32',
    });
    timers.find((t) => t.ms === 5).fn();
    timers.find((t) => t.ms === 7).fn();
    expect(child.kill.mock.calls).toEqual([['SIGINT'], ['SIGTERM']]);
    expect(killImpl).not.toHaveBeenCalled();
    expect(listProcesses).not.toHaveBeenCalled();
    child.emit('close', 1, null);
    const res = await pending;
    expect(res).toMatchObject({ timedOut: true, signalsSent: ['SIGINT', 'SIGTERM'], exitObserved: true });
  });

  it('never spawns the claude child detached, on darwin, linux or win32', async () => {
    const seen = [];
    for (const platform of ['darwin', 'linux', 'win32']) {
      const child = fakeChild({ pid: 4246 });
      const spawnImpl = vi.fn(() => child);
      const pending = runChild({
        spawnImpl, binary: 'claude', args: ['-p'], cwd: ROOT, env: {}, input: 'x',
        timeoutMs: 1000, killImpl: vi.fn(), listProcesses: () => '', platform,
      });
      child.emit('close', 0, null);
      await pending;
      seen.push([platform, spawnImpl.mock.calls[0][2].detached === true]);
    }
    expect(seen).toEqual([['darwin', false], ['linux', false], ['win32', false]]);
  });

  it('records a signal in signalsSent only when its delivery to the claude child did not throw', async () => {
    const child = fakeChild({ pid: 4247 });
    const killImpl = vi.fn((pid, sig) => {
      if (sig === 'SIGTERM') throw Object.assign(new Error('kill ESRCH'), { code: 'ESRCH' });
    });
    const { timers, setTimer, clearTimer } = manualTimers();
    const pending = runChild({
      spawnImpl: () => child, binary: 'claude', args: ['-p'], cwd: ROOT, env: {}, input: 'x',
      timeoutMs: 5, killGraceMs: 7, forceKillMs: 11, setTimer, clearTimer, killImpl,
      listProcesses: () => '', platform: 'darwin',
    });
    timers.find((t) => t.ms === 5).fn();
    timers.find((t) => t.ms === 7).fn();
    expect(killImpl).toHaveBeenCalledWith(4247, 'SIGTERM');
    child.emit('close', null, 'SIGINT');
    const res = await pending;
    expect(res.signalsSent).toEqual(['SIGINT']);
  });

  it('when the stdio grace settles a run, exitObserved is true, the SIGTERM timer is cleared and the child leaves the active set', async () => {
    const child = fakeChild({ pid: 4248 });
    const killImpl = vi.fn();
    const { timers, setTimer, clearTimer } = manualTimers();
    const ac = new AbortController();
    const pending = runChild({
      spawnImpl: () => child, binary: 'claude', args: ['-p'], cwd: ROOT, env: {}, input: 'x',
      timeoutMs: 60_000, signal: ac.signal, killGraceMs: 7, forceKillMs: 11, stdioGraceMs: 13,
      setTimer, clearTimer, killImpl, listProcesses: () => '', platform: 'darwin',
    });
    ac.abort();
    child.emit('exit', null, 'SIGINT');
    const sigtermTimer = timers.find((t) => t.ms === 7);
    timers.find((t) => t.ms === 13).fn();
    const res = await pending;
    expect(res).toMatchObject({ aborted: true, signalsSent: ['SIGINT'], exitObserved: true });
    expect(clearTimer).toHaveBeenCalledWith(sigtermTimer.id);
    expect(await terminateActiveChildren()).toEqual([]);
  });

  it('exports the termination bounds and a descendant walk over ps output', () => {
    expect(FORCE_KILL_MS).toBeGreaterThan(0);
    expect(PS_TIMEOUT_MS).toBeGreaterThan(0);
    expect(TREE_TERMINATION_MAX_MS).toBe(KILL_GRACE_MS + 2 * FORCE_KILL_MS + 3 * PS_TIMEOUT_MS);
    expect(listDescendantPids(4242, { listProcesses: () => PS_TABLE })).toEqual([4250, 4251]);
    expect(listDescendantPids(4242, { listProcesses: () => { throw new Error('ps failed'); } })).toEqual([]);
  });

  it('reports exitObserved false when the child never closes after SIGKILL', async () => {
    const child = fakeChild({ pid: 4243 });
    const killImpl = vi.fn();
    const { timers, setTimer, clearTimer } = manualTimers();
    const pending = runChild({
      spawnImpl: () => child, binary: 'claude', args: ['-p'], cwd: ROOT, env: {}, input: 'x',
      timeoutMs: 5, killGraceMs: 7, forceKillMs: 11, setTimer, clearTimer, killImpl,
      listProcesses: () => '',
    });
    timers.find((t) => t.ms === 5).fn();
    timers.find((t) => t.ms === 7).fn();
    timers.filter((t) => t.ms === 11)[0].fn();
    timers.filter((t) => t.ms === 11)[1].fn();
    const res = await pending;
    expect(res).toMatchObject({ timedOut: true, signalsSent: ['SIGINT', 'SIGTERM', 'SIGKILL'], exitObserved: false });
  });

  it('falls back to child.kill when the child has no numeric pid', async () => {
    const child = fakeChild();
    const killImpl = vi.fn();
    const { timers, setTimer, clearTimer } = manualTimers();
    const pending = runChild({
      spawnImpl: () => child, binary: 'claude', args: ['-p'], cwd: ROOT, env: {}, input: 'x',
      timeoutMs: 5, killGraceMs: 7, forceKillMs: 11, setTimer, clearTimer, killImpl,
    });
    timers.find((t) => t.ms === 5).fn();
    expect(child.kill.mock.calls).toEqual([['SIGINT']]);
    expect(killImpl).not.toHaveBeenCalled();
    child.emit('close', null, 'SIGINT');
    const res = await pending;
    expect(res).toMatchObject({ timedOut: true, signalsSent: ['SIGINT'], exitObserved: true });
  });

  it('a child that exits normally yields the prior result field values plus no signals sent and exit observed', async () => {
    const child = fakeChild({ pid: 4244 });
    const killImpl = vi.fn();
    const { setTimer, clearTimer } = manualTimers();
    const pending = runChild({
      spawnImpl: () => child, binary: 'claude', args: ['-p'], cwd: ROOT, env: {}, input: 'x',
      timeoutMs: 1000, killGraceMs: 7, forceKillMs: 11, setTimer, clearTimer, killImpl,
    });
    child.stdout.emit('data', Buffer.from('ok'));
    child.emit('close', 0, null);
    const res = await pending;
    expect(res).toMatchObject({
      stdout: 'ok', stderr: '', timedOut: false, aborted: false, exitCode: 0, signal: null, spawnError: null,
      exitObserved: true,
    });
    expect(res.signalsSent).toEqual([]);
    expect(killImpl).not.toHaveBeenCalled();
    expect(child.kill).not.toHaveBeenCalled();
  });
});

describe('plan worker and portability wiring (source)', () => {
  it('plan-worker registers SIGTERM and SIGINT handlers and calls terminateActiveChildren in the handler and before exit', () => {
    expect(WORKER_SRC).toMatch(/process\.on\(\s*['"]SIGTERM['"]/);
    expect(WORKER_SRC).toMatch(/process\.on\(\s*['"]SIGINT['"]/);
    expect((WORKER_SRC.match(/terminateActiveChildren\(/g) || []).length).toBeGreaterThanOrEqual(2);
  });

  it('plan-worker logs each claude child it terminated with a [plan-worker] line', () => {
    expect(WORKER_SRC).toMatch(/\[plan-worker\][^\n]*terminat/i);
  });

  it('plan-worker states its SIGTERM handler worst case with TREE_TERMINATION_MAX_MS', () => {
    expect(WORKER_SRC).toContain('TREE_TERMINATION_MAX_MS');
    expect(WORKER_SRC).toMatch(/process\.on\(\s*['"]SIGTERM['"]/);
  });

  it('transport never spawns detached or signals a negative pid, and transport and plan-worker use no /proc path', () => {
    expect(TRANSPORT_SRC).toContain('runChild'); // positive control: the real source was read
    expect(TRANSPORT_SRC).not.toMatch(/detached:\s*true/);
    expect(TRANSPORT_SRC).not.toMatch(/kill\(\s*-/);
    expect(TRANSPORT_SRC).not.toContain('/proc');
    expect(WORKER_SRC).not.toContain('/proc');
  });
});

// Off-rail review follow-ups: a descendant that ignores SIGINT while the claude child exits on it,
// and terminateActiveChildren reporting only pids its own call signalled.
function sigintSurvivorScript() {
  const grand = "process.on('SIGINT',()=>{});setInterval(()=>{},1000)";
  return "const { spawn } = require('node:child_process');"
    + `const g = spawn(process.execPath, ['-e', ${JSON.stringify(grand)}], { stdio: 'ignore' });`
    + "process.stdout.write(String(g.pid) + '\\n');setInterval(()=>{},1000);";
}

describe('runChild settlement after interruption and terminateActiveChildren reporting', () => {
  it.skipIf(!POSIX)('a grandchild that ignores SIGINT is not alive after runChild resolves when the claude child exits on SIGINT (real processes)', async () => {
    const res = await runChild({
      binary: process.execPath, args: ['-e', sigintSurvivorScript()],
      cwd: ROOT, env: process.env, input: '', timeoutMs: 2000, killGraceMs: 5000, forceKillMs: 5000,
    });
    const pid = grandPid(res);
    expect(res.timedOut).toBe(true);
    expect(res.signalsSent).toEqual(['SIGINT']);
    expect(res.exitObserved).toBe(true);
    expect(Number.isInteger(pid)).toBe(true);
    expect(await waitDead(pid)).toBe(true);
  }, 15_000);

  it('sweeps every known descendant with SIGKILL when the run settles after SIGINT (injected spawn, darwin)', async () => {
    const child = fakeChild({ pid: 4242 });
    const killImpl = vi.fn();
    const { timers, setTimer, clearTimer } = manualTimers();
    const pending = runChild({
      spawnImpl: () => child, binary: 'claude', args: ['-p'], cwd: ROOT, env: {}, input: 'x',
      timeoutMs: 5, killGraceMs: 7, forceKillMs: 11, setTimer, clearTimer, killImpl,
      listProcesses: () => PS_TABLE, platform: 'darwin',
    });
    timers.find((t) => t.ms === 5).fn();
    child.emit('close', null, 'SIGINT');
    const res = await pending;
    expect(killImpl.mock.calls.slice(3)).toEqual([[4250, 'SIGKILL'], [4251, 'SIGKILL']]);
    expect(killImpl.mock.calls.filter(([pid]) => pid <= 0)).toEqual([]);
    expect(res).toMatchObject({ timedOut: true, signalsSent: ['SIGINT'], exitObserved: true });
  });

  it('does not sweep descendants when the child exits without an interruption', async () => {
    const child = fakeChild({ pid: 4242 });
    const killImpl = vi.fn();
    const listProcesses = vi.fn(() => PS_TABLE);
    const { setTimer, clearTimer } = manualTimers();
    const pending = runChild({
      spawnImpl: () => child, binary: 'claude', args: ['-p'], cwd: ROOT, env: {}, input: 'x',
      timeoutMs: 1000, setTimer, clearTimer, killImpl, listProcesses, platform: 'darwin',
    });
    child.emit('close', 0, null);
    await pending;
    expect(killImpl).not.toHaveBeenCalled();
    expect(listProcesses).not.toHaveBeenCalled();
  });

  it('terminateActiveChildren omits a child whose interruption was already in progress and reports one it signalled', async () => {
    const busy = fakeChild({ pid: 4301 });
    const idle = fakeChild({ pid: 4302 });
    const killImpl = vi.fn();
    const a = manualTimers();
    const b = manualTimers();
    const busyRun = runChild({
      spawnImpl: () => busy, binary: 'claude', args: ['-p'], cwd: ROOT, env: {}, input: 'x',
      timeoutMs: 5, killGraceMs: 7, forceKillMs: 11, setTimer: a.setTimer, clearTimer: a.clearTimer,
      killImpl, listProcesses: () => '', platform: 'darwin',
    });
    const idleRun = runChild({
      spawnImpl: () => idle, binary: 'claude', args: ['-p'], cwd: ROOT, env: {}, input: 'x',
      timeoutMs: 60_000, killGraceMs: 7, forceKillMs: 11, setTimer: b.setTimer, clearTimer: b.clearTimer,
      killImpl, listProcesses: () => '', platform: 'darwin',
    });
    a.timers.find((t) => t.ms === 5).fn();
    expect(killImpl.mock.calls).toEqual([[4301, 'SIGINT']]);
    const terminating = terminateActiveChildren();
    expect(killImpl.mock.calls).toEqual([[4301, 'SIGINT'], [4302, 'SIGINT']]);
    busy.emit('close', null, 'SIGINT');
    idle.emit('close', null, 'SIGINT');
    expect(await terminating).toEqual([4302]);
    await Promise.all([busyRun, idleRun]);
    expect(await terminateActiveChildren()).toEqual([]);
  });

  it('terminateActiveChildren omits a child whose first signal delivery threw', async () => {
    const child = fakeChild({ pid: 4303 });
    const killImpl = vi.fn(() => { throw Object.assign(new Error('kill ESRCH'), { code: 'ESRCH' }); });
    const { setTimer, clearTimer } = manualTimers();
    const pending = runChild({
      spawnImpl: () => child, binary: 'claude', args: ['-p'], cwd: ROOT, env: {}, input: 'x',
      timeoutMs: 60_000, killGraceMs: 7, forceKillMs: 11, setTimer, clearTimer, killImpl,
      listProcesses: () => '', platform: 'darwin',
    });
    const terminating = terminateActiveChildren();
    child.emit('close', null, null);
    expect(await terminating).toEqual([]);
    expect((await pending).signalsSent).toEqual([]);
  });
});
