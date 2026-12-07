/**
 * backlog.feat.detect-project-test-runner — Stage 5 (routekit doctor prints Check 12; ARCH round 2, item 5).
 *
 * Spawns the real packages/cli/bin/routekit.js `doctor` command under a node --import preload whose
 * resolve hook replaces ../src/project/doctor.mjs, for routekit.js only, with a stub runDoctor that
 * returns crafted childTestRunner and nonRecoverable entries (pattern:
 * tests/integration/doctor-prompt-drift-cli.test.mjs). This reaches shapes a real fixture cannot
 * produce on demand (a failed detection, a pinned child, an entry of no known shape) while asserting
 * on the CLI's actual stdout.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SPAWN_TIMEOUT = 90_000;
const TEST_TIMEOUT = 120_000;
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../..');
const CLI = path.join(REPO_ROOT, 'packages/cli/bin/routekit.js');

// childTestRunner is set only when STUB_CHILD_TEST_RUNNER is present, so one test runs a findings
// object that has no childTestRunner key at all.
const STUB_DOCTOR = [
  'export async function runDoctor() {',
  "  const extra = process.env.STUB_CHILD_TEST_RUNNER ? { childTestRunner: JSON.parse(process.env.STUB_CHILD_TEST_RUNNER) } : {};",
  "  const nonRecoverable = JSON.parse(process.env.STUB_NON_RECOVERABLE || '[]');",
  '  return {',
  '    exitCode: 0,',
  '    findings: {',
  '      shellTemplateDrift: { ok: true, issues: [] },',
  '      childHooksDrift: [], childHookRegistration: [], childPermissionAllow: [],',
  '      childMcpPointer: [], childRegistryPresence: [], childSchemaVersion: [],',
  '      childRuntimeGitignore: [], childTrackedRuntimeArtifacts: [], childContentOnlyPrePush: [],',
  '      childPromptDrift: [],',
  '      ...extra,',
  '      nonRecoverable, appliedFixers: [], succeeded: 0, failed: 0,',
  '    },',
  '  };',
  '}',
  '',
].join('\n');

const HOOKS = [
  "const STUB = new URL('./stub-doctor.mjs', import.meta.url).href;",
  'export async function resolve(specifier, context, nextResolve) {',
  '  const resolved = await nextResolve(specifier, context);',
  "  const fromCli = typeof context.parentURL === 'string' && context.parentURL.endsWith('/packages/cli/bin/routekit.js');",
  "  if (fromCli && resolved.url.endsWith('/packages/cli/src/project/doctor.mjs')) {",
  '    return { url: STUB, shortCircuit: true };',
  '  }',
  '  return resolved;',
  '}',
  '',
].join('\n');

const PRELOAD = [
  "import { register } from 'node:module';",
  "register('./hooks.mjs', import.meta.url);",
  '',
].join('\n');

let tmp;
let shell;
let preload;

beforeAll(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'doctor-test-runner-cli-'));
  const stubDir = path.join(tmp, 'stub');
  fs.mkdirSync(stubDir, { recursive: true });
  fs.writeFileSync(path.join(stubDir, 'stub-doctor.mjs'), STUB_DOCTOR);
  fs.writeFileSync(path.join(stubDir, 'hooks.mjs'), HOOKS);
  preload = path.join(stubDir, 'preload.mjs');
  fs.writeFileSync(preload, PRELOAD);
  // Minimum shell layout, as in tests/integration/doctor-prompt-drift-cli.test.mjs.
  shell = path.join(tmp, 'shell');
  fs.mkdirSync(path.join(shell, 'packages', 'hooks'), { recursive: true });
  fs.mkdirSync(path.join(shell, 'templates', 'generic', '.routekit', 'hooks'), { recursive: true });
  fs.mkdirSync(path.join(shell, 'projects'), { recursive: true });
  fs.mkdirSync(path.join(shell, '.routekit', 'hooks'), { recursive: true });
});

afterAll(() => {
  if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
});

/** entries === null leaves childTestRunner out of the stub's findings. */
function runCli(entries, nonRecoverable = []) {
  const env = {
    ...process.env,
    ROUTEKIT_SHELL_ROOT: shell,
    ROUTEKIT_PROJECT_ID: 'routekit-shell-core',
    STUB_NON_RECOVERABLE: JSON.stringify(nonRecoverable),
  };
  delete env.STUB_CHILD_TEST_RUNNER;
  if (entries !== null) env.STUB_CHILD_TEST_RUNNER = JSON.stringify(entries);
  const r = spawnSync(process.execPath, ['--import', pathToFileURL(preload).href, CLI, 'doctor', '--dry-run'], {
    cwd: shell,
    encoding: 'utf8',
    timeout: SPAWN_TIMEOUT,
    env,
  });
  expect(r.error).toBeUndefined();
  return r;
}

const outLines = (r) => (r.stdout || '').split('\n').map((l) => l.trim());
const runnerLines = (r) => outLines(r).filter((l) => l.includes(': test runner:'));

describe('routekit doctor — Check 12 test runner rendering (stubbed runDoctor)', () => {
  it('prints a skipped entry as skipped with its reason', () => {
    const r = runCli([{ id: 'routekit-shell-core', skipped: true, reason: 'the shell itself, not a child' }]);
    expect(runnerLines(r), r.stdout).toEqual(['child routekit-shell-core: test runner: skipped — the shell itself, not a child']);
  }, TEST_TIMEOUT);

  it('prints a failed detection as detection FAILED with its error, and none of its lines', () => {
    const r = runCli([{ id: 'c-fail', ok: false, outcomes: [], lines: ['Test runner detection failed: boom'], error: 'boom' }]);
    expect(runnerLines(r), r.stdout).toEqual(['child c-fail: test runner: detection FAILED — boom']);
  }, TEST_TIMEOUT);

  it('prints one line per result line, plus a not-stored line for dry_run and not_managed only', () => {
    const r = runCli([
      { id: 'c-ok', ok: true, lines: ['project root: mocha found', 'second line'] },
      { id: 'c-dry', ok: true, lines: ['project root: vitest found'], notStoredReason: 'dry_run' },
      { id: 'c-pin', ok: true, lines: ['project root: no test runner found'], notStoredReason: 'not_managed' },
      { id: 'c-ign', ok: true, lines: ['project root: pytest found', 'not stored: the .gitignore does not cover the record'], notStoredReason: 'not_ignored' },
    ]);
    expect(runnerLines(r), r.stdout).toEqual([
      'child c-ok: test runner: project root: mocha found',
      'child c-ok: test runner: second line',
      'child c-dry: test runner: project root: vitest found',
      'child c-dry: test runner: not stored (dry run)',
      'child c-pin: test runner: project root: no test runner found',
      'child c-pin: test runner: not stored (pinned to another shell)',
      'child c-ign: test runner: project root: pytest found',
      'child c-ign: test runner: not stored: the .gitignore does not cover the record',
    ]);
  }, TEST_TIMEOUT);

  it('prints each issueText after that entry\'s lines, indented, before its not-stored line (ship review item 1)', () => {
    const r = runCli([
      {
        id: 'c-uns',
        ok: true,
        lines: ['project root: mocha found, but rks cannot read its test results yet.'],
        issueTexts: [{ folder: '.', runner: 'mocha', text: 'Title: Support the mocha test runner\n\n- Runner: mocha' }],
        notStoredReason: 'dry_run',
      },
    ]);
    const raw = (r.stdout || '').split('\n');
    const start = raw.indexOf('  child c-uns: test runner: project root: mocha found, but rks cannot read its test results yet.');
    expect(start, r.stdout).toBeGreaterThanOrEqual(0);
    expect(raw.slice(start + 1, start + 6), r.stdout).toEqual([
      '  child c-uns: test runner: issue text for mocha (project root):',
      '      Title: Support the mocha test runner',
      '',
      '      - Runner: mocha',
      '  child c-uns: test runner: not stored (dry run)',
    ]);
  }, TEST_TIMEOUT);

  it('prints the Issue note line with its recorded-now, already-recorded or not-committed suffix beside each issueText', () => {
    const text = (name) => `Title: Support the ${name} test runner`;
    const note = (runner, over) => ({
      runner,
      noteName: `issues.2026.12.05.support-the-${runner}-test-runner`,
      notePath: `/shell/notes/issues.2026.12.05.support-the-${runner}-test-runner.md`,
      created: true, deduped: false, status: 'open', committed: true, commitError: null,
      ...over,
    });
    const r = runCli([
      {
        id: 'c-notes',
        ok: true,
        lines: ['project root: several test runners found (mocha, playwright, tap). None was picked.'],
        issueTexts: [
          { folder: '.', runner: 'mocha', text: text('mocha') },
          { folder: '.', runner: 'playwright', text: text('playwright') },
          { folder: '.', runner: 'tap', text: text('tap') },
        ],
        issueNotes: [
          note('mocha'),
          note('playwright', { noteName: 'issues.triage.playwright', created: false, deduped: true, status: 'triaged', committed: false }),
          note('tap', { committed: false, commitError: 'refusing to commit on a protected branch' }),
        ],
      },
    ]);
    const raw = (r.stdout || '').split('\n');
    const start = raw.indexOf('  child c-notes: test runner: issue text for mocha (project root):');
    expect(start, r.stdout).toBeGreaterThanOrEqual(0);
    expect(raw.slice(start, start + 9), r.stdout).toEqual([
      '  child c-notes: test runner: issue text for mocha (project root):',
      '      Title: Support the mocha test runner',
      '  child c-notes: test runner: Issue note: notes/issues.2026.12.05.support-the-mocha-test-runner.md (recorded now)',
      '  child c-notes: test runner: issue text for playwright (project root):',
      '      Title: Support the playwright test runner',
      '  child c-notes: test runner: Issue note: notes/issues.triage.playwright.md (already recorded, status triaged)',
      '  child c-notes: test runner: issue text for tap (project root):',
      '      Title: Support the tap test runner',
      '  child c-notes: test runner: Issue note: notes/issues.2026.12.05.support-the-tap-test-runner.md (written but not committed: refusing to commit on a protected branch)',
    ]);
  }, TEST_TIMEOUT);

  it('prints unrecognised result for an entry of no known shape, never a clean line', () => {
    const r = runCli([{ id: 'c-odd' }]);
    expect(runnerLines(r), r.stdout).toEqual(['child c-odd: test runner: unrecognised result']);
  }, TEST_TIMEOUT);

  it('prints the test runner block before the NON-RECOVERABLE lines', () => {
    const r = runCli([{ id: 'c-ok', ok: true, lines: ['l1'] }], [{ check: 9, id: 'c-x', reason: 'stub reason' }]);
    const lines = outLines(r);
    const trIdx = lines.indexOf('child c-ok: test runner: l1');
    const nrIdx = lines.indexOf('NON-RECOVERABLE check=9 id=c-x: stub reason');
    expect(trIdx, r.stdout).toBeGreaterThanOrEqual(0);
    expect(nrIdx, r.stdout).toBeGreaterThan(trIdx);
  }, TEST_TIMEOUT);

  it('prints no test runner line when findings carry no childTestRunner', () => {
    const r = runCli(null);
    expect(r.status, `stderr: ${r.stderr}`).toBe(0);
    expect(r.stdout).toContain('routekit doctor');
    expect(runnerLines(r), r.stdout).toEqual([]);
  }, TEST_TIMEOUT);
});
