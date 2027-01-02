/**
 * The off-rail hook tells an agent to list stashes with rks_stash and action "list". This checks
 * that the server's gate admits that call for a Governor session while a real off-rail session is
 * open, and that listing changes nothing.
 */
import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { makeTempDir, initGitRepo, writeFile } from '../helpers/tmp.mjs';
import { guardrailsOff } from '../../packages/mcp-rks/src/server/guardrails-audit.mjs';
import { approvedEditBlocks } from '../helpers/approved-edit-block.mjs';
import { runGitStash } from '../../packages/mcp-rks/src/server/git/git-core.mjs';
import {
  setProjectRoot,
  createSession,
  endSession,
  checkAllowedTool,
} from '../../packages/mcp-rks/src/shared/governor-token.mjs';

const TEST_TIMEOUT = 120_000;
const STORY_ID = 'backlog.fix.fixture';
// backlog.feat.guard-change-refused-before-build: the fixture target moved off packages/mcp-rks/, which is
// rks-owned in a child fixture (AC43, guard_change_in_child), to a path in neither guard list.
const IN_SCOPE = 'packages/app/src/example.mjs';
const dirs = [];

afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function git(cwd, args) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', timeout: 15_000 });
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
  return r.stdout.trim();
}

/** A committed project with a hook tree and an ARCH-approved story. */
function makeProject() {
  const dir = fs.realpathSync(makeTempDir('offrail-stash-list'));
  dirs.push(dir);
  const put = (rel, body) => writeFile(path.join(dir, rel), body);
  put('.gitignore', '.rks/\n.routekit/hooks.bak/\n');
  put('.routekit/hooks/write/w.mjs', 'export default {};\n');
  put('.routekit/hooks/read/r.mjs', 'export default {};\n');
  put('.routekit/hooks/system/s.mjs', 'export default {};\n');
  put('.routekit/hooks-manifest.json', JSON.stringify({
    hooks: [{ name: 'w', tier: 'write' }, { name: 'r', tier: 'read' }, { name: 's', tier: 'system' }],
  }));
  put(IN_SCOPE, 'original\n');
  put(`notes/${STORY_ID}.md`, [
    '---', `id: "${STORY_ID}"`, 'phase: "arch-approved"', 'targetFiles:', `  - path: "${IN_SCOPE}"`, '    op: "edit"', '---', '', '## Problem', '',
    // backlog.fix.anchor-only-edit-story-reaches-build: IN_SCOPE exists, so the note approves a change to it.
    approvedEditBlocks([{ path: IN_SCOPE, base: 'original\n', written: 'unfinished work\n' }]),
  ].join('\n'));
  initGitRepo(dir, { branch: 'staging' });
  git(dir, ['config', 'user.email', 'fixture@example.com']);
  git(dir, ['config', 'user.name', 'Fixture']);
  git(dir, ['config', 'commit.gpgsign', 'false']);
  git(dir, ['config', 'core.hooksPath', '.git/hooks']);
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-q', '-m', 'baseline']);
  return dir;
}

const observe = (dir) => ({
  file: fs.readFileSync(path.join(dir, IN_SCOPE), 'utf8'),
  status: git(dir, ['status', '--porcelain']),
  stashes: git(dir, ['stash', 'list']),
});

describe('rks_stash action list during an off-rail session', () => {
  it('is admitted for the Governor session and leaves the worktree and stash list unchanged', async () => {
    const dir = makeProject();
    writeFile(path.join(dir, IN_SCOPE), 'earlier work\n');
    git(dir, ['stash', 'push', '-q', '-m', 'kept-entry']);

    setProjectRoot(dir);
    const { token } = createSession({ projectId: 'test-project', flowType: 'story', problemId: STORY_ID });
    try {
      const opened = await guardrailsOff(dir, 't', 'all', STORY_ID, 'test-project');
      expect(opened.ok).toBe(true);
      writeFile(path.join(dir, IN_SCOPE), 'unfinished work\n');

      const before = observe(dir);
      const args = { projectId: 'test-project', action: 'list' };
      expect(checkAllowedTool(token, 'rks_stash', args)).toBeNull();
      const res = await runGitStash({ projectRoot: dir, action: args.action });

      expect(res.ok).toBe(true);
      expect(res.action).toBe('list');
      expect(res.stashes).toHaveLength(1);
      expect(res.stashes[0]).toContain('kept-entry');
      expect(before.file).toBe('unfinished work\n');
      expect(observe(dir)).toEqual(before);
    } finally {
      endSession(token);
    }
  }, TEST_TIMEOUT);

  it('leaving the action out saves a stash instead of listing', async () => {
    const dir = makeProject();
    writeFile(path.join(dir, IN_SCOPE), 'unfinished work\n');
    const res = await runGitStash({ projectRoot: dir });
    expect(res.action).toBe('save');
    expect(observe(dir).file).toBe('original\n');
    expect(observe(dir).stashes.split('\n')).toHaveLength(1);
  }, TEST_TIMEOUT);
});
