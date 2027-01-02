/**
 * CLI witness for backlog.fix.routekit-doctor-cli-prints-prompt-drift — Check 11 rendering.
 *
 * Spawns the real packages/cli/bin/routekit.js `doctor` command under a node --import preload
 * whose resolve hook replaces ../src/project/doctor.mjs, for routekit.js only, with a stub
 * runDoctor that returns crafted childPromptDrift entries. This reaches shapes a real fixture
 * cannot produce on demand (several children at once, a post-fix that still drifts, an entry
 * of no known shape) while asserting on the CLI's actual stdout.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SPAWN_TIMEOUT = 90_000;
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../..');
const CLI = path.join(REPO_ROOT, 'packages/cli/bin/routekit.js');

const STUB_DOCTOR = [
  'export async function runDoctor() {',
  "  const childPromptDrift = JSON.parse(process.env.STUB_CHILD_PROMPT_DRIFT || '[]');",
  '  return {',
  '    exitCode: 0,',
  '    findings: {',
  '      shellTemplateDrift: { ok: true, issues: [] },',
  '      childHooksDrift: [], childHookRegistration: [], childPermissionAllow: [],',
  '      childMcpPointer: [], childRegistryPresence: [], childSchemaVersion: [],',
  '      childRuntimeGitignore: [], childTrackedRuntimeArtifacts: [], childContentOnlyPrePush: [],',
  '      childPromptDrift,',
  '      nonRecoverable: [], appliedFixers: [], succeeded: 0, failed: 0,',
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
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'doctor-prompt-drift-cli-'));
  const stubDir = path.join(tmp, 'stub');
  fs.mkdirSync(stubDir, { recursive: true });
  fs.writeFileSync(path.join(stubDir, 'stub-doctor.mjs'), STUB_DOCTOR);
  fs.writeFileSync(path.join(stubDir, 'hooks.mjs'), HOOKS);
  preload = path.join(stubDir, 'preload.mjs');
  fs.writeFileSync(preload, PRELOAD);
  // Minimum shell layout, as in tests/unit/doctor-dispatch.test.mjs.
  shell = path.join(tmp, 'shell');
  fs.mkdirSync(path.join(shell, 'packages', 'hooks'), { recursive: true });
  fs.mkdirSync(path.join(shell, 'templates', 'generic', '.routekit', 'hooks'), { recursive: true });
  fs.mkdirSync(path.join(shell, 'projects'), { recursive: true });
  fs.mkdirSync(path.join(shell, '.routekit', 'hooks'), { recursive: true });
});

afterAll(() => {
  if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
});

function runCli(entries, args = []) {
  return spawnSync(process.execPath, ['--import', pathToFileURL(preload).href, CLI, 'doctor', ...args], {
    cwd: shell,
    encoding: 'utf8',
    timeout: SPAWN_TIMEOUT,
    env: {
      ...process.env,
      ROUTEKIT_SHELL_ROOT: shell,
      ROUTEKIT_PROJECT_ID: 'routekit-shell-core',
      STUB_CHILD_PROMPT_DRIFT: JSON.stringify(entries),
    },
  });
}

const driftLines = (r) => (r.stdout || '')
  .split('\n')
  .map((l) => l.trim())
  .filter((l) => l.includes(': prompt drift:'));

describe('routekit doctor — Check 11 prompt drift rendering (stubbed runDoctor)', () => {
  it('prints exactly one prompt drift line per childPromptDrift entry', () => {
    const entries = [
      { id: 'c-skip', skipped: true, reason: 'pinned to /elsewhere — not checked' },
      { id: 'c-ok', ok: true, drifted: [], missing: [] },
      { id: 'c-unv', ok: false, unverifiable: true, drifted: [], missing: [], reason: 'read failed' },
      { id: 'c-drift', ok: false, drifted: ['governor-qa.md'], missing: ['agent-research.md'] },
      // An unverifiable entry WITHOUT drifted/missing: classified before the arrays are read.
      { id: 'c-unv-bare', ok: false, unverifiable: true, reason: 'stat failed' },
    ];
    const r = runCli(entries, ['--dry-run']);
    expect(r.error).toBeUndefined();
    expect(r.status, `stderr: ${r.stderr}`).toBe(0);
    const lines = driftLines(r);
    expect(lines, r.stdout).toHaveLength(entries.length);
    entries.forEach((e, i) => {
      expect(lines[i].startsWith(`child ${e.id}: prompt drift: `), lines[i]).toBe(true);
    });
    expect(lines[0]).toBe('child c-skip: prompt drift: skipped — pinned to /elsewhere — not checked');
    expect(lines[1]).toBe('child c-ok: prompt drift: ok');
    expect(lines[2]).toBe('child c-unv: prompt drift: UNVERIFIABLE — read failed');
    expect(lines[3]).toContain('drifted: governor-qa.md');
    expect(lines[3]).toContain('missing: agent-research.md');
    expect(lines[3]).toMatch(/\(would sync\)$/);
    expect(lines[4]).toBe('child c-unv-bare: prompt drift: UNVERIFIABLE — stat failed');
  });

  it('a wet-run drift entry without postFix prints fix or re-check failed with result unknown, never after sync: ok or would sync', () => {
    // The shape doctor.mjs leaves when the Check 11 sync OR its re-check throws: drift kept, no postFix.
    const entries = [
      { id: 'c-threw', ok: false, drifted: ['governor-qa.md'], missing: [] },
    ];
    const r = runCli(entries);
    expect(r.error).toBeUndefined();
    const lines = driftLines(r);
    expect(lines, r.stdout).toHaveLength(1);
    expect(lines[0].startsWith('child c-threw: prompt drift: drifted: governor-qa.md'), lines[0]).toBe(true);
    expect(lines[0]).toMatch(/— fix or re-check failed, result unknown \(see NON-RECOVERABLE\)$/);
    expect(lines[0]).not.toContain('not re-checked');
    expect(lines[0]).not.toContain('fix failed');
    expect(lines[0]).not.toContain('after sync: ok');
    expect(lines[0]).not.toContain('would sync');
  });

  it('a wet-run entry whose postFix still drifts prints after sync: still with the remaining summary', () => {
    const entries = [
      {
        id: 'c-still',
        ok: false,
        drifted: ['governor-qa.md'],
        missing: [],
        postFix: { ok: false, drifted: ['governor-qa.md'], missing: [] },
      },
    ];
    const r = runCli(entries);
    expect(r.error).toBeUndefined();
    const lines = driftLines(r);
    expect(lines, r.stdout).toHaveLength(1);
    expect(lines[0].startsWith('child c-still: prompt drift: drifted: governor-qa.md'), lines[0]).toBe(true);
    expect(lines[0]).toMatch(/— after sync: still drifted: governor-qa\.md$/);
    expect(lines[0]).not.toContain('after sync: ok');
    expect(lines[0]).not.toContain('would sync');
  });

  it('an entry matching no known shape prints unrecognised result, never ok', () => {
    const entries = [{ id: 'c-odd' }, { id: 'c-odd2', ok: false }];
    const r = runCli(entries, ['--dry-run']);
    expect(r.error).toBeUndefined();
    expect(driftLines(r), r.stdout).toEqual([
      'child c-odd: prompt drift: unrecognised result',
      'child c-odd2: prompt drift: unrecognised result',
    ]);
    expect(r.stdout).not.toContain('prompt drift: ok');
  });
});
