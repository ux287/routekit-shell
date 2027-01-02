/**
 * backlog.fix.ship-review-truncated-diff-absence-findings
 *
 * The ship reviewer is shown at most REVIEW_DIFF_CHAR_CAP characters of the diff.
 * A finding that asserts something is ABSENT cannot be issued at block severity
 * from a view that could not contain the evidence. Findings about content the
 * reviewer DID see, and server-side pattern findings computed from the FULL diff,
 * keep their severity. Truncation is reported as its own signal (diffTruncation),
 * derived server-side, never from the model.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ensureTelemetryStorage } from '@routekit/telemetry';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../..');
const FAKE_ROOT = path.join(REPO_ROOT, 'tests', '.tmp', 'truncated-diff-nonexistent-root');

const chatMock = vi.fn();
const readNoteMock = vi.fn(() => null);

let currentDiff = '';
let currentNames = '';
// A Story: trailer commit behind the diff base makes the review story-partial (isDiffPartialForStory).
let currentLog = '';

vi.mock('../../packages/mcp-rks/src/llm/clients.mjs', () => ({
  loadEnv: vi.fn(() => ({ anthropicKey: 'test-key-not-a-real-credential' })),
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
    // No earlier commit for this story: partialDiff is false, so truncation is isolated.
    if (args[0] === 'log') return { stdout: currentLog, stderr: '', status: 0 };
    if (args.includes('--name-only')) return { stdout: currentNames, stderr: '', status: 0 };
    return { stdout: currentDiff, stderr: '', status: 0 };
  };
  return { spawnSync: impl, default: { spawnSync: impl } };
});

const { runReview, buildReviewPrompt, computeDiffTruncation, REVIEW_DIFF_CHAR_CAP } = await import(
  '../../packages/mcp-rks/src/server/review.mjs'
);
const {
  resolvePhaseAdvanceSuppression,
  buildOffRailReviewStep,
  blockSeverityFindingCount,
  resolveOffRailHalt,
  runOffRailEnforcementGate,
} =
  await import('../../packages/mcp-rks/src/server/guardrails-audit.mjs');
const { buildReviewStepEntry } = await import('../../packages/mcp-rks/src/server/story-ship.mjs');
const { loadContext } = await import('../../packages/mcp-rks/src/server/project.mjs');

const CAP = 50000;
// review.mjs default policy blockCategories (option C binds rule 1 to this list in production).
const DEFAULT_BLOCK_CATEGORIES = ['enforcement_modification', 'security_issue'];

function fileDiff(file, bodyLines) {
  return (
    [
      `diff --git a/${file} b/${file}`,
      'new file mode 100644',
      '--- /dev/null',
      `+++ b/${file}`,
      `@@ -0,0 +1,${bodyLines.length} @@`,
      ...bodyLines.map((l) => `+${l}`),
    ].join('\n') + '\n'
  );
}

const MID_LINES = Array.from({ length: 600 }, () => 'a'.repeat(99)); // ~60,600 chars: the cut lands inside

function makeDiff({ big, secrets }) {
  const early = fileDiff('src/early.mjs', [
    'export const x = 1;',
    ...(secrets ? ['const password = "fixture-not-a-secret";'] : []),
  ]);
  const mid = fileDiff('docs/a.md', big ? MID_LINES : ['short']);
  const late = fileDiff('src/late.mjs', [
    'export const LATE_ONLY_MARKER = 1;',
    ...(secrets ? ['const password = "fixture-late-not-a-secret";'] : []),
  ]);
  return early + mid + late;
}

const NAMES = 'src/early.mjs\ndocs/a.md\nsrc/late.mjs\n';

// Independent oracle: the new-side number of the last docs/a.md line WHOLLY inside the cap.
function oracleLastIncludedLine(diff, file) {
  const included = diff.slice(0, CAP);
  const start = included.indexOf(`+++ b/${file}\n`);
  const hunkBody = included.indexOf('\n', included.indexOf('@@ ', start)) + 1;
  const parts = included.slice(hunkBody).split('\n');
  parts.pop(); // the cut (or empty) remainder is not a whole line
  return parts.length; // every body line is an addition starting at new-side line 1
}

const storyWithAc = () => ({
  title: 'A story',
  desc: 'A description',
  content:
    '# A story\n\n## Acceptance Criteria\n\n- [ ] AC1 does a thing\n- [ ] AC2 does another\n\n' +
    '## Testing Requirements\n\n- a test\n',
});

const AC_COVERAGE = { assessed: true, covered: ['AC1 does a thing'], notCovered: ['AC2 does another'], uncertain: [] };

const MIXED_CLAIM = {
  verdict: 'block',
  summary: 'reviewer saw a cut diff',
  findings: [
    { category: 'ac_coverage', severity: 'block', message: 'AC2 is not implemented' },
    { category: 'test_coverage', severity: 'block', file: 'docs/a.md', message: 'diff cut mid-file; impossible to verify the last assertion' },
    { category: 'other', severity: 'block', file: 'src/late.mjs', message: 'late.mjs does not export the handler' },
    { category: 'missing_error_handling', severity: 'block', file: 'src/early.mjs', message: 'early.mjs swallows an error on an included line' },
  ],
  acCoverage: AC_COVERAGE,
};

// The third occurrence: the ONLY block finding is about a test cut mid-statement.
// verdict 'warn' (ARCH round 1, Item 3a): with 'block', the default verdictMode 'warn' sets a
// downgradeReason that rule 1 of resolvePhaseAdvanceSuppression returns verbatim, so the
// converse could never read block_severity_finding. The verdict cap (decision (i)) is pinned
// by its own block-verdict fixture, not by this one.
const CUT_TEST_CLAIM = {
  verdict: 'warn',
  summary: 'truncated at expect(ne',
  findings: [
    { category: 'test_coverage', severity: 'block', file: 'docs/a.md', message: 'The diff is truncated at expect(ne' },
  ],
  acCoverage: AC_COVERAGE,
};

const runReviewUnderTest = () =>
  runReview({ projectId: 'routekit-shell-core', problemId: 'backlog.fix.some-story', branch: 'staging', targetBranch: 'abc1234' });

// backlog.fix.ship-review-covers-whole-diff: every part of an over-cap diff now reaches a
// reviewer, so a big:true review is truncated only when a reviewer call fails. makeDiff({ big:
// true }) plans four calls: src/early.mjs, docs/a.md piece 1, docs/a.md piece 2, src/late.mjs.
// The fixtures below fail the call carrying docs/a.md's SECOND piece (a non-first call), so
// docs/a.md is partly seen and must be reported unseen; the other files are seen whole.
const BIG_FAILED_CALL = 2;
const BIG_CALL_COUNT = 4;
/**
 * Every planned reviewer call answers `reply` (a string, or (index) => string, called with the
 * planned call index) except planned call `failAt`, which rejects on its first attempt AND on its
 * one re-send (backlog.fix.ship-review-resends-failed-reviewer-call), so it stays failed.
 */
function repliesFailingCall(reply, failAt = BIG_FAILED_CALL) {
  let n = 0;
  chatMock.mockImplementation(async () => {
    const i = n++;
    if (i === failAt || i === failAt + 1) throw new Error('simulated reviewer outage');
    const planned = i > failAt + 1 ? i - 1 : i;
    return typeof reply === 'function' ? reply(planned) : reply;
  });
}

const byFile = (result, category, file) =>
  result.findings.filter((f) => f.category === category && (file === undefined || f.file === file));

beforeEach(() => {
  chatMock.mockReset();
  readNoteMock.mockReset();
  readNoteMock.mockImplementation(() => storyWithAc());
  currentNames = NAMES;
  currentLog = '';
  ensureTelemetryStorage(FAKE_ROOT).emit.mockClear();
});

describe('computeDiffTruncation — server-derived, never from the model', () => {
  it('the cap is the 50,000-character prompt cap', () => {
    expect(REVIEW_DIFF_CHAR_CAP).toBe(CAP);
  });

  it('returns null at or under the cap', () => {
    expect(computeDiffTruncation('x'.repeat(CAP))).toBeNull();
    expect(computeDiffTruncation(makeDiff({ big: false, secrets: true }))).toBeNull();
  });

  it('names the unseen files and the file cut mid-hunk with its last wholly included line', () => {
    const diff = makeDiff({ big: true, secrets: true });
    const t = computeDiffTruncation(diff);
    expect(t.truncated).toBe(true);
    expect(t.originalChars).toBe(diff.length);
    expect(t.includedChars).toBe(CAP);
    expect(t.unseenFiles).toEqual(['src/late.mjs']);
    expect(t.partialFile).toEqual({ file: 'docs/a.md', lastIncludedLine: oracleLastIncludedLine(diff, 'docs/a.md') });
    expect(t.reason).toMatch(/\bdiff_truncated\b/);
    expect(t.reason).toContain(String(diff.length));
    expect(t.reason).toContain(String(CAP));
  });

  it('a cut exactly on a file boundary has no partial file', () => {
    const base = Array.from({ length: 400 }, () => 'a'.repeat(99));
    const probe = fileDiff('docs/a.md', [...base, '']);
    const exact = fileDiff('docs/a.md', [...base, 'b'.repeat(CAP - probe.length)]);
    expect(exact.length).toBe(CAP);
    const diff = exact + fileDiff('src/late.mjs', ['export const LATE_ONLY_MARKER = 1;']);
    const t = computeDiffTruncation(diff);
    expect(t.partialFile).toBeNull();
    expect(t.unseenFiles).toEqual(['src/late.mjs']);
  });
});

describe('buildReviewPrompt discloses truncation', () => {
  it('states DIFF TRUNCATED, the sizes and the unseen files, and carries nothing past the cut', () => {
    const diff = makeDiff({ big: true, secrets: false });
    const prompt = buildReviewPrompt({ diff, story: storyWithAc(), ragContext: [], changedFiles: NAMES.trim().split('\n') });
    expect(prompt).toContain('DIFF TRUNCATED');
    // ARCH round 1, Item 3b: `## Changed Files` already lists every path, so assert inside the
    // notice paragraph, not anywhere in the prompt.
    const notice = prompt.slice(prompt.indexOf('DIFF TRUNCATED')).split('\n\n')[0];
    expect(notice).toContain(String(diff.length));
    expect(notice).toContain('src/late.mjs');
    expect(notice).toContain('docs/a.md');
    expect(prompt).not.toContain('LATE_ONLY_MARKER');
  });

  it('an untruncated diff carries no truncation notice and is included whole', () => {
    const diff = makeDiff({ big: false, secrets: false });
    const prompt = buildReviewPrompt({ diff, story: storyWithAc(), ragContext: [], changedFiles: NAMES.trim().split('\n') });
    expect(prompt).not.toContain('DIFF TRUNCATED');
    expect(prompt).toContain('LATE_ONLY_MARKER');
  });
});

describe('runReview on a truncated diff', () => {
  it('records the signal, makes coverage unassessable, and downgrades only absence findings', async () => {
    currentDiff = makeDiff({ big: true, secrets: true });
    repliesFailingCall(JSON.stringify(MIXED_CLAIM));
    const result = await runReviewUnderTest();

    expect(result.ok).toBe(true);
    // backlog.fix.ship-review-covers-whole-diff: docs/a.md (longer than the cap on its own) is
    // split into two piece calls instead of cut; the call carrying its second piece failed, so
    // docs/a.md is reported unseen. No call is cut, so no prompt carries a truncation notice.
    // The failed call is re-sent once and fails again, so one chat call more than the plan
    // (backlog.fix.ship-review-resends-failed-reviewer-call).
    expect(chatMock).toHaveBeenCalledTimes(BIG_CALL_COUNT + 1);
    expect(result.diffTruncation).toMatchObject({ truncated: true, unseenFiles: ['docs/a.md'], partialFile: null });
    expect(result.reviewCalls[BIG_FAILED_CALL]).toMatchObject({ ok: false, files: ['docs/a.md'] });
    expect(chatMock.mock.calls.some((c) => c[0].prompt.includes('DIFF TRUNCATED'))).toBe(false);

    // backlog.fix.review-ac-coverage-per-criterion: truncation no longer collapses into
    // partialDiff, so coverage stays assessable; the truncated case is judged per criterion.
    expect(result.acCoverage.assessable).toBe(true);
    expect(result.acCoverage.assessed).toBe(true);

    // Absence findings: downgraded, and the message names the truncation.
    for (const [category, file] of [['ac_coverage', undefined], ['test_coverage', 'docs/a.md']]) {
      const [f] = byFile(result, category, file);
      expect(f.severity, category).toBe('warn');
      expect(f.message, category).toMatch(/\bdiff_truncated\b/);
    }

    // Included content keeps its severity: an LLM finding on a wholly seen file...
    expect(byFile(result, 'missing_error_handling', 'src/early.mjs')[0].severity).toBe('block');
    // ...including src/late.mjs, which a later call now sees whole.
    expect(byFile(result, 'other', 'src/late.mjs')[0].severity).toBe('block');
    // ...and server-side pattern findings, which are computed from the FULL diff.
    const security = byFile(result, 'security_issue');
    expect(security.length).toBeGreaterThan(0);
    for (const f of security) expect(f.severity).toBe('block');
  });

  it('THE CONVERSE — under the cap nothing changes', async () => {
    currentDiff = makeDiff({ big: false, secrets: true });
    chatMock.mockResolvedValue(JSON.stringify(MIXED_CLAIM));
    const result = await runReviewUnderTest();

    expect('diffTruncation' in result).toBe(false);
    expect(chatMock.mock.calls[0][0].prompt).not.toContain('DIFF TRUNCATED');
    expect(result.acCoverage.assessable).toBe(true);
    expect(byFile(result, 'ac_coverage')[0].severity).toBe('block');
    expect(byFile(result, 'test_coverage', 'docs/a.md')[0].severity).toBe('block');
    expect(byFile(result, 'other', 'src/late.mjs')[0].severity).toBe('block');
    for (const f of result.findings) expect(f.message || '').not.toMatch(/\bdiff_truncated\b/);
  });
});

describe('per-criterion coverage on a truncated review (backlog.fix.review-ac-coverage-per-criterion)', () => {
  const reply = (acCoverage) =>
    JSON.stringify({ verdict: 'pass', summary: 'part reviewed', findings: [], acCoverage: { assessed: true, notCovered: [], uncertain: [], covered: [], ...acCoverage } });

  // Four planned calls (src/early.mjs, docs/a.md piece 1, docs/a.md piece 2, src/late.mjs);
  // the piece-2 call fails, so the review is truncated. The successful calls each name
  // criteria in their own words and together cover AC1 and AC2.
  function replyFullyCoveredAcrossCalls() {
    const byIndex = [
      reply({ covered: ['AC1: early.mjs exports x, which does the thing'], uncertain: ['AC2 does another'] }),
      reply({ covered: ['AC2: the docs describe the other thing'] }),
      null,
      reply({ covered: ['AC1 does a thing (late.mjs keeps it)'] }),
    ];
    repliesFailingCall((i) => byIndex[i]);
  }

  let gateRoots = [];
  afterEach(() => {
    for (const root of gateRoots) fs.rmSync(root, { recursive: true, force: true });
    gateRoots = [];
  });
  async function runGate() {
    const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'per-criterion-gate-'));
    gateRoots.push(projectRoot);
    return runOffRailEnforcementGate({
      projectRoot,
      projectId: 'routekit-shell-core',
      activeSession: { problemId: 'backlog.fix.some-story', branch: 'staging', headCommit: 'abc1234' },
      changedFiles: NAMES.trim().split('\n'),
      allowedFiles: [],
      gate: 'gate_beta',
      override: null,
    });
  }

  it('a truncated review whose calls together cover every criterion permits with ac_coverage_truncated_diff_covered', async () => {
    currentDiff = makeDiff({ big: true, secrets: false });
    replyFullyCoveredAcrossCalls();
    const result = await runReviewUnderTest();
    const t = result.diffTruncation;
    expect(t.truncated).toBe(true);
    expect(result.acCriteriaCoverage).toEqual({ criteria: 2, covered: 2, allCovered: true });
    expect(Object.keys(result.acCoverage).sort()).toEqual(['assessable', 'assessed', 'covered', 'notCovered', 'uncertain']);
    const outcome = resolvePhaseAdvanceSuppression(buildOffRailReviewStep(result));
    expect(outcome.suppress).toBe(false);
    expect(outcome.reason).toMatch(/^ac_coverage_truncated_diff_covered/);
    expect(outcome.reason).toContain(`${t.unseenFiles.length} file(s) never reviewed`);
    expect(outcome.unseenFiles).toEqual(t.unseenFiles);
    expect(outcome.partialFile).toEqual(t.partialFile);
    expect(outcome.partialFiles).toEqual(Array.isArray(t.partialFiles) ? t.partialFiles : t.partialFile ? [t.partialFile] : []);
    expect(outcome.originalChars).toBe(t.originalChars);
    expect(outcome.includedChars).toBe(t.includedChars);
  });

  it('through the real off-rail gate, a fully covered truncated review publishes a null suppression and the covered notice', async () => {
    currentDiff = makeDiff({ big: true, secrets: false });
    replyFullyCoveredAcrossCalls();
    const result = await runGate();
    expect(result.steps[0].diffTruncation?.truncated).toBe(true);
    expect(result.haltReason).toBeNull();
    expect(result.phaseAdvanceSuppression).toBeNull();
    expect(result.phaseAdvanceNotice).toMatch(/^ac_coverage_truncated_diff_covered/);
  });

  it('a truncated review with a criterion uncertain in every call that lists it still suppresses as ac_coverage_truncated_diff', async () => {
    currentDiff = makeDiff({ big: true, secrets: false });
    repliesFailingCall(reply({ covered: ['AC1 does a thing'], uncertain: ['AC2 does another'] }));
    const outcome = resolvePhaseAdvanceSuppression(buildOffRailReviewStep(await runReviewUnderTest()));
    expect(outcome.suppress).not.toBe(false);
    expect(outcome.reason).toMatch(/\bac_coverage_truncated_diff\b/);
    expect(outcome.reason).not.toContain('ac_coverage_truncated_diff_covered');
  });

  it('a truncated review with a criterion no call accounts for still suppresses as ac_coverage_truncated_diff', async () => {
    currentDiff = makeDiff({ big: true, secrets: false });
    repliesFailingCall(reply({ covered: ['AC1 does a thing'] }));
    const result = await runReviewUnderTest();
    expect(result.acCriteriaCoverage.allCovered).toBe(false);
    const outcome = resolvePhaseAdvanceSuppression(buildOffRailReviewStep(result));
    expect(outcome.suppress).not.toBe(false);
    expect(outcome.reason).toMatch(/\bac_coverage_truncated_diff\b/);
    expect(outcome.reason).not.toContain('ac_coverage_truncated_diff_covered');
  });

  it('a truncated review with every criterion covered and an unresolvable uncertain entry still suppresses', async () => {
    currentDiff = makeDiff({ big: true, secrets: false });
    repliesFailingCall(
      reply({ covered: ['AC1 does a thing', 'AC2 does another'], uncertain: ['[P9] a criterion this story does not have'] }),
    );
    const result = await runReviewUnderTest();
    expect(result.acCoverage.uncertain).toContain('[P9] a criterion this story does not have');
    const outcome = resolvePhaseAdvanceSuppression(buildOffRailReviewStep(result));
    expect(outcome.suppress).not.toBe(false);
    expect(outcome.reason).toMatch(/\bac_coverage_truncated_diff\b/);
    expect(outcome.reason).not.toContain('ac_coverage_truncated_diff_covered');
  });

  it('a review that is both story-partial and truncated never yields ac_coverage_truncated_diff_covered', async () => {
    currentDiff = makeDiff({ big: true, secrets: false });
    currentLog = 'a'.repeat(40) + '\n';
    replyFullyCoveredAcrossCalls();
    const result = await runReviewUnderTest();
    expect(result.diffTruncation.truncated).toBe(true);
    expect(result.acCoverage.assessable).toBe(false);
    const outcome = resolvePhaseAdvanceSuppression(buildOffRailReviewStep(result));
    expect(outcome.suppress).not.toBe(false);
    expect(outcome.reason).toMatch(/\bac_coverage_truncated_diff\b/);
    expect(outcome.reason).not.toContain('ac_coverage_truncated_diff_covered');
  });

  it('an untruncated single-call review keeps the reviewer acCoverage lists verbatim', async () => {
    currentDiff = makeDiff({ big: false, secrets: false });
    const lists = { covered: ['AC1: paraphrased coverage of the thing'], notCovered: [], uncertain: ['AC2 does another', 'AC1 does a thing'] };
    chatMock.mockResolvedValue(reply(lists));
    const result = await runReviewUnderTest();
    expect(chatMock).toHaveBeenCalledTimes(1);
    expect('diffTruncation' in result).toBe(false);
    expect('acCriteriaCoverage' in result).toBe(false);
    expect(result.acCoverage.covered).toEqual(lists.covered);
    expect(result.acCoverage.notCovered).toEqual(lists.notCovered);
    expect(result.acCoverage.uncertain).toEqual(lists.uncertain);
    expect(result.acCoverage.assessable).toBe(true);
  });

  it('a truncated step without the all-criteria-covered signal still suppresses as ac_coverage_truncated_diff', () => {
    // Fail closed on the signal: a hand-built step names every criterion covered but does not
    // carry the runReview signal, so rule 3a suppresses exactly as before this story. The
    // assessable:false shape is the pre-change one (suppression-review-record-all-reasons :269);
    // the assessable:true shape is what a truncated review may carry once truncation stops
    // flowing into bindAcAssessment.
    const t = { truncated: true, unseenFiles: ['src/u.mjs'], partialFile: { file: 'src/p.mjs', lastIncludedLine: 9 }, originalChars: 300000, includedChars: 200000 };
    const covered = { assessed: true, covered: ['AC1 does a thing', 'AC2 does another'], notCovered: [], uncertain: [] };
    const base = { step: 'review', ok: true, verdict: 'pass', findingCount: 0, findings: [], diffTruncation: t };
    const legacy = resolvePhaseAdvanceSuppression({ ...base, acCoverage: { ...covered, assessable: false } });
    const unsignalled = resolvePhaseAdvanceSuppression({ ...base, acCoverage: { ...covered, assessable: true } });
    expect(legacy.suppress).not.toBe(false);
    expect(legacy.reason).toMatch(/\bac_coverage_truncated_diff\b/);
    expect(legacy.reason).not.toContain('ac_coverage_truncated_diff_covered');
    expect(unsignalled.suppress).not.toBe(false);
    expect(unsignalled.reason).toMatch(/\bac_coverage_truncated_diff\b/);
    expect(unsignalled.reason).not.toContain('ac_coverage_truncated_diff_covered');
    expect(unsignalled.unseenFiles).toEqual(['src/u.mjs']);
  });

  it("the covered permit carries the server-measured truncation measurements, not the reviewer's", async () => {
    currentDiff = makeDiff({ big: true, secrets: false });
    const MODEL = {
      unseenFiles: ['model/invented-unseen.mjs'],
      partialFile: { file: 'model/invented-cut.mjs', lastIncludedLine: 99999 },
      partialFiles: [{ file: 'model/invented-cut.mjs', lastIncludedLine: 99999 }],
      originalChars: 7,
      includedChars: 3,
    };
    repliesFailingCall(
      JSON.stringify({
        verdict: 'pass',
        summary: 'all criteria covered',
        findings: [],
        acCoverage: { assessed: true, covered: ['AC1 does a thing', 'AC2 does another'], notCovered: [], uncertain: [] },
        diffTruncation: { truncated: true, ...MODEL },
        ...MODEL,
      }),
    );
    const result = await runReviewUnderTest();
    const t = result.diffTruncation;
    expect(t.truncated).toBe(true);
    const outcome = resolvePhaseAdvanceSuppression(buildOffRailReviewStep(result));
    expect(outcome.suppress).toBe(false);
    expect(outcome.reason).toMatch(/^ac_coverage_truncated_diff_covered/);
    expect(outcome.unseenFiles).toEqual(t.unseenFiles);
    expect(outcome.partialFile).toEqual(t.partialFile);
    expect(outcome.partialFiles).toEqual(Array.isArray(t.partialFiles) ? t.partialFiles : t.partialFile ? [t.partialFile] : []);
    expect(outcome.originalChars).toBe(t.originalChars);
    expect(outcome.includedChars).toBe(t.includedChars);
    expect(t.originalChars).not.toBe(MODEL.originalChars);
    expect(JSON.stringify(outcome)).not.toContain('model/invented');
  });
});

describe('the signal reaches both ship paths and the phase-advance gate', () => {
  it('THE REPRODUCTION — a test cut mid-statement suppresses the advance (backlog.fix.offrail-ship-advances-on-truncated-review), the reason names truncation, and the remedy is operable', async () => {
    currentDiff = makeDiff({ big: true, secrets: false });
    repliesFailingCall(JSON.stringify(CUT_TEST_CLAIM));
    const result = await runReviewUnderTest();

    const step = buildOffRailReviewStep(result);
    expect(step.diffTruncation).toEqual(result.diffTruncation);
    expect(blockSeverityFindingCount(step)).toBe(0);
    expect(resolveOffRailHalt({ posture: 'block', reviewStep: step, scopeStep: { ok: true } })).toBeNull();

    const outcome = resolvePhaseAdvanceSuppression(step);
    expect(outcome.reason).toMatch(/\bac_coverage_truncated_diff\b/);
    expect(outcome.reason).not.toMatch(/\bac_coverage_partial_diff\b/);
    expect(outcome).toBeTruthy();
    expect(outcome.suppress).not.toBe(false);
    // The remedy is operable from this branch: rks_phase_repair, not the rule-5 flag.
    expect(typeof outcome.remedy).toBe('string');
    expect(outcome.remedy.length).toBeGreaterThan(0);
    expect(outcome.remedy).toContain('rks_phase_repair');
    expect(outcome.remedy).not.toContain('advancePhaseOnUnassessedAC');
    // backlog.fix.ship-review-covers-whole-diff: the remedy names the failed review call.
    expect(outcome.remedy).toContain('truncat');

    expect(buildReviewStepEntry(result).diffTruncation).toEqual(result.diffTruncation);
  });

  it('THE CONVERSE — the same finding on an untruncated diff keeps block severity (option C, v0.66.0)', async () => {
    currentDiff = makeDiff({ big: false, secrets: false });
    chatMock.mockResolvedValue(JSON.stringify(CUT_TEST_CLAIM));
    const result = await runReviewUnderTest();

    const step = buildOffRailReviewStep(result);
    expect('diffTruncation' in step).toBe(false);
    expect('diffTruncation' in buildReviewStepEntry(result)).toBe(false);
    expect(blockSeverityFindingCount(step)).toBe(1);
    // The production discriminator that survives option C: posture block still halts on
    // a block finding in ANY category (resolveOffRailHalt is unchanged by option C).
    expect(resolveOffRailHalt({ posture: 'block', reviewStep: step, scopeStep: { ok: true } })).toBe('review_block_finding');
    // Fail-closed posture (no blockCategories passed): rule 1 honours every block finding.
    expect(resolvePhaseAdvanceSuppression(step).reason).toMatch(/\bblock_severity_finding\b/);
    // Production posture (the gate passes policy.blockCategories): option C does NOT honour a
    // test_coverage block, so rule 1 is not the reason; the fixture's notCovered AC decides.
    const prod = resolvePhaseAdvanceSuppression(step, { blockCategories: DEFAULT_BLOCK_CATEGORIES });
    expect(prod.reason).not.toMatch(/\bblock_severity_finding\b/);
    expect(prod.reason).not.toMatch(/\bac_coverage_truncated_diff\b/);
    expect(prod.reason).toMatch(/\bac_not_covered\b/);
  });

  it('THE REPRODUCTION under the production blockCategories — suppresses as ac_coverage_truncated_diff, and a surviving non-honoured block is named', async () => {
    currentDiff = makeDiff({ big: true, secrets: false });
    repliesFailingCall(JSON.stringify(CUT_TEST_CLAIM));
    const cut = buildOffRailReviewStep(await runReviewUnderTest());
    const cutOutcome = resolvePhaseAdvanceSuppression(cut, { blockCategories: DEFAULT_BLOCK_CATEGORIES });
    expect(cutOutcome.reason).toMatch(/\bac_coverage_truncated_diff\b/);
    expect(cutOutcome.suppress).not.toBe(false);

    // MIXED_CLAIM keeps a missing_error_handling block on the wholly seen src/early.mjs. It is
    // not in blockCategories, so rule 1 skips it, and the truncated branch must carry the
    // option-C notice the same way the partial-diff branch does.
    repliesFailingCall(JSON.stringify(MIXED_CLAIM));
    const mixed = buildOffRailReviewStep(await runReviewUnderTest());
    const mixedOutcome = resolvePhaseAdvanceSuppression(mixed, { blockCategories: DEFAULT_BLOCK_CATEGORIES });
    expect(mixedOutcome.reason).toMatch(/\bac_coverage_truncated_diff\b/);
    expect(mixedOutcome.reason).toMatch(/\bblock_severity_finding_not_honoured\b/);
    expect(mixedOutcome).toBeTruthy();
    expect(mixedOutcome.suppress).not.toBe(false);
  });

  it('advanceOnUnassessedAC true does NOT permit a truncated review (user decision at QA)', async () => {
    currentDiff = makeDiff({ big: true, secrets: false });
    repliesFailingCall(JSON.stringify(CUT_TEST_CLAIM));
    const step = buildOffRailReviewStep(await runReviewUnderTest());
    const outcome = resolvePhaseAdvanceSuppression(step, { advanceOnUnassessedAC: true });
    expect(outcome).toBeTruthy();
    expect(outcome.suppress).not.toBe(false);
    expect(outcome.reason).toMatch(/\bac_coverage_truncated_diff\b/);
    expect(outcome.remedy).toContain('rks_phase_repair');
  });

  describe('through the real off-rail gate (runOffRailEnforcementGate)', () => {
    let gateRoots = [];
    afterEach(() => {
      for (const root of gateRoots) fs.rmSync(root, { recursive: true, force: true });
      gateRoots = [];
    });

    /**
     * Drives the real gate. The projectRoot is an empty temp dir, so loadReviewPolicy (not
     * mocked) returns the production defaults (enabled, advancePhaseOnUnassessedAC false,
     * blockCategories [enforcement_modification, security_issue]). runReview is the real one,
     * on the mocked diff. allowedFiles is empty, so no commit manifest is read.
     */
    async function runGate() {
      const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'truncated-diff-gate-'));
      gateRoots.push(projectRoot);
      return runOffRailEnforcementGate({
        projectRoot,
        projectId: 'routekit-shell-core',
        activeSession: { problemId: 'backlog.fix.some-story', branch: 'staging', headCommit: 'abc1234' },
        changedFiles: NAMES.trim().split('\n'),
        allowedFiles: [],
        gate: 'gate_beta',
        override: null,
      });
    }

    // guardrailsOn takes the suppressed arm (no reconcileToIntegrated) exactly when
    // gateBeta.phaseAdvanceSuppression is truthy. Driving guardrailsOn itself needs a real git
    // repo and off-rail session, which this file's module-wide child_process mock rules out;
    // those harnesses live in the integration tier.
    it('a truncated review yields a truthy phaseAdvanceSuppression naming truncation and a null notice', async () => {
      currentDiff = makeDiff({ big: true, secrets: false });
      repliesFailingCall(JSON.stringify(CUT_TEST_CLAIM));
      const result = await runGate();

      // Four planned reviewer calls: src/early.mjs, docs/a.md piece 1, docs/a.md piece 2 (failed,
      // then failed again on its one re-send), src/late.mjs. Five chat calls.
      expect(chatMock).toHaveBeenCalledTimes(BIG_CALL_COUNT + 1);
      const reviewStep = result.steps[0];
      expect(reviewStep.diffTruncation?.truncated).toBe(true);
      expect(result.haltReason).toBeNull();

      expect(result.phaseAdvanceSuppression).toBeTruthy();
      expect(result.phaseAdvanceSuppression.reason).toMatch(/\bac_coverage_truncated_diff\b/);
      expect(result.phaseAdvanceSuppression.remedy).toContain('rks_phase_repair');
      expect(result.phaseAdvanceNotice).toBeNull();
    });

    it('both narrowing expressions in runOffRailEnforcementGate are unchanged (full-source toContain, no slice)', () => {
      const src = fs.readFileSync(path.join(REPO_ROOT, 'packages/mcp-rks/src/server/guardrails-audit.mjs'), 'utf8');
      expect(src).toContain(
        'phaseAdvanceSuppression: phaseAdvanceOutcome?.suppress === false ? null : phaseAdvanceOutcome,',
      );
      expect(src).toContain(
        'phaseAdvanceNotice: phaseAdvanceOutcome?.suppress === false ? phaseAdvanceOutcome.reason : null,',
      );
    });

    it('POSITIVE CONTROL — an untruncated, assessed review with every criterion covered publishes a null phaseAdvanceSuppression', async () => {
      currentDiff = makeDiff({ big: false, secrets: false });
      chatMock.mockResolvedValue(
        JSON.stringify({
          verdict: 'pass',
          summary: 'all criteria covered',
          findings: [],
          acCoverage: { assessed: true, covered: ['AC1 does a thing', 'AC2 does another'], notCovered: [], uncertain: [] },
        }),
      );
      const result = await runGate();

      expect(chatMock).toHaveBeenCalledTimes(1);
      expect('diffTruncation' in result.steps[0]).toBe(false);
      expect(result.steps[0].acCoverage?.assessable).not.toBe(false);
      expect(result.phaseAdvanceSuppression).toBeNull();
      expect(result.phaseAdvanceNotice).toBeNull();
    });
  });

  it('the truncated-branch comments cite the reversal of decision 2P', () => {
    const src = fs.readFileSync(path.join(REPO_ROOT, 'packages/mcp-rks/src/server/guardrails-audit.mjs'), 'utf8');
    expect(src).toContain('backlog.fix.offrail-ship-advances-on-truncated-review');
    expect(src).not.toContain('Same decision as the partial branch below');
  });

  it('THE CONVERSE (untruncated) — an assessed review with every criterion covered and no skipped block finding permits', () => {
    const step = buildOffRailReviewStep({
      ok: true,
      verdict: 'pass',
      findings: [],
      acCoverage: { assessed: true, assessable: true, covered: ['AC1 does a thing', 'AC2 does another'], notCovered: [], uncertain: [] },
    });
    expect('diffTruncation' in step).toBe(false);
    expect(resolvePhaseAdvanceSuppression(step, { blockCategories: DEFAULT_BLOCK_CATEGORIES })).toBeNull();
  });

  it('the partial-diff reason is unchanged when there is no truncation', () => {
    const step = buildOffRailReviewStep({
      ok: true,
      verdict: 'pass',
      findings: [],
      acCoverage: { assessed: false, assessable: false, covered: [], notCovered: [], uncertain: [] },
    });
    const outcome = resolvePhaseAdvanceSuppression(step);
    expect(outcome.reason).toMatch(/\bac_coverage_partial_diff\b/);
    expect(outcome.suppress).toBe(false);
    expect(outcome.remedy).toBeUndefined();
  });
});

// Decision (i): only downgradable block findings, and a model verdict of block.
// src/late.mjs now reaches a later reviewer call, so its 'other' finding is no longer
// downgradable and is left out (backlog.feat.ship-review-covers-diff-past-char-cap).
const ABSENCE_ONLY_BLOCK = {
  ...MIXED_CLAIM,
  findings: MIXED_CLAIM.findings.filter((f) => f.category !== 'missing_error_handling' && f.file !== 'src/late.mjs'),
};

describe('verdict cap, decision (i) — a truncated view cannot yield a block verdict on absence alone', () => {
  let tmpRoots = [];

  /** A real .rks/review-policy.yaml under a per-test temp root; loadReviewPolicy is not mocked. */
  function useVerdictMode(mode) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'truncated-diff-policy-'));
    tmpRoots.push(root);
    fs.mkdirSync(path.join(root, '.rks'), { recursive: true });
    fs.writeFileSync(path.join(root, '.rks', 'review-policy.yaml'), `verdictMode: ${mode}\n`);
    loadContext.mockResolvedValueOnce({ record: { root } });
  }

  afterEach(() => {
    for (const root of tmpRoots) fs.rmSync(root, { recursive: true, force: true });
    tmpRoots = [];
  });

  it('caps block to warn under the default verdictMode warn, naming diff_truncated', async () => {
    currentDiff = makeDiff({ big: true, secrets: false });
    repliesFailingCall(JSON.stringify(ABSENCE_ONLY_BLOCK));
    const result = await runReviewUnderTest();

    expect(result.policy.verdictMode).toBe('warn');
    expect(result.findings.some((f) => f.severity === 'block')).toBe(false);
    expect(result.verdict).toBe('warn');
    expect(result.downgradedFrom).toBe('block');
    expect(result.downgradeReason).toMatch(/\bdiff_truncated\b/);
  });

  it('caps block to warn under verdictMode block, naming diff_truncated', async () => {
    useVerdictMode('block');
    currentDiff = makeDiff({ big: true, secrets: false });
    repliesFailingCall(JSON.stringify(ABSENCE_ONLY_BLOCK));
    const result = await runReviewUnderTest();

    expect(result.policy.verdictMode).toBe('block');
    expect(result.verdict).toBe('warn');
    expect(result.downgradedFrom).toBe('block');
    expect(result.downgradeReason).toMatch(/\bdiff_truncated\b/);
    // The step the off-rail gate reads carries the reason through.
    expect(buildOffRailReviewStep(result).downgradeReason).toMatch(/\bdiff_truncated\b/);
  });

  it('no cap when a block survives — a security_issue pattern finding keeps the verdict at block', async () => {
    useVerdictMode('block');
    currentDiff = makeDiff({ big: true, secrets: true });
    repliesFailingCall(JSON.stringify(ABSENCE_ONLY_BLOCK));
    const result = await runReviewUnderTest();

    expect(result.policy.verdictMode).toBe('block');
    expect(result.findings.some((f) => f.category === 'security_issue' && f.severity === 'block')).toBe(true);
    expect(result.verdict).toBe('block');
    expect(result.downgradeReason || '').not.toMatch(/\bdiff_truncated\b/);
  });

  it('THE CONVERSE — on an untruncated diff no downgradeReason names diff_truncated', async () => {
    for (const mode of ['warn', 'block']) {
      if (mode === 'block') useVerdictMode('block');
      currentDiff = makeDiff({ big: false, secrets: false });
      chatMock.mockResolvedValue(JSON.stringify(ABSENCE_ONLY_BLOCK));
      const result = await runReviewUnderTest();
      expect(result.policy.verdictMode, mode).toBe(mode);
      expect(result.downgradeReason || '', mode).not.toMatch(/\bdiff_truncated\b/);
    }
  });
});

// backlog.feat.ship-review-covers-diff-past-char-cap, then backlog.fix.ship-review-covers-whole-diff:
// an over-cap diff is reviewed in several calls, with no call ceiling and an over-cap file split
// into piece calls, so every part reaches a reviewer; only the part a FAILED call carried stays
// unreviewed and is disclosed. REVIEW_MAX_CALLS is the former ceiling and bounds nothing.
const { REVIEW_MAX_CALLS } = await import('../../packages/mcp-rks/src/server/review.mjs');

describe('multi-call review covers diffs past the cap', () => {
  const LINE = 'b'.repeat(99);
  const sizedFile = (name, lines, extra = []) => fileDiff(name, [...extra, ...Array.from({ length: lines }, () => LINE)]);
  const PASS = (summary = 'ok', over = {}) => JSON.stringify({ verdict: 'pass', summary, findings: [], ...over });
  const headerFiles = (prompt) => [...prompt.matchAll(/^\+\+\+ b\/(.+)$/gm)].map((m) => m[1]);
  const prompts = () => chatMock.mock.calls.map((c) => c[0].prompt);
  const completes = () =>
    ensureTelemetryStorage(FAKE_ROOT).emit.mock.calls.filter((c) => c[0] === 'review.complete').map((c) => c[2]);
  let tmpRoots = [];
  const useVerdictMode = (mode) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'multi-call-policy-'));
    tmpRoots.push(root);
    fs.mkdirSync(path.join(root, '.rks'), { recursive: true });
    fs.writeFileSync(path.join(root, '.rks', 'review-policy.yaml'), `verdictMode: ${mode}\n`);
    loadContext.mockResolvedValueOnce({ record: { root } });
  };
  afterEach(() => {
    for (const root of tmpRoots) fs.rmSync(root, { recursive: true, force: true });
    tmpRoots = [];
  });
  // Three ~30k files: over the cap together, each under it, three calls.
  const useThreeFiles = () => {
    const files = ['src/one.mjs', 'src/two.mjs', 'src/three.mjs'];
    currentDiff = files.map((f) => sizedFile(f, 300)).join('');
    currentNames = files.join('\n') + '\n';
    return files;
  };
  // Six ~40k files: one per call, six calls (past the former four-call bound).
  const useSixFiles = (extraLast = []) => {
    const files = Array.from({ length: 6 }, (_, i) => `src/part${i + 1}.mjs`);
    const sections = files.map((f, i) => sizedFile(f, 400, i === 5 ? extraLast : []));
    currentDiff = sections.join('');
    currentNames = files.join('\n') + '\n';
    return { files, sections };
  };

  it('every changed file of an over-cap diff reaches at least one reviewer call', async () => {
    const files = useThreeFiles();
    expect(currentDiff.length).toBeGreaterThan(REVIEW_DIFF_CHAR_CAP);
    chatMock.mockResolvedValue(PASS());
    const result = await runReviewUnderTest();
    expect(chatMock.mock.calls.length).toBeGreaterThan(1);
    const seen = new Set(prompts().flatMap(headerFiles));
    for (const f of files) expect(seen.has(f), f).toBe(true);
    expect('diffTruncation' in result).toBe(false);
  });

  it('a diff past the former call bound makes one call per chunk and leaves no file unseen', async () => {
    const { files } = useSixFiles();
    chatMock.mockResolvedValue(PASS());
    const result = await runReviewUnderTest();
    expect(chatMock.mock.calls.length).toBeGreaterThan(REVIEW_MAX_CALLS);
    expect(chatMock).toHaveBeenCalledTimes(files.length);
    const seen = new Set(prompts().flatMap(headerFiles));
    for (const f of files) expect(seen.has(f), f).toBe(true);
    expect('diffTruncation' in result).toBe(false);
  });

  it('a single file over the cap is split into piece calls and nothing is cut or unseen', async () => {
    const big = sizedFile('docs/huge.md', 600);
    expect(big.length).toBeGreaterThan(REVIEW_DIFF_CHAR_CAP);
    currentDiff = sizedFile('src/a.mjs', 10) + big + sizedFile('src/b.mjs', 10);
    currentNames = 'src/a.mjs\ndocs/huge.md\nsrc/b.mjs\n';
    chatMock.mockResolvedValue(PASS());
    const result = await runReviewUnderTest();
    const own = result.reviewCalls.filter((c) => c.files.includes('docs/huge.md'));
    expect(own.length).toBeGreaterThan(1);
    for (const c of own) expect(c.files).toEqual(['docs/huge.md']);
    expect(chatMock.mock.calls.some((c) => c[0].prompt.includes('DIFF TRUNCATED'))).toBe(false);
    expect('diffTruncation' in result).toBe(false);
  });

  it('absence findings on unseen files are softened and findings on files seen in a later call keep their severity', async () => {
    const { files } = useSixFiles();
    // The last call (files[5]) fails, so files[5] is the one file no successful call saw.
    chatMock
      .mockResolvedValueOnce(JSON.stringify({ verdict: 'block', summary: 'c1', findings: [
        { category: 'ac_coverage', severity: 'block', message: 'AC2 is not implemented' },
        { category: 'other', severity: 'block', file: files[5], message: 'part6 lacks the handler' },
      ] }))
      .mockResolvedValueOnce(PASS('c2'))
      .mockResolvedValueOnce(JSON.stringify({ verdict: 'block', summary: 'c3', findings: [
        { category: 'missing_error_handling', severity: 'block', file: files[2], message: 'part3 swallows an error' },
      ] }))
      .mockResolvedValueOnce(PASS('c4'))
      .mockResolvedValueOnce(PASS('c5'))
      // The last call fails, and so does its one re-send (backlog.fix.ship-review-resends-failed-reviewer-call).
      .mockRejectedValue(new Error('simulated reviewer outage'));
    const result = await runReviewUnderTest();
    const [unseenFinding] = byFile(result, 'other', files[5]);
    expect(unseenFinding.severity).toBe('warn');
    expect(unseenFinding.message).toMatch(/\bdiff_truncated\b/);
    const [ac] = byFile(result, 'ac_coverage');
    expect(ac.severity).toBe('warn');
    expect(ac.message).toMatch(/\bdiff_truncated\b|\bmulti_call_partial_view\b/);
    expect(byFile(result, 'missing_error_handling', files[2])[0].severity).toBe('block');
  });

  it('findings from all calls are merged and the verdict follows the existing rules over the merged set', async () => {
    const files = useThreeFiles();
    useVerdictMode('block');
    chatMock
      .mockResolvedValueOnce(PASS('S1'))
      .mockResolvedValueOnce(JSON.stringify({ verdict: 'block', summary: 'S2', findings: [
        { category: 'missing_error_handling', severity: 'block', file: files[1], message: 'two.mjs swallows an error' },
      ] }))
      .mockResolvedValueOnce(PASS('S3'));
    const a = await runReviewUnderTest();
    expect(byFile(a, 'missing_error_handling', files[1])).toHaveLength(1);
    expect(a.verdict).toBe('block');
    for (const s of ['S1', 'S2', 'S3']) expect(a.summary).toContain(s);

    useVerdictMode('block');
    chatMock.mockReset();
    chatMock.mockResolvedValue(PASS());
    const b = await runReviewUnderTest();
    expect(b.verdict).not.toBe('block');

    // A multi-call review that saw everything: the only block is an absence finding from one call.
    useVerdictMode('block');
    chatMock.mockReset();
    chatMock
      .mockResolvedValueOnce(JSON.stringify({ verdict: 'block', summary: 'x', findings: [
        { category: 'ac_coverage', severity: 'block', message: 'AC2 is not implemented' },
      ] }))
      .mockResolvedValue(PASS());
    const c = await runReviewUnderTest();
    expect('diffTruncation' in c).toBe(false);
    expect(byFile(c, 'ac_coverage')[0].message).toMatch(/\bmulti_call_partial_view\b/);
    expect(c.verdict).toBe('warn');
    expect(c.downgradeReason).toMatch(/\bmulti_call_partial_view\b/);
  });

  it('acCoverage is merged across calls by entry string before binding', async () => {
    useThreeFiles();
    chatMock
      .mockResolvedValueOnce(PASS('a', { acCoverage: { assessed: true, covered: [], notCovered: [], uncertain: ['AC1 does a thing'] } }))
      .mockResolvedValueOnce(PASS('b', { acCoverage: { assessed: true, covered: ['AC1 does a thing'], notCovered: ['AC2 does another'], uncertain: [] } }))
      .mockResolvedValueOnce(PASS('c', { acCoverage: { assessed: false, covered: [], notCovered: [], uncertain: ['AC3 left open'] } }));
    const r = await runReviewUnderTest();
    expect(r.acCoverage.covered).toContain('AC1 does a thing');
    expect(r.acCoverage.uncertain).not.toContain('AC1 does a thing');
    expect(r.acCoverage.notCovered).toContain('AC2 does another');
    expect(r.acCoverage.uncertain).toContain('AC3 left open');
    expect(r.acCoverage.assessed).toBe(false);

    chatMock.mockReset();
    chatMock.mockResolvedValue(PASS('d', { acCoverage: { assessed: true, covered: ['AC1 does a thing'], notCovered: [], uncertain: [] } }));
    const all = await runReviewUnderTest();
    expect(all.acCoverage.assessed).toBe(true);
  });

  it('a diff at or under the cap takes exactly one call with a prompt identical to buildReviewPrompt', async () => {
    currentDiff = makeDiff({ big: false, secrets: false });
    currentNames = NAMES;
    chatMock.mockResolvedValue(PASS());
    const result = await runReviewUnderTest();
    expect(chatMock).toHaveBeenCalledTimes(1);
    expect(prompts()[0]).toBe(buildReviewPrompt({ diff: currentDiff, story: storyWithAc(), ragContext: [], changedFiles: NAMES.trim().split('\n') }));
    expect('reviewCalls' in result).toBe(false);
    expect('reviewCalls' in completes()[0]).toBe(false);
  });

  it('the result and review.complete record the call count and the files each call covered', async () => {
    useThreeFiles();
    chatMock.mockResolvedValue(PASS());
    const result = await runReviewUnderTest();
    expect(result.reviewCalls).toHaveLength(chatMock.mock.calls.length);
    result.reviewCalls.forEach((entry, i) => {
      expect(entry).toMatchObject({ index: i, ok: true });
      expect(entry.files).toEqual(headerFiles(prompts()[i]));
    });
    expect(completes()[0].reviewCalls).toEqual(result.reviewCalls);
  });

  it('a failed later call leaves its files unseen and is reported in reviewCalls and diffTruncation', async () => {
    const files = useThreeFiles();
    // Call 1 fails on its first attempt and on its one re-send
    // (backlog.fix.ship-review-resends-failed-reviewer-call).
    chatMock
      .mockResolvedValueOnce(JSON.stringify({ verdict: 'warn', summary: 'one', findings: [
        { category: 'missing_error_handling', severity: 'warn', file: files[0], message: 'one.mjs logs too much' },
      ] }))
      .mockRejectedValueOnce(new Error('simulated reviewer outage'))
      .mockRejectedValueOnce(new Error('simulated reviewer outage'))
      .mockResolvedValueOnce(PASS('three'));
    const result = await runReviewUnderTest();
    // Three planned calls; the failed one reached the backend exactly twice, never a third time.
    expect(chatMock).toHaveBeenCalledTimes(4);
    expect(result.reviewCalls[1]).toMatchObject({ index: 1, ok: false });
    expect(result.reviewCalls[1].cause).toBeTruthy();
    const okFiles = result.reviewCalls.filter((e) => e.ok).flatMap((e) => e.files);
    expect(okFiles).not.toContain(files[1]);
    expect(result.diffTruncation.unseenFiles).toContain(files[1]);
    expect(result.diffTruncation.reason).toMatch(/\breview_call_failed\b/);
    expect(result.diffTruncation.reason).toContain('call index 1');
    expect(completes()[0].reviewCalls).toEqual(result.reviewCalls);
    expect(byFile(result, 'missing_error_handling', files[0])).toHaveLength(1);
  });

  it('a later call that fails once and succeeds on its re-send leaves no file unseen', async () => {
    const files = useThreeFiles();
    chatMock
      .mockResolvedValueOnce(PASS('one'))
      .mockRejectedValueOnce(new Error('simulated reviewer outage'))
      .mockResolvedValue(PASS());
    const result = await runReviewUnderTest();
    expect(chatMock).toHaveBeenCalledTimes(4);
    expect('diffTruncation' in result).toBe(false);
    expect(result.reviewCalls).toHaveLength(files.length);
    expect(result.reviewCalls.map((e) => e.ok)).toEqual([true, true, true]);
    expect(result.reviewCalls.flatMap((e) => e.files)).toEqual(files);
  });

  it('a first call that fails once and succeeds on its re-send sends every remaining call', async () => {
    const files = useThreeFiles();
    chatMock
      .mockRejectedValueOnce(new Error('simulated reviewer outage'))
      .mockResolvedValue(PASS());
    const result = await runReviewUnderTest();
    expect(chatMock).toHaveBeenCalledTimes(4);
    expect(result.reviewerUnavailable).not.toBe(true);
    expect(result.verdict).not.toBe('unavailable');
    expect(result.reviewCalls).toHaveLength(files.length);
    expect(result.reviewCalls.map((e) => e.ok)).toEqual([true, true, true]);
    expect('diffTruncation' in result).toBe(false);
  });

  it('a failed first call keeps the fail-closed result with no further call', async () => {
    useThreeFiles();
    // The first call fails on its first attempt and on its one re-send, and no later call is
    // sent (backlog.fix.ship-review-resends-failed-reviewer-call).
    chatMock
      .mockRejectedValueOnce(new Error('simulated reviewer outage'))
      .mockRejectedValueOnce(new Error('simulated reviewer outage'))
      .mockResolvedValue(PASS());
    const result = await runReviewUnderTest();
    expect(chatMock).toHaveBeenCalledTimes(2);
    expect(result.reviewerUnavailable).toBe(true);
    expect(result.llmFailed).toBe(true);
    const payload = completes()[0];
    expect(Object.keys(payload).sort()).toEqual(
      ['problemId', 'verdict', 'findingCount', 'blockerCount', 'warningCount', 'llmFailed', 'reviewerUnavailable', 'cause', 'findings'].sort(),
    );
  });

  it('pattern checks still scan the full diff including files no call saw', async () => {
    useSixFiles(['const password = "fixture-beyond-not-a-secret";']);
    repliesFailingCall(PASS(), 5);
    const result = await runReviewUnderTest();
    expect(result.diffTruncation.unseenFiles).toContain('src/part6.mjs');
    const security = byFile(result, 'security_issue');
    expect(security.length).toBeGreaterThan(0);
    for (const f of security) expect(f.severity).toBe('block');
  });
});

// backlog.fix.ship-review-multi-call-followups: multi-call downgrade wording, per-call prompt
// telemetry, cross-call finding dedupe, and the same-path header parse.
const { planReviewCalls, mergeReviewCallResults } = await import('../../packages/mcp-rks/src/server/review.mjs');
const crypto = await import('node:crypto');
const hash16 = (t) => crypto.createHash('sha256').update(t).digest('hex').slice(0, 16);
const FU_LINE = 'c'.repeat(99);
const fuFile = (name, lines) => fileDiff(name, Array.from({ length: lines }, () => FU_LINE));
const fuPass = (over = {}) => JSON.stringify({ verdict: 'pass', summary: 'ok', findings: [], ...over });
const fuAssembled = () => ensureTelemetryStorage(FAKE_ROOT).emit.mock.calls.filter((c) => c[0] === 'review.prompt.assembled').map((c) => c[2]);
// Six ~40k files: one per call, six calls (every one reaches a reviewer unless it fails).
const fuSix = () => {
  const files = Array.from({ length: 6 }, (_, i) => `src/f${i + 1}.mjs`);
  currentDiff = files.map((f) => fuFile(f, 400)).join('');
  currentNames = files.join('\n') + '\n';
  return files;
};
// One small file, one file over the cap (split into two piece calls), one small file: four calls.
const fuCut = () => {
  currentDiff = fuFile('src/a.mjs', 10) + fuFile('docs/huge.md', 600) + fuFile('src/b.mjs', 10);
  currentNames = 'src/a.mjs\ndocs/huge.md\nsrc/b.mjs\n';
};

describe('multi-call follow-ups - downgrade wording', () => {
  it('a headerless over-cap review is split into several calls and never says shown only the first', async () => {
    // backlog.fix.ship-review-headerless-over-cap-diff-split: an over-cap diff with no diff --git
    // header is now split too, so no over-cap diff reaches the single-call cut path.
    currentDiff = FU_LINE.concat('\n').repeat(600);
    currentNames = 'docs/solo.md\n';
    chatMock.mockResolvedValue(JSON.stringify({ verdict: 'warn', summary: 's', findings: [
      { category: 'ac_coverage', severity: 'block', message: 'AC2 is not implemented' },
    ] }));
    const r = await runReviewUnderTest();
    expect(chatMock.mock.calls.length).toBeGreaterThan(1);
    expect('diffTruncation' in r).toBe(false);
    const messages = byFile(r, 'ac_coverage').map((f) => f.message);
    expect(messages.length).toBeGreaterThan(0);
    expect(messages.join(' ')).not.toContain('shown only the first');
  });

  it('multi-call finding on an unseen file says no successful call saw it', async () => {
    const files = fuSix();
    repliesFailingCall(fuPass({ findings: [{ category: 'other', severity: 'block', file: files[5], message: 'f6 lacks it' }] }), 5);
    const r = await runReviewUnderTest();
    const [f] = byFile(r, 'other', files[5]);
    expect(f.message).toMatch(/\bdiff_truncated\b/);
    expect(f.message).not.toContain('shown only the first');
    expect(f.message).toContain(files[5]);
    expect(f.message).toContain('no successful review call saw');
  });

  it('multi-call finding on a split file whose piece call failed says no successful call saw it', async () => {
    // backlog.fix.ship-review-covers-whole-diff: docs/huge.md is split into piece calls (1 and
    // 2), never cut; the call carrying its second piece fails, so the file is reported unseen.
    fuCut();
    repliesFailingCall(fuPass({ findings: [{ category: 'other', severity: 'block', file: 'docs/huge.md', message: 'huge is incomplete' }] }), 2);
    const r = await runReviewUnderTest();
    expect(r.reviewCalls[2]).toMatchObject({ ok: false, files: ['docs/huge.md'] });
    const [f] = byFile(r, 'other', 'docs/huge.md');
    expect(f.message).toMatch(/\bdiff_truncated\b/);
    expect(f.message).not.toContain('shown only the first');
    expect(f.message).toContain('docs/huge.md');
    expect(f.message).toContain('no successful review call saw');
  });

  it('multi-call absence finding on a seen file names the unseen and cut file lists', async () => {
    const files = fuSix();
    // Calls 5 and 6 fail, so files[4] and files[5] are the files no successful call saw.
    let n = 0;
    chatMock.mockImplementation(async () => {
      const i = n++;
      if (i >= 4) throw new Error('simulated reviewer outage');
      return fuPass({ findings: [{ category: 'test_coverage', severity: 'block', file: files[0], message: 'no test' }] });
    });
    const r = await runReviewUnderTest();
    const [f] = byFile(r, 'test_coverage', files[0]);
    expect(f.message).toMatch(/\bdiff_truncated\b/);
    expect(f.message).not.toContain('shown only the first');
    expect(f.message).toContain(`files no successful call saw: ${files[4]}, ${files[5]}`);
    expect(f.message).toContain('cut files: none');
  });

  it('multi-call downgrade set, severity and downgradeReason are unchanged', async () => {
    const files = fuSix();
    // The last call (files[5]) fails, so files[5] is unseen.
    repliesFailingCall(JSON.stringify({ verdict: 'block', summary: 's', findings: [
      { category: 'other', severity: 'block', file: files[5], message: 'f6 lacks it' },
      { category: 'missing_error_handling', severity: 'block', file: files[1], message: 'f2 swallows' },
    ] }), 5);
    const r = await runReviewUnderTest();
    expect(byFile(r, 'other', files[5])[0].severity).toBe('warn');
    expect(byFile(r, 'missing_error_handling', files[1])[0].severity).toBe('block');
    // With only the downgradable finding, the verdict cap fires and names the truncation.
    chatMock.mockReset();
    repliesFailingCall(JSON.stringify({ verdict: 'block', summary: 's', findings: [
      { category: 'other', severity: 'block', file: files[5], message: 'f6 lacks it' },
    ] }), 5);
    const capped = await runReviewUnderTest();
    expect(capped.verdict).toBe('warn');
    expect(capped.downgradeReason).toMatch(/\bdiff_truncated\b/);
  });

  it('multi-call runReview dedupes a repeated LLM finding and leaves pattern findings unchanged', async () => {
    fuSix();
    currentDiff = fileDiff('src/secret.mjs', ['const password = "fixture-dedupe-not-a-secret";']) + currentDiff;
    currentNames = 'src/secret.mjs\n' + currentNames;
    const repeated = { category: 'missing_error_handling', severity: 'warn', file: 'src/f1.mjs', line: 3, message: 'same everywhere' };
    chatMock.mockResolvedValue(fuPass({ findings: [repeated] }));
    const r = await runReviewUnderTest();
    expect(r.findings.filter((f) => f.message === 'same everywhere')).toHaveLength(1);
    const patterns = r.findings.filter((f) => f.category === 'security_issue');
    expect(patterns.length).toBeGreaterThan(0);
    expect(r.findings.slice(0, patterns.length)).toEqual(patterns);
  });
});

describe('multi-call follow-ups - per-call prompt telemetry', () => {
  it('multi-call emit carries reviewCallPrompts matching each sent prompt and top-level pair equals call 0', async () => {
    fuSix();
    chatMock.mockResolvedValue(fuPass());
    await runReviewUnderTest();
    const [p] = fuAssembled();
    const sent = chatMock.mock.calls.map((c) => c[0].prompt);
    expect(p.reviewCallPrompts).toEqual(sent.map((t, index) => ({ index, promptLength: t.length, promptHash: hash16(t) })));
    expect(p.promptLength).toBe(p.reviewCallPrompts[0].promptLength);
    expect(p.promptHash).toBe(p.reviewCallPrompts[0].promptHash);
  });

  it('single-call emit has no reviewCallPrompts and describes the single prompt sent', async () => {
    currentDiff = makeDiff({ big: false, secrets: false });
    currentNames = NAMES;
    chatMock.mockResolvedValue(fuPass());
    await runReviewUnderTest();
    const [p] = fuAssembled();
    const sent = chatMock.mock.calls[0][0].prompt;
    expect('reviewCallPrompts' in p).toBe(false);
    expect(p.promptLength).toBe(sent.length);
    expect(p.promptHash).toBe(hash16(sent));
  });
});

describe('mergeReviewCallResults - pure', () => {
  const ok = (findings, over = {}) => ({ ok: true, verdict: 'pass', summary: '', findings, ...over });
  it('dedupes equal findings across calls keeping the first', () => {
    const a = { category: 'other', file: 'x', line: 1, message: 'm', severity: 'warn' };
    const b = { category: 'other', file: 'y', line: 2, message: 'n', severity: 'warn' };
    const r = mergeReviewCallResults([ok([a, b]), ok([{ ...a, severity: 'block' }])]);
    expect(r.findings).toEqual([a, b]);
  });

  it('keeps findings that differ in one of category, file, line or message', () => {
    const base = { category: 'other', file: 'x', line: 1, message: 'm' };
    const variants = [{ ...base, category: 'test_coverage' }, { ...base, file: 'z' }, { ...base, line: 2 }, { ...base, message: 'n' }];
    const noFile = { category: 'other', line: 1, message: 'm' };
    const r = mergeReviewCallResults([ok([base]), ok([...variants, noFile])]);
    expect(r.findings).toHaveLength(6);
  });

  it('ignores failed calls, takes the most severe verdict and joins summaries in order', () => {
    const r = mergeReviewCallResults([
      ok([], { verdict: 'warn', summary: 'one' }),
      { ok: false, verdict: 'block', summary: 'failed', findings: [{ category: 'other', message: 'lost' }] },
      ok([], { verdict: 'pass', summary: 'three' }),
    ]);
    expect(r.verdict).toBe('warn');
    expect(r.summary).toBe('one three');
    expect(r.findings).toEqual([]);
  });

  it('merges acCoverage by the covered, notCovered, uncertain and assessed rules', () => {
    const r = mergeReviewCallResults([
      ok([], { acCoverage: { assessed: true, covered: ['A'], notCovered: ['B', 'A'], uncertain: ['C', 'A'] } }),
      ok([], { acCoverage: { assessed: true, covered: [], notCovered: ['D'], uncertain: ['D', 'E'] } }),
    ]);
    expect(r.acCoverage).toEqual({ covered: ['A'], notCovered: ['B', 'D'], uncertain: ['C', 'E'], assessed: true });
    const partial = mergeReviewCallResults([ok([], { acCoverage: { assessed: true, covered: [] } }), ok([])]);
    expect(partial.acCoverage.assessed).toBe(false);
  });

  it('omits acCoverage when no successful call supplied one', () => {
    expect('acCoverage' in mergeReviewCallResults([ok([]), ok([], { acCoverage: ['not', 'an', 'object'] })])).toBe(false);
  });
});

describe('planReviewCalls - pure', () => {
  it('returns null at or under the cap', () => {
    expect(planReviewCalls(makeDiff({ big: false, secrets: false }))).toBeNull();
    // A headerless diff of exactly the cap (500 lines of 100 characters) is still one call.
    expect(planReviewCalls(FU_LINE.concat('\n').repeat(500))).toBeNull();
  });

  it('keeps text before the first header in the first call', () => {
    const pre = 'PREAMBLE LINE\n';
    const diff = pre + fuFile('src/one.mjs', 300) + fuFile('src/two.mjs', 300) + fuFile('src/three.mjs', 300);
    const plan = planReviewCalls(diff);
    expect(plan.calls[0].diff.startsWith(pre)).toBe(true);
  });

  it('treats a header-only section as its own section', () => {
    const headerOnly = 'diff --git a/bin/tool b/bin/tool\nold mode 100644\nnew mode 100755\n';
    const diff = fuFile('src/one.mjs', 300) + headerOnly + fuFile('src/two.mjs', 300) + fuFile('src/three.mjs', 300);
    const plan = planReviewCalls(diff);
    const files = [...plan.calls, ...plan.beyond].flatMap((c) => c.files);
    expect(files).toEqual(['src/one.mjs', 'bin/tool', 'src/two.mjs', 'src/three.mjs']);
  });

  it('splits an over-cap section into piece calls of its own, none cut', () => {
    const diff = fuFile('src/a.mjs', 10) + fuFile('docs/huge.md', 600) + fuFile('src/b.mjs', 10);
    const plan = planReviewCalls(diff);
    const huge = plan.calls.filter((c) => c.files.includes('docs/huge.md'));
    expect(huge.length).toBeGreaterThan(1);
    for (const c of huge) {
      expect(c.files).toEqual(['docs/huge.md']);
      expect(c.cut).toBe(false);
    }
  });

  it('puts no chunk in beyond, however many chunks there are', () => {
    const diff = Array.from({ length: 6 }, (_, i) => fuFile(`src/p${i}.mjs`, 400)).join('');
    const plan = planReviewCalls(diff);
    expect(plan.calls).toHaveLength(6);
    expect(plan.beyond).toEqual([]);
  });

  it('concatenated calls and beyond diffs equal the input', () => {
    const diff = 'PRE\n' + Array.from({ length: 6 }, (_, i) => fuFile(`src/q${i}.mjs`, i === 2 ? 600 : 300)).join('');
    const plan = planReviewCalls(diff);
    expect([...plan.calls, ...plan.beyond].map((c) => c.diff).join('')).toBe(diff);
  });
});

describe('same-path header parse', () => {
  const spaced = 'docs/a b/c.md';
  it('planReviewCalls records the full path for a same-path header containing b/', () => {
    const diff = fuFile('src/one.mjs', 300) + fuFile(spaced, 300) + fuFile('src/two.mjs', 300);
    expect(fuFile(spaced, 1)).toContain(`diff --git a/${spaced} b/${spaced}`);
    const plan = planReviewCalls(diff);
    expect([...plan.calls, ...plan.beyond].flatMap((c) => c.files)).toContain(spaced);
  });

  it('computeDiffTruncation records the full path for a same-path header containing b/', () => {
    const t = computeDiffTruncation(fuFile('src/one.mjs', 300) + fuFile(spaced, 300));
    expect([...t.unseenFiles, t.partialFile?.file]).toContain(spaced);
  });

  it('non-same-path headers parse as before in both helpers', () => {
    const renamed = 'diff --git a/old/name.md b/new/name.md\nsimilarity index 90%\n' + 'x'.repeat(30000) + '\n';
    const diff = fuFile('src/one.mjs', 300) + renamed + fuFile('src/two.mjs', 300);
    const plan = planReviewCalls(diff);
    expect([...plan.calls, ...plan.beyond].flatMap((c) => c.files)).toContain('new/name.md');
    const t = computeDiffTruncation(fuFile('src/one.mjs', 400) + fuFile('src/pad.mjs', 100) + renamed);
    expect([...t.unseenFiles, t.partialFile?.file]).toContain('new/name.md');
  });
});

describe('telemetry R9 — review.prompt.assembled records the truncation', () => {
  const assembled = () =>
    ensureTelemetryStorage(FAKE_ROOT)
      .emit.mock.calls.filter((c) => c[0] === 'review.prompt.assembled')
      .map((c) => c[2]);

  it('has no diffTruncation key and a reviewCallCount above one on a headerless over-cap diff', async () => {
    // backlog.fix.ship-review-headerless-over-cap-diff-split: an over-cap diff with no diff --git
    // header is split like any other, so its planned truncation is null and nothing is cut.
    currentDiff = 'x'.repeat(99).concat('\n').repeat(600);
    chatMock.mockResolvedValue(JSON.stringify(CUT_TEST_CLAIM));
    const result = await runReviewUnderTest();

    const payloads = assembled();
    expect(payloads).toHaveLength(1);
    expect('diffTruncation' in payloads[0]).toBe(false);
    expect(payloads[0].reviewCallCount).toBeGreaterThan(1);
    expect('diffTruncation' in result).toBe(false);
  });

  it('has no diffTruncation key on an untruncated diff', async () => {
    currentDiff = makeDiff({ big: false, secrets: false });
    chatMock.mockResolvedValue(JSON.stringify(CUT_TEST_CLAIM));
    await runReviewUnderTest();

    const payloads = assembled();
    expect(payloads).toHaveLength(1);
    expect('diffTruncation' in payloads[0]).toBe(false);
  });
});

// backlog.fix.ship-review-covers-whole-diff: no call ceiling, an over-cap file split into
// piece calls instead of cut, and truncation only from a failed review call.
describe('ship review covers the whole diff', () => {
  const W_LINE = 'd'.repeat(99);
  const wFile = (name, lines) => fileDiff(name, Array.from({ length: lines }, () => W_LINE));
  const wPass = (over = {}) => JSON.stringify({ verdict: 'pass', summary: 'ok', findings: [], ...over });
  const ALL_COVERED = { acCoverage: { assessed: true, covered: ['AC1 does a thing', 'AC2 does another'], notCovered: [], uncertain: [] } };
  // AC2 left uncertain: a truncated review that does not cover every criterion suppresses
  // (a fully covered truncated review is permitted by backlog.fix.review-ac-coverage-per-criterion).
  const AC2_UNCERTAIN = { acCoverage: { assessed: true, covered: ['AC1 does a thing'], notCovered: [], uncertain: ['AC2 does another'] } };
  const sentPrompts = () => chatMock.mock.calls.map((c) => c[0].prompt);
  // Six ~40k files: six chunks, past the former four-call ceiling; together past 4 x cap.
  const sixFiles = () => Array.from({ length: 6 }, (_, i) => wFile(`src/w${i}.mjs`, 400)).join('');
  // A small file, an over-cap file split into two pieces (calls 2 and 3), a small file.
  const useSplit = () => {
    currentDiff = wFile('src/a.mjs', 10) + wFile('docs/huge.md', 600) + wFile('src/b.mjs', 10);
    currentNames = 'src/a.mjs\ndocs/huge.md\nsrc/b.mjs\n';
    return planReviewCalls(currentDiff);
  };
  const HEADER_LINE = 'diff --git a/docs/huge.md b/docs/huge.md';

  it('AC1 planReviewCalls returns every chunk as a call and an empty beyond past four chunks', () => {
    const plan = planReviewCalls(sixFiles());
    expect(plan.calls.length).toBeGreaterThan(4);
    expect(plan.calls.flatMap((c) => c.files)).toEqual(Array.from({ length: 6 }, (_, i) => `src/w${i}.mjs`));
    expect(plan.beyond).toEqual([]);
  });

  it('AC1 call diffs concatenate to the input for a diff longer than the former ceiling', () => {
    const diff = 'PRE\n' + sixFiles();
    expect(diff.length).toBeGreaterThan(4 * REVIEW_DIFF_CHAR_CAP);
    const plan = planReviewCalls(diff);
    expect(plan.calls.map((c) => c.diff).join('')).toBe(diff);
  });

  it('AC2 an over-cap section is split into pieces of at most the cap and no call is cut', () => {
    const plan = useSplit();
    const pieces = plan.calls.filter((c) => c.files.includes('docs/huge.md'));
    expect(pieces.length).toBeGreaterThan(1);
    for (const c of plan.calls) {
      expect(c.diff.length).toBeLessThanOrEqual(REVIEW_DIFF_CHAR_CAP);
      expect(c.cut).toBe(false);
    }
    expect(pieces.map((c) => c.diff).join('')).toBe(wFile('docs/huge.md', 600));
  });

  it('AC2 pieces stay within the cap for a section with one hunk line longer than the cap', () => {
    const long = fileDiff('docs/long.md', ['e'.repeat(REVIEW_DIFF_CHAR_CAP + 1234), 'tail']);
    const diff = wFile('src/a.mjs', 10) + long;
    const plan = planReviewCalls(diff);
    const pieces = plan.calls.filter((c) => c.files.includes('docs/long.md'));
    expect(pieces.length).toBeGreaterThan(1);
    for (const c of plan.calls) expect(c.diff.length).toBeLessThanOrEqual(REVIEW_DIFF_CHAR_CAP);
    expect(pieces.map((c) => c.diff).join('')).toBe(long);
    expect(plan.calls.map((c) => c.diff).join('')).toBe(diff);
  });

  it('AC2 a single over-cap section diff is planned as several calls', () => {
    const diff = wFile('docs/solo.md', 600);
    expect(diff.length).toBeGreaterThan(REVIEW_DIFF_CHAR_CAP);
    const plan = planReviewCalls(diff);
    expect(plan.calls.length).toBeGreaterThan(1);
    for (const c of plan.calls) expect(c.files).toEqual(['docs/solo.md']);
    expect(plan.calls.map((c) => c.diff).join('')).toBe(diff);
  });

  it('AC2 every prompt carrying a piece of a split section names that file', async () => {
    const plan = useSplit();
    chatMock.mockResolvedValue(wPass());
    const result = await runReviewUnderTest();
    const pieceIdx = plan.calls.map((c, i) => (c.split ? i : -1)).filter((i) => i >= 0);
    expect(pieceIdx.length).toBeGreaterThan(1);
    for (const i of pieceIdx) {
      expect(result.reviewCalls[i].files).toEqual(['docs/huge.md']);
      expect(sentPrompts()[i]).toMatch(/piece \d+ of \d+ of docs\/huge\.md/);
    }
  });

  it('AC3 a diff past the former ceiling with every call succeeding is not truncated', async () => {
    currentDiff = sixFiles() + wFile('docs/huge.md', 600);
    currentNames = [...Array.from({ length: 6 }, (_, i) => `src/w${i}.mjs`), 'docs/huge.md'].join('\n') + '\n';
    chatMock.mockResolvedValue(wPass(ALL_COVERED));
    const result = await runReviewUnderTest();
    expect(chatMock.mock.calls.length).toBeGreaterThan(REVIEW_MAX_CALLS);
    expect('diffTruncation' in result).toBe(false);
    const outcome = resolvePhaseAdvanceSuppression(buildOffRailReviewStep(result));
    expect(outcome?.reason ?? '').not.toMatch(/\bac_coverage_truncated_diff\b/);
  });

  it('AC4 a failed non-first call reports its files unseen and suppresses the advance', async () => {
    currentDiff = sixFiles();
    currentNames = Array.from({ length: 6 }, (_, i) => `src/w${i}.mjs`).join('\n') + '\n';
    repliesFailingCall(wPass(AC2_UNCERTAIN), 3);
    const result = await runReviewUnderTest();
    expect(result.reviewCalls[3]).toMatchObject({ ok: false, files: ['src/w3.mjs'] });
    expect(result.diffTruncation.truncated).toBe(true);
    expect(result.diffTruncation.unseenFiles).toEqual(['src/w3.mjs']);
    const outcome = resolvePhaseAdvanceSuppression(buildOffRailReviewStep(result));
    expect(outcome).toBeTruthy();
    expect(outcome.suppress).not.toBe(false);
    expect(outcome.reason).toMatch(/\bac_coverage_truncated_diff\b/);
  });

  it('AC4 a split file whose piece call failed is reported unseen', async () => {
    const plan = useSplit();
    const lastPiece = plan.calls.findLastIndex((c) => c.split);
    expect(plan.calls[lastPiece].split.piece).toBeGreaterThan(1);
    repliesFailingCall(wPass(AC2_UNCERTAIN), lastPiece);
    const result = await runReviewUnderTest();
    expect(result.diffTruncation.unseenFiles).toContain('docs/huge.md');
    const outcome = resolvePhaseAdvanceSuppression(buildOffRailReviewStep(result));
    expect(outcome.suppress).not.toBe(false);
    expect(outcome.reason).toMatch(/\bac_coverage_truncated_diff\b/);
  });

  it('AC5 the truncated remedy no longer promises a size truncation on re-ship', async () => {
    currentDiff = makeDiff({ big: true, secrets: false });
    repliesFailingCall(JSON.stringify(CUT_TEST_CLAIM));
    const outcome = resolvePhaseAdvanceSuppression(buildOffRailReviewStep(await runReviewUnderTest()));
    expect(outcome.reason).toMatch(/\bac_coverage_truncated_diff\b/);
    expect(outcome.remedy).not.toContain('A re-ship will be truncated again while the diff exceeds the cap');
    expect(outcome.remedy).toContain('rks_phase_repair');
    expect(outcome.remedy).toMatch(/failed review call/);
  });

  it('AC6 a diff at or under the cap takes the single-call path', async () => {
    currentDiff = makeDiff({ big: false, secrets: false });
    expect(currentDiff.length).toBeLessThanOrEqual(REVIEW_DIFF_CHAR_CAP);
    expect(planReviewCalls(currentDiff)).toBeNull();
    chatMock.mockResolvedValue(wPass());
    const result = await runReviewUnderTest();
    expect(chatMock).toHaveBeenCalledTimes(1);
    expect('diffTruncation' in result).toBe(false);
  });

  it('AC2 the split file header occurs only in the first piece call diff', () => {
    const plan = useSplit();
    const pieces = plan.calls.filter((c) => c.split);
    expect(pieces[0].split.piece).toBe(1);
    expect(pieces[0].diff.split(HEADER_LINE).length - 1).toBe(1);
    for (const c of pieces.slice(1)) expect(c.diff).not.toContain(HEADER_LINE);
  });

  it('AC7 each piece prompt names the file, piece number, piece count and the calls carrying its other pieces', async () => {
    const plan = useSplit();
    chatMock.mockResolvedValue(wPass());
    await runReviewUnderTest();
    const pieceNums = plan.calls.map((c, i) => (c.split ? i + 1 : 0)).filter(Boolean);
    plan.calls.forEach((c, i) => {
      if (!c.split) return;
      const others = pieceNums.filter((n) => n !== i + 1).join(', ');
      expect(sentPrompts()[i]).toContain(
        `piece ${c.split.piece} of ${c.split.pieces} of docs/huge.md; its other pieces are in review call(s) ${others}`,
      );
    });
  });

  it('AC7 a non-first piece prompt quotes the file header outside its call diff', async () => {
    const plan = useSplit();
    chatMock.mockResolvedValue(wPass());
    await runReviewUnderTest();
    const i = plan.calls.findIndex((c) => c.split && c.split.piece > 1);
    expect(i).toBeGreaterThan(0);
    expect(plan.calls[i].diff).not.toContain(HEADER_LINE);
    expect(sentPrompts()[i]).toContain(`> ${HEADER_LINE}`);
    expect(sentPrompts()[i]).toContain('> +++ b/docs/huge.md');
  });

  it('AC7 no prompt of a split review says the diff was split at file boundaries', async () => {
    useSplit();
    chatMock.mockResolvedValue(wPass());
    await runReviewUnderTest();
    expect(chatMock.mock.calls.length).toBeGreaterThan(1);
    for (const p of sentPrompts()) expect(p).not.toContain('split at file boundaries');
  });

  it('AC8 a split file whose first piece call failed is reported unseen', async () => {
    const plan = useSplit();
    const firstPiece = plan.calls.findIndex((c) => c.split && c.split.piece === 1);
    expect(firstPiece).toBeGreaterThan(0);
    repliesFailingCall(wPass(AC2_UNCERTAIN), firstPiece);
    const result = await runReviewUnderTest();
    expect(result.reviewCalls[firstPiece].ok).toBe(false);
    expect(result.diffTruncation.unseenFiles).toContain('docs/huge.md');
    const outcome = resolvePhaseAdvanceSuppression(buildOffRailReviewStep(result));
    expect(outcome.suppress).not.toBe(false);
    expect(outcome.reason).toMatch(/\bac_coverage_truncated_diff\b/);
  });
});

// backlog.fix.ship-review-headerless-over-cap-diff-split: an over-cap diff with no recognised
// diff --git header is split at line boundaries, so no part of it is left unreviewed.
describe('headerless over-cap diff split', () => {
  const H_LINE = 'h'.repeat(99);
  const headerless = (lines) => H_LINE.concat('\n').repeat(lines);
  const hPass = (over = {}) => JSON.stringify({ verdict: 'pass', summary: 'ok', findings: [], ...over });
  const H_AC2_UNCERTAIN = { acCoverage: { assessed: true, covered: ['AC1 does a thing'], notCovered: [], uncertain: ['AC2 does another'] } };
  // 1200 lines of 100 characters: three calls (50,000 + 50,000 + 20,000).
  const useHeaderless = () => {
    currentDiff = headerless(1200);
    currentNames = 'docs/solo.md\n';
    return planReviewCalls(currentDiff);
  };

  it('AC1 planReviewCalls returns a plan for an over-cap diff with no diff --git header', () => {
    const diff = headerless(600);
    expect(diff.length).toBeGreaterThan(REVIEW_DIFF_CHAR_CAP);
    expect(diff).not.toContain('diff --git');
    const plan = planReviewCalls(diff);
    expect(plan).not.toBeNull();
    expect(plan.calls.length).toBeGreaterThan(1);
    expect(plan.beyond).toEqual([]);
  });

  it('AC1 each headerless call names exactly one part, distinct across calls', () => {
    const plan = planReviewCalls(headerless(1200));
    const counts = plan.calls.map((c) => c.files.length);
    expect(counts).toEqual(plan.calls.map(() => 1));
    expect(new Set(plan.calls.flatMap((c) => c.files)).size).toBe(plan.calls.length);
  });

  it('AC2 every headerless call diff is at most the cap and the call diffs join to the input', () => {
    const diff = headerless(1200);
    const plan = planReviewCalls(diff);
    const lengths = plan.calls.map((c) => c.diff.length);
    expect(Math.max(...lengths)).toBeLessThanOrEqual(REVIEW_DIFF_CHAR_CAP);
    expect(plan.calls.map((c) => c.diff).join('')).toBe(diff);
  });

  it('AC3 every headerless call but the last ends at a line boundary', () => {
    const plan = planReviewCalls(headerless(1200));
    const endings = plan.calls.slice(0, -1).map((c) => c.diff.endsWith('\n'));
    expect(endings.length).toBeGreaterThan(0);
    expect(endings).toEqual(endings.map(() => true));
  });

  it('AC3 a headerless window with no newline is cut at the cap', () => {
    const diff = 'g'.repeat(REVIEW_DIFF_CHAR_CAP + 1234) + '\ntail\n';
    const plan = planReviewCalls(diff);
    expect(plan.calls[0].diff.length).toBe(REVIEW_DIFF_CHAR_CAP);
    expect(plan.calls.map((c) => c.diff).join('')).toBe(diff);
  });

  it('AC4 a headerless over-cap runReview with every call succeeding sends several calls and is not truncated', async () => {
    useHeaderless();
    chatMock.mockResolvedValue(hPass());
    const result = await runReviewUnderTest();
    expect(chatMock.mock.calls.length).toBeGreaterThan(1);
    expect('diffTruncation' in result).toBe(false);
  });

  it('AC5 a headerless review whose non-first call fails is truncated and suppresses the advance', async () => {
    const plan = useHeaderless();
    expect(plan.calls.length).toBeGreaterThan(2);
    repliesFailingCall(hPass(H_AC2_UNCERTAIN), 1);
    const result = await runReviewUnderTest();
    expect(result.reviewCalls[1].ok).toBe(false);
    expect(result.diffTruncation.truncated).toBe(true);
    expect(result.diffTruncation.unseenFiles).toEqual(plan.calls[1].files);
    const outcome = resolvePhaseAdvanceSuppression(buildOffRailReviewStep(result));
    expect(outcome).toBeTruthy();
    expect(outcome.suppress).not.toBe(false);
    expect(outcome.reason).toMatch(/\bac_coverage_truncated_diff\b/);
  });

  it('AC6 a headerless diff at the cap returns null and takes the single-call path', async () => {
    const diff = headerless(500);
    expect(diff.length).toBe(REVIEW_DIFF_CHAR_CAP);
    expect(planReviewCalls(diff)).toBeNull();
    currentDiff = diff;
    currentNames = 'docs/solo.md\n';
    chatMock.mockResolvedValue(hPass());
    const result = await runReviewUnderTest();
    expect(chatMock).toHaveBeenCalledTimes(1);
    expect('diffTruncation' in result).toBe(false);
  });
});
