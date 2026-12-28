/**
 * backlog.feat.ship-review-findings-hardening: one helper copies gate reviewFindings at both
 * rks_guardrails_on sites (behavioral gate-to-summary chain). Pure-helper calls plus full-source
 * structural checks (no git repo, no subprocess, no mocks). The rks_story_ship tests live with
 * backlog.feat.story-ship-review-findings-single-mapping.
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildOffRailReviewStep,
  buildOffRailReviewNotice,
  buildOffRailReviewFindings,
  applyGateReviewFindings,
  summarizeGuardrailsOnResponse,
} from '../../packages/mcp-rks/src/server/guardrails-audit.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (rel) => fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
const AUDIT_SRC = read('packages/mcp-rks/src/server/guardrails-audit.mjs');
const has = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);

const FINDINGS = [
  { severity: 'warn', category: 'scope', file: 'a.mjs', line: 'x', message: 'm1', suggestion: 's1' },
  { severity: 'info', category: 'style', file: 'b.mjs', line: 'y', message: 'm2', suggestion: 's2' },
];
const EXPECTED = FINDINGS.map(({ line, ...rest }) => rest);

// Same builders runOffRailEnforcementGate uses in its return literal.
const gateOutcomeFrom = (reviewStep) => {
  const n = buildOffRailReviewNotice(reviewStep);
  return { reviewed: n.reviewed, reviewNotice: n.reviewNotice, reviewFindings: buildOffRailReviewFindings(reviewStep) };
};

describe('ship review findings hardening', () => {
  it('AC1 applyGateReviewFindings copies a non-empty gate reviewFindings array onto the response', () => {
    const response = { ok: true };
    applyGateReviewFindings(response, { reviewFindings: EXPECTED });
    expect(response.reviewFindings).toEqual(EXPECTED);
  });

  it('AC1 applyGateReviewFindings deletes reviewFindings for an empty, missing, non-array or undefined gate outcome', () => {
    const outcomes = [{ reviewFindings: [] }, {}, { reviewFindings: 'not-an-array' }, undefined];
    const responses = outcomes.map(() => ({ ok: true, reviewFindings: EXPECTED }));
    outcomes.forEach((gate, i) => applyGateReviewFindings(responses[i], gate));
    expect(responses.map((r) => has(r, 'reviewFindings'))).toEqual([false, false, false, false]);
  });

  it('AC1 applyGateReviewFindings is declared before guardrailsOn and its body names neither findings nor severity', () => {
    const onAt = AUDIT_SRC.indexOf('export async function guardrailsOn');
    const helperAt = AUDIT_SRC.indexOf('export function applyGateReviewFindings(');
    expect(onAt).toBeGreaterThan(-1);
    expect(helperAt).toBeGreaterThan(-1);
    expect(helperAt).toBeLessThan(onAt);
    const helperBody = AUDIT_SRC.slice(helperAt, AUDIT_SRC.indexOf('\n}\n', helperAt));
    expect(helperBody).toContain('reviewFindings');
    expect(helperBody).not.toMatch(/\.findings\b/);
    expect(helperBody).not.toMatch(/severity/);
  });

  it('AC2 both guardrailsOn gate sites call the helper and no inline reviewFindings write remains', () => {
    const onAt = AUDIT_SRC.indexOf('export async function guardrailsOn');
    expect(onAt).toBeGreaterThan(-1);
    const onToEnd = AUDIT_SRC.slice(onAt);
    expect(onToEnd).toContain('applyGateReviewFindings(response, gateAlpha);');
    expect(onToEnd).toContain('applyGateReviewFindings(response, gateBeta);');
    expect(onToEnd).not.toMatch(/response\.reviewFindings\s*=/);
    expect(onToEnd).not.toContain('delete response.reviewFindings');
  });

  it('AC2 the reviewed and reviewNotice copies at both gate sites stay verbatim', () => {
    expect(AUDIT_SRC).toContain('response.reviewed = gateAlpha.reviewed;');
    expect(AUDIT_SRC).toContain('response.reviewNotice = gateAlpha.reviewNotice;');
    expect(AUDIT_SRC).toContain('response.reviewed = gateBeta.reviewed;');
    expect(AUDIT_SRC).toContain('response.reviewNotice = gateBeta.reviewNotice;');
  });

  it('AC3 a gate-built outcome through applyGateReviewFindings and summarizeGuardrailsOnResponse keeps every finding and a non-null notice', () => {
    const gate = gateOutcomeFrom(buildOffRailReviewStep({ ok: true, verdict: 'warn', findings: FINDINGS }));
    const response = { ok: true, shipOutcome: 'shipped', reviewed: gate.reviewed, reviewNotice: gate.reviewNotice };
    applyGateReviewFindings(response, gate);
    const s = summarizeGuardrailsOnResponse(response);
    expect(s.reviewFindings).toEqual(EXPECTED);
    expect(s.reviewNotice).not.toBeNull();
    expect(s.reviewNotice).toContain('reviewFindings');
  });

  it('AC4 a zero-findings gate outcome removes a pre-existing reviewFindings key before and after summarize', () => {
    const gate = gateOutcomeFrom(buildOffRailReviewStep({ ok: true, verdict: 'pass', findings: [] }));
    const response = { ok: true, shipOutcome: 'shipped', reviewFindings: EXPECTED };
    applyGateReviewFindings(response, gate);
    expect(has(response, 'reviewFindings')).toBe(false);
    expect(has(summarizeGuardrailsOnResponse(response), 'reviewFindings')).toBe(false);
  });
});
