/**
 * backlog.feat.ship-review-findings-surfaced: ship-time review findings reach the caller.
 * Pure-helper calls plus full-source structural checks (no git repo, no subprocess).
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildOffRailReviewNotice, buildOffRailReviewStep, buildOffRailReviewFindings, summarizeGuardrailsOnResponse,
} from '../../packages/mcp-rks/src/server/guardrails-audit.mjs';
import { buildReviewStepEntry, reviewFindingsFromSteps } from '../../packages/mcp-rks/src/server/story-ship.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (rel) => fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
const AUDIT_SRC = read('packages/mcp-rks/src/server/guardrails-audit.mjs');
const SHIP_SRC = read('packages/mcp-rks/src/server/story-ship.mjs');
const ENTRY_KEYS = ['category', 'file', 'message', 'severity', 'suggestion'];
const FINDINGS = [
  { severity: 'warn', category: 'scope', file: 'a.mjs', line: 'x', message: 'm1', suggestion: 's1' },
  { severity: 'warn', category: 'tests', file: 'b.mjs', line: 'y', message: 'm2', suggestion: 's2' },
  { severity: 'info', category: 'style', file: 'c.mjs', line: 'z', message: 'm3', suggestion: 's3' },
];

describe('ship review findings surfaced', () => {
  it('AC1 completed review with findings yields a non-null notice naming the count, severities and reviewFindings', () => {
    const n = buildOffRailReviewNotice(buildOffRailReviewStep({ ok: true, verdict: 'warn', findings: FINDINGS }));
    expect(n.reviewed).toBe(true);
    expect(typeof n.reviewNotice).toBe('string');
    expect(n.reviewNotice).toMatch(/\b3\b/);
    expect(n.reviewNotice).toMatch(/2 warn/);
    expect(n.reviewNotice).toMatch(/1 info/);
    expect(n.reviewNotice).toContain('reviewFindings');
  });

  it('AC1 completed review with zero findings keeps a null notice and the other notices are unchanged', () => {
    expect(buildOffRailReviewNotice(buildOffRailReviewStep({ ok: true, verdict: 'pass', findings: [] })))
      .toEqual({ reviewed: true, reviewNotice: null });
    const unavailable = buildOffRailReviewNotice(buildOffRailReviewStep({ reviewerUnavailable: true, cause: 'not_configured' }));
    expect(unavailable.reviewed).toBe(false);
    expect(unavailable.reviewNotice).toMatch(/not reviewed/i);
    const skipped = buildOffRailReviewNotice(buildOffRailReviewStep({ skipped: true, reason: 'review_disabled' }));
    expect(skipped.reviewed).toBe(false);
    expect(skipped.reviewNotice).toMatch(/not reviewed/i);
    const none = buildOffRailReviewNotice(undefined);
    expect(none.reviewed).toBe(false);
    expect(none.reviewNotice).toMatch(/did not run/i);
  });

  it('AC2 buildOffRailReviewFindings maps each finding to severity, category, file, message and suggestion', () => {
    const out = buildOffRailReviewFindings(buildOffRailReviewStep({ ok: true, verdict: 'warn', findings: FINDINGS }));
    expect(out).toHaveLength(FINDINGS.length);
    out.forEach((e, i) => {
      expect(Object.keys(e).sort()).toEqual(ENTRY_KEYS);
      for (const k of ENTRY_KEYS) expect(e[k]).toBe(FINDINGS[i][k]);
    });
  });

  it('AC2 summarizeGuardrailsOnResponse keeps the full top-level reviewFindings array', () => {
    const reviewFindings = FINDINGS.map(({ line, ...rest }) => rest);
    const s = summarizeGuardrailsOnResponse({ ok: true, shipOutcome: 'shipped', reviewNotice: 'n', reviewFindings });
    expect(s.reviewFindings).toEqual(reviewFindings);
  });

  it('AC2 both rks_guardrails_on response sites assign reviewFindings from the gate', () => {
    expect(AUDIT_SRC).toContain('response.reviewNotice = gateAlpha.reviewNotice;');
    expect(AUDIT_SRC).toContain('response.reviewNotice = gateBeta.reviewNotice;');
    // backlog.feat.ship-review-findings-hardening: the copy lives in applyGateReviewFindings.
    expect(AUDIT_SRC).toContain('applyGateReviewFindings(response, gateAlpha);');
    expect(AUDIT_SRC).toContain('applyGateReviewFindings(response, gateBeta);');
  });

  it('AC3 no findings yields no non-empty reviewFindings', () => {
    const steps = [
      buildOffRailReviewStep({ ok: true, verdict: 'pass', findings: [] }),
      buildOffRailReviewStep({ reviewerUnavailable: true, cause: 'not_configured' }),
      buildOffRailReviewStep({ skipped: true, reason: 'review_disabled' }),
    ];
    for (const step of steps) expect(buildOffRailReviewFindings(step) ?? []).toEqual([]);
  });

  it('AC4 reviewFindingsFromSteps maps the review step findings without mutating steps', () => {
    const steps = [{ step: 'commit', ok: true }, buildReviewStepEntry({ verdict: 'warn', summary: 's', findings: FINDINGS })];
    const before = JSON.stringify(steps);
    const out = reviewFindingsFromSteps(steps);
    expect(JSON.stringify(steps)).toBe(before);
    expect(out).toHaveLength(FINDINGS.length);
    out.forEach((e, i) => {
      expect(Object.keys(e).sort()).toEqual(ENTRY_KEYS);
      for (const k of ENTRY_KEYS) expect(e[k]).toBe(FINDINGS[i][k]);
    });
    expect(reviewFindingsFromSteps([buildReviewStepEntry({ verdict: 'pass', summary: 's', findings: [] })]) ?? []).toEqual([]);
    expect(reviewFindingsFromSteps([{ step: 'commit', ok: true }]) ?? []).toEqual([]);
  });

  it('AC4 the rks_story_ship success return carries reviewFindings and keeps steps', () => {
    expect(SHIP_SRC).toContain('steps.push(reviewStep);');
    const at = SHIP_SRC.indexOf('const nextMessage = shipOk');
    expect(at).toBeGreaterThan(-1);
    const successReturn = SHIP_SRC.slice(at, SHIP_SRC.indexOf('\n}\n', at));
    expect(successReturn).toMatch(/\n\s+steps,\n/);
    expect(successReturn).toContain('reviewFindings');
  });

  it('AC5 governor-build prompts carry reviewFindings in the complete return', () => {
    const completeLine = (rel) => read(rel).split('\n').find((l) => l.includes("status: 'complete'") && l.includes('Return')) ?? '';
    expect(completeLine('.rks/prompts/governor-build.md')).toContain('reviewFindings');
    expect(completeLine('templates/base/.rks/prompts/governor-build.md')).toContain('reviewFindings');
  });

  it('AC6 CLAUDE.md and the generic template instruct relaying every reviewFindings entry', () => {
    const problems = [];
    for (const rel of ['CLAUDE.md', 'templates/generic/CLAUDE.md']) {
      const src = read(rel);
      const bullet = src.split('\n').find((l) => l.includes('Build Governor returns `complete`'));
      if (!bullet || !bullet.includes('reviewFindings')) problems.push(`${rel}: complete bullet lacks reviewFindings`);
      if (!/rks_guardrails_on[^\n]*reviewFindings|reviewFindings[^\n]*rks_guardrails_on/.test(src)) problems.push(`${rel}: no rks_guardrails_on line names reviewFindings`);
      for (const word of ['severity', 'file', 'message', 'suggestion']) if (!bullet || !bullet.includes(word)) problems.push(`${rel}: complete bullet lacks ${word}`);
      if (!bullet || !/which[^\n]*act on/i.test(bullet)) problems.push(`${rel}: complete bullet does not ask which to act on`);
    }
    expect(problems).toEqual([]);
  });

  it('AC7 auto_shipped telemetry reviewNotice is sourced from the findings-aware notice', () => {
    expect(AUDIT_SRC).toContain('const reviewNoticeOutcome = buildOffRailReviewNotice(reviewStep);');
    const blocks = AUDIT_SRC.split('collector.emit("guardrails.auto_shipped"').slice(1);
    expect(blocks.length).toBeGreaterThan(0);
    for (const block of blocks) expect(block.slice(0, block.indexOf('});'))).toMatch(/\breviewNotice: gate(Alpha|Beta)\.reviewNotice,/);
    const n = buildOffRailReviewNotice(buildOffRailReviewStep({ ok: true, verdict: 'warn', findings: FINDINGS }));
    expect(n.reviewNotice).not.toBeNull();
  });

  it('AC8 the findings builder and gate outcome sit before guardrailsOn, which copies only gate reviewFindings', () => {
    const onAt = AUDIT_SRC.indexOf('export async function guardrailsOn');
    expect(onAt).toBeGreaterThan(-1);
    const builderAt = AUDIT_SRC.indexOf('export function buildOffRailReviewFindings(');
    expect(builderAt).toBeGreaterThan(-1);
    expect(builderAt).toBeLessThan(onAt);
    const gateAt = AUDIT_SRC.indexOf('async function runOffRailEnforcementGate(');
    expect(gateAt).toBeGreaterThan(-1);
    expect(gateAt).toBeLessThan(onAt);
    const gateBody = AUDIT_SRC.slice(gateAt, AUDIT_SRC.indexOf('\n}\n', gateAt));
    expect(gateBody).toContain('buildOffRailReviewFindings(reviewStep)');
    expect(gateBody.slice(gateBody.lastIndexOf('return {'))).toMatch(/\breviewFindings\b/);
    // guardrailsOn body only: up to the next column-0 top-level declaration, else end of file.
    const nextDecl = ['\nexport ', '\nfunction ', '\nasync function ']
      .map((t) => AUDIT_SRC.indexOf(t, onAt + 1))
      .filter((i) => i > -1);
    const onBody = AUDIT_SRC.slice(onAt, nextDecl.length ? Math.min(...nextDecl) : AUDIT_SRC.length);
    expect(onBody).toContain('const gateAlpha = await runOffRailEnforcementGate({');
    expect(onBody).toContain('const gateBeta = await runOffRailEnforcementGate({');
    expect(onBody).not.toMatch(/\.findings\b/);
    expect(onBody).not.toMatch(/severity/);
    // backlog.feat.ship-review-findings-hardening: guardrailsOn no longer reads reviewFindings
    // itself; both gate sites hand the gate outcome to applyGateReviewFindings.
    expect(onBody.match(/\b\w+\.reviewFindings\b/g) ?? []).toEqual([]);
    expect(onBody).toContain('applyGateReviewFindings(response, gateAlpha);');
    expect(onBody).toContain('applyGateReviewFindings(response, gateBeta);');
  });
});
