/**
 * backlog.fix.ship-review-process-criteria-observed-evidence
 *
 * A criterion is judged from the evidence that can decide it: file-scope criteria from the
 * server-computed changedFiles list, test-pass criteria from an observed SHA-bound run.
 * Only genuinely undecidable uncertainty still suppresses the phase advance.
 *
 * The harness mirrors tests/unit/ship-review-observed-test-evidence.test.mjs: the reviewer LLM,
 * git (child_process), the project registry and the story note are stubbed; runReview,
 * buildReviewPrompt, buildOffRailReviewStep and resolvePhaseAdvanceSuppression are the real
 * ones. No real subprocess runs: every git call goes through the mocked child_process export.
 *
 * This file must contain no spawn-family call (unit-tier purity guard).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ensureTelemetryStorage } from '@routekit/telemetry';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../..');
const FAKE_ROOT = path.join(REPO_ROOT, 'tests', '.tmp', 'process-criteria-evidence-nonexistent-root');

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

const { buildReviewPrompt, runReview, redactReview, REVIEW_DIFF_CHAR_CAP } = await import(
  '../../packages/mcp-rks/src/server/review.mjs'
);
const { buildOffRailReviewStep, resolvePhaseAdvanceSuppression } = await import(
  '../../packages/mcp-rks/src/server/guardrails-audit.mjs'
);

const PROJECT_ID = 'routekit-shell-core';
const PROBLEM_ID = 'backlog.fix.process-criteria-fixture';
const DEFAULT_BLOCK_CATEGORIES = ['enforcement_modification', 'security_issue'];
const AC_KEYS = ['assessable', 'assessed', 'covered', 'notCovered', 'uncertain'];
const FULL_EMIT_KEYS = ['blockerCount', 'findingCount', 'findings', 'problemId', 'verdict', 'warningCount'];
const RESULT_KEYS = ['acCoverage', 'changedFiles', 'downgradeReason', 'downgradedFrom', 'findings', 'ok', 'policy', 'summary', 'verdict'];

const UNTOUCHED = 'docs/untouched.md';
const PROCESS_REQ = `[process] ${UNTOUCHED} is not modified by this story`;
const PROCESS_REQ_TESTS = '[process] Every pre-existing test in tests/unit/feature.test.mjs passes';
const PLAIN_REQ = 'feature returns 1 when called';
const UNDECIDABLE = 'The feature is documented clearly enough for a new reader';

const REVIEWED_SHA = 'abc1234def5678abc1234def5678abc1234def56';
const OTHER_SHA = '0000000000000000000000000000000000000000';
const RAN_PATHS = ['tests/unit/feature.test.mjs', 'tests/unit/other.test.mjs'];
const passing = { sha: REVIEWED_SHA, exitCode: 0, passed: 12, failed: 0, testPaths: RAN_PATHS, source: 'observed' };
const failing = { sha: REVIEWED_SHA, exitCode: 1, passed: 11, failed: 1, testPaths: RAN_PATHS, source: 'observed' };
const stale = { ...passing, sha: OTHER_SHA };

const fileDiff = (file) =>
  [
    `diff --git a/${file} b/${file}`,
    '--- a/' + file,
    '+++ b/' + file,
    '@@ -1,1 +1,2 @@',
    ' existing line',
    '+export const feature = 1;',
  ].join('\n') + '\n';

let currentFiles = ['src/feature.mjs'];
let currentHead = { stdout: `${REVIEWED_SHA}\n`, stderr: '', status: 0 };

function gitImpl(_cmd, args = []) {
  if (args[0] === 'rev-parse' && args[1] === 'HEAD') return currentHead;
  // No earlier commit for this story: partialDiff is false.
  if (args[0] === 'log') return { stdout: '', stderr: '', status: 0 };
  if (args.includes('--name-only')) return { stdout: currentFiles.join('\n') + '\n', stderr: '', status: 0 };
  return { stdout: currentFiles.map(fileDiff).join(''), stderr: '', status: 0 };
}

const AC_CONTENT =
  '# A story\n\n## Acceptance Criteria\n\n- [ ] AC1 does a thing\n\n## Testing Requirements\n\n- a test\n';

const storyNote = (testRequirements) => ({
  title: 'A story',
  desc: 'A description',
  ...(testRequirements !== undefined ? { testRequirements } : {}),
  content: AC_CONTENT,
});

/** The identifier-tagged line for `text`, read from the prompt actually sent. */
const taggedLine = (prompt, text) => prompt.split('\n').find((l) => /^\[P\d+\] /.test(l) && l.includes(text));

/**
 * A stubbed reviewer whose uncertain entries are built from the prompt it receives:
 * `fromPrompt` names requirement texts whose tagged line is listed as uncertain;
 * `literal` adds entries verbatim.
 */
function replyFromPrompt({ fromPrompt = [], literal = [] } = {}) {
  return async (args) => {
    const prompt = args.prompt;
    const uncertain = [...fromPrompt.map((t) => taggedLine(prompt, t)).filter(Boolean), ...literal];
    return JSON.stringify({
      verdict: 'pass',
      summary: 'stubbed review',
      findings: [],
      acCoverage: { assessed: true, covered: ['AC1 does a thing'], notCovered: [], uncertain },
    });
  };
}

const review = (extra = {}) =>
  runReview({ projectId: PROJECT_ID, problemId: PROBLEM_ID, branch: 'staging', targetBranch: 'abc1234', ...extra });

const promptSent = () => chatMock.mock.calls.at(-1)[0].prompt;
const suppression = (result) =>
  resolvePhaseAdvanceSuppression(buildOffRailReviewStep(redactReview(result)), { blockCategories: DEFAULT_BLOCK_CATEGORIES });
const reasonOf = (s) => (s && typeof s.reason === 'string' ? s.reason : '');

const completePayloads = () =>
  ensureTelemetryStorage(FAKE_ROOT)
    .emit.mock.calls.filter(([type, , payload]) => type === 'review.complete' && payload?.problemId === PROBLEM_ID)
    .map(([, , payload]) => payload);

beforeEach(() => {
  chatMock.mockReset();
  chatMock.mockImplementation(replyFromPrompt());
  spawnSyncMock.mockReset();
  spawnSyncMock.mockImplementation(gitImpl);
  readNoteMock.mockReset();
  readNoteMock.mockImplementation(() => storyNote([PROCESS_REQ, PLAIN_REQ, PROCESS_REQ_TESTS]));
  currentFiles = ['src/feature.mjs'];
  currentHead = { stdout: `${REVIEWED_SHA}\n`, stderr: '', status: 0 };
  contextRoot = FAKE_ROOT;
  ensureTelemetryStorage(FAKE_ROOT).emit.mockClear();
});

// ---------------------------------------------------------------------------

describe('buildReviewPrompt Changed Files statement', () => {
  const CHANGED = ['src/feature.mjs', 'tests/unit/feature.test.mjs', 'docs/a.md'];
  const prompt = (story) =>
    buildReviewPrompt({ diff: CHANGED.map(fileDiff).join(''), story, ragContext: [], changedFiles: CHANGED });

  it('states the Changed Files list is complete and decides file-modification criteria', () => {
    const raw = prompt(storyNote());
    const block = raw.slice(raw.indexOf('## Changed Files')).split('\n\n')[0];
    expect(block).toMatch(/complete/i);
    expect(block).toMatch(/server-computed/i);
    expect(block).toMatch(/modified in the reviewed range/i);
    expect(block).toMatch(/is or is not modified/i);
    expect(block).toMatch(/judged from this list/i);
  });

  it('keeps every changed path in the first block under the Changed Files heading', () => {
    for (const story of [storyNote(), storyNote([PROCESS_REQ]), null]) {
      const raw = prompt(story);
      const block = raw.slice(raw.indexOf('## Changed Files')).split('\n\n')[0];
      for (const p of CHANGED) expect(block).toContain(p);
    }
  });

  it('carries the statement exactly once when no story is provided', () => {
    const raw = prompt(null);
    expect(raw.split('complete, server-computed set of files modified in the reviewed range')).toHaveLength(2);
    expect(raw).toContain('## Story: Not provided');
  });
});

describe('runReview changedFiles reconciliation', () => {
  it('moves a not-modified criterion for an unchanged path from uncertain to covered', async () => {
    chatMock.mockImplementation(replyFromPrompt({ fromPrompt: [PROCESS_REQ] }));
    const result = await review();
    expect(result.ok).toBe(true);
    const entry = taggedLine(promptSent(), PROCESS_REQ);
    expect(entry).toBeTruthy();
    expect(entry).toContain(PROCESS_REQ);
    expect(currentFiles).not.toContain(UNTOUCHED);
    expect(result.acCoverage.uncertain).not.toContain(entry);
    expect(result.acCoverage.covered).toContain(entry);
    expect(result.acCoverage.notCovered).not.toContain(entry);
  });

  it('the reconciled review does not suppress with ac_coverage_uncertain', async () => {
    chatMock.mockImplementation(replyFromPrompt({ fromPrompt: [PROCESS_REQ] }));
    const result = await review();
    const entry = taggedLine(promptSent(), PROCESS_REQ);
    expect(entry).toBeTruthy();
    expect(result.acCoverage.covered).toContain(entry);
    expect(result.acCoverage.uncertain).toEqual([]);
    expect(reasonOf(suppression(result))).not.toContain('ac_coverage_uncertain');
    // Positive control: the same reply with reconciliation impossible (no [process] entry rendered)
    readNoteMock.mockImplementation(() => storyNote([PLAIN_REQ]));
    chatMock.mockImplementation(replyFromPrompt({ literal: [`[P1] ${PROCESS_REQ}`] }));
    const control = await review();
    expect(reasonOf(suppression(control))).toContain('ac_coverage_uncertain');
  });

  it('reports a not-modified criterion for a changed path as notCovered, never covered', async () => {
    currentFiles = ['src/feature.mjs', UNTOUCHED];
    chatMock.mockImplementation(replyFromPrompt({ fromPrompt: [PROCESS_REQ] }));
    const result = await review();
    const entry = taggedLine(promptSent(), PROCESS_REQ);
    expect(entry).toBeTruthy();
    expect(result.acCoverage.notCovered).toContain(entry);
    expect(result.acCoverage.covered).not.toContain(entry);
    expect(result.acCoverage.uncertain).not.toContain(entry);
    expect(reasonOf(suppression(result))).toContain('ac_not_covered');
  });

  it('leaves an undecidable uncertain criterion uncertain and still suppresses', async () => {
    // Names no path, and the [process] test-pass entry names a test file but asserts no non-modification.
    chatMock.mockImplementation(replyFromPrompt({ fromPrompt: [PROCESS_REQ_TESTS], literal: [UNDECIDABLE] }));
    const result = await review();
    const testsEntry = taggedLine(promptSent(), PROCESS_REQ_TESTS);
    expect(testsEntry).toBeTruthy();
    expect(result.acCoverage.uncertain).toEqual([testsEntry, UNDECIDABLE]);
    expect(result.acCoverage.covered).not.toContain(UNDECIDABLE);
    expect(result).not.toHaveProperty('acCoverageReconciliation');
    expect(reasonOf(suppression(result))).toContain('ac_coverage_uncertain');
  });

  it('records each reconciled entry with the observation on the result and on review.complete', async () => {
    chatMock.mockImplementation(replyFromPrompt({ fromPrompt: [PROCESS_REQ], literal: [UNDECIDABLE] }));
    const result = await review();
    const entry = taggedLine(promptSent(), PROCESS_REQ);
    const expected = [
      {
        criterion: entry,
        requirement: PROCESS_REQ,
        identifier: 'P1',
        from: 'uncertain',
        to: 'covered',
        observation: { source: 'changedFiles', path: UNTOUCHED, inChangedFiles: false },
      },
    ];
    expect(result.acCoverageReconciliation).toEqual(expected);
    const payloads = completePayloads();
    expect(payloads).toHaveLength(1);
    expect(payloads[0].acCoverageReconciliation).toEqual(expected);
    // The record is its own key, not inside acCoverage.
    expect(Object.keys(payloads[0].acCoverage).sort()).toEqual(AC_KEYS);

    // The changed-path direction records the observation that decided it.
    ensureTelemetryStorage(FAKE_ROOT).emit.mockClear();
    currentFiles = ['src/feature.mjs', UNTOUCHED];
    const changed = await review();
    expect(changed.acCoverageReconciliation).toEqual([
      { ...expected[0], to: 'notCovered', observation: { source: 'changedFiles', path: UNTOUCHED, inChangedFiles: true } },
    ]);
    expect(completePayloads()[0].acCoverageReconciliation).toEqual(changed.acCoverageReconciliation);
  });

  it('adds no key to the result or review.complete when nothing is reconciled', async () => {
    chatMock.mockImplementation(replyFromPrompt({ literal: [UNDECIDABLE] }));
    const result = await review();
    const diff = currentFiles.map(fileDiff).join('');
    expect(diff.length).toBeLessThan(REVIEW_DIFF_CHAR_CAP);
    expect(chatMock).toHaveBeenCalledTimes(1);
    expect(result).not.toHaveProperty('reviewCalls');
    expect(Object.keys(result).sort()).toEqual(RESULT_KEYS);
    expect(Object.keys(result.acCoverage).sort()).toEqual(AC_KEYS);
    const payloads = completePayloads();
    expect(payloads).toHaveLength(1);
    expect(payloads[0]).not.toHaveProperty('reviewCalls');
    expect(Object.keys(payloads[0]).sort()).toEqual([...FULL_EMIT_KEYS, 'acCoverage'].sort());
    expect(Object.keys(payloads[0].acCoverage).sort()).toEqual(AC_KEYS);
  });
});

describe('runReview observed test-run summary', () => {
  const summaryOf = (prompt) => {
    const at = prompt.indexOf('## Observed Test Run');
    return at === -1 ? null : prompt.slice(at).split('\n## ')[0];
  };

  it('renders the passing same-SHA run summary into the prompt', async () => {
    await review({ testEvidence: passing });
    const summary = summaryOf(promptSent());
    expect(summary).not.toBeNull();
    for (const p of RAN_PATHS) expect(summary).toContain(p);
    expect(summary).toContain(REVIEWED_SHA);
    expect(summary).toContain('12 passed');
    expect(summary).toContain('0 failed');
  });

  it('absent or different-SHA evidence leaves the prompt and suppression outcome byte-identical', async () => {
    chatMock.mockImplementation(replyFromPrompt({ literal: [UNDECIDABLE] }));
    const baseline = await review();
    const baselinePrompt = promptSent();
    const baselineSuppression = JSON.stringify(suppression(baseline));
    expect(summaryOf(baselinePrompt)).toBeNull();

    for (const testEvidence of [undefined, null, stale]) {
      const r = await review({ testEvidence });
      expect(promptSent()).toBe(baselinePrompt);
      expect(JSON.stringify(suppression(r))).toBe(baselineSuppression);
    }
    // Unreadable HEAD: the reviewed SHA is null and no evidence matches it.
    currentHead = { stdout: '', stderr: 'fatal', status: 128 };
    const r = await review({ testEvidence: passing });
    expect(promptSent()).toBe(baselinePrompt);
    expect(JSON.stringify(suppression(r))).toBe(baselineSuppression);
  });

  it('failing or different-SHA evidence never moves an uncertain criterion to covered', async () => {
    chatMock.mockImplementation(replyFromPrompt({ fromPrompt: [PROCESS_REQ_TESTS] }));
    for (const testEvidence of [failing, { ...passing, exitCode: 1 }, { ...passing, failed: 2 }, stale]) {
      const r = await review({ testEvidence });
      const entry = taggedLine(promptSent(), PROCESS_REQ_TESTS);
      expect(entry).toBeTruthy();
      expect(r.acCoverage.uncertain).toContain(entry);
      expect(r.acCoverage.covered).not.toContain(entry);
      expect(r).not.toHaveProperty('acCoverageReconciliation');
      expect(reasonOf(suppression(r))).toContain('ac_coverage_uncertain');
    }
  });
});

// backlog.fix.offrail-review-attributes-test-failures-per-file
describe('runReview per-file test-run attribution', () => {
  const NEW = 'tests/unit/new.test.mjs';
  const W1 = 'tests/unit/w1.test.mjs';
  const W1_REQ = '[process] Every pre-existing test in tests/unit/w1.test.mjs passes';
  const base = { sha: REVIEWED_SHA, exitCode: 1, passed: 11, failed: 1, testPaths: [NEW, W1], source: 'observed' };
  const summaryOf = (prompt) => {
    const at = prompt.indexOf('## Observed Test Run');
    return at === -1 ? null : prompt.slice(at).split('\n## ')[0];
  };
  const decide = async (testEvidence, requirement = W1_REQ) => {
    readNoteMock.mockImplementation(() => storyNote([PLAIN_REQ, requirement]));
    chatMock.mockImplementation(replyFromPrompt({ fromPrompt: [requirement] }));
    const result = await review({ testEvidence });
    return { result, entry: taggedLine(promptSent(), requirement) };
  };

  beforeEach(() => {
    readNoteMock.mockImplementation(() => storyNote([PLAIN_REQ, W1_REQ]));
  });

  it('names each failing file in the Observed Test Run section', async () => {
    await review({ testEvidence: { ...base, failingFiles: [NEW, W1], seenFiles: [NEW, W1] } });
    const summary = summaryOf(promptSent());
    expect(summary).toMatch(new RegExp(`Failing test files: ${NEW}, ${W1}`));
  });

  it('states no listed test file failed when failingFiles is empty', async () => {
    await review({ testEvidence: { ...base, exitCode: 0, passed: 12, failed: 0, failingFiles: [], seenFiles: [NEW, W1] } });
    expect(summaryOf(promptSent())).toMatch(/no listed test file had a failing test/i);
  });

  it('renders the Observed Test Run section byte-identical to the pre-attribution text when failingFiles is absent', async () => {
    await review({ testEvidence: base });
    const expected =
      `An observed test run on the reviewed commit ${REVIEWED_SHA} FAILED: 11 passed, 1 failed ` +
      `(exit code 1). Test files run: ${NEW}, ${W1}.\n` +
      'Judge a criterion that existing or named tests pass from this run, not from the diff alone. ' +
      'A test file not listed here was not run.';
    const summary = summaryOf(promptSent());
    expect(summary).toContain(expected);
    expect(summary).not.toMatch(/Failing test files|no listed test file had a failing test/i);
  });

  it('moves an uncertain [process] witness criterion to covered when its named file is in seenFiles and not in failingFiles', async () => {
    const { result, entry } = await decide({ ...base, failingFiles: [NEW], seenFiles: [NEW, W1] });
    expect(entry).toBeTruthy();
    expect(result.acCoverage.covered).toContain(entry);
    expect(result.acCoverage.uncertain).not.toContain(entry);
    expect(result.acCoverageReconciliation).toEqual([
      expect.objectContaining({
        criterion: entry,
        requirement: W1_REQ,
        from: 'uncertain',
        to: 'covered',
        observation: { source: 'observedTestRun', sha: REVIEWED_SHA, paths: [W1], seenFiles: [NEW, W1], failingFiles: [NEW] },
      }),
    ]);
  });

  it('moves the criterion to notCovered when its named file is in failingFiles', async () => {
    const { result, entry } = await decide({ ...base, failingFiles: [W1], seenFiles: [NEW, W1] });
    expect(result.acCoverage.notCovered).toContain(entry);
    expect(result.acCoverage.covered).not.toContain(entry);
    expect(result.acCoverageReconciliation).toEqual([expect.objectContaining({ criterion: entry, to: 'notCovered' })]);
  });

  it('decides a requirement naming several files only when all are seen, and notCovered when any of them failed', async () => {
    const W2 = 'tests/unit/w2.test.mjs';
    const BOTH = '[process] Every pre-existing test in tests/unit/w1.test.mjs and tests/unit/w2.test.mjs passes';
    const paths = [NEW, W1, W2];
    const partSeen = await decide({ ...base, testPaths: paths, failingFiles: [NEW], seenFiles: [NEW, W1] }, BOTH);
    const oneFailed = await decide({ ...base, testPaths: paths, failingFiles: [W2], seenFiles: [NEW, W1, W2] }, BOTH);
    const allSeen = await decide({ ...base, testPaths: paths, failingFiles: [NEW], seenFiles: [NEW, W1, W2] }, BOTH);
    const seenNotRequested = await decide({ ...base, testPaths: [NEW, W1], failingFiles: [NEW], seenFiles: [NEW, W1, W2] }, BOTH);
    expect({
      partSeen: partSeen.result.acCoverage.uncertain.includes(partSeen.entry),
      oneFailed: oneFailed.result.acCoverage.notCovered.includes(oneFailed.entry),
      allSeen: allSeen.result.acCoverage.covered.includes(allSeen.entry),
      seenNotRequested: seenNotRequested.result.acCoverage.uncertain.includes(seenNotRequested.entry),
    }).toEqual({ partSeen: true, oneFailed: true, allSeen: true, seenNotRequested: true });
  });

  it('leaves the criterion uncertain with no record when its named file was requested but is not in seenFiles', async () => {
    const { result, entry } = await decide({ ...base, failingFiles: [NEW], seenFiles: [NEW] });
    expect(base.testPaths).toContain(W1);
    expect(result.acCoverage.uncertain).toContain(entry);
    expect(result).not.toHaveProperty('acCoverageReconciliation');
  });

  it('leaves the criterion uncertain with no record for an unrun named path, absent failingFiles or seenFiles, a stale SHA, non-observed evidence, or a requirement naming no test path', async () => {
    const attributed = { ...base, failingFiles: [NEW], seenFiles: [NEW, W1] };
    const cases = {
      unrunNamedPath: { evidence: { ...base, testPaths: [NEW], failingFiles: [NEW], seenFiles: [NEW] } },
      failingFilesAbsent: { evidence: { ...base, seenFiles: [NEW, W1] } },
      seenFilesAbsent: { evidence: { ...base, failingFiles: [NEW] } },
      staleSha: { evidence: { ...attributed, sha: OTHER_SHA } },
      notObserved: { evidence: { ...attributed, source: 'claimed' } },
      namesNoTestPath: { evidence: attributed, requirement: '[process] Every pre-existing witness passes' },
    };
    const outcomes = {};
    for (const [name, { evidence, requirement }] of Object.entries(cases)) {
      const { result, entry } = await decide(evidence, requirement);
      outcomes[name] = {
        entryRendered: Boolean(entry),
        uncertain: result.acCoverage.uncertain.includes(entry),
        recorded: Object.prototype.hasOwnProperty.call(result, 'acCoverageReconciliation'),
      };
    }
    const expected = Object.fromEntries(Object.keys(cases).map((k) => [k, { entryRendered: true, uncertain: true, recorded: false }]));
    expect(outcomes).toEqual(expected);
  });
});

// backlog.fix.named-witness-failing-files-scoped-to-requested
describe('runReview named-witness trust scope and not-modified precedence', () => {
  const NEW = 'tests/unit/new.test.mjs';
  const W1 = 'tests/unit/w1.test.mjs';
  const W2 = 'tests/unit/w2.test.mjs';
  const W1_REQ = '[process] Every pre-existing test in tests/unit/w1.test.mjs passes';
  const W2_REQ = '[process] Every pre-existing test in tests/unit/w2.test.mjs passes';
  const W1_UNMOD = '[process] tests/unit/w1.test.mjs is not modified by this story';
  const W12_UNMOD = '[process] tests/unit/w1.test.mjs and tests/unit/w2.test.mjs are not modified by this story';
  const W1_COMPOUND = '[process] tests/unit/w1.test.mjs passes and is not modified by this story';
  const base = { sha: REVIEWED_SHA, exitCode: 1, passed: 11, failed: 1, testPaths: [NEW, W1], source: 'observed' };
  const green = { ...base, exitCode: 0, passed: 12, failed: 0, failingFiles: [], seenFiles: [NEW, W1] };
  const decide = async (testEvidence, requirement) => {
    readNoteMock.mockImplementation(() => storyNote([PLAIN_REQ, requirement]));
    chatMock.mockImplementation(replyFromPrompt({ fromPrompt: [requirement] }));
    const result = await review({ testEvidence });
    return { result, entry: taggedLine(promptSent(), requirement) };
  };
  const recordOf = (result, requirement) =>
    (result.acCoverageReconciliation || []).find((r) => r.requirement === requirement);

  it('does not decide notCovered from a named path failing outside testPaths and omits it from observation.failingFiles', async () => {
    const evidence = { ...base, failingFiles: [NEW, W2], seenFiles: [NEW, W1] };
    const w2 = await decide(evidence, W2_REQ);
    expect(w2.entry).toBeTruthy();
    expect(w2.result.acCoverage.notCovered).not.toContain(w2.entry);
    expect(w2.result.acCoverage.uncertain).toContain(w2.entry);
    expect(w2.result).not.toHaveProperty('acCoverageReconciliation');
    const w1 = await decide(evidence, W1_REQ);
    expect(w1.result.acCoverage.covered).toContain(w1.entry);
    expect(recordOf(w1.result, W1_REQ).observation.failingFiles).toEqual([NEW]);
  });

  it('leaves the criterion uncertain with no record when every failing file is outside testPaths while failed is non-zero', async () => {
    const { result, entry } = await decide({ ...base, failingFiles: [W2], seenFiles: [NEW, W1] }, W1_REQ);
    expect(entry).toBeTruthy();
    expect(result.acCoverage.uncertain).toContain(entry);
    expect(result.acCoverage.covered).not.toContain(entry);
    expect(result).not.toHaveProperty('acCoverageReconciliation');
  });

  it('decides a not-modified requirement naming a test path notCovered from changedFiles when the path changed, though the observed run passed it', async () => {
    currentFiles = ['src/feature.mjs', W1];
    const { result, entry } = await decide(green, W1_UNMOD);
    expect(result.acCoverage.notCovered).toContain(entry);
    expect(result.acCoverage.covered).not.toContain(entry);
    expect(result.acCoverageReconciliation).toEqual([
      expect.objectContaining({
        criterion: entry,
        requirement: W1_UNMOD,
        to: 'notCovered',
        observation: { source: 'changedFiles', path: W1, inChangedFiles: true },
      }),
    ]);
  });

  it('decides a not-modified requirement naming a test path covered from changedFiles when the path is unchanged, though the observed run failed it', async () => {
    const { result, entry } = await decide({ ...base, failingFiles: [W1], seenFiles: [NEW, W1] }, W1_UNMOD);
    expect(currentFiles).not.toContain(W1);
    expect(result.acCoverage.covered).toContain(entry);
    expect(result.acCoverage.notCovered).not.toContain(entry);
    expect(result.acCoverageReconciliation).toEqual([
      expect.objectContaining({
        criterion: entry,
        requirement: W1_UNMOD,
        to: 'covered',
        observation: { source: 'changedFiles', path: W1, inChangedFiles: false },
      }),
    ]);
  });

  it('decides a requirement naming a test file without a non-modification assertion by the witness rule even when that file changed', async () => {
    currentFiles = ['src/feature.mjs', W1];
    const { result, entry } = await decide(green, W1_REQ);
    expect(result.acCoverage.covered).toContain(entry);
    expect(recordOf(result, W1_REQ)).toMatchObject({ to: 'covered', observation: { source: 'observedTestRun' } });
  });

  it('leaves a non-modification requirement naming several test paths uncertain with no record though the observed run passed both', async () => {
    const evidence = { ...green, testPaths: [NEW, W1, W2], seenFiles: [NEW, W1, W2] };
    const { result, entry } = await decide(evidence, W12_UNMOD);
    expect(currentFiles).not.toContain(W1);
    expect(currentFiles).not.toContain(W2);
    expect(entry).toBeTruthy();
    expect(result.acCoverage.uncertain).toContain(entry);
    expect(result.acCoverage.covered).not.toContain(entry);
    expect(result).not.toHaveProperty('acCoverageReconciliation');
  });

  it('decides a compound pass-and-not-modified requirement notCovered from the observed run when the path is unchanged but failed', async () => {
    const { result, entry } = await decide({ ...base, failingFiles: [W1], seenFiles: [NEW, W1] }, W1_COMPOUND);
    expect(currentFiles).not.toContain(W1);
    expect(result.acCoverage.notCovered).toContain(entry);
    expect(recordOf(result, W1_COMPOUND)).toMatchObject({ to: 'notCovered', observation: { source: 'observedTestRun' } });
  });

  it('decides a compound pass-and-not-modified requirement covered only from both changedFiles and the observed run when the path is unchanged and passed', async () => {
    const { result, entry } = await decide(green, W1_COMPOUND);
    expect(currentFiles).not.toContain(W1);
    expect(result.acCoverage.covered).toContain(entry);
    expect(result.acCoverageReconciliation).toEqual([
      expect.objectContaining({
        criterion: entry,
        requirement: W1_COMPOUND,
        to: 'covered',
        observation: {
          source: 'changedFilesAndObservedTestRun',
          path: W1,
          inChangedFiles: false,
          testRun: { source: 'observedTestRun', sha: REVIEWED_SHA, paths: [W1], seenFiles: [NEW, W1], failingFiles: [] },
        },
      }),
    ]);
  });

  it('decides a compound pass-and-not-modified requirement notCovered from changedFiles when the path changed, though the observed run passed it', async () => {
    currentFiles = ['src/feature.mjs', W1];
    const { result, entry } = await decide(green, W1_COMPOUND);
    expect(result.acCoverage.notCovered).toContain(entry);
    expect(result.acCoverage.covered).not.toContain(entry);
    expect(recordOf(result, W1_COMPOUND)).toMatchObject({
      to: 'notCovered',
      observation: { source: 'changedFiles', path: W1, inChangedFiles: true },
    });
  });

  it('leaves a compound pass-and-not-modified requirement uncertain with no record when the path is unchanged but was not seen', async () => {
    const { result, entry } = await decide({ ...green, seenFiles: [NEW] }, W1_COMPOUND);
    expect(currentFiles).not.toContain(W1);
    expect(entry).toBeTruthy();
    expect(result.acCoverage.uncertain).toContain(entry);
    expect(result.acCoverage.covered).not.toContain(entry);
    expect(result).not.toHaveProperty('acCoverageReconciliation');
  });
});

describe('runReview subprocess-timeout reconciliation', () => {
  const TIMEOUT_REQ =
    '[process] All subprocess spawns in test file use explicit timeout (spawnSync timeout: option or spawn/execa setTimeout kill guard)';
  // Spawn-family names are assembled at run time, so this file holds no spawn-family call (unit-tier purity).
  const CALL = 'spawn' + 'Sync';
  const COMPLIANT = [`import { ${CALL} } from 'node:child_process';`, `${CALL}('node', ['-v'], { timeout: 120_000 });`].join('\n');
  const VIOLATING = [`import { ${CALL} } from 'node:child_process';`, '', `${CALL}('node', ['-v']);`].join('\n');
  const NO_SPAWN = ['const child = makeFakeChild();', "child.emit('close', 0);"].join('\n');
  // execFileSync name assembled at run time like CALL: a form findUndecidedSubprocessCalls reports.
  const EXEC_FILE = 'execFile' + 'Sync';
  const EXEC_FILE_ONLY = [`import { ${EXEC_FILE} } from 'node:child_process';`, `${EXEC_FILE}('git', ['status']);`].join('\n');
  // VIOLATING plus a setTimeout kill guard, which the scan cannot tie to a particular call.
  const VIOLATING_WITH_KILL_GUARD = [VIOLATING, 'const timer = setTimeout(() => child.kill(), 15_000);'].join('\n');
  // Reaches child_process only through a renamed binding: realSpawn is invisible to the detector, so the file is undecidable.
  const RENAMED_ONLY = [`import { ${CALL} as realSpawn } from 'node:child_process';`, "realSpawn('git', ['status']);"].join('\n');
  // A URL's double slash hides the call after it from the detector's line cut: undecidable, never covered.
  const URL_THEN_CALL = [`import { ${CALL} } from 'node:child_process';`, `const u = 'http://h'; ${CALL}('git', []);`].join('\n');
  // A regex literal ending in an escaped slash puts the line's first double slash inside the regex: undecidable, never covered.
  const REGEX_THEN_CALL = [`import { ${CALL} } from 'node:child_process';`, `const r = /a\\//; ${CALL}('git', []);`].join('\n');
  // A backtick inside a regex literal on line 2 leaves stale template state, so the URL's double slash on line 3 reads as a real comment: undecidable, never covered.
  const TEMPLATE_DESYNC_THEN_CALL = [`import { ${CALL} } from 'node:child_process';`, 'const r = /`/;', 'const t = `http://h`; ' + CALL + "('git', []);"].join('\n');
  // Names the same kind of requirement about a source module: the scan reads only test files, so it must not decide it.
  const SOURCE_TIMEOUT_REQ = '[process] All subprocess spawns in src/feature.mjs use explicit timeout';
  let scanRoot = null;
  // Committed (HEAD) content served by the mocked `git show HEAD:<path>`, kept apart from the disk copy.
  // gitImpl's fall-through would answer a show call with diff text, so show is intercepted here first.
  let headFiles = {};
  const showImpl = (cmd, args = [], opts) => {
    if (args[0] === 'show' && typeof args[1] === 'string' && args[1].startsWith('HEAD:')) {
      const rel = args[1].slice('HEAD:'.length);
      return Object.prototype.hasOwnProperty.call(headFiles, rel)
        ? { stdout: headFiles[rel], stderr: '', status: 0, signal: null }
        : { stdout: '', stderr: `fatal: path '${rel}' does not exist in 'HEAD'`, status: 128, signal: null };
    }
    return gitImpl(cmd, args, opts);
  };
  const showCalls = () => spawnSyncMock.mock.calls.filter(([, args]) => Array.isArray(args) && args[0] === 'show');
  // disk: files written under scanRoot. head: what `git show HEAD:<path>` returns (defaults to the disk set).
  const writeTree = (disk, head = disk) => {
    if (scanRoot) fs.rmSync(scanRoot, { recursive: true, force: true });
    scanRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'timeout-scan-reconcile-'));
    for (const [rel, src] of Object.entries(disk)) {
      fs.mkdirSync(path.dirname(path.join(scanRoot, rel)), { recursive: true });
      fs.writeFileSync(path.join(scanRoot, rel), src);
    }
    headFiles = { ...head };
    contextRoot = scanRoot;
    currentFiles = [...new Set([...Object.keys(disk), ...Object.keys(head)])];
  };
  // review.mjs emits review.complete under projectRoot (review.mjs:2272), which is scanRoot here.
  const payloadsAt = (root) =>
    ensureTelemetryStorage(root)
      .emit.mock.calls.filter(([type, , payload]) => type === 'review.complete' && payload?.problemId === PROBLEM_ID)
      .map(([, , payload]) => payload);

  beforeEach(() => {
    headFiles = {};
    spawnSyncMock.mockImplementation(showImpl);
    readNoteMock.mockImplementation(() => storyNote([PLAIN_REQ, TIMEOUT_REQ]));
    chatMock.mockImplementation(replyFromPrompt({ fromPrompt: [TIMEOUT_REQ] }));
  });
  afterEach(() => {
    if (scanRoot) fs.rmSync(scanRoot, { recursive: true, force: true });
    scanRoot = null;
  });

  it('moves the uncertain timeout criterion to covered when every changed test file complies, and does not suppress with ac_coverage_uncertain', async () => {
    writeTree({ 'src/feature.mjs': 'export const feature = 1;\n', 'tests/unit/feature.test.mjs': COMPLIANT });
    const result = await review();
    const entry = taggedLine(promptSent(), TIMEOUT_REQ);
    expect(entry).toBeTruthy();
    expect(result.acCoverage.covered).toContain(entry);
    expect(result.acCoverage.uncertain).not.toContain(entry);
    expect(result.acCoverage.notCovered).not.toContain(entry);
    expect(reasonOf(suppression(result))).not.toContain('ac_coverage_uncertain');
  });

  it('moves the criterion to notCovered and names file and line when a changed test file has a spawnSync call with no timeout', async () => {
    writeTree({ 'tests/unit/feature.test.mjs': COMPLIANT, 'tests/unit/other.test.mjs': VIOLATING });
    const result = await review();
    const entry = taggedLine(promptSent(), TIMEOUT_REQ);
    expect(result.acCoverage.notCovered).toContain(entry);
    expect(result.acCoverage.covered).not.toContain(entry);
    expect(result.acCoverage.uncertain).not.toContain(entry);
    const record = result.acCoverageReconciliation.find((r) => r.criterion === entry);
    expect(record.to).toBe('notCovered');
    expect(record.observation.violations).toEqual([{ file: 'tests/unit/other.test.mjs', line: 3, fn: CALL }]);
  });

  it('counts a changed test file with no spawn-family call as compliant', async () => {
    writeTree({ 'tests/unit/feature.test.mjs': NO_SPAWN });
    const result = await review();
    const entry = taggedLine(promptSent(), TIMEOUT_REQ);
    expect(result.acCoverage.covered).toContain(entry);
    expect(result.acCoverage.uncertain).not.toContain(entry);
  });

  it('scans a changed tests/integration test file like any other test file', async () => {
    writeTree({ 'tests/integration/feature.test.mjs': VIOLATING });
    const result = await review();
    const entry = taggedLine(promptSent(), TIMEOUT_REQ);
    expect(result.acCoverage.notCovered).toContain(entry);
    const record = result.acCoverageReconciliation.find((r) => r.criterion === entry);
    expect(record.observation.files).toEqual(['tests/integration/feature.test.mjs']);
  });

  it('leaves the criterion uncertain with no record when no test file changed or a changed test file cannot be read', async () => {
    writeTree({ 'src/feature.mjs': 'export const feature = 1;\n', 'tests/unit/feature.test.mjs': COMPLIANT });
    currentFiles = ['src/feature.mjs'];
    const noTests = await review();
    expect(noTests.acCoverage.uncertain).toContain(taggedLine(promptSent(), TIMEOUT_REQ));
    expect(noTests).not.toHaveProperty('acCoverageReconciliation');
    expect(reasonOf(suppression(noTests))).toContain('ac_coverage_uncertain');
    // On disk but absent from HEAD: git show exits 128, and the disk copy is never read in its place.
    writeTree(
      { 'tests/unit/feature.test.mjs': COMPLIANT, 'tests/unit/missing.test.mjs': COMPLIANT },
      { 'tests/unit/feature.test.mjs': COMPLIANT },
    );
    const unreadable = await review();
    expect(showCalls().map(([, a]) => a[1])).toContain('HEAD:tests/unit/missing.test.mjs');
    expect(unreadable.acCoverage.uncertain).toContain(taggedLine(promptSent(), TIMEOUT_REQ));
    expect(unreadable).not.toHaveProperty('acCoverageReconciliation');
    expect(reasonOf(suppression(unreadable))).toContain('ac_coverage_uncertain');
  });

  it('records each scan-reconciled entry with source subprocessTimeoutScan on the result and on review.complete', async () => {
    writeTree({ 'tests/unit/feature.test.mjs': COMPLIANT, 'tests/unit/other.test.mjs': NO_SPAWN });
    ensureTelemetryStorage(scanRoot).emit.mockClear();
    const result = await review();
    const entry = taggedLine(promptSent(), TIMEOUT_REQ);
    expect(result.acCoverageReconciliation).toHaveLength(1);
    const [record] = result.acCoverageReconciliation;
    expect(record).toMatchObject({ criterion: entry, from: 'uncertain', to: 'covered', observation: { source: 'subprocessTimeoutScan', tree: 'HEAD', violations: [] } });
    expect([...record.observation.files].sort()).toEqual(['tests/unit/feature.test.mjs', 'tests/unit/other.test.mjs']);
    const payloads = payloadsAt(scanRoot);
    expect(payloads).toHaveLength(1);
    expect(payloads[0].acCoverageReconciliation).toEqual(result.acCoverageReconciliation);
  });

  it('reads changed test files from HEAD on the ship path, so a dirty on-disk copy never decides the criterion', async () => {
    // HEAD complies, disk violates: covered, read from HEAD.
    writeTree({ 'tests/unit/feature.test.mjs': VIOLATING }, { 'tests/unit/feature.test.mjs': COMPLIANT });
    const clean = await review();
    const entry = taggedLine(promptSent(), TIMEOUT_REQ);
    expect(clean.acCoverage.covered).toContain(entry);
    expect(clean.acCoverage.notCovered).not.toContain(entry);
    expect(clean.acCoverageReconciliation[0].observation).toMatchObject({
      tree: 'HEAD',
      files: ['tests/unit/feature.test.mjs'],
      violations: [],
    });
    const shows = showCalls();
    expect(shows.map(([, a]) => a[1])).toEqual(['HEAD:tests/unit/feature.test.mjs']);
    expect(shows[0][2]).toMatchObject({ timeout: expect.any(Number) });
    // Swapped: HEAD violates, disk complies: notCovered, still read from HEAD.
    writeTree({ 'tests/unit/feature.test.mjs': COMPLIANT }, { 'tests/unit/feature.test.mjs': VIOLATING });
    const dirty = await review();
    expect(dirty.acCoverage.notCovered).toContain(entry);
    expect(dirty.acCoverage.covered).not.toContain(entry);
    expect(dirty.acCoverageReconciliation[0].observation).toMatchObject({
      tree: 'HEAD',
      violations: [{ file: 'tests/unit/feature.test.mjs', line: 3, fn: CALL }],
    });
  });

  it('reads changed test files from disk on the preview path and records observation.tree workingTree', async () => {
    // Nothing in HEAD: a git show read would be unreadable and leave the entry uncertain.
    writeTree({ 'tests/unit/feature.test.mjs': COMPLIANT }, {});
    const files = ['tests/unit/feature.test.mjs'];
    const result = await review({ workingTree: { allowedFiles: files, diff: files.map(fileDiff).join(''), changedFiles: files } });
    const entry = taggedLine(promptSent(), TIMEOUT_REQ);
    expect(result.acCoverage.covered).toContain(entry);
    expect(result.acCoverage.uncertain).not.toContain(entry);
    expect(showCalls()).toEqual([]);
    expect(result.acCoverageReconciliation[0].observation).toMatchObject({
      source: 'subprocessTimeoutScan',
      tree: 'workingTree',
      files,
      violations: [],
    });
  });

  it('leaves acCoverage and records unchanged for a review with no subprocess-timeout requirement', async () => {
    writeTree({ 'tests/unit/other.test.mjs': VIOLATING });
    readNoteMock.mockImplementation(() => storyNote([PLAIN_REQ]));
    chatMock.mockImplementation(replyFromPrompt({ literal: [UNDECIDABLE] }));
    const result = await review();
    expect(result.acCoverage.uncertain).toEqual([UNDECIDABLE]);
    expect(result.acCoverage.covered).not.toContain(UNDECIDABLE);
    expect(result).not.toHaveProperty('acCoverageReconciliation');
    expect(Object.keys(result).sort()).toEqual(RESULT_KEYS);
  });

  it('leaves the criterion uncertain with no record when a changed test file holds only an execFileSync call', async () => {
    writeTree({ 'tests/unit/feature.test.mjs': EXEC_FILE_ONLY });
    const result = await review();
    const entry = taggedLine(promptSent(), TIMEOUT_REQ);
    expect(entry).toBeTruthy();
    // The file WAS read from HEAD, so the entry stays uncertain because of the call form, not an unreadable file.
    expect(showCalls().map(([, a]) => a[1])).toEqual(['HEAD:tests/unit/feature.test.mjs']);
    expect(result.acCoverage.uncertain).toContain(entry);
    expect(result.acCoverage.covered).not.toContain(entry);
    expect(result).not.toHaveProperty('acCoverageReconciliation');
    expect(reasonOf(suppression(result))).toContain('ac_coverage_uncertain');
  });

  it('leaves the criterion uncertain with no record when a flagged call sits in a file with a setTimeout kill guard', async () => {
    writeTree({ 'tests/unit/feature.test.mjs': VIOLATING_WITH_KILL_GUARD });
    const result = await review();
    const entry = taggedLine(promptSent(), TIMEOUT_REQ);
    expect(entry).toBeTruthy();
    expect(showCalls().map(([, a]) => a[1])).toEqual(['HEAD:tests/unit/feature.test.mjs']);
    expect(result.acCoverage.uncertain).toContain(entry);
    expect(result.acCoverage.notCovered).not.toContain(entry);
    expect(result).not.toHaveProperty('acCoverageReconciliation');
  });

  it('leaves the criterion uncertain with no record when a changed test file reaches child_process only through a renamed binding', async () => {
    writeTree({ 'tests/unit/feature.test.mjs': RENAMED_ONLY });
    const result = await review();
    const entry = taggedLine(promptSent(), TIMEOUT_REQ);
    expect(entry).toBeTruthy();
    // Read once from HEAD: uncertain comes from the renamed binding, not from an unreadable file.
    expect(showCalls().map(([, a]) => a[1])).toEqual(['HEAD:tests/unit/feature.test.mjs']);
    expect(result.acCoverage.uncertain).toContain(entry);
    expect(result.acCoverage.covered).not.toContain(entry);
    expect(result.acCoverage.notCovered).not.toContain(entry);
    expect(result).not.toHaveProperty('acCoverageReconciliation');
    expect(reasonOf(suppression(result))).toContain('ac_coverage_uncertain');
  });

  it('leaves the criterion uncertain with no record when a call follows a URL on the same line of a changed test file', async () => {
    writeTree({ 'tests/unit/feature.test.mjs': URL_THEN_CALL });
    const result = await review();
    const entry = taggedLine(promptSent(), TIMEOUT_REQ);
    expect(entry).toBeTruthy();
    expect(showCalls().map(([, a]) => a[1])).toEqual(['HEAD:tests/unit/feature.test.mjs']);
    expect(result.acCoverage.uncertain).toContain(entry);
    expect(result.acCoverage.covered).not.toContain(entry);
    expect(result).not.toHaveProperty('acCoverageReconciliation');
    expect(reasonOf(suppression(result))).toContain('ac_coverage_uncertain');
  });

  it('leaves the criterion uncertain with no record when a call follows a regex literal ending in an escaped slash on the same line of a changed test file', async () => {
    writeTree({ 'tests/unit/feature.test.mjs': REGEX_THEN_CALL });
    const result = await review();
    const entry = taggedLine(promptSent(), TIMEOUT_REQ);
    expect(entry).toBeTruthy();
    expect(showCalls().map(([, a]) => a[1])).toEqual(['HEAD:tests/unit/feature.test.mjs']);
    expect(result.acCoverage.uncertain).toContain(entry);
    expect(result.acCoverage.covered).not.toContain(entry);
    expect(result).not.toHaveProperty('acCoverageReconciliation');
    expect(reasonOf(suppression(result))).toContain('ac_coverage_uncertain');
  });

  it('leaves the criterion uncertain with no record when a backtick inside a regex literal on an earlier line hides a later call behind a URL in a changed test file', async () => {
    writeTree({ 'tests/unit/feature.test.mjs': TEMPLATE_DESYNC_THEN_CALL });
    const result = await review();
    const entry = taggedLine(promptSent(), TIMEOUT_REQ);
    expect(entry).toBeTruthy();
    expect(showCalls().map(([, a]) => a[1])).toEqual(['HEAD:tests/unit/feature.test.mjs']);
    expect(result.acCoverage.uncertain).toContain(entry);
    expect(result.acCoverage.covered).not.toContain(entry);
    expect(result).not.toHaveProperty('acCoverageReconciliation');
    expect(reasonOf(suppression(result))).toContain('ac_coverage_uncertain');
  });

  it('does not decide a subprocess-timeout requirement that names a source module', async () => {
    writeTree({ 'src/feature.mjs': 'export const feature = 1;\n', 'tests/unit/feature.test.mjs': COMPLIANT });
    readNoteMock.mockImplementation(() => storyNote([PLAIN_REQ, SOURCE_TIMEOUT_REQ]));
    chatMock.mockImplementation(replyFromPrompt({ fromPrompt: [SOURCE_TIMEOUT_REQ] }));
    const result = await review();
    const entry = taggedLine(promptSent(), SOURCE_TIMEOUT_REQ);
    expect(entry).toBeTruthy();
    expect(showCalls()).toEqual([]);
    expect(result.acCoverage.uncertain).toContain(entry);
    expect(result.acCoverage.covered).not.toContain(entry);
    expect(result).not.toHaveProperty('acCoverageReconciliation');
  });

  it('scans only JavaScript and TypeScript test files, so a changed test-named note or snapshot alone leaves the criterion uncertain', async () => {
    // Both basenames hold a test segment but are not code; their content would be a violation if scanned.
    const nonCode = { 'notes/backlog.test.flaky-suite.md': VIOLATING, 'tests/unit/__snapshots__/feature.test.mjs.snap': VIOLATING };
    writeTree(nonCode);
    const alone = await review();
    const entry = taggedLine(promptSent(), TIMEOUT_REQ);
    expect(showCalls()).toEqual([]);
    expect(alone.acCoverage.uncertain).toContain(entry);
    expect(alone).not.toHaveProperty('acCoverageReconciliation');
    // Beside a compliant code test file, only the code file is scanned and recorded.
    writeTree({ ...nonCode, 'tests/unit/feature.test.mjs': COMPLIANT });
    const mixed = await review();
    expect(mixed.acCoverage.covered).toContain(entry);
    expect(mixed.acCoverageReconciliation[0].observation.files).toEqual(['tests/unit/feature.test.mjs']);
    expect(showCalls().map(([, a]) => a[1])).toEqual(['HEAD:tests/unit/feature.test.mjs']);
  });
});

describe('buildReviewPrompt Process Requirements section', () => {
  let tmpRoot = null;
  afterEach(() => {
    if (tmpRoot) fs.rmSync(tmpRoot, { recursive: true, force: true });
    tmpRoot = null;
  });

  const CHANGED = ['src/feature.mjs'];
  const prompt = (story) =>
    buildReviewPrompt({ diff: CHANGED.map(fileDiff).join(''), story, ragContext: [], changedFiles: CHANGED });
  const sectionOf = (raw) => {
    const at = raw.indexOf('### Process Requirements');
    return at === -1 ? null : raw.slice(at).split('\n\n')[0];
  };

  it('renders each [process] testRequirement verbatim under a stable identifier and nothing for a story without them', () => {
    const raw = prompt(storyNote([PLAIN_REQ, PROCESS_REQ, 'another plain one', PROCESS_REQ_TESTS]));
    const section = sectionOf(raw);
    expect(section).not.toBeNull();
    expect(raw.split('### Process Requirements')).toHaveLength(2);
    const lines = section.split('\n').filter((l) => /^\[P\d+\] /.test(l));
    expect(lines).toEqual([`[P1] ${PROCESS_REQ}`, `[P2] ${PROCESS_REQ_TESTS}`]);
    expect(section).not.toContain(PLAIN_REQ);
    expect(section).not.toContain('another plain one');
    // Inside the story section, after Testing Requirements.
    const story = raw.slice(raw.indexOf('## Story Being Implemented'));
    expect(story.indexOf('### Process Requirements')).toBeGreaterThan(story.indexOf('### Testing Requirements'));
    expect(raw.indexOf('### Process Requirements')).toBeLessThan(raw.indexOf('## Diff to Review'));

    const without = (() => {
      const s = storyNote([]);
      delete s.testRequirements;
      return prompt(s);
    })();
    expect(sectionOf(without)).toBeNull();
    expect(prompt(storyNote([PLAIN_REQ, 'another plain one']))).toBe(without);
    expect(prompt(storyNote([]))).toBe(without);
  });

  it('the real readNote supplies frontmatter testRequirements that reach the prompt runReview sends', async () => {
    const { readNote: realReadNote } = await vi.importActual('../../packages/mcp-rks/src/dendron.mjs');
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'process-criteria-evidence-'));
    fs.mkdirSync(path.join(tmpRoot, 'notes'));
    const note = [
      '---',
      `id: "${PROBLEM_ID}"`,
      'title: "A fixture story"',
      'desc: "A fixture description"',
      'testRequirements:',
      `  - "${PLAIN_REQ}"`,
      `  - "${PROCESS_REQ}"`,
      '---',
      '',
      AC_CONTENT,
    ].join('\n');
    fs.writeFileSync(path.join(tmpRoot, 'notes', `${PROBLEM_ID}.md`), note);
    readNoteMock.mockImplementation((...args) => realReadNote(...args));
    contextRoot = tmpRoot;

    const loaded = realReadNote(path.join(tmpRoot, 'notes'), PROBLEM_ID);
    expect(loaded.testRequirements).toEqual([PLAIN_REQ, PROCESS_REQ]);

    const result = await review();
    expect(result.ok).toBe(true);
    expect(readNoteMock).toHaveBeenCalledWith(path.join(tmpRoot, 'notes'), PROBLEM_ID);
    expect(promptSent()).toContain(`[P1] ${PROCESS_REQ}`);
    expect(sectionOf(promptSent())).not.toContain(PLAIN_REQ);
  });
});
