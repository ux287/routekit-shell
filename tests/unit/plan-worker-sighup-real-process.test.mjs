/**
 * backlog.fix.plan-worker-sighup-early-and-real-process-evidence
 * bin/plan-worker.mjs registers its darwin SIGHUP handler directly after installIsoTimestamps(console),
 * gated on RKS_PLAN_WORKER_PLATFORM || process.platform. The real-process tests run the REAL worker
 * (process.execPath, no shell) with a params file whose input names an unregistered projectId and no
 * task or problemId, so runPlanTool throws InvalidParams before loadContext and no LLM is reached.
 * Every worker is started with `--require <tmp>/hold-exit.cjs`, a test-only preload that records
 * process.exit instead of performing it and keeps the event loop alive, so the unmodified worker can end
 * ONLY by a signal the test sends (SIGKILL, or SIGHUP on the non-darwin path) and no assertion races the
 * worker's own exit. afterEach and afterAll SIGKILL every spawned worker still running, even after a
 * failed assertion; afterAll removes the temp dir. SIGHUP tests are POSIX only; the spawn-mode-line test
 * runs on macOS, Linux and Windows.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const WORKER_ABS = path.join(ROOT, 'packages/mcp-rks/bin/plan-worker.mjs');
const POSIX = process.platform !== 'win32';
const ISO_PREFIX = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z /;
const SPAWN_MODE_MARK = 'spawnMode platform=';
const RECEIVED_MARK = '[plan-worker] received SIGHUP';
const SIGHUP_REG = /process\.on\(\s*['"]SIGHUP['"]/;

// Test-only preload: the worker's own process.exit is recorded, not performed, and the interval keeps
// the event loop alive, so a worker ends only by a signal the test sends.
const HOLD_EXIT_SRC = 'process.exit = (code) => { process.exitCode = code ?? process.exitCode; };\nsetInterval(() => {}, 1 << 30);\n';

let tmp;
let holdExit;
let seq = 0;
const tracked = []; // workers spawned by the current test
const spawned = []; // every worker spawned in this file

function killIfRunning(child) {
  if (child.exitCode === null && child.signalCode === null) {
    try { child.kill('SIGKILL'); } catch { /* already gone */ }
  }
}

beforeAll(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rks-pw-sighup-')));
  holdExit = path.join(tmp, 'hold-exit.cjs');
  fs.writeFileSync(holdExit, HOLD_EXIT_SRC);
});

afterEach(() => {
  for (const child of tracked.splice(0)) killIfRunning(child);
});

afterAll(() => {
  for (const child of spawned) killIfRunning(child);
  if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
});

function writeParams() {
  seq += 1;
  const file = path.join(tmp, `params-${seq}.json`);
  fs.writeFileSync(file, JSON.stringify({
    spawnMode: { platform: 'darwin', detached: false },
    input: { projectId: 'rks-test-unregistered-sighup-project' },
  }));
  return file;
}

// Starts the real worker under the hold-exit preload; onLine(line, child) sees each non-empty stderr
// line as it arrives. Resolves when the worker closes, which happens only after a test-sent signal.
// A 15 s setTimeout kill guard (cleared on close) ends a stuck worker.
function runWorker({ platformEnv, onLine }) {
  return new Promise((resolve) => {
    const env = {
      PATH: process.env.PATH ?? '',
      NODE_NO_WARNINGS: '1',
      ROUTEKIT_PROJECT_ROOT: tmp,
      ...(process.env.HOME ? { HOME: process.env.HOME } : {}),
      ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
      ...(platformEnv ? { RKS_PLAN_WORKER_PLATFORM: platformEnv } : {}),
    };
    const child = spawn(process.execPath, ['--require', holdExit, WORKER_ABS, writeParams()], {
      cwd: tmp, env, stdio: ['ignore', 'ignore', 'pipe'], timeout: 15_000, killSignal: 'SIGKILL',
    });
    tracked.push(child);
    spawned.push(child);
    const lines = [];
    let buf = '';
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill('SIGKILL'); } catch { /* already gone */ }
    }, 15_000);
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (d) => {
      buf += d;
      let nl = buf.indexOf('\n');
      while (nl !== -1) {
        const line = buf.slice(0, nl).replace(/\r$/, '');
        buf = buf.slice(nl + 1);
        if (line.trim() !== '') {
          lines.push(line);
          onLine(line, child);
        }
        nl = buf.indexOf('\n');
      }
    });
    child.on('error', (error) => { clearTimeout(timer); resolve({ error, pid: child.pid, code: null, signal: null, lines, timedOut }); });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      if (buf.trim() !== '') lines.push(buf.replace(/\r$/, ''));
      resolve({ error: null, pid: child.pid, code, signal, lines, timedOut });
    });
  });
}

// Sends SIGHUP once the spawn-mode line appears. When a received-SIGHUP line appears, records whether
// the worker is still alive at that moment, then ends it with SIGKILL.
async function sighupRun(platformEnv) {
  let sent = false;
  let aliveAtReceived = null;
  const r = await runWorker({
    platformEnv,
    onLine(line, child) {
      if (!sent && line.includes(SPAWN_MODE_MARK)) {
        sent = true;
        child.kill('SIGHUP');
      } else if (aliveAtReceived === null && line.includes(RECEIVED_MARK)) {
        let signalable = true;
        try { process.kill(child.pid, 0); } catch { signalable = false; }
        aliveAtReceived = child.exitCode === null && child.signalCode === null && signalable;
        child.kill('SIGKILL');
      }
    },
  });
  return { ...r, sent, aliveAtReceived, received: r.lines.filter((l) => l.includes(RECEIVED_MARK)) };
}

describe('plan-worker SIGHUP registration (source)', () => {
  it('registers exactly one SIGHUP handler, after installIsoTimestamps(console) and before the console.log redirect, dotenv.config, the params read and every await import', () => {
    const src = fs.readFileSync(WORKER_ABS, 'utf8');
    expect(src.match(new RegExp(SIGHUP_REG.source, 'g')) ?? []).toHaveLength(1);
    const at = {
      install: src.search(/^installIsoTimestamps\(console\);/m),
      sighup: src.search(SIGHUP_REG),
      redirect: src.indexOf('console.log = '),
      dotenv: src.indexOf('dotenv.config('),
      argv: src.indexOf('process.argv[2]'),
      paramsRead: src.indexOf('fs.readFileSync(paramsPath'),
      firstAwaitImport: src.search(/await import\(/),
    };
    expect(Object.entries(at).filter(([, i]) => i < 0).map(([k]) => k)).toEqual([]);
    expect(at.sighup).toBeGreaterThan(at.install);
    for (const later of ['redirect', 'dotenv', 'argv', 'paramsRead', 'firstAwaitImport']) {
      expect(at.sighup, later).toBeLessThan(at[later]);
    }
  });

  it('gates the SIGHUP registration on RKS_PLAN_WORKER_PLATFORM, falling back to process.platform', () => {
    const src = fs.readFileSync(WORKER_ABS, 'utf8');
    const gateAt = src.search(/process\.env\.RKS_PLAN_WORKER_PLATFORM\s*\|\|\s*process\.platform/);
    expect(gateAt).toBeGreaterThan(-1);
    expect(gateAt).toBeLessThan(src.search(SIGHUP_REG));
    expect(src.slice(gateAt, src.search(SIGHUP_REG))).toMatch(/===\s*['"]darwin['"]/);
  });
});

describe.skipIf(!POSIX)('plan-worker SIGHUP (real process, macOS and Linux)', () => {
  it('a worker started with RKS_PLAN_WORKER_PLATFORM=darwin logs one received SIGHUP line, stays alive, and ends by the test SIGKILL', async () => {
    const r = await sighupRun('darwin');
    expect(r).toMatchObject({ error: null, timedOut: false, sent: true });
    expect(r.received).toHaveLength(1);
    expect(r.received[0]).toContain(`(pid ${r.pid})`);
    expect(r.aliveAtReceived).toBe(true);
    expect(r.signal).toBe('SIGKILL');
  }, 20_000);

  it('a worker started with RKS_PLAN_WORKER_PLATFORM=linux is ended by SIGHUP and logs no received SIGHUP line', async () => {
    const r = await sighupRun('linux');
    expect(r).toMatchObject({ error: null, timedOut: false, sent: true });
    expect(r.signal).toBe('SIGHUP');
    expect(r.received).toEqual([]);
  }, 20_000);

  it('with RKS_PLAN_WORKER_PLATFORM unset the worker follows the host platform', async () => {
    const r = await sighupRun(undefined);
    expect(r).toMatchObject({ error: null, timedOut: false, sent: true });
    if (process.platform === 'darwin') {
      expect(r.received).toHaveLength(1);
      expect(r.aliveAtReceived).toBe(true);
      expect(r.signal).toBe('SIGKILL');
    } else {
      expect(r.signal).toBe('SIGHUP');
      expect(r.received).toEqual([]);
    }
  }, 20_000);

  it('the spawn-mode line and the received SIGHUP line each begin with an ISO-8601 timestamp', async () => {
    const r = await sighupRun('darwin');
    expect(r).toMatchObject({ error: null, timedOut: false, sent: true });
    const asserted = [...r.lines.filter((l) => l.includes(SPAWN_MODE_MARK)), ...r.received];
    expect(asserted).toHaveLength(2);
    expect(asserted.filter((l) => !ISO_PREFIX.test(l))).toEqual([]);
  }, 20_000);
});

describe('plan-worker spawn-mode line (real process, all platforms)', () => {
  it('logs exactly one spawn-mode line with the worker pid, the test pid as ppid and the params platform and detached values', async () => {
    let killed = false;
    const r = await runWorker({
      platformEnv: undefined,
      onLine(line, child) {
        if (!killed && line.includes(SPAWN_MODE_MARK)) {
          killed = true;
          child.kill('SIGKILL');
        }
      },
    });
    expect(r).toMatchObject({ error: null, timedOut: false });
    const modeLines = r.lines.filter((l) => l.includes(SPAWN_MODE_MARK));
    expect(modeLines).toHaveLength(1);
    expect(modeLines[0]).toMatch(ISO_PREFIX);
    expect(modeLines[0].replace(ISO_PREFIX, '')).toBe(
      `[plan-worker] pid ${r.pid}, ppid ${process.pid}, spawnMode platform=darwin detached=false`,
    );
  }, 20_000);
});
