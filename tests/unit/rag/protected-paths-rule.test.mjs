/**
 * backlog.fix.rag-embed-refuses-secret-bearing-paths: the one protected-path rule.
 *
 * Names only: no fixture file is created. The only files read are the two repo sources named
 * below, to prove the rule has one definition (AC1).
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  PROTECTED_PATH_RULES,
  protectedPathRule as leafRule,
  isProtectedIndexPath,
} from '@routekit/rag/protected-paths';
import {
  CONTENT_EGRESS_RULES,
  protectedPathRule as policyRule,
} from '../../../packages/mcp-rks/src/shared/content-egress-policy.mjs';
import { GUARD_PATHS, isGuardPath } from '../../../packages/mcp-rks/src/shared/guard-surface.mjs';

const LEAF_SRC = fileURLToPath(new URL('../../../packages/rag/src/protected-paths.mjs', import.meta.url));
const POLICY_SRC = fileURLToPath(new URL('../../../packages/mcp-rks/src/shared/content-egress-policy.mjs', import.meta.url));

const REPRESENTATIVES = [
  '.mcp.json',
  '.npmrc',
  '.pypirc',
  '.env',
  '.env.local',
  '.env.example',
  '.dev.vars',
  'credentials.txt',
  'certs/server.pem',
  'keys/a.KEY',
  'secrets/x.txt',
  'credentials/x.txt',
  '.aws/config',
  '.ssh/id_test',
  'config/database.yml',
  'app/config/credentials.json',
];

const MIXED_CASE = [
  '.MCP.json',
  '.NpmRC',
  '.PYPIRC',
  '.ENV',
  '.Env.Local',
  '.ENV.Example',
  '.Dev.Vars',
  'Credentials.TXT',
  'certs/server.PEM',
  'keys/a.Key',
  'Secrets/x.txt',
  'CREDENTIALS/x.txt',
  '.AWS/config',
  '.Ssh/id_test',
  'Config/Database.YML',
  'app/CONFIG/Credentials.Json',
];

const ORDINARY = ['src/index.mjs', 'README.md', 'notes/backlog.alpha.md', 'config/app.yml'];

describe('protected-path rule has one definition', () => {
  it('AC1 the leaf has no import statement and exports the rule lists and both functions', () => {
    const src = readFileSync(LEAF_SRC, 'utf8');
    expect(src).not.toMatch(/^\s*import[\s{*'"(]/m);
    expect(Object.keys(PROTECTED_PATH_RULES).sort()).toEqual(['basenamePrefixes', 'basenames', 'directories', 'extensions', 'pathSuffixes']);
    expect(Object.isFrozen(PROTECTED_PATH_RULES)).toBe(true);
    expect(typeof leafRule).toBe('function');
    expect(typeof isProtectedIndexPath).toBe('function');
  });

  it('AC1 the content egress policy re-exports the leaf objects and holds no copy of the rule', () => {
    expect(policyRule).toBe(leafRule);
    expect(CONTENT_EGRESS_RULES).toBe(PROTECTED_PATH_RULES);
    const src = readFileSync(POLICY_SRC, 'utf8');
    expect(src).toContain('@routekit/rag/protected-paths');
    expect(src).not.toContain('const PROTECTED_BASENAMES');
    expect(src).not.toContain('function ruleForSegments');
  });
});

describe('isProtectedIndexPath', () => {
  it('AC3 refuses one representative of every rule', () => {
    expect(REPRESENTATIVES.length).toBe(16);
    expect(REPRESENTATIVES.filter((p) => isProtectedIndexPath(p) !== true)).toEqual([]);
  });

  it('AC3 refuses every representative in mixed case', () => {
    expect(MIXED_CASE.length).toBe(REPRESENTATIVES.length);
    expect(MIXED_CASE.filter((p) => isProtectedIndexPath(p) !== true)).toEqual([]);
  });

  it('AC3 fails closed on empty, non-string and control-character input', () => {
    expect(isProtectedIndexPath('')).toBe(true);
    expect(isProtectedIndexPath(42)).toBe(true);
    expect(isProtectedIndexPath(null)).toBe(true);
    expect(isProtectedIndexPath(undefined)).toBe(true);
    expect(isProtectedIndexPath('src/a\u0001.mjs')).toBe(true);
  });

  it('AC3 admits ordinary paths', () => {
    expect(ORDINARY.map((p) => isProtectedIndexPath(p))).toEqual([false, false, false, false]);
  });
});

describe('guard surface', () => {
  it('AC12 the protected-path leaf and the embedder are exact guard paths', () => {
    expect(GUARD_PATHS).toContain('packages/rag/src/protected-paths.mjs');
    expect(GUARD_PATHS).toContain('packages/rag/src/embed.mjs');
    expect(isGuardPath('packages/rag/src/protected-paths.mjs')).toBe(true);
    expect(isGuardPath('packages/rag/src/embed.mjs')).toBe(true);
    expect(isGuardPath('packages/rag/src/reranker.mjs')).toBe(false);
  });
});
