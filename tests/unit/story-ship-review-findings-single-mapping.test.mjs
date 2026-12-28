/**
 * backlog.feat.story-ship-review-findings-single-mapping: rks_story_ship maps review
 * findings once in its success return, and reviewFindingsFromSteps reads the FIRST review
 * step. Pure-helper calls plus full-source structural checks (no git, no subprocess, no mocks).
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildReviewStepEntry, reviewFindingsFromSteps } from '../../packages/mcp-rks/src/server/story-ship.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const SHIP_SRC = fs.readFileSync(path.join(REPO_ROOT, 'packages/mcp-rks/src/server/story-ship.mjs'), 'utf8');

const FINDINGS = [
  { severity: 'warn', category: 'scope', file: 'a.mjs', line: 'x', message: 'm1', suggestion: 's1' },
  { severity: 'info', category: 'style', file: 'b.mjs', line: 'y', message: 'm2', suggestion: 's2' },
];
const EXPECTED = FINDINGS.map(({ line, ...rest }) => rest);

describe('story-ship review findings single mapping', () => {
  it('AC1 the rks_story_ship success return maps review findings once into a local constant', () => {
    expect(SHIP_SRC).not.toContain('reviewFindingsFromSteps(steps).length');
    const nextAt = SHIP_SRC.indexOf('const nextMessage = shipOk');
    const constAt = SHIP_SRC.indexOf('const reviewFindings = reviewFindingsFromSteps(steps);');
    const returnAt = SHIP_SRC.indexOf('return {\n    ok: shipOk,');
    expect(nextAt).toBeGreaterThan(-1);
    expect(constAt).toBeGreaterThan(nextAt);
    expect(returnAt).toBeGreaterThan(constAt);
    const successTail = SHIP_SRC.slice(nextAt, SHIP_SRC.indexOf('\n}\n', nextAt));
    expect(successTail.match(/reviewFindingsFromSteps\(/g)).toHaveLength(1);
    expect(successTail).toContain('...(reviewFindings.length ? { reviewFindings } : {}),');
  });

  it('AC2 reviewFindingsFromSteps reads the first review step, not a later catch-path skipped entry', () => {
    const steps = [
      buildReviewStepEntry({ verdict: 'warn', summary: 's', findings: FINDINGS }),
      { step: 'review', skipped: true, reason: 'x' },
    ];
    expect(reviewFindingsFromSteps(steps)).toEqual(EXPECTED);
  });

  it('AC2 reviewFindingsFromSteps keeps steps.find behind a comment naming the catch-path entry', () => {
    const fnAt = SHIP_SRC.indexOf('export function reviewFindingsFromSteps(steps) {');
    expect(fnAt).toBeGreaterThan(-1);
    const findAt = SHIP_SRC.indexOf("const review = steps.find((s) => s && s.step === 'review');", fnAt);
    expect(findAt).toBeGreaterThan(fnAt);
    const head = SHIP_SRC.slice(fnAt, findAt);
    expect(head).toMatch(/catch/);
    expect(head).toMatch(/first/i);
  });
});
