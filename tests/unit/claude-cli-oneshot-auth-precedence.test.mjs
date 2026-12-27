/**
 * Witness for backlog.fix.claude-cli-oneshot-not-logged-in-before-rate-limit-text.
 *
 * classifyOneShotFailure orders its failure checks as: structured rate-limit evidence (a rejected
 * rate_limit_event or a rate_limit retry error), then auth (an auth retry error or Not logged in on
 * stdout/stderr), then the result-detail text heuristic. buildOneShotFailureEvidence stays well formed
 * when the run fields are null (timeout, spawn_failed).
 */
import { describe, it, expect } from 'vitest';
import { classifyOneShotFailure, buildOneShotFailureEvidence } from '../../packages/mcp-rks/src/llm/claude-cli/oneshot.mjs';

const NOT_LOGGED_IN = 'Not logged in · Please run /login\n';
const RESETS_AT = 1_800_000_600;
const base = { spawnError: null, timedOut: false, timeoutMs: 1000 };

function stream(result, { retries = [], rateLimit = null } = {}) {
  return { init: null, retries, result, rateLimit, malformedLines: 0 };
}

function failed(text) {
  return { type: 'result', subtype: 'error_during_execution', is_error: true, result: text };
}

describe('classifyOneShotFailure auth precedence', () => {
  it('exit 0 with no result event and Not logged in on stdout is auth', () => {
    const r = classifyOneShotFailure({ ...base, exitCode: 0, stream: stream(null), stdout: NOT_LOGGED_IN, stderr: '' });
    expect(r.reason).toBe('auth');
  });

  it('a rate limit result detail with Not logged in on stderr is auth', () => {
    const r = classifyOneShotFailure({
      ...base,
      exitCode: 1,
      stream: stream(failed('API Error: rate limit exceeded')),
      stdout: '',
      stderr: `Error: ${NOT_LOGGED_IN}`,
    });
    expect(r.reason).toBe('auth');
    expect(r).not.toHaveProperty('resetsAt');
  });

  it('a limit reached result detail with an authentication_failed retry is auth', () => {
    const r = classifyOneShotFailure({
      ...base,
      exitCode: 1,
      stream: stream(failed('usage limit reached'), { retries: [{ error: 'authentication_failed' }] }),
      stdout: '',
      stderr: '',
    });
    expect(r.reason).toBe('auth');
  });

  it('a rejected rate_limit_event with Not logged in on stdout stays rate_limit with resetsAt', () => {
    const r = classifyOneShotFailure({
      ...base,
      exitCode: 1,
      stream: stream(failed(''), { rateLimit: { status: 'rejected', resetsAt: RESETS_AT } }),
      stdout: NOT_LOGGED_IN,
      stderr: '',
    });
    expect(r.reason).toBe('rate_limit');
    expect(r.resetsAt).toBe(RESETS_AT);
  });

  it('a rate_limit retry error with Not logged in on stdout stays rate_limit', () => {
    const r = classifyOneShotFailure({
      ...base,
      exitCode: 1,
      stream: stream(failed(''), { retries: [{ error: 'rate_limit' }] }),
      stdout: NOT_LOGGED_IN,
      stderr: '',
    });
    expect(r.reason).toBe('rate_limit');
    expect(r).not.toHaveProperty('resetsAt');
  });

  it('a usage limit reached result detail without Not logged in is rate_limit', () => {
    const r = classifyOneShotFailure({ ...base, exitCode: 1, stream: stream(failed('usage limit reached')), stdout: '', stderr: '' });
    expect(r.reason).toBe('rate_limit');
  });
});

describe('buildOneShotFailureEvidence with null run fields', () => {
  it('a timeout failure yields null exitCode and signal, timedOut true, zero stdout bytes and an empty tail', () => {
    const failure = classifyOneShotFailure({ ...base, timedOut: true, exitCode: null, stream: stream(null) });
    expect(failure.reason).toBe('timeout');
    const ev = buildOneShotFailureEvidence(failure, { exitCode: null, signal: null, timedOut: true, stdout: '', stderr: '' });
    expect(ev).toStrictEqual({ reason: 'timeout', exitCode: null, signal: null, timedOut: true, stdoutBytes: 0, stderrTail: '' });
    expect(JSON.parse(JSON.stringify(ev))).toStrictEqual(ev);
  });

  it('a spawn_failed failure yields null exitCode and signal, timedOut false, zero stdout bytes and an empty tail', () => {
    const failure = classifyOneShotFailure({ ...base, spawnError: new Error('spawn claude ENOENT'), exitCode: null, stream: stream(null) });
    expect(failure.reason).toBe('spawn_failed');
    const ev = buildOneShotFailureEvidence(failure, { exitCode: null, signal: null, timedOut: false, stdout: '', stderr: '' });
    expect(ev).toStrictEqual({ reason: 'spawn_failed', exitCode: null, signal: null, timedOut: false, stdoutBytes: 0, stderrTail: '' });
    expect(JSON.parse(JSON.stringify(ev))).toStrictEqual(ev);
  });
});
