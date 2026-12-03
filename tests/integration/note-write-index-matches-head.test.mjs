// backlog.fix.note-write-leaves-stale-index
//
// Real git in temp repos. A small sh pre-commit hook stands in for lint-staged and Prettier.
// HOME and git config are isolated, so no developer hook, signing or ignore setting applies.
// Every spawn carries a timeout. Nothing runs against the real repository.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

vi.mock('@routekit/rag/tools', () => ({
  runRagEmbed: vi.fn().mockResolvedValue({ ok: true, addedEmbeddings: 0, removedCount: 0 }),
}));

// The real helper runs. A test can make one call throw before or after it, or change its result.
const control = vi.hoisted(() => ({ throwNext: false, extra: {}, afterNext: null }));
vi.mock('../../packages/mcp-rks/src/shared/commit-and-embed-note.mjs', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    commitAndEmbedNote: async (args) => {
      if (control.throwNext) {
        control.throwNext = false;
        throw new Error('helper threw');
      }
      const res = { ...(await actual.commitAndEmbedNote(args)), ...control.extra };
      const after = control.afterNext;
      control.afterNext = null;
      return after ? after(res) : res;
    },
  };
});

import { commitAndEmbedNote } from '../../packages/mcp-rks/src/shared/commit-and-embed-note.mjs';
import { acceptInboxNote } from '../../packages/mcp-rks/src/shared/inbox-review.mjs';
import { createResearchAgent } from '../../packages/mcp-rks/src/agents/research.mjs';
import { findOwnStoryNoteUncommitted } from '../../packages/mcp-rks/src/server/story-ship.mjs';

const SPAWN_TIMEOUT_MS = 15_000;
const SUITE = { timeout: 60_000 };
const NOTE = 'notes/story.md';
const STORY = 'backlog.fix.sample';
const STORY_NOTE = `notes/${STORY}.md`;
const DONE_NOTE = 'notes/backlog.z_implemented.fix.sample.md';
const FRESH = 'backlog.fix.fresh';
const FRESH_NOTE = `notes/${FRESH}.md`;
const BRANCH = 'feature/note-index';
const savedPath = process.env.PATH;
const PROJECT_ID = 'note-index-fixture';
const MSG = 'docs(notes): edit story';
const ENV_KEYS = [
  'GIT_DEFAULT_REF_FORMAT', 'GIT_DEFAULT_HASH',
  'HOME', 'XDG_CONFIG_HOME', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM', 'GIT_INDEX_FILE', 'GIT_DIR', 'GIT_WORK_TREE',
  'ROUTEKIT_PROJECT_ROOT', 'ROUTEKIT_PROJECT_ID', 'RKS_PROJECT_ROOT', 'DENDRON_VAULT_PATH', 'ROUTEKIT_NOTES_DIR',
];
const saved = {};
let sandbox;
let root;
let seq = 0;
let realGit;

// Tests call the real git by its full path, so the stand-in on PATH affects only rks code.
function gitWith({ env = {}, input } = {}, cwd, ...args) {
  const r = spawnSync(realGit, args, { cwd, env: { ...process.env, ...env }, input, encoding: 'utf8', timeout: SPAWN_TIMEOUT_MS });
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr || r.stdout}`);
  return r.stdout;
}
const git = (cwd, ...args) => gitWith({}, cwd, ...args);
const statusOf = (cwd, ...rels) => git(cwd, 'status', '--porcelain', '--untracked-files=all', '--', ...rels).trimEnd();
const indexOf = (cwd, ...rels) => git(cwd, 'ls-files', '-s', '-z', '--', ...rels);
const indexWithout = (cwd, rel) => indexOf(cwd).split('\0').filter((l) => !l.endsWith(`\t${rel}`)).join('\0');
const headOf = (cwd) => git(cwd, 'rev-parse', 'HEAD').trim();
const headText = (cwd, rel) => git(cwd, 'show', `HEAD:${rel}`);
const stagedText = (cwd, rel) => git(cwd, 'show', `:${rel}`);
const write = (cwd, rel, text) => {
  fs.mkdirSync(path.dirname(path.join(cwd, rel)), { recursive: true });
  fs.writeFileSync(path.join(cwd, rel), text);
};
const read = (cwd, rel) => fs.readFileSync(path.join(cwd, rel), 'utf8');

function initRepo() {
  const dir = path.join(sandbox, `repo-${++seq}`);
  fs.mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q', '-b', BRANCH);
  git(dir, 'config', 'user.email', 'test@example.com');
  git(dir, 'config', 'user.name', 'Test');
  git(dir, 'config', 'commit.gpgsign', 'false');
  return dir;
}
// No commits. added.txt is staged user work.
function emptyRepo() {
  const dir = initRepo();
  fs.mkdirSync(path.join(dir, 'notes'));
  write(dir, 'added.txt', 'added\n');
  git(dir, 'add', 'added.txt');
  return dir;
}
const hasCommits = (dir) => spawnSync(realGit, ['rev-parse', '-q', '--verify', 'HEAD'], { cwd: dir, timeout: SPAWN_TIMEOUT_MS }).status === 0;
const breakBranch = (dir) => fs.writeFileSync(path.join(dir, '.git', 'refs', 'heads', ...BRANCH.split('/')), 'not a commit id\n');

function makeRepo() {
  const dir = initRepo();
  write(dir, '.gitignore', '.rks/\n');
  write(dir, NOTE, 'base\n');
  write(dir, STORY_NOTE, `---\nid: "${STORY}"\ntitle: "Sample"\ncreated: 1\nupdated: 2\nphase: "ready"\n---\n\n## Problem\n\nText.\n`);
  write(dir, 'partial.txt', 'one\n');
  write(dir, 'loose.txt', 'one\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'init');
  return dir;
}
// partial.txt: staged "two", on disk "three". loose.txt: unstaged only. added.txt: staged new file.
const USER_PATHS = ['partial.txt', 'loose.txt', 'added.txt'];
function seedUserWork(dir) {
  write(dir, 'partial.txt', 'two two\n');
  git(dir, 'add', 'partial.txt');
  write(dir, 'partial.txt', 'three three three\n');
  write(dir, 'loose.txt', 'changed on disk only\n');
  write(dir, 'added.txt', 'added\n');
  git(dir, 'add', 'added.txt');
  return userWork(dir);
}
const userWork = (dir) => ({ index: indexOf(dir, ...USER_PATHS), disk: USER_PATHS.map((p) => read(dir, p)) });

function installHook(dir, lines, hooksDir = path.join(dir, '.git', 'hooks'), name = 'pre-commit') {
  fs.mkdirSync(hooksDir, { recursive: true });
  const file = path.join(hooksDir, name);
  fs.writeFileSync(file, ['#!/bin/sh', 'set -e', ...lines, ''].join('\n'));
  fs.chmodSync(file, 0o755);
  return file;
}
const rewrite = (rel) => [`echo formatted >> '${rel}'`];
const rewriteAndAdd = (rel) => [...rewrite(rel), `git add -- '${rel}'`];
const FAIL = ['echo hook-refused >&2', 'exit 1'];
const backToHead = [`git show HEAD:${NOTE} > '${NOTE}'`, `git add -- '${NOTE}'`];
const installPostCommit = (dir, lines) => installHook(dir, lines, undefined, 'post-commit');
const removeHook = (dir) => fs.rmSync(path.join(dir, '.git', 'hooks', 'pre-commit'));
// Someone else's text, staged without touching the file on disk.
const OTHER = 'changed by someone else\n';
const otherBlob = "blob=$(printf 'changed by someone else\\n' | git hash-object -w --stdin)";
const sideIndex = (rel) => [
  otherBlob,
  'cp .git/index .git/side-index',
  `GIT_INDEX_FILE="$PWD/.git/side-index" git update-index --cacheinfo "100644,$blob,${rel}"`,
];
// For a failing pre-commit hook: git holds index.lock, so replace the index file itself.
const swapIndex = (rel) => [...sideIndex(rel), 'mv .git/side-index .git/index'];
// For a post-commit hook: git has released the lock, so stage normally in the project index.
const stageOther = (rel) => ['unset GIT_INDEX_FILE', otherBlob, `git update-index --cacheinfo "100644,$blob,${rel}"`];
const moveHead = ["new=$(git commit-tree 'HEAD^{tree}' -p HEAD -m unrelated)", 'git update-ref HEAD "$new"'];
const moveHeadChanging = (rel) => [
  ...sideIndex(rel),
  'tree=$(GIT_INDEX_FILE="$PWD/.git/side-index" git write-tree)',
  'new=$(git commit-tree "$tree" -p HEAD -m other)',
  'git update-ref HEAD "$new"',
];

// A stand-in git on PATH. Flag files make it refuse or hang on one kind of call; otherwise it
// runs the real git. Flags: once-<sub>, always-<sub>, slow-<sub>, cached, add-path.
const flagPath = (name) => path.join(sandbox, 'git-flags', name);
const flag = (name, text = '') => fs.writeFileSync(flagPath(name), text);
const raiseFlag = (name) => `: > '${flagPath(name)}'`;
const clearFlags = () => {
  for (const f of fs.readdirSync(path.join(sandbox, 'git-flags'))) fs.rmSync(flagPath(f));
};
const flagAll = (subs) => subs.forEach((s) => flag(`always-${s}`));
const raiseAll = (subs) => subs.map((s) => raiseFlag(`always-${s}`));
const HEAD_READS = ['rev-parse', 'rev-list', 'log', 'show', 'show-ref', 'for-each-ref', 'cat-file', 'symbolic-ref', 'status', 'diff-tree', 'ls-tree', 'diff', 'diff-index', 'merge-base', 'reflog'];
const COMMIT_READS = ['log', 'rev-list', 'show', 'cat-file', 'diff-tree'];
const INDEX_WRITES = ['update-index', 'reset', 'read-tree', 'restore', 'add'];
// Raise a flag while `git add` runs on one path, through a clean filter. The snapshot reads
// ls-files and HEAD only, so it does not run the filter.
function tripOnAdd(dir, rel, name) {
  write(dir, '.gitattributes', `${rel} filter=trip\n`);
  git(dir, 'config', 'filter.trip.clean', `${raiseFlag(name)} && cat`);
}
function writeStandIn() {
  fs.mkdirSync(path.join(sandbox, 'git-flags'));
  fs.mkdirSync(path.join(sandbox, 'git-bin'));
  const file = path.join(sandbox, 'git-bin', 'git');
  fs.writeFileSync(file, [
    '#!/bin/sh',
    `real='${realGit}'`,
    `flags='${path.join(sandbox, 'git-flags')}'`,
    "sub=''; skip=''; last=''; cached=''",
    'for a in "$@"; do',
    '  last=$a',
    '  if [ "$a" = "--cached" ]; then cached=1; fi',
    '  if [ -n "$sub" ]; then continue; fi',
    "  if [ -n \"$skip\" ]; then skip=''; continue; fi",
    '  case "$a" in',
    '    -c|-C) skip=1 ;;',
    '    -*) ;;',
    '    *) sub=$a ;;',
    '  esac',
    'done',
    'refuse() { echo "stand-in refused git $sub" >&2; exit 128; }',
    'if [ -f "$flags/once-$sub" ]; then rm -f "$flags/once-$sub"; refuse; fi',
    'if [ -f "$flags/always-$sub" ]; then refuse; fi',
    'if [ -n "$cached" ] && [ -f "$flags/cached" ]; then refuse; fi',
    'if [ "$sub" = add ] && [ -f "$flags/add-path" ] && [ "$last" = "$(cat "$flags/add-path")" ]; then refuse; fi',
    'if [ -f "$flags/slow-$sub" ]; then : > "$flags/slept"; exec sleep 30; fi',
    'exec "$real" "$@"',
    '',
  ].join('\n'));
  fs.chmodSync(file, 0o755);
}
const useStandIn = () => {
  process.env.PATH = `${path.join(sandbox, 'git-bin')}${path.delimiter}${savedPath}`;
};
function findRealGit() {
  const found = savedPath.split(path.delimiter).filter(Boolean).map((d) => path.resolve(d, 'git')).find((f) => {
    try {
      fs.accessSync(f, fs.constants.X_OK);
      return fs.statSync(f).isFile();
    } catch {
      return false;
    }
  });
  if (!found) throw new Error('git not found on PATH');
  return found;
}

async function callTool(name, args) {
  const { createServer } = await import('../../packages/mcp-rks/src/server.mjs');
  const server = createServer();
  const client = new Client({ name: 'note-index-test', version: '0.0.0' }, { capabilities: {} });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(st), client.connect(ct)]);
  try {
    const r = await client.callTool({ name, arguments: args });
    return JSON.parse(r?.content?.[0]?.text ?? '{}');
  } finally {
    await client.close();
  }
}
function bindServerTo(dir) {
  write(dir, '.rks/project.json', JSON.stringify({ id: PROJECT_ID, root: dir, kgFile: '.rks/kg.yaml', notes: { vaultPath: 'notes' } }));
  write(dir, '.rks/kg.yaml', '{}\n');
  process.env.ROUTEKIT_PROJECT_ROOT = dir;
  process.env.ROUTEKIT_PROJECT_ID = PROJECT_ID;
}
// A second index file outside the project, as a parent git process would leave in the environment.
function foreignIndex(dir) {
  const file = path.join(sandbox, `foreign-index-${++seq}`);
  fs.copyFileSync(path.join(dir, '.git', 'index'), file);
  return file;
}
function emptyIndex(dir) {
  const file = path.join(sandbox, `empty-index-${++seq}`);
  gitWith({ env: { GIT_INDEX_FILE: file } }, dir, 'read-tree', '--empty');
  return file;
}
const save = (extra = {}) => commitAndEmbedNote({ projectRoot: root, notePath: NOTE, commitMessage: MSG, ...extra });

// An inbox note on another local branch, and accept it under a new name.
const ACCEPTED = 'notes/ideas.accepted.md';
function seedInbox(dir) {
  git(dir, 'checkout', '-q', '-b', 'remote-notes');
  write(dir, 'notes/inbox.grok.idea.md', '---\nid: "inbox.grok.idea"\ntitle: "Idea"\n---\n\nText.\n');
  git(dir, 'add', '--', 'notes/inbox.grok.idea.md');
  git(dir, 'commit', '-q', '-m', 'inbox');
  git(dir, 'checkout', '-q', BRANCH);
}
const accept = (commitNote = commitAndEmbedNote, extra = {}) => acceptInboxNote({
  projectRoot: root, notesDir: path.join(root, 'notes'), branch: 'remote-notes',
  filename: 'inbox.grok.idea', targetFilename: 'ideas.accepted', workingBranch: BRANCH, commitNote, ...extra,
});

async function withInheritedIndex(file, fn) {
  process.env.GIT_INDEX_FILE = file;
  try {
    const out = await fn();
    expect(process.env.GIT_INDEX_FILE).toBe(file);
    return out;
  } finally {
    delete process.env.GIT_INDEX_FILE;
  }
}

beforeAll(() => {
  for (const k of ENV_KEYS) saved[k] = process.env[k];
  sandbox = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'note-index-')));
  fs.mkdirSync(path.join(sandbox, 'home'));
  fs.writeFileSync(path.join(sandbox, 'gitconfig'), '');
  realGit = findRealGit();
  writeStandIn();
  for (const k of ENV_KEYS) delete process.env[k];
  process.env.HOME = path.join(sandbox, 'home');
  process.env.XDG_CONFIG_HOME = path.join(sandbox, 'home');
  process.env.GIT_CONFIG_GLOBAL = path.join(sandbox, 'gitconfig');
  process.env.GIT_CONFIG_NOSYSTEM = '1';
  process.env.GIT_DEFAULT_REF_FORMAT = 'files';
  process.env.GIT_DEFAULT_HASH = 'sha1';
});
afterAll(() => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  fs.rmSync(sandbox, { recursive: true, force: true });
});
beforeEach(() => { root = makeRepo(); });
afterEach(() => {
  delete process.env.ROUTEKIT_PROJECT_ROOT;
  delete process.env.ROUTEKIT_PROJECT_ID;
  delete process.env.GIT_INDEX_FILE;
  process.env.PATH = savedPath;
  control.throwNext = false;
  control.extra = {};
  control.afterNext = null;
  clearFlags();
});

describe('plain git control', SUITE, () => {
  it('a path commit runs the hook on a temporary index and a re-added rewrite ends MM', () => {
    installHook(root, [`echo "$GIT_INDEX_FILE" > .git/seen-index`, ...rewriteAndAdd(NOTE)]);
    write(root, NOTE, 'written by tool\n');
    git(root, 'add', '--', NOTE);
    git(root, 'commit', '-q', '-m', 'm', '--', NOTE);
    expect(read(root, '.git/seen-index')).toMatch(/next-index-/);
    expect(headText(root, NOTE)).toBe('written by tool\nformatted\n');
    expect(stagedText(root, NOTE)).toBe('written by tool\n');
    expect(statusOf(root, NOTE)).toBe(`MM ${NOTE}`);
  });

  it('the same hook on a commit without paths uses the real index and ends clean', () => {
    installHook(root, [`echo "$GIT_INDEX_FILE" > .git/seen-index`, ...rewriteAndAdd(NOTE)]);
    write(root, NOTE, 'written by tool\n');
    git(root, 'add', '--', NOTE);
    git(root, 'commit', '-q', '-m', 'm');
    expect(read(root, '.git/seen-index')).not.toMatch(/next-index-/);
    expect(statusOf(root, NOTE)).toBe('');
  });

  it('an index entry swapped in by a failing pre-commit hook survives a path commit', () => {
    installHook(root, [...swapIndex(NOTE), ...FAIL]);
    write(root, NOTE, 'written by tool\n');
    git(root, 'add', '--', NOTE);
    expect(() => git(root, 'commit', '-q', '-m', 'm', '--', NOTE)).toThrow(/hook-refused/);
    expect(stagedText(root, NOTE)).toBe(OTHER);
    expect(read(root, NOTE)).toBe('written by tool\n');
  });

  it('an index entry staged by a post-commit hook survives a path commit', () => {
    installPostCommit(root, stageOther(NOTE));
    write(root, NOTE, 'written by tool\n');
    git(root, 'add', '--', NOTE);
    git(root, 'commit', '-q', '-m', 'm', '--', NOTE);
    expect(headText(root, NOTE)).toBe('written by tool\n');
    expect(stagedText(root, NOTE)).toBe(OTHER);
  });

  it('the stand-in git passes calls through and fails only what a flag names', () => {
    useStandIn();
    const run = (...args) => spawnSync('git', args, { cwd: root, encoding: 'utf8', timeout: SPAWN_TIMEOUT_MS });
    expect(run('rev-parse', 'HEAD').stdout.trim()).toBe(headOf(root));
    flag('once-rev-parse');
    expect(run('rev-parse', 'HEAD').status).toBe(128);
    expect(run('rev-parse', 'HEAD').status).toBe(0);
    flag('cached');
    expect(run('diff', '--cached', '--name-only').stderr).toContain('stand-in refused git diff');
    expect(run('diff', '--name-only').status).toBe(0);
    flag('add-path', NOTE);
    expect(run('add', '--', NOTE).status).toBe(128);
    expect(run('add', '--', STORY_NOTE).status).toBe(0);
  });

  it('with no commits yet a path commit works and leaves other staged files alone', () => {
    const dir = emptyRepo();
    write(dir, NOTE, 'first\n');
    git(dir, 'add', '--', NOTE);
    git(dir, 'commit', '-q', '-m', 'm', '--', NOTE);
    expect(git(dir, 'ls-tree', '-r', '--name-only', 'HEAD').trim()).toBe(NOTE);
    expect(statusOf(dir, NOTE, 'added.txt')).toBe('A  added.txt');
  });

  it('a broken branch looks different from a branch with no commits', () => {
    const read1 = (dir) => gitWith({ env: { LC_ALL: 'C' } }, dir, 'log', '-1');
    const empty = emptyRepo();
    expect(hasCommits(empty)).toBe(false);
    expect(() => read1(empty)).toThrow(/does not have any commits yet/);
    breakBranch(root);
    expect(hasCommits(root)).toBe(false);
    expect(() => read1(root)).toThrow(/appears to be broken/);
    write(root, NOTE, 'changed\n');
    git(root, 'add', '--', NOTE);
    expect(stagedText(root, NOTE)).toBe('changed\n');
  });

  it('a clean filter raises its flag during git add and not during ls-files', () => {
    tripOnAdd(root, NOTE, 'once-ls-files');
    write(root, NOTE, 'written by tool\n');
    git(root, 'ls-files', '-s', '--', NOTE);
    expect(fs.existsSync(flagPath('once-ls-files'))).toBe(false);
    git(root, 'add', '--', NOTE);
    expect(fs.existsSync(flagPath('once-ls-files'))).toBe(true);
    expect(stagedText(root, NOTE)).toBe('written by tool\n');
  });
});

// once-add is used up by the first `git add`. If it is still there, nothing was added.
describe('snapshot that cannot be read', SUITE, () => {
  const refused = { ok: false, writeOk: true, commitOk: false, commitError: expect.stringMatching(/./) };
  const seedStaged = () => {
    write(root, NOTE, 'staged by user\n');
    git(root, 'add', '--', NOTE);
    write(root, NOTE, 'written by tool\n');
    useStandIn();
    flag('once-add');
    return { index: indexOf(root), head: headOf(root) };
  };

  it('embed and skipEmbed paths: an unreadable index stops before any git add', async () => {
    const before = seedStaged();
    flag('always-ls-files');
    const embed = await save();
    const raw = await save({ skipEmbed: true });
    expect(embed).toMatchObject(refused);
    expect(raw).toMatchObject(refused);
    expect(embed).not.toHaveProperty('idempotent');
    expect(raw).not.toHaveProperty('idempotent');
    expect(fs.existsSync(flagPath('once-add'))).toBe(true);
    expect({ index: indexOf(root), head: headOf(root) }).toEqual(before);
    expect(read(root, NOTE)).toBe('written by tool\n');
  });

  it('an index read that hangs counts as unreadable', async () => {
    const before = seedStaged();
    flag('slow-ls-files');
    const res = await save();
    expect(fs.existsSync(flagPath('slept'))).toBe(true);
    expect(res).toMatchObject(refused);
    expect(fs.existsSync(flagPath('once-add'))).toBe(true);
    expect({ index: indexOf(root), head: headOf(root) }).toEqual(before);
  }, 120_000);

  it('an unreadable HEAD stops before any git add', async () => {
    const before = seedStaged();
    flagAll(['rev-parse', 'symbolic-ref', 'show-ref']);
    const res = await save();
    expect(res).toMatchObject(refused);
    expect(fs.existsSync(flagPath('once-add'))).toBe(true);
    expect({ index: indexOf(root), head: headOf(root) }).toEqual(before);
    expect(read(root, NOTE)).toBe('written by tool\n');
  });

  it('memory form: an unreadable index is an error and the text stays on disk', async () => {
    const memory = 'notes/memories.pref.md';
    const index = indexOf(root);
    useStandIn();
    flag('once-add');
    flag('always-ls-files');
    const res = await commitAndEmbedNote({ projectRoot: root, slug: 'pref', content: 'remember\n' });
    expect(res).toMatchObject({ ok: false, notePath: memory, error: expect.stringMatching(/./) });
    expect(fs.existsSync(flagPath('once-add'))).toBe(true);
    expect(indexOf(root)).toBe(index);
    expect(read(root, memory)).toContain('remember');
  });

  it('a broken branch is not taken as a branch with no commits', async () => {
    const { index } = seedStaged();
    breakBranch(root);
    const res = await save();
    expect(res).toMatchObject(refused);
    expect(fs.existsSync(flagPath('once-add'))).toBe(true);
    expect(indexOf(root)).toBe(index);
    expect(hasCommits(root)).toBe(false);
    expect(read(root, NOTE)).toBe('written by tool\n');
  });

  it('dendron_update_field and dendron_mark_implemented stop before any git add', async () => {
    bindServerTo(root);
    const index = indexOf(root);
    const head = headOf(root);
    useStandIn();
    flag('once-add');
    flag('always-ls-files');
    const updated = await callTool('dendron_update_field', { filename: STORY, field: 'title', value: 'Changed' });
    expect(read(root, STORY_NOTE)).toContain('Changed');
    const marked = await callTool('dendron_mark_implemented', { filename: STORY });
    expect(updated).toMatchObject(refused);
    expect(marked).toMatchObject(refused);
    expect(fs.existsSync(flagPath('once-add'))).toBe(true);
    expect(indexOf(root)).toBe(index);
    expect(indexOf(root, STORY_NOTE)).not.toBe('');
    expect(headOf(root)).toBe(head);
    expect(fs.existsSync(path.join(root, DONE_NOTE))).toBe(true);
  });
});

describe('repository with no commits', SUITE, () => {
  const MEMORY = 'notes/memories.pref.md';
  const saveIn = (dir, extra) => save({ projectRoot: dir, ...extra });

  it('embed, skipEmbed and memory forms each make a clean first commit', async () => {
    const a = emptyRepo();
    const b = emptyRepo();
    const c = emptyRepo();
    installHook(a, rewriteAndAdd(NOTE));
    installHook(b, rewriteAndAdd(NOTE));
    installHook(c, rewriteAndAdd(MEMORY));
    write(a, NOTE, 'first\n');
    write(b, NOTE, 'first\n');
    const embed = await saveIn(a);
    const raw = await saveIn(b, { skipEmbed: true });
    const memory = await commitAndEmbedNote({ projectRoot: c, slug: 'pref', content: 'remember\n' });
    const clean = { ok: true, noteClean: true, dirtyPaths: [] };
    expect(embed).toMatchObject({ ...clean, commitOk: true, commitId: headOf(a), committedPaths: [NOTE] });
    expect(raw).toMatchObject({ ...clean, commitOk: true, commitId: headOf(b), committedPaths: [NOTE] });
    expect(memory).toMatchObject({ ...clean, commitId: headOf(c) });
    expect(statusOf(a, NOTE, 'added.txt')).toBe('A  added.txt');
    expect(statusOf(b, NOTE, 'added.txt')).toBe('A  added.txt');
    expect(statusOf(c, MEMORY, 'added.txt')).toBe('A  added.txt');
    expect(headText(a, NOTE)).toBe('first\nformatted\n');
  });

  it('a failing hook is a normal failure, and a version already staged comes back', async () => {
    const dir = emptyRepo();
    installHook(dir, FAIL);
    write(dir, NOTE, 'first\n');
    const one = await saveIn(dir);
    expect(one).toMatchObject({ ok: false, commitOk: false, commitError: expect.stringMatching(/commit failed/) });
    expect(one).not.toHaveProperty('noteClean');
    expect(hasCommits(dir)).toBe(false);
    expect(statusOf(dir, NOTE)).toBe(`A  ${NOTE}`);
    expect(stagedText(dir, NOTE)).toBe(read(dir, NOTE));
    const entry = indexOf(dir, NOTE);
    write(dir, NOTE, 'second, longer\n');
    const two = await saveIn(dir);
    expect(two.commitOk).toBe(false);
    expect(hasCommits(dir)).toBe(false);
    expect(indexOf(dir, NOTE)).toBe(entry);
    expect(read(dir, NOTE)).toBe('second, longer\n');
    expect(stagedText(dir, 'added.txt')).toBe('added\n');
  });

  it('a first commit that landed is found after a failed read', async () => {
    const a = emptyRepo();
    const b = emptyRepo();
    useStandIn();
    installPostCommit(a, [raiseFlag('once-rev-parse')]);
    write(a, NOTE, 'first\n');
    const one = await saveIn(a);
    expect(fs.existsSync(flagPath('once-rev-parse'))).toBe(false);
    installPostCommit(b, [raiseFlag('once-diff-tree')]);
    write(b, NOTE, 'first\n');
    const two = await saveIn(b);
    expect(fs.existsSync(flagPath('once-diff-tree'))).toBe(false);
    const landed = { ok: true, commitOk: true, noteClean: true, committedPaths: [NOTE], ragEmbedWarning: expect.stringMatching(/./) };
    expect(one).toMatchObject({ ...landed, commitId: headOf(a) });
    expect(two).toMatchObject({ ...landed, commitId: headOf(b) });
  });
});

describe('note commit that succeeds', SUITE, () => {
  it('no hook: the note is clean and user work is untouched', async () => {
    const before = seedUserWork(root);
    write(root, NOTE, 'written by tool\n');
    const res = await commitAndEmbedNote({ projectRoot: root, notePath: NOTE, commitMessage: MSG });
    expect(res).toMatchObject({ ok: true, commitOk: true, noteClean: true, dirtyPaths: [] });
    expect(statusOf(root, NOTE)).toBe('');
    expect(userWork(root)).toEqual(before);
  });

  it('embed path: a hook that rewrites and re-adds ends clean and user work is untouched', async () => {
    const before = seedUserWork(root);
    installHook(root, rewriteAndAdd(NOTE));
    write(root, NOTE, 'written by tool\n');
    const res = await commitAndEmbedNote({ projectRoot: root, notePath: NOTE, commitMessage: MSG });
    expect(res).toMatchObject({ ok: true, commitOk: true, noteClean: true, dirtyPaths: [] });
    expect(statusOf(root, NOTE)).toBe('');
    expect(headText(root, NOTE)).toBe('written by tool\nformatted\n');
    expect(read(root, NOTE)).toBe('written by tool\nformatted\n');
    expect(stagedText(root, NOTE)).toBe('written by tool\nformatted\n');
    expect(res.committedPaths).toEqual([NOTE]);
    expect(userWork(root)).toEqual(before);
  });

  it('skipEmbed path: a hook that rewrites and re-adds ends clean and user work is untouched', async () => {
    const before = seedUserWork(root);
    installHook(root, rewriteAndAdd(NOTE));
    write(root, NOTE, 'written by tool\n');
    const res = await commitAndEmbedNote({ projectRoot: root, notePath: NOTE, commitMessage: MSG, skipEmbed: true });
    expect(res).toMatchObject({ ok: true, commitOk: true, noteClean: true, dirtyPaths: [] });
    expect(statusOf(root, NOTE)).toBe('');
    expect(headText(root, NOTE)).toBe('written by tool\nformatted\n');
    expect(userWork(root)).toEqual(before);
  });

  it('two writes in a row under the re-adding hook both end clean', async () => {
    installHook(root, rewriteAndAdd(NOTE));
    write(root, NOTE, 'first\n');
    await commitAndEmbedNote({ projectRoot: root, notePath: NOTE, commitMessage: MSG });
    expect(statusOf(root, NOTE)).toBe('');
    write(root, NOTE, 'second, longer\n');
    const res = await commitAndEmbedNote({ projectRoot: root, notePath: NOTE, commitMessage: MSG });
    expect(res.noteClean).toBe(true);
    expect(statusOf(root, NOTE)).toBe('');
  });

  it('a hook that rewrites without adding is reported not clean and its text is kept', async () => {
    const before = seedUserWork(root);
    installHook(root, rewrite(NOTE));
    write(root, NOTE, 'written by tool\n');
    const res = await commitAndEmbedNote({ projectRoot: root, notePath: NOTE, commitMessage: MSG });
    expect(res).toMatchObject({ commitOk: true, noteClean: false, dirtyPaths: [NOTE] });
    expect(headText(root, NOTE)).toBe('written by tool\n');
    expect(stagedText(root, NOTE)).toBe('written by tool\n');
    expect(read(root, NOTE)).toBe('written by tool\nformatted\n');
    expect(statusOf(root, NOTE)).toBe(` M ${NOTE}`);
    expect(userWork(root)).toEqual(before);
  });

  it('a hook that resets the note to HEAD and passes leaves the note clean', async () => {
    const before = seedUserWork(root);
    installHook(root, backToHead);
    write(root, NOTE, 'written by tool\n');
    await commitAndEmbedNote({ projectRoot: root, notePath: NOTE, commitMessage: MSG });
    expect(headText(root, NOTE)).toBe('base\n');
    expect(stagedText(root, NOTE)).toBe('base\n');
    expect(statusOf(root, NOTE)).toBe('');
    expect(userWork(root)).toEqual(before);
  });

  it('a note the user had already staged ends clean under the re-adding hook', async () => {
    write(root, NOTE, 'staged by user\n');
    git(root, 'add', '--', NOTE);
    installHook(root, rewriteAndAdd(NOTE));
    write(root, NOTE, 'written by tool, later\n');
    const res = await commitAndEmbedNote({ projectRoot: root, notePath: NOTE, commitMessage: MSG });
    expect(res).toMatchObject({ commitOk: true, noteClean: true });
    expect(headText(root, NOTE)).toBe('written by tool, later\nformatted\n');
    expect(statusOf(root, NOTE)).toBe('');
  });

  it('a hook found through core.hooksPath elsewhere runs and is left unchanged', async () => {
    const before = seedUserWork(root);
    const hooksDir = path.join(sandbox, `hooks-${++seq}`);
    const hook = installHook(root, rewriteAndAdd(NOTE), hooksDir);
    const hookText = fs.readFileSync(hook, 'utf8');
    git(root, 'config', 'core.hooksPath', hooksDir);
    write(root, NOTE, 'written by tool\n');
    const res = await commitAndEmbedNote({ projectRoot: root, notePath: NOTE, commitMessage: MSG });
    expect(res.noteClean).toBe(true);
    expect(headText(root, NOTE)).toBe('written by tool\nformatted\n');
    expect(statusOf(root, NOTE)).toBe('');
    expect(git(root, 'config', '--get', 'core.hooksPath').trim()).toBe(hooksDir);
    expect(fs.readFileSync(hook, 'utf8')).toBe(hookText);
    expect(userWork(root)).toEqual(before);
  });

  it('a linked worktree ends clean and the main worktree index is untouched', async () => {
    installHook(root, rewriteAndAdd(NOTE));
    const linked = path.join(sandbox, `linked-${++seq}`);
    git(root, 'worktree', 'add', '-q', '-b', 'feature/linked', linked);
    const mainUser = seedUserWork(root);
    const mainIndex = indexOf(root);
    const linkedUser = seedUserWork(linked);
    write(linked, NOTE, 'written in worktree\n');
    const res = await commitAndEmbedNote({ projectRoot: linked, notePath: NOTE, commitMessage: MSG });
    expect(res).toMatchObject({ commitOk: true, noteClean: true });
    expect(headText(linked, NOTE)).toBe('written in worktree\nformatted\n');
    expect(statusOf(linked, NOTE)).toBe('');
    expect(userWork(linked)).toEqual(linkedUser);
    expect(indexOf(root)).toBe(mainIndex);
    expect(userWork(root)).toEqual(mainUser);
  });

  it('a two-path rename ends clean under the re-adding hook', async () => {
    const before = seedUserWork(root);
    const renamed = 'notes/renamed.md';
    installHook(root, rewriteAndAdd(renamed));
    fs.renameSync(path.join(root, NOTE), path.join(root, renamed));
    git(root, 'add', '--', NOTE);
    const res = await commitAndEmbedNote({ projectRoot: root, notePath: renamed, commitMessage: MSG, extraStagePaths: [NOTE] });
    expect(res).toMatchObject({ commitOk: true, noteClean: true, dirtyPaths: [] });
    expect(headText(root, renamed)).toBe('base\nformatted\n');
    expect(statusOf(root, NOTE, renamed)).toBe('');
    expect(userWork(root)).toEqual(before);
  });

  it('the memory form ends clean under the re-adding hook', async () => {
    const before = seedUserWork(root);
    const memory = 'notes/memories.pref.md';
    installHook(root, rewriteAndAdd(memory));
    const res = await commitAndEmbedNote({ projectRoot: root, slug: 'pref', content: 'remember\n' });
    expect(res).toMatchObject({ ok: true, noteClean: true, dirtyPaths: [] });
    expect(headText(root, memory)).toMatch(/formatted\n$/);
    expect(statusOf(root, memory)).toBe('');
    expect(userWork(root)).toEqual(before);
  });
});

describe('note commit that fails', SUITE, () => {
  it('embed path: the index entry is as before and the new text is on disk', async () => {
    const before = seedUserWork(root);
    const entry = indexOf(root, NOTE);
    const head = headOf(root);
    installHook(root, FAIL);
    write(root, NOTE, 'written by tool\n');
    const res = await commitAndEmbedNote({ projectRoot: root, notePath: NOTE, commitMessage: MSG });
    expect(res).toMatchObject({ ok: false, writeOk: true, commitOk: false });
    expect(res.commitError).toMatch(/commit failed/);
    expect(res).not.toHaveProperty('noteClean');
    expect(headOf(root)).toBe(head);
    expect(indexOf(root, NOTE)).toBe(entry);
    expect(read(root, NOTE)).toBe('written by tool\n');
    expect(userWork(root)).toEqual(before);
  });

  it('skipEmbed path: a new note stays staged and matches the file', async () => {
    const before = seedUserWork(root);
    const fresh = 'notes/fresh.md';
    installHook(root, FAIL);
    write(root, fresh, 'new note\n');
    const res = await commitAndEmbedNote({ projectRoot: root, notePath: fresh, commitMessage: MSG, skipEmbed: true });
    expect(res).toMatchObject({ ok: false, commitOk: false });
    expect(statusOf(root, fresh)).toBe(`A  ${fresh}`);
    expect(stagedText(root, fresh)).toBe('new note\n');
    expect(read(root, fresh)).toBe('new note\n');
    expect(userWork(root)).toEqual(before);
  });

  it('a hook that rewrites, re-adds and then fails leaves the index entry as before', async () => {
    const entry = indexOf(root, NOTE);
    installHook(root, [...rewriteAndAdd(NOTE), ...FAIL]);
    write(root, NOTE, 'written by tool\n');
    const res = await commitAndEmbedNote({ projectRoot: root, notePath: NOTE, commitMessage: MSG });
    expect(res.commitOk).toBe(false);
    expect(indexOf(root, NOTE)).toBe(entry);
    expect(read(root, NOTE)).toBe('written by tool\nformatted\n');
    expect(statusOf(root, NOTE)).toBe(` M ${NOTE}`);
  });

  it('a hook that fails because formatting leaves nothing to commit is a failed commit', async () => {
    const before = seedUserWork(root);
    const entry = indexOf(root, NOTE);
    const head = headOf(root);
    installHook(root, [...backToHead, ...FAIL]);
    write(root, NOTE, 'written by tool\n');
    const res = await commitAndEmbedNote({ projectRoot: root, notePath: NOTE, commitMessage: MSG });
    expect(res).toMatchObject({ ok: false, commitOk: false });
    expect(headOf(root)).toBe(head);
    expect(indexOf(root, NOTE)).toBe(entry);
    expect(statusOf(root, NOTE)).toBe('');
    expect(userWork(root)).toEqual(before);
  });

  it('a note the user had already staged keeps the staged version', async () => {
    write(root, NOTE, 'staged by user\n');
    git(root, 'add', '--', NOTE);
    const entry = indexOf(root, NOTE);
    installHook(root, FAIL);
    write(root, NOTE, 'written by tool, later\n');
    const res = await commitAndEmbedNote({ projectRoot: root, notePath: NOTE, commitMessage: MSG });
    expect(res.commitOk).toBe(false);
    expect(indexOf(root, NOTE)).toBe(entry);
    expect(stagedText(root, NOTE)).toBe('staged by user\n');
    expect(read(root, NOTE)).toBe('written by tool, later\n');
  });

  it('a linked worktree gets its index entry back', async () => {
    const linked = path.join(sandbox, `linked-${++seq}`);
    git(root, 'worktree', 'add', '-q', '-b', 'feature/linked', linked);
    installHook(root, FAIL);
    const linkedUser = seedUserWork(linked);
    const entry = indexOf(linked, NOTE);
    write(linked, NOTE, 'written in worktree\n');
    const res = await commitAndEmbedNote({ projectRoot: linked, notePath: NOTE, commitMessage: MSG });
    expect(res.commitOk).toBe(false);
    expect(indexOf(linked, NOTE)).toBe(entry);
    expect(read(linked, NOTE)).toBe('written in worktree\n');
    expect(userWork(linked)).toEqual(linkedUser);
  });

  it('a two-path rename keeps the new path staged and every other entry as before', async () => {
    seedUserWork(root);
    const renamed = 'notes/renamed.md';
    fs.renameSync(path.join(root, NOTE), path.join(root, renamed));
    git(root, 'add', '--', NOTE);
    const wholeIndex = indexOf(root);
    installHook(root, FAIL);
    const res = await commitAndEmbedNote({ projectRoot: root, notePath: renamed, commitMessage: MSG, extraStagePaths: [NOTE] });
    expect(res.commitOk).toBe(false);
    expect(indexOf(root, NOTE)).toBe('');
    expect(indexWithout(root, renamed)).toBe(wholeIndex);
    expect(stagedText(root, renamed)).toBe('base\n');
    expect(read(root, renamed)).toBe('base\n');
  });

  it('the memory form keeps the new note staged and matching the file', async () => {
    const before = seedUserWork(root);
    const memory = 'notes/memories.pref.md';
    installHook(root, FAIL);
    const res = await commitAndEmbedNote({ projectRoot: root, slug: 'pref', content: 'remember\n' });
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/commit failed/);
    expect(read(root, memory)).toContain('remember');
    expect(stagedText(root, memory)).toBe(read(root, memory));
    expect(statusOf(root, memory)).toBe(`A  ${memory}`);
    expect(userWork(root)).toEqual(before);
  });
});

describe('new story note whose commit fails', SUITE, () => {
  const saveFresh = (extra) => save({ notePath: FRESH_NOTE, ...extra });

  it('embed path: it stays staged and Ship refuses it', async () => {
    bindServerTo(root);
    installHook(root, FAIL);
    write(root, FRESH_NOTE, 'new story\n');
    const res = await saveFresh();
    expect(res.commitOk).toBe(false);
    expect(statusOf(root, FRESH_NOTE)).toBe(`A  ${FRESH_NOTE}`);
    expect(stagedText(root, FRESH_NOTE)).toBe('new story\n');
    expect(findOwnStoryNoteUncommitted(root, FRESH)).toMatchObject({ path: FRESH_NOTE });
  });

  it('skipEmbed path: it stays staged and Ship refuses it', async () => {
    bindServerTo(root);
    installHook(root, FAIL);
    write(root, FRESH_NOTE, 'new story\n');
    const res = await saveFresh({ skipEmbed: true });
    expect(res.commitOk).toBe(false);
    expect(statusOf(root, FRESH_NOTE)).toBe(`A  ${FRESH_NOTE}`);
    expect(stagedText(root, FRESH_NOTE)).toBe('new story\n');
    expect(findOwnStoryNoteUncommitted(root, FRESH)).toMatchObject({ path: FRESH_NOTE });
  });

  it('after a hook that rewrites and fails, the staged copy equals the file and Ship refuses it', async () => {
    bindServerTo(root);
    installHook(root, [...rewrite(FRESH_NOTE), ...FAIL]);
    write(root, FRESH_NOTE, 'new story\n');
    const res = await saveFresh();
    expect(res.commitOk).toBe(false);
    expect(read(root, FRESH_NOTE)).toBe('new story\nformatted\n');
    expect(stagedText(root, FRESH_NOTE)).toBe('new story\nformatted\n');
    expect(statusOf(root, FRESH_NOTE)).toBe(`A  ${FRESH_NOTE}`);
    expect(findOwnStoryNoteUncommitted(root, FRESH)).toMatchObject({ path: FRESH_NOTE });
  });

  it('a second failure keeps the earlier staged version and a later success ends clean', async () => {
    bindServerTo(root);
    installHook(root, FAIL);
    write(root, FRESH_NOTE, 'first\n');
    await saveFresh();
    write(root, FRESH_NOTE, 'second, longer\n');
    const second = await saveFresh();
    expect(second.commitOk).toBe(false);
    expect(read(root, FRESH_NOTE)).toBe('second, longer\n');
    expect(stagedText(root, FRESH_NOTE)).toBe('first\n');
    expect(statusOf(root, FRESH_NOTE)).toBe(`AM ${FRESH_NOTE}`);
    expect(findOwnStoryNoteUncommitted(root, FRESH)).toMatchObject({ path: FRESH_NOTE });
    removeHook(root);
    const third = await saveFresh();
    expect(third).toMatchObject({ commitOk: true, noteClean: true });
    expect(statusOf(root, FRESH_NOTE)).toBe('');
    expect(findOwnStoryNoteUncommitted(root, FRESH)).toBe(null);
  });
});

describe('exits where our commit did not land', SUITE, () => {
  it('a failed git add is an error, not idempotent', async () => {
    const entry = indexOf(root, NOTE);
    const lock = path.join(root, '.git', 'index.lock');
    fs.writeFileSync(lock, '');
    write(root, NOTE, 'written by tool\n');
    const res = await save();
    expect(res).toMatchObject({ ok: false, commitOk: false });
    expect(res.commitError).toBeTruthy();
    expect(res).not.toHaveProperty('idempotent');
    expect(fs.existsSync(lock)).toBe(true);
    expect(indexOf(root, NOTE)).toBe(entry);
    expect(read(root, NOTE)).toBe('written by tool\n');
  });

  it('a failed git add in the memory form is an error', async () => {
    const entry = indexOf(root);
    fs.writeFileSync(path.join(root, '.git', 'index.lock'), '');
    const res = await commitAndEmbedNote({ projectRoot: root, slug: 'pref', content: 'remember\n' });
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/git add failed/);
    expect(indexOf(root)).toBe(entry);
  });

  it('an unreadable staged check is an error and restores the index', async () => {
    const entry = indexOf(root, NOTE);
    const head = headOf(root);
    useStandIn();
    flag('cached');
    write(root, NOTE, 'written by tool\n');
    const res = await save();
    expect(res).toMatchObject({ ok: false, commitOk: false });
    expect(res.commitError).toBeTruthy();
    expect(res).not.toHaveProperty('idempotent');
    expect(headOf(root)).toBe(head);
    expect(indexOf(root, NOTE)).toBe(entry);
    expect(read(root, NOTE)).toBe('written by tool\n');
  });

  it('an index entry changed during a failing hook is kept', async () => {
    installHook(root, [...swapIndex(NOTE), ...FAIL]);
    write(root, NOTE, 'written by tool\n');
    const res = await save();
    expect(res.commitOk).toBe(false);
    expect(stagedText(root, NOTE)).toBe(OTHER);
    expect(read(root, NOTE)).toBe('written by tool\n');
  });

  it('an unrelated commit by the failing hook is not taken as ours', async () => {
    const entry = indexOf(root, NOTE);
    const oldHead = headOf(root);
    installHook(root, [...moveHead, ...FAIL]);
    write(root, NOTE, 'written by tool\n');
    const res = await save();
    const newHead = headOf(root);
    expect(newHead).not.toBe(oldHead);
    expect(res).toMatchObject({ ok: false, commitOk: false, noteClean: false, dirtyPaths: [NOTE] });
    expect(res.commitError).toContain(oldHead.slice(0, 7));
    expect(res.commitError).toContain(newHead.slice(0, 7));
    expect(indexOf(root, NOTE)).toBe(entry);
  });

  it('when the failing hook commits the note itself the staged entry is left alone', async () => {
    installHook(root, [...moveHeadChanging(NOTE), ...FAIL]);
    write(root, NOTE, 'written by tool\n');
    const res = await save();
    expect(headText(root, NOTE)).toBe(OTHER);
    expect(res).toMatchObject({ ok: false, commitOk: false, noteClean: false, dirtyPaths: [NOTE] });
    expect(stagedText(root, NOTE)).toBe('written by tool\n');
    expect(read(root, NOTE)).toBe('written by tool\n');
  });

  it('an intent-to-add entry comes back exactly', async () => {
    write(root, FRESH_NOTE, 'new story\n');
    git(root, 'add', '-N', '--', FRESH_NOTE);
    const entry = indexOf(root, FRESH_NOTE);
    expect(statusOf(root, FRESH_NOTE)).toBe(` A ${FRESH_NOTE}`);
    installHook(root, FAIL);
    const res = await save({ notePath: FRESH_NOTE });
    expect(res.commitOk).toBe(false);
    expect(indexOf(root, FRESH_NOTE)).toBe(entry);
    expect(statusOf(root, FRESH_NOTE)).toBe(` A ${FRESH_NOTE}`);
  });

  it('conflict stages come back exactly', async () => {
    const blob = (text) => gitWith({ input: text }, root, 'hash-object', '-w', '--stdin').trim();
    const lines = [`0 ${'0'.repeat(40)}\t${NOTE}`];
    ['one\n', 'two\n', 'three\n'].forEach((t, i) => lines.push(`100644 ${blob(t)} ${i + 1}\t${NOTE}`));
    gitWith({ input: `${lines.join('\n')}\n` }, root, 'update-index', '--index-info');
    const entry = indexOf(root, NOTE);
    expect(entry.split('\0').filter(Boolean)).toHaveLength(3);
    installHook(root, FAIL);
    write(root, NOTE, 'written by tool\n');
    const res = await save();
    expect(res.commitOk).toBe(false);
    expect(indexOf(root, NOTE)).toBe(entry);
    expect(read(root, NOTE)).toBe('written by tool\n');
  });

  it('an unreadable HEAD gives an unknown outcome and leaves the index alone', async () => {
    installHook(root, [...raiseAll(HEAD_READS), ...FAIL]);
    useStandIn();
    write(root, NOTE, 'written by tool\n');
    const res = await save();
    expect(res).toMatchObject({ ok: false, commitOk: false, noteClean: null, dirtyPaths: [] });
    expect(res.commitError).toMatch(/unknown/i);
    expect(stagedText(root, NOTE)).toBe('written by tool\n');
  });

  it('new commits that cannot be read give an unknown outcome in both forms', async () => {
    const memory = 'notes/memories.pref.md';
    useStandIn();
    installHook(root, [...moveHead, ...raiseAll(COMMIT_READS), ...FAIL]);
    write(root, NOTE, 'written by tool\n');
    const res = await save();
    expect(res).toMatchObject({ ok: false, commitOk: false, noteClean: null, dirtyPaths: [] });
    expect(res.commitError).toMatch(/unknown/i);
    expect(res.commitError).not.toMatch(/not found/i);
    expect(stagedText(root, NOTE)).toBe('written by tool\n');
    clearFlags();
    installHook(root, [...moveHead, ...rewrite(memory), ...raiseAll(COMMIT_READS), ...FAIL]);
    const mem = await commitAndEmbedNote({ projectRoot: root, slug: 'pref', content: 'remember\n' });
    expect(mem).toMatchObject({ ok: false, noteClean: null, dirtyPaths: [] });
    expect(mem.error).toMatch(/unknown/i);
    expect(mem.error).not.toMatch(/not found/i);
    expect(read(root, memory)).toBe(`${stagedText(root, memory)}formatted\n`);
  });

  it('two commits with our message are not taken as ours', async () => {
    const oldHead = headOf(root);
    installPostCommit(root, [
      ...sideIndex(NOTE),
      'tree=$(GIT_INDEX_FILE="$PWD/.git/side-index" git write-tree)',
      'new=$(git log -1 --format=%B | git commit-tree "$tree" -p HEAD)',
      'git update-ref HEAD "$new"',
      raiseFlag('once-rev-parse'),
    ]);
    useStandIn();
    write(root, NOTE, 'written by tool\n');
    const res = await save();
    expect(fs.existsSync(flagPath('once-rev-parse'))).toBe(false);
    expect(res).toMatchObject({ ok: false, commitOk: false, noteClean: false, dirtyPaths: [NOTE] });
    expect(res.commitError).toMatch(/not found/i);
    expect(res.commitError).toContain(oldHead.slice(0, 7));
    expect(res.commitError).toContain(headOf(root).slice(0, 7));
    expect(stagedText(root, NOTE)).toBe('written by tool\n');
  });

  it('a failing hook that switches to an empty branch moved HEAD and none is ours', async () => {
    const oldHead = headOf(root);
    installHook(root, ['git symbolic-ref HEAD refs/heads/feature/none', ...FAIL]);
    write(root, NOTE, 'written by tool\n');
    const res = await save();
    expect(hasCommits(root)).toBe(false);
    expect(res).toMatchObject({ ok: false, commitOk: false, noteClean: false, dirtyPaths: [NOTE] });
    expect(res.commitError).toContain(oldHead.slice(0, 7));
    expect(stagedText(root, NOTE)).toBe('written by tool\n');
  });

  it('a staged entry that cannot be read back is not committed', async () => {
    const head = headOf(root);
    tripOnAdd(root, NOTE, 'always-ls-files');
    useStandIn();
    write(root, NOTE, 'written by tool\n');
    const res = await save();
    expect(fs.existsSync(flagPath('always-ls-files'))).toBe(true);
    expect(res).toMatchObject({ ok: false, commitOk: false, noteClean: null, dirtyPaths: [] });
    expect(res.commitError).toMatch(/staged/i);
    expect(headOf(root)).toBe(head);
    expect(stagedText(root, NOTE)).toBe('written by tool\n');
  });

  it('a restore that cannot write says so', async () => {
    installHook(root, [...raiseAll(INDEX_WRITES), ...FAIL]);
    useStandIn();
    write(root, NOTE, 'written by tool\n');
    const res = await save();
    expect(res).toMatchObject({ ok: false, commitOk: false });
    expect(res.commitError).toMatch(/commit failed/);
    expect(res.commitError).toMatch(/restor|stand-in refused/i);
    expect(stagedText(root, NOTE)).toBe('written by tool\n');
    expect(read(root, NOTE)).toBe('written by tool\n');
  });

  it('a restore that cannot read the entry leaves it and says so', async () => {
    installHook(root, [raiseFlag('always-ls-files'), ...FAIL]);
    useStandIn();
    write(root, NOTE, 'written by tool\n');
    const res = await save();
    expect(res).toMatchObject({ ok: false, commitOk: false });
    expect(res.commitError).toMatch(/restor|stand-in refused/i);
    expect(stagedText(root, NOTE)).toBe('written by tool\n');
  });

  it('a new note deleted by the failing hook keeps its staged copy', async () => {
    installHook(root, [`rm -f '${FRESH_NOTE}'`, ...FAIL]);
    write(root, FRESH_NOTE, 'new story\n');
    const res = await save({ notePath: FRESH_NOTE });
    expect(res.commitOk).toBe(false);
    expect(fs.existsSync(path.join(root, FRESH_NOTE))).toBe(false);
    expect(stagedText(root, FRESH_NOTE)).toBe('new story\n');
  });

  it('when HEAD moved and its entries cannot be read the index is left alone', async () => {
    installHook(root, [...moveHead, ...raiseAll(['ls-tree', 'cat-file', 'diff', 'diff-index']), ...FAIL]);
    useStandIn();
    write(root, NOTE, 'written by tool\n');
    const res = await save();
    expect(res).toMatchObject({ ok: false, commitOk: false, noteClean: null, dirtyPaths: [] });
    expect(res.commitError).toBeTruthy();
    expect(stagedText(root, NOTE)).toBe('written by tool\n');
  });
});

describe('our commit landed', SUITE, () => {
  it('embed path: a failed rev-parse afterwards is still reported as committed', async () => {
    installPostCommit(root, [raiseFlag('once-rev-parse')]);
    useStandIn();
    write(root, NOTE, 'written by tool\n');
    const res = await save();
    expect(fs.existsSync(flagPath('once-rev-parse'))).toBe(false);
    expect(res).toMatchObject({ ok: true, commitOk: true, noteClean: true, committedPaths: [NOTE] });
    expect(res.commitId).toBe(headOf(root));
    expect(res.ragEmbedWarning).toBeTruthy();
    expect(headText(root, NOTE)).toBe('written by tool\n');
  });

  it('embed path: a failed diff-tree afterwards is still reported as committed', async () => {
    installPostCommit(root, [raiseFlag('once-diff-tree')]);
    useStandIn();
    write(root, NOTE, 'written by tool\n');
    const res = await save();
    expect(fs.existsSync(flagPath('once-diff-tree'))).toBe(false);
    expect(res).toMatchObject({ ok: true, commitOk: true, noteClean: true });
    expect(res.commitId).toBe(headOf(root));
    expect(res.ragEmbedWarning).toBeTruthy();
  });

  it('skipEmbed path: a failed rev-parse gives no id and a warning', async () => {
    installPostCommit(root, [raiseFlag('always-rev-parse')]);
    useStandIn();
    write(root, NOTE, 'written by tool\n');
    const res = await save({ skipEmbed: true });
    expect(res).toMatchObject({ ok: true, commitOk: true });
    expect(res.commitId).toBe(undefined);
    expect(res.commitWarning).toBeTruthy();
    expect(headText(root, NOTE)).toBe('written by tool\n');
  });

  it('memory form: a failed rev-parse afterwards is still reported as committed', async () => {
    installPostCommit(root, [raiseFlag('once-rev-parse')]);
    useStandIn();
    const res = await commitAndEmbedNote({ projectRoot: root, slug: 'pref', content: 'remember\n' });
    expect(fs.existsSync(flagPath('once-rev-parse'))).toBe(false);
    expect(res).toMatchObject({ ok: true, noteClean: true });
    expect(res.commitId).toBe(headOf(root));
  });

  it('our commit is found below a later unrelated commit', async () => {
    installPostCommit(root, [...moveHead, raiseFlag('once-rev-parse')]);
    useStandIn();
    write(root, NOTE, 'written by tool\n');
    const res = await save();
    expect(res).toMatchObject({ ok: true, commitOk: true });
    expect(res.commitId).toBe(git(root, 'rev-parse', 'HEAD~1').trim());
    expect(git(root, 'log', '-1', '--format=%s', res.commitId).trim()).toBe(MSG);
  });

  it('an index entry changed by someone else after the commit is kept and reported', async () => {
    installPostCommit(root, stageOther(NOTE));
    write(root, NOTE, 'written by tool\n');
    const res = await save();
    expect(res).toMatchObject({ commitOk: true, noteClean: false, dirtyPaths: [NOTE] });
    expect(stagedText(root, NOTE)).toBe(OTHER);
    expect(headText(root, NOTE)).toBe('written by tool\n');
    expect(read(root, NOTE)).toBe('written by tool\n');
  });

  // The stand-in sleeps 30 seconds and then exits 0 with no output, which would read as clean.
  it('a status call that hangs is unreadable, not clean', async () => {
    installPostCommit(root, ['status', 'diff-files', 'diff-index'].map((s) => raiseFlag(`slow-${s}`)));
    useStandIn();
    write(root, NOTE, 'written by tool\n');
    const res = await save();
    expect(fs.existsSync(flagPath('slept'))).toBe(true);
    expect(res).toMatchObject({ ok: true, commitOk: true, noteClean: null, dirtyPaths: [] });
  }, 120_000);

  it('skipEmbed path: an unreadable path list gives the id, no paths and a warning', async () => {
    installPostCommit(root, [raiseFlag('always-diff-tree')]);
    useStandIn();
    write(root, NOTE, 'written by tool\n');
    const res = await save({ skipEmbed: true });
    expect(res).toMatchObject({ ok: true, commitOk: true, commitId: headOf(root) });
    expect(res.committedPaths).toBe(undefined);
    expect(res.commitWarning).toBeTruthy();
  });

  it('a refresh that cannot write is a warning and not clean', async () => {
    installHook(root, rewriteAndAdd(NOTE));
    installPostCommit(root, raiseAll(INDEX_WRITES));
    useStandIn();
    write(root, NOTE, 'written by tool\n');
    const res = await save();
    expect(res).toMatchObject({ ok: true, commitOk: true, noteClean: false, dirtyPaths: [NOTE] });
    expect(res.commitWarning).toBeTruthy();
    expect(stagedText(root, NOTE)).toBe('written by tool\n');
  });

  it('an index that cannot be read after the commit is not refreshed', async () => {
    installHook(root, rewriteAndAdd(NOTE));
    installPostCommit(root, [raiseFlag('always-ls-files')]);
    useStandIn();
    write(root, NOTE, 'written by tool\n');
    const res = await save();
    expect(res).toMatchObject({ ok: true, commitOk: true, noteClean: null, dirtyPaths: [] });
    expect(stagedText(root, NOTE)).toBe('written by tool\n');
  });

  it('a failed status read after the commit is unknown, not clean', async () => {
    installPostCommit(root, raiseAll(['status', 'diff-files', 'diff-index', 'diff']));
    useStandIn();
    write(root, NOTE, 'written by tool\n');
    const res = await save();
    expect(res).toMatchObject({ ok: true, commitOk: true, commitId: headOf(root), noteClean: null, dirtyPaths: [] });
  });
});

describe('inherited GIT_INDEX_FILE', SUITE, () => {
  it('embed path: the project index ends clean and the inherited index file is unchanged', async () => {
    const before = seedUserWork(root);
    const foreign = foreignIndex(root);
    const bytes = fs.readFileSync(foreign).toString('hex');
    installHook(root, rewriteAndAdd(NOTE));
    write(root, NOTE, 'written by tool\n');
    const res = await withInheritedIndex(foreign, () => commitAndEmbedNote({ projectRoot: root, notePath: NOTE, commitMessage: MSG }));
    expect(res).toMatchObject({ commitOk: true, noteClean: true });
    expect(statusOf(root, NOTE)).toBe('');
    expect(fs.readFileSync(foreign).toString('hex')).toBe(bytes);
    expect(userWork(root)).toEqual(before);
  });

  it('skipEmbed path: the project index ends clean and the inherited index file is unchanged', async () => {
    const before = seedUserWork(root);
    const foreign = foreignIndex(root);
    const bytes = fs.readFileSync(foreign).toString('hex');
    installHook(root, rewriteAndAdd(NOTE));
    write(root, NOTE, 'written by tool\n');
    const res = await withInheritedIndex(foreign, () => commitAndEmbedNote({ projectRoot: root, notePath: NOTE, commitMessage: MSG, skipEmbed: true }));
    expect(res).toMatchObject({ commitOk: true, noteClean: true });
    expect(statusOf(root, NOTE)).toBe('');
    expect(fs.readFileSync(foreign).toString('hex')).toBe(bytes);
    expect(userWork(root)).toEqual(before);
  });

  it('a failed commit restores the project index and leaves the inherited index file unchanged', async () => {
    const before = seedUserWork(root);
    const entry = indexOf(root, NOTE);
    const foreign = foreignIndex(root);
    const bytes = fs.readFileSync(foreign).toString('hex');
    installHook(root, FAIL);
    write(root, NOTE, 'written by tool\n');
    const res = await withInheritedIndex(foreign, () => commitAndEmbedNote({ projectRoot: root, notePath: NOTE, commitMessage: MSG }));
    expect(res.commitOk).toBe(false);
    expect(indexOf(root, NOTE)).toBe(entry);
    expect(fs.readFileSync(foreign).toString('hex')).toBe(bytes);
    expect(userWork(root)).toEqual(before);
  });
});

describe('dendron tool responses', SUITE, () => {
  it('dendron_update_field passes noteClean false and the path to the caller', async () => {
    bindServerTo(root);
    installHook(root, rewrite(STORY_NOTE));
    const res = await callTool('dendron_update_field', { filename: STORY, field: 'title', value: 'Changed' });
    expect(res).toMatchObject({ commitOk: true, noteClean: false, dirtyPaths: [STORY_NOTE] });
    expect(statusOf(root, STORY_NOTE)).toBe(` M ${STORY_NOTE}`);
  });

  it('dendron_mark_implemented under a failing hook gives the old path its entry back and keeps the new path staged', async () => {
    bindServerTo(root);
    const before = seedUserWork(root);
    const wholeIndex = indexOf(root);
    installHook(root, FAIL);
    const res = await callTool('dendron_mark_implemented', { filename: STORY });
    expect(res.commitOk).toBe(false);
    expect(res.commitError).toMatch(/commit failed/);
    expect(indexWithout(root, DONE_NOTE)).toBe(wholeIndex);
    expect(stagedText(root, DONE_NOTE)).toBe(read(root, DONE_NOTE));
    expect(userWork(root)).toEqual(before);
  });

  it('dendron_mark_implemented on a protected branch leaves the whole index as before', async () => {
    bindServerTo(root);
    const before = seedUserWork(root);
    git(root, 'branch', '-m', 'main');
    const wholeIndex = indexOf(root);
    const res = await callTool('dendron_mark_implemented', { filename: STORY });
    expect(res.commitOk).toBe(false);
    expect(res.commitError).toMatch(/protected branch/);
    expect(indexOf(root)).toBe(wholeIndex);
    expect(fs.existsSync(path.join(root, DONE_NOTE))).toBe(true);
    expect(userWork(root)).toEqual(before);
  });

  it('dendron_rename_note on a protected branch gives the old path its entry back and keeps the new path staged', async () => {
    bindServerTo(root);
    const before = seedUserWork(root);
    git(root, 'branch', '-m', 'main');
    const wholeIndex = indexOf(root);
    const res = await callTool('dendron_rename_note', { from: 'story', to: 'renamed' });
    expect(res.commitOk).toBe(false);
    expect(res.commitError).toMatch(/protected branch/);
    expect(indexWithout(root, 'notes/renamed.md')).toBe(wholeIndex);
    expect(stagedText(root, 'notes/renamed.md')).toBe(read(root, 'notes/renamed.md'));
    expect(userWork(root)).toEqual(before);
  });

  it('dendron_mark_implemented with a failed add of the new path leaves the whole index as before', async () => {
    bindServerTo(root);
    const wholeIndex = indexOf(root);
    useStandIn();
    flag('add-path', DONE_NOTE);
    const res = await callTool('dendron_mark_implemented', { filename: STORY });
    expect(res.commitOk).toBe(false);
    expect(res.commitError).toBeTruthy();
    expect(res).not.toHaveProperty('idempotent');
    expect(indexOf(root)).toBe(wholeIndex);
  });

  it('dendron_mark_implemented with an unreadable staged check gives the old path its entry back', async () => {
    bindServerTo(root);
    const wholeIndex = indexOf(root);
    useStandIn();
    flag('cached');
    const res = await callTool('dendron_mark_implemented', { filename: STORY });
    expect(res.commitOk).toBe(false);
    expect(res.commitError).toBeTruthy();
    expect(res).not.toHaveProperty('idempotent');
    expect(indexWithout(root, DONE_NOTE)).toBe(wholeIndex);
    expect(stagedText(root, DONE_NOTE)).toBe(read(root, DONE_NOTE));
  });

  it('dendron_mark_implemented restores the index when the commit helper throws', async () => {
    bindServerTo(root);
    const wholeIndex = indexOf(root);
    control.throwNext = true;
    const res = await callTool('dendron_mark_implemented', { filename: STORY });
    expect(res.commitOk).toBe(false);
    expect(res.commitError).toMatch(/helper threw/);
    expect(indexOf(root)).toBe(wholeIndex);
  });

  const throwAfter = (fn = () => {}) => {
    control.afterNext = () => {
      fn();
      throw new Error('helper threw');
    };
  };

  it('dendron_mark_implemented reports our commit when the helper throws after it landed', async () => {
    bindServerTo(root);
    throwAfter();
    const res = await callTool('dendron_mark_implemented', { filename: STORY });
    expect(res).toMatchObject({ ok: true, commitOk: true, noteClean: true, commitId: headOf(root) });
    expect(res.commitWarning).toMatch(/helper threw/);
    expect(res.ragEmbedWarning).toBeTruthy();
    expect([...res.committedPaths].sort()).toEqual([DONE_NOTE, STORY_NOTE].sort());
    expect(statusOf(root, STORY_NOTE, DONE_NOTE)).toBe('');
    expect(indexOf(root, STORY_NOTE)).toBe('');
  });

  it('dendron_mark_implemented leaves the index alone when the helper throws and HEAD cannot be read', async () => {
    bindServerTo(root);
    useStandIn();
    let index;
    throwAfter(() => {
      index = indexOf(root);
      flagAll(HEAD_READS);
    });
    const res = await callTool('dendron_mark_implemented', { filename: STORY });
    expect(res).toMatchObject({ commitOk: false, noteClean: null, dirtyPaths: [] });
    expect(res.commitError).toMatch(/unknown/i);
    expect(res.commitError).toMatch(/helper threw/);
    expect(indexOf(root)).toBe(index);
  });

  it('an exception after the helper returned keeps its result', async () => {
    bindServerTo(root);
    control.afterNext = (res) => {
      const paths = res.committedPaths;
      let thrown = false;
      return Object.defineProperty(res, 'committedPaths', {
        get() {
          if (thrown) return paths;
          thrown = true;
          throw new Error('field threw');
        },
      });
    };
    const res = await callTool('dendron_mark_implemented', { filename: STORY });
    expect(res).toMatchObject({ commitOk: true, noteClean: true, commitId: headOf(root) });
    expect(res.commitWarning).toMatch(/field threw/);
    expect(statusOf(root, STORY_NOTE, DONE_NOTE)).toBe('');
  });

  it('a failed add of the old path still commits both paths', async () => {
    bindServerTo(root);
    useStandIn();
    flag('add-path', STORY_NOTE);
    const res = await callTool('dendron_mark_implemented', { filename: STORY });
    expect(res).toMatchObject({ commitOk: true, noteClean: true });
    expect([...res.committedPaths].sort()).toEqual([DONE_NOTE, STORY_NOTE].sort());
    expect(statusOf(root, STORY_NOTE, DONE_NOTE)).toBe('');
  });

  it('when the new path cannot be read back the old path gets its entry back', async () => {
    bindServerTo(root);
    const wholeIndex = indexOf(root);
    const head = headOf(root);
    tripOnAdd(root, DONE_NOTE, 'once-ls-files');
    useStandIn();
    const res = await callTool('dendron_mark_implemented', { filename: STORY });
    expect(res).toMatchObject({ commitOk: false, noteClean: null, dirtyPaths: [] });
    expect(res.commitError).toMatch(/staged/i);
    expect(headOf(root)).toBe(head);
    expect(indexWithout(root, DONE_NOTE)).toBe(wholeIndex);
    expect(stagedText(root, DONE_NOTE)).toBe(read(root, DONE_NOTE));
  });

  it('dendron_rename_note under an inherited index without the old path commits both paths', async () => {
    bindServerTo(root);
    const foreign = emptyIndex(root);
    const bytes = fs.readFileSync(foreign).toString('hex');
    const res = await withInheritedIndex(foreign, () => callTool('dendron_rename_note', { from: 'story', to: 'renamed' }));
    expect(res).toMatchObject({ commitOk: true, noteClean: true });
    expect(git(root, 'show', '--no-renames', '--name-only', '--format=', 'HEAD').trim().split('\n').sort()).toEqual(['notes/renamed.md', NOTE]);
    expect(statusOf(root, 'notes')).toBe('');
    expect(fs.readFileSync(foreign).toString('hex')).toBe(bytes);
  });

  it('commitWarning reaches the dendron, refine and research results', async () => {
    bindServerTo(root);
    control.extra = { commitWarning: 'id unknown' };
    const dendron = await callTool('dendron_update_field', { filename: STORY, field: 'title', value: 'Changed' });
    expect(dendron.commitWarning).toBe('id unknown');
    const refined = await callTool('rks_refine_apply', { projectId: PROJECT_ID, problemId: STORY, refinements: [{ type: 'acknowledge_multi_file' }] });
    expect(refined.commitWarning).toBe('id unknown');
    const create = createResearchAgent({ projectId: PROJECT_ID, query: 'q', projectRoot: root }).tools.find((t) => t.name === 'dendron_create_note');
    const made = await create.execute({ filename: 'research.warned', body: 'x' });
    expect(made.commitWarning).toBe('id unknown');
  });

  it('dendron_mark_implemented under an inherited index commits both paths and leaves that index unchanged', async () => {
    bindServerTo(root);
    const foreign = foreignIndex(root);
    const bytes = fs.readFileSync(foreign).toString('hex');
    const res = await withInheritedIndex(foreign, () => callTool('dendron_mark_implemented', { filename: STORY }));
    expect(res).toMatchObject({ commitOk: true, noteClean: true });
    expect(statusOf(root, 'notes')).toBe('');
    expect(fs.readFileSync(foreign).toString('hex')).toBe(bytes);
  });
});

describe('rks_refine_apply', SUITE, () => {
  const refine = (type) => callTool('rks_refine_apply', { projectId: PROJECT_ID, problemId: STORY, refinements: [{ type }] });

  it('an apply on a ready story reports ready and commits ready', async () => {
    bindServerTo(root);
    const res = await refine('acknowledge_multi_file');
    expect(res).toMatchObject({ ok: true, commitOk: true, phase: 'ready', phaseChanged: false });
    expect(res.commitId).toBe(headOf(root));
    expect(headText(root, STORY_NOTE)).toMatch(/^phase: "?ready"?$/m);
    expect(headText(root, STORY_NOTE)).not.toContain('arch-approved');
  });

  it('an unreadable note is refused with no commit and no commit field', async () => {
    bindServerTo(root);
    write(root, STORY_NOTE, ['---', 'id: [unclosed', '---', '', 'Text.', ''].join('\n'));
    git(root, 'add', '--', STORY_NOTE);
    git(root, 'commit', '-q', '-m', 'unreadable', '--', STORY_NOTE);
    const head = headOf(root);
    const text = read(root, STORY_NOTE);
    const res = await refine('acknowledge_multi_file');
    expect(res).toMatchObject({ ok: false, status: 'note_frontmatter_unreadable' });
    expect(res).not.toHaveProperty('commitOk');
    expect(headOf(root)).toBe(head);
    expect(read(root, STORY_NOTE)).toBe(text);
  });

  // apply, a refused plan, a review of the old plan, then exec. Real session, plan check, review and exec.
  async function oldPlanRoute(verdict) {
    const { runExecTool } = await import('../../packages/mcp-rks/src/server/exec.mjs');
    const { slugify } = await import('../../packages/mcp-rks/src/server/project.mjs');
    const { createSession, endSession, getSession, setProjectRoot } = await import('../../packages/mcp-rks/src/shared/governor-token.mjs');
    const dir = makeRepo();
    const source = 'export const value = "before";\n';
    const note = ['---', `id: "${STORY}"`, 'title: "Sample"', 'created: 1', 'updated: 2', 'phase: "executing"', `arch_verdict: "${verdict}"`, '---', '', '## Problem', '', 'Text.', ''].join('\n');
    git(dir, 'checkout', '-q', '-b', 'staging');
    write(dir, 'src/example.js', source);
    write(dir, STORY_NOTE, note);
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', 'story');
    bindServerTo(dir);
    const plan = (slug, extra) => write(dir, `.rks/runs/2026-01-01T00-00-00-000Z_${slug}/plan.json`, JSON.stringify({
      slug, status: 'executable', problemId: STORY, ...extra,
      steps: [{ action: 'search_replace', path: 'src/example.js', title: 'flip', edits: [{ search: 'export const value = "before";', replace: 'export const value = "after";' }] }],
    }));
    const exec = (label) => runExecTool({ projectId: PROJECT_ID, label, skipTests: true }).then((r) => r.status, (e) => e.message);
    const phase = () => /^phase: "?([a-z-]+)"?$/m.exec(read(dir, STORY_NOTE))?.[1];
    const label = slugify(STORY);
    const out = {};
    let token;
    try {
      vi.stubEnv('RKS_SKIP_PREFLIGHT', '1');
      vi.stubEnv('RKS_SKIP_LLM', '1');
      vi.stubEnv('RKS_SKIP_READINESS', '');
      vi.stubEnv('RKS_SKIP_PHASE_CHECK', '');
      // Control: at executing the same plan passes the phase gate and stops at its bad hash.
      plan('control', { qualityReview: { hash: '0'.repeat(64) } });
      out.control = await exec('control');
      write(dir, STORY_NOTE, note);
      plan(label);
      setProjectRoot(dir);
      ({ token } = createSession({ projectId: PROJECT_ID, problemId: STORY, initialState: 'refining' }));
      const call = (name, extra = {}) => callTool(name, { projectId: PROJECT_ID, problemId: STORY, _governorToken: token, ...extra });
      const applied = await call('rks_refine_apply', { refinements: [{ type: 'acknowledge_multi_file' }] });
      out.applied = [applied.ok, applied.phase, phase()];
      const planned = await call('rks_plan');
      out.plan = [planned.status, getSession(token).state, phase()];
      const review = await call('rks_plan_review');
      out.review = [review.ok, getSession(token).state, phase()];
      out.exec = await exec(label);
      out.after = [phase(), read(dir, 'src/example.js') === source, git(dir, 'branch', '--list', 'rks/*').trim()];
    } finally {
      if (token) endSession(token);
      vi.unstubAllEnvs();
    }
    return out;
  }

  it('an old plan cannot be built after an apply on a needs-revision or malformed verdict', async () => {
    const revision = await oldPlanRoute('needs-revision');
    const malformed = await oldPlanRoute('bogus');
    const want = {
      control: 'integrity_failed',
      applied: [true, 'ready', 'ready'],
      plan: ['not_ready', 'planning', 'ready'],
      review: [true, 'planned', 'planned'],
      exec: expect.stringContaining('Story phase is "planned", expected "executing"'),
      after: ['planned', true, ''],
    };
    expect(revision).toEqual(want);
    expect(malformed).toEqual(want);
  });

  it('a failed note write makes no commit and leaves the note clean', async () => {
    bindServerTo(root);
    const head = headOf(root);
    const file = path.join(root, STORY_NOTE);
    const real = fs.promises.writeFile;
    let hits = 0;
    const spy = vi.spyOn(fs.promises, 'writeFile').mockImplementation(async (p, ...rest) => {
      if (String(p) === file && hits++ === 0) {
        fs.writeFileSync(file, 'partial');
        throw new Error('disk full');
      }
      return real(p, ...rest);
    });
    let res;
    try {
      res = await refine('acknowledge_multi_file');
    } finally {
      spy.mockRestore();
    }
    expect(hits).toBeGreaterThan(0);
    expect(res).toMatchObject({ ok: false, noteRestored: true });
    expect(res).not.toHaveProperty('commitOk');
    expect(headOf(root)).toBe(head);
    expect(statusOf(root, STORY_NOTE)).toBe('');
  });

  it('an ok apply that changed the note commits only the note and leaves it clean', async () => {
    bindServerTo(root);
    const before = seedUserWork(root);
    installHook(root, rewriteAndAdd(STORY_NOTE));
    const res = await refine('acknowledge_multi_file');
    expect(res).toMatchObject({ ok: true, commitOk: true, noteClean: true });
    expect(res.commitId).toBe(headOf(root));
    expect(headText(root, STORY_NOTE)).toContain('multiFileAcknowledged');
    expect(git(root, 'show', '--name-only', '--format=', 'HEAD').trim()).toBe(STORY_NOTE);
    expect(statusOf(root, STORY_NOTE)).toBe('');
    expect(userWork(root)).toEqual(before);
  });

  it('a failing hook reports the commit error and keeps the applied text on disk', async () => {
    bindServerTo(root);
    const entry = indexOf(root, STORY_NOTE);
    const head = headOf(root);
    installHook(root, FAIL);
    const res = await refine('acknowledge_multi_file');
    expect(res).toMatchObject({ ok: true, commitOk: false });
    expect(res.commitError).toMatch(/commit failed/);
    expect(headOf(root)).toBe(head);
    expect(indexOf(root, STORY_NOTE)).toBe(entry);
    expect(read(root, STORY_NOTE)).toContain('multiFileAcknowledged');
  });

  it('a commit helper that throws keeps the apply result and reports the error', async () => {
    bindServerTo(root);
    const head = headOf(root);
    control.throwNext = true;
    const res = await refine('acknowledge_multi_file');
    expect(res).toMatchObject({ ok: true, commitOk: false });
    expect(res.commitError).toMatch(/helper threw/);
    expect(headOf(root)).toBe(head);
    expect(read(root, STORY_NOTE)).toContain('multiFileAcknowledged');
  });

  it('an apply that changes nothing makes no commit and adds no commit field', async () => {
    bindServerTo(root);
    const head = headOf(root);
    const text = read(root, STORY_NOTE);
    const res = await refine('fix_duplicate_frontmatter');
    expect(res.ok).toBe(false);
    expect(res).not.toHaveProperty('commitOk');
    expect(headOf(root)).toBe(head);
    expect(read(root, STORY_NOTE)).toBe(text);
  });
});

describe('research agent note tools', SUITE, () => {
  it('create, edit and update return noteClean false and the path', async () => {
    bindServerTo(root);
    const rel = 'notes/research.probe.md';
    const { tools } = createResearchAgent({ projectId: PROJECT_ID, query: 'q', projectRoot: root });
    const run = (name, input) => tools.find((t) => t.name === name).execute({ filename: 'research.probe', ...input });
    installHook(root, rewrite(rel));
    const dirty = { ok: true, commitOk: true, noteClean: false, dirtyPaths: [rel] };
    expect(await run('dendron_create_note', { title: 'Probe', body: 'one' })).toMatchObject(dirty);
    expect(await run('dendron_edit_note', { body: 'two' })).toMatchObject(dirty);
    expect(await run('dendron_update_field', { field: 'title', value: 'Changed' })).toMatchObject(dirty);
  });
});

describe('inbox accept', SUITE, () => {
  it('returns noteClean false and the path under a hook that rewrites without adding', async () => {
    seedInbox(root);
    installHook(root, rewrite(ACCEPTED));
    const res = await accept();
    expect(res).toMatchObject({ ok: true, commitOk: true, noteClean: false, dirtyPaths: [ACCEPTED] });
    expect(read(root, ACCEPTED)).toMatch(/formatted\n$/);
  });

  it('returns the commitWarning of the commit', async () => {
    seedInbox(root);
    const res = await accept(async (args) => ({ ...(await commitAndEmbedNote(args)), commitWarning: 'check this' }));
    expect(res.ok).toBe(true);
    expect(res.commitWarning).toBe('check this');
  });

  it('accepts a commit that is below HEAD', async () => {
    seedInbox(root);
    let landed;
    const res = await accept(async (args) => {
      landed = await commitAndEmbedNote(args);
      git(root, 'commit', '-q', '--allow-empty', '-m', 'later');
      return landed;
    });
    expect(landed.commitId).not.toBe(headOf(root));
    expect(res).toMatchObject({ ok: true, commitOk: true, commit: landed.commitId });
    expect(fs.existsSync(path.join(root, ACCEPTED))).toBe(true);
  });

  it('keeps the target when the landed commit has no id', async () => {
    seedInbox(root);
    const res = await accept(async (args) => {
      const { commitId, ...rest } = await commitAndEmbedNote(args);
      return rest;
    });
    expect(res).toMatchObject({ ok: false, reason: 'commit_not_observed', writeOk: true });
    expect(read(root, ACCEPTED)).toBe(headText(root, ACCEPTED));
    expect(statusOf(root, ACCEPTED)).toBe('');
  });

  it('keeps the target and the index when HEAD cannot be read', async () => {
    seedInbox(root);
    const headFile = path.join(root, '.git', 'HEAD');
    let res;
    try {
      res = await accept(async () => {
        git(root, 'add', '--', ACCEPTED);
        fs.renameSync(headFile, `${headFile}.away`);
        return { ok: false, writeOk: true, commitOk: false, commitError: 'outcome unknown', noteClean: null };
      });
    } finally {
      if (fs.existsSync(`${headFile}.away`)) fs.renameSync(`${headFile}.away`, headFile);
    }
    expect(res).toMatchObject({ ok: false, reason: 'commit_not_observed', writeOk: true });
    expect(fs.existsSync(path.join(root, ACCEPTED))).toBe(true);
    expect(stagedText(root, ACCEPTED)).toBe(read(root, ACCEPTED));
  });

  const notObserved = { ok: false, reason: 'commit_not_observed' };
  const refusedCommit = { ok: false, writeOk: true, commitOk: false, commitError: 'commit failed: stub' };
  const targetExists = () => fs.existsSync(path.join(root, ACCEPTED));
  const stageOtherNow = () => {
    const blob = gitWith({ input: OTHER }, root, 'hash-object', '-w', '--stdin').trim();
    git(root, 'update-index', '--add', '--cacheinfo', `100644,${blob},${ACCEPTED}`);
  };
  const tidy = () => {
    clearFlags();
    git(root, 'update-index', '--force-remove', '--', ACCEPTED);
    fs.rmSync(path.join(root, ACCEPTED), { recursive: true, force: true });
  };

  it('writes nothing when the target has an index entry or a first read fails', async () => {
    seedInbox(root);
    stageOtherNow();
    expect(await accept()).toMatchObject({ ok: false, reason: 'target_exists' });
    expect(targetExists()).toBe(false);
    expect(stagedText(root, ACCEPTED)).toBe(OTHER);
    tidy();
    useStandIn();
    flag('always-ls-files');
    expect(await accept()).toMatchObject({ ...notObserved, writeOk: false });
    expect(targetExists()).toBe(false);
    clearFlags();
    breakBranch(root);
    expect(await accept()).toMatchObject({ ...notObserved, writeOk: false });
    expect(targetExists()).toBe(false);
    expect(indexOf(root, ACCEPTED)).toBe('');
  });

  it('keeps the file when its index entry is not ours or a cleanup step fails', async () => {
    seedInbox(root);
    const kept = { ...notObserved, writeOk: true };
    const other = await accept(async () => {
      stageOtherNow();
      return refusedCommit;
    });
    expect(other).toMatchObject(kept);
    expect(targetExists()).toBe(true);
    expect(stagedText(root, ACCEPTED)).toBe(OTHER);
    tidy();
    useStandIn();
    const noUnstage = await accept(async () => {
      git(root, 'add', '--', ACCEPTED);
      flagAll(['rm', ...INDEX_WRITES]);
      return refusedCommit;
    });
    expect(noUnstage).toMatchObject(kept);
    expect(stagedText(root, ACCEPTED)).toBe(read(root, ACCEPTED));
    tidy();
    const noRead = await accept(async () => {
      git(root, 'add', '--', ACCEPTED);
      flag('always-ls-files');
      return refusedCommit;
    });
    expect(noRead).toMatchObject(kept);
    expect(stagedText(root, ACCEPTED)).toBe(read(root, ACCEPTED));
    tidy();
    const noDelete = await accept(async () => {
      fs.rmSync(path.join(root, ACCEPTED));
      fs.mkdirSync(path.join(root, ACCEPTED));
      return refusedCommit;
    });
    expect(noDelete).toMatchObject(kept);
    expect(targetExists()).toBe(true);
  });

  it('keeps the file when the helper says the commit landed or may have', async () => {
    seedInbox(root);
    const kept = { ...notObserved, writeOk: true };
    expect(await accept(async () => ({ ok: true, writeOk: true, commitOk: true }))).toMatchObject(kept);
    expect(targetExists()).toBe(true);
    tidy();
    expect(await accept(async () => ({ ok: true, writeOk: true, commitOk: true, commitId: headOf(root) }))).toMatchObject(kept);
    expect(targetExists()).toBe(true);
    tidy();
    expect(await accept(async () => ({ ...refusedCommit, noteClean: null }))).toMatchObject(kept);
    expect(targetExists()).toBe(true);
  });

  it('when the commit function throws HEAD decides', async () => {
    seedInbox(root);
    const before = await accept(async () => { throw new Error('thrown early'); });
    expect(before).toMatchObject({ ...notObserved, writeOk: false });
    expect(targetExists()).toBe(false);
    expect(indexOf(root, ACCEPTED)).toBe('');
    const after = await accept(async (args) => {
      await commitAndEmbedNote(args);
      throw new Error('thrown late');
    });
    expect(after).toMatchObject({ ...notObserved, writeOk: true });
    expect(read(root, ACCEPTED)).toBe(headText(root, ACCEPTED));
    expect(statusOf(root, ACCEPTED)).toBe('');
  });

  it('works on a working branch with no commits', async () => {
    seedInbox(root);
    git(root, 'symbolic-ref', 'HEAD', 'refs/heads/feature/empty');
    git(root, 'read-tree', '--empty');
    installHook(root, FAIL);
    const onEmpty = { workingBranch: 'feature/empty' };
    const failed = await accept(undefined, onEmpty);
    expect(failed).toMatchObject({ ...notObserved, writeOk: false });
    expect(targetExists()).toBe(false);
    expect(indexOf(root)).toBe('');
    removeHook(root);
    const res = await accept(undefined, onEmpty);
    expect(res).toMatchObject({ ok: true, commitOk: true, commit: headOf(root) });
    expect(git(root, 'ls-tree', '-r', '--name-only', 'HEAD').trim()).toBe(ACCEPTED);
    expect(statusOf(root, ACCEPTED)).toBe('');
  });

  it('a failed accept under an inherited index leaves no staged leftover and that index unchanged', async () => {
    seedInbox(root);
    const before = seedUserWork(root);
    const wholeIndex = indexOf(root);
    const foreign = foreignIndex(root);
    const bytes = fs.readFileSync(foreign).toString('hex');
    installHook(root, FAIL);
    const res = await withInheritedIndex(foreign, () => accept());
    expect(res).toMatchObject({ ok: false, reason: 'commit_not_observed' });
    expect(fs.existsSync(path.join(root, ACCEPTED))).toBe(false);
    expect(indexOf(root)).toBe(wholeIndex);
    expect(fs.readFileSync(foreign).toString('hex')).toBe(bytes);
    expect(userWork(root)).toEqual(before);
  });
});
