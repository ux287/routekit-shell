// CREATE FILE: tests/unit/init-skips-template-prompts.test.mjs
// backlog.fix.rks-init-never-copies-template-prompts
// runInitTool copies process.cwd()/templates/base when packages/mcp-rks/templates/base is absent.
// process.cwd() is stubbed to a temp directory under os.tmpdir() that holds a fixture template, so
// the real repo's templates/base is never read and nothing is written into the repo. attachProject,
// the registry module and execSync are mocked; no subprocess is spawned. Telemetry is left to the
// suite-wide stub in tests/setup.mjs (no per-file telemetry mock, so the telemetry-global-mock-triage
// guard has no new consumer to triage).
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';

vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, execSync: vi.fn(() => '') };
});

vi.mock('../../packages/cli/src/project/bootstrap.mjs', () => ({
  attachProject: vi.fn(async () => undefined),
  secretScanNotArmedWarning: vi.fn(() => ''),
}));

vi.mock('../../packages/cli/src/project/index.js', () => ({
  upsertProject: vi.fn(),
  getProjectById: vi.fn((id) => ({ id })),
  loadProjects: vi.fn(() => []),
  writeRegistry: vi.fn(),
}));

const { runInitTool } = await import('../../packages/mcp-rks/src/server/init.mjs');
const { attachProject } = await import('../../packages/cli/src/project/bootstrap.mjs');
const { getProjectById } = await import('../../packages/cli/src/project/index.js');

const TEMPLATE_PROMPTS = ['governor-build.md', 'governor-design-research.md', 'governor-po.md', 'governor-ship.md'];
const ENV_KEYS = ['HOME', 'USERPROFILE', 'XDG_CONFIG_HOME'];

let savedEnv;
let cwdSpy;
const dirs = [];
const tmp = (prefix) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  dirs.push(d);
  return d;
};

beforeEach(() => {
  savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  const home = tmp('init-skip-prompts-home-');
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.XDG_CONFIG_HOME = path.join(home, '.config');
  attachProject.mockImplementation(async () => undefined);
  getProjectById.mockImplementation((id) => ({ id }));
});

afterEach(() => {
  if (cwdSpy) {
    cwdSpy.mockRestore();
    cwdSpy = undefined;
  }
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  while (dirs.length) {
    try { fs.rmSync(dirs.pop(), { recursive: true, force: true }); } catch { /* best-effort */ }
  }
  vi.clearAllMocks();
});

// Builds <tmp>/templates/base (unless withTemplate is false) and stubs process.cwd() to <tmp>.
function makeFixtureCwd({ withTemplate = true } = {}) {
  const cwd = tmp('init-skip-prompts-cwd-');
  const base = path.join(cwd, 'templates', 'base');
  if (withTemplate) {
    const write = (rel, body) => {
      const p = path.join(base, rel);
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, body);
    };
    for (const f of TEMPLATE_PROMPTS) write(path.join('.rks', 'prompts', f), `You are the fixture ${f}\n`);
    write(path.join('.rks', 'project.json'), JSON.stringify({ id: 'template-id', rksVersion: '9.9.9', kgFile: 'routekit/kg.yaml' }) + '\n');
    write(path.join('.rks', 'prompts-notes.md'), 'prompts-notes fixture\n');
    write(path.join('notes', '.rks', 'prompts', 'x.md'), 'nested prompts fixture\n');
    write(path.join('.claude', 'settings.json'), '{"fixture":true}\n');
    write('FIXTURE_MARKER.txt', 'fixture template\n');
  }
  cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(cwd);
  return { cwd, base };
}

function newTarget() {
  const parentDir = tmp('init-skip-prompts-parent-');
  const projectName = `skip-prompts-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  return { parentDir, projectName, dir: path.join(parentDir, projectName) };
}

describe('rks_init skips the template .rks/prompts directory', () => {
  it('AC1 copies no file from the template .rks/prompts into the new project', async () => {
    makeFixtureCwd();
    const { parentDir, projectName, dir } = newTarget();
    const res = await runInitTool({ projectName, parentDir });
    expect(res.success, JSON.stringify(res)).toBe(true);
    expect(res.templateUsed).toBe(true);
    expect(attachProject).toHaveBeenCalledTimes(1);
    expect(fs.readFileSync(path.join(dir, 'FIXTURE_MARKER.txt'), 'utf8')).toBe('fixture template\n');
    const present = TEMPLATE_PROMPTS.filter((f) => fs.existsSync(path.join(dir, '.rks', 'prompts', f)));
    expect(present).toEqual([]);
    expect(fs.existsSync(path.join(dir, '.rks', 'prompts'))).toBe(false);
  });

  it('AC1 skips the template .rks/prompts before reading it (a dangling symlink inside it does not fail the copy)', async () => {
    const { cwd, base } = makeFixtureCwd();
    fs.symlinkSync(path.join(cwd, 'no-such-target'), path.join(base, '.rks', 'prompts', 'dangling.md'));
    const { parentDir, projectName, dir } = newTarget();
    const res = await runInitTool({ projectName, parentDir });
    expect(res.success, JSON.stringify(res)).toBe(true);
    expect(res.templateUsed).toBe(true);
    expect(fs.existsSync(path.join(dir, '.rks', 'prompts'))).toBe(false);
  });

  it('AC2 still copies every other template file and rewrites .rks/project.json', async () => {
    makeFixtureCwd();
    const { parentDir, projectName, dir } = newTarget();
    const res = await runInitTool({ projectName, parentDir });
    expect(res.success, JSON.stringify(res)).toBe(true);
    expect(fs.readFileSync(path.join(dir, '.claude', 'settings.json'), 'utf8')).toBe('{"fixture":true}\n');
    expect(fs.readFileSync(path.join(dir, 'FIXTURE_MARKER.txt'), 'utf8')).toBe('fixture template\n');
    const projectJson = JSON.parse(fs.readFileSync(path.join(dir, '.rks', 'project.json'), 'utf8'));
    expect(projectJson).toEqual({
      id: projectName,
      rksVersion: '9.9.9',
      kgFile: 'routekit/kg.yaml',
      baseBranch: 'dev',
      branches: { working: 'dev', integration: 'staging', production: 'main' },
    });
  });

  it('AC3 skips only the exact template-root .rks/prompts directory', async () => {
    makeFixtureCwd();
    const { parentDir, projectName, dir } = newTarget();
    const res = await runInitTool({ projectName, parentDir });
    expect(res.success, JSON.stringify(res)).toBe(true);
    expect(fs.readFileSync(path.join(dir, '.rks', 'prompts-notes.md'), 'utf8')).toBe('prompts-notes fixture\n');
    expect(fs.readFileSync(path.join(dir, 'notes', '.rks', 'prompts', 'x.md'), 'utf8')).toBe('nested prompts fixture\n');
    expect(fs.existsSync(path.join(dir, '.rks', 'prompts'))).toBe(false);
  });

  it('AC4 with no template directory writes the minimal scaffold and reports templateUsed false', async () => {
    makeFixtureCwd({ withTemplate: false });
    const { parentDir, projectName, dir } = newTarget();
    const res = await runInitTool({ projectName, parentDir });
    expect(res.success, JSON.stringify(res)).toBe(true);
    expect(res.templateUsed).toBe(false);
    expect(fs.readFileSync(path.join(dir, 'README.md'), 'utf8')).toBe(`# ${projectName}\n\nCreated by rks_init`);
    expect(fs.statSync(path.join(dir, 'src')).isDirectory()).toBe(true);
    expect(fs.existsSync(path.join(dir, '.rks'))).toBe(false);
  });

  it('AC5 an unreadable template entry outside .rks/prompts still fails with Failed to copy template', async () => {
    const { cwd, base } = makeFixtureCwd();
    fs.symlinkSync(path.join(cwd, 'no-such-target'), path.join(base, 'dangling-link'));
    const { parentDir, projectName, dir } = newTarget();
    await expect(runInitTool({ projectName, parentDir })).rejects.toThrow(/^Failed to copy template: /);
    expect(fs.existsSync(dir)).toBe(false);
    expect(attachProject).not.toHaveBeenCalled();
  });
});
