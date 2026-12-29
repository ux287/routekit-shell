/**
 * 3-branch auto-ship dispatch in guardrailsOn().
 *
 * When a project has branches.working !== branches.integration, the auto-ship
 * inside guardrailsOn() must do a local merge into the working branch and skip
 * push/PR/merge/cycle_complete. Promote and release are explicit, human-led
 * steps in 3-branch mode.
 *
 * (backlog.feat.guardrails-on-three-branch-aware)
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execSync } from 'node:child_process';

const runGitPRMock = vi.fn().mockResolvedValue({ ok: true, url: 'https://github.com/test/pr/1', number: 1 });
const runStagingMergeMock = vi.fn().mockResolvedValue({ ok: true });
const runCycleCompleteMock = vi.fn().mockResolvedValue({ ok: true, branch: 'staging' });

vi.mock('../../packages/mcp-rks/src/server/git-tools.mjs', () => ({
  runGitPR: runGitPRMock,
  runStagingMerge: runStagingMergeMock,
  runCycleComplete: runCycleCompleteMock,
}));

vi.mock('../../packages/mcp-rks/src/shared/commit-and-embed.mjs', () => ({
  commitAndEmbed: vi.fn().mockResolvedValue({ commitId: 'mockcommit123', ragEmbedWarning: null }),
}));

const { guardrailsOff, guardrailsOn } = await import('../../packages/mcp-rks/src/server/guardrails-audit.mjs');

const guardrailsSrc = fs.readFileSync(
  path.resolve('packages/mcp-rks/src/server/guardrails-audit.mjs'),
  'utf8'
);

function makeProject({ branches } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rks-3branch-test-'));

  const hooksDir = path.join(dir, '.routekit', 'hooks');
  fs.mkdirSync(hooksDir, { recursive: true });
  fs.writeFileSync(path.join(hooksDir, 'enforce-plan-scope.mjs'), '// hook');
  fs.writeFileSync(path.join(hooksDir, 'enforce-read-provenance.mjs'), '// hook');

  fs.writeFileSync(
    path.join(dir, '.routekit', 'hooks-manifest.json'),
    JSON.stringify({
      'enforce-plan-scope': { tier: 'write' },
      'enforce-read-provenance': { tier: 'read' },
    }, null, 2)
  );

  fs.mkdirSync(path.join(dir, '.rks'), { recursive: true });
  // Off-rail enforcement gate loads .rks/review-policy.yaml with this root;
  // disable review so the bare guardrailsOn calls never reach a live reviewer.
  fs.writeFileSync(
    path.join(dir, '.rks', 'review-policy.yaml'),
    '# Fixture: keep the off-rail enforcement gate from calling a live reviewer.\nenabled: false\n',
  );
  if (branches) {
    fs.writeFileSync(
      path.join(dir, '.rks', 'project.json'),
      JSON.stringify({ branches, frameworkProject: true }, null, 2)
    );
  }

  // Initialize git repo
  const gitEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: 'test',
    GIT_AUTHOR_EMAIL: 'test@test.com',
    GIT_COMMITTER_NAME: 'test',
    GIT_COMMITTER_EMAIL: 'test@test.com',
  };
  execSync('git init -b staging', { cwd: dir, stdio: 'ignore', env: gitEnv });
  execSync('git config user.email "test@test.com"', { cwd: dir, stdio: 'ignore', env: gitEnv });
  execSync('git config user.name "test"', { cwd: dir, stdio: 'ignore', env: gitEnv });
  fs.writeFileSync(path.join(dir, 'README.md'), '# test\n');
  execSync('git add -A && git commit -m "init"', { cwd: dir, stdio: 'ignore', env: gitEnv });

  // Write an arch-approved story note so the phase gate passes.
  const problemId = 'test-3branch-story';
  const notesDir = path.join(dir, 'notes');
  fs.mkdirSync(notesDir, { recursive: true });
  fs.writeFileSync(path.join(notesDir, `${problemId}.md`), [
    '---',
    `id: "${problemId}"`,
    'title: "3-branch test story"',
    'phase: "arch-approved"',
    'targetFiles:',
      // backlog.feat.guard-change-refused-before-build: AC4 refuses empty targetFiles. templates/ keeps
      // the default core-pattern check satisfied; work.txt is the file the session writes.
      '  - path: "templates/fixture.md"',
      '    op: "edit"',
      '  - path: "work.txt"',
      '    op: "create"',
    '---',
    '',
    // backlog.fix.offrail-ship-refuses-create-target-diverging-from-approved-block: work.txt is an
    // op create target, so the off-rail ship compares it with this approved block and halts on any
    // difference. The block equals the bytes makeChangeAndStage writes.
    '### work.txt',
    '',
    '`'.repeat(3),
    'off-rail change',
    '`'.repeat(3),
    '',
  ].join('\n'));
  // backlog.fix.offrail-ship-refuses-create-target-diverging-from-approved-block: the approved block is
  // read from the note as committed at the session's headCommit, so the note is committed here, before
  // guardrailsOff records that commit. The spawn carries a timeout and a temp HOME (HOME, USERPROFILE and
  // XDG_CONFIG_HOME inside this fixture's .git, under os.tmpdir()), applied after the gitEnv spread.
  const fixtureHome = path.join(dir, '.git', 'fixture-home');
  fs.mkdirSync(path.join(fixtureHome, '.config'), { recursive: true });
  execSync('git add notes && git commit -m "story note"', {
    cwd: dir,
    stdio: 'ignore',
    timeout: 15_000,
    env: { ...gitEnv, HOME: fixtureHome, USERPROFILE: fixtureHome, XDG_CONFIG_HOME: path.join(fixtureHome, '.config') },
  });

  // For 3-branch: create dev branch and check it out (working branch)
  if (branches && branches.working && branches.working !== branches.integration) {
    execSync(`git checkout -b ${branches.working}`, { cwd: dir, stdio: 'ignore', env: gitEnv });
  }

  return { dir, gitEnv, problemId };
}

function makeChangeAndStage(dir) {
  fs.writeFileSync(path.join(dir, 'work.txt'), 'off-rail change\n');
}

function cleanup(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best-effort */ }
}

describe('guardrailsOn 3-branch auto-ship', () => {
  let projectRoot;
  let gitEnv;

  beforeEach(() => {
    runGitPRMock.mockClear();
    runStagingMergeMock.mockClear();
    runCycleCompleteMock.mockClear();
  });

  afterEach(() => {
    if (projectRoot) cleanup(projectRoot);
    projectRoot = undefined;
  });

  it('skips push/PR/merge/cycle_complete and does local merge into working branch when working !== integration', async () => {
    let problemId;
    ({ dir: projectRoot, gitEnv, problemId } = makeProject({
      branches: { working: 'dev', integration: 'staging', production: 'main' },
    }));

    await guardrailsOff(projectRoot, 'test-3branch', 'all', problemId);
    makeChangeAndStage(projectRoot);

    const result = await guardrailsOn(projectRoot);

    expect(result.autoShipped).toBe(true);
    expect(result.localOnly).toBe(true);
    expect(result.shipSteps).toBeDefined();

    const stepNames = result.shipSteps.map(s => s.step);
    expect(stepNames).toContain('local_merge');

    const localMergeStep = result.shipSteps.find(s => s.step === 'local_merge');
    expect(localMergeStep.ok).toBe(true);
    expect(localMergeStep.from).toMatch(/^off-rail\//);
    expect(localMergeStep.to).toBe('dev');

    const skippedSteps = result.shipSteps.filter(s => s.skipped === true);
    const skippedNames = skippedSteps.map(s => s.step);
    expect(skippedNames).toContain('working_pr');
    expect(skippedNames).toContain('working_merge');
    expect(skippedNames).toContain('cycle_complete');
    // Scoped to the three local-only skips. The off-rail enforcement gate also
    // appends a skipped `review` step (reason policy_disabled in this fixture),
    // which is a different concern and carries its own reason.
    for (const s of skippedSteps) {
      if (!['working_pr', 'working_merge', 'cycle_complete'].includes(s.step)) continue;
      expect(s.reason).toBe('three_branch_local_only');
    }

    // No PR/merge/cycle calls should have been issued
    expect(runGitPRMock).not.toHaveBeenCalled();
    expect(runStagingMergeMock).not.toHaveBeenCalled();
    expect(runCycleCompleteMock).not.toHaveBeenCalled();
  }, 30000);

  it('off-rail branch is deleted after local merge in 3-branch mode', async () => {
    let problemId;
    ({ dir: projectRoot, gitEnv, problemId } = makeProject({
      branches: { working: 'dev', integration: 'staging', production: 'main' },
    }));

    await guardrailsOff(projectRoot, 'test-3branch', 'all', problemId);
    makeChangeAndStage(projectRoot);

    const result = await guardrailsOn(projectRoot);
    expect(result.autoShipped).toBe(true);

    const offRailBranch = result.shipSteps.find(s => s.step === 'commit')?.branch;
    expect(offRailBranch).toMatch(/^off-rail\//);

    // The off-rail branch should be deleted after local merge
    const branches = execSync('git branch', { cwd: projectRoot, encoding: 'utf8', env: gitEnv });
    expect(branches).not.toContain(offRailBranch);
    expect(branches).toContain('dev');
  }, 30000);

  it('falls back to existing 2-branch dispatch when project.json has no branches field (regression preservation)', () => {
    // Static-analysis assertion: source still dispatches on isThreeBranch, but the
    // predicate and the delivery mechanics now come from the SHARED module rather than
    // being written out here. backlog.fix.ship-delivery-implemented-twice: this file and
    // story-ship.mjs each carried their own copy of both, and took OPPOSITE branches on
    // the same false predicate.
    // (Behavioral 2-branch coverage lives in tests/unit/guardrails-audit.spec.mjs.)

    // The predicate is imported, not recomputed. The inline form must be GONE — that
    // duplication is the defect this story removes.
    expect(guardrailsSrc).toMatch(/import\s*\{[^}]*\bisThreeBranchTopology\b[^}]*\}\s*from\s*["']\.\/git\/branch-delivery\.mjs["']/);
    expect(guardrailsSrc).toMatch(/const\s+isThreeBranch\s*=\s*isThreeBranchTopology\s*\(\s*branchConfig\s*\)/);
    expect(guardrailsSrc).not.toMatch(/const\s+isThreeBranch\s*=\s*branchConfig\.working\s*!==\s*branchConfig\.integration/);

    // Both arms delegate delivery to the shared implementation.
    expect(guardrailsSrc).toMatch(/if\s*\(\s*isThreeBranch\s*\)\s*\{[\s\S]*deliverFeatureBranch\s*\(/);
    expect(guardrailsSrc).toMatch(/}\s*else\s*\{[\s\S]*deliverFeatureBranch\s*\([\s\S]*push-staging/);

    // The 2-branch delivery MECHANICS no longer live inline in this file: the delete and
    // the push are the shared module's, and the rail only MAPS their records into its own
    // step names.
    //
    // Deliberately NOT asserted as file-wide absence of `branch -D` or `push origin` —
    // that over-reaches. This file legitimately retains both elsewhere: a helper push, a
    // recovery-path force-delete, and the unpushed-commits push that runs BEFORE the
    // delivery block. A file-wide negative would redden on code this story never touches.
    expect(guardrailsSrc).toMatch(/delivery\.steps\.find\(\(s\) => s\.kind === "delete_branch"\)/);
    expect(guardrailsSrc).toMatch(/delivery\.steps\.find\(\(s\) => s\.kind === "push_working"\)/);
  });

  it('source uses getBranchConfig from project.mjs to determine topology', () => {
    expect(guardrailsSrc).toMatch(/import\s*\{[^}]*\bgetBranchConfig\b[^}]*\}\s*from\s*['"]\.\/project\.mjs['"]/);
    expect(guardrailsSrc).toMatch(/const\s+branchConfig\s*=\s*getBranchConfig\s*\(/);
  });

  it('3-branch unpushed-commits path stays local instead of pushing to remote', () => {
    // When changes were committed during the session (no staged changes left
    // at guardrailsOn time but commits ahead of origin), 3-branch must NOT push.
    // Static-analysis assertion: the aheadCount block checks isThreeBranch and
    // short-circuits with localOnly:true before reaching the push call.
    //
    // The returned EXPRESSION is deliberately NOT pinned. This witness has now
    // broken twice on exactly that mistake: 8acaa672 fixed a stale regex here,
    // and b869adfb reddened it again by wrapping every exit in
    // finalizeShipOutcome(...) — a pure refactor with no behaviour change.
    // Assert that an early return EXISTS; never assert its text.
    //
    // The return witness is scoped to the isThreeBranch guard, NOT to the wider
    // aheadBlock. That wider window also contains the gate_alpha halt return, so
    // a bare /\breturn\b/ over it would keep passing even if this entire guard
    // were deleted — green while proving nothing.
    const idxAhead = guardrailsSrc.indexOf('if (aheadCount > 0)');
    expect(idxAhead).toBeGreaterThan(-1);
    const idxPush = guardrailsSrc.indexOf('git", ["push", "origin", gitState.branch]', idxAhead);
    expect(idxPush).toBeGreaterThan(-1);
    const aheadBlock = guardrailsSrc.slice(idxAhead, idxPush);
    expect(aheadBlock).toContain('isThreeBranch');
    expect(aheadBlock).toMatch(/localOnly\s*=\s*true/);

    const idxThree = guardrailsSrc.indexOf('if (isThreeBranch)', idxAhead);
    expect(idxThree).toBeGreaterThan(-1);
    // Load-bearing: if the guard were deleted, indexOf would run on to the later
    // isThreeBranch occurrence past the push and produce a reversed (empty)
    // slice, which would fail for the wrong reason. Fail loudly here instead.
    expect(idxThree).toBeLessThan(idxPush);
    const threeBranchGuard = guardrailsSrc.slice(idxThree, idxPush);
    expect(threeBranchGuard).toMatch(/localOnly\s*=\s*true/);
    expect(threeBranchGuard).toMatch(/\breturn\b/);
  });
});
