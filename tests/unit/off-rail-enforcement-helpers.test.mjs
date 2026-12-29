/**
 * Tests for backlog.fix.off-rail-ship-enforcement-gate — pure helpers.
 *
 * The off-rail auto-ship block had NO enforcement layer: no code review (the
 * token `review` appeared once in the whole module, in an unrelated error
 * string) and no re-check of the session's write scope (`allowedFiles` had zero
 * occurrences inside guardrailsOn; the scope file was DELETED before an
 * unfiltered `git add -A`). Meanwhile the on-rail rks_story_ship path enforced
 * both.
 *
 * The posture is ADVISORY BY DEFAULT and that asymmetry is deliberate — see
 * resolveOffRailPosture's own comment. These tests pin it, because "helpfully"
 * making the default halt would lock a keyless user out of both ship routes.
 *
 * UNIT TIER: no subprocesses here. Behavioral coverage of the gate itself lives
 * in tests/integration/off-rail-ship-enforcement-gate.test.mjs.
 */

import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  resolveOffRailPosture,
  buildOffRailReviewStep,
  buildScopeReconcileStep,
  readContentOnlyFlag,
  excludeStagedDeletions,
} from '../../packages/mcp-rks/src/server/guardrails-audit.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../..');
const AUDIT_SRC = fs.readFileSync(
  path.join(REPO_ROOT, 'packages/mcp-rks/src/server/guardrails-audit.mjs'),
  'utf8'
);
const REVIEW_SRC = fs.readFileSync(
  path.join(REPO_ROOT, 'packages/mcp-rks/src/server/review.mjs'),
  'utf8'
);

describe('resolveOffRailPosture — advisory by default, fails open', () => {
  it("resolves to 'advisory' when there is no policy at all", () => {
    for (const policy of [undefined, null, {}]) {
      expect(resolveOffRailPosture(policy)).toBe('advisory');
    }
  });

  it("resolves to 'advisory' when the offRail key is absent", () => {
    expect(resolveOffRailPosture({ enabled: true, verdictMode: 'warn' })).toBe('advisory');
  });

  it("resolves to 'block' only for the literal string 'block'", () => {
    expect(resolveOffRailPosture({ offRail: 'block' })).toBe('block');
  });

  it('fails open to advisory for anything unrecognized', () => {
    // A malformed policy must never wedge the escape hatch shut.
    for (const value of ['BLOCK', 'blocked', true, 1, {}, [], 'advisory', 'nonsense']) {
      expect(resolveOffRailPosture({ offRail: value })).toBe('advisory');
    }
  });
});

describe('buildOffRailReviewStep — a review that did not run is never a pass', () => {
  it('marks a skipped review as skipped, with no verdict and no ok:false', () => {
    const step = buildOffRailReviewStep({ skipped: true, reason: 'policy_disabled' });
    expect(step).toEqual({ step: 'review', skipped: true, reason: 'policy_disabled' });
    // Critically: not ok:false, so the halt logic cannot treat it as a failure.
    expect(step.ok).toBeUndefined();
    expect(step.verdict).toBeUndefined();
  });

  it('preserves the skip reason, defaulting when absent', () => {
    expect(buildOffRailReviewStep({ skipped: true, reason: 'no_project_context' }).reason)
      .toBe('no_project_context');
    expect(buildOffRailReviewStep({ skipped: true }).reason).toBe('review_skipped');
  });

  it('records a genuine pass as ok with its verdict', () => {
    const step = buildOffRailReviewStep({ ok: true, verdict: 'pass', findings: [] });
    expect(step.ok).toBe(true);
    expect(step.verdict).toBe('pass');
    expect(step.findingCount).toBe(0);
  });

  it("reports an unavailable reviewer as ok:false with verdict 'unavailable', never 'pass'", () => {
    const step = buildOffRailReviewStep({
      ok: true,
      verdict: 'unavailable',
      reviewerUnavailable: true,
      llmFailed: true,
      cause: 'not_configured',
      error: 'No ANTHROPIC_API_KEY configured for reviewer',
    });
    expect(step.ok).toBe(false);
    expect(step.verdict).toBe('unavailable');
    expect(step.reviewerUnavailable).toBe(true);
    expect(step.cause).toBe('not_configured');
    expect(step.error).toContain('ANTHROPIC_API_KEY');
  });

  it("refuses to echo verdict 'pass' back for an unavailable reviewer", () => {
    // The exact shape of the defect closed by backlog.fix.ship-review-fail-closed.
    const step = buildOffRailReviewStep({ ok: true, verdict: 'pass', llmFailed: true });
    expect(step.ok).toBe(false);
    expect(step.verdict).not.toBe('pass');
    expect(step.verdict).toBe('unavailable');
  });

  it("keeps a block verdict from a degraded review", () => {
    const step = buildOffRailReviewStep({
      verdict: 'block',
      reviewerUnavailable: true,
      findings: [{ severity: 'block', category: 'enforcement_modification' }],
    });
    expect(step.verdict).toBe('block');
    expect(step.categories).toContain('enforcement_modification');
  });

  it('normalizes an unrecognized cause to call_failed', () => {
    expect(buildOffRailReviewStep({ llmFailed: true, cause: 'weird' }).cause).toBe('call_failed');
    expect(buildOffRailReviewStep({ llmFailed: true }).cause).toBe('call_failed');
  });

  it("carries the recognized cause 'malformed_response' through to the shipStep", () => {
    // backlog.fix.review-malformed-response-indistinguishable. The sibling of
    // the normalization test above: the cause vocabulary widened by one value,
    // and this is the half that must SURVIVE while 'weird' above still does not.
    // Together they pin an allowlist rather than blanket passthrough.
    const step = buildOffRailReviewStep({ llmFailed: true, cause: 'malformed_response' });
    expect(step.cause).toBe('malformed_response');
  });

  it('does not throw on an empty or missing result', () => {
    expect(() => buildOffRailReviewStep()).not.toThrow();
    expect(() => buildOffRailReviewStep({})).not.toThrow();
  });
});

describe('buildOffRailReviewStep — the downgrade record reaches the payload', () => {
  // backlog.fix.review-verdict-downgrade-legibility. Before this, a policy-softened
  // block and a genuine warn were the same byte in the rks_guardrails_on response,
  // while the findings sitting beside them still read severity: 'block'.

  it('carries downgradedFrom and downgradeReason when the review recorded a downgrade', () => {
    const step = buildOffRailReviewStep({
      ok: true,
      verdict: 'warn',
      downgradedFrom: 'block',
      downgradeReason:
        "verdictMode 'warn' downgraded block to warn: block-severity finding categories " +
        '[ac_coverage] are not listed in policy blockCategories [security_issue]',
      findings: [{ severity: 'block', category: 'ac_coverage' }],
    });
    expect(step.verdict).toBe('warn');
    expect(step.downgradedFrom).toBe('block');
    expect(step.downgradeReason).toContain('ac_coverage');
    expect(step.downgradeReason).toContain('blockCategories');
  });

  it("carries the verdictMode 'skip' force-to-pass record", () => {
    const step = buildOffRailReviewStep({
      ok: true,
      verdict: 'pass',
      downgradedFrom: 'block',
      downgradeReason: "verdictMode 'skip' forced pass, overriding verdict 'block'",
    });
    expect(step.verdict).toBe('pass');
    expect(step.downgradedFrom).toBe('block');
    expect(step.downgradeReason).toContain('skip');
  });

  it('OMITS both keys when no downgrade occurred — absence is the signal', () => {
    for (const result of [
      { ok: true, verdict: 'pass', findings: [] },
      { ok: true, verdict: 'warn', downgradedFrom: null, downgradeReason: null, findings: [] },
      { ok: true, verdict: 'block', downgradedFrom: null, downgradeReason: null },
    ]) {
      const step = buildOffRailReviewStep(result);
      expect(Object.keys(step)).not.toContain('downgradedFrom');
      expect(Object.keys(step)).not.toContain('downgradeReason');
    }
  });

  it('adds NO downgrade keys to the skipped early return, whatever the input carries', () => {
    // The twin of the strict toEqual pin above, and of
    // tests/unit/review-findings-redaction.test.mjs. A skipped review has no
    // verdict, so it can have no downgrade either — an extra key here reddens
    // both pins, which is exactly what they are for.
    const step = buildOffRailReviewStep({
      skipped: true,
      reason: 'policy_disabled',
      downgradedFrom: 'block',
      downgradeReason: 'should not appear',
    });
    expect(step).toEqual({ step: 'review', skipped: true, reason: 'policy_disabled' });
  });

  it('adds no downgrade keys on the unavailable-reviewer path', () => {
    const step = buildOffRailReviewStep({
      ok: true,
      verdict: 'unavailable',
      reviewerUnavailable: true,
      llmFailed: true,
      cause: 'not_configured',
    });
    expect(step.verdict).toBe('unavailable');
    expect(step.ok).toBe(false);
    expect(step.cause).toBe('not_configured');
    expect(step.downgradedFrom).toBeUndefined();
    expect(step.downgradeReason).toBeUndefined();
  });

  it('a downgraded warn is still not a block, so the halt discriminator is unmoved', () => {
    // haltReason is 'review_block' when and only when the step verdict is
    // 'block'. Recording the downgrade must not change which side of that line
    // the step falls on.
    const downgraded = buildOffRailReviewStep({
      ok: true,
      verdict: 'warn',
      downgradedFrom: 'block',
      downgradeReason: 'softened',
    });
    expect(downgraded.verdict).not.toBe('block');
    const hardBlock = buildOffRailReviewStep({ ok: true, verdict: 'block', findings: [] });
    expect(hardBlock.verdict).toBe('block');
    expect(hardBlock.downgradedFrom).toBeUndefined();
  });
});

describe('buildScopeReconcileStep — enumerates every violation', () => {
  const allowed = ['packages/mcp-rks/src/server/guardrails-audit.mjs', 'tests/unit/*'];

  it('skips with no_scope when there is no scope (session opened without a problemId)', () => {
    for (const allowedFiles of [null, undefined, []]) {
      const step = buildScopeReconcileStep({ changedFiles: ['anything.mjs'], allowedFiles });
      expect(step).toEqual({ step: 'scope_reconcile', skipped: true, reason: 'no_scope' });
    }
    // It must NOT flag every changed file as a violation just because scope is absent.
    expect(buildScopeReconcileStep({ changedFiles: ['a', 'b'], allowedFiles: null }).violations)
      .toBeUndefined();
  });

  it('passes when every changed file is in scope', () => {
    const step = buildScopeReconcileStep({
      changedFiles: ['packages/mcp-rks/src/server/guardrails-audit.mjs', 'tests/unit/a.test.mjs'],
      allowedFiles: allowed,
    });
    expect(step.ok).toBe(true);
    expect(step.violations).toEqual([]);
    expect(step.inScopeCount).toBe(2);
  });

  it('enumerates EVERY violating path — not a count, not a sample', () => {
    const violating = ['src/rogue-one.mjs', 'docs/rogue-two.md', 'scripts/rogue-three.sh'];
    const step = buildScopeReconcileStep({
      changedFiles: ['tests/unit/ok.test.mjs', ...violating],
      allowedFiles: allowed,
    });
    expect(step.ok).toBe(false);
    expect(step.violations).toEqual(violating);
    expect(step.inScopeCount).toBe(1);
  });

  it('honours trailing-* prefix patterns', () => {
    const step = buildScopeReconcileStep({
      changedFiles: ['tests/unit/deep/nested.test.mjs', 'tests/integration/x.test.mjs'],
      allowedFiles: ['tests/unit/*'],
    });
    expect(step.violations).toEqual(['tests/integration/x.test.mjs']);
  });

  it('does not throw on empty or missing input', () => {
    expect(() => buildScopeReconcileStep()).not.toThrow();
    expect(buildScopeReconcileStep({ changedFiles: [], allowedFiles: allowed }).ok).toBe(true);
  });
});

describe('buildScopeReconcileStep — the unevaluated state says so instead of reporting clean', () => {
  const allowed = ['packages/mcp-rks/src/example.mjs'];

  it('OMITS ok entirely — absent, not false and not true — in both flavours', () => {
    // Load-bearing. resolveOffRailHalt reads `scopeStep?.ok === false`, so an
    // ok:false unevaluated step would fire the scope_violation halt under block
    // posture at both gates — including gate alpha on every empty-index ship —
    // shipping the deliberately-deferred halt-posture decision by accident.
    for (const reason of ['no_commit', 'manifest_unreadable']) {
      const step = buildScopeReconcileStep({ allowedFiles: allowed, unevaluated: { reason } });
      expect('ok' in step).toBe(false);
      expect(step.ok).toBeUndefined();
      expect(step.evaluated).toBe(false);
      expect(step.reason).toBe(reason);
    }
  });

  it('carries the underlying git cause on a manifest_unreadable step', () => {
    const step = buildScopeReconcileStep({
      allowedFiles: allowed,
      unevaluated: { reason: 'manifest_unreadable', error: 'git diff-tree exited 128' },
    });
    expect(step.error).toContain('128');
  });

  it('omits error on a no_commit step — there is no failure to describe', () => {
    const step = buildScopeReconcileStep({
      allowedFiles: allowed,
      unevaluated: { reason: 'no_commit' },
    });
    expect('error' in step).toBe(false);
  });

  it('is observably DIFFERENT from a genuinely clean commit, by field value', () => {
    // Not merely "has no violations" — a reader must be able to tell the two
    // apart without inferring from an absence.
    const clean = buildScopeReconcileStep({ changedFiles: [], allowedFiles: allowed });
    const unevaluated = buildScopeReconcileStep({
      allowedFiles: allowed,
      unevaluated: { reason: 'no_commit' },
    });
    expect(clean.ok).toBe(true);
    expect(clean.evaluated).toBeUndefined();
    expect(unevaluated.evaluated).toBe(false);
    expect(clean).not.toEqual(unevaluated);
  });

  it('is NOT inferred from an empty manifest — an observed empty commit is still clean', () => {
    // A commit that genuinely touched nothing takes the evaluated path. Unevaluated
    // is a state the caller declares, never one deduced from silence.
    const step = buildScopeReconcileStep({ changedFiles: [], allowedFiles: allowed });
    expect(step.ok).toBe(true);
    expect(step.violations).toEqual([]);
    expect('evaluated' in step).toBe(false);
  });

  it('keeps the EVALUATED shape at exactly four keys', () => {
    // tests/integration/off-rail-scoped-staging.test.mjs:300 is a strict key-set
    // pin. evaluated/reason/error exist ONLY in the unevaluated shape.
    const step = buildScopeReconcileStep({ changedFiles: ['x.mjs'], allowedFiles: allowed });
    expect(Object.keys(step).sort()).toEqual(['inScopeCount', 'ok', 'step', 'violations']);
  });

  it('still returns the no_scope skip shape when there is no scope at all', () => {
    const step = buildScopeReconcileStep({ allowedFiles: null, unevaluated: { reason: 'no_commit' } });
    expect(step).toEqual({ step: 'scope_reconcile', skipped: true, reason: 'no_scope' });
  });
});

describe('content-only admission (backlog.feat.content-only-remote.offrail-ship-admission)', () => {
  // ---------------------------------------------------------------- the reader
  // Real temp directories, plain fs — no subprocess (unit tier).
  const tmpDirs = [];
  const mkRoot = (projectJsonBody) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rks-content-only-'));
    tmpDirs.push(dir);
    if (projectJsonBody !== undefined) {
      fs.mkdirSync(path.join(dir, '.rks'), { recursive: true });
      fs.writeFileSync(path.join(dir, '.rks', 'project.json'), projectJsonBody);
    }
    return dir;
  };
  afterEach(() => {
    while (tmpDirs.length) {
      try { fs.rmSync(tmpDirs.pop(), { recursive: true, force: true }); } catch { /* best-effort */ }
    }
  });

  it('returns exactly { contentOnly, readError } with contentOnly true for vcs.contentOnly === true', () => {
    const root = mkRoot(JSON.stringify({ projectId: 'x', vcs: { contentOnly: true } }));
    let result;
    expect(() => { result = readContentOnlyFlag(root); }).not.toThrow();
    expect(Object.keys(result).sort()).toEqual(['contentOnly', 'readError']);
    expect(result.contentOnly).toBe(true);
    expect(result.readError).toBeNull();
  });

  it('returns contentOnly false with readError strictly null for absent / unflagged / false / string "true"', () => {
    const cases = {
      'no .rks/project.json (ENOENT)': mkRoot(undefined),
      'parseable, no vcs key': mkRoot(JSON.stringify({ projectId: 'x' })),
      'vcs.contentOnly false': mkRoot(JSON.stringify({ vcs: { contentOnly: false } })),
      'vcs.contentOnly is the STRING "true"': mkRoot(JSON.stringify({ vcs: { contentOnly: 'true' } })),
    };
    for (const [label, root] of Object.entries(cases)) {
      const result = readContentOnlyFlag(root);
      expect(Object.keys(result).sort(), label).toEqual(['contentOnly', 'readError']);
      expect(result.contentOnly, label).toBe(false);
      // Strictly null — not undefined, not ''.
      expect(result.readError === null, label).toBe(true);
    }
  });

  it('reports an unparseable project.json as a non-empty readError naming the file, without throwing', () => {
    const root = mkRoot('{ "vcs": { "contentOnly": true ');
    let result;
    expect(() => { result = readContentOnlyFlag(root); }).not.toThrow();
    expect(Object.keys(result).sort()).toEqual(['contentOnly', 'readError']);
    expect(result.contentOnly).toBe(false);
    expect(typeof result.readError).toBe('string');
    expect(result.readError.length).toBeGreaterThan(0);
    expect(result.readError).toContain('project.json');
  });

  it('never throws, even for a projectRoot it cannot use', () => {
    let result;
    expect(() => { result = readContentOnlyFlag(undefined); }).not.toThrow();
    expect(Object.keys(result).sort()).toEqual(['contentOnly', 'readError']);
    expect(result.contentOnly).toBe(false);
  });

  // --------------------------------------------------------------- the wiring
  // The value crosses TWO function bodies, so two scans, each delimited by
  // source structure — never by a fixed character or line count.
  const GUARDRAILS_ON = AUDIT_SRC.slice(AUDIT_SRC.indexOf('export async function guardrailsOn'));

  /** From the opening line to the first following line that is exactly `});`. */
  const argObject = (src, openerLine) => {
    const start = src.indexOf(openerLine);
    if (start === -1) return '';
    const lines = src.slice(start).split('\n');
    const close = lines.findIndex((l, i) => i > 0 && l.trim() === '});');
    return close === -1 ? '' : lines.slice(0, close + 1).join('\n');
  };

  /** From the declaration to the next column-0 top-level declaration. */
  const GATE_OPENER = 'async function runOffRailEnforcementGate({';
  const gateBody = (() => {
    const start = AUDIT_SRC.indexOf(GATE_OPENER);
    if (start === -1) return '';
    const bodyStart = AUDIT_SRC.indexOf('\n', start) + 1;
    const rest = AUDIT_SRC.slice(bodyStart);
    const next = rest.search(/^(?:function |async function |export function |export async function |const |export const )/m);
    return AUDIT_SRC.slice(start, next === -1 ? AUDIT_SRC.length : bodyStart + next);
  })();

  it('guardrailsOn reads the flag exactly once and passes it to staging and both gates', () => {
    expect(GUARDRAILS_ON.length).toBeGreaterThan(0);
    expect(GUARDRAILS_ON.match(/readContentOnlyFlag\(/g) || []).toHaveLength(1);

    const shipScopeArgs = argObject(GUARDRAILS_ON, 'buildShipScope({');
    expect(shipScopeArgs).not.toBe('');
    expect(shipScopeArgs).toMatch(/\bcontentOnly\b/);

    const alphaOpener = 'const gateAlpha = await runOffRailEnforcementGate({';
    const betaOpener = 'const gateBeta = await runOffRailEnforcementGate({';
    // The full-suite-gate wiring suite locates the gates by these exact lines.
    expect(AUDIT_SRC.split(alphaOpener).length - 1).toBe(1);
    expect(AUDIT_SRC.split(betaOpener).length - 1).toBe(1);

    const alphaArgs = argObject(GUARDRAILS_ON, alphaOpener);
    const betaArgs = argObject(GUARDRAILS_ON, betaOpener);
    expect(alphaArgs).toContain('gate: "gate_alpha"');
    expect(betaArgs).toContain('gate: "gate_beta"');
    expect(alphaArgs).toMatch(/\bcontentOnly\b/);
    expect(betaArgs).toMatch(/\bcontentOnly\b/);
  });

  it('runOffRailEnforcementGate destructures contentOnly and passes it to its only partition call', () => {
    expect(gateBody.length).toBeGreaterThan(0);
    // Positive control: the delimiter found the gate body, and stopped before
    // the next declaration.
    expect(gateBody).toContain('noteRel = null');
    expect(gateBody).not.toContain('export function resolveOffRailConfig');

    const params = gateBody.slice(0, gateBody.indexOf('}) {'));
    expect(params).toMatch(/\bcontentOnly\b/);

    expect(gateBody.match(/partitionCommitManifest\(/g) || []).toHaveLength(1);
    const call = gateBody.slice(gateBody.indexOf('partitionCommitManifest('));
    const callText = call.slice(0, call.indexOf(')') + 1);
    expect(callText).toMatch(/\bcontentOnly\b/);
  });
});

describe('excludeStagedDeletions', () => {
  // Raw stdout of `git diff --cached --no-renames --name-only --diff-filter=D -z`.
  const z = (...ps) => ps.map((p) => `${p}\0`).join('');

  it('retains a never-tracked path absent from the staged-deletion output', () => {
    // Not listed -> retained whatever the predicate says, so a never-tracked,
    // nonexistent path still reaches the plain add and fails loudly.
    for (const exists of [true, false]) {
      expect(excludeStagedDeletions(['never-tracked.mjs'], z('other.mjs'), () => exists)).toEqual(['never-tracked.mjs']);
      expect(excludeStagedDeletions(['never-tracked.mjs'], '', () => exists)).toEqual(['never-tracked.mjs']);
    }
  });

  it('drops every listed path that is absent from the worktree', () => {
    const out = excludeStagedDeletions(
      ['src/old.mjs', 'src/new.mjs', 'src/gone.mjs'],
      z('src/old.mjs', 'src/gone.mjs'),
      () => false,
    );
    expect(out).toEqual(['src/new.mjs']);
  });

  it('retains a staged-deletion path that exists in the worktree', () => {
    // A staged deletion re-created on disk: status lists `D  p` and `?? p`.
    // Dropping it would let the whole-index commit record a deletion and strand
    // the new file untracked.
    const out = excludeStagedDeletions(['p.mjs'], z('p.mjs'), (p) => p === 'p.mjs');
    expect(out).toEqual(['p.mjs']);
  });

  it('consults the worktree predicate only for listed paths', () => {
    const seen = [];
    excludeStagedDeletions(['a.mjs', 'b.mjs', 'c.mjs'], z('b.mjs', 'zz.mjs'), (p) => { seen.push(p); return false; });
    expect(seen).toEqual(['b.mjs']);
  });

  it('never returns a path that was not in its input', () => {
    const out = excludeStagedDeletions(['c.mjs', 'a.mjs', 'b.mjs'], z('x.mjs', 'y.mjs', 'b.mjs'), () => true);
    expect(out).toEqual(['c.mjs', 'a.mjs', 'b.mjs']);
    expect(excludeStagedDeletions([], z('x.mjs'), () => true)).toEqual([]);
  });
});

describe('wiring (full-source scans, no fixed windows)', () => {
  it('filters staged deletions out of the plain git add of the ship scope', () => {
    // backlog.fix.offrail-ship-staged-deletion-pathspec.
    const autoShip = AUDIT_SRC.slice(AUDIT_SRC.indexOf('skipAutoShip'));
    const diffCall = autoShip.match(
      /spawnSync\("git", \["diff", "--cached", "--no-renames", "--name-only", "--diff-filter=D", "-z"\], \{[\s\S]*?\}\)/,
    );
    expect(diffCall).not.toBeNull();
    expect(diffCall[0]).toMatch(/timeout: [\d_]+/);
    const afterDiff = autoShip.slice(diffCall.index);
    // A non-zero exit throws the stage_files error rather than proceeding.
    const diffVar = autoShip.slice(0, diffCall.index).match(/const (\w+) = $/);
    expect(diffVar).not.toBeNull();
    expect(afterDiff).toMatch(
      new RegExp(`if \\(${diffVar[1]}\\.status !== 0\\) \\{\\s*throw new Error\\(\`git add of the ship scope failed`),
    );
    // Helper call: untracked set, the diff stdout, an lstatSync-based predicate.
    expect(afterDiff).toMatch(
      /addableUntrackedPaths = excludeStagedDeletions\(\s*untrackedStagePaths,[\s\S]*?\.stdout[\s\S]*?,\s*\(p\) => \{[\s\S]*?fs\.lstatSync\(path\.resolve\(projectRoot, p\)\)[\s\S]*?\}\s*,?\s*\)/,
    );
    expect(afterDiff).not.toMatch(/fs\.existsSync\(path\.resolve\(projectRoot, p\)\)/);
    // The helper result, guarded by a non-empty check, is what the plain add receives.
    expect(afterDiff).toMatch(
      /if \(addableUntrackedPaths\.length > 0\) \{\s*const addUntracked = spawnSync\("git", \["add", "--", \.\.\.addableUntrackedPaths\]/,
    );
    expect(autoShip).not.toMatch(/spawnSync\("git", \["add", "--", \.\.\.untrackedStagePaths\]/);
  });

  // guardrailsAbort also calls removeScopeFile, and it appears earlier in the
  // file — so these assertions must be scoped to guardrailsOn.
  const GUARDRAILS_ON = AUDIT_SRC.slice(AUDIT_SRC.indexOf('export async function guardrailsOn'));

  it('snapshots the scope BEFORE removeScopeFile destroys it', () => {
    const snapshotIdx = GUARDRAILS_ON.indexOf('const scopeSnapshot = readActiveScope(');
    const removeIdx = GUARDRAILS_ON.indexOf('const scopeFileRemoved = removeScopeFile(');
    expect(snapshotIdx).toBeGreaterThan(-1);
    expect(removeIdx).toBeGreaterThan(snapshotIdx);
  });

  it('invokes the gate at exactly the two pre-integration sites', () => {
    expect(AUDIT_SRC).toMatch(/gate: "gate_alpha"/);
    expect(AUDIT_SRC).toMatch(/gate: "gate_beta"/);
  });

  it('reviews the session commits, never a bare branch name', () => {
    // The direct guard against review.mjs returning a false verdict 'pass' over
    // an empty diff: at the gates HEAD is a branch with no commits relative to
    // the working branch, so `staging...HEAD` would be empty.
    expect(AUDIT_SRC).toMatch(/targetBranch: activeSession\.headCommit/);
    expect(AUDIT_SRC).not.toMatch(/targetBranch: ['"]staging['"]/);
    expect(AUDIT_SRC).not.toMatch(/targetBranch: gitState\.branch/);
  });

  it('leaves review.mjs unmodified', () => {
    expect(REVIEW_SRC).toMatch(/export function getDiff\(projectRoot, targetBranch = 'staging'\)/);
    expect(REVIEW_SRC).toMatch(/targetBranch = 'staging'/);
  });

  it('stages an explicit pathspec when scoped, with no scopeless git add -A sweep left in guardrails-audit.mjs', () => {
    // REPLACES an earlier invariant that required the sweep to be argument-free
    // on every path. That assertion defended a source-text PROXY for "no silent
    // work loss", and its stated premise was wrong: it claimed the unstaged
    // remainder sat on an off-rail branch the later delete/merge steps destroy.
    // They do not — `git checkout` carries uncommitted changes across a switch
    // (and refuses rather than discards when it cannot), and `git branch -D` does
    // not touch the worktree at all.
    //
    // The guarantee now asserted directly, and behaviourally, in
    // tests/integration/off-rail-scoped-staging.test.mjs: an out-of-scope path is
    // never staged, never committed, and is STILL READABLE IN THE WORKTREE with
    // its content intact after the merge-and-delete. Files the session does not
    // own stay where they are instead of being swept into its commit — which is
    // what commit f8ff97b1 did.
    const autoShip = AUDIT_SRC.slice(AUDIT_SRC.indexOf('skipAutoShip'));

    // Scoped: real worktree paths, resolved through the matcher, as an explicit
    // `git add --` pathspec. Never a raw allowedFiles entry — a glob handed to
    // git as a literal pathspec stages nothing.
    // backlog.fix.ship-path-commits-tracked-files-under-ignored-dirs: the scope
    // is split by `git ls-files` into tracked paths (`git add -u`) and untracked
    // paths (plain `git add`); both halves are filtered from shipScope.stagePaths
    // and nothing else, and neither carries -f/--force.
    expect(autoShip).toMatch(/spawnSync\("git", \["ls-files", "-z", "--", \.\.\.shipScope\.stagePaths\]/);
    expect(autoShip).toMatch(/const trackedStagePaths = shipScope\.stagePaths\.filter\(/);
    expect(autoShip).toMatch(/const untrackedStagePaths = shipScope\.stagePaths\.filter\(/);
    expect(autoShip).toMatch(/spawnSync\("git", \["add", "-u", "--", \.\.\.trackedStagePaths\]/);
    // backlog.fix.offrail-ship-staged-deletion-pathspec: the plain add takes the
    // untracked set MINUS staged deletions absent from the worktree.
    expect(autoShip).toMatch(/spawnSync\("git", \["add", "--", \.\.\.addableUntrackedPaths\]/);
    expect(autoShip).not.toMatch(/\["add", "-f"|\["add", "--force"/);

    // Scopeless: NO sweep, anywhere (backlog.feat.offrail-scope-enforced-both-ends, AC3). A session
    // with no readable scope halts with no_scope and stages nothing, so the historical `git add -A`
    // fallback is gone — from the auto-ship slice AND the whole file, in both the execSync and the
    // spawnSync spellings.
    expect(autoShip.match(/execSync\("git add -A"/g) || []).toHaveLength(0);
    expect(AUDIT_SRC.match(/execSync\("git add -A"/g) || []).toHaveLength(0);
    expect(AUDIT_SRC.match(/\["add", "-A"/g) || []).toHaveLength(0);
    expect(AUDIT_SRC).not.toMatch(/git add (?:-A|--all)\b[^\n]*["'`],\s*\{/);

    const scopedIdx = autoShip.indexOf('if (shipScope.scoped) {');
    expect(scopedIdx).toBeGreaterThan(-1);
  });

  it('derives the ship scope from the snapshot, never a fresh read at staging time', () => {
    // removeScopeFile() has already deleted .rks/active-scope.json by the time
    // staging runs, so a second readActiveScope() there returns null and collapses
    // every scoped session into the sweep — a failure that is invisible, because
    // the ship still succeeds and still looks correct.
    const GUARDRAILS_ON = AUDIT_SRC.slice(AUDIT_SRC.indexOf('export async function guardrailsOn'));
    expect(GUARDRAILS_ON).toMatch(/buildShipScope\(\{[\s\S]*?allowedFiles: scopeSnapshot\?\.allowedFiles \?\? null/);
    // Exactly one real readActiveScope call inside guardrailsOn: the snapshot
    // taken before removeScopeFile. A second one anywhere below it would read a
    // file that no longer exists.
    expect(GUARDRAILS_ON.match(/readActiveScope\(projectRoot\)/g) || []).toHaveLength(1);
  });

  it('keeps commitAndEmbed after the first skipAutoShip token', () => {
    // tests/unit/guardrails-audit.spec.mjs:717 slices from indexOf("skipAutoShip")
    // to EOF and asserts commitAndEmbed is inside that slice.
    const skipIdx = AUDIT_SRC.indexOf('skipAutoShip');
    const commitIdx = AUDIT_SRC.indexOf('await commitAndEmbed(projectRoot, commitMessage)');
    expect(skipIdx).toBeGreaterThan(-1);
    expect(commitIdx).toBeGreaterThan(skipIdx);
  });

  it('leaves the skipAutoShip else-branch ungated by design', () => {
    // Exit :1830 is deliberately not gated — it is reached when the session
    // produced nothing, or when an internal caller passes skipAutoShip.
    const elseIdx = AUDIT_SRC.lastIndexOf('// No uncommitted changes, but check for unpushed commits');
    expect(elseIdx).toBeGreaterThan(-1);
    expect(AUDIT_SRC.slice(elseIdx)).not.toMatch(/runOffRailEnforcementGate\(/);
  });

  it('carries the enforcement fields on all three auto-ship telemetry emits', () => {
    for (const event of ['guardrails.direct_pushed', 'guardrails.auto_shipped']) {
      const blocks = AUDIT_SRC.split(`collector.emit("${event}"`).slice(1);
      expect(blocks.length).toBeGreaterThan(0);
      for (const block of blocks) {
        const emit = block.slice(0, block.indexOf('});'));
        expect(emit).toContain('reviewVerdict');
        expect(emit).toContain('scopeViolations');
      }
    }
  });

  it('documents the intentional asymmetry with the on-rail gate', () => {
    expect(AUDIT_SRC).toMatch(/asymmetric|asymmetry/i);
    expect(AUDIT_SRC).toMatch(/escape hatch/i);
  });
});
