/**
 * backlog.fix.planner-llm-call-progress-and-timeout-evidence.heartbeat-and-timeout-state
 * (split from backlog.fix.planner-llm-call-progress-and-timeout-evidence)
 * Progress heartbeat, timeout observed state, one-shot observations and rks_plan_review fields for a
 * planner LLM call over claude -p. No /proc and no Linux-only API; runs on macOS and Linux. Observations
 * travel on callbacks (runChild onProgress, request.onObservation), never as new fields on runChild's
 * result. Sibling children append their own describe blocks to this file.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  startLlmHeartbeat, buildLlmTimeoutObservedState, llmTimeoutEvidence, buildLlmTimeoutMessage,
  LLM_HEARTBEAT_INTERVAL_MS, noSpawnEvidence, resolveLlmHeartbeatIntervalMs,
} from '../../packages/mcp-rks/src/llm/planner.mjs';
import { createClaudeCliOneShotBackend, describeClaudeCliBinaries } from '../../packages/mcp-rks/src/llm/claude-cli/oneshot.mjs';
import { createClaudeCliGate } from '../../packages/mcp-rks/src/llm/claude-cli/gate.mjs';
import { buildMarkerUpdate, buildPlanningProgress } from '../../packages/mcp-rks/src/server/plan-marker.mjs';
import { installIsoTimestamps, formatRunLlmPlannerCompletion } from '../../packages/mcp-rks/src/server/planner-llm.mjs';
import { createMarkerProgressSink, buildPendingPlanMarker } from '../../packages/mcp-rks/src/server/plan-marker.mjs';
import { processLlmResult } from '../../packages/mcp-rks/src/server/planner-llm.mjs';
import { buildLlmTimeoutFailure } from '../../packages/mcp-rks/src/server/planner.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const SECRET = ['sk-ant-api03-', 'Q'.repeat(48)].join('');
const INIT_LINE = JSON.stringify({ type: 'system', subtype: 'init', mcp_servers: [] }) + '\n';
const NOW = 1_800_000_000_000;
const FAKE_TEST_CREDENTIAL = 'sk-ant-test-not-real';

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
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

function oneShot({ spawnImpl }) {
  const gate = createClaudeCliGate({
    probeCache: { get: vi.fn(async () => ({ ready: true, authMethod: 'claude.ai', version: '2.1.334' })), invalidate: vi.fn() },
    now: () => NOW,
    // One slot, so a test that holds it drives the busy no-spawn path (DEFAULT_MAX_CONCURRENT is 2).
    maxConcurrent: 1,
  });
  const apiBackend = { id: 'anthropic', complete: vi.fn(async () => ({ content: 'api', usage: null, usageEmitted: true })), createMessage: vi.fn() };
  const backend = createClaudeCliOneShotBackend({
    apiBackend, caller: 'planner', gate, env: { ANTHROPIC_API_KEY: FAKE_TEST_CREDENTIAL }, spawnImpl,
    collector: { emit: () => {}, flush: async () => {} }, now: () => NOW, timeoutMs: 60_000,
  });
  return { backend, gate, apiBackend };
}

const REQUEST = (extra = {}) => ({
  model: 'claude-sonnet-4-6', prompt: 'PROMPT', systemPrompt: 'SYS', maxTokens: 16000,
  context: { projectId: 'proj-1', problemId: 'backlog.x', sessionId: 'sess-1' }, ...extra,
});

describe('planner LLM call progress heartbeat', () => {
  it('emits plan.llm.heartbeat at each interval with child progress fields while the call is outstanding', () => {
    vi.useFakeTimers();
    const events = [];
    let clock = 1_000;
    let obs = { childSpawned: true, stdoutBytes: 120, stderrBytes: 4, lastOutputAt: 1_000, lastEventType: 'system' };
    const stop = startLlmHeartbeat({
      intervalMs: 50, startedAt: 1_000, now: () => clock, getObservation: () => obs,
      emit: (name, data) => events.push({ name, data }), log: () => {},
    });
    clock = 1_050;
    vi.advanceTimersByTime(50);
    obs = { ...obs, stdoutBytes: 300, lastOutputAt: 1_060, lastEventType: 'assistant' };
    clock = 1_100;
    vi.advanceTimersByTime(50);
    stop();
    expect(events.map((e) => e.name)).toEqual(['plan.llm.heartbeat', 'plan.llm.heartbeat']);
    expect(events[0].data).toMatchObject({ elapsedMs: 50, stdoutBytes: 120, stderrBytes: 4, msSinceLastOutput: 50, lastEventType: 'system' });
    expect(events[1].data).toMatchObject({ elapsedMs: 100, stdoutBytes: 300, msSinceLastOutput: 40, lastEventType: 'assistant' });
    expect(LLM_HEARTBEAT_INTERVAL_MS).toBeGreaterThan(0);
    expect(LLM_HEARTBEAT_INTERVAL_MS).toBeLessThanOrEqual(60_000);
  });

  it('emits no heartbeat after the call settles and leaves no pending timer', () => {
    vi.useFakeTimers();
    const events = [];
    const stop = startLlmHeartbeat({
      intervalMs: 50, startedAt: 0, now: () => 0, getObservation: () => null,
      emit: (name) => events.push(name), log: () => {},
    });
    vi.advanceTimersByTime(50);
    stop();
    vi.advanceTimersByTime(500);
    expect(events).toEqual(['plan.llm.heartbeat']);
    expect(vi.getTimerCount()).toBe(0);
    const src = read('packages/mcp-rks/src/llm/planner.mjs');
    expect(src).toMatch(/startLlmHeartbeat\(/);
    expect(src).toContain('onObservation');
  });

  it('hands { stdoutBytes, lastOutputAt, at } to onBeat once per beat', () => {
    vi.useFakeTimers();
    let clock = 1_000;
    const beats = [];
    const stop = startLlmHeartbeat({
      intervalMs: 50, startedAt: 1_000, now: () => clock,
      getObservation: () => ({ childSpawned: true, stdoutBytes: 77, stderrBytes: 0, lastOutputAt: 1_020, lastEventType: 'system' }),
      emit: () => {}, log: () => {}, onBeat: (p) => beats.push(p),
    });
    clock = 1_050;
    vi.advanceTimersByTime(50);
    clock = 1_100;
    vi.advanceTimersByTime(50);
    stop();
    expect(beats).toEqual([
      { stdoutBytes: 77, lastOutputAt: 1_020, at: 1_050 },
      { stdoutBytes: 77, lastOutputAt: 1_020, at: 1_100 },
    ]);
  });

  it('RKS_LLM_HEARTBEAT_MS overrides the interval only within 1..60000 ms', () => {
    expect(resolveLlmHeartbeatIntervalMs({ RKS_LLM_HEARTBEAT_MS: '10' })).toBe(10);
    expect(resolveLlmHeartbeatIntervalMs({})).toBe(LLM_HEARTBEAT_INTERVAL_MS);
    expect(resolveLlmHeartbeatIntervalMs({ RKS_LLM_HEARTBEAT_MS: '600000' })).toBe(LLM_HEARTBEAT_INTERVAL_MS);
    expect(resolveLlmHeartbeatIntervalMs({ RKS_LLM_HEARTBEAT_MS: 'abc' })).toBe(LLM_HEARTBEAT_INTERVAL_MS);
  });
});

describe('planner timeout observed state', () => {
  it('the llm_timeout result carries the child observed state with a bounded scrubbed stderrTail', () => {
    const state = buildLlmTimeoutObservedState(
      { childSpawned: true, stdoutBytes: 0, stderrBytes: 4100, lastOutputAt: null, lastEventType: null, stderrTail: 'x'.repeat(4000) + ' key ' + SECRET },
      { startedAt: 1_000, now: () => 901_500 },
    );
    expect(state).toMatchObject({ childSpawned: true, stdoutBytes: 0, lastEventType: null, elapsedMs: 900_500, msSinceLastOutput: 900_500 });
    expect(state.stderrTail.length).toBeLessThanOrEqual(500);
    expect(state.stderrTail).not.toContain(SECRET);
  });

  it('the worker log and plan.failed telemetry carry the same observed state as the result', () => {
    const result = { reason: 'llm_timeout', childSpawned: true, stdoutBytes: 7, msSinceLastOutput: 899_000, lastEventType: 'system', stderrTail: 'tail', elapsedMs: 900_100 };
    expect(llmTimeoutEvidence(result)).toEqual({
      childSpawned: true, stdoutBytes: 7, msSinceLastOutput: 899_000, lastEventType: 'system', stderrTail: 'tail', elapsedMs: 900_100,
    });
    const src = read('packages/mcp-rks/src/server/planner.mjs');
    expect((src.match(/llmTimeoutEvidence\(/g) || []).length).toBeGreaterThanOrEqual(2);
  });

  it('the timeout result and log line include the measured elapsedMs', () => {
    const msg = buildLlmTimeoutMessage({ timeoutMs: 900_000, promptLength: 98_832, elapsedMs: 912_345 });
    expect(msg).toContain('900000');
    expect(msg).toContain('912345');
    const state = buildLlmTimeoutObservedState(null, { startedAt: 0, now: () => 912_345 });
    expect(state).toMatchObject({ childSpawned: false, elapsedMs: 912_345 });
  });

  it('a no-spawn observation becomes childSpawned false and noSpawnPath on timeout and catch-path results', () => {
    const state = buildLlmTimeoutObservedState({ childSpawned: false, path: 'cooldown' }, { startedAt: 0, now: () => 10 });
    expect(state).toMatchObject({ childSpawned: false, noSpawnPath: 'cooldown', elapsedMs: 10 });
    expect(noSpawnEvidence({ childSpawned: false, path: 'busy' })).toEqual({ childSpawned: false, noSpawnPath: 'busy' });
    expect(noSpawnEvidence({ childSpawned: true, stdoutBytes: 1 })).toEqual({});
    expect(noSpawnEvidence(null)).toEqual({});
    expect(llmTimeoutEvidence({ reason: 'llm_timeout', ...state })).toMatchObject({ childSpawned: false, noSpawnPath: 'cooldown' });
  });

  it('the observed state survives processLlmResult and buildLlmTimeoutFailure into the review failure payload', () => {
    const observed = { childSpawned: true, stdoutBytes: 7, stderrBytes: 3, msSinceLastOutput: 899_000, lastEventType: 'system', stderrTail: 'tail', elapsedMs: 900_100 };
    const { status, debug } = processLlmResult({ status: 'error', error: 'timed out', reason: 'llm_timeout', timeoutMs: 900_000, promptLength: 10, ...observed });
    expect(debug).toMatchObject({ reason: 'llm_timeout', ...observed });
    const failure = buildLlmTimeoutFailure({ llmStatus: status, llmDebug: debug });
    expect(failure).toMatchObject({ ok: false, reason: 'llm_timeout', ...observed });
    expect(buildMarkerUpdate(failure, { now: NOW })).toMatchObject({ reason: 'llm_timeout', ...observed });
    const noSpawn = processLlmResult({ status: 'error', error: 'refused', childSpawned: false, noSpawnPath: 'unavailable' });
    expect(noSpawn.debug).toMatchObject({ childSpawned: false, noSpawnPath: 'unavailable' });
  });
});

describe('one-shot adapter observations', () => {
  it('an aborted run carries runChild observations out to the planner timeout result', async () => {
    const child = fakeChild();
    child.kill = vi.fn(() => {
      setImmediate(() => { child.emit('exit', null, 'SIGINT'); child.emit('close', null, 'SIGINT'); });
      return true;
    });
    const spawnImpl = vi.fn(() => {
      setImmediate(() => {
        child.stdout.emit('data', Buffer.from(INIT_LINE));
        child.stderr.emit('data', Buffer.from('warming up'));
      });
      return child;
    });
    const { backend } = oneShot({ spawnImpl });
    const seen = [];
    const ac = new AbortController();
    const pending = backend.complete(REQUEST({ signal: ac.signal, onObservation: (o) => seen.push(o) }));
    await new Promise((r) => setTimeout(r, 25));
    ac.abort();
    const err = await pending.catch((e) => e);
    expect(err.name).toBe('AbortError');
    expect(err.observations).toMatchObject({
      childSpawned: true, stdoutBytes: Buffer.byteLength(INIT_LINE), lastEventType: 'system', exitCode: null, signal: 'SIGINT',
    });
    expect(err.observations.stderrTail).toContain('warming up');
    expect(seen.some((o) => o.stdoutBytes === Buffer.byteLength(INIT_LINE))).toBe(true);
  }, 15_000);

  it('a no-spawn path records childSpawned false and names the path', async () => {
    const spawnImpl = vi.fn(() => fakeChild());
    const { backend, gate } = oneShot({ spawnImpl });
    expect(gate.tryAcquire()).toBe(true);
    const seen = [];
    await backend.complete(REQUEST({ onObservation: (o) => seen.push(o) }));
    gate.release();
    expect(spawnImpl).not.toHaveBeenCalled();
    expect(seen).toContainEqual(expect.objectContaining({ childSpawned: false, path: 'busy' }));
  });
});

const failureLines = (spy) => spy.mock.calls.map((c) => c.map(String).join(' ')).filter((l) => l.includes('stderrTail'));

describe('one-shot adapter failure classification', () => {
  it('a classified failure logs one line with reason, exitCode, signal, timedOut, stdout bytes and a scrubbed stderr tail', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const spawnImpl = vi.fn(() => {
      const child = fakeChild();
      setImmediate(() => {
        child.stdout.emit('data', Buffer.from(INIT_LINE));
        child.stderr.emit('data', Buffer.from('y'.repeat(900) + ' fatal ' + SECRET));
        child.emit('exit', 2, null);
        child.emit('close', 2, null);
      });
      return child;
    });
    const { backend } = oneShot({ spawnImpl });
    await backend.complete(REQUEST()).catch(() => null);
    const lines = failureLines(errSpy);
    expect(lines).toHaveLength(1);
    expect(['reason', 'exitCode', 'signal', 'timedOut', 'stdoutBytes'].filter((k) => !lines[0].includes(k))).toEqual([]);
    const fields = JSON.parse(lines[0].slice(lines[0].indexOf('{')));
    expect(fields).toMatchObject({ reason: 'cli_error', exitCode: 2, timedOut: false, stdoutBytes: Buffer.byteLength(INIT_LINE) });
    expect(fields.stderrTail.length).toBeLessThanOrEqual(500);
    expect(fields.stderrTail).toContain('fatal');
    expect(lines[0]).not.toContain(SECRET);
    expect(lines[0]).not.toContain('fell back');
  }, 15_000);

  it('a successful run logs no failure line', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const OK_LINE = JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'ok', usage: { input_tokens: 1, output_tokens: 1 } }) + '\n';
    const spawnImpl = vi.fn(() => {
      const child = fakeChild();
      setImmediate(() => {
        child.stdout.emit('data', Buffer.from(INIT_LINE + OK_LINE));
        child.emit('exit', 0, null);
        child.emit('close', 0, null);
      });
      return child;
    });
    const { backend } = oneShot({ spawnImpl });
    await backend.complete(REQUEST());
    expect(spawnImpl).toHaveBeenCalledTimes(1);
    expect(failureLines(errSpy)).toEqual([]);
  }, 15_000);

  it('an auth failure is recorded with a distinct auth reason, not as a timeout', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const spawnImpl = vi.fn(() => {
      const child = fakeChild();
      setImmediate(() => {
        child.stdout.emit('data', Buffer.from('Not logged in · Please run /login\n'));
        child.emit('exit', 1, null);
        child.emit('close', 1, null);
      });
      return child;
    });
    const { backend } = oneShot({ spawnImpl });
    const res = await backend.complete(REQUEST());
    expect(res.backendFallback).toMatchObject({ reason: 'auth' });
    const lines = failureLines(errSpy);
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0].slice(lines[0].indexOf('{'))).reason).toBe('auth');
    expect(lines[0]).not.toMatch(/reason\W+timeout/);
    expect(lines[0]).not.toContain('llm_timeout');
  }, 15_000);

  it('Not logged in on stderr is classified as auth', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const spawnImpl = vi.fn(() => {
      const child = fakeChild();
      setImmediate(() => {
        child.stderr.emit('data', Buffer.from('Error: Not logged in · Please run /login\n'));
        child.emit('exit', 1, null);
        child.emit('close', 1, null);
      });
      return child;
    });
    const { backend } = oneShot({ spawnImpl });
    const res = await backend.complete(REQUEST());
    expect(res.backendFallback).toMatchObject({ reason: 'auth' });
    const lines = failureLines(errSpy);
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0].slice(lines[0].indexOf('{'))).reason).toBe('auth');
  }, 15_000);

  it('a stream-json auth retry error is logged with the auth reason', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const RETRY_LINE = JSON.stringify({ type: 'system', subtype: 'api_retry', error: 'authentication_failed' }) + '\n';
    const FAILED_LINE = JSON.stringify({ type: 'result', subtype: 'error_during_execution', is_error: true, result: '' }) + '\n';
    const spawnImpl = vi.fn(() => {
      const child = fakeChild();
      setImmediate(() => {
        child.stdout.emit('data', Buffer.from(INIT_LINE + RETRY_LINE + FAILED_LINE));
        child.emit('exit', 1, null);
        child.emit('close', 1, null);
      });
      return child;
    });
    const { backend } = oneShot({ spawnImpl });
    const res = await backend.complete(REQUEST());
    expect(res.backendFallback).toMatchObject({ reason: 'auth' });
    const lines = failureLines(errSpy);
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0].slice(lines[0].indexOf('{'))).reason).toBe('auth');
  }, 15_000);
});

describe('rks_plan_review progress and failure fields', () => {
  it('the llm_timeout failure response includes the observed-state fields', () => {
    const update = buildMarkerUpdate({
      ok: false, reason: 'llm_timeout', error: 'timed out', childSpawned: true, stdoutBytes: 0, stderrBytes: 12,
      msSinceLastOutput: 900_000, lastEventType: 'system', stderrTail: 'tail', elapsedMs: 900_400,
    }, { now: NOW });
    expect(update).toMatchObject({
      done: true, ok: false, reason: 'llm_timeout', childSpawned: true, stdoutBytes: 0, stderrBytes: 12,
      msSinceLastOutput: 900_000, lastEventType: 'system', stderrTail: 'tail', elapsedMs: 900_400,
    });
  });

  it('the planning response reports msSinceLastOutput and stdoutBytes from the latest observation', () => {
    const p = buildPlanningProgress({ progress: { stdoutBytes: 10, lastOutputAt: 5_000, at: 7_000 } }, { now: () => 8_000 });
    expect(p).toMatchObject({ msSinceLastOutput: 3_000, stdoutBytes: 10 });
    expect(read('packages/mcp-rks/src/server/handlers/planner.mjs')).toContain('buildPlanningProgress(');
  });

  it('the planning response states no observation is available when none was published', () => {
    const p = buildPlanningProgress({ pid: 4242 }, { now: () => 8_000 });
    expect(p).toMatchObject({ msSinceLastOutput: null, stdoutBytes: null });
    expect(p.progressNote).toMatch(/no progress observation/i);
    expect(read('packages/mcp-rks/src/server/handlers/planner.mjs')).toContain('workerPid: marker.pid');
  });
});

describe('progress publication to the pending-plan marker', () => {
  it("a beat's progress is written to the owned marker and another run's marker stays byte-identical", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rks-progress-sink-'));
    try {
      const base = { planKey: 'k', projectId: 'p', problemId: 'backlog.x', startedAt: 1, pid: 4242 };
      const owned = path.join(dir, 'owned.json');
      const other = path.join(dir, 'other.json');
      fs.writeFileSync(owned, JSON.stringify(buildPendingPlanMarker({ ...base, runId: 'run-A' })));
      fs.writeFileSync(other, JSON.stringify(buildPendingPlanMarker({ ...base, runId: 'run-B' })));
      const otherBefore = fs.readFileSync(other, 'utf8');
      const progress = { stdoutBytes: 77, lastOutputAt: 1_020, at: 1_050 };
      const written = createMarkerProgressSink({ markerPath: owned, runId: 'run-A' })(progress);
      const superseded = createMarkerProgressSink({ markerPath: other, runId: 'run-A' })(progress);
      expect(written.outcome).toBe('written');
      expect(superseded.outcome).toBe('superseded');
      const marker = JSON.parse(fs.readFileSync(owned, 'utf8'));
      expect(marker.progress).toEqual(progress);
      expect(marker.done).not.toBe(true);
      expect(buildPlanningProgress(marker, { now: () => 1_100 })).toMatchObject({ msSinceLastOutput: 80, stdoutBytes: 77 });
      expect(fs.readFileSync(other, 'utf8')).toBe(otherBefore);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('the plan worker installs a progress sink bound to its own marker and run', () => {
    const worker = read('packages/mcp-rks/bin/plan-worker.mjs');
    expect(worker).toContain('setLlmProgressSink(');
    expect(worker).toContain('createMarkerProgressSink(');
    expect(read('packages/mcp-rks/src/llm/planner.mjs')).toMatch(/export function setLlmProgressSink\(/);
  });
});

describe('plan worker log', () => {
  it('every worker-log line begins with an ISO-8601 timestamp', () => {
    const error = vi.fn();
    const warn = vi.fn();
    const target = { error, warn };
    installIsoTimestamps(target, () => Date.UTC(2026, 11, 7, 15, 15, 52));
    target.error('[plan-worker] Starting plan generation', { pid: 1 });
    target.warn('[project] config fallback');
    target.error(new Error('boom'));
    expect(error.mock.calls[0][0]).toBe('2026-12-07T15:15:52.000Z [plan-worker] Starting plan generation');
    expect(error.mock.calls[0][1]).toEqual({ pid: 1 });
    expect(warn.mock.calls[0][0]).toBe('2026-12-07T15:15:52.000Z [project] config fallback');
    expect(error.mock.calls[1][0]).toBe('2026-12-07T15:15:52.000Z');
    expect(error.mock.calls[1][1]).toBeInstanceOf(Error);
    expect(read('packages/mcp-rks/bin/plan-worker.mjs')).toMatch(/^installIsoTimestamps\(console/m);
  });

  it('the runLlmPlanner completion line includes the error text when status is error', () => {
    const errLine = formatRunLlmPlannerCompletion({ status: 'error', error: 'planner JSON parse failed' });
    expect(errLine).toContain('error');
    expect(errLine).toContain('planner JSON parse failed');
    expect(formatRunLlmPlannerCompletion({ status: 'ok' })).not.toContain('undefined');
    expect(read('packages/mcp-rks/src/server/planner-llm.mjs')).toContain('formatRunLlmPlannerCompletion(llmResult)');
  });

  it.skipIf(process.platform === 'win32')('records the claude binary as invoked, its resolved absolute path and the node binary once per call', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rks-claude-bin-'));
    try {
      const bin = path.join(dir, 'claude');
      fs.writeFileSync(bin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
      const info = describeClaudeCliBinaries({ env: { PATH: dir }, execPath: process.execPath });
      expect(info).toEqual({ invoked: 'claude', resolvedPath: bin, node: process.execPath });
      const custom = describeClaudeCliBinaries({ env: { PATH: dir, RKS_CLAUDE_BIN: bin }, execPath: process.execPath });
      expect(custom.invoked).toBe(bin);
      expect(custom.resolvedPath).toBe(bin);
      expect(describeClaudeCliBinaries({ env: { PATH: path.join(dir, 'missing') }, execPath: 'node-x' }).resolvedPath).toBeNull();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('the one-shot adapter logs the binaries line exactly once per claude-cli call', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const OK_LINE = JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'ok', usage: { input_tokens: 1, output_tokens: 1 } }) + '\n';
    const spawnImpl = vi.fn(() => {
      const child = fakeChild();
      setImmediate(() => {
        child.stdout.emit('data', Buffer.from(INIT_LINE + OK_LINE));
        child.emit('exit', 0, null);
        child.emit('close', 0, null);
      });
      return child;
    });
    const binLines = () => errSpy.mock.calls.map((c) => c.map(String).join(' ')).filter((l) => l.includes('resolvedPath'));
    const { backend } = oneShot({ spawnImpl });
    await backend.complete(REQUEST());
    expect(spawnImpl).toHaveBeenCalledTimes(1);
    expect(binLines()).toHaveLength(1);
    const line = binLines()[0];
    expect(JSON.parse(line.slice(line.indexOf('{')))).toEqual({ invoked: 'claude', resolvedPath: null, node: process.execPath });
    expect(line).not.toContain('stderrTail');
    expect(line).not.toContain('stdoutEnded');
    await backend.complete(REQUEST());
    expect(spawnImpl).toHaveBeenCalledTimes(2);
    expect(binLines()).toHaveLength(2);
  }, 15_000);

  it('plan-worker installs ISO timestamps before the console.log redirect and dotenv.config, without importing planner-llm.mjs', () => {
    const src = read('packages/mcp-rks/bin/plan-worker.mjs');
    const installAt = src.search(/^installIsoTimestamps\(console\);/m);
    const redirectAt = src.indexOf('console.log = ');
    const dotenvAt = src.indexOf('dotenv.config(');
    const firstLogAt = src.indexOf('[plan-worker]');
    expect([installAt, redirectAt, dotenvAt, firstLogAt].every((i) => i > -1)).toBe(true);
    expect(installAt).toBeLessThan(redirectAt);
    expect(installAt).toBeLessThan(dotenvAt);
    expect(installAt).toBeLessThan(firstLogAt);
    expect(src).toMatch(/^import \{ installIsoTimestamps \} from ['"]\.\.\/src\/shared\/iso-timestamps\.mjs['"];/m);
    expect(src).not.toMatch(/import\(\s*['"]\.\.\/src\/server\/planner-llm\.mjs['"]\s*\)/);
    expect(src).not.toMatch(/^import[^\n]*planner-llm\.mjs/m);
    expect(src).not.toMatch(/^\s*import\s[^;]*clients\.mjs/m);
  });
});

describe('platform neutrality', () => {
  it('the changed sources contain no /proc reference or Linux-only process API', () => {
    const files = [
      'packages/mcp-rks/src/llm/claude-cli/transport.mjs',
      'packages/mcp-rks/src/llm/claude-cli/oneshot.mjs',
      'packages/mcp-rks/src/llm/planner.mjs',
      'packages/mcp-rks/src/server/planner-llm.mjs',
      'packages/mcp-rks/src/server/plan-marker.mjs',
      'packages/mcp-rks/bin/plan-worker.mjs',
      'packages/mcp-rks/src/server/handlers/planner.mjs',
      'packages/mcp-rks/src/server/planner.mjs',
    ];
    const offenders = files.filter((f) => /\/proc\b|prctl|PR_SET_PDEATHSIG/.test(read(f)));
    expect(files).toHaveLength(8);
    expect(offenders).toEqual([]);
  });
});
