/**
 * backlog.fix.guardrails-on-truncated-record-writer-choice, AC3 and AC4.
 *
 * Drives the REAL guardrailsOff then guardrailsOn over a real git repo with a bare origin
 * (the harness shape of tests/integration/off-rail-ship-enforcement-gate.test.mjs) into
 * guardrailsOn's suppressed-advance branch. Only the reviewer is replaced: runReview returns
 * a fixed review result, so gate beta's phaseAdvanceSuppression is produced by the real
 * resolvePhaseAdvanceSuppression and the record writer is chosen by the real guardrailsOn.
 * review.mjs is dynamically imported inside runOffRailEnforcementGate; vi.mock intercepts it.
 * The fixture story declares no testFiles, so gate beta runs no observed tests.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';

// Each case drives real git (branch, merge, push to a bare origin): several seconds.
vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

const h = vi.hoisted(() => ({ reviewResult: null }));

vi.mock('../../packages/mcp-rks/src/server/review.mjs', async (importOriginal) => ({
  ...(await importOriginal()),
  runReview: vi.fn(async () => h.reviewResult),
  redactReview: vi.fn((r) => r),
}));

import { guardrailsOff, guardrailsOn } from '../../packages/mcp-rks/src/server/guardrails-audit.mjs';
import { runReview } from '../../packages/mcp-rks/src/server/review.mjs';
import { approvedEditBlocks } from '../helpers/approved-edit-block.mjs';

const STORY_ID = 'backlog.fix.fixture';
// backlog.feat.guard-change-refused-before-build: the fixture target moved off packages/mcp-rks/, which is
// rks-owned in a child fixture (AC43, guard_change_in_child), to a path in neither guard list.
const IN_SCOPE = 'packages/app/src/example.mjs';
const UNCOVERED = 'AC1 the example value is exported';
const ADVISORY = 'enabled: true\noffRail: advisory\nverdictMode: warn\n';

function git(cwd, args) {
  return spawnSync('git', args, { cwd, encoding: 'utf8', timeout: 120_000 });
}

function makeRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rks-supp-e2e-'));
  const bare = fs.mkdtempSync(path.join(os.tmpdir(), 'rks-supp-e2e-origin-'));
  git(bare, ['init', '--bare', '-q']);
  fs.mkdirSync(path.join(dir, 'notes'), { recursive: true });
  fs.mkdirSync(path.join(dir, '.rks'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'packages', 'app', 'src'), { recursive: true });
  fs.mkdirSync(path.join(dir, '.routekit', 'hooks', 'write'), { recursive: true });
  fs.mkdirSync(path.join(dir, '.routekit', 'hooks', 'read'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.gitignore'), ['.rks/', '.routekit/hooks.bak/', ''].join('\n'));
  fs.writeFileSync(path.join(dir, '.routekit', 'hooks', 'write', 'w.mjs'), 'export default {};\n');
  fs.writeFileSync(path.join(dir, '.routekit', 'hooks', 'read', 'r.mjs'), 'export default {};\n');
  fs.writeFileSync(
    path.join(dir, '.routekit', 'hooks-manifest.json'),
    JSON.stringify({ hooks: [{ name: 'w', tier: 'write' }, { name: 'r', tier: 'read' }] }, null, 2),
  );
  fs.writeFileSync(path.join(dir, IN_SCOPE), 'export const v = 1;\n');
  fs.writeFileSync(
    path.join(dir, 'notes', STORY_ID + '.md'),
    // backlog.fix.offrail-fixture-approved-blocks-integration: the note approves exactly the v = 2 the session writes.
    ['---', 'id: "' + STORY_ID + '"', 'phase: "arch-approved"', 'targetFiles:', '  - path: "' + IN_SCOPE + '"', '    op: "edit"', '---', '', '## Problem', '',
      approvedEditBlocks([{ path: IN_SCOPE, base: 'export const v = 1;\n', written: 'export const v = 2;\n' }])].join('\n'),
  );
  git(dir, ['init', '-q']);
  // Repo-local identity: the auto-ship commit runs in a separate process with bare process.env.
  git(dir, ['config', 'user.email', 'test@test.com']);
  git(dir, ['config', 'user.name', 'test']);
  git(dir, ['checkout', '-q', '-b', 'staging']);
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-q', '-m', 'chore: baseline']);
  git(dir, ['remote', 'add', 'origin', bare]);
  git(dir, ['push', '-q', '-u', 'origin', 'staging']);
  return { dir, bare };
}

/** Gate beta: uncommitted in-scope work reaches the ship's staging step. */
async function runBetaSession(repo) {
  const off = await guardrailsOff(repo.dir, 'test', 'all', STORY_ID, 'test-project');
  expect(off.ok).toBe(true);
  fs.writeFileSync(path.join(repo.dir, '.rks', 'review-policy.yaml'), ADVISORY);
  fs.writeFileSync(path.join(repo.dir, IN_SCOPE), 'export const v = 2;\n');
  return guardrailsOn(repo.dir, {}, 'test-project');
}

describe('guardrailsOn suppressed-advance branch end to end', () => {
  let repo = null;
  beforeEach(() => { repo = makeRepo(); });
  afterEach(() => {
    vi.mocked(runReview).mockClear();
    h.reviewResult = null;
    if (repo) {
      fs.rmSync(repo.dir, { recursive: true, force: true });
      fs.rmSync(repo.bare, { recursive: true, force: true });
    }
    repo = null;
  });

  it('an uncovered criterion writes a suppressed review record and no truncated record', async () => {
    h.reviewResult = {
      verdict: 'pass',
      findings: [],
      acCoverage: { assessed: true, assessable: true, covered: [], notCovered: [UNCOVERED], uncertain: [] },
    };
    const res = await runBetaSession(repo);
    expect(res.shipError).toBeUndefined();
    expect(runReview).toHaveBeenCalled();
    expect(res.phaseAdvanceSuppressed?.reason).toMatch(/\bac_not_covered\b/);
    expect(res.suppressionReviewRecord).toMatchObject({ ok: true, status: 'suppressed_review' });
    expect('truncatedReviewRecord' in res).toBe(false);
    const file = path.join(repo.dir, res.suppressionReviewRecord.path);
    expect(fs.existsSync(file)).toBe(true);
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).notCovered).toEqual([UNCOVERED]);
  });

  it('a truncated review writes a truncated record and no suppressed review record', async () => {
    h.reviewResult = {
      verdict: 'pass',
      findings: [],
      acCoverage: { assessed: true, assessable: false, covered: [UNCOVERED], notCovered: [], uncertain: [] },
      diffTruncation: {
        truncated: true,
        unseenFiles: ['src/unseen.mjs'],
        partialFile: { file: IN_SCOPE, lastIncludedLine: 1 },
        originalChars: 300000,
        includedChars: 200000,
      },
    };
    const res = await runBetaSession(repo);
    expect(res.shipError).toBeUndefined();
    expect(runReview).toHaveBeenCalled();
    expect(res.phaseAdvanceSuppressed?.reason).toMatch(/^ac_coverage_truncated_diff/);
    expect(res.truncatedReviewRecord?.ok).toBe(true);
    expect('suppressionReviewRecord' in res).toBe(false);
    const raw = JSON.parse(fs.readFileSync(path.join(repo.dir, res.truncatedReviewRecord.path), 'utf8'));
    expect('status' in raw).toBe(false);
    expect(raw.unseenFiles).toEqual(['src/unseen.mjs']);
  });
});
