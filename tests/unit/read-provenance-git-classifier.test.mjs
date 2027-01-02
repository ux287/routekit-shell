// backlog.fix.read-provenance-git-content-exemption
// Spawns the canonical enforce-read-provenance hook with Bash git commands
// against a fresh temp project and asserts exit status and provenance-blocks.log.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isOffRailSession, committedDeployedHook } from '../helpers/off-rail-deployed-hooks.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const HOOK_REL = path.join('hooks', 'read', 'enforce-read-provenance.mjs');
const CANONICAL = path.join(REPO_ROOT, 'packages', HOOK_REL);
const DEPLOYED = path.join(REPO_ROOT, '.routekit', HOOK_REL);
const TEMPLATE = path.join(REPO_ROOT, 'templates', 'generic', '.routekit', HOOK_REL);

const BLOCK_POLICY =
  'provenance_enforcement:\n  enabled: true\n  mode: block\n  strict_rag_paths:\n    - /notes/\n  runtime_paths:\n    - package.json\n';
const WARN_POLICY = BLOCK_POLICY.replace('mode: block', 'mode: warn');
const DISABLED_POLICY = BLOCK_POLICY.replace('enabled: true', 'enabled: false');

const CONTENT_READS = [
  'git show HEAD:CLAUDE.md',
  'git show HEAD',
  'git cat-file -p HEAD:CLAUDE.md',
  'git blame CLAUDE.md',
  'git grep foo',
  'git diff',
  'git diff HEAD~1 -- CLAUDE.md',
  'git diff --cached',
  'git log -p',
  'git log -p -- CLAUDE.md',
  'git log -L 1,5:CLAUDE.md',
  'git -C . show HEAD:CLAUDE.md',
  'git --no-pager show HEAD:CLAUDE.md',
  '  git show HEAD:CLAUDE.md',
];

const HISTORY_LISTINGS = [
  'git log',
  'git log --oneline -5',
  'git log --format="%h (%s)"',
  'git log --stat',
  'git whatchanged',
  'git shortlog -sn',
  'git reflog',
  'git rev-list HEAD',
  'git rev-parse HEAD',
  'git rev-parse --short HEAD',
  'git branch -v',
  'git branch -vv',
  'git stash list',
  'git describe',
  'git for-each-ref',
  'git show-ref',
  'git cherry -v',
  'git show-branch',
  'git diff --stat',
  'git diff --name-only main...HEAD',
  'git diff --name-status',
  'git status -v',
  'git add -p',
  'git -C . log --oneline',
  'git --no-pager log --oneline',
  'git lg',
];

const NO_PATH_READS = [
  'git show HEAD',
  'git grep foo',
  'git diff',
  'git diff --cached',
  'git log -p',
  'git log --oneline -5',
  'git whatchanged',
  'git rev-parse HEAD',
  'git stash list',
];

const PATH_READS = [
  'git show HEAD:CLAUDE.md',
  'git cat-file -p HEAD:CLAUDE.md',
  'git blame CLAUDE.md',
  'git diff HEAD~1 -- CLAUDE.md',
  'git log -p -- CLAUDE.md',
];

const EXEMPT = [
  'git status',
  'git status --porcelain',
  'git status --short',
  'git branch',
  'git branch --list',
  'git branch --show-current',
  'git branch -a',
  'git branch -r',
  'git rev-parse --abbrev-ref HEAD',
  'git rev-parse --show-toplevel',
  'git rev-parse --is-inside-work-tree',
  'git -C . status',
  'git commit -m x',
  'git push',
];

const CHAINED = ['git status && cat notes/x.md', 'git status; cat notes/x.md', 'git status > out.txt'];

let root;

function writePolicy(text) {
  fs.mkdirSync(path.join(root, '.routekit'), { recursive: true });
  fs.writeFileSync(path.join(root, '.routekit', 'read-policy.yaml'), text, 'utf8');
}

function writeOutageBreadcrumb() {
  const dir = path.join(root, '.rks', 'telemetry');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'research-agent-outage.json'),
    JSON.stringify({ timestamp: new Date().toISOString(), category: 'server_5xx' }),
    'utf8',
  );
}

function runHook(command, extraEnv = {}) {
  const r = spawnSync(process.execPath, [CANONICAL], {
    input: JSON.stringify({ tool_name: 'Bash', tool_input: { command }, session_id: `rpg-${randomUUID()}` }),
    env: { ...process.env, CLAUDE_PROJECT_DIR: root, ROUTEKIT_PROJECT_ROOT: root, RKS_GUARDRAILS: '', ...extraEnv },
    encoding: 'utf8',
    timeout: 15_000,
  });
  return { status: r.status, stderr: r.stderr || '' };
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

// Returns { problem, entry }. problem is null when the command exited 2 and appended exactly one
// provenance-blocks.log entry with tool Bash(read) and allowed false. Tests collect problems in
// their loop and assert once after it (no assertion lives inside an iteration body).
function checkBlockedRead(cmd) {
  resetLog();
  const r = runHook(cmd);
  const entries = blockEntries();
  if (r.status !== 2) return { problem: `${cmd}: exit ${r.status}, expected 2`, entry: null };
  if (entries.length !== 1) return { problem: `${cmd}: ${entries.length} log entries, expected 1`, entry: null };
  if (entries[0].tool !== 'Bash(read)') return { problem: `${cmd}: tool ${entries[0].tool}, expected Bash(read)`, entry: entries[0] };
  if (entries[0].allowed !== false) return { problem: `${cmd}: allowed ${entries[0].allowed}, expected false`, entry: entries[0] };
  return { problem: null, entry: entries[0] };
}

function blockedReadProblems(cmds) {
  const problems = [];
  for (const cmd of cmds) {
    const { problem } = checkBlockedRead(cmd);
    if (problem) problems.push(problem);
  }
  return problems;
}

function exitProblems(cmds, expectedStatus, extraEnv = {}) {
  const problems = [];
  for (const cmd of cmds) {
    const r = runHook(cmd, extraEnv);
    if (r.status !== expectedStatus) problems.push(`${cmd}: exit ${r.status}, expected ${expectedStatus}`);
  }
  return problems;
}

const ALL_READS = [...CONTENT_READS, ...HISTORY_LISTINGS];

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'rks-rpg-'));
  fs.writeFileSync(path.join(root, 'CLAUDE.md'), '# fixture\n', 'utf8');
  fs.writeFileSync(path.join(root, 'package.json'), '{}\n', 'utf8');
  fs.mkdirSync(path.join(root, 'notes'), { recursive: true });
  fs.writeFileSync(path.join(root, 'notes', 'x.md'), 'a\n', 'utf8');
  writePolicy(BLOCK_POLICY);
});

afterEach(() => {
  if (root) fs.rmSync(root, { recursive: true, force: true });
});

describe('read-provenance git classifier', () => {
  it('blocks every content-printing git command as a Bash read (AC1)', () => {
    expect(CONTENT_READS.length).toBeGreaterThan(0);
    expect(blockedReadProblems(CONTENT_READS)).toEqual([]);
  });

  it('blocks every commit-history listing as a Bash read (AC1b)', () => {
    expect(HISTORY_LISTINGS.length).toBeGreaterThan(0);
    expect(blockedReadProblems(HISTORY_LISTINGS)).toEqual([]);
  });

  it('blocks git reads with no extractable path instead of exiting 0 (AC2)', () => {
    const problems = [];
    for (const cmd of NO_PATH_READS) {
      const { problem, entry } = checkBlockedRead(cmd);
      if (problem) problems.push(problem);
      else if (typeof entry.path !== 'string' || entry.path.length === 0) problems.push(`${cmd}: logged path ${JSON.stringify(entry.path)}`);
    }
    expect(NO_PATH_READS.length).toBeGreaterThan(0);
    expect(problems).toEqual([]);
  });

  it('logs the file path for path-carrying git reads (AC3)', () => {
    const problems = [];
    for (const cmd of PATH_READS) {
      const { problem, entry } = checkBlockedRead(cmd);
      if (problem) problems.push(problem);
      else if (entry.path !== 'CLAUDE.md') problems.push(`${cmd}: logged path ${JSON.stringify(entry.path)}, expected CLAUDE.md`);
    }
    expect(PATH_READS.length).toBeGreaterThan(0);
    expect(problems).toEqual([]);
  });

  it('allows a git content read of a runtime_paths file (AC4)', () => {
    const r = runHook('git show HEAD:package.json');
    expect(r.status).toBe(0);
  });

  it('exempts only the closed no-history and write-verb sets (AC5)', () => {
    resetLog();
    expect(EXEMPT.length).toBeGreaterThan(0);
    expect(exitProblems(EXEMPT, 0)).toEqual([]);
    expect(blockEntries()).toHaveLength(0);
  });

  it('does not let a git prefix hide a chained read, edit or write (AC6)', () => {
    const problems = [];
    for (const cmd of CHAINED) {
      resetLog();
      const r = runHook(cmd);
      const count = blockEntries().length;
      if (r.status !== 2 || count !== 1) problems.push(`${cmd}: exit ${r.status}, ${count} log entries; expected exit 2 and 1 entry`);
    }
    expect(CHAINED.length).toBeGreaterThan(0);
    expect(problems).toEqual([]);
  });

  it('still blocks every content-printing git read when RKS_GUARDRAILS is off: the environment is not an off switch', () => {
    expect(CONTENT_READS.length).toBeGreaterThan(0);
    expect(exitProblems(CONTENT_READS, 2, { RKS_GUARDRAILS: 'off' })).toEqual([]);
  });

  it('passes every git read through when enforcement is disabled (AC7)', () => {
    writePolicy(DISABLED_POLICY);
    expect(ALL_READS.length).toBeGreaterThan(0);
    expect(exitProblems(ALL_READS, 0)).toEqual([]);
  });

  it('exits 0 for every git read in warn mode (AC7)', () => {
    writePolicy(WARN_POLICY);
    expect(ALL_READS.length).toBeGreaterThan(0);
    expect(exitProblems(ALL_READS, 0)).toEqual([]);
  });

  it('applies the research-agent outage fallthrough to git reads but not to a chained edit (AC8)', () => {
    writeOutageBreadcrumb();
    expect(runHook('git show HEAD:CLAUDE.md').status).toBe(0);
    expect(runHook('git log && sed -i s/a/b/ notes/x.md').status).toBe(2);
  });

  it('classifies every op of a multi-op command and blocks when any op is not allowed (AC11)', () => {
    resetLog();
    expect(runHook('git log && cat notes/x.md').status).toBe(2);
    const twoReads = blockEntries();
    expect(twoReads).toHaveLength(2);
    expect(twoReads.map((e) => e.tool)).toEqual(['Bash(read)', 'Bash(read)']);
    expect(twoReads.map((e) => e.allowed)).toEqual([false, false]);

    resetLog();
    expect(runHook('git status && git log --oneline').status).toBe(2);
    const gitOnly = blockEntries();
    expect(gitOnly).toHaveLength(1);
    expect(gitOnly[0].tool).toBe('Bash(read)');
    expect(gitOnly[0].allowed).toBe(false);
  });

  it('applies the outage fallthrough to a multi-op command only when every blocked op is a read (AC11)', () => {
    writeOutageBreadcrumb();
    expect(runHook('git log && cat notes/x.md').status).toBe(0);

    resetLog();
    expect(runHook('git log && sed -i s/a/b/ notes/x.md').status).toBe(2);
    const mixed = blockEntries();
    expect(mixed).toHaveLength(2);
    expect(mixed.map((e) => e.tool).sort()).toEqual(['Bash(edit)', 'Bash(read)']);
    expect(mixed.map((e) => e.allowed)).toEqual([false, false]);
  });

  it('keeps the template copy byte-identical to the canonical hook (AC10)', () => {
    const canonical = fs.readFileSync(CANONICAL);
    expect(canonical.length).toBeGreaterThan(0);
    expect(fs.readFileSync(TEMPLATE).equals(canonical)).toBe(true);
  });

  // [process] requirement, run after rks_guardrails_on. While an off-rail session (isOffRailSession; CI is
  // not consulted) has relocated the read tier (hooks.bak/read present), the live copy is absent and the
  // relocated copy must be exactly HEAD's committed deployed copy; in every other state, CI included, the
  // deployed copy must be byte-identical to the canonical hook.
  // @see backlog.fix.offrail-deployed-hook-witnesses-session-state
  it('keeps the deployed copy byte-identical to the canonical hook outside an off-rail session (AC10 process)', () => {
    const bakRead = path.join(REPO_ROOT, '.routekit', 'hooks.bak', 'read');
    const offRail = fs.existsSync(bakRead) && isOffRailSession(REPO_ROOT);
    if (offRail) {
      expect(fs.existsSync(DEPLOYED)).toBe(false);
      expect(fs.readFileSync(path.join(bakRead, 'enforce-read-provenance.mjs')).equals(committedDeployedHook(REPO_ROOT, 'read/enforce-read-provenance.mjs'))).toBe(true);
    } else {
      expect(fs.readFileSync(DEPLOYED).equals(fs.readFileSync(CANONICAL))).toBe(true);
    }
  });
});
