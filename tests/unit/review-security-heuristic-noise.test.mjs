/**
 * backlog.fix.review-security-heuristic-noise
 *
 * The warn-tier securityHeuristics scan in runPatternChecks emits ONE finding
 * per (pattern, file), carries the occurrence count in `message`, and skips
 * test paths. The block-tier securityPatterns scan gives one finding per
 * matching line, keeps block on every path (test paths included, since
 * backlog.fix.review-pattern-scan-file-attribution), and can hard-block a verdict.
 */
import { describe, it, expect } from 'vitest';
import {
  runPatternChecks,
  computeFinalVerdict,
  redactFindings,
} from '../../packages/mcp-rks/src/server/review.mjs';

const HEURISTIC = 'process\\.env\\.';
const HEURISTIC_PREFIX = `Potential security issue: pattern "${HEURISTIC}" found`;

const POLICY = {
  blockCategories: ['enforcement_modification', 'security_issue'],
  enforcementPaths: ['.routekit/hooks/'],
  securityPatterns: [
    'eval\\(',
    'new Function\\(',
    "password\\s*[:=]\\s*['\"][^'\"]+['\"]",
    "api[_-]?key\\s*[:=]\\s*['\"][^'\"]+['\"]",
    "secret\\s*[:=]\\s*['\"][^'\"]+['\"]",
  ],
  securityHeuristics: [HEURISTIC],
  antiPatterns: [],
};

/** Build a unified-diff fragment attributing added lines to one file. */
function diffFor(file, ...addedLines) {
  return [`--- a/${file}`, `+++ b/${file}`, ...addedLines.map((l) => `+${l}`)].join('\n');
}

const securityFindings = (findings) => findings.filter((f) => f.category === 'security_issue');
const heuristicFindings = (findings) =>
  securityFindings(findings).filter((f) => f.message.startsWith(HEURISTIC_PREFIX));
const blockTierFindings = (findings) =>
  securityFindings(findings).filter((f) => !f.message.startsWith(HEURISTIC_PREFIX));

describe('heuristic tier — one finding per (pattern, file)', () => {
  it('collapses N matching lines in one non-test file to one warn finding carrying N', () => {
    const file = 'packages/mcp-rks/src/llm/clients.mjs';
    const diff = diffFor(
      file,
      'const a = process.env.RKS_A;',
      'const b = process.env.RKS_B;',
      'const c = process.env.RKS_C;',
    );
    const found = heuristicFindings(runPatternChecks(diff, [file], POLICY));
    expect(found).toHaveLength(1);
    expect(found[0].severity).toBe('warn');
    expect(found[0].file).toBe(file);
    expect(found[0].message.startsWith('Potential security issue: pattern "')).toBe(true);
    expect(found[0].message).toMatch(/\b3\b/);
  });

  it('leaves a single-occurrence message as the bare prefix', () => {
    const diff = diffFor('src/thing.mjs', 'const skip = Boolean(process.env.VITEST);');
    const found = heuristicFindings(runPatternChecks(diff, ['src/thing.mjs'], POLICY));
    expect(found).toHaveLength(1);
    expect(found[0].message).toBe(HEURISTIC_PREFIX);
  });

  it('yields one finding per file for matches in two different non-test files', () => {
    const diff = [
      diffFor('src/a.mjs', 'const a1 = process.env.A1;', 'const a2 = process.env.A2;'),
      diffFor('src/b.mjs', 'const b1 = process.env.B1;', 'const b2 = process.env.B2;'),
    ].join('\n');
    const found = heuristicFindings(runPatternChecks(diff, ['src/a.mjs', 'src/b.mjs'], POLICY));
    expect(found).toHaveLength(2);
    expect(found.map((f) => f.file).sort()).toEqual(['src/a.mjs', 'src/b.mjs']);
    expect(found.every((f) => f.severity === 'warn')).toBe(true);
  });
});

describe('heuristic tier — test paths are skipped', () => {
  it('emits zero heuristic findings when every match is in a test path', () => {
    const files = [
      'tests/unit/x.test.mjs',
      'packages/p/x.spec.mjs',
      'packages/p/__tests__/x.mjs',
      'tests/helpers/env.mjs',
    ];
    const diff = files
      .map((f) => diffFor(f, 'const saved = process.env.HOME;', 'process.env.HOME = saved;'))
      .join('\n');
    expect(heuristicFindings(runPatternChecks(diff, files, POLICY))).toEqual([]);
    // Control: the same lines in a source file are still reported, so the zero above is not vacuous.
    const control = diffFor('src/env.mjs', 'const saved = process.env.HOME;', 'process.env.HOME = saved;');
    expect(heuristicFindings(runPatternChecks(control, ['src/env.mjs'], POLICY))).toHaveLength(1);
  });

  it('FAILS SAFE: an unattributed added line still yields a heuristic finding', () => {
    const found = heuristicFindings(runPatternChecks('+const home = process.env.HOME;', [], POLICY));
    expect(found).toHaveLength(1);
    expect(found[0].severity).toBe('warn');
  });
});

describe('block tier — unchanged', () => {
  it('emits one block finding per matching credential line in a non-test file', () => {
    const diff = diffFor(
      'src/config.mjs',
      'const password = "EXAMPLE-NOT-A-REAL-PASSWORD";',
      'const secret = "EXAMPLE-NOT-A-REAL-SECRET";',
    );
    const found = blockTierFindings(runPatternChecks(diff, ['src/config.mjs'], POLICY));
    expect(found).toHaveLength(2);
    expect(found.every((f) => f.severity === 'block')).toBe(true);
  });

  it('a credential literal still produces a block verdict under verdictMode warn', () => {
    const diff = diffFor('src/config.mjs', 'const password = "EXAMPLE-NOT-A-REAL-PASSWORD";');
    const findings = runPatternChecks(diff, ['src/config.mjs'], POLICY);
    const verdict = computeFinalVerdict({
      patternFindings: findings,
      allFindings: findings,
      llmVerdict: 'pass',
      policy: { ...POLICY, verdictMode: 'warn' },
    });
    expect(verdict.verdict).toBe('block');
    expect(blockTierFindings(findings).some((f) => f.severity === 'block')).toBe(true);
  });

  it('the same credential in a test path keeps block and its file', () => {
    const file = 'tests/unit/x.test.mjs';
    const found = blockTierFindings(
      runPatternChecks(diffFor(file, 'const password = "EXAMPLE-NOT-A-REAL-PASSWORD";'), [file], POLICY),
    );
    expect(found).toHaveLength(1);
    // backlog.fix.review-pattern-scan-file-attribution: no longer downgraded to warn on a test path.
    expect(found[0].severity).toBe('block');
    expect(found[0].file).toBe(file);
  });
});

describe('heuristic tier — redaction', () => {
  it('keeps matched source text out of the message and keeps the count through redactFindings', () => {
    const diff = diffFor(
      'src/canary.mjs',
      'const t1 = process.env.CANARY_7F2E_TOKEN;',
      'const t2 = process.env.CANARY_7F2E_TOKEN;',
    );
    const found = heuristicFindings(runPatternChecks(diff, ['src/canary.mjs'], POLICY));
    expect(found).toHaveLength(1);
    expect(found[0].message).not.toContain('CANARY_7F2E');
    const redacted = redactFindings(found);
    expect(redacted[0].message).toBe(found[0].message);
    expect(redacted[0].message).toMatch(/\b2\b/);
    expect(JSON.stringify(redacted)).not.toContain('CANARY_7F2E');
  });
});
