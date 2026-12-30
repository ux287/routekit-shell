import { describe, it, expect, vi, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';


// Use importOriginal to preserve real spawnSync — only mock execSync to prevent gh repo create network calls
vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, execSync: vi.fn() };
});

vi.mock('../../packages/cli/src/project/bootstrap.mjs', () => ({
  attachProject: vi.fn(),
}));

vi.mock('../../packages/cli/src/project/index.js', () => ({
  upsertProject: vi.fn(),
  getProjectById: vi.fn(),
  loadProjects: vi.fn(() => []),
  writeRegistry: vi.fn(),
}));

const { runInitTool } = await import('../../packages/mcp-rks/src/server/init.mjs');
const { attachProject } = await import('../../packages/cli/src/project/bootstrap.mjs');
const { upsertProject, getProjectById, loadProjects, writeRegistry } = await import('../../packages/cli/src/project/index.js');

afterEach(() => {
  vi.clearAllMocks();
});


function uniqueProjectName() {
  return `test-init-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

function cleanup(...paths) {
  for (const p of paths) {
    try { fs.rmSync(p, { recursive: true, force: true }); } catch {}
  }
}

describe('init-warnings', () => {
  it('returns an empty warnings array on successful init', async () => {
    const name = uniqueProjectName();
    const tmpDir = fs.mkdtempSync(path.join('/tmp', 'rks-init-test-'));

    try {
      attachProject.mockResolvedValue(undefined);
      getProjectById.mockReturnValue({ id: name }); // registry round-trips → verified success
      const result = await runInitTool({ projectName: name, parentDir: tmpDir });
      expect(result.success).toBe(true);
      expect(result.warnings).toEqual([]);
    } finally {
      cleanup(path.join(tmpDir, name), tmpDir);
    }
  });

  // backlog.fix.rks-init-attach-failure-not-reported-as-success: an attachProject throw fails closed (no
  // upsertProject fallback, registry rollback, scaffold removed, success false). The registry module is
  // mocked, so no real registry is read or written. isolateAttachFailure() stubs process.cwd() to an
  // empty temp directory (no template is copied from the repo) and points HOME, USERPROFILE and
  // XDG_CONFIG_HOME under os.tmpdir(); the function it returns restores all of it.
  function isolateAttachFailure() {
    const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME };
    const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'rks-init-warn-sandbox-'));
    process.env.HOME = sandbox;
    process.env.USERPROFILE = sandbox;
    process.env.XDG_CONFIG_HOME = path.join(sandbox, '.config');
    const cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(sandbox);
    return () => {
      cwdSpy.mockRestore();
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      cleanup(sandbox);
    };
  }

  it('makes no upsertProject call and returns success false when attachProject throws', async () => {
    const restore = isolateAttachFailure();
    const name = uniqueProjectName();
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rks-init-test-'));

    try {
      attachProject.mockRejectedValue(new Error('bootstrap exploded'));
      getProjectById.mockReturnValue(null);
      loadProjects.mockReturnValue([]);
      const result = await runInitTool({ projectName: name, parentDir: tmpDir });
      expect(upsertProject).not.toHaveBeenCalled();
      expect(result.success).toBe(false);
      expect(result.registrationOk).toBe(false);
      expect(result.error).toContain('bootstrap exploded');
    } finally {
      cleanup(path.join(tmpDir, name), tmpDir);
      restore();
    }
  });

  it('includes the attachProject warning and no upsertProject fallback warning when attachProject throws', async () => {
    const restore = isolateAttachFailure();
    const name = uniqueProjectName();
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rks-init-test-'));

    try {
      attachProject.mockRejectedValue(new Error('bootstrap exploded'));
      getProjectById.mockReturnValue(null);
      loadProjects.mockReturnValue([]);
      const result = await runInitTool({ projectName: name, parentDir: tmpDir });
      expect(result.warnings).toContain('attachProject failed: bootstrap exploded');
      expect(result.warnings.filter((w) => /Registration recovered via upsertProject fallback|Registration fallback also failed/.test(w))).toEqual([]);
      expect(result.registrationOk).toBe(false);
    } finally {
      cleanup(path.join(tmpDir, name), tmpDir);
      restore();
    }
  });

  it('reports registryRestored false and says the registry may still list the id when the rollback write throws', async () => {
    const restore = isolateAttachFailure();
    const name = uniqueProjectName();
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rks-init-test-'));
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    try {
      attachProject.mockRejectedValue(new Error('bootstrap exploded'));
      getProjectById.mockReturnValue(null);
      loadProjects.mockReturnValue([{ id: name, path: path.join(tmpDir, name) }]);
      writeRegistry.mockImplementationOnce(() => { throw new Error('registry write failed'); });
      const result = await runInitTool({ projectName: name, parentDir: tmpDir });
      expect(writeRegistry).toHaveBeenCalledTimes(1);
      expect(result.success).toBe(false);
      expect(result.registryRestored).toBe(false);
      expect(result.message).toContain(`may still list '${name}'`);
      expect(result.message).toContain('registry write failed');
      const registryWarn = result.warnings.find((w) => w.startsWith(`rks_init could not verify the registry rollback for '${name}'`));
      expect(registryWarn).toContain('registry write failed');
      expect(warnSpy).toHaveBeenCalledWith(registryWarn);
    } finally {
      warnSpy.mockRestore();
      cleanup(path.join(tmpDir, name), tmpDir);
      restore();
    }
  });

  it('demotes success to false when attachProject throws (no false success)', async () => {
    // REGRESSION PIN: the pre-fix code registered the child through an upsertProject fallback and could
    // report success. An attachProject throw must now return success:false carrying the attach error,
    // and the scaffold must be gone.
    const restore = isolateAttachFailure();
    const name = uniqueProjectName();
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rks-init-test-'));

    try {
      attachProject.mockRejectedValue(new Error('bootstrap exploded'));
      getProjectById.mockReturnValue(null);
      loadProjects.mockReturnValue([]);
      const result = await runInitTool({ projectName: name, parentDir: tmpDir });
      expect(result.success).toBe(false);
      expect(result.registrationOk).toBe(false);
      expect(result.error).toMatch(/^rks_init failed: attachProject failed: bootstrap exploded/);
      expect(result.dirRemoved).toBe(true);
      expect(fs.existsSync(path.join(tmpDir, name))).toBe(false);
    } finally {
      cleanup(path.join(tmpDir, name), tmpDir);
      restore();
    }
  });

  it('handles GitHub repo name conflict gracefully in source', () => {
    const initSrc = fs.readFileSync(
      path.resolve('packages/mcp-rks/src/server/init.mjs'),
      'utf8'
    );
    expect(initSrc).toContain("Name already exists");
    expect(initSrc).toContain("already exists — skipped");
  });

  it('pushes all console.warn paths to warnings array', () => {
    const initSrc = fs.readFileSync(
      path.resolve('packages/mcp-rks/src/server/init.mjs'),
      'utf8'
    );
    const warnMatches = initSrc.match(/console\.warn\(/g) || [];
    const pushMatches = initSrc.match(/warnings\.push\(/g) || [];
    expect(pushMatches.length).toBeGreaterThanOrEqual(warnMatches.length);
  });
});
