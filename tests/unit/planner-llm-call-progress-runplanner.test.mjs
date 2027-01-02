/**
 * backlog.fix.planner-llm-call-progress-and-timeout-evidence.heartbeat-and-timeout-state
 * runLlmPlanner-level wiring: callOnce passes onObservation to the backend, keeps the latest
 * observation, puts it (or the no-spawn path) on the llm_timeout and catch-path results, runs the
 * heartbeat at RKS_LLM_HEARTBEAT_MS and hands each beat to the installed progress sink.
 * No network, no LLM, no subprocess: loadEnv and resolveBackend are stubbed, DEFAULT_LLM_TIMEOUT_MS
 * is 50 ms and the race runs on vi fake timers (the harness of planner-llm-timeout-terminal.test.mjs).
 * Its own file because vi.mock of clients.mjs and backend.mjs is file-wide. No Linux-only facility.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const h = vi.hoisted(() => ({ complete: vi.fn() }));

vi.mock('../../packages/mcp-rks/src/llm/clients.mjs', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    DEFAULT_LLM_TIMEOUT_MS: 50,
    loadEnv: () => ({ provider: 'anthropic', model: 'claude-fixture', anthropicKey: 'fixture-key', openaiKey: null }),
  };
});

vi.mock('../../packages/mcp-rks/src/llm/backend.mjs', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, resolveBackend: () => ({ id: 'anthropic', complete: (args) => h.complete(args) }) };
});

import { runLlmPlanner, setLlmProgressSink } from '../../packages/mcp-rks/src/llm/planner.mjs';

const TIMEOUT_MS = 50;
const REQUIREMENTS = ['## Problem', '', 'Fixture.', '', '## Acceptance Criteria', '', '- [ ] x', ''].join('\n');
const SPAWNED = { childSpawned: true, stdoutBytes: 42, stderrBytes: 7, lastEventType: 'system', stderrTail: 'warming up' };
const savedSkip = process.env.RKS_SKIP_LLM;
const savedMode = process.env.RKS_PLANNER_MODE;
const savedBeat = process.env.RKS_LLM_HEARTBEAT_MS;
let root;

function restoreEnv(name, saved) {
  if (saved === undefined) delete process.env[name];
  else process.env[name] = saved;
}

/** A backend call that never settles on its own; it rejects only when its signal aborts. */
function hangUntilAborted(args) {
  return new Promise((_, reject) => {
    args.signal.addEventListener('abort', () => {
      const err = new Error('aborted by planner');
      err.name = 'AbortError';
      reject(err);
    });
  });
}

function startPlan() {
  return runLlmPlanner({
    requirements: REQUIREMENTS,
    fullRequirements: REQUIREMENTS,
    context: '',
    editableTargets: [{ path: 'src/a.mjs', summary: 'existing', content: 'export const a = 1;\n' }],
    runFolder: path.join(root, '.rks', 'runs', 'fixture'),
    useReplay: false,
    llmContext: { projectId: 'fixture', problemId: 'backlog.test-story' },
  });
}

/** Drive startPlan() on the fake clock in TIMEOUT_MS steps (bounded) until it settles. */
async function plan() {
  let settled = false;
  const pending = startPlan().finally(() => { settled = true; });
  for (let step = 0; step < 10 && !settled; step++) await vi.advanceTimersByTimeAsync(TIMEOUT_MS);
  return pending;
}

beforeEach(() => {
  delete process.env.RKS_SKIP_LLM;
  delete process.env.RKS_PLANNER_MODE;
  process.env.RKS_LLM_HEARTBEAT_MS = '10';
  h.complete.mockReset();
  vi.useFakeTimers();
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'rks-planner-progress-'));
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  fs.writeFileSync(path.join(root, 'src', 'a.mjs'), 'export const a = 1;\n');
  fs.mkdirSync(path.join(root, '.rks', 'runs', 'fixture'), { recursive: true });
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  setLlmProgressSink(null);
  vi.useRealTimers();
  vi.restoreAllMocks();
  restoreEnv('RKS_SKIP_LLM', savedSkip);
  restoreEnv('RKS_PLANNER_MODE', savedMode);
  restoreEnv('RKS_LLM_HEARTBEAT_MS', savedBeat);
  try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ }
});

describe('runLlmPlanner observed state (mocked backend)', () => {
  it('the llm_timeout result carries the observed child state and a measured elapsedMs, and no timer remains', async () => {
    h.complete.mockImplementation((args) => {
      args.onObservation({ ...SPAWNED, lastOutputAt: Date.now() });
      return hangUntilAborted(args);
    });
    const result = await plan();
    expect(result.reason).toBe('llm_timeout');
    expect(result).toMatchObject({ childSpawned: true, stdoutBytes: 42, lastEventType: 'system' });
    expect(result.stderrTail).toContain('warming up');
    expect(typeof result.elapsedMs).toBe('number');
    expect(result.elapsedMs).toBeGreaterThanOrEqual(TIMEOUT_MS);
    expect(result.noSpawnPath).toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a no-spawn observation followed by the race timeout puts childSpawned false and noSpawnPath on the llm_timeout result', async () => {
    h.complete.mockImplementation((args) => {
      args.onObservation({ childSpawned: false, path: 'busy' });
      return hangUntilAborted(args);
    });
    const result = await plan();
    expect(result.reason).toBe('llm_timeout');
    expect(result).toMatchObject({ childSpawned: false, noSpawnPath: 'busy' });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a no-spawn observation followed by a rejection puts childSpawned false and noSpawnPath on the failure result', async () => {
    h.complete.mockImplementation(async (args) => {
      args.onObservation({ childSpawned: false, path: 'unavailable' });
      throw new Error('claude-cli unavailable and api refused');
    });
    const result = await startPlan();
    expect(result.status).toBe('error');
    expect(result.reason).not.toBe('llm_timeout');
    expect(result.error).toContain('claude-cli unavailable');
    expect(result).toMatchObject({ childSpawned: false, noSpawnPath: 'unavailable' });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('observations carried on the aborted call\'s AbortError reach the llm_timeout result', async () => {
    h.complete.mockImplementation((args) => {
      args.onObservation({ ...SPAWNED, lastOutputAt: Date.now() });
      return new Promise((_, reject) => {
        args.signal.addEventListener('abort', () => {
          const err = new Error('claude-cli one-shot aborted');
          err.name = 'AbortError';
          // Settle-time values, present only on err.observations (never reported through onObservation).
          err.observations = { ...SPAWNED, stdoutBytes: 99, stderrTail: 'settled tail', lastEventType: 'assistant', exitCode: null, signal: 'SIGINT' };
          reject(err);
        });
      });
    });
    const result = await plan();
    expect(result.reason).toBe('llm_timeout');
    expect(result).toMatchObject({ childSpawned: true, stdoutBytes: 99, lastEventType: 'assistant' });
    expect(result.stderrTail).toContain('settled tail');
    expect(result.elapsedMs).toBeGreaterThanOrEqual(TIMEOUT_MS);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('each heartbeat beat hands the latest progress to the installed progress sink', async () => {
    const sink = vi.fn();
    setLlmProgressSink(sink);
    h.complete.mockImplementation((args) => {
      args.onObservation({ ...SPAWNED, lastOutputAt: Date.now() });
      return hangUntilAborted(args);
    });
    const result = await plan();
    expect(result.reason).toBe('llm_timeout');
    expect(sink).toHaveBeenCalled();
    expect(sink.mock.calls[0][0]).toMatchObject({ stdoutBytes: 42 });
    expect(typeof sink.mock.calls[0][0].at).toBe('number');
    expect(typeof sink.mock.calls[0][0].lastOutputAt).toBe('number');
  });
});
