// backlog.fix.read-provenance-git-wrapped-nested-invocation
// Spawns the canonical enforce-read-provenance hook with Bash commands whose git invocation is
// wrapped, substituted or inside a quoted command string, and asserts exit status and
// provenance-blocks.log entries.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const HOOK_REL = path.join('hooks', 'read', 'enforce-read-provenance.mjs');
const CANONICAL = path.join(REPO_ROOT, 'packages', HOOK_REL);
const TEMPLATE = path.join(REPO_ROOT, 'templates', 'generic', '.routekit', HOOK_REL);
const GIT_TARGET = 'git-output:history';

const BLOCK_POLICY =
  'provenance_enforcement:\n  enabled: true\n  mode: block\n  strict_rag_paths:\n    - /notes/\n  runtime_paths:\n    - package.json\n';

const WRAPPED = [
  'env git log',
  'env GIT_PAGER=cat git log',
  'sudo git log',
  'sudo -u root git show HEAD',
  'nice -n 5 git log',
  'nohup git log',
  'timeout 5 git log',
  'xargs git show',
  'echo HEAD | xargs git show',
  'find . -exec git log {} \\;',
  '/usr/bin/git log',
];

const SUBSTITUTED = [
  'echo $(git show HEAD:notes/x.md)',
  'echo `git log`',
  'diff <(git show HEAD:a) b',
  'x=$(git log)',
  'x=$(git log) && echo ok',
];

const OFF_COMMAND_WORD_EXEMPT_LOOKING = [
  'sudo git status',
  'env git status',
  'echo $(git rev-parse --abbrev-ref HEAD)',
  '/usr/bin/git status',
];

const QUOTED_HISTORY = [
  "sh -c 'git log'",
  'eval "git log"',
  "ssh host 'git log'",
  "watch 'git log'",
  "bash -c 'echo $(git log)'",
];

const COMMAND_WORD_EXEMPT = [
  'git status',
  'git branch',
  'git branch --show-current',
  'git rev-parse --abbrev-ref HEAD',
  'git rev-parse --show-toplevel',
  'git add x.txt',
  'git commit -m msg',
  'git push',
  'git stash',
  'bash -c "git status"',
];

let root;

function runHook(command) {
  const r = spawnSync(process.execPath, [CANONICAL], {
    input: JSON.stringify({ tool_name: 'Bash', tool_input: { command }, session_id: `rpw-${randomUUID()}` }),
    env: { ...process.env, CLAUDE_PROJECT_DIR: root, ROUTEKIT_PROJECT_ROOT: root, RKS_GUARDRAILS: '' },
    encoding: 'utf8',
    timeout: 15_000,
  });
  return { status: r.status, error: r.error, stderr: r.stderr || '' };
}

function blockEntries() {
  const log = path.join(root, '.routekit', 'telemetry', 'provenance-blocks.log');
  if (!fs.existsSync(log)) return [];
  return fs
    .readFileSync(log, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

function resetLog() {
  fs.rmSync(path.join(root, '.routekit', 'telemetry', 'provenance-blocks.log'), { force: true });
}

// Runs cmd and returns { problem, entries }. problem is null when the hook exited 2 and appended a
// Bash(read) entry with the expected path. Problems are collected and asserted once per test.
function checkBlockedReadOf(cmd, expectedPath) {
  resetLog();
  const r = runHook(cmd);
  const entries = blockEntries();
  if (r.status !== 2) return { problem: `${cmd}: exit ${r.status}, expected 2`, entries };
  const hit = entries.some((e) => e.tool === 'Bash(read)' && e.path === expectedPath);
  if (!hit) return { problem: `${cmd}: no Bash(read) entry for ${expectedPath} in ${JSON.stringify(entries)}`, entries };
  return { problem: null, entries };
}

function blockedReadProblems(cmds, expectedPath) {
  const problems = [];
  for (const cmd of cmds) {
    const { problem } = checkBlockedReadOf(cmd, expectedPath);
    if (problem) problems.push(problem);
  }
  return problems;
}

function passProblems(cmds) {
  const problems = [];
  for (const cmd of cmds) {
    resetLog();
    const r = runHook(cmd);
    const entries = blockEntries();
    if (r.status !== 0) problems.push(`${cmd}: exit ${r.status}, expected 0`);
    if (entries.length !== 0) problems.push(`${cmd}: ${entries.length} log entries, expected 0`);
  }
  return problems;
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'rks-rpw-'));
  fs.writeFileSync(path.join(root, 'CLAUDE.md'), '# fixture\n', 'utf8');
  fs.writeFileSync(path.join(root, 'package.json'), '{}\n', 'utf8');
  fs.mkdirSync(path.join(root, 'notes'), { recursive: true });
  fs.writeFileSync(path.join(root, 'notes', 'x.md'), 'a\n', 'utf8');
  fs.mkdirSync(path.join(root, '.routekit'), { recursive: true });
  fs.writeFileSync(path.join(root, '.routekit', 'read-policy.yaml'), BLOCK_POLICY, 'utf8');
});

afterEach(() => {
  if (root) fs.rmSync(root, { recursive: true, force: true });
});

describe('read-provenance wrapped and nested git', () => {
  it('blocks a git invocation after a wrapper command as a git-output:history read (AC1)', () => {
    expect(blockedReadProblems(WRAPPED, GIT_TARGET)).toEqual([]);
  });

  it('blocks a git invocation inside a command or process substitution (AC2)', () => {
    expect(blockedReadProblems(SUBSTITUTED, GIT_TARGET)).toEqual([]);
  });

  it('never exempts a git word that is not the segment command word (AC3)', () => {
    expect(blockedReadProblems(OFF_COMMAND_WORD_EXEMPT_LOOKING, GIT_TARGET)).toEqual([]);
  });

  it('does not let a wrapped git borrow a path from the outer command (AC3)', () => {
    const { problem, entries } = checkBlockedReadOf('echo $(git log -p) -- package.json', GIT_TARGET);
    expect(problem).toBeNull();
    expect(entries.filter((e) => e.tool === 'Bash(read)' && e.path === 'package.json')).toEqual([]);
  });

  it('classifies a quoted command string carrying a git path read (AC4)', () => {
    expect(blockedReadProblems(['bash -c "git show HEAD:notes/x.md"'], 'notes/x.md')).toEqual([]);
  });

  it('classifies quoted command strings carrying a git history read (AC4)', () => {
    expect(blockedReadProblems(QUOTED_HISTORY, GIT_TARGET)).toEqual([]);
  });

  it('fails closed on a quoted command string with unbalanced inner quoting (rule 3)', () => {
    expect(blockedReadProblems([`bash -c "echo 'git log"`], GIT_TARGET)).toEqual([]);
  });

  it('bounds recursion into nested quoted strings and still fails closed (AC5)', () => {
    let cmd = 'git log';
    for (let level = 0; level < 6; level++) cmd = 'bash -c ' + JSON.stringify(cmd);
    resetLog();
    const r = runHook(cmd);
    const entries = blockEntries();
    expect(r.error).toBeUndefined();
    expect(r.status).toBe(2);
    expect(entries.some((e) => e.tool === 'Bash(read)' && e.path === GIT_TARGET)).toBe(true);
  });

  it('leaves command-word git classification unchanged (AC6)', () => {
    expect(passProblems(COMMAND_WORD_EXEMPT)).toEqual([]);
  });

  it('does not treat words that merely contain git as git words (AC7)', () => {
    expect(passProblems(['echo gitlab .gitignore digit git-lfs'])).toEqual([]);
  });

  it('keeps the template copy byte-identical to the canonical hook (AC8)', () => {
    expect(fs.readFileSync(TEMPLATE).equals(fs.readFileSync(CANONICAL))).toBe(true);
  });
});
