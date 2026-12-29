// backlog.fix.story-ship-unreachable-from-fresh-session
// rks_story_ship invoked while the worktree is ALREADY on the working branch. The old short-circuit
// returned success with no phase write for every story, so an executed story whose code was already
// delivered never reached integrated. Drives the REAL runStoryShipTool and the REAL auto-phase
// evidence probes against temp repos (2-branch with a bare origin, 2-branch local-only, 3-branch).
import { describe, it, expect, vi, beforeEach, afterEach, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
// backlog.fix.ship-refuses-story-changed-since-arch (AC8): tests/setup.mjs stubs this with a shared mock
// collector, so the story_ship.failed event is read off its emit calls.
import { ensureTelemetryStorage } from '@routekit/telemetry';

const STORY_ID = 'backlog.feat.test';
const ARCHIVED_ID = 'backlog.z_implemented.feat.test';
const TRAILER = `Story: ${STORY_ID}`;
// backlog.fix.test-module-git-env-temp-home-sweep: the env is built from process.env at spawn time, so it
// carries the file's temp HOME.
const GIT_ENV = () => ({ ...process.env, GIT_AUTHOR_NAME: 'test', GIT_AUTHOR_EMAIL: 'test@test.com', GIT_COMMITTER_NAME: 'test', GIT_COMMITTER_EMAIL: 'test@test.com' });

// HOME (with XDG_CONFIG_HOME inside it, and GIT_CONFIG_GLOBAL unset) is a temp dir for every git spawn this
// file makes or causes; code under test inherits process.env. Set before any spawn, restored after the file
// (deleted when it was unset), and the temp dir removed.
let sweepSavedHome;
let sweepSavedEnv;
let sweepTempHome;
beforeAll(() => {
  sweepSavedHome = process.env.HOME;
  sweepSavedEnv = { XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL };
  sweepTempHome = fs.mkdtempSync(path.join(os.tmpdir(), 'rks-git-env-home-'));
  process.env.HOME = sweepTempHome;
  process.env.XDG_CONFIG_HOME = path.join(sweepTempHome, '.config');
  delete process.env.GIT_CONFIG_GLOBAL;
});
afterAll(() => {
  if (sweepSavedHome === undefined) delete process.env.HOME; else process.env.HOME = sweepSavedHome;
  for (const [key, value] of Object.entries(sweepSavedEnv || {})) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  if (sweepTempHome) fs.rmSync(sweepTempHome, { recursive: true, force: true });
});
const TWO_BRANCH = { working: 'staging', integration: 'staging', production: 'main' };
const THREE_BRANCH = { working: 'dev', integration: 'staging', production: 'main' };
let mockRoot;
let branchCfg = TWO_BRANCH;

const h = vi.hoisted(() => ({
  runReview: vi.fn(async () => ({ ok: true, verdict: 'pass', findings: [] })),
  assertNotOnProtectedBranch: vi.fn(),
}));

vi.mock('../../packages/mcp-rks/src/server/project.mjs', () => ({
  loadContext: vi.fn(async () => ({ record: { root: mockRoot, id: 'test-project' }, projectJson: { branches: branchCfg } })),
  getBranchConfig: vi.fn(() => branchCfg),
  getWorkflowConfig: vi.fn(() => ({ autoMergeIntegration: false })),
}));
vi.mock('../../packages/mcp-rks/src/server/branch-protection.mjs', () => ({ assertNotOnProtectedBranch: h.assertNotOnProtectedBranch }));
vi.mock('../../packages/mcp-rks/src/server/review.mjs', () => ({
  runReview: h.runReview,
  loadReviewPolicy: vi.fn(() => ({ enabled: true })),
  redactReview: vi.fn((r) => r),
}));

function git(cwd, args) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', timeout: 15_000, env: GIT_ENV() });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
  return r.stdout.trim();
}
function noteFile(dir, id = STORY_ID) {
  return path.join(dir, 'notes', `${id}.md`);
}
function phaseOf(dir, id = STORY_ID) {
  const p = noteFile(dir, id);
  if (!fs.existsSync(p)) return null;
  return fs.readFileSync(p, 'utf8').match(/^phase:\s*"?([^"\n]+)"?\s*$/m)?.[1] ?? null;
}

/**
 * Temp repo whose worktree ends on `branch` (or rks/test-branch when feature) with the story note
 * and an implementation commit whose message paragraphs are `messages` (so a trailer is its own line).
 */
function makeRepo({ phase = 'executed', messages = ['feat: unrelated work'], push = true, noOrigin = false, archived = false, branch = 'staging', feature = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rks-ship-onworking-'));
  const bare = fs.mkdtempSync(path.join(os.tmpdir(), 'rks-ship-onworking-origin-'));
  git(bare, ['init', '--bare', '-q', '-b', 'staging']);
  fs.mkdirSync(path.join(dir, 'notes'), { recursive: true });
  fs.mkdirSync(path.join(dir, '.rks'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'README.md'), '# test\n');
  git(dir, ['init', '-q', '-b', 'staging']);
  git(dir, ['config', 'user.email', 'test@test.com']);
  git(dir, ['config', 'user.name', 'test']);
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-q', '-m', 'init']);
  if (!noOrigin) {
    git(dir, ['remote', 'add', 'origin', bare]);
    git(dir, ['push', '-q', 'origin', 'staging']);
  }
  if (branch !== 'staging') git(dir, ['checkout', '-q', '-b', branch]);
  if (feature) git(dir, ['checkout', '-q', '-b', 'rks/test-branch']);
  const id = archived ? ARCHIVED_ID : STORY_ID;
  fs.writeFileSync(noteFile(dir, id), `---\nid: "${id}"\nphase: "${phase}"\n---\n\nbody\n`);
  fs.writeFileSync(path.join(dir, 'feature.txt'), 'feature\n');
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-q', ...messages.flatMap((m) => ['-m', m])]);
  if (!noOrigin && push && branch === 'staging' && !feature) git(dir, ['push', '-q', 'origin', 'staging']);
  return { dir, bare };
}

async function ship(problemId = STORY_ID) {
  const { runStoryShipTool } = await import('../../packages/mcp-rks/src/server/story-ship.mjs');
  return runStoryShipTool({ projectId: 'test-project', ...(problemId ? { problemId } : {}) });
}
const stepOf = (result, name) => result.steps.find((s) => s.step === name);

let fixture;
beforeEach(() => {
  vi.resetModules();
  branchCfg = TWO_BRANCH;
  h.runReview.mockClear();
  h.assertNotOnProtectedBranch.mockReset();
});
afterEach(() => {
  if (fixture) {
    fs.rmSync(fixture.dir, { recursive: true, force: true });
    fs.rmSync(fixture.bare, { recursive: true, force: true });
  }
  fixture = undefined;
});

describe('findStoryCommitEvidence', () => {
  it('prefers the trailer, rejects a longer sibling id, and throws on a git failure', async () => {
    fixture = makeRepo({ noOrigin: true, messages: ['feat: implement', TRAILER] });
    const { findStoryCommitEvidence } = await import('../../packages/mcp-rks/src/workflow/auto-phase.mjs');
    const sha = git(fixture.dir, ['rev-parse', 'HEAD']);
    expect(findStoryCommitEvidence(fixture.dir, STORY_ID, 'staging')).toEqual({ form: 'trailer', commit: sha, ref: 'staging', trailer: TRAILER });
    expect(findStoryCommitEvidence(fixture.dir, 'backlog.feat.other', 'staging')).toBeNull();
    expect(() => findStoryCommitEvidence(fixture.dir, STORY_ID, 'no-such-ref')).toThrow();
  });
  it('falls back to the exact legacy exec subject, and a sibling trailer is not evidence', async () => {
    fixture = makeRepo({ noOrigin: true, messages: [`feat(exec): ${STORY_ID}`] });
    const { findStoryCommitEvidence } = await import('../../packages/mcp-rks/src/workflow/auto-phase.mjs');
    const sha = git(fixture.dir, ['rev-parse', 'HEAD']);
    expect(findStoryCommitEvidence(fixture.dir, STORY_ID, 'staging')).toEqual({ form: 'legacy_exec_subject', commit: sha, ref: 'staging', subject: `feat(exec): ${STORY_ID}` });
    fs.writeFileSync(path.join(fixture.dir, 'sibling.txt'), 'x\n');
    git(fixture.dir, ['add', '-A']);
    git(fixture.dir, ['commit', '-q', '-m', 'feat: child', '-m', `Story: ${STORY_ID}.child`]);
    expect(findStoryCommitEvidence(fixture.dir, `${STORY_ID}.c`, 'staging')).toBeNull();
  });
});

describe('isRefAncestorOfHead and readFileAtRef', () => {
  it('compare a ref with HEAD and read committed files, throwing on a git failure', async () => {
    fixture = makeRepo({ noOrigin: true });
    const { isRefAncestorOfHead, readFileAtRef } = await import('../../packages/mcp-rks/src/workflow/auto-phase.mjs');
    expect(isRefAncestorOfHead(fixture.dir, 'staging')).toBe(true);
    git(fixture.dir, ['checkout', '-q', '-b', 'ahead']);
    git(fixture.dir, ['commit', '-q', '--allow-empty', '-m', 'ahead']);
    git(fixture.dir, ['checkout', '-q', 'staging']);
    expect(isRefAncestorOfHead(fixture.dir, 'ahead')).toBe(false);
    expect(() => isRefAncestorOfHead(fixture.dir, 'no-such-ref')).toThrow();
    expect(readFileAtRef(fixture.dir, 'staging', `notes/${STORY_ID}.md`)).toContain('phase: "executed"');
    expect(readFileAtRef(fixture.dir, 'staging', `notes/${ARCHIVED_ID}.md`)).toBeNull();
    expect(() => readFileAtRef(fixture.dir, 'no-such-ref', `notes/${STORY_ID}.md`)).toThrow();
  });
});

describe('two-branch, worktree on the working branch', () => {
  it('advances an executed story whose trailer commit is on origin/staging', async () => {
    fixture = makeRepo({ messages: ['feat: implement', TRAILER] });
    mockRoot = fixture.dir;
    const implSha = git(fixture.dir, ['rev-parse', 'HEAD']);
    const result = await ship();
    expect(result.idempotent).toBeUndefined();
    const check = stepOf(result, 'check');
    expect(check?.ok).toBe(true);
    expect(check.reason).toBe('already_on_working_branch');
    expect(check.evidence).toMatchObject({ form: 'trailer', ref: 'origin/staging', commit: implSha });
    expect(stepOf(result, 'review')?.skipped).toBe(true);
    expect(h.runReview).not.toHaveBeenCalled();
    expect(stepOf(result, 'local_merge')?.skipped).toBe(true);
    expect(stepOf(result, 'mark_implemented')?.ok).toBe(true);
    expect(fs.existsSync(noteFile(fixture.dir))).toBe(false);
    expect(phaseOf(fixture.dir, ARCHIVED_ID)).toBe('integrated');
    expect(git(fixture.bare, ['log', '--format=%s', 'staging'])).toContain(`chore: mark ${STORY_ID} as implemented`);
    expect(result.ok).toBe(true);
  });

  it('advances on the exact legacy exec subject when there is no trailer', async () => {
    fixture = makeRepo({ messages: [`feat(exec): ${STORY_ID}`] });
    mockRoot = fixture.dir;
    const result = await ship();
    expect(result.idempotent).toBeUndefined();
    expect(stepOf(result, 'check')?.evidence?.form).toBe('legacy_exec_subject');
    expect(phaseOf(fixture.dir, ARCHIVED_ID)).toBe('integrated');
  });

  it('refuses without a story commit and leaves phase and branch untouched', async () => {
    fixture = makeRepo();
    mockRoot = fixture.dir;
    const head = git(fixture.dir, ['rev-parse', 'HEAD']);
    const result = await ship();
    expect(result.ok).toBe(false);
    expect(result.idempotent).toBeUndefined();
    expect(result.failedStep).toBe('on_working_branch');
    expect(result.reason).toBe('no_story_commit_on_working_branch');
    expect(result.worktreeBranch).toBe('staging');
    expect(result.baseBranch).toBe('staging');
    expect(result.branchRestored).toBe(false);
    expect(phaseOf(fixture.dir)).toBe('executed');
    expect(fs.existsSync(noteFile(fixture.dir, ARCHIVED_ID))).toBe(false);
    expect(git(fixture.dir, ['rev-parse', 'HEAD'])).toBe(head);
  });

  it('refuses when only a longer sibling id carries the trailer', async () => {
    fixture = makeRepo({ messages: ['feat: child', `Story: ${STORY_ID}.child`] });
    mockRoot = fixture.dir;
    const result = await ship();
    expect(result.ok).toBe(false);
    expect(result.reason).toBe('no_story_commit_on_working_branch');
    expect(phaseOf(fixture.dir)).toBe('executed');
  });

  it('refuses a story that is not at phase executed even with a trailer commit', async () => {
    fixture = makeRepo({ phase: 'ready', messages: ['feat: implement', TRAILER] });
    mockRoot = fixture.dir;
    const head = git(fixture.dir, ['rev-parse', 'HEAD']);
    const result = await ship();
    expect(result.ok).toBe(false);
    expect(result.reason).toBe('phase_not_executed');
    expect(phaseOf(fixture.dir)).toBe('ready');
    expect(git(fixture.dir, ['rev-parse', 'HEAD'])).toBe(head);
  });

  it('reports an already-integrated story as idempotent and writes nothing', async () => {
    fixture = makeRepo({ phase: 'integrated' });
    mockRoot = fixture.dir;
    const head = git(fixture.dir, ['rev-parse', 'HEAD']);
    const before = fs.readFileSync(noteFile(fixture.dir), 'utf8');
    const result = await ship();
    expect(result.ok).toBe(true);
    expect(result.idempotent).toBe(true);
    expect(stepOf(result, 'check')).toMatchObject({ skipped: true, observed: 'integrated' });
    expect(git(fixture.dir, ['rev-parse', 'HEAD'])).toBe(head);
    expect(fs.readFileSync(noteFile(fixture.dir), 'utf8')).toBe(before);
  });

  it('reports an archived story as idempotent', async () => {
    fixture = makeRepo({ archived: true, phase: 'integrated' });
    mockRoot = fixture.dir;
    const result = await ship();
    expect(result.ok).toBe(true);
    expect(result.idempotent).toBe(true);
    expect(stepOf(result, 'check')?.observed).toBe('archived');
  });

  it('refuses when local staging is behind origin/staging, and writes nothing', async () => {
    fixture = makeRepo();
    mockRoot = fixture.dir;
    git(fixture.dir, ['commit', '-q', '--allow-empty', '-m', 'feat: implement', '-m', TRAILER]);
    git(fixture.dir, ['push', '-q', 'origin', 'staging']);
    const originHead = git(fixture.bare, ['rev-parse', 'staging']);
    git(fixture.dir, ['reset', '-q', '--hard', 'HEAD~1']);
    const head = git(fixture.dir, ['rev-parse', 'HEAD']);
    const result = await ship();
    expect(result.ok).toBe(false);
    expect(result.idempotent).toBeUndefined();
    expect(result.failedStep).toBe('on_working_branch');
    expect(result.reason).toBe('working_branch_behind_delivered_ref');
    expect(result.hint).toContain('Fast-forward staging to origin/staging');
    expect(phaseOf(fixture.dir)).toBe('executed');
    expect(fs.existsSync(noteFile(fixture.dir, ARCHIVED_ID))).toBe(false);
    expect(git(fixture.dir, ['rev-parse', 'HEAD'])).toBe(head);
    expect(git(fixture.bare, ['rev-parse', 'staging'])).toBe(originHead);
  });

  it('refuses an archive that exists only in this clone, never reporting it as idempotent', async () => {
    fixture = makeRepo({ messages: ['feat: implement', TRAILER] });
    mockRoot = fixture.dir;
    fs.writeFileSync(noteFile(fixture.dir, ARCHIVED_ID), `---\nid: "${ARCHIVED_ID}"\nphase: "integrated"\n---\n\nbody\n`);
    fs.rmSync(noteFile(fixture.dir));
    git(fixture.dir, ['add', '-A']);
    git(fixture.dir, ['commit', '-q', '-m', `chore: mark ${STORY_ID} as implemented`]);
    const head = git(fixture.dir, ['rev-parse', 'HEAD']);
    const result = await ship();
    expect(result.ok).toBe(false);
    expect(result.idempotent).toBeUndefined();
    expect(result.failedStep).toBe('on_working_branch');
    expect(result.reason).toBe('integration_not_on_delivered_ref');
    expect(git(fixture.dir, ['rev-parse', 'HEAD'])).toBe(head);
    expect(git(fixture.bare, ['log', '--format=%s', 'staging'])).not.toContain(`chore: mark ${STORY_ID} as implemented`);
  });

  it('refuses with no problemId', async () => {
    fixture = makeRepo({ messages: ['feat: implement', TRAILER] });
    mockRoot = fixture.dir;
    const result = await ship(null);
    expect(result.ok).toBe(false);
    expect(result.idempotent).toBeUndefined();
    expect(result.reason).toBe('no_story_id');
  });
});

// backlog.fix.story-ship-resume-after-push-working-failure
// A ship whose local_merge and delete_branch succeeded and whose push_working failed leaves the
// worktree on staging, strictly ahead of origin/staging, with the story still executed and its
// story commit only on local staging. A retry resumes from push_working.
describe('resume after a failed push_working', () => {
  const originSha = (f) => git(f.bare, ['rev-parse', 'staging']);
  const localSha = (f) => git(f.dir, ['rev-parse', 'staging']);
  const archived = (f) => fs.existsSync(noteFile(f.dir, ARCHIVED_ID));
  function rejectPushes(bare, on) {
    const hook = path.join(bare, 'hooks', 'pre-receive');
    if (on) {
      fs.mkdirSync(path.dirname(hook), { recursive: true });
      fs.writeFileSync(hook, '#!/bin/sh\necho "remote rejected: Internal Server Error" >&2\nexit 1\n', { mode: 0o755 });
    } else {
      fs.rmSync(hook, { force: true });
    }
  }

  it('pushes a stranded local story commit to origin and records an observed push_working step', async () => {
    fixture = makeRepo({ messages: ['feat: implement', TRAILER], push: false });
    mockRoot = fixture.dir;
    const implSha = localSha(fixture);
    expect(originSha(fixture)).not.toBe(implSha);
    const result = await ship();
    const push = stepOf(result, 'push_working');
    expect(push?.ok).toBe(true);
    expect(push.branch).toBe('staging');
    expect(git(fixture.bare, ['merge-base', '--is-ancestor', implSha, 'staging'])).toBe('');
    expect(originSha(fixture)).toBe(localSha(fixture));
  });

  it('completes mark_implemented, push_bookkeeping and cycle_complete after the resumed push, non-idempotent', async () => {
    fixture = makeRepo({ messages: ['feat: implement', TRAILER], push: false });
    mockRoot = fixture.dir;
    const result = await ship();
    expect(stepOf(result, 'mark_implemented')?.ok).toBe(true);
    expect(stepOf(result, 'push_bookkeeping')).toBeDefined();
    expect(stepOf(result, 'push_bookkeeping').ok).toBe(true);
    expect(stepOf(result, 'cycle_complete')?.ok).toBe(true);
    expect(result.ok).toBe(true);
    expect(result.idempotent).not.toBe(true);
    expect(fs.existsSync(noteFile(fixture.dir))).toBe(false);
    expect(phaseOf(fixture.dir, ARCHIVED_ID)).toBe('integrated');
    expect(git(fixture.bare, ['log', '--format=%s', 'staging'])).toContain(`chore: mark ${STORY_ID} as implemented`);
  });

  it('returns a push_working failure without marking implemented when the resumed push is rejected, and a later retry resumes', async () => {
    fixture = makeRepo({ messages: ['feat: implement', TRAILER], push: false });
    mockRoot = fixture.dir;
    const before = originSha(fixture);
    rejectPushes(fixture.bare, true);
    const failed = await ship();
    expect(failed.ok).toBe(false);
    expect(failed.failedStep).toBe('push_working');
    expect(failed.idempotent).toBeUndefined();
    expect(stepOf(failed, 'push_working')?.ok).toBe(false);
    expect(stepOf(failed, 'mark_implemented')).toBeUndefined();
    expect(phaseOf(fixture.dir)).toBe('executed');
    expect(archived(fixture)).toBe(false);
    expect(originSha(fixture)).toBe(before);

    rejectPushes(fixture.bare, false);
    vi.resetModules();
    const retried = await ship();
    expect(stepOf(retried, 'push_working')?.ok).toBe(true);
    expect(retried.ok).toBe(true);
    expect(retried.idempotent).not.toBe(true);
    expect(phaseOf(fixture.dir, ARCHIVED_ID)).toBe('integrated');
    expect(originSha(fixture)).toBe(localSha(fixture));
  });

  it('refuses and pushes nothing when local commits ahead of origin carry no story commit', async () => {
    fixture = makeRepo({ messages: ['feat: unrelated work'], push: false });
    mockRoot = fixture.dir;
    const before = originSha(fixture);
    const result = await ship();
    expect(result.ok).toBe(false);
    expect(result.reason).toBe('no_story_commit_on_working_branch');
    expect(stepOf(result, 'push_working')).toBeUndefined();
    expect(originSha(fixture)).toBe(before);
    expect(phaseOf(fixture.dir)).toBe('executed');
  });

  it('keeps the idempotent short-circuit with no push for an integrated story not ahead of origin', async () => {
    fixture = makeRepo({ phase: 'integrated' });
    mockRoot = fixture.dir;
    const before = originSha(fixture);
    expect(localSha(fixture)).toBe(before);
    const result = await ship();
    expect(result.ok).toBe(true);
    expect(result.idempotent).toBe(true);
    expect(stepOf(result, 'push_working')).toBeUndefined();
    expect(originSha(fixture)).toBe(before);
  });

  it('refuses and pushes nothing when local staging has diverged from origin/staging', async () => {
    fixture = makeRepo({ messages: ['feat: implement', TRAILER], push: false });
    mockRoot = fixture.dir;
    // Give origin a commit local staging lacks; the push also moves origin/staging locally.
    git(fixture.dir, ['checkout', '-q', '-b', 'other', 'origin/staging']);
    git(fixture.dir, ['commit', '-q', '--allow-empty', '-m', 'feat: remote only']);
    git(fixture.dir, ['push', '-q', 'origin', 'other:staging']);
    git(fixture.dir, ['checkout', '-q', 'staging']);
    git(fixture.dir, ['branch', '-q', '-D', 'other']);
    const before = originSha(fixture);
    expect(git(fixture.dir, ['rev-parse', 'origin/staging'])).toBe(before);
    const result = await ship();
    expect(result.ok).toBe(false);
    expect(result.idempotent).toBeUndefined();
    expect(result.reason).toBe('working_branch_behind_delivered_ref');
    expect(stepOf(result, 'push_working')).toBeUndefined();
    expect(originSha(fixture)).toBe(before);
    expect(phaseOf(fixture.dir)).toBe('executed');
  });

  it('refuses and pushes nothing when origin advanced from another clone and the tracking ref is stale', async () => {
    fixture = makeRepo({ messages: ['feat: implement', TRAILER], push: false });
    mockRoot = fixture.dir;
    const staleTracked = git(fixture.dir, ['rev-parse', 'origin/staging']);
    const other = fs.mkdtempSync(path.join(os.tmpdir(), 'rks-ship-onworking-clone-'));
    try {
      git(other, ['clone', '-q', '-b', 'staging', fixture.bare, '.']);
      git(other, ['commit', '-q', '--allow-empty', '-m', 'feat: from another clone']);
      git(other, ['push', '-q', 'origin', 'staging']);
    } finally {
      fs.rmSync(other, { recursive: true, force: true });
    }
    const before = originSha(fixture);
    expect(before).not.toBe(staleTracked);
    expect(git(fixture.dir, ['rev-parse', 'origin/staging'])).toBe(staleTracked);
    const result = await ship();
    expect(result.ok).toBe(false);
    expect(result.idempotent).toBeUndefined();
    expect(result.reason).toBe('delivered_ref_stale');
    expect(stepOf(result, 'push_working')).toBeUndefined();
    expect(originSha(fixture)).toBe(before);
    expect(phaseOf(fixture.dir)).toBe('executed');
    expect(archived(fixture)).toBe(false);
  });

  it('refuses and pushes nothing when local staging cannot be compared with origin/staging', async () => {
    fixture = makeRepo({ messages: ['feat: implement', TRAILER], push: false });
    mockRoot = fixture.dir;
    git(fixture.dir, ['update-ref', '-d', 'refs/remotes/origin/staging']);
    const before = originSha(fixture);
    const result = await ship();
    expect(result.ok).toBe(false);
    expect(result.idempotent).toBeUndefined();
    expect(result.reason).toBe('evidence_unreadable');
    expect(stepOf(result, 'push_working')).toBeUndefined();
    expect(originSha(fixture)).toBe(before);
    expect(phaseOf(fixture.dir)).toBe('executed');
  });

  it('refuses a resume whose own story note is uncommitted before pushing anything', async () => {
    fixture = makeRepo({ messages: ['feat: implement', TRAILER], push: false });
    mockRoot = fixture.dir;
    fs.appendFileSync(noteFile(fixture.dir), '\nuncommitted edit\n');
    const before = originSha(fixture);
    const result = await ship();
    expect(result.ok).toBe(false);
    expect(result.failedStep).toBe('story_note_uncommitted');
    expect(result.steps.some((s) => s.step === 'push_working')).toBe(false);
    expect(originSha(fixture)).toBe(before);
    expect(phaseOf(fixture.dir)).toBe('executed');
  });

  it('refuses, never falling back to local-only, when a configured origin fails ls-remote', async () => {
    fixture = makeRepo({ noOrigin: true, messages: ['feat: implement', TRAILER] });
    mockRoot = fixture.dir;
    git(fixture.dir, ['remote', 'add', 'origin', path.join(fixture.bare, 'does-not-exist')]);
    const result = await ship();
    expect(result.ok).toBe(false);
    expect(result.idempotent).toBeUndefined();
    expect(result.failedStep).toBe('origin_unreachable');
    expect(result.steps.some((s) => s.step === 'push_working')).toBe(false);
    expect(phaseOf(fixture.dir)).toBe('executed');
    expect(archived(fixture)).toBe(false);
  });

  it('keeps the local-only advance when a reachable origin has no working branch', async () => {
    fixture = makeRepo({ noOrigin: true, messages: ['feat: implement', TRAILER] });
    mockRoot = fixture.dir;
    git(fixture.dir, ['remote', 'add', 'origin', fixture.bare]);
    expect(git(fixture.dir, ['ls-remote', '--heads', 'origin', 'staging'])).toBe('');
    const result = await ship();
    expect(result.steps.some((s) => s.step === 'push_working')).toBe(false);
    expect(stepOf(result, 'check')?.evidence?.ref).toBe('staging');
    expect(result.ok).toBe(true);
    expect(result.idempotent).toBeUndefined();
    expect(phaseOf(fixture.dir, ARCHIVED_ID)).toBe('integrated');
  });

  it('story-ship.mjs spawns no git push of its own and resumes through pushWorkingBranch', () => {
    const src = fs.readFileSync(path.resolve('packages/mcp-rks/src/server/story-ship.mjs'), 'utf8');
    // Block comments only where they open a line: a string such as 'rks/*' must not start one.
    const code = src.replace(/^\s*\/\*[\s\S]*?\*\//gm, '').replace(/^\s*\/\/.*$/gm, '');
    expect(code).not.toMatch(/\[\s*['"]push['"]/);
    expect(code).not.toMatch(/['"]git push\b/);
    const callSites = code.match(/\bpushWorkingBranch\(\s*\{/g) || [];
    expect(callSites.length).toBeGreaterThanOrEqual(2);
  });
});

describe('advance and resume gating', () => {
  const originSha = (f) => git(f.bare, ['rev-parse', 'staging']);
  const localSha = (f) => git(f.dir, ['rev-parse', 'staging']);
  const archived = (f) => fs.existsSync(noteFile(f.dir, ARCHIVED_ID));
  const advanceOriginFromAnotherClone = (f) => {
    const other = fs.mkdtempSync(path.join(os.tmpdir(), 'rks-ship-onworking-clone-'));
    try {
      git(other, ['clone', '-q', '-b', 'staging', f.bare, '.']);
      git(other, ['commit', '-q', '--allow-empty', '-m', 'feat: from another clone']);
      git(other, ['push', '-q', 'origin', 'staging']);
    } finally {
      fs.rmSync(other, { recursive: true, force: true });
    }
  };
  const commitStranded = (f) => {
    fs.writeFileSync(path.join(f.dir, 'follow-up.txt'), 'follow-up\n');
    git(f.dir, ['add', '-A']);
    git(f.dir, ['commit', '-q', '-m', 'feat: follow-up', '-m', TRAILER]);
  };

  it('refuses an advance with delivered_ref_stale when the story commit is on a stale origin/staging, pushing nothing', async () => {
    fixture = makeRepo({ messages: ['feat: implement', TRAILER] });
    mockRoot = fixture.dir;
    const staleTracked = git(fixture.dir, ['rev-parse', 'origin/staging']);
    expect(staleTracked).toBe(localSha(fixture));
    advanceOriginFromAnotherClone(fixture);
    const before = originSha(fixture);
    expect(before).not.toBe(staleTracked);
    expect(git(fixture.dir, ['rev-parse', 'origin/staging'])).toBe(staleTracked);
    const head = git(fixture.dir, ['rev-parse', 'HEAD']);
    const result = await ship();
    expect(result.ok).toBe(false);
    expect(result.idempotent).toBeUndefined();
    expect(result.reason).toBe('delivered_ref_stale');
    for (const name of ['push_working', 'mark_implemented', 'push_bookkeeping']) {
      expect(result.steps.some((s) => s.step === name)).toBe(false);
    }
    expect(originSha(fixture)).toBe(before);
    expect(git(fixture.dir, ['rev-parse', 'HEAD'])).toBe(head);
    expect(phaseOf(fixture.dir)).toBe('executed');
    expect(archived(fixture)).toBe(false);
  });

  it('resumes and pushes a newer stranded story commit when an earlier story commit is already on origin/staging', async () => {
    fixture = makeRepo({ messages: ['feat: implement', TRAILER] });
    mockRoot = fixture.dir;
    const deliveredSha = originSha(fixture);
    commitStranded(fixture);
    const strandedSha = localSha(fixture);
    expect(strandedSha).not.toBe(deliveredSha);
    const result = await ship();
    const push = stepOf(result, 'push_working');
    expect(push?.ok).toBe(true);
    expect(push.branch).toBe('staging');
    expect(git(fixture.bare, ['merge-base', '--is-ancestor', strandedSha, 'staging'])).toBe('');
    expect(result.ok).toBe(true);
    expect(result.idempotent).not.toBe(true);
    expect(phaseOf(fixture.dir, ARCHIVED_ID)).toBe('integrated');
  });

  it('refuses a stranded-commit resume with delivered_ref_stale when origin advanced from another clone', async () => {
    fixture = makeRepo({ messages: ['feat: implement', TRAILER] });
    mockRoot = fixture.dir;
    commitStranded(fixture);
    advanceOriginFromAnotherClone(fixture);
    const before = originSha(fixture);
    const result = await ship();
    expect(result.ok).toBe(false);
    expect(result.reason).toBe('delivered_ref_stale');
    expect(stepOf(result, 'push_working')).toBeUndefined();
    expect(originSha(fixture)).toBe(before);
    expect(phaseOf(fixture.dir)).toBe('executed');
    expect(archived(fixture)).toBe(false);
  });

  it('refuses a stranded-commit resume whose own story note is uncommitted, pushing and marking nothing', async () => {
    fixture = makeRepo({ messages: ['feat: implement', TRAILER] });
    mockRoot = fixture.dir;
    commitStranded(fixture);
    fs.appendFileSync(noteFile(fixture.dir), '\nuncommitted edit\n');
    const before = originSha(fixture);
    const result = await ship();
    expect(result.ok).toBe(false);
    expect(result.failedStep).toBe('story_note_uncommitted');
    expect(result.steps.some((s) => s.step === 'push_working')).toBe(false);
    expect(result.steps.some((s) => s.step === 'mark_implemented')).toBe(false);
    expect(originSha(fixture)).toBe(before);
    expect(phaseOf(fixture.dir)).toBe('executed');
    expect(archived(fixture)).toBe(false);
  });

  it('runStoryShipTool evaluates findOwnStoryNoteUncommitted exactly once', () => {
    const src = fs.readFileSync(path.resolve('packages/mcp-rks/src/server/story-ship.mjs'), 'utf8');
    const start = src.indexOf('export async function runStoryShipTool');
    expect(start).toBeGreaterThan(-1);
    const body = src.slice(start).replace(/^\s*\/\*[\s\S]*?\*\//gm, '').replace(/^\s*\/\/.*$/gm, '');
    const calls = body.match(/\bfindOwnStoryNoteUncommitted\(/g) || [];
    expect(calls).toHaveLength(1);
  });
});

describe('local-only working branch (no origin)', () => {
  it('advances on a trailer commit on local staging, with no bookkeeping push', async () => {
    fixture = makeRepo({ noOrigin: true, messages: ['feat: implement', TRAILER] });
    mockRoot = fixture.dir;
    const result = await ship();
    expect(stepOf(result, 'check')?.evidence?.ref).toBe('staging');
    expect(phaseOf(fixture.dir, ARCHIVED_ID)).toBe('integrated');
    expect(result.steps.some((s) => s.step === 'push_bookkeeping')).toBe(false);
    expect(result.idempotent).toBeUndefined();
    expect(stepOf(result, 'cycle_complete')?.ok).toBe(true);
    expect(result.ok).toBe(true);
  });
});

describe('three-branch (working dev, integration staging)', () => {
  it('still refuses from the protected integration branch and names the working branch', async () => {
    branchCfg = THREE_BRANCH;
    h.assertNotOnProtectedBranch.mockImplementation(() => {
      throw new Error("BLOCKED: Cannot run story_ship from while on protected branch 'staging'.");
    });
    fixture = makeRepo({ noOrigin: true, messages: ['feat: implement', TRAILER] });
    mockRoot = fixture.dir;
    const result = await ship();
    expect(result.ok).toBe(false);
    expect(result.hint).toContain('not from a protected branch');
    expect(result.hint).toContain('check out dev');
    expect(phaseOf(fixture.dir)).toBe('executed');
  });

  it('advances from the working branch on a trailer commit on local dev', async () => {
    branchCfg = THREE_BRANCH;
    fixture = makeRepo({ noOrigin: true, branch: 'dev', messages: ['feat: implement', TRAILER] });
    mockRoot = fixture.dir;
    const result = await ship();
    expect(stepOf(result, 'check')?.evidence?.ref).toBe('dev');
    expect(phaseOf(fixture.dir, ARCHIVED_ID)).toBe('integrated');
    expect(result.idempotent).toBeUndefined();
    expect(stepOf(result, 'cycle_complete')?.ok).toBe(true);
    expect(result.ok).toBe(true);
  });
});

// backlog.fix.ship-refuses-story-changed-since-arch (AC8): runStoryShipTool re-checks the note against its
// ARCH approval after the own-note check and before any review, delivery, push or phase write, on the
// feature-branch path and on the on-working-branch advance and resume paths.
describe('runStoryShipTool ship-time ARCH approval check', () => {
  // An ARCH approval whose recorded arch_subject matches no digest of this note.
  const STALE_SUBJECT_NOTE = [
    '---',
    `id: "${STORY_ID}"`,
    `phase: "executed"`,
    `arch_verdict: "approved"`,
    `arch_subject: "${'0'.repeat(32)}"`,
    `arch_subject_version: "2"`,
    '---',
    '',
    'body',
    '',
  ].join('\n');
  const localSha = (f) => git(f.dir, ['rev-parse', 'staging']);
  const originSha = (f) => git(f.bare, ['rev-parse', 'staging']);

  /** Rewrite the committed note with the stale approval, as a new commit or by amending the last one. */
  function approveWithStaleSubject(f, { amend }) {
    fs.writeFileSync(noteFile(f.dir), STALE_SUBJECT_NOTE);
    git(f.dir, ['add', '-A']);
    git(f.dir, amend ? ['commit', '-q', '--amend', '--no-edit'] : ['commit', '-q', '-m', 'docs: stale approval']);
  }
  const expectRefused = (result) =>
    expect({ ok: result.ok, failedStep: result.failedStep, reason: result.reason, steps: result.steps })
      .toEqual({ ok: false, failedStep: 'story_changed_since_arch', reason: 'story_changed_since_arch', steps: [] });

  it('refuses a feature-branch ship whose approved subject no longer matches, before review or delivery', async () => {
    fixture = makeRepo({ feature: true, messages: ['feat: test feature'] });
    mockRoot = fixture.dir;
    approveWithStaleSubject(fixture, { amend: false });
    const stagingBefore = localSha(fixture);
    ensureTelemetryStorage(mockRoot).emit?.mockClear?.();

    const result = await ship();
    expectRefused(result);
    expect(result.failedClosed).toBe(false);
    expect(String(result.error)).toContain(STORY_ID);
    expect(h.runReview).not.toHaveBeenCalled();
    const failedEvents = (ensureTelemetryStorage(mockRoot).emit?.mock?.calls || [])
      .filter(([event, , payload]) => event === 'story_ship.failed' && payload?.failedStep === 'story_changed_since_arch');
    expect(failedEvents).toHaveLength(1);
    expect(failedEvents[0][2]).toMatchObject({
      storyId: STORY_ID,
      reason: 'story_changed_since_arch',
      failedClosed: false,
      worktreeBranch: 'rks/test-branch',
    });
    expect(localSha(fixture)).toBe(stagingBefore);
    expect(git(fixture.dir, ['branch', '--show-current'])).toBe('rks/test-branch');
    expect(fs.readFileSync(noteFile(fixture.dir), 'utf8')).toBe(STALE_SUBJECT_NOTE);
    expect(fs.existsSync(noteFile(fixture.dir, ARCHIVED_ID))).toBe(false);
  });

  it('refuses an on-working-branch advance whose approved subject no longer matches, writing no phase', async () => {
    fixture = makeRepo({ messages: ['feat: implement', TRAILER], push: false });
    mockRoot = fixture.dir;
    approveWithStaleSubject(fixture, { amend: true });
    git(fixture.dir, ['push', '-q', 'origin', 'staging']);
    const originBefore = originSha(fixture);
    ensureTelemetryStorage(mockRoot).emit?.mockClear?.();

    const result = await ship();
    expectRefused(result);
    expect(phaseOf(fixture.dir)).toBe('executed');
    expect(fs.existsSync(noteFile(fixture.dir, ARCHIVED_ID))).toBe(false);
    expect(originSha(fixture)).toBe(originBefore);
    const failedEvents = (ensureTelemetryStorage(mockRoot).emit?.mock?.calls || [])
      .filter(([event, , payload]) => event === 'story_ship.failed' && payload?.failedStep === 'story_changed_since_arch');
    expect(failedEvents).toHaveLength(1);
    expect(failedEvents[0][2]).toMatchObject({
      storyId: STORY_ID,
      reason: 'story_changed_since_arch',
      failedClosed: false,
      worktreeBranch: 'staging',
    });
  });

  it('refuses a resume whose approved subject no longer matches, before the resume push', async () => {
    fixture = makeRepo({ messages: ['feat: implement', TRAILER], push: false });
    mockRoot = fixture.dir;
    approveWithStaleSubject(fixture, { amend: true });
    const originBefore = originSha(fixture);
    expect(originBefore).not.toBe(localSha(fixture));

    const result = await ship();
    expectRefused(result);
    expect(originSha(fixture)).toBe(originBefore);
    expect(phaseOf(fixture.dir)).toBe('executed');
  });

  it('refuses, fail closed, a ship whose story note is missing', async () => {
    fixture = makeRepo({ feature: true, messages: ['feat: test feature'] });
    mockRoot = fixture.dir;
    git(fixture.dir, ['rm', '-q', `notes/${STORY_ID}.md`]);
    git(fixture.dir, ['commit', '-q', '-m', 'chore: drop the note']);

    const result = await ship();
    expectRefused(result);
    expect(result.failedClosed).toBe(true);
    expect(h.runReview).not.toHaveBeenCalled();
  });

  it('re-checks the archived counterpart when only it exists, refusing a stale approval', async () => {
    fixture = makeRepo({ feature: true, archived: true, messages: ['feat: test feature'] });
    mockRoot = fixture.dir;
    fs.writeFileSync(noteFile(fixture.dir, ARCHIVED_ID), STALE_SUBJECT_NOTE);
    git(fixture.dir, ['add', '-A']);
    git(fixture.dir, ['commit', '-q', '-m', 'docs: stale approval on the archived note']);
    const stagingBefore = localSha(fixture);

    const result = await ship();
    expectRefused(result);
    expect(result.failedClosed).toBe(false);
    expect(h.runReview).not.toHaveBeenCalled();
    expect(localSha(fixture)).toBe(stagingBefore);
    expect(fs.readFileSync(noteFile(fixture.dir, ARCHIVED_ID), 'utf8')).toBe(STALE_SUBJECT_NOTE);
  });

  it('passes an archived counterpart with no ARCH approval on to the existing handling', async () => {
    fixture = makeRepo({ feature: true, archived: true, messages: ['feat: test feature'] });
    mockRoot = fixture.dir;

    const result = await ship();
    expect(result.reason).not.toBe('story_changed_since_arch');
    expect(result.failedStep).not.toBe('story_changed_since_arch');
  });
});

describe('regression: normal ship from a feature branch is unchanged', () => {
  it('reviews, merges and archives exactly as before, with no check step', async () => {
    fixture = makeRepo({ feature: true, messages: ['feat: test feature'] });
    mockRoot = fixture.dir;
    const result = await ship();
    expect(stepOf(result, 'check')).toBeUndefined();
    expect(h.runReview).toHaveBeenCalledTimes(1);
    expect(stepOf(result, 'local_merge')?.ok).toBe(true);
    expect(result.idempotent).toBeUndefined();
    expect(result.ok).toBe(true);
    expect(phaseOf(fixture.dir, ARCHIVED_ID)).toBe('integrated');
  });
});
