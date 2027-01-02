/**
 * backlog.fix.suppression-record-honoured-findings-and-truncation-marker, AC1-AC5, AC7, AC8.
 *
 * Pure: resolvePhaseAdvanceSuppression produces the suppression outcome from an
 * in-memory review step, and buildSuppressionReviewRecord is driven on that real
 * outcome. No file writes, no subprocesses. AC5 reads the
 * module source once.
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  resolvePhaseAdvanceSuppression,
  buildSuppressionReviewRecord,
} from '../../packages/mcp-rks/src/server/guardrails-audit.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const AUDIT_SRC = fs.readFileSync(path.join(REPO_ROOT, 'packages/mcp-rks/src/server/guardrails-audit.mjs'), 'utf8');

const STORY = 'backlog.fix.x';
const SEC = { severity: 'block', category: 'security_issue', file: 'src/s.mjs', message: 'secret logged' };
const ENF = { severity: 'block', category: 'enforcement_modification', file: '.routekit/hooks/x.mjs', message: 'hook changed' };
const UNCAT = { severity: 'block', file: 'src/u.mjs', message: 'no category' };
const NULL_CAT = { severity: 'block', category: null, file: 'src/n.mjs', message: 'null category' };
const WARN = { severity: 'warn', category: 'anti_patterns', file: 'src/w.mjs', message: 'not a block' };
const brief = (f) => ({ category: f.category ?? null, file: f.file ?? null, message: f.message ?? null });

const reviewStep = (findings, acCoverage = {}) => ({
  step: 'review',
  ok: true,
  verdict: 'pass',
  findings,
  findingCount: findings.length,
  acCoverage: { assessed: true, covered: [], notCovered: [], uncertain: [], ...acCoverage },
});
const recordFor = (step, opts) => {
  const suppression = resolvePhaseAdvanceSuppression(step, opts);
  return { suppression, rec: buildSuppressionReviewRecord(STORY, suppression, step) };
};

describe('buildSuppressionReviewRecord honoured findings', () => {
  it('fail-closed policy records an uncategorised and a categorised block finding in review order', () => {
    const { suppression, rec } = recordFor(reviewStep([UNCAT, WARN, SEC]));
    expect(suppression.findingCount).toBe(2);
    expect(suppression.categories).toEqual(['security_issue']);
    expect(rec.findings).toEqual([brief(UNCAT), brief(SEC)]);
    expect(rec.findings.length).toBe(suppression.findingCount);
  });

  it('fail-closed policy with only uncategorised block findings records all of them and no enforcement files', () => {
    const { suppression, rec } = recordFor(reviewStep([UNCAT, NULL_CAT]));
    expect(suppression.findingCount).toBe(2);
    expect(rec.findings).toEqual([brief(UNCAT), brief(NULL_CAT)]);
    expect(rec.enforcementFiles).toEqual([]);
  });

  it('string-list policy records only the listed category and the skipped enforcement finding forces no approval', () => {
    const { suppression, rec } = recordFor(reviewStep([SEC, ENF]), { blockCategories: ['security_issue'] });
    expect(suppression.findingCount).toBe(1);
    expect(rec.findings).toEqual([brief(SEC)]);
    expect(rec.enforcementFiles).toEqual([]);
  });

  it('null entry in blockCategories records only the honoured null-category finding', () => {
    const { suppression, rec } = recordFor(reviewStep([NULL_CAT, ENF]), { blockCategories: [null, 'security_issue'] });
    expect(suppression.categories).toEqual([]);
    expect(suppression.findingCount).toBe(1);
    expect(rec.findings).toEqual([brief(NULL_CAT)]);
    expect(rec.enforcementFiles).toEqual([]);
  });

  it('null-only blockCategories records the null-category finding and not the undefined-category one', () => {
    const { suppression, rec } = recordFor(reviewStep([NULL_CAT, UNCAT]), { blockCategories: [null] });
    expect(suppression.categories).toEqual([]);
    expect(suppression.findingCount).toBe(1);
    expect(rec.findings).toEqual([brief(NULL_CAT)]);
    expect(rec.findings.length).toBe(suppression.findingCount);
    expect(rec.enforcementFiles).toEqual([]);
    expect('findingsExact' in rec).toBe(false);
  });
});

describe('buildSuppressionReviewRecord on an outcome rule 1 did not return', () => {
  it('a copied rule-1 outcome records every block finding and flags the set as not exact', () => {
    const step = reviewStep([NULL_CAT, ENF]);
    const real = resolvePhaseAdvanceSuppression(step, { blockCategories: [null] });
    expect(real.findingCount).toBe(1);
    const rec = buildSuppressionReviewRecord(STORY, { ...real }, step);
    expect(rec.findingsExact).toBe(false);
    expect(rec.findings).toEqual([brief(NULL_CAT), brief(ENF)]);
    expect(rec.enforcementFiles).toEqual(['.routekit/hooks/x.mjs']);
  });

  it('a copied outcome where rule 1 did not fire records no findings and no flag', () => {
    const step = reviewStep([WARN], { notCovered: ['AC1 does a thing'] });
    const real = resolvePhaseAdvanceSuppression(step);
    expect(real.findingCount).toBeUndefined();
    const rec = buildSuppressionReviewRecord(STORY, { ...real }, step);
    expect(rec.findings).toEqual([]);
    expect('findingsExact' in rec).toBe(false);
  });
});

describe('buildSuppressionReviewRecord source', () => {
  it('no longer carries the empty-categories fallback', () => {
    const start = AUDIT_SRC.indexOf('export function buildSuppressionReviewRecord(');
    const end = AUDIT_SRC.indexOf('\nexport ', start + 1);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const fnSrc = AUDIT_SRC.slice(start, end);
    expect(fnSrc).toContain('status: REVIEW_RECORD_SUPPRESSED');
    expect(fnSrc).not.toContain('honouredCategories.length === 0 ||');
  });
});
