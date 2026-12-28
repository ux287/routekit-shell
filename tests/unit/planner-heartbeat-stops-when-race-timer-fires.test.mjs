/**
 * backlog.fix.planner-heartbeat-stops-when-race-timer-fires
 * callOnce stops its heartbeat as soon as the race timer fires, so no beat (progress-sink call or
 * plan.llm.heartbeat event) follows the timeout, even while the bounded settle wait spans several
 * heartbeat intervals. Harness of planner-llm-call-progress-runplanner.test.mjs: clients.mjs and
 * backend.mjs mocked file-wide, DEFAULT_LLM_TIMEOUT_MS 50, vi fake timers. No network, no LLM,
 * no subprocess.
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

// plan.llm.heartbeat goes through the real collector, so this file escapes the suite-wide
// mocked telemetry specifiers (UN-SHADOWED for tests/unit/telemetry-global-mock-triage.test.mjs).
vi.unmock('@routekit/telemetry');
vi.unmock('@routekit/telemetry/collector');

import { runLlmPlanner, setLlmProgressSink } from '../../packages/mcp-rks/src/llm/planner.mjs';
import { getTelemetryCollector } from '@routekit/telemetry';

const TIMEOUT_MS = 50;
const BEAT_MS = 10;
// The backend settles this long after the abort: ten heartbeat intervals inside the settle wait.
const HOLD_MS = 100;
const REQUIREMENTS = ['## Problem', '', 'Fixture.', '', '## Acceptance Criteria', '', '- [ ] x', ''].join('\n');
const SPAWNED = { childSpawned: true, stdoutBytes: 42, stderrBytes: 7, lastEventType: 'system', stderrTail: 'warming up' };
const savedSkip = process.env.RKS_SKIP_LLM;
const savedMode = process.env.RKS_PLANNER_MODE;
const savedBeat = process.env.RKS_LLM_HEARTBEAT_MS;
let root;
let sinkAt;
let beatEventAt;
let clock;

function restoreEnv(name, saved) {
  if (saved === undefined) delete process.env[name];
  else process.env[name] = saved;
}

/** A backend call that ignores the abort for HOLD_MS, then rejects with settle-time observations. */
function settleLateAfterAbort(args) {
  clock.calledAt = Date.now();
  args.onObservation({ ...SPAWNED, lastOutputAt: Date.now() });
  return new Promise((_, reject) => {
    args.signal.addEventListener('abort', () => {
      clock.abortedAt = Date.now();
      setTimeout(() => {
        const err = new Error('claude-cli one-shot aborted');
        err.name = 'AbortError';
        err.observations = { ...SPAWNED, stdoutBytes: 99, stderrTail: 'settled tail', lastEventType: 'assistant' };
        reject(err);
      }, HOLD_MS);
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
  for (let step = 0; step < 20 && !settled; step++) await vi.advanceTimersByTimeAsync(TIMEOUT_MS);
  return pending;
}

/** After the planner settled: advance well past several intervals and confirm nothing beats. */
async function expectNoBeatAfterSettle() {
  const sinkCalls = sinkAt.length;
  const beatEvents = beatEventAt.length;
  await vi.advanceTimersByTimeAsync(10 * BEAT_MS);
  expect(sinkAt.length).toBe(sinkCalls);
  expect(beatEventAt.length).toBe(beatEvents);
  expect(vi.getTimerCount()).toBe(0);
}

beforeEach(() => {
  delete process.env.RKS_SKIP_LLM;
  delete process.env.RKS_PLANNER_MODE;
  process.env.RKS_LLM_HEARTBEAT_MS = String(BEAT_MS);
  h.complete.mockReset();
  vi.useFakeTimers();
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'rks-planner-heartbeat-stop-'));
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  fs.writeFileSync(path.join(root, 'src', 'a.mjs'), 'export const a = 1;\n');
  fs.mkdirSync(path.join(root, '.rks', 'runs', 'fixture'), { recursive: true });
  vi.spyOn(console, 'error').mockImplementation(() => {});
  sinkAt = [];
  beatEventAt = [];
  clock = {};
  setLlmProgressSink(() => { sinkAt.push(Date.now()); });
  vi.spyOn(getTelemetryCollector(), 'emit').mockImplementation((type) => {
    if (type === 'plan.llm.heartbeat') beatEventAt.push(Date.now());
  });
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

describe('planner heartbeat stops when the race timer fires', () => {
  it('no progress-sink call follows the timeout while the settle wait spans heartbeat intervals', async () => {
    h.complete.mockImplementation(settleLateAfterAbort);
    const result = await plan();
    expect(result.reason).toBe('llm_timeout');
    expect(typeof clock.abortedAt).toBe('number');
    // Positive control: the heartbeat did reach the sink while the call was outstanding.
    expect(sinkAt.length).toBeGreaterThan(0);
    expect(sinkAt.filter((at) => at > clock.abortedAt)).toEqual([]);
    await expectNoBeatAfterSettle();
  });

  it('no plan.llm.heartbeat event follows the timeout while the settle wait spans heartbeat intervals', async () => {
    h.complete.mockImplementation(settleLateAfterAbort);
    const result = await plan();
    expect(result.reason).toBe('llm_timeout');
    expect(typeof clock.abortedAt).toBe('number');
    // Positive control: heartbeat events did reach the real collector's emit before the timeout.
    expect(beatEventAt.length).toBeGreaterThan(0);
    expect(beatEventAt.filter((at) => at > clock.abortedAt)).toEqual([]);
  });

  it('the llm_timeout result keeps its settle-time observations and an elapsedMs measured when the timer fired', async () => {
    h.complete.mockImplementation(settleLateAfterAbort);
    const result = await plan();
    expect(result.reason).toBe('llm_timeout');
    expect(result).toMatchObject({ childSpawned: true, stdoutBytes: 99, lastEventType: 'assistant' });
    expect(result.stderrTail).toContain('settled tail');
    expect(typeof result.elapsedMs).toBe('number');
    expect(result.elapsedMs).toBeGreaterThanOrEqual(TIMEOUT_MS);
    // Measured at firedAt: the HOLD_MS the backend spent settling after the abort is not counted.
    expect(result.elapsedMs).toBeLessThan(clock.abortedAt - clock.calledAt + HOLD_MS);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('on the success path the heartbeat reaches the progress sink while the call is outstanding and no timer remains after it settles', async () => {
    h.complete.mockImplementation(() => new Promise((resolve) => {
      setTimeout(() => resolve({ content: 'this is not json', usage: null }), 3 * BEAT_MS);
    }));
    const result = await plan();
    expect(result.reason).not.toBe('llm_timeout');
    expect(sinkAt.length).toBeGreaterThan(0);
    await expectNoBeatAfterSettle();
  });

  it('on the backend-rejection path no timer remains and no progress-sink call follows the rejection', async () => {
    h.complete.mockImplementation(() => new Promise((_, reject) => {
      setTimeout(() => {
        clock.rejectedAt = Date.now();
        reject(new Error('claude-cli unavailable and api refused'));
      }, 3 * BEAT_MS);
    }));
    const result = await plan();
    expect(result.reason).not.toBe('llm_timeout');
    expect(typeof clock.rejectedAt).toBe('number');
    expect(sinkAt.filter((at) => at > clock.rejectedAt)).toEqual([]);
    await expectNoBeatAfterSettle();
  });
});
