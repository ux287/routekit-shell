/**
 * backlog.fix.offrail-criteria-decided-from-bound-test-evidence (AC3 to AC8)
 *
 * An uncertain acCoverage entry that resolves to a labelled Acceptance Criteria item is decided
 * from the rail's own same-SHA per-test observations of the tests the story's requirementCoverage
 * maps its same-labelled testRequirements to. Anything else stays uncertain.
 * The harness mirrors tests/unit/ship-review-process-criteria-evidence.test.mjs: the reviewer LLM,
 * git (child_process), the project registry and the story note are stubbed; runReview,
 * redactReview, buildOffRailReviewStep and resolvePhaseAdvanceSuppression are the real ones.
 * No real subprocess runs: every git call goes through the mocked child_process export.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ensureTelemetryStorage } from '@routekit/telemetry';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../..');
const FAKE_ROOT = path.join(REPO_ROOT, 'tests', '.tmp', 'bound-criteria-nonexistent-root');

const chatMock = vi.fn();
const spawnSyncMock = vi.fn();
const readNoteMock = vi.fn(() => null);

let contextRoot = FAKE_ROOT;

vi.mock('../../packages/mcp-rks/src/llm/clients.mjs', () => ({
  loadEnv: vi.fn(() => ({ anthropicKey: 'test-key-not-a-real-credential' })),
  createAnthropicClient: vi.fn(() => ({ stub: true })),
  callAnthropicChat: (...args) => chatMock(...args),
  DEFAULT_LLM_TIMEOUT_MS: 30_000,
}));

vi.mock('../../packages/mcp-rks/src/server/project.mjs', async (importOriginal) => ({
  ...(await importOriginal()),
  loadContext: vi.fn(async () => ({ record: { root: contextRoot } })),
}));

vi.mock('../../packages/mcp-rks/src/dendron.mjs', async (importOriginal) => ({
  ...(await importOriginal()),
  resolveNotesDir: vi.fn((root) => path.join(root, 'notes')),
  readNote: (...args) => readNoteMock(...args),
}));

vi.mock('@routekit/rag', () => ({ runRagQuery: vi.fn(async () => ({ ok: false, matches: [] })) }));

// review.mjs imports from 'child_process' (not 'node:child_process').
vi.mock('child_process', async (importOriginal) => ({
  ...(await importOriginal()),
  spawnSync: (...args) => spawnSyncMock(...args),
}));

const { runReview, redactReview } = await import('../../packages/mcp-rks/src/server/review.mjs');
const { buildOffRailReviewStep, resolvePhaseAdvanceSuppression } = await import(
  '../../packages/mcp-rks/src/server/guardrails-audit.mjs'
);

const PROJECT_ID = 'routekit-shell-core';
const PROBLEM_ID = 'backlog.fix.bound-criteria-fixture';
const DEFAULT_BLOCK_CATEGORIES = ['enforcement_modification', 'security_issue'];
const REVIEWED_SHA = 'abc1234def5678abc1234def5678abc1234def56';
const OTHER_SHA = '0000000000000000000000000000000000000000';

const W = 'tests/unit/widget.test.mjs';
const AC1 = 'AC1: the widget renders on first load';
const AC2 = 'AC2: the widget saves on submit';
const REQ1 = 'AC1 the widget renders its title on first load';
const REQ2 = 'AC2 the widget saves the form on submit';
const REQ1_SECOND = 'AC1 the widget saves the form on submit';
const PATH1 = 'widget > renders its title on first load';
const PATH2 = 'widget > saves the form on submit';
const COVERAGE = [
  { index: 0, testFile: W, path: PATH1 },
  { index: 1, testFile: W, path: PATH2 },
];
const PROCESS_REQ = '[process] docs/untouched.md is not modified by this story';
const UNLABELLED = 'the widget renders on first load';
const UNRESOLVED = 'AC9: an unrelated criterion nobody wrote';

const obs = (s1 = 'passed', s2 = 'passed') => [
  { id: `${W} > ${PATH1}`, status: s1 },
  { id: `${W} > ${PATH2}`, status: s2 },
];

const evidence = (extra = {}) => ({
  sha: REVIEWED_SHA,
  exitCode: 0,
  passed: 2,
  failed: 0,
  testPaths: [W],
  source: 'observed',
  failingFiles: [],
  seenFiles: [W],
  testObservations: obs(),
  testRunner: 'vitest',
  ...extra,
});

const acContent = (criteria) =>
  `# A story\n\n## Acceptance Criteria\n\n${criteria.map((c) => `- [ ] ${c}`).join('\n')}\n\n## Testing Requirements\n\n- a test\n`;

const storyNote = ({ testRequirements = [REQ1, REQ2], requirementCoverage = COVERAGE, criteria = [AC1, AC2] } = {}) => ({
  title: 'A story',
  desc: 'A description',
  testRequirements,
  requirementCoverage,
  content: acContent(criteria),
});

const reply = ({ covered = [AC2], notCovered = [], uncertain = [AC1], verdict = 'pass', findings = [] } = {}) =>
  JSON.stringify({ verdict, summary: 'stubbed review', findings, acCoverage: { assessed: true, covered, notCovered, uncertain } });

const DIFF =
  [
    'diff --git a/src/feature.mjs b/src/feature.mjs',
    '--- a/src/feature.mjs',
    '+++ b/src/feature.mjs',
    '@@ -1,1 +1,2 @@',
    ' existing line',
    '+export const feature = 1;',
  ].join('\n') + '\n';

function gitImpl(_cmd, args = []) {
  if (args[0] === 'rev-parse' && args[1] === 'HEAD') return { stdout: `${REVIEWED_SHA}\n`, stderr: '', status: 0 };
  // No earlier commit for this story: partialDiff is false.
  if (args[0] === 'log') return { stdout: '', stderr: '', status: 0 };
  if (args.includes('--name-only')) return { stdout: 'src/feature.mjs\n', stderr: '', status: 0 };
  return { stdout: DIFF, stderr: '', status: 0 };
}

const review = (extra = {}) =>
  runReview({ projectId: PROJECT_ID, problemId: PROBLEM_ID, branch: 'staging', targetBranch: 'abc1234', ...extra });

const withStory = (opts) => readNoteMock.mockImplementation(() => storyNote(opts));

const emitted = () =>
  ensureTelemetryStorage(FAKE_ROOT)
    .emit.mock.calls.filter((c) => c[0] === 'review.complete' && c[2]?.problemId === PROBLEM_ID)
    .map((c) => c[2]);

const pick = (r) => JSON.stringify({ findings: r.findings, verdict: r.verdict, downgradedFrom: r.downgradedFrom, downgradeReason: r.downgradeReason });

const suppressionOf = (r) =>
  resolvePhaseAdvanceSuppression(buildOffRailReviewStep(redactReview(r)), {
    advanceOnUnassessedAC: false,
    blockCategories: DEFAULT_BLOCK_CATEGORIES,
  });

beforeEach(() => {
  chatMock.mockReset();
  chatMock.mockResolvedValue(reply());
  spawnSyncMock.mockReset();
  spawnSyncMock.mockImplementation(gitImpl);
  readNoteMock.mockReset();
  withStory();
  contextRoot = FAKE_ROOT;
  ensureTelemetryStorage(FAKE_ROOT).emit.mockClear();
});

describe('runReview bound criterion decision', () => {
  it('moves an uncertain criterion to covered when every mapped test is observed passed on the reviewed SHA (AC3)', async () => {
    const r = await review({ testEvidence: evidence() });
    expect(r.acCoverage.uncertain).toEqual([]);
    expect(r.acCoverage.covered).toEqual([AC2, AC1]);
    expect(r.acCoverage.notCovered).toEqual([]);
  });

  it('moves an uncertain criterion to notCovered when a mapped test is observed failed (AC4)', async () => {
    const failed = await review({
      testEvidence: evidence({ exitCode: 1, passed: 1, failed: 1, failingFiles: [W], testObservations: obs('failed', 'passed') }),
    });
    expect(failed.acCoverage.notCovered).toEqual([AC1]);
    expect(failed.acCoverage.uncertain).toEqual([]);

    withStory({ testRequirements: [REQ1, REQ1_SECOND] });
    const mixed = await review({
      testEvidence: evidence({ exitCode: 1, passed: 0, failed: 1, failingFiles: [W], testObservations: obs('skipped', 'failed') }),
    });
    expect(mixed.acCoverage.notCovered).toEqual([AC1]);
    expect(mixed.acCoverage.uncertain).toEqual([]);
  });

  it('keeps the entry uncertain for an unresolved, ambiguous or unlabelled criterion or one with no same-labelled requirement (AC5)', async () => {
    withStory({ criteria: [UNLABELLED, AC2] });
    chatMock.mockResolvedValue(reply({ uncertain: [UNLABELLED] }));
    const unlabelled = await review({ testEvidence: evidence() });
    expect(unlabelled.acCoverage.uncertain).toEqual([UNLABELLED]);

    withStory({ criteria: [AC1, 'AC1: the widget renders twice', AC2] });
    chatMock.mockResolvedValue(reply());
    const ambiguous = await review({ testEvidence: evidence() });
    expect(ambiguous.acCoverage.uncertain).toEqual([AC1]);

    withStory();
    chatMock.mockResolvedValue(reply({ uncertain: [UNRESOLVED] }));
    const unresolved = await review({ testEvidence: evidence() });
    expect(unresolved.acCoverage.uncertain).toEqual([UNRESOLVED]);

    chatMock.mockResolvedValue(reply());
    withStory({ testRequirements: ['the widget renders its title on first load', REQ2] });
    const noLabelledRequirement = await review({ testEvidence: evidence() });
    expect(noLabelledRequirement.acCoverage.uncertain).toEqual([AC1]);

    withStory({ testRequirements: ['[process] AC1 the widget renders its title on first load', REQ2] });
    const processOnly = await review({ testEvidence: evidence() });
    expect(processOnly.acCoverage.uncertain).toEqual([AC1]);
    expect('acCoverageReconciliation' in processOnly).toBe(false);
  });

  it('keeps the entry uncertain when a bound requirement is unmapped or its mapped testFile was not requested (AC5)', async () => {
    withStory({ requirementCoverage: [COVERAGE[1]] });
    const unmapped = await review({ testEvidence: evidence() });
    expect(unmapped.acCoverage.uncertain).toEqual([AC1]);

    withStory({ requirementCoverage: [{ index: 0, testFile: W, path: '' }, COVERAGE[1]] });
    const emptyPath = await review({ testEvidence: evidence() });
    expect(emptyPath.acCoverage.uncertain).toEqual([AC1]);

    withStory();
    const notRequested = await review({ testEvidence: evidence({ testPaths: ['tests/unit/other.test.mjs'] }) });
    expect(notRequested.acCoverage.uncertain).toEqual([AC1]);

    // Positive control: the same story and evidence with W requested does move the entry.
    const control = await review({ testEvidence: evidence() });
    expect(control.acCoverage.uncertain).toEqual([]);
  });

  it('keeps the entry uncertain when a mapped entry matches zero or two observations or a skipped or todo one (AC5)', async () => {
    const [first, second] = obs();
    const zero = await review({ testEvidence: evidence({ testObservations: [second] }) });
    expect(zero.acCoverage.uncertain).toEqual([AC1]);

    const two = await review({ testEvidence: evidence({ testObservations: [first, first, second] }) });
    expect(two.acCoverage.uncertain).toEqual([AC1]);

    const skipped = await review({ testEvidence: evidence({ testObservations: obs('skipped', 'passed') }) });
    expect(skipped.acCoverage.uncertain).toEqual([AC1]);

    const todo = await review({ testEvidence: evidence({ testObservations: obs('todo', 'passed') }) });
    expect(todo.acCoverage.uncertain).toEqual([AC1]);
    expect('acCoverageReconciliation' in todo).toBe(false);
  });

  it('keeps the entry uncertain for absent, unobserved, stale or incomplete evidence (AC5)', async () => {
    const absent = await review();
    expect(absent.acCoverage.uncertain).toEqual([AC1]);

    const notObserved = await review({ testEvidence: evidence({ source: 'claimed' }) });
    expect(notObserved.acCoverage.uncertain).toEqual([AC1]);

    const stale = await review({ testEvidence: evidence({ sha: OTHER_SHA }) });
    expect(stale.acCoverage.uncertain).toEqual([AC1]);

    const noObservations = await review({ testEvidence: evidence({ testObservations: undefined }) });
    expect(noObservations.acCoverage.uncertain).toEqual([AC1]);

    const noRunner = await review({ testEvidence: evidence({ testRunner: undefined }) });
    expect(noRunner.acCoverage.uncertain).toEqual([AC1]);
  });

  it('records each bound move with its requirements and observed tests (AC6)', async () => {
    const single = await review({ testEvidence: evidence() });
    expect(single.acCoverageReconciliation).toEqual([
      {
        criterion: AC1,
        requirement: REQ1,
        identifier: 'AC1',
        from: 'uncertain',
        to: 'covered',
        observation: {
          source: 'boundTestObservation',
          sha: REVIEWED_SHA,
          tests: [{ requirement: 0, testFile: W, path: PATH1, status: 'passed' }],
        },
      },
    ]);

    withStory({ testRequirements: [REQ1, REQ1_SECOND] });
    const joined = await review({ testEvidence: evidence() });
    expect(joined.acCoverageReconciliation).toEqual([
      {
        criterion: AC1,
        requirement: `${REQ1}\n${REQ1_SECOND}`,
        identifier: 'AC1',
        from: 'uncertain',
        to: 'covered',
        observation: {
          source: 'boundTestObservation',
          sha: REVIEWED_SHA,
          tests: [
            { requirement: 0, testFile: W, path: PATH1, status: 'passed' },
            { requirement: 1, testFile: W, path: PATH2, status: 'passed' },
          ],
        },
      },
    ]);
  });

  it('puts process records first and emits the same reconciliation on review.complete (AC6)', async () => {
    withStory({ testRequirements: [REQ1, REQ2, PROCESS_REQ] });
    chatMock.mockResolvedValue(reply({ uncertain: [PROCESS_REQ, AC1] }));
    const r = await review({ testEvidence: evidence() });
    expect(r.acCoverageReconciliation.map((rec) => rec.observation.source)).toEqual(['changedFiles', 'boundTestObservation']);
    expect(r.acCoverage.uncertain).toEqual([]);
    const payloads = emitted();
    expect(payloads).toHaveLength(1);
    expect(payloads[0].acCoverageReconciliation).toEqual(r.acCoverageReconciliation);
  });

  it('returns and emits no acCoverageReconciliation when nothing bound moved (AC6)', async () => {
    const r = await review({ testEvidence: evidence({ testObservations: undefined }) });
    expect(r.acCoverage.uncertain).toEqual([AC1]);
    expect('acCoverageReconciliation' in r).toBe(false);
    const payloads = emitted();
    expect(payloads).toHaveLength(1);
    expect('acCoverageReconciliation' in payloads[0]).toBe(false);
  });

  it('never moves covered or notCovered entries and leaves findings and verdict unchanged (AC7)', async () => {
    chatMock.mockResolvedValue(reply({ covered: [], notCovered: [AC2], uncertain: [AC1] }));
    const kept = await review({ testEvidence: evidence() });
    expect(kept.acCoverage.notCovered).toEqual([AC2]);
    expect(kept.acCoverage.covered).toEqual([AC1]);

    chatMock.mockResolvedValue(reply({ covered: [AC1, AC2], uncertain: [] }));
    const coveredStays = await review({
      testEvidence: evidence({ exitCode: 1, passed: 0, failed: 2, failingFiles: [W], testObservations: obs('failed', 'failed') }),
    });
    expect(coveredStays.acCoverage.covered).toEqual([AC1, AC2]);
    expect(coveredStays.acCoverage.notCovered).toEqual([]);

    const finding = { severity: 'warn', category: 'other', file: 'src/feature.mjs', message: 'The constant name could be clearer.' };
    chatMock.mockResolvedValue(reply({ verdict: 'warn', findings: [finding] }));
    const withObservations = await review({ testEvidence: evidence() });
    const without = await review({ testEvidence: evidence({ testObservations: undefined }) });
    // Positive control: the bound move happened on one side only.
    expect(withObservations.acCoverage.uncertain).toEqual([]);
    expect(without.acCoverage.uncertain).toEqual([AC1]);
    expect(pick(withObservations)).toBe(pick(without));
    expect(withObservations.verdict).toBe('warn');
  });

  it('an only uncertain entry bound and observed passed leaves no ac_coverage_uncertain suppression (AC8)', async () => {
    const r = await review({ testEvidence: evidence() });
    expect(r.acCoverage.uncertain).toEqual([]);
    const suppression = suppressionOf(r);
    expect(suppression?.reason ?? '').not.toMatch(/ac_coverage_uncertain/);

    // Positive control: without per-test observations the same review is suppressed as uncertain.
    const control = await review({ testEvidence: evidence({ testObservations: undefined }) });
    expect(control.acCoverage.uncertain).toEqual([AC1]);
    expect(suppressionOf(control)?.reason ?? '').toMatch(/ac_coverage_uncertain/);
  });

  it('scrubs a secret-shaped literal from the criterion, requirement and test path of a bound record (AC6)', async () => {
    const quote = String.fromCharCode(39);
    const tail = ['sec', 'ret', '=', quote, 'v1', quote].join('');
    const criterion = `AC1: the widget stores ${tail}`;
    const requirement = `AC1 the widget stores ${tail}`;
    const testPath = `widget > stores ${tail}`;
    withStory({
      testRequirements: [requirement, REQ2],
      requirementCoverage: [{ index: 0, testFile: W, path: testPath }, COVERAGE[1]],
      criteria: [criterion, AC2],
    });
    chatMock.mockResolvedValue(reply({ uncertain: [criterion] }));
    const r = await review({
      testEvidence: evidence({ testObservations: [{ id: `${W} > ${testPath}`, status: 'passed' }, obs()[1]] }),
    });
    expect(r.acCoverage.uncertain).toEqual([]);
    expect(r.acCoverageReconciliation).toHaveLength(1);
    expect(r.acCoverageReconciliation[0].criterion).toBe('AC1: the widget stores [REDACTED]');
    expect(r.acCoverageReconciliation[0].requirement).toBe('AC1 the widget stores [REDACTED]');
    expect(r.acCoverageReconciliation[0].observation.tests).toEqual([
      { requirement: 0, testFile: W, path: 'widget > stores [REDACTED]', status: 'passed' },
    ]);
    expect(JSON.stringify(r.acCoverageReconciliation)).not.toContain(tail);
  });

  it('keeps the entry uncertain when one of two entries mapped to one requirement matches zero observations (AC5)', async () => {
    const [first, second] = obs();
    withStory({
      requirementCoverage: [{ index: 0, testFile: W, path: PATH1 }, { index: 0, testFile: W, path: PATH2 }, COVERAGE[1]],
    });
    const missing = await review({ testEvidence: evidence({ testObservations: [first] }) });
    expect(missing.acCoverage.uncertain).toEqual([AC1]);
    expect('acCoverageReconciliation' in missing).toBe(false);

    // Positive control: the same mapping with both tests observed passed moves the entry.
    const both = await review({ testEvidence: evidence({ testObservations: [first, second] }) });
    expect(both.acCoverage.uncertain).toEqual([]);
    expect(both.acCoverage.covered).toEqual([AC2, AC1]);
  });

  it('keeps the entry uncertain when the mapped testFile is written with a leading ./ (AC5)', async () => {
    withStory({ requirementCoverage: [{ index: 0, testFile: `./${W}`, path: PATH1 }, COVERAGE[1]] });
    const dotted = await review({ testEvidence: evidence() });
    expect(dotted.acCoverage.uncertain).toEqual([AC1]);
    expect('acCoverageReconciliation' in dotted).toBe(false);

    // Positive control: the same mapping written without ./ moves the entry.
    withStory();
    const plain = await review({ testEvidence: evidence() });
    expect(plain.acCoverage.uncertain).toEqual([]);
  });
});
