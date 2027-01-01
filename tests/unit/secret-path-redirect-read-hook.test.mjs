/**
 * backlog.fix.read-hooks-refuse-secret-bearing-paths: redirect-read-to-agent refuses a Read whose
 * path names a secret-bearing file before every allow. Spawns the canonical hook (packages/hooks/read)
 * against a temp project root, with a spawnSync timeout on every call.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const HOOK = path.join(REPO_ROOT, 'packages', 'hooks', 'read', 'redirect-read-to-agent.mjs');
const SPAWN_TIMEOUT = 15_000;
const DENY_JSON = '"permissionDecision":"deny"';
const SECRET_PATHS = [
  '.env', '.env.local', '.ENV', '.mcp.json', '.dev.vars', 'server.pem', 'tls.key',
  'credentials.json', '.npmrc', '.pypirc', 'secrets/a.txt', 'config/database.yml',
  '.aws/config', '.ssh/id_x',
];

const roots = [];
afterEach(() => {
  while (roots.length > 0) fs.rmSync(roots.pop(), { recursive: true, force: true });
});

function makeRoot() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'srp-read-')));
  roots.push(root);
  return root;
}

function writeFile(root, rel, text = 'x\n') {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, text);
}

function writeBreadcrumb(root) {
  writeFile(root, '.rks/telemetry/research-agent-outage.json',
    JSON.stringify({ timestamp: new Date().toISOString(), category: 'network' }));
}

function readHook(root, filePath) {
  const r = spawnSync(process.execPath, [HOOK], {
    input: JSON.stringify({ tool_name: 'Read', tool_input: { file_path: filePath } }),
    encoding: 'utf8',
    timeout: SPAWN_TIMEOUT,
    env: { ...process.env, CLAUDE_PROJECT_DIR: root, ROUTEKIT_PROJECT_ROOT: root, RKS_GUARDRAILS: '' },
  });
  return { error: r.error, status: r.status, stdout: r.stdout || '', stderr: r.stderr || '' };
}

function isSecretRefusal(r) {
  return r.error === undefined && r.status === 2 && r.stdout === '' && r.stderr.includes('secret-bearing');
}

describe('redirect-read-to-agent refuses secret-bearing paths', () => {
  it('refuses each listed project-relative secret path whether the file exists or not', () => {
    const present = makeRoot();
    const absent = makeRoot();
    for (const rel of SECRET_PATHS) writeFile(present, rel);
    const failures = [];
    let checked = 0;
    for (const [label, root] of [['present', present], ['absent', absent]]) {
      for (const rel of SECRET_PATHS) {
        const r = readHook(root, rel);
        checked += 1;
        if (!isSecretRefusal(r)) failures.push(`${label} ${rel}: status ${r.status}`);
      }
    }
    expect(checked).toBe(SECRET_PATHS.length * 2);
    expect(failures).toEqual([]);
  }, 120_000);

  it('refuses a secret-named absolute path outside the project root', () => {
    const root = makeRoot();
    const outside = path.join(os.tmpdir(), `srp-outside-${process.pid}`);
    const env = readHook(root, path.join(outside, '.env'));
    const mcp = readHook(root, path.join(outside, '.mcp.json'));
    expect(env.status).toBe(2);
    expect(env.stderr).toContain('secret-bearing');
    expect(mcp.status).toBe(2);
    expect(mcp.stderr).toContain('secret-bearing');
  }, 30_000);

  it('refuses .env even when the off-rail allowedFiles lists it', () => {
    const root = makeRoot();
    writeFile(root, '.env');
    writeFile(root, '.rks/active-scope.json', JSON.stringify({ allowedFiles: ['.env'] }));
    const r = readHook(root, '.env');
    expect(r.status).toBe(2);
    expect(r.stdout).toBe('');
    expect(r.stderr).toContain('secret-bearing');
  }, 30_000);

  it('refuses .mcp.json and .env even when read-policy runtime_paths lists them', () => {
    const root = makeRoot();
    writeFile(root, '.routekit/read-policy.yaml',
      'provenance_enforcement:\n  enabled: true\n  runtime_paths:\n    - ".mcp.json"\n    - ".env"\n');
    writeFile(root, '.mcp.json', '{}\n');
    writeFile(root, '.env');
    const mcp = readHook(root, '.mcp.json');
    const env = readHook(root, '.env');
    expect(mcp.status).toBe(2);
    expect(mcp.stderr).toContain('secret-bearing');
    expect(env.status).toBe(2);
    expect(env.stderr).toContain('secret-bearing');
  }, 30_000);

  it('refuses .env under a fresh Research-Agent outage breadcrumb', () => {
    const root = makeRoot();
    writeFile(root, '.env');
    writeBreadcrumb(root);
    const r = readHook(root, '.env');
    expect(r.status).toBe(2);
    expect(r.stdout).toBe('');
    expect(r.stderr).toContain('secret-bearing');
  }, 30_000);

  it('drops .mcp.json from the default runtime paths and refuses it with no read-policy file', () => {
    const src = fs.readFileSync(HOOK, 'utf8');
    const at = src.indexOf('function loadRuntimePaths()');
    const open = src.indexOf('[', at);
    const defaults = src.slice(open, src.indexOf(']', open));
    const root = makeRoot();
    writeFile(root, '.mcp.json', '{}\n');
    const r = readHook(root, '.mcp.json');
    expect(at).toBeGreaterThan(-1);
    expect(defaults).toContain('tsconfig.json');
    expect(defaults).not.toContain('.mcp.json');
    expect(fs.existsSync(path.join(root, '.routekit', 'read-policy.yaml'))).toBe(false);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('secret-bearing');
  }, 30_000);

  it('positive controls admit runtime files and redirect an unprovenanced source file', () => {
    const root = makeRoot();
    writeFile(root, 'package.json', '{}\n');
    writeFile(root, 'CLAUDE.md', '# x\n');
    writeFile(root, 'src/keyboard.ts', 'export {};\n');
    const pkg = readHook(root, 'package.json');
    const claude = readHook(root, 'CLAUDE.md');
    const source = readHook(root, 'src/keyboard.ts');
    expect(pkg.status).toBe(0);
    expect(pkg.stdout).toBe('');
    expect(claude.status).toBe(0);
    expect(claude.stdout).toBe('');
    expect(source.status).toBe(0);
    expect(source.stdout).toContain(DENY_JSON);
    expect(source.stderr).not.toContain('secret-bearing');
    expect(source.stderr).not.toContain('could not be checked');
  }, 30_000);

  it('refuses a path the secret check cannot judge with a distinct failed-closed message', () => {
    const root = makeRoot();
    const control = readHook(root, 'notes/a\u0001b.md');
    const backslash = readHook(root, 'notes\\x.md');
    const named = readHook(root, '.env');
    const alias = readHook(root, 'a~1/b.txt');
    const aliasNamed = readHook(root, 'a~1/.env');
    expect(control.status).toBe(2);
    expect(control.stdout).toBe('');
    expect(control.stderr).toContain('could not be checked');
    expect(control.stderr).not.toContain('secret-bearing');
    expect(backslash.stderr.includes('could not be checked')).toBe(path.sep === '/');
    expect(backslash.stderr).not.toContain('secret-bearing');
    expect(named.status).toBe(2);
    expect(named.stderr).toContain('secret-bearing');
    expect(named.stderr).not.toContain('could not be checked');
    expect(alias.status).toBe(2);
    expect(alias.stdout).toBe('');
    expect(alias.stderr).toContain('could not be checked');
    expect(alias.stderr).toContain('short-name alias');
    expect(alias.stderr).not.toContain('secret-bearing');
    expect(aliasNamed.status).toBe(2);
    expect(aliasNamed.stderr).toContain('secret-bearing');
    expect(aliasNamed.stderr).not.toContain('could not be checked');
  }, 60_000);
});
