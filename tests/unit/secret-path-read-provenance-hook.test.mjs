/**
 * backlog.fix.read-hooks-refuse-secret-bearing-paths: enforce-read-provenance refuses a target that
 * names a secret-bearing file before it loads its policy. Spawns the canonical hook with a temp HOME
 * and a spawnSync timeout on every call.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const HOOK = path.join(REPO_ROOT, 'packages', 'hooks', 'read', 'enforce-read-provenance.mjs');
const SPAWN_TIMEOUT = 15_000;

const dirs = [];
afterEach(() => {
  while (dirs.length > 0) fs.rmSync(dirs.pop(), { recursive: true, force: true });
});

function makeDir(prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  dirs.push(dir);
  return dir;
}

function makeRoot() {
  const root = makeDir('srp-prov-');
  fs.mkdirSync(path.join(root, '.rks'), { recursive: true });
  return root;
}

function writeFile(root, rel, text = 'x\n') {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, text);
}

function runHook(root, input) {
  const home = makeDir('srp-prov-home-');
  const env = {
    ...process.env, CLAUDE_PROJECT_DIR: root, ROUTEKIT_PROJECT_ROOT: root, RKS_GUARDRAILS: 'on',
    HOME: home, USERPROFILE: home,
  };
  delete env.RKS_CURSOR_NATIVE_HOOK;
  const r = spawnSync(process.execPath, [HOOK], {
    cwd: root,
    input: JSON.stringify(input),
    encoding: 'utf8',
    timeout: SPAWN_TIMEOUT,
    env,
  });
  return { error: r.error, status: r.status, stdout: r.stdout || '', stderr: r.stderr || '' };
}

const readInput = (filePath) => ({ tool_name: 'Read', tool_input: { file_path: filePath } });
const bashInput = (command) => ({ tool_name: 'Bash', tool_input: { command } });

function readBlocksLog(root) {
  const log = path.join(root, '.routekit', 'telemetry', 'provenance-blocks.log');
  return fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '';
}

function isSecretRefusal(r) {
  return r.error === undefined && r.status === 2 && r.stderr.includes('secret-bearing');
}

describe('enforce-read-provenance refuses secret-bearing targets', () => {
  it('refuses Read, Grep, Glob and Bash targets that name a secret-bearing file', () => {
    const cases = [
      ['Read .env', readInput('.env')],
      ['Grep path .mcp.json', { tool_name: 'Grep', tool_input: { pattern: 'x', path: '.mcp.json' } }],
      ['Grep glob .env*', { tool_name: 'Grep', tool_input: { pattern: 'x', glob: '.env*' } }],
      ['Glob pattern **/.env', { tool_name: 'Glob', tool_input: { pattern: '**/.env' } }],
      ['Bash cat .env', bashInput('cat .env')],
    ];
    const failures = [];
    for (const [label, input] of cases) {
      const r = runHook(makeRoot(), input);
      if (!isSecretRefusal(r)) failures.push(`${label}: status ${r.status}`);
    }
    expect(cases).toHaveLength(5);
    expect(failures).toEqual([]);
  }, 90_000);

  it('refuses before the policy under disabled enforcement, warn mode and a fresh outage breadcrumb', () => {
    const setups = [
      ['enabled false', (root) => writeFile(root, '.routekit/read-policy.yaml', 'provenance_enforcement:\n  enabled: false\n')],
      ['mode warn', (root) => writeFile(root, '.routekit/read-policy.yaml', 'provenance_enforcement:\n  enabled: true\n  mode: warn\n')],
      ['fresh outage breadcrumb', (root) => writeFile(root, '.rks/telemetry/research-agent-outage.json',
        JSON.stringify({ timestamp: new Date().toISOString(), category: 'network' }))],
    ];
    const inputs = [
      ['Read .env', readInput('.env')],
      ['Bash cat ~/.aws/credentials', bashInput('cat ~/.aws/credentials')],
    ];
    const failures = [];
    let checked = 0;
    for (const [setupLabel, setup] of setups) {
      for (const [inputLabel, input] of inputs) {
        const root = makeRoot();
        writeFile(root, '.env');
        setup(root);
        const r = runHook(root, input);
        checked += 1;
        if (!isSecretRefusal(r)) failures.push(`${setupLabel} / ${inputLabel}: status ${r.status}`);
      }
    }
    expect(checked).toBe(6);
    expect(failures).toEqual([]);
  }, 120_000);

  it('absent-policy runtime_paths no longer list .mcp.json', () => {
    const src = fs.readFileSync(HOOK, 'utf8');
    const at = src.indexOf('function loadConfig()');
    const start = src.indexOf('runtime_paths:', at);
    const list = src.slice(start, src.indexOf(']', start));
    expect(at).toBeGreaterThan(-1);
    expect(start).toBeGreaterThan(at);
    expect(list).toContain('tsconfig.json');
    expect(list).not.toContain('.mcp.json');
  });

  it('positive controls leave a Grep pattern unjudged and still admit package.json', () => {
    const grep = runHook(makeRoot(), { tool_name: 'Grep', tool_input: { pattern: '\\.env' } });
    const root = makeRoot();
    writeFile(root, 'package.json', '{}\n');
    const pkg = runHook(root, readInput(path.join(root, 'package.json')));
    expect(grep.error).toBeUndefined();
    expect(grep.stderr).not.toContain('secret-bearing');
    expect(pkg.status).toBe(0);
    expect(pkg.stderr).not.toContain('secret-bearing');
  }, 30_000);

  it('refuses a target the secret check cannot judge with a distinct failed-closed reason and message', () => {
    const cases = [
      ['Bash non-string command', bashInput(42)],
      ['Read control character', readInput('notes/a\u0001b.md')],
      ['Read short-name alias', readInput('a~1/b.txt')],
    ];
    const failures = [];
    for (const [label, input] of cases) {
      const root = makeRoot();
      const r = runHook(root, input);
      const log = readBlocksLog(root);
      const distinct = r.error === undefined && r.status === 2 && r.stderr.includes('could not be checked')
        && !r.stderr.includes('secret-bearing') && log.includes('"reason":"secret_check_failed_closed"')
        && !log.includes('"reason":"secret_bearing_path"');
      if (!distinct) failures.push(`${label}: status ${r.status}`);
    }
    const namedRoot = makeRoot();
    const named = runHook(namedRoot, readInput('.env'));
    const namedLog = readBlocksLog(namedRoot);
    const aliasNamedRoot = makeRoot();
    const aliasNamed = runHook(aliasNamedRoot, readInput('a~1/.env'));
    const aliasNamedLog = readBlocksLog(aliasNamedRoot);
    expect(cases).toHaveLength(3);
    expect(failures).toEqual([]);
    expect(named.status).toBe(2);
    expect(named.stderr).toContain('secret-bearing');
    expect(named.stderr).not.toContain('could not be checked');
    expect(namedLog).toContain('"reason":"secret_bearing_path"');
    expect(namedLog).not.toContain('secret_check_failed_closed');
    expect(aliasNamed.status).toBe(2);
    expect(aliasNamed.stderr).toContain('secret-bearing');
    expect(aliasNamedLog).toContain('"reason":"secret_bearing_path"');
    expect(aliasNamedLog).not.toContain('secret_check_failed_closed');
  }, 60_000);
});
