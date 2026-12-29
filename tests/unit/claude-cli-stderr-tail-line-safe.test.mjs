/**
 * backlog.fix.claude-cli-stderr-tail-secret-fragment: a secret cut by runChild's rolling stderr
 * tail must not survive downstream scrubbing as an unrecognized fragment. Real node children, so
 * the tests are portable (no shell, no platform-specific process API).
 */
import { describe, it, expect, beforeAll, afterEach, vi } from 'vitest';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startLlmHeartbeat, buildLlmTimeoutObservedState } from '../../packages/mcp-rks/src/llm/planner.mjs';
import { buildOneShotFailureEvidence } from '../../packages/mcp-rks/src/llm/claude-cli/oneshot.mjs';
import {
  runChild, lineSafeStderrTail, PROGRESS_STDERR_TAIL_CHARS, STDERR_TAIL_WITHHELD_MARKER,
} from '../../packages/mcp-rks/src/llm/claude-cli/transport.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const SECRET = ['sk-ant-api03-', 'Z'.repeat(48)].join('');
const FRAGMENT = 'Z'.repeat(8);
// The secret's line ends 1 + (PROGRESS_STDERR_TAIL_CHARS - 30) + 1 characters before the end of
// the stream, so the raw rolling window keeps only the last 28 characters of the secret (all Z).
const TAIL_AFTER_CUT_LINE = 'y'.repeat(PROGRESS_STDERR_TAIL_CHARS - 30) + '\n';
const STRADDLE_STREAM = 'x'.repeat(3000) + ' key ' + SECRET + '\n' + TAIL_AFTER_CUT_LINE;
const SHORT_STREAM = 'first line\nsecond line without a newline';
// Longer than the rolling window, with no newline anywhere, so the cut window holds no line boundary.
const NO_NEWLINE_STREAM = 'x'.repeat(3000) + ' key ' + SECRET;
const CHILD_ENV = { ...process.env, NODE_NO_WARNINGS: '1' };
delete CHILD_ENV.NODE_OPTIONS;

afterEach(() => {
  vi.useRealTimers();
});

async function observeStderr(stream) {
  const observations = [];
  const run = await runChild({
    binary: process.execPath,
    args: ['-e', 'process.stderr.write(' + JSON.stringify(stream) + ');'],
    cwd: ROOT, env: CHILD_ENV, input: '', timeoutMs: 15_000,
    onProgress: (o) => observations.push(o),
  });
  return { run, last: observations.length > 0 ? observations[observations.length - 1] : null };
}

describe('lineSafeStderrTail', () => {
  it('returns an uncut tail unchanged', () => {
    expect(lineSafeStderrTail('partial head\nrest', false)).toBe('partial head\nrest');
    expect(lineSafeStderrTail('no newline at all', false)).toBe('no newline at all');
    expect(lineSafeStderrTail(null, false)).toBe('');
    expect(lineSafeStderrTail(undefined, false)).toBe('');
  });

  it('drops everything through the first newline of a cut tail', () => {
    expect(lineSafeStderrTail('ZZZZ cut secret\nsecond\nthird', true)).toBe('second\nthird');
    expect(lineSafeStderrTail('ZZZZ cut secret\n', true)).toBe(STDERR_TAIL_WITHHELD_MARKER);
  });

  it('reports a cut tail holding no newline as the withheld marker', () => {
    expect(lineSafeStderrTail('ZZZZZZZZ fragment', true)).toBe(STDERR_TAIL_WITHHELD_MARKER);
    expect(typeof STDERR_TAIL_WITHHELD_MARKER).toBe('string');
    expect(STDERR_TAIL_WITHHELD_MARKER.length).toBeGreaterThan(0);
    expect(STDERR_TAIL_WITHHELD_MARKER).not.toContain(FRAGMENT);
    expect(STDERR_TAIL_WITHHELD_MARKER).not.toContain('fragment');
    expect(STDERR_TAIL_WITHHELD_MARKER).not.toContain('sk-ant-');
    expect(STDERR_TAIL_WITHHELD_MARKER).not.toContain('Z');
  });
});

describe('runChild stderr tail across the rolling cut', () => {
  let straddle = null;
  beforeAll(async () => {
    straddle = await observeStderr(STRADDLE_STREAM);
  }, 30_000);

  it('a secret straddling the cut leaves no fragment in the observation tail', () => {
    // Positive control: the raw rolling window really does hold a cut fragment of the secret.
    const rawWindow = STRADDLE_STREAM.slice(-PROGRESS_STDERR_TAIL_CHARS);
    expect(rawWindow).toContain(FRAGMENT);
    expect(rawWindow).not.toContain('sk-ant-');
    expect(straddle.run.exitCode).toBe(0);
    expect(straddle.last).not.toBeNull();
    expect(straddle.last.settled).toBe(true);
    expect(straddle.last.stderrTail).not.toContain(FRAGMENT);
    expect(straddle.last.stderrTail).toBe(TAIL_AFTER_CUT_LINE);
  });

  it('one-shot failure evidence from that observation carries no secret fragment', () => {
    const ev = buildOneShotFailureEvidence({ reason: 'cli_error' }, straddle.run, straddle.last);
    expect(ev.reason).toBe('cli_error');
    expect(ev.stderrTail).not.toContain(FRAGMENT);
    expect(ev.stderrTail).not.toContain(SECRET);
  });

  it('planner timeout observed state from that observation carries no secret fragment', () => {
    const state = buildLlmTimeoutObservedState({ childSpawned: true, ...straddle.last }, { startedAt: 0, now: () => 1_000 });
    expect(state.childSpawned).toBe(true);
    expect(state.stderrTail).not.toContain(FRAGMENT);
    expect(state.stderrTail).not.toContain(SECRET);
  });

  it('heartbeat telemetry from that observation carries no secret fragment', () => {
    vi.useFakeTimers();
    const events = [];
    const lines = [];
    const observation = { childSpawned: true, ...straddle.last };
    const stop = startLlmHeartbeat({
      intervalMs: 50, startedAt: 0, now: () => 50, getObservation: () => observation,
      emit: (name, data) => events.push({ name, data }), log: (line) => lines.push(String(line)),
    });
    vi.advanceTimersByTime(50);
    stop();
    expect(events.map((e) => e.name)).toEqual(['plan.llm.heartbeat']);
    expect(JSON.stringify(events)).not.toContain(FRAGMENT);
    expect(lines.join('\n')).not.toContain(FRAGMENT);
  });

  it('an untruncated stderr stream reaches the observation tail byte-identical', async () => {
    expect(SHORT_STREAM.length).toBeLessThan(PROGRESS_STDERR_TAIL_CHARS);
    const short = await observeStderr(SHORT_STREAM);
    expect(short.run.exitCode).toBe(0);
    expect(short.last).not.toBeNull();
    expect(short.last.stderrTail).toBe(SHORT_STREAM);
  }, 30_000);
});

describe('runChild stderr tail cut with no newline left', () => {
  let noNewline = null;
  beforeAll(async () => {
    noNewline = await observeStderr(NO_NEWLINE_STREAM);
  }, 30_000);

  it('the settled observation tail is the withheld marker', () => {
    // Positive control: the stream is longer than the rolling window, and that window holds no newline.
    expect(NO_NEWLINE_STREAM.length).toBeGreaterThan(PROGRESS_STDERR_TAIL_CHARS);
    expect(NO_NEWLINE_STREAM.slice(-PROGRESS_STDERR_TAIL_CHARS)).not.toContain('\n');
    expect(noNewline.run.exitCode).toBe(0);
    expect(noNewline.last).not.toBeNull();
    expect(noNewline.last.settled).toBe(true);
    expect(noNewline.last.stderrTail).toBe(STDERR_TAIL_WITHHELD_MARKER);
    expect(noNewline.last.stderrTail).not.toContain(FRAGMENT);
  });

  it('one-shot failure evidence from that observation carries the withheld marker', () => {
    const ev = buildOneShotFailureEvidence({ reason: 'cli_error' }, noNewline.run, noNewline.last);
    expect(ev.reason).toBe('cli_error');
    expect(ev.stderrTail).not.toBe('');
    expect(ev.stderrTail).toBe(STDERR_TAIL_WITHHELD_MARKER);
  });

  it('planner timeout observed state from that observation carries the withheld marker', () => {
    const state = buildLlmTimeoutObservedState({ childSpawned: true, ...noNewline.last }, { startedAt: 0, now: () => 1_000 });
    expect(state.childSpawned).toBe(true);
    expect(state.stderrTail).not.toBe('');
    expect(state.stderrTail).toBe(STDERR_TAIL_WITHHELD_MARKER);
  });
});
