/**
 * backlog.fix.ship-review-cross-call-coverage-resolution
 * The pure helpers of the cross-call coverage-resolution call: planCoverageResolution,
 * applyCoverageResolution and buildCoverageResolutionNotice (AC1-AC5, AC9).
 */
import { describe, it, expect } from 'vitest';
import {
  planCoverageResolution,
  buildCoverageResolutionNotice,
  applyCoverageResolution,
  REVIEW_DIFF_CHAR_CAP,
} from '../../packages/mcp-rks/src/server/review.mjs';

const CRIT = ['AC1 does a thing', 'AC2 does another', 'AC3 handles the third case', 'AC4 keeps the fourth promise'];
const LINE = 'p'.repeat(99);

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
const cov = (over = {}) => ({
  assessed: true,
  covered: ['AC1 does a thing'],
  notCovered: [],
  uncertain: ['AC2 does another'],
  ...over,
});
const SMALL = fileDiff('src/a.mjs', ['export const a = 1;']) + fileDiff('tests/unit/a.test.mjs', ['const t = 1;']);
const merged = (over = {}) => ({ ok: true, verdict: 'pass', summary: 'merged', findings: [], acCoverage: cov(over) });
const resolution = (acCoverage, over = {}) => ({
  ok: true,
  verdict: 'pass',
  summary: 'resolution',
  findings: [],
  acCoverage: { assessed: true, covered: [], notCovered: [], uncertain: [], ...acCoverage },
  ...over,
});

describe('planCoverageResolution', () => {
  it('AC1 returns null for each precondition that does not hold', () => {
    expect(planCoverageResolution({ promptDiff: SMALL, acCoverage: cov(), criteria: CRIT })).not.toBeNull();
    expect(planCoverageResolution({ promptDiff: SMALL, acCoverage: cov(), criteria: [] })).toBeNull();
    expect(planCoverageResolution({ promptDiff: SMALL, acCoverage: undefined, criteria: CRIT })).toBeNull();
    expect(planCoverageResolution({ promptDiff: SMALL, acCoverage: cov({ assessed: false }), criteria: CRIT })).toBeNull();
    expect(
      planCoverageResolution({ promptDiff: SMALL, acCoverage: cov({ notCovered: ['AC3 handles the third case'] }), criteria: CRIT }),
    ).toBeNull();
    expect(planCoverageResolution({ promptDiff: SMALL, acCoverage: cov({ uncertain: [] }), criteria: CRIT })).toBeNull();
    expect(
      planCoverageResolution({
        promptDiff: SMALL,
        acCoverage: cov({ uncertain: ['AC2 does another', '[P9] a criterion this story does not have'] }),
        criteria: CRIT,
      }),
    ).toBeNull();
    expect(planCoverageResolution({ promptDiff: 'no header in this text\n+x\n', acCoverage: cov(), criteria: CRIT })).toBeNull();
  });

  it('AC2 returns the story text of each uncertain criterion in story order', () => {
    const plan = planCoverageResolution({
      promptDiff: SMALL,
      acCoverage: cov({ uncertain: ['AC3: the reviewer words for the third case', 'AC2 does another'] }),
      criteria: CRIT,
    });
    expect(plan.criteria).toEqual(['AC2 does another', 'AC3 handles the third case']);
    expect(plan.uncertain).toEqual(['AC3: the reviewer words for the third case', 'AC2 does another']);
  });

  it('AC2 places every test-file section before every other section', () => {
    const srcA = fileDiff('src/a.mjs', ['a']);
    const testA = fileDiff('tests/unit/a.test.mjs', ['t']);
    const srcB = fileDiff('src/b.mjs', ['b']);
    const specC = fileDiff('lib/c.spec.ts', ['s']);
    const plan = planCoverageResolution({ promptDiff: srcA + testA + srcB + specC, acCoverage: cov(), criteria: CRIT });
    expect(plan.files).toEqual(['tests/unit/a.test.mjs', 'lib/c.spec.ts', 'src/a.mjs', 'src/b.mjs']);
    expect(plan.diff).toBe(testA + specC + srcA + srcB);
    expect(plan.excludedFiles).toEqual([]);
  });

  it('AC2 keeps the diff within the cap and names each section that did not fit', () => {
    const promptDiff = sized('src/big.mjs', 300) + sized('tests/unit/big.test.mjs', 300) + fileDiff('src/small.mjs', ['s']);
    expect(promptDiff.length).toBeGreaterThan(REVIEW_DIFF_CHAR_CAP);
    const plan = planCoverageResolution({ promptDiff, acCoverage: cov(), criteria: CRIT });
    expect(plan.diff.length).toBeLessThanOrEqual(REVIEW_DIFF_CHAR_CAP);
    expect(plan.files).toEqual(['tests/unit/big.test.mjs', 'src/small.mjs']);
    expect(plan.excludedFiles).toEqual(['src/big.mjs']);
  });

  it('AC2 returns null when no section fits within the cap', () => {
    const promptDiff = sized('src/huge.mjs', 600);
    expect(promptDiff.length).toBeGreaterThan(REVIEW_DIFF_CHAR_CAP);
    expect(planCoverageResolution({ promptDiff, acCoverage: cov(), criteria: CRIT })).toBeNull();
  });
});

describe('applyCoverageResolution', () => {
  const opts = { criteria: CRIT, uncertain: ['AC2 does another', 'AC3 handles the third case'] };
  const base = () => merged({ uncertain: ['AC2 does another', 'AC3 handles the third case'] });
  const NOTHING = { covered: [], notCovered: [] };

  it('AC3 moves a criterion listed covered to covered and one listed notCovered to notCovered', () => {
    const { result, moved } = applyCoverageResolution(
      base(),
      resolution({ covered: ['AC2 does another'], notCovered: ['AC3: still missing'] }),
      opts,
    );
    expect(result.acCoverage.covered).toContain('AC2 does another');
    expect(result.acCoverage.notCovered).toEqual(['AC3: still missing']);
    expect(result.acCoverage.uncertain).toEqual([]);
    expect(moved).toEqual({ covered: ['AC2 does another'], notCovered: ['AC3 handles the third case'] });
  });

  it('AC3 leaves a criterion listed both ways, or not listed, uncertain', () => {
    const { result, moved } = applyCoverageResolution(
      base(),
      resolution({ covered: ['AC2 does another'], notCovered: ['AC2: but also missing'] }),
      opts,
    );
    expect(result.acCoverage.uncertain).toEqual(['AC2 does another', 'AC3 handles the third case']);
    expect(result.acCoverage.covered).toEqual(['AC1 does a thing']);
    expect(result.acCoverage.notCovered).toEqual([]);
    expect(moved).toEqual(NOTHING);
  });

  it('AC3 ignores an entry that resolves to a criterion that was not uncertain', () => {
    const { result, moved } = applyCoverageResolution(
      base(),
      resolution({ notCovered: ['AC1 does a thing'], covered: ['AC4 keeps the fourth promise'] }),
      opts,
    );
    expect(result.acCoverage.covered).toEqual(['AC1 does a thing']);
    expect(result.acCoverage.notCovered).toEqual([]);
    expect(result.acCoverage.uncertain).toEqual(['AC2 does another', 'AC3 handles the third case']);
    expect(moved).toEqual(NOTHING);
  });

  it('AC3 moves nothing when the resolution acCoverage is not assessed', () => {
    const { result, moved } = applyCoverageResolution(
      base(),
      resolution({ assessed: false, covered: ['AC2 does another'] }),
      opts,
    );
    expect(result.acCoverage.uncertain).toContain('AC2 does another');
    expect(result.acCoverage.covered).toEqual(['AC1 does a thing']);
    expect(moved).toEqual(NOTHING);
  });

  it('AC4 never removes merged entries, never lowers the verdict and appends the resolution findings', () => {
    const m = {
      ...merged({ notCovered: ['AC4 keeps the fourth promise'] }),
      verdict: 'warn',
      findings: [{ category: 'other', severity: 'warn', file: 'src/a.mjs', message: 'merged finding' }],
    };
    const r = resolution(
      { covered: ['AC2 does another'], notCovered: ['AC1 does a thing'], uncertain: ['AC4 keeps the fourth promise'] },
      { verdict: 'pass', findings: [{ category: 'other', severity: 'warn', file: 'src/b.mjs', message: 'resolution finding' }] },
    );
    const only2 = { criteria: CRIT, uncertain: ['AC2 does another'] };
    const { result } = applyCoverageResolution(m, r, only2);
    expect(result.acCoverage.covered).toEqual(expect.arrayContaining(['AC1 does a thing', 'AC2 does another']));
    expect(result.acCoverage.notCovered).toEqual(['AC4 keeps the fourth promise']);
    expect(result.verdict).toBe('warn');
    expect(result.findings.map((f) => f.message)).toEqual(['merged finding', 'resolution finding']);
    const raised = applyCoverageResolution(m, { ...r, verdict: 'block' }, only2);
    expect(raised.result.verdict).toBe('block');
  });

  it('AC5 returns the merged result unchanged when the resolution call failed', () => {
    const m = base();
    const snapshot = JSON.parse(JSON.stringify(m));
    const { result, moved } = applyCoverageResolution(m, { ok: false, cause: 'call_failed', error: 'simulated' }, opts);
    expect(result).toEqual(snapshot);
    expect(moved).toEqual(NOTHING);
  });
});

describe('buildCoverageResolutionNotice', () => {
  it('AC9 names every criterion and file and forbids covering on the assumption that an unshown file meets it', () => {
    const notice = buildCoverageResolutionNotice({
      callCount: 3,
      criteria: ['AC2 does another', 'AC3 handles the third case'],
      files: ['tests/unit/a.test.mjs', 'lib/c.spec.ts'],
      excludedFiles: ['src/big.mjs'],
    });
    const named = ['AC2 does another', 'AC3 handles the third case', 'tests/unit/a.test.mjs', 'lib/c.spec.ts', 'src/big.mjs'];
    expect(named.filter((s) => !notice.includes(s))).toEqual([]);
    expect(notice).toMatch(/never list a criterion as covered on the assumption that a file not shown/i);
  });
});
