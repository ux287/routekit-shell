// CREATE FILE: tests/unit/init-attach-failure-fail-closed.test.mjs
// backlog.fix.rks-init-attach-failure-not-reported-as-success
// runInitTool fails closed when attachProject throws: it registers nothing itself, puts the id's
// registry entry back to its pre-attach state (read back), removes the scaffold (observed) and returns
// success false before package.json and git. Isolation: the REAL registry module runs against a temp
// registry file through the test-only RKS_REGISTRY_PATH seam (honoured only while VITEST is set), and
// beforeEach refuses to run a test unless the registry resolves to that file. process.cwd() is stubbed
// to an empty temp directory so no template is copied from the repo (the AC7 test writes a fixture
// template into it). HOME, USERPROFILE and XDG_CONFIG_HOME point under os.tmpdir(). attachProject and
// execSync are mocked; no subprocess is spawned. Telemetry is left to the suite-wide stub in
// tests/setup.mjs; init.failed and init.complete are asserted in tests/unit/init-telemetry.test.mjs.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';

vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, execSync: vi.fn(() => '') };
});

vi.mock('../../packages/cli/src/project/bootstrap.mjs', () => ({
  attachProject: vi.fn(),
  secretScanNotArmedWarning: vi.fn(() => ''),
}));

// The real registry functions, wrapped so calls can be observed and a single call can be made to fail.
vi.mock('../../packages/cli/src/project/index.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    upsertProject: vi.fn((...a) => actual.upsertProject(...a)),
    loadProjects: vi.fn((...a) => actual.loadProjects(...a)),
    writeRegistry: vi.fn((...a) => actual.writeRegistry(...a)),
    getProjectById: vi.fn((...a) => actual.getProjectById(...a)),
  };
});

const { execSync } = await import('child_process');
const { runInitTool } = await import('../../packages/mcp-rks/src/server/init.mjs');
const { attachProject } = await import('../../packages/cli/src/project/bootstrap.mjs');
const registry = await import('../../packages/cli/src/project/index.js');
const realRegistry = await vi.importActual('../../packages/cli/src/project/index.js');

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const LIVE_REGISTRY = path.join(REPO_ROOT, 'projects', 'index.jsonl');
const INIT_SRC = path.join(REPO_ROOT, 'packages', 'mcp-rks', 'src', 'server', 'init.mjs');
const ENV_KEYS = ['HOME', 'USERPROFILE', 'XDG_CONFIG_HOME', 'RKS_REGISTRY_PATH'];
const REGISTRY_FNS = ['upsertProject', 'loadProjects', 'writeRegistry', 'getProjectById'];
const FALLBACK_WARNING = /Registration recovered via upsertProject fallback|Registration fallback also failed/;
const OTHER = { id: 'unrelated-project', path: '/unrelated/project/path', stack: 'base' };

let savedEnv;
let cwdSpy;
let rmSpy;
let registryFile;
const dirs = [];
const tmp = (prefix) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  dirs.push(d);
  return d;
};

beforeEach(() => {
  savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  const home = tmp('init-attach-fail-home-');
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.XDG_CONFIG_HOME = path.join(home, '.config');
  registryFile = path.join(tmp('init-attach-fail-registry-'), 'projects', 'index.jsonl');
  process.env.RKS_REGISTRY_PATH = registryFile;
  if (path.resolve(realRegistry.resolveRegistryPath(REPO_ROOT)) !== path.resolve(registryFile)) {
    throw new Error('registry isolation failed: the registry does not resolve to the temp RKS_REGISTRY_PATH file');
  }
  cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(tmp('init-attach-fail-cwd-'));
  execSync.mockReset();
  execSync.mockImplementation(() => '');
  attachProject.mockReset();
  for (const fn of REGISTRY_FNS) {
    registry[fn].mockReset();
    registry[fn].mockImplementation((...a) => realRegistry[fn](...a));
  }
});

afterEach(() => {
  if (rmSpy) {
    rmSpy.mockRestore();
    rmSpy = undefined;
  }
  cwdSpy.mockRestore();
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  while (dirs.length) {
    try { fs.rmSync(dirs.pop(), { recursive: true, force: true }); } catch { /* best-effort */ }
  }
});

function newTarget() {
  const parentDir = tmp('init-attach-fail-parent-');
  const projectName = `attach-fail-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  return { parentDir, projectName, dir: path.join(parentDir, projectName) };
}

const entriesFor = (id) => realRegistry.loadProjects(REPO_ROOT).filter((p) => p.id === id);
const seedRegistry = (records) => realRegistry.writeRegistry(records, REPO_ROOT);

// attachProject double: writes this id's registry entry the way bootstrap.mjs attachProject does
// (before its hook, settings and prompt steps), records whether the scaffold existed, runs an optional
// hook, then throws.
function attachWritesThenThrows({ seen = {}, message = 'ensureHooksDir exploded', after = () => {} } = {}) {
  attachProject.mockImplementation(async ({ shellRoot, projectRoot, projectId }) => {
    seen.dirExisted = fs.existsSync(projectRoot);
    realRegistry.upsertProject({ id: projectId, stack: 'base', root: projectRoot, path: projectRoot, attached: true }, shellRoot);
    after();
    throw new Error(message);
  });
  return seen;
}

function makeRemovalFail() {
  rmSpy = vi.spyOn(fs.promises, 'rm').mockRejectedValueOnce(new Error('fixture: EBUSY, scaffold removal refused'));
}

describe('rks_init fails closed when attachProject throws', () => {
  it('isolation: the registry resolves to the temp RKS_REGISTRY_PATH file, not the live registry', () => {
    const resolved = path.resolve(registry.resolveRegistryPath(REPO_ROOT));
    expect(resolved).toBe(path.resolve(registryFile));
    expect(resolved).not.toBe(path.resolve(LIVE_REGISTRY));
  });

  it('AC1 resolves with success false and registrationOk false carrying the attach error', async () => {
    attachWritesThenThrows();
    const { parentDir, projectName, dir } = newTarget();
    const res = await runInitTool({ projectName, parentDir });
    expect(res.success).toBe(false);
    expect(res.registrationOk).toBe(false);
    expect(res.path).toBe(dir);
    expect(res.error).toContain('ensureHooksDir exploded');
    expect(res.message).toContain(`Project ${projectName} was NOT created`);
  });

  it('AC2 makes no upsertProject call, produces no fallback warning, and init.mjs no longer imports upsertProject', async () => {
    attachWritesThenThrows();
    const { parentDir, projectName } = newTarget();
    const res = await runInitTool({ projectName, parentDir });
    expect(registry.upsertProject).not.toHaveBeenCalled();
    expect(res.warnings).toContain('attachProject failed: ensureHooksDir exploded');
    expect(res.warnings.filter((w) => FALLBACK_WARNING.test(w))).toEqual([]);
    const src = fs.readFileSync(INIT_SRC, 'utf8');
    const registryImport = /import\s*\{([^}]*)\}\s*from\s*'\.\.\/\.\.\/\.\.\/cli\/src\/project\/index\.js'/.exec(src);
    expect(registryImport).not.toBeNull();
    expect(registryImport[1]).not.toMatch(/\bupsertProject\b/);
    expect(registryImport[1]).toMatch(/\bloadProjects\b/);
  });

  it('AC3 with no pre-attach entry removes the entry attach wrote and keeps other entries', async () => {
    seedRegistry([OTHER]);
    attachWritesThenThrows();
    const { parentDir, projectName } = newTarget();
    const res = await runInitTool({ projectName, parentDir });
    expect(entriesFor(projectName)).toEqual([]);
    expect(entriesFor(OTHER.id)).toEqual([OTHER]);
    expect(registry.writeRegistry).toHaveBeenCalledTimes(1);
    expect(res.registryRestored).toBe(true);
  });

  it('AC3 with a pre-attach entry puts back exactly that entry', async () => {
    const { parentDir, projectName } = newTarget();
    const prior = { id: projectName, path: '/previous/location/of/this/id', stack: 'old', addedAt: '2026-01-01T00:00:00.000Z' };
    seedRegistry([OTHER, prior]);
    attachWritesThenThrows();
    const res = await runInitTool({ projectName, parentDir });
    expect(entriesFor(projectName)).toEqual([prior]);
    expect(entriesFor(OTHER.id)).toEqual([OTHER]);
    expect(res.registryRestored).toBe(true);
  });

  it('AC3 writes nothing when attach threw before writing a registry entry', async () => {
    seedRegistry([OTHER]);
    attachProject.mockRejectedValue(new Error('threw before registering'));
    const { parentDir, projectName } = newTarget();
    const res = await runInitTool({ projectName, parentDir });
    expect(registry.writeRegistry).not.toHaveBeenCalled();
    expect(realRegistry.loadProjects(REPO_ROOT)).toEqual([OTHER]);
    expect(res.success).toBe(false);
    expect(res.registryRestored).toBe(true);
  });

  it('AC3 a rollback write that throws reports registryRestored false and says the registry may still list the id', async () => {
    attachWritesThenThrows();
    registry.writeRegistry.mockImplementationOnce(() => { throw new Error('fixture: registry write refused'); });
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const { parentDir, projectName } = newTarget();
      const res = await runInitTool({ projectName, parentDir });
      expect(registry.writeRegistry).toHaveBeenCalledTimes(1);
      expect(res.success).toBe(false);
      expect(res.registryRestored).toBe(false);
      expect(res.message).toContain(`may still list '${projectName}'`);
      expect(res.message).toContain('fixture: registry write refused');
      expect(entriesFor(projectName)).toHaveLength(1);
      const registryWarn = res.warnings.find((w) => w.startsWith(`rks_init could not verify the registry rollback for '${projectName}'`));
      expect(registryWarn).toContain('fixture: registry write refused');
      expect(warnSpy).toHaveBeenCalledWith(registryWarn);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('AC3 a readback that throws reports registryRestored false and says the registry may still list the id', async () => {
    attachWritesThenThrows({
      after: () => registry.getProjectById.mockImplementation(() => { throw new Error('fixture: readback refused'); }),
    });
    const { parentDir, projectName } = newTarget();
    const res = await runInitTool({ projectName, parentDir });
    expect(res.success).toBe(false);
    expect(res.registryRestored).toBe(false);
    expect(res.message).toContain(`may still list '${projectName}'`);
    expect(res.message).toContain('fixture: readback refused');
    const registryWarn = res.warnings.find((w) => w.startsWith(`rks_init could not verify the registry rollback for '${projectName}'`));
    expect(registryWarn).toContain('fixture: readback refused');
  });

  it('AC3 a readback that does not match the pre-attach state reports registryRestored false', async () => {
    attachWritesThenThrows({
      after: () => registry.getProjectById.mockImplementation((id) => ({ id, path: '/not/the/pre-attach/state' })),
    });
    const { parentDir, projectName } = newTarget();
    const res = await runInitTool({ projectName, parentDir });
    expect(res.registryRestored).toBe(false);
    expect(res.message).toContain(`may still list '${projectName}'`);
    expect(res.message).toContain('registry readback does not match the pre-attach state');
    const registryWarn = res.warnings.find((w) => w.startsWith(`rks_init could not verify the registry rollback for '${projectName}'`));
    expect(registryWarn).toContain('registry readback does not match the pre-attach state');
  });

  it('AC3 when the pre-attach read fails drops only the entry for the id that points at the project path and reports registryRestored false', async () => {
    seedRegistry([OTHER]);
    registry.getProjectById.mockImplementationOnce(() => { throw new Error('fixture: pre-attach read refused'); });
    attachWritesThenThrows();
    const { parentDir, projectName } = newTarget();
    const res = await runInitTool({ projectName, parentDir });
    expect(entriesFor(projectName)).toEqual([]);
    expect(entriesFor(OTHER.id)).toEqual([OTHER]);
    expect(res.success).toBe(false);
    expect(res.registryRestored).toBe(false);
    expect(res.message).toContain(`may still list '${projectName}'`);
    expect(res.message).toContain('fixture: pre-attach read refused');
    const registryWarn = res.warnings.find((w) => w.startsWith(`rks_init could not verify the registry rollback for '${projectName}'`));
    expect(registryWarn).toContain('fixture: pre-attach read refused');
  });

  it('AC4 removes the scaffolded directory and reports dirRemoved true', async () => {
    const seen = attachWritesThenThrows();
    const { parentDir, projectName, dir } = newTarget();
    const res = await runInitTool({ projectName, parentDir });
    expect(seen.dirExisted).toBe(true);
    expect(fs.existsSync(dir)).toBe(false);
    expect(res.dirRemoved).toBe(true);
  });

  it('AC4 a directory that cannot be removed reports dirRemoved false and names the path and the attach repair', async () => {
    attachWritesThenThrows();
    makeRemovalFail();
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const { parentDir, projectName, dir } = newTarget();
      const res = await runInitTool({ projectName, parentDir });
      expect(fs.existsSync(dir)).toBe(true);
      expect(res.dirRemoved).toBe(false);
      expect(res.message).toContain(dir);
      expect(res.message).toContain('NOT a bootstrapped rks child');
      expect(res.message).toContain(`routekit project attach --id ${projectName} --path ${dir}`);
      const dirWarn = res.warnings.find((w) => w.startsWith(`rks_init could not remove the scaffolded directory ${dir}`));
      expect(dirWarn).toContain('NOT a bootstrapped rks child');
      expect(dirWarn).toContain('fixture: EBUSY, scaffold removal refused');
      expect(warnSpy).toHaveBeenCalledWith(dirWarn);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('AC5 writes no package.json and runs no git or gh command', async () => {
    attachWritesThenThrows();
    makeRemovalFail();
    const { parentDir, projectName, dir } = newTarget();
    const res = await runInitTool({ projectName, parentDir });
    expect(res.success).toBe(false);
    expect(fs.existsSync(path.join(dir, 'README.md'))).toBe(true);
    expect(fs.existsSync(path.join(dir, 'package.json'))).toBe(false);
    expect(execSync).not.toHaveBeenCalled();
  });

  it('AC6 a successful attach leaves the result unchanged', async () => {
    attachProject.mockImplementation(async ({ shellRoot, projectRoot, projectId }) => {
      realRegistry.upsertProject({ id: projectId, stack: 'base', root: projectRoot, path: projectRoot, attached: true }, shellRoot);
      return undefined;
    });
    const { parentDir, projectName, dir } = newTarget();
    const res = await runInitTool({ projectName, parentDir });
    expect(res.success).toBe(true);
    expect(res.registrationOk).toBe(true);
    expect(res).not.toHaveProperty('registryRestored');
    expect(res).not.toHaveProperty('dirRemoved');
    expect(fs.existsSync(dir)).toBe(true);
    expect(entriesFor(projectName)).toHaveLength(1);
    expect(registry.writeRegistry).not.toHaveBeenCalled();
    expect(res.warnings.filter((w) => /attachProject failed/.test(w))).toEqual([]);
  });

  it('AC7 a template copy failure still rejects with Failed to copy template before attach or any registry write', async () => {
    const cwd = process.cwd();
    const base = path.join(cwd, 'templates', 'base');
    fs.mkdirSync(base, { recursive: true });
    fs.writeFileSync(path.join(base, 'FIXTURE_MARKER.txt'), 'fixture template\n');
    fs.symlinkSync(path.join(cwd, 'no-such-target'), path.join(base, 'dangling-link'));
    const { parentDir, projectName, dir } = newTarget();
    await expect(runInitTool({ projectName, parentDir })).rejects.toThrow(/^Failed to copy template: /);
    expect(fs.existsSync(dir)).toBe(false);
    expect(attachProject).not.toHaveBeenCalled();
    expect(registry.writeRegistry).not.toHaveBeenCalled();
  });
});
