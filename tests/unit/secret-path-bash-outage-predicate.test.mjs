/**
 * backlog.fix.read-hooks-refuse-secret-bearing-paths: the child Bash hook's outage fallthrough does not
 * run a command that could reach a secret, isSecretBearingPath agrees with protectedPathRule and fails
 * closed, the three read hooks carry one predicate, and the shell read policy drops .mcp.json.
 * Every hook spawn passes a spawnSync timeout.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import yaml from '../../packages/hooks/lib/js-yaml.mjs';
import { isSecretBearingPath, outageWordsReachSecret } from '../../packages/hooks/read/redirect-read-bash-to-agent.mjs';
import { protectedPathRule } from '../../packages/mcp-rks/src/shared/content-egress-policy.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const READ_HOOKS = path.join(REPO_ROOT, 'packages', 'hooks', 'read');
const BASH_HOOK = path.join(READ_HOOKS, 'redirect-read-bash-to-agent.mjs');
const SPAWN_TIMEOUT = 15_000;
const DENY_JSON = '"permissionDecision":"deny"';
const FALLTHROUGH = 'research_agent_outage_fallthrough';
const AGREEMENT_ROOT = path.join(os.tmpdir(), 'srp-agreement-root');
const TABLE = [
  '.env', '.env.local', '.ENV', '.envrc', 'nested/dir/.env', '.mcp.json', '.dev.vars', '.dev.vars.local',
  'server.pem', 'tls.key', 'k.pem.', 'notes/.env:stream', 'credentials.json', 'credentials', '.npmrc',
  '.pypirc', 'secrets/a.txt', 'a/credentials/b.txt', 'config/database.yml', 'app/config/credentials.json',
  '.aws/config', '.ssh/id_x', 'a~1/b.txt', '.\uFF25\uFF2E\uFF36',
  'README.md', 'package.json', 'src/keyboard.ts', 'notes/secrets-plan.md', 'docs/env.md', '.mcp.json.bak',
  'x.mcp.json', 'src/credential.mjs', 'src/monkey.keys', 'config/database.yaml',
];

const roots = [];
afterEach(() => {
  while (roots.length > 0) fs.rmSync(roots.pop(), { recursive: true, force: true });
});

function makeRoot() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'srp-bash-')));
  roots.push(root);
  return root;
}

function writeBreadcrumb(root) {
  const dir = path.join(root, '.rks', 'telemetry');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'research-agent-outage.json'),
    JSON.stringify({ timestamp: new Date().toISOString(), category: 'network' }));
}

function bashHook(root, command) {
  const r = spawnSync(process.execPath, [BASH_HOOK], {
    input: JSON.stringify({ tool_name: 'Bash', tool_input: { command } }),
    encoding: 'utf8',
    timeout: SPAWN_TIMEOUT,
    env: { ...process.env, CLAUDE_PROJECT_DIR: root, ROUTEKIT_PROJECT_ROOT: root, RKS_GUARDRAILS: '' },
  });
  return { error: r.error, status: r.status, stdout: r.stdout || '', stderr: r.stderr || '' };
}

function outageEvents(root) {
  const dir = path.join(root, '.rks', 'telemetry');
  if (!fs.existsSync(dir)) return '';
  return fs.readdirSync(dir)
    .filter((f) => f.startsWith('events-'))
    .map((f) => fs.readFileSync(path.join(dir, f), 'utf8'))
    .join('\n');
}

function predicateBlock(file) {
  const src = fs.readFileSync(path.join(READ_HOOKS, file), 'utf8');
  const start = src.indexOf('const SECRET_BASENAMES');
  const fn = src.indexOf('function isSecretBearingPath', start);
  const end = src.indexOf('\n}\n', fn);
  const ok = start > -1 && fn > start && end > fn;
  const block = ok ? src.slice(start, end + 2).replace('export function isSecretBearingPath', 'function isSecretBearingPath') : '';
  return { ok, block };
}

function refusalReasonBlock(file) {
  const src = fs.readFileSync(path.join(READ_HOOKS, file), 'utf8');
  const start = src.indexOf('function secretRefusalReason(');
  const end = src.indexOf('\n}\n', start);
  return start > -1 && end > start ? src.slice(start, end + 2) : '';
}

describe('redirect-read-bash-to-agent outage fallthrough and secret paths', () => {
  it('under a fresh breadcrumb a command reaching a secret, a glob or a recursive grep is not run directly', () => {
    const outsideMcp = path.join(os.tmpdir(), 'x', '.mcp.json');
    const commands = [
      'cat .env', 'head .mcp.json', `cat ${outsideMcp}`, 'tail .ssh/id_x',
      'grep -r TOKEN .', 'grep -rn TOKEN src', 'cat .e*',
    ];
    const failures = [];
    for (const command of commands) {
      const root = makeRoot();
      writeBreadcrumb(root);
      const r = bashHook(root, command);
      const denied = r.error === undefined && r.status === 0 && r.stdout.includes(DENY_JSON);
      const fellThrough = outageEvents(root).includes(FALLTHROUGH);
      if (!denied || fellThrough) failures.push(`${command}: status ${r.status}, denied ${denied}, fellThrough ${fellThrough}`);
    }
    expect(commands).toHaveLength(7);
    expect(failures).toEqual([]);
  }, 120_000);

  it('under a fresh breadcrumb cat README.md and ls notes still fall through', () => {
    const results = ['cat README.md', 'ls notes'].map((command) => {
      const root = makeRoot();
      writeBreadcrumb(root);
      const r = bashHook(root, command);
      return { command, status: r.status, denied: r.stdout.includes(DENY_JSON), fellThrough: outageEvents(root).includes(FALLTHROUGH) };
    });
    expect(results).toEqual([
      { command: 'cat README.md', status: 0, denied: false, fellThrough: true },
      { command: 'ls notes', status: 0, denied: false, fellThrough: true },
    ]);
  }, 60_000);
});

describe('isSecretBearingPath', () => {
  it('agrees with protectedPathRule on a shared table of project-relative paths', () => {
    const mismatches = TABLE.filter((p) => (protectedPathRule(p) !== null) !== isSecretBearingPath(p, AGREEMENT_ROOT));
    const refusedCount = TABLE.filter((p) => isSecretBearingPath(p, AGREEMENT_ROOT)).length;
    expect(mismatches).toEqual([]);
    expect(refusedCount).toBeGreaterThan(10);
    expect(refusedCount).toBeLessThan(TABLE.length);
  });

  it('fails closed on malformed input and answers false for a non-string or empty path', () => {
    expect(outageWordsReachSecret('cat .env')).toBe(true);
    expect(outageWordsReachSecret(['cat', 42])).toBe(true);
    expect(outageWordsReachSecret(['cat', 'README.md'], AGREEMENT_ROOT)).toBe(false);
    expect(isSecretBearingPath('notes/a\u0001b.md', AGREEMENT_ROOT)).toBe(true);
    expect(isSecretBearingPath('notes\\x.md', AGREEMENT_ROOT)).toBe(path.sep === '/');
    expect(isSecretBearingPath(42, AGREEMENT_ROOT)).toBe(false);
    expect(isSecretBearingPath('', AGREEMENT_ROOT)).toBe(false);
    expect(isSecretBearingPath('README.md', AGREEMENT_ROOT)).toBe(false);
  });
});

describe('secret predicate source parity and shell read policy', () => {
  it('the three read hooks carry the same SECRET lists and predicate bodies', () => {
    const redirect = predicateBlock('redirect-read-to-agent.mjs');
    const provenance = predicateBlock('enforce-read-provenance.mjs');
    const bash = predicateBlock('redirect-read-bash-to-agent.mjs');
    const bashSrc = fs.readFileSync(BASH_HOOK, 'utf8');
    expect(redirect.ok).toBe(true);
    expect(provenance.ok).toBe(true);
    expect(bash.ok).toBe(true);
    expect(bashSrc).toContain('export function isSecretBearingPath(');
    expect(provenance.block).toBe(redirect.block);
    expect(bash.block).toBe(redirect.block);
  });

  it('read-policy.yaml runtime_paths no longer list .mcp.json', () => {
    const policy = yaml.load(fs.readFileSync(path.join(REPO_ROOT, '.routekit', 'read-policy.yaml'), 'utf8'));
    const rp = policy.provenance_enforcement.runtime_paths;
    expect(Array.isArray(rp)).toBe(true);
    expect(rp).toContain('tsconfig.json');
    expect(rp).not.toContain('.mcp.json');
  });

  it('redirect-read-to-agent and enforce-read-provenance carry the same secretRefusalReason body', () => {
    const redirect = refusalReasonBlock('redirect-read-to-agent.mjs');
    const provenance = refusalReasonBlock('enforce-read-provenance.mjs');
    expect(redirect).toContain('return "secret_bearing_path";');
    expect(redirect).toContain('return "secret_check_failed_closed";');
    expect(provenance).toBe(redirect);
  });
});
