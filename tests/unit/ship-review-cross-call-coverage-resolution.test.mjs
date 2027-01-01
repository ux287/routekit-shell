/**
 * backlog.fix.ship-review-cross-call-coverage-resolution
 * runReview, multi-call branch: one cross-call coverage-resolution call when every planned call
 * succeeded and a story criterion is left uncertain with nothing notCovered (AC6-AC8). The
 * reviewer is mocked at callAnthropicChat, as tests/unit/ship-review-truncated-diff.test.mjs does.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ensureTelemetryStorage } from '@routekit/telemetry';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../..');
const FAKE_ROOT = path.join(REPO_ROOT, 'tests', '.tmp', 'cross-call-resolution-nonexistent-root');

const chatMock = vi.fn();
const readNoteMock = vi.fn(() => null);
let currentDiff = '';
let currentNames = '';

vi.mock('../../packages/mcp-rks/src/llm/clients.mjs', () => ({
  loadEnv: vi.fn(() => ({ anthropicKey: 'placeholder-not-a-credential' })),
  createAnthropicClient: vi.fn(() => ({ stub: true })),
  callAnthropicChat: (...args) => chatMock(...args),
  DEFAULT_LLM_TIMEOUT_MS: 30_000,
}));

vi.mock('../../packages/mcp-rks/src/server/project.mjs', async (importOriginal) => ({
  ...(await importOriginal()),
  loadContext: vi.fn(async () => ({ record: { root: FAKE_ROOT } })),
}));

vi.mock('../../packages/mcp-rks/src/dendron.mjs', async (importOriginal) => ({
  ...(await importOriginal()),
  resolveNotesDir: vi.fn(() => path.join(FAKE_ROOT, 'notes')),
  readNote: (...args) => readNoteMock(...args),
}));

vi.mock('@routekit/rag', () => ({ runRagQuery: vi.fn(async () => ({ ok: false, matches: [] })) }));

vi.mock('child_process', () => {
  const impl = (_cmd, args = []) => {
    if (args[0] === 'log') return { stdout: '', stderr: '', status: 0 };
    if (args.includes('--name-only')) return { stdout: currentNames, stderr: '', status: 0 };
    return { stdout: currentDiff, stderr: '', status: 0 };
  };
  return { spawnSync: impl, default: { spawnSync: impl } };
});

const { runReview, REVIEW_DIFF_CHAR_CAP } = await import('../../packages/mcp-rks/src/server/review.mjs');

const LINE = 'c'.repeat(99);
function fileDiff(file, bodyLines) {
  return (
    [
      'diff --git a/' + file + ' b/' + file,
      'new file mode 100644',
      '--- /dev/null',
      '+++ b/' + file,
      '@@ -0,0 +1,' + bodyLines.length + ' @@',
      ...bodyLines.map((l) => '+' + l),
    ].join('\n') + '\n'
  );
}
const sized = (file, n) => fileDiff(file, Array.from({ length: n }, () => LINE));
const story = () => ({
  title: 'A story',
  desc: 'A description',
  content: '# A story\n\n## Acceptance Criteria\n\n- [ ] AC1 does a thing\n- [ ] AC2 does another\n',
});
const reply = (acCoverage) =>
  JSON.stringify({
    verdict: 'pass',
    summary: 'part reviewed',
    findings: [],
    acCoverage: { assessed: true, covered: [], notCovered: [], uncertain: [], ...acCoverage },
  });
const AC2_UNCERTAIN = reply({ covered: ['AC1 does a thing'], uncertain: ['AC2 does another'] });
const AC2_COVERED = reply({ covered: ['AC2 does another'] });
const NOTICE = 'Coverage resolution call';

// Two ~30k sections: over the cap together, each under it, so two planned calls.
const useTwoCallDiff = () => {
  currentDiff = sized('src/feature.mjs', 300) + sized('tests/unit/feature.test.mjs', 300);
  currentNames = 'src/feature.mjs\ntests/unit/feature.test.mjs\n';
};
const repliesByCall = (byIndex) => {
  let n = 0;
  chatMock.mockImplementation(async () => {
    const r = byIndex(n++);
    if (r instanceof Error) throw r;
    return r;
  });
};
const prompts = () => chatMock.mock.calls.map((c) => c[0].prompt);
const completes = () =>
  ensureTelemetryStorage(FAKE_ROOT).emit.mock.calls.filter((c) => c[0] === 'review.complete').map((c) => c[2]);
const runReviewUnderTest = () =>
  runReview({ projectId: 'routekit-shell-core', problemId: 'backlog.fix.some-story', branch: 'staging', targetBranch: 'abc1234' });

beforeEach(() => {
  chatMock.mockReset();
  readNoteMock.mockReset();
  readNoteMock.mockImplementation(() => story());
  currentDiff = '';
  currentNames = '';
  ensureTelemetryStorage(FAKE_ROOT).emit.mockClear();
});

describe('runReview cross-call coverage resolution', () => {
  it('AC6 one resolution call settles a criterion every planned call left uncertain', async () => {
    useTwoCallDiff();
    expect(currentDiff.length).toBeGreaterThan(REVIEW_DIFF_CHAR_CAP);
    repliesByCall((i) => (i < 2 ? AC2_UNCERTAIN : AC2_COVERED));
    const result = await runReviewUnderTest();
    expect(result.reviewCalls).toHaveLength(2);
    expect(chatMock).toHaveBeenCalledTimes(result.reviewCalls.length + 1);
    const last = prompts()[result.reviewCalls.length];
    expect(last.indexOf(NOTICE)).toBeGreaterThanOrEqual(0);
    expect(last.slice(last.indexOf(NOTICE))).toContain('- AC2 does another');
    expect(prompts().slice(0, result.reviewCalls.length).some((p) => p.includes(NOTICE))).toBe(false);
    expect(result.acCoverage.uncertain).not.toContain('AC2 does another');
    expect(result.acCoverage.covered).toContain('AC2 does another');
    expect(result.coverageResolution).toMatchObject({ ok: true, movedToCovered: ['AC2 does another'] });
    expect(completes()[0].coverageResolution).toEqual(result.coverageResolution);
  });

  it('AC7 a failed resolution call leaves the criterion uncertain and records ok false with a cause', async () => {
    useTwoCallDiff();
    repliesByCall((i) => (i < 2 ? AC2_UNCERTAIN : new Error('simulated reviewer outage')));
    const result = await runReviewUnderTest();
    expect(result.reviewCalls.every((c) => c.ok)).toBe(true);
    expect(result.acCoverage.uncertain).toContain('AC2 does another');
    expect(result.coverageResolution.ok).toBe(false);
    expect(typeof result.coverageResolution.cause).toBe('string');
    expect(result.coverageResolution.cause.length).toBeGreaterThan(0);
    expect(result.coverageResolution.movedToCovered).toEqual([]);
  });

  it('AC8 a single-call review makes no resolution call', async () => {
    currentDiff = fileDiff('src/feature.mjs', ['export const f = 1;']) + fileDiff('tests/unit/feature.test.mjs', ['const t = 1;']);
    currentNames = 'src/feature.mjs\ntests/unit/feature.test.mjs\n';
    chatMock.mockResolvedValue(AC2_UNCERTAIN);
    const result = await runReviewUnderTest();
    expect(chatMock).toHaveBeenCalledTimes(1);
    expect('coverageResolution' in result).toBe(false);
    expect('coverageResolution' in completes()[0]).toBe(false);
  });

  it('AC8 a multi-call review with a failed planned call makes no resolution call', async () => {
    useTwoCallDiff();
    repliesByCall((i) => (i === 0 ? AC2_UNCERTAIN : new Error('simulated reviewer outage')));
    const result = await runReviewUnderTest();
    expect(result.reviewCalls[1].ok).toBe(false);
    expect(result.diffTruncation).toBeTruthy();
    expect(prompts().some((p) => p.includes(NOTICE))).toBe(false);
    expect('coverageResolution' in result).toBe(false);
    expect('coverageResolution' in completes()[0]).toBe(false);
  });

  it('AC8 a merged notCovered entry means no resolution call', async () => {
    useTwoCallDiff();
    repliesByCall((i) =>
      i === 0 ? reply({ covered: ['AC1 does a thing'], notCovered: ['AC2 does another'] }) : AC2_UNCERTAIN,
    );
    const result = await runReviewUnderTest();
    expect(result.acCoverage.notCovered).toContain('AC2 does another');
    expect(chatMock).toHaveBeenCalledTimes(result.reviewCalls.length);
    expect('coverageResolution' in result).toBe(false);
    expect('coverageResolution' in completes()[0]).toBe(false);
  });

  it('AC8 a merged acCoverage with no uncertain entry means no resolution call', async () => {
    useTwoCallDiff();
    chatMock.mockResolvedValue(reply({ covered: ['AC1 does a thing', 'AC2 does another'] }));
    const result = await runReviewUnderTest();
    expect(result.acCoverage.uncertain).toEqual([]);
    expect(chatMock).toHaveBeenCalledTimes(result.reviewCalls.length);
    expect('coverageResolution' in result).toBe(false);
    expect('coverageResolution' in completes()[0]).toBe(false);
  });
});
