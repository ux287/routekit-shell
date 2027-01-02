/**
 * backlog.fix.plan-worker-macos-no-new-session
 * The plan worker is spawned through one shared builder (buildPlanWorkerSpawn). On darwin it is
 * NOT detached (no new session, same process group as its spawner) and still survives the
 * spawner's death; other platforms keep detached: true. The command is the spawner's
 * process.execPath. Real-process tests run on macOS and on Linux (platform injected as darwin)
 * and are skipped only on win32. No /proc path and no Linux-only API.
 */
import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from 'vitest';
import { spawn, spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildPlanWorkerSpawn, planWorkerDetached, NO_NEW_SESSION_PLATFORMS,
} from '../../packages/mcp-rks/src/server/plan-worker-spawn.mjs';
import { runChild } from '../../packages/mcp-rks/src/llm/claude-cli/transport.mjs';
import { isPendingPlanWorkerLive, PENDING_PLAN_LIVE_CEILING_MS } from '../../packages/mcp-rks/src/server/plan-marker.mjs';
import { readToolHandlerSource } from '../_helpers/server-source.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const BUILDER_SRC = read('packages/mcp-rks/src/server/plan-worker-spawn.mjs');
const PLANNER_SRC = read('packages/mcp-rks/src/server/handlers/planner.mjs');
const WORKER_SRC = read('packages/mcp-rks/bin/plan-worker.mjs');
const TRANSPORT_SRC = read('packages/mcp-rks/src/llm/claude-cli/transport.mjs');
const GOVERNOR_END_SRC = read('packages/mcp-rks/src/tools/governor-end.mjs');
const POSIX = process.platform !== 'win32';

// Stand-in worker scripts (CommonJS, written to a temp dir). argv[2] is the builder's paramsFile slot.
const SCRIPTS = {
  finish: "const fs = require('node:fs');\nsetTimeout(() => { fs.writeFileSync(process.argv[2], String(process.pid)); process.exit(0); }, 1500);\n",
  sleep: 'setTimeout(() => process.exit(0), 10000);\n',
  short: 'setTimeout(() => process.exit(0), 600);\n',
  tree: [
    "const fs = require('node:fs');",
    "const cp = require('node:child_process');",
    "const g = cp.spawn(process.execPath, ['-e', 'setTimeout(() => {}, 20000)'], { stdio: 'ignore', timeout: 20000 });",
    'fs.writeFileSync(process.argv[2], String(g.pid));',
    "process.on('SIGTERM', () => { try { process.kill(g.pid, 'SIGTERM'); } catch { /* gone */ } process.exit(0); });",
    'setInterval(() => {}, 1000);',
  ].join('\n'),
};

// Spawner: spawns each { command, args, options } spec it is given, unrefs it, prints the pids.
const SPAWNER = [
  'const specs = JSON.parse(process.argv[1]);',
  "const cp = require('node:child_process');",
  'const pids = specs.map((s) => { const c = cp.spawn(s.command, s.args, s.options); c.unref(); return c.pid; });',
  "process.stdout.write(pids.join(' ') + '\\n');",
  'setInterval(() => {}, 1000);',
].join('\n');

let tmp;
const tracked = [];
const script = (name) => path.join(tmp, `${name}.cjs`);
const childEnv = () => ({ PATH: process.env.PATH ?? '' });

beforeAll(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rks-pw-macos-')));
  for (const [name, src] of Object.entries(SCRIPTS)) fs.writeFileSync(script(name), src);
});

afterEach(() => {
  for (const pid of tracked.splice(0)) {
    try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
  }
});

afterAll(() => {
  if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
});

function isAlive(pid) {
  try { process.kill(pid, 0); } catch { return false; }
  const r = spawnSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8', timeout: 5_000 });
  const stat = String(r.stdout || '').trim();
  return stat !== '' && !stat.startsWith('Z');
}

function pgidOf(pid) {
  const r = spawnSync('ps', ['-o', 'pgid=', '-p', String(pid)], { encoding: 'utf8', timeout: 5_000 });
  return Number.parseInt(String(r.stdout || '').trim(), 10);
}

async function waitFor(pred, ms = 5000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (pred()) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return pred();
}

function startSpawner(specs) {
  return new Promise((resolve, reject) => {
    const spawner = spawn(process.execPath, ['-e', SPAWNER, JSON.stringify(specs)], {
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 15_000,
    });
    tracked.push(spawner.pid);
    let buf = '';
    const timer = setTimeout(() => { spawner.kill('SIGKILL'); reject(new Error('spawner did not report pids')); }, 10_000);
    spawner.stdout.on('data', (d) => {
      buf += d;
      const nl = buf.indexOf('\n');
      if (nl === -1) return;
      clearTimeout(timer);
      const pids = buf.slice(0, nl).trim().split(/\s+/).map(Number);
      tracked.push(...pids);
      resolve({ spawner, pids });
    });
    spawner.on('error', (err) => { clearTimeout(timer); reject(err); });
  });
}

async function survivesSpawnerDeath(signal) {
  const done = path.join(tmp, `done-${signal}`);
  const spec = buildPlanWorkerSpawn({
    workerScript: script('finish'), paramsFile: done, projectRoot: tmp, platform: 'darwin', parentEnv: childEnv(),
  });
  const { spawner, pids: [workerPid] } = await startSpawner([spec]);
  const exited = new Promise((r) => spawner.once('exit', r));
  process.kill(spawner.pid, signal);
  await exited;
  const aliveAfterSpawnerDeath = isAlive(workerPid);
  const finished = await waitFor(() => fs.existsSync(done), 8000);
  return { workerPid, aliveAfterSpawnerDeath, finished, written: finished ? fs.readFileSync(done, 'utf8') : null };
}

function fakeChild(pid) {
  const child = new EventEmitter();
  child.pid = pid;
  child.stdout = new EventEmitter();
  child.stdout.destroy = vi.fn();
  child.stderr = new EventEmitter();
  child.stderr.destroy = vi.fn();
  child.stdin = { end: vi.fn() };
  child.kill = vi.fn(() => true);
  return child;
}

describe('buildPlanWorkerSpawn (shared plan-worker spawn builder)', () => {
  const base = {
    workerScript: '/w/plan-worker.mjs', paramsFile: '/p/.rks/plan-params-1.json', projectRoot: '/p',
    parentEnv: { PATH: '/bin', KEEP: 'x' },
  };

  it('returns command, args and options for the plan worker', () => {
    const spec = buildPlanWorkerSpawn({ ...base, platform: 'linux' });
    expect(Object.keys(spec).sort()).toEqual(['args', 'command', 'options']);
    expect(spec.args).toEqual(['/w/plan-worker.mjs', '/p/.rks/plan-params-1.json']);
  });

  it('carries detached false on darwin and detached true on linux and win32', () => {
    expect(buildPlanWorkerSpawn({ ...base, platform: 'darwin' }).options.detached).toBe(false);
    expect(buildPlanWorkerSpawn({ ...base, platform: 'linux' }).options.detached).toBe(true);
    expect(buildPlanWorkerSpawn({ ...base, platform: 'win32' }).options.detached).toBe(true);
    expect(planWorkerDetached('darwin')).toBe(false);
    expect(planWorkerDetached('linux')).toBe(true);
    expect(NO_NEW_SESSION_PLATFORMS).toContain('darwin');
  });

  it('uses the spawner process.execPath as the command on every platform', () => {
    const commands = ['darwin', 'linux', 'win32'].map((platform) => [platform, buildPlanWorkerSpawn({ ...base, platform }).command]);
    expect(commands).toEqual([['darwin', process.execPath], ['linux', process.execPath], ['win32', process.execPath]]);
  });

  it("keeps today's stdio, env and cwd", () => {
    const seen = ['darwin', 'linux'].map((platform) => {
      const withLog = buildPlanWorkerSpawn({ ...base, platform, logFd: 7 }).options;
      const noLog = buildPlanWorkerSpawn({ ...base, platform }).options;
      return { platform, stdio: withLog.stdio, env: withLog.env, cwd: withLog.cwd, noLogStdio: noLog.stdio };
    });
    const expected = (platform) => ({
      platform, stdio: ['ignore', 'ignore', 7], env: { PATH: '/bin', KEEP: 'x', ROUTEKIT_PROJECT_ROOT: '/p' }, cwd: '/p',
      noLogStdio: ['ignore', 'ignore', 'ignore'],
    });
    expect(seen).toEqual([expected('darwin'), expected('linux')]);
  });
});

describe('rks_plan and plan worker wiring (source)', () => {
  it('rks_plan spawns the worker with exactly the command, args and options buildPlanWorkerSpawn returns', () => {
    const region = readToolHandlerSource('rks_plan');
    expect(region).toContain('runPlanReadyTool'); // positive control: the real rks_plan slice was read
    expect(region).toContain('buildPlanWorkerSpawn(');
    expect(region).toMatch(/spawn\(\s*(?:(\w+)\.command,\s*\1\.args,\s*\1\.options|command,\s*args,\s*options)\s*\)/);
    expect(region).not.toContain("spawn('node'");
    expect(region).not.toMatch(/detached:\s*true/);
  });

  it('the plan worker registers a darwin SIGHUP handler that logs one [plan-worker] line naming the signal', () => {
    expect(WORKER_SRC).toMatch(/process\.on\(\s*['"]SIGHUP['"]/);
    expect(WORKER_SRC).toMatch(/\[plan-worker\][^\n]*SIGHUP/);
    expect(WORKER_SRC).toMatch(/['"]darwin['"]/);
  });

  it('the plan worker logs a [plan-worker] line with its pid, ppid and the requested spawn mode', () => {
    expect(WORKER_SRC).toMatch(/\[plan-worker\][^\n]*ppid/);
    expect(WORKER_SRC).toContain('process.ppid');
    expect(WORKER_SRC).toContain('spawnMode');
  });

  it('governor-end and the rks_plan handler send no signal to a process group', () => {
    const sources = [['governor-end.mjs', GOVERNOR_END_SRC], ['planner.mjs', PLANNER_SRC]];
    expect(sources.map(([name, src]) => [name, src.length > 0])).toEqual([['governor-end.mjs', true], ['planner.mjs', true]]);
    const offenders = sources.filter(([, src]) => /kill\(\s*-/.test(src) || /kill\(\s*0\s*[,)]/.test(src)).map(([name]) => name);
    expect(offenders).toEqual([]);
  });

  it('the comments state the platform rule and the reason', () => {
    const region = readToolHandlerSource('rks_plan');
    expect(region).toMatch(/darwin|macOS/);
    expect(region).toMatch(/new session/i);
    expect(region).toMatch(/surviv/i);
    const header = WORKER_SRC.slice(0, WORKER_SRC.indexOf('\nimport '));
    expect(header).toMatch(/darwin|macOS/);
    expect(header).toMatch(/new session/i);
    expect(header).not.toContain('with { detached: true, unref() }');
  });

  it('implementation uses no /proc path', () => {
    const files = [
      ['plan-worker-spawn.mjs', BUILDER_SRC], ['plan-worker.mjs', WORKER_SRC],
      ['transport.mjs', TRANSPORT_SRC], ['planner.mjs', PLANNER_SRC],
    ];
    expect(files.filter(([, src]) => src.length === 0).map(([name]) => name)).toEqual([]);
    expect(files.filter(([, src]) => /\/proc\//.test(src)).map(([name]) => name)).toEqual([]);
  });
});

describe('claude child spawn (runChild)', () => {
  it('runChild never passes detached: true for the claude child, on darwin and linux', async () => {
    const seen = [];
    for (const platform of ['darwin', 'linux']) {
      const child = fakeChild(5151);
      const spawnImpl = vi.fn(() => child);
      const pending = runChild({
        spawnImpl, binary: 'claude', args: ['-p'], cwd: ROOT, env: {}, input: 'x',
        timeoutMs: 1000, killImpl: vi.fn(), listProcesses: () => '', platform,
      });
      child.emit('close', 0, null);
      await pending;
      expect(spawnImpl, platform).toHaveBeenCalledTimes(1);
      seen.push([platform, spawnImpl.mock.calls[0][2]?.detached === true]);
    }
    expect(seen).toEqual([['darwin', false], ['linux', false]]);
    expect(TRANSPORT_SRC).toContain('runChild'); // positive control: the real source was read
    expect(TRANSPORT_SRC).not.toMatch(/detached:\s*true/);
  });
});

describe.skipIf(!POSIX)('darwin spawn mode with real processes (macOS and Linux)', () => {
  it('a worker started with the darwin options finishes its work after its spawner receives SIGKILL', async () => {
    const r = await survivesSpawnerDeath('SIGKILL');
    expect(Number.isInteger(r.workerPid)).toBe(true);
    expect(r).toMatchObject({ aliveAfterSpawnerDeath: true, finished: true, written: String(r.workerPid) });
  }, 20_000);

  it('a worker started with the darwin options finishes its work after its spawner receives SIGTERM', async () => {
    const r = await survivesSpawnerDeath('SIGTERM');
    expect(Number.isInteger(r.workerPid)).toBe(true);
    expect(r).toMatchObject({ aliveAfterSpawnerDeath: true, finished: true, written: String(r.workerPid) });
  }, 20_000);

  it('a darwin-mode process shares its spawner process group and a linux-mode process leads its own', async () => {
    const common = { workerScript: script('sleep'), paramsFile: 'unused', projectRoot: tmp, parentEnv: childEnv() };
    const darwinSpec = buildPlanWorkerSpawn({ ...common, platform: 'darwin' });
    const linuxSpec = buildPlanWorkerSpawn({ ...common, platform: 'linux' });
    const { spawner, pids: [darwinPid, linuxPid] } = await startSpawner([darwinSpec, linuxSpec]);
    const spawnerPgid = pgidOf(spawner.pid);
    expect(Number.isInteger(spawnerPgid)).toBe(true);
    expect(pgidOf(darwinPid)).toBe(spawnerPgid);
    expect(pgidOf(darwinPid)).not.toBe(darwinPid);
    expect(pgidOf(linuxPid)).toBe(linuxPid);
  }, 20_000);

  it('SIGTERM addressed to a darwin-mode worker pid ends the worker and its child and leaves the spawner alive', async () => {
    const out = path.join(tmp, 'tree-grandchild');
    const spec = buildPlanWorkerSpawn({
      workerScript: script('tree'), paramsFile: out, projectRoot: tmp, platform: 'darwin', parentEnv: childEnv(),
    });
    const { spawner, pids: [workerPid] } = await startSpawner([spec]);
    expect(await waitFor(() => fs.existsSync(out) && fs.readFileSync(out, 'utf8').length > 0)).toBe(true);
    const grandPid = Number.parseInt(fs.readFileSync(out, 'utf8'), 10);
    tracked.push(grandPid);
    expect(pgidOf(workerPid)).toBe(pgidOf(spawner.pid));
    process.kill(workerPid, 'SIGTERM');
    expect(await waitFor(() => !isAlive(workerPid))).toBe(true);
    expect(await waitFor(() => !isAlive(grandPid))).toBe(true);
    expect(isAlive(spawner.pid)).toBe(true);
  }, 20_000);

  it('a darwin-spawned worker that exits before writing a done marker is reported not live, exactly as a detached worker is', async () => {
    const seen = [];
    for (const platform of ['darwin', 'linux']) {
      const spec = buildPlanWorkerSpawn({
        workerScript: script('short'), paramsFile: 'unused', projectRoot: tmp, platform, parentEnv: childEnv(),
      });
      const child = spawn(spec.command, spec.args, { ...spec.options, timeout: 15_000 });
      tracked.push(child.pid);
      const exited = new Promise((r) => child.once('exit', r));
      const marker = { pid: child.pid, startedAt: Date.now(), done: false };
      const live = () => isPendingPlanWorkerLive(marker, { now: Date.now(), isAlive, liveCeilingMs: PENDING_PLAN_LIVE_CEILING_MS });
      const liveBefore = live();
      await exited;
      seen.push([platform, liveBefore, live()]);
    }
    expect(seen).toEqual([['darwin', true, false], ['linux', true, false]]);
  }, 20_000);
});
