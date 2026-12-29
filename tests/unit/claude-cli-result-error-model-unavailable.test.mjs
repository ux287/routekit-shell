/**
 * backlog.fix.claude-cli-result-error-model-unavailable
 * A failed result event carrying error model_not_found or api_error_status 404 is classified as
 * model_unavailable by both claude-cli classifiers, not cli_error.
 */
import { describe, it, expect } from 'vitest';
import { classifyOneShotFailure } from '../../packages/mcp-rks/src/llm/claude-cli/oneshot.mjs';
import { classifyCliFailure } from '../../packages/mcp-rks/src/agents/executors/claude-cli.mjs';

const base = { spawnError: null, timedOut: false, timeoutMs: 1000, maxTurns: 2 };
function stream(result, retries = []) {
  return { init: null, retries, result, rateLimit: null, malformedLines: 0 };
}

for (const [name, classify] of [['classifyOneShotFailure', classifyOneShotFailure], ['classifyCliFailure', classifyCliFailure]]) {
  describe(name, () => {
    it('result error model_not_found is model_unavailable', () => {
      const r = classify({ ...base, exitCode: 1, stream: stream({ type: 'result', is_error: true, error: 'model_not_found', result: '' }) });
      expect(r.reason).toBe('model_unavailable');
      expect(r.error).toContain('model_not_found');
    });

    it('result api_error_status 404 is model_unavailable', () => {
      const r = classify({ ...base, exitCode: 1, stream: stream({ type: 'result', is_error: true, api_error_status: 404, result: 'not found' }) });
      expect(r.reason).toBe('model_unavailable');
    });

    it('api_retry model_not_found still yields model_unavailable', () => {
      const r = classify({ ...base, exitCode: 1, stream: stream({ type: 'result', is_error: true, result: '' }, [{ error: 'model_not_found' }]) });
      expect(r.reason).toBe('model_unavailable');
    });

    it('auth retry keeps precedence over a 404 result', () => {
      const r = classify({ ...base, exitCode: 1, stream: stream({ type: 'result', is_error: true, api_error_status: 404, result: '' }, [{ error: 'authentication_failed' }]) });
      expect(r.reason).toBe('auth');
    });

    it('rate_limit retry keeps precedence over a model_not_found result', () => {
      const r = classify({ ...base, exitCode: 1, stream: stream({ type: 'result', is_error: true, error: 'model_not_found', result: '' }, [{ error: 'rate_limit' }]) });
      expect(r.reason).toBe('rate_limit');
    });

    it('overloaded retry keeps precedence over a 404 result', () => {
      const r = classify({ ...base, exitCode: 1, stream: stream({ type: 'result', is_error: true, api_error_status: 404, result: '' }, [{ error: 'overloaded' }]) });
      expect(r.reason).toBe('overloaded');
    });

    it('an unrelated failed result is still cli_error', () => {
      const r = classify({ ...base, exitCode: 1, stream: stream({ type: 'result', is_error: true, result: 'boom' }) });
      expect(r.reason).toBe('cli_error');
    });

    it('a successful result is still null', () => {
      expect(classify({ ...base, exitCode: 0, stream: stream({ type: 'result', is_error: false, result: 'ok' }) })).toBeNull();
    });
  });
}
