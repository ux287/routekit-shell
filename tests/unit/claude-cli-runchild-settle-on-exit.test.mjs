/**
 * backlog.fix.claude-cli-runchild-settle-on-exit
 * runChild settles on the child's 'exit' after a bounded stdio grace when a descendant keeps the
 * inherited stdout/stderr pipes open, and records stdioHeldAfterExit. Real-process tests run on
 * macOS and Linux and are skipped only on win32.
 */
// Test-only placeholder, not a real credential (keeps the keyed fallback path selectable).
const FAKE_TEST_CREDENTIAL = 'sk-ant-test-not-real';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import os from 'node:os';
import { z } from 'zod';
import { runChild, STDIO_DRAIN_GRACE_MS } from '../../packages/mcp-rks/src/llm/claude-cli/transport.mjs';
import { createClaudeCliGate } from '../../packages/mcp-rks/src/llm/claude-cli/gate.mjs';
import { createClaudeCliOneShotBackend } from '../../packages/mcp-rks/src/llm/claude-cli/oneshot.mjs';
import { runClaudeCliAgent } from '../../packages/mcp-rks/src/agents/executors/claude-cli.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const POSIX = process.platform !== 'win32';

const grandPids = [];
afterEach(() => {
  for (const pid of grandPids.splice(0)) {
    try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
  }
});

function isAlive(pid) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

// The child starts a detached grandchild that inherits stdout and stderr (and lives 30 s at most),
// prints the grandchild pid as a JSON line, then exits (or hangs when hang is true).
// The grandchild ignores SIGINT and SIGTERM so that it keeps holding the pipe after
// backlog.fix.claude-cli-child-process-tree-reaping starts signalling descendants too;
// afterEach ends it with SIGKILL.
function heldPipeScript({ hang = false } = {}) {
  return "const { spawn } = require('node:child_process');"
    + "const g = spawn(process.execPath, ['-e', 'process.on(\"SIGINT\",()=>{});process.on(\"SIGTERM\",()=>{});setTimeout(()=>{}, 30000)'], { detached: true, stdio: ['ignore', 'inherit', 'inherit'] });"
    + 'g.unref();'
    + "process.stdout.write(JSON.stringify({ type: 'result', grandPid: g.pid }) + '\\n', () => {"
    + (hang ? 'setInterval(()=>{}, 1000);' : 'process.exit(0);')
    + '});';
}

function grandPidOf(res) {
  const line = String(res.stdout).split('\n').find((l) => l.includes('grandPid'));
  const pid = line ? JSON.parse(line).grandPid : NaN;
  if (Number.isInteger(pid)) grandPids.push(pid);
  return pid;
}

describe.skipIf(!POSIX)('runChild held stdio pipes (real processes, macOS and Linux)', () => {
  it('settles shortly after the child exits while a detached grandchild holds stdout open', async () => {
    const started = Date.now();
    const res = await runChild({
      binary: process.execPath, args: ['-e', heldPipeScript()],
      cwd: ROOT, env: process.env, input: '', timeoutMs: 20_000, stdioGraceMs: 300,
    });
    const elapsed = Date.now() - started;
    const pid = grandPidOf(res);
    expect(Number.isInteger(pid)).toBe(true);
    expect(isAlive(pid)).toBe(true); // the pipe really was held: the scenario reproduced
    expect(elapsed).toBeLessThan(5_000);
    expect(res.timedOut).toBe(false);
    expect(res.exitCode).toBe(0);
    expect(res.stdioHeldAfterExit).toMatchObject({ stdoutEnded: false, stderrEnded: false, graceMs: 300 });
  }, 15_000);

  it('a child with no descendant settles on close with no stdioHeldAfterExit field', async () => {
    const res = await runChild({
      binary: process.execPath, args: ['-e', "process.stdout.write('ok')"],
      cwd: ROOT, env: process.env, input: '', timeoutMs: 10_000, stdioGraceMs: 300,
    });
    expect(res.exitCode).toBe(0);
    expect(res.stdout).toBe('ok');
    expect(Object.prototype.hasOwnProperty.call(res, 'stdioHeldAfterExit')).toBe(false);
  }, 15_000);

  it('on timeout an interrupted child whose grandchild holds stdout settles within the grace after exit', async () => {
    const started = Date.now();
    const res = await runChild({
      binary: process.execPath, args: ['-e', heldPipeScript({ hang: true })],
      cwd: ROOT, env: process.env, input: '', timeoutMs: 1_000, killGraceMs: 500, stdioGraceMs: 300,
    });
    grandPidOf(res);
    expect(Date.now() - started).toBeLessThan(6_000);
    expect(res.timedOut).toBe(true);
    expect(res.stdioHeldAfterExit).toBeTruthy();
  }, 15_000);
});

function fakeChild() {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stdout.destroy = vi.fn();
  child.stderr = new EventEmitter();
  child.stderr.destroy = vi.fn();
  child.stdin = { end: vi.fn() };
  child.kill = vi.fn(() => true);
  return child;
}

function manualTimers() {
  const timers = [];
  const setTimer = vi.fn((fn, ms) => { timers.push({ fn, ms, id: timers.length + 1 }); return timers.length; });
  const clearTimer = vi.fn();
  return { timers, setTimer, clearTimer };
}

describe('runChild exit-then-grace settlement (injected spawn)', () => {
  it('settles after the grace when exit is not followed by close, destroying both streams', async () => {
    const child = fakeChild();
    const { timers, setTimer, clearTimer } = manualTimers();
    const pending = runChild({
      spawnImpl: () => child, binary: 'claude', args: ['-p'], cwd: ROOT, env: {}, input: 'x',
      timeoutMs: 60_000, stdioGraceMs: 13, setTimer, clearTimer,
    });
    child.stdout.emit('data', Buffer.from('{"type":"result"}\n'));
    child.emit('exit', 0, null);
    child.stdout.emit('end');
    timers.find((t) => t.ms === 13).fn();
    const res = await pending;
    expect(res).toMatchObject({
      stdout: '{"type":"result"}\n', timedOut: false, aborted: false, exitCode: 0, signal: null, spawnError: null,
      stdioHeldAfterExit: { stdoutEnded: true, stderrEnded: false, graceMs: 13 },
    });
    expect(child.stdout.destroy).toHaveBeenCalled();
    expect(child.stderr.destroy).toHaveBeenCalled();
  });

  it('settles on close within the grace with the prior field values, no stdioHeldAfterExit, and clears the grace timer', async () => {
    const child = fakeChild();
    const { timers, setTimer, clearTimer } = manualTimers();
    const pending = runChild({
      spawnImpl: () => child, binary: 'claude', args: ['-p'], cwd: ROOT, env: {}, input: 'x',
      timeoutMs: 60_000, stdioGraceMs: 13, setTimer, clearTimer,
    });
    child.stdout.emit('data', Buffer.from('ok'));
    child.emit('exit', 0, null);
    child.emit('close', 0, null);
    const res = await pending;
    expect(res).toMatchObject({
      stdout: 'ok', stderr: '', timedOut: false, aborted: false, exitCode: 0, signal: null, spawnError: null,
    });
    expect(res).not.toHaveProperty('stdioHeldAfterExit');
    const grace = timers.find((t) => t.ms === 13);
    expect(clearTimer).toHaveBeenCalledWith(grace.id);
  });

  it('a double that emits only close settles with the prior field values and no stdioHeldAfterExit', async () => {
    const child = fakeChild();
    const { setTimer, clearTimer } = manualTimers();
    const pending = runChild({
      spawnImpl: () => child, binary: 'claude', args: ['-p'], cwd: ROOT, env: {}, input: 'x',
      timeoutMs: 60_000, stdioGraceMs: 13, setTimer, clearTimer,
    });
    child.emit('close', 0, null);
    const res = await pending;
    expect(res).toMatchObject({
      stdout: '', stderr: '', timedOut: false, aborted: false, exitCode: 0, signal: null, spawnError: null,
    });
    expect(res).not.toHaveProperty('stdioHeldAfterExit');
  });

  it('on abort an interrupted child that exits without close settles after the grace with aborted true', async () => {
    const child = fakeChild();
    const { timers, setTimer, clearTimer } = manualTimers();
    const ac = new AbortController();
    const pending = runChild({
      spawnImpl: () => child, binary: 'claude', args: ['-p'], cwd: ROOT, env: {}, input: 'x',
      timeoutMs: 60_000, signal: ac.signal, stdioGraceMs: 13, setTimer, clearTimer,
    });
    ac.abort();
    expect(child.kill).toHaveBeenCalledWith('SIGINT');
    child.emit('exit', null, 'SIGINT');
    timers.find((t) => t.ms === 13).fn();
    const res = await pending;
    expect(res).toMatchObject({
      timedOut: false, aborted: true, exitCode: null, signal: 'SIGINT',
      stdioHeldAfterExit: { stdoutEnded: false, stderrEnded: false, graceMs: 13 },
    });
  });

  it('uses STDIO_DRAIN_GRACE_MS as the grace when stdioGraceMs is omitted', async () => {
    expect(Number.isInteger(STDIO_DRAIN_GRACE_MS)).toBe(true);
    expect(STDIO_DRAIN_GRACE_MS).toBeGreaterThan(0);
    expect(STDIO_DRAIN_GRACE_MS).toBeLessThanOrEqual(5_000);
    const child = fakeChild();
    const { timers, setTimer, clearTimer } = manualTimers();
    const pending = runChild({
      spawnImpl: () => child, binary: 'claude', args: ['-p'], cwd: ROOT, env: {}, input: 'x',
      timeoutMs: 60_000, setTimer, clearTimer,
    });
    child.emit('exit', 0, null);
    const grace = timers.find((t) => t.ms === STDIO_DRAIN_GRACE_MS);
    expect(grace).toBeTruthy();
    grace.fn();
    const res = await pending;
    expect(res.stdioHeldAfterExit).toStrictEqual({ stdoutEnded: false, stderrEnded: false, graceMs: STDIO_DRAIN_GRACE_MS });
  });
});

const ONESHOT_STDOUT = JSON.stringify({ type: 'system', subtype: 'init', mcp_servers: [] }) + '\n'
  + JSON.stringify({
    type: 'result', subtype: 'success', is_error: false, result: 'hello', total_cost_usd: 0,
    modelUsage: { 'claude-haiku-4-5-20251001': { inputTokens: 1, outputTokens: 1, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 } },
  }) + '\n';

function oneShotOn({ thenClose }) {
  const gate = createClaudeCliGate({
    probeCache: { get: vi.fn(async () => ({ ready: true, authMethod: 'claude.ai', version: '2.1.302' })), invalidate: vi.fn() },
    now: () => 1_800_000_000_000,
  });
  const apiBackend = { id: 'anthropic', complete: vi.fn(async () => ({ content: 'api', usage: null, usageEmitted: true })), createMessage: vi.fn() };
  const spawnImpl = () => {
    const child = fakeChild();
    setImmediate(() => {
      child.stdout.emit('data', ONESHOT_STDOUT);
      child.emit('exit', 0, null);
      if (thenClose) child.emit('close', 0, null);
    });
    return child;
  };
  const backend = createClaudeCliOneShotBackend({
    apiBackend, caller: 'planner', gate, env: { ANTHROPIC_API_KEY: FAKE_TEST_CREDENTIAL }, spawnImpl,
    collector: { emit: () => {}, flush: async () => {} }, now: () => 1_800_000_000_000, timeoutMs: 10_000,
  });
  return { backend, gate, apiBackend };
}

const ONESHOT_REQUEST = () => ({
  model: 'claude-haiku-4-5-20251001', prompt: 'PROMPT', systemPrompt: 'SYS', maxTokens: 16000,
  context: { projectId: 'proj-1', problemId: 'backlog.x', sessionId: 'sess-1' },
});

const heldLines = (spy) => spy.mock.calls.map((c) => String(c[0])).filter((l) => l.includes('stdoutEnded'));

describe('stdioHeldAfterExit reaches the callers', () => {
  afterEach(() => { vi.restoreAllMocks(); });

  it('the one-shot adapter logs one line naming the caller and grace when a run settled with stdio held open', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { backend, gate, apiBackend } = oneShotOn({ thenClose: false });
    await backend.complete(ONESHOT_REQUEST());
    expect(apiBackend.complete).not.toHaveBeenCalled();
    expect(gate.state().inFlight).toBe(0);
    const lines = heldLines(errSpy);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('planner');
    expect(lines[0]).toContain(String(STDIO_DRAIN_GRACE_MS));
    expect(lines[0]).toContain('stderrEnded');
  }, 15_000);

  it('the one-shot adapter logs no stdio-held line when close follows exit', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { backend, gate } = oneShotOn({ thenClose: true });
    await backend.complete(ONESHOT_REQUEST());
    expect(gate.state().inFlight).toBe(0);
    expect(heldLines(errSpy)).toHaveLength(0);
  }, 15_000);

  it('the research executor carries stdioHeldAfterExit into backendMeta', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rks-settle-on-exit-'));
    try {
      const spawn = vi.fn(() => {
        const child = fakeChild();
        setImmediate(() => child.emit('exit', 1, null));
        return child;
      });
      const res = await runClaudeCliAgent({
        name: 'research', userMessage: 'q', inputSchema: z.object({ query: z.string() }), rawInput: { query: 'q' },
        outputSchema: z.object({ ok: z.boolean(), answer: z.string() }), model: 'claude-test-model-id', maxTurns: 3,
        projectId: 'proj-test', projectRoot: '/nonexistent/proj-root', systemText: 'S',
      }, {
        probeResult: { ready: true, authMethod: 'claude.ai', version: '2.1.300', binary: 'claude', reason: null, strippedEnvKeys: [] },
        spawn, env: { PATH: '/usr/bin:/bin', HOME: '/home/tester' }, tmpdir: tmp,
        collector: { emit: vi.fn(), flush: vi.fn(async () => {}) },
      });
      expect(spawn).toHaveBeenCalledTimes(1);
      expect(res.ok).toBe(false);
      expect(res.backendMeta).toStrictEqual({
        malformedLines: 0, jsonSchemaDropped: false,
        stdioHeldAfterExit: { stdoutEnded: false, stderrEnded: false, graceMs: STDIO_DRAIN_GRACE_MS },
      });
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 15_000);
});
