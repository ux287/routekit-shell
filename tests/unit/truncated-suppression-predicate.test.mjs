/**
 * backlog.fix.guardrails-on-truncated-record-writer-choice, AC1 and AC2.
 *
 * Pure: resolvePhaseAdvanceSuppression produces real suppression outcomes from
 * in-memory review steps, and isTruncatedSuppression is driven on them. No file
 * writes, no subprocesses.
 */
import { describe, it, expect } from 'vitest';
import {
  resolvePhaseAdvanceSuppression,
  isTruncatedSuppression,
} from '../../packages/mcp-rks/src/server/guardrails-audit.mjs';

const SEC = { severity: 'block', category: 'security_issue', file: 'src/s.mjs', message: 'secret logged' };
const ENF = { severity: 'block', category: 'enforcement_modification', file: '.routekit/hooks/x.mjs', message: 'hook changed' };

const reviewStep = (findings, acCoverage = {}) => ({
  step: 'review',
  ok: true,
  verdict: 'pass',
  findings,
  findingCount: findings.length,
  acCoverage: { assessed: true, covered: [], notCovered: [], uncertain: [], ...acCoverage },
});
const truncatedStep = (findings = []) => ({
  ...reviewStep(findings, { assessable: false, covered: ['AC1 does a thing'] }),
  diffTruncation: {
    truncated: true,
    unseenFiles: ['src/unseen.mjs'],
    partialFile: { file: 'src/p.mjs', lastIncludedLine: 9 },
    originalChars: 300000,
    includedChars: 200000,
  },
});

describe('isTruncatedSuppression', () => {
  it('returns true for the rule 3a outcome with and without the not-honoured suffix', () => {
    expect(typeof isTruncatedSuppression).toBe('function');
    const plain = resolvePhaseAdvanceSuppression(truncatedStep());
    expect(plain.reason.startsWith('ac_coverage_truncated_diff')).toBe(true);
    expect(isTruncatedSuppression(plain)).toBe(true);
    const suffixed = resolvePhaseAdvanceSuppression(truncatedStep([ENF]), { blockCategories: ['security_issue'] });
    expect(suffixed.reason).toContain('; block_severity_finding_not_honoured');
    expect(isTruncatedSuppression(suffixed)).toBe(true);
  });

  it('returns false for every non-truncated suppressing outcome and for null or undefined', () => {
    const notCovered = resolvePhaseAdvanceSuppression(reviewStep([], { notCovered: ['AC1 does a thing'] }));
    const uncertain = resolvePhaseAdvanceSuppression(reviewStep([], { uncertain: ['AC2 maybe'] }));
    const notAssessed = resolvePhaseAdvanceSuppression(undefined);
    const block = resolvePhaseAdvanceSuppression(reviewStep([SEC]));
    expect(notCovered.reason).toMatch(/^ac_not_covered\b/);
    expect(uncertain.reason).toMatch(/^ac_coverage_uncertain\b/);
    expect(notAssessed.reason).toMatch(/^ac_coverage_not_assessed\b/);
    expect(block.reason).toMatch(/^block_severity_finding\b/);
    expect({
      notCovered: isTruncatedSuppression(notCovered),
      uncertain: isTruncatedSuppression(uncertain),
      notAssessed: isTruncatedSuppression(notAssessed),
      block: isTruncatedSuppression(block),
      isNull: isTruncatedSuppression(null),
      isUndefined: isTruncatedSuppression(undefined),
    }).toEqual({ notCovered: false, uncertain: false, notAssessed: false, block: false, isNull: false, isUndefined: false });
  });

  it('decides on the reason, not on partialFiles', () => {
    expect(isTruncatedSuppression({ reason: 'ac_not_covered (1 of the acceptance criteria are not covered)', partialFiles: [] })).toBe(false);
    expect(isTruncatedSuppression({ reason: 'ac_coverage_truncated_diff (the diff shown to the reviewer was truncated)' })).toBe(true);
  });

  it('rejects a reason that only shares the prefix, and any outcome that does not suppress', () => {
    expect({
      coveredPermit: isTruncatedSuppression({ reason: 'ac_coverage_truncated_diff_covered (every criterion covered; 1 file never reviewed)', suppress: false }),
      coveredNoFlag: isTruncatedSuppression({ reason: 'ac_coverage_truncated_diff_covered (every criterion covered; 1 file never reviewed)' }),
      truncatedNotSuppressing: isTruncatedSuppression({ reason: 'ac_coverage_truncated_diff (the diff shown to the reviewer was truncated)', suppress: false }),
      truncatedSemicolon: isTruncatedSuppression({ reason: 'ac_coverage_truncated_diff; block_severity_finding_not_honoured' }),
    }).toEqual({ coveredPermit: false, coveredNoFlag: false, truncatedNotSuppressing: false, truncatedSemicolon: true });
  });
});
