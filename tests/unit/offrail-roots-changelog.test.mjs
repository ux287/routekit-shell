/**
 * Pins the offRail.roots scope boundary after adding CHANGELOG.md.
 *
 * offRail.roots is the allowlist deciding which files rks_guardrails_off may
 * write, so this is a security/scope boundary, not a config list. Presence of
 * the string in the array is NOT sufficient evidence that the change works —
 * these tests exercise authorization through guardrailsOff itself, in both
 * directions: CHANGELOG.md authorized, docs/CHANGELOG.md denied.
 *
 * matchesOffRailRoot and targetFilesMatchRoots are module-private (no `export`),
 * so the matcher cannot be imported directly; it is reachable only through
 * guardrailsOff. Line numbers in these comments were re-derived at the build
 * commit — per this story's CITATION ACCURACY requirement, a transcribed line
 * number is not evidence.
 *
 * (backlog.feat.offrail-roots-changelog-md)
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { loadTrustAnchor } from '../../packages/mcp-rks/src/shared/guard-approval-verify.mjs';
import { checkGuardClearance, classifyProject } from '../../packages/mcp-rks/src/shared/guard-review-store.mjs';
import { isGuardPath } from '../../packages/mcp-rks/src/shared/guard-surface.mjs';

// backlog.feat.guard-change-refused-before-build. The trust anchor is never read in this file (AC34).
// A guard target's clearance comes only from this in-process mock, never from a file: guardMock.files is
// set only by the three AUTHORIZES guard cases, and is reset before every test.
const guardMock = vi.hoisted(() => ({ files: null }));
vi.mock('../../packages/mcp-rks/src/shared/guard-approval-verify.mjs', async (importOriginal) => ({
  ...(await importOriginal()),
  loadTrustAnchor: vi.fn(() => []),
}));
vi.mock('../../packages/mcp-rks/src/shared/guard-review-store.mjs', async (importOriginal) => {
  const original = await importOriginal();
  return {
    ...original,
    checkGuardClearance: vi.fn((projectRoot, storyId) =>
      guardMock.files
        ? { clear: true, reason: 'user_approved', projectKind: 'routekit', files: [...guardMock.files] }
        : original.checkGuardClearance(projectRoot, storyId)),
  };
});

/** The guard paths among the five targets of backlog.feat.shell-cursor-mcp-json-portable-published. */
const SHELL_CURSOR_GUARD_FILES = ['.cursor/mcp.json', '.routekit/publish-profiles.yaml', 'packages/mcp-rks/src/server/publish.mjs'];
import path from 'path';
import fs from 'fs';
import os from 'os';
import { spawnSync } from 'child_process';
import { initGitRepo } from '../helpers/tmp.mjs';
import { fileURLToPath } from 'url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

/** The repository's REAL config — the artifact this story changes. */
const realProjectJson = JSON.parse(
  fs.readFileSync(path.join(REPO_ROOT, '.rks', 'project.json'), 'utf8'),
);
const realRoots = realProjectJson.offRail.roots;

let tmpDir;
let guardrailsOff;
let resolveOffRailConfig;

/** Mirrors the helper in tests/unit/guardrails-off-guidance.spec.mjs. */
function seedProject({ offRail, problemId, targetFiles }) {
  fs.mkdirSync(path.join(tmpDir, '.rks'), { recursive: true });
  fs.mkdirSync(path.join(tmpDir, '.routekit', 'hooks'), { recursive: true });
  fs.mkdirSync(path.join(tmpDir, 'notes'), { recursive: true });
  // AC45: a routekit copy, so no case here passes because its fixture was classified as a child.
  fs.mkdirSync(path.join(tmpDir, 'packages', 'mcp-rks'), { recursive: true });
  fs.writeFileSync(path.join(tmpDir, 'packages', 'mcp-rks', 'package.json'), '{ "name": "@routekit/mcp-rks" }\n');
  fs.writeFileSync(
    path.join(tmpDir, '.rks', 'project.json'),
    JSON.stringify(offRail === undefined ? {} : { offRail }, null, 2),
  );
  if (problemId) {
    const fm = [
      '---',
      `id: "${problemId}"`,
      'title: "Test"',
      'desc: "test"',
      'phase: "arch-approved"',
      'targetFiles:',
      ...targetFiles.flatMap((p) => [`  - path: "${p}"`, '    op: "edit"', '    desc: "test"']),
      '---',
      '',
      '## Problem',
      'test',
    ].join('\n');
    fs.writeFileSync(path.join(tmpDir, 'notes', `${problemId}.md`), fm);
  }
}

/** A fresh temp repo with one commit: a session opens only when git's state can be read. */
function newFixtureRoot() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'offrail-roots-changelog-'));
  initGitRepo(dir);
  const commit = spawnSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.com', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=.git/hooks', 'commit', '-q', '--allow-empty', '-m', 'init'], { cwd: dir, encoding: 'utf8', timeout: 15_000 });
  if (commit.status !== 0) throw new Error(`fixture commit failed: ${commit.stderr}`);
  return dir;
}

// Earlier roots of a test that runs several cases; each case gets a fresh root (one session per root).
const extraRoots = [];
function nextFixtureRoot() {
  extraRoots.push(tmpDir);
  tmpDir = newFixtureRoot();
  return tmpDir;
}

beforeEach(async () => {
  ({ guardrailsOff, resolveOffRailConfig } = await import(
    '../../packages/mcp-rks/src/server/guardrails-audit.mjs'
  ));
  guardMock.files = null;
  vi.mocked(checkGuardClearance).mockClear();
  tmpDir = newFixtureRoot();
});

afterEach(() => {
  guardMock.files = null;
  for (const dir of [tmpDir, ...extraRoots.splice(0)]) {
    if (dir && fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('offRail.roots — CHANGELOG.md entry', () => {
  it('contains the exact bare string, with no wildcard variant', () => {
    expect(realRoots).toContain('CHANGELOG.md');
    // The bare literal is the narrowest form this matcher can express. A
    // wildcard would be strictly broader and is the wrong fix here.
    expect(realRoots).not.toContain('CHANGELOG*');
    expect(realRoots).not.toContain('CHANGELOG.md*');
    expect(realRoots).not.toContain('CHANGELOG.md/*');
  });

  it('has exactly 34 string entries and every entry is a non-empty string', () => {
    expect(realRoots).toHaveLength(34);
    for (const entry of realRoots) {
      expect(typeof entry).toBe('string');
      expect(entry.trim()).toBe(entry);
      expect(entry.length).toBeGreaterThan(0);
    }
  });

  it('leaves offRail.enabled true and the surrounding config intact', () => {
    expect(realProjectJson.offRail.enabled).toBe(true);
    // backlog.fix.mirror-ci-green-unship-doc-integrity-tests — AC5. `.rks/project.json` is one
    // of the seven classes normalizeExportIdentity rewrites, so the id is the upstream name here
    // and the public name on the mirror. Both are CORRECT in their own topology; what would be
    // wrong is a third value. Accept exactly the two the profile declares — this still fails on
    // any other id, and it cannot be satisfied by comparing the value to itself.
    const profileSrc = fs.readFileSync(
      path.join(REPO_ROOT, '.routekit', 'publish-profiles.yaml'), 'utf8',
    );
    expect(realProjectJson.id).toBeTruthy();
    expect(
      profileSrc,
      `project id "${realProjectJson.id}" is neither identity value declared in the publish profile`,
    ).toMatch(new RegExp(`^\\s*(from|to):\\s*${realProjectJson.id}\\s*$`, 'm'));
    // Every root-level maintained file is now an offRail root — the coherence
    // property this story delivers.
    for (const rootFile of ['LICENSE', 'README.md', 'SECURITY.md', 'CLAUDE.md', 'CHANGELOG.md']) {
      expect(realRoots).toContain(rootFile);
    }
  });

  it('is still a valid configured offRail block', () => {
    const resolved = resolveOffRailConfig(realProjectJson);
    expect(resolved.mode).toBe('configured');
    expect(resolved.roots).toContain('CHANGELOG.md');
  });
});

describe('offRail.roots — CHANGELOG.md authorization is exercised, not assumed', () => {
  it('AUTHORIZES a story whose targetFiles are [CHANGELOG.md]', async () => {
    // Seeded with the REAL roots array: this assertion fails before the change
    // and passes only after it, so it cannot pass vacuously.
    seedProject({
      offRail: { enabled: true, roots: realRoots },
      problemId: 'backlog.feat.test',
      targetFiles: ['CHANGELOG.md'],
    });

    const res = await guardrailsOff(tmpDir, 'test', 'all', 'backlog.feat.test', 'test-project');

    expect(res.reason).not.toBe('non_core_work');
    expect(res.ok).toBe(true);
  });

  it('SCOPE BOUND: denies a nested docs/CHANGELOG.md', async () => {
    // Matching is filePath.startsWith(prefix) over REPO-RELATIVE paths, so a
    // bare root-file entry cannot authorize a nested path.
    seedProject({
      offRail: { enabled: true, roots: realRoots },
      problemId: 'backlog.feat.test',
      targetFiles: ['docs/CHANGELOG.md'],
    });

    const res = await guardrailsOff(tmpDir, 'test', 'all', 'backlog.feat.test', 'test-project');

    expect(res.ok).toBe(false);
    expect(res.reason).toBe('non_core_work');
  });

  it('negative control: the roots array is what grants it, not the filename', async () => {
    // Same targetFile, roots WITHOUT the entry -> denied. Proves the previous
    // authorization came from the config change and nothing else.
    seedProject({
      offRail: { enabled: true, roots: realRoots.filter((r) => r !== 'CHANGELOG.md') },
      problemId: 'backlog.feat.test',
      targetFiles: ['CHANGELOG.md'],
    });

    const res = await guardrailsOff(tmpDir, 'test', 'all', 'backlog.feat.test', 'test-project');

    expect(res.ok).toBe(false);
    expect(res.reason).toBe('non_core_work');
  });
});

// backlog.feat.offrail-roots-evals — evals/* admits the eval suite tree.
const EVAL_PATHS = [
  'evals/catalog.yaml',
  'evals/README.md',
  'evals/rag-retrieval-v1/questions.json',
  'evals/rag-retrieval-v1/results/2026-11-10-f9d04b7f7.json',
];

describe('offRail.roots — evals/* entry', () => {
  it('contains evals/* exactly once, appended as the last entry after .gitleaks.toml', () => {
    expect(realRoots.filter((r) => r === 'evals/*')).toHaveLength(1);
    expect(realRoots[realRoots.length - 1]).toBe('evals/*');
    expect(realRoots[realRoots.length - 2]).toBe('.gitleaks.toml');
  });

  it('keeps offRail.enabled true and resolves as a configured block containing evals/*', () => {
    expect(realProjectJson.offRail.enabled).toBe(true);
    const resolved = resolveOffRailConfig(realProjectJson);
    expect(resolved.mode).toBe('configured');
    expect(resolved.roots).toContain('evals/*');
  });
});

// backlog.feat.offrail-roots-cursor-rules: `.cursor/rules/*` is the narrowest root that
// admits a generated Cursor rule file while leaving Cursor hook files outside off-rail
// scope. backlog.feat.offrail-roots-cursor-mcp-json later admitted `.cursor/mcp.json` as its
// own bare literal; see the `.cursor/mcp.json` describe blocks below.
const CURSOR_RULE_PATH = '.cursor/rules/rks-shell-dispatcher.mdc';

describe('offRail.roots — .cursor/rules/* entry', () => {
  it('contains .cursor/rules/* exactly once, with no broader .cursor or .cursor/* entry', () => {
    expect(realRoots.filter((r) => r === '.cursor/rules/*')).toHaveLength(1);
    expect(realRoots).not.toContain('.cursor/*');
    expect(realRoots).not.toContain('.cursor');
    expect(realRoots).not.toContain('.cursor/');
  });

  it('keeps offRail.enabled true and resolves as a configured block containing .cursor/rules/*', () => {
    expect(realProjectJson.offRail.enabled).toBe(true);
    const resolved = resolveOffRailConfig(realProjectJson);
    expect(resolved.mode).toBe('configured');
    expect(resolved.roots).toContain('.cursor/rules/*');
  });
});

describe('offRail.roots — .cursor/rules/* authorization is exercised, not assumed', () => {
  it('AUTHORIZES a story whose targetFiles are [.cursor/rules/rks-shell-dispatcher.mdc]', async () => {
    guardMock.files = [CURSOR_RULE_PATH]; // backlog.feat.guard-change-refused-before-build: in-process user_approved clearance
    seedProject({
      offRail: { enabled: true, roots: realRoots },
      problemId: 'backlog.feat.test',
      targetFiles: [CURSOR_RULE_PATH],
    });

    const res = await guardrailsOff(tmpDir, 'test', 'all', 'backlog.feat.test', 'test-project');

    expect(res.reason).not.toBe('non_core_work');
    expect(res.ok).toBe(true);
  });

  it('negative control: without .cursor/mcp.json the same path is denied', async () => {
    seedProject({
      offRail: { enabled: true, roots: realRoots.filter((r) => r !== '.cursor/mcp.json') },
      problemId: 'backlog.feat.test',
      targetFiles: ['.cursor/mcp.json'],
    });

    const res = await guardrailsOff(tmpDir, 'test', 'all', 'backlog.feat.test', 'test-project');

    expect(res.ok).toBe(false);
    expect(res.reason).toBe('non_core_work');
  });

  it('SCOPE BOUND: denies [.cursor/hooks.json]', async () => {
    seedProject({
      offRail: { enabled: true, roots: realRoots },
      problemId: 'backlog.feat.test',
      targetFiles: ['.cursor/hooks.json'],
    });

    const res = await guardrailsOff(tmpDir, 'test', 'all', 'backlog.feat.test', 'test-project');

    expect(res.ok).toBe(false);
    expect(res.reason).toBe('non_core_work');
  });

  it('negative control: without .cursor/rules/* the same rule path is denied', async () => {
    seedProject({
      offRail: { enabled: true, roots: realRoots.filter((r) => r !== '.cursor/rules/*') },
      problemId: 'backlog.feat.test',
      targetFiles: [CURSOR_RULE_PATH],
    });

    const res = await guardrailsOff(tmpDir, 'test', 'all', 'backlog.feat.test', 'test-project');

    expect(res.ok).toBe(false);
    expect(res.reason).toBe('non_core_work');
  });
});

// backlog.feat.offrail-roots-cursor-mcp-json: `.cursor/mcp.json` is admitted as a bare literal,
// mirroring `.mcp.json`. No broader `.cursor` root is added.
const SHELL_CURSOR_MCP_TARGETS = [
  '.cursor/mcp.json',
  '.routekit/publish-profiles.yaml',
  'packages/mcp-rks/src/server/publish.mjs',
  'tests/unit/shell-cursor-mcp-json-portable.test.mjs',
  'tests/unit/publish-identity.test.mjs',
];

describe('offRail.roots — .cursor/mcp.json entry', () => {
  it('contains .cursor/mcp.json exactly once, as a bare literal immediately after .cursor/rules/*', () => {
    expect(realRoots.filter((r) => r === '.cursor/mcp.json')).toHaveLength(1);
    const rulesIdx = realRoots.indexOf('.cursor/rules/*');
    expect(rulesIdx).toBeGreaterThanOrEqual(0);
    expect(realRoots[rulesIdx + 1]).toBe('.cursor/mcp.json');
    expect(realRoots).not.toContain('.cursor/mcp*');
    expect(realRoots).not.toContain('.cursor/mcp.json*');
  });

  it('keeps offRail.enabled true and resolves as a configured block containing .cursor/mcp.json', () => {
    expect(realProjectJson.offRail.enabled).toBe(true);
    const resolved = resolveOffRailConfig(realProjectJson);
    expect(resolved.mode).toBe('configured');
    expect(resolved.roots).toContain('.cursor/mcp.json');
  });
});

describe('offRail.roots — .cursor/mcp.json authorization is exercised, not assumed', () => {
  it('AUTHORIZES a story whose targetFiles are [.cursor/mcp.json]', async () => {
    guardMock.files = ['.cursor/mcp.json']; // backlog.feat.guard-change-refused-before-build: in-process user_approved clearance
    seedProject({
      offRail: { enabled: true, roots: realRoots },
      problemId: 'backlog.feat.test',
      targetFiles: ['.cursor/mcp.json'],
    });

    const res = await guardrailsOff(tmpDir, 'test', 'all', 'backlog.feat.test', 'test-project');

    expect(res.reason).not.toBe('non_core_work');
    expect(res.ok).toBe(true);
  });

  it('AUTHORIZES the five targetFiles of backlog.feat.shell-cursor-mcp-json-portable-published', async () => {
    guardMock.files = SHELL_CURSOR_GUARD_FILES; // backlog.feat.guard-change-refused-before-build: every guard path among the five
    seedProject({
      offRail: { enabled: true, roots: realRoots },
      problemId: 'backlog.feat.test',
      targetFiles: SHELL_CURSOR_MCP_TARGETS,
    });

    const res = await guardrailsOff(tmpDir, 'test', 'all', 'backlog.feat.test', 'test-project');

    expect(res.reason).not.toBe('non_core_work');
    expect(res.ok).toBe(true);
  });
});

describe('offRail.roots — the fixture is a routekit copy', () => {
  it('seedProject writes packages/mcp-rks/package.json and classifyProject returns routekit', () => {
    seedProject({ offRail: { enabled: true, roots: realRoots }, problemId: 'backlog.feat.test', targetFiles: ['CHANGELOG.md'] });
    expect(fs.existsSync(path.join(tmpDir, 'packages', 'mcp-rks', 'package.json'))).toBe(true);
    expect(vi.isMockFunction(classifyProject)).toBe(false);
    expect(classifyProject(tmpDir)).toBe('routekit');
  });

  it('the user_approved cases write no approval record, signature or stored review to disk', async () => {
    const cases = [
      { targetFiles: [CURSOR_RULE_PATH], files: [CURSOR_RULE_PATH] },
      { targetFiles: ['.cursor/mcp.json'], files: ['.cursor/mcp.json'] },
      { targetFiles: SHELL_CURSOR_MCP_TARGETS, files: SHELL_CURSOR_GUARD_FILES },
    ];
    const seen = [];
    for (const c of cases) {
      nextFixtureRoot();
      seedProject({ offRail: { enabled: true, roots: realRoots }, problemId: 'backlog.feat.test', targetFiles: c.targetFiles });
      guardMock.files = c.files;
      vi.mocked(checkGuardClearance).mockClear();
      const res = await guardrailsOff(tmpDir, 'test', 'all', 'backlog.feat.test', 'test-project');
      guardMock.files = null;
      seen.push({
        ok: res.ok,
        mockCalled: vi.mocked(checkGuardClearance).mock.calls.some(([, id]) => id === 'backlog.feat.test'),
        approvalsDir: fs.existsSync(path.join(tmpDir, '.rks', 'state', 'guard-approvals')),
        storedReview: fs.readFileSync(path.join(tmpDir, 'notes', 'backlog.feat.test.md'), 'utf8').includes('arch_guard_review'),
      });
    }
    const expected = { ok: true, mockCalled: true, approvalsDir: false, storedReview: false };
    expect(seen).toEqual([expected, expected, expected]);
  });
});

describe('offRail.roots — the guard check runs after path admission', () => {
  it('the three .cursor/ denial cases get non_core_work without calling checkGuardClearance', async () => {
    const cases = [
      { roots: realRoots.filter((r) => r !== '.cursor/mcp.json'), targetFiles: ['.cursor/mcp.json'] },
      { roots: realRoots, targetFiles: ['.cursor/hooks.json'] },
      { roots: realRoots.filter((r) => r !== '.cursor/rules/*'), targetFiles: [CURSOR_RULE_PATH] },
    ];
    const results = [];
    for (const c of cases) {
      nextFixtureRoot();
      seedProject({ offRail: { enabled: true, roots: c.roots }, problemId: 'backlog.feat.test', targetFiles: c.targetFiles });
      const res = await guardrailsOff(tmpDir, 'test', 'all', 'backlog.feat.test', 'test-project');
      results.push([res.ok, res.reason]);
    }
    expect(guardMock.files).toBeNull();
    expect(results).toEqual([
      [false, 'non_core_work'],
      [false, 'non_core_work'],
      [false, 'non_core_work'],
    ]);
    expect(checkGuardClearance).not.toHaveBeenCalled();
  });

  it('loadTrustAnchor is a vi.mock and the CHANGELOG.md and eval suite cases still authorize', async () => {
    expect(vi.isMockFunction(loadTrustAnchor)).toBe(true);
    const results = [];
    for (const targetFiles of [['CHANGELOG.md'], EVAL_PATHS]) {
      nextFixtureRoot();
      seedProject({ offRail: { enabled: true, roots: realRoots }, problemId: 'backlog.feat.test', targetFiles });
      const res = await guardrailsOff(tmpDir, 'test', 'all', 'backlog.feat.test', 'test-project');
      results.push({ ok: res.ok, nonCore: res.reason === 'non_core_work' });
    }
    expect(results).toEqual([{ ok: true, nonCore: false }, { ok: true, nonCore: false }]);
    // The original checkGuardClearance ran for both, in the routekit-classified fixture, and cleared them.
    const reasons = vi.mocked(checkGuardClearance).mock.results.map((r) => r.value?.reason);
    expect(reasons.length).toBeGreaterThanOrEqual(2);
    expect(new Set(reasons)).toEqual(new Set(['no_guard_files']));
  });

  it('the guard-review-store mock is partial and returns user_approved only for the three AUTHORIZES guard cases', async () => {
    expect(vi.isMockFunction(checkGuardClearance)).toBe(true);
    expect(vi.isMockFunction(classifyProject)).toBe(false);
    expect(SHELL_CURSOR_MCP_TARGETS.filter((p) => isGuardPath(p))).toEqual(SHELL_CURSOR_GUARD_FILES);

    seedProject({ offRail: { enabled: true, roots: realRoots }, problemId: 'backlog.feat.test', targetFiles: ['CHANGELOG.md'] });
    expect(classifyProject(tmpDir)).toBe('routekit');
    const plain = await guardrailsOff(tmpDir, 'test', 'all', 'backlog.feat.test', 'test-project');
    expect(plain.ok).toBe(true);
    const plainReasons = vi.mocked(checkGuardClearance).mock.results.map((r) => r.value?.reason);
    expect(plainReasons).toContain('no_guard_files');
    expect(plainReasons).not.toContain('user_approved');

    vi.mocked(checkGuardClearance).mockClear();
    for (const c of [
      { targetFiles: [CURSOR_RULE_PATH], files: [CURSOR_RULE_PATH] },
      { targetFiles: ['.cursor/mcp.json'], files: ['.cursor/mcp.json'] },
      { targetFiles: SHELL_CURSOR_MCP_TARGETS, files: SHELL_CURSOR_GUARD_FILES },
    ]) {
      nextFixtureRoot();
      seedProject({ offRail: { enabled: true, roots: realRoots }, problemId: 'backlog.feat.test', targetFiles: c.targetFiles });
      guardMock.files = c.files;
      await guardrailsOff(tmpDir, 'test', 'all', 'backlog.feat.test', 'test-project');
      guardMock.files = null;
    }
    const approved = vi.mocked(checkGuardClearance).mock.results.map((r) => r.value);
    expect(approved.length).toBeGreaterThanOrEqual(3);
    expect(new Set(approved.map((v) => `${v.reason}/${v.projectKind}/${v.clear}`))).toEqual(new Set(['user_approved/routekit/true']));
    expect(new Set(approved.map((v) => v.files.join(',')))).toEqual(
      new Set([CURSOR_RULE_PATH, '.cursor/mcp.json', SHELL_CURSOR_GUARD_FILES.join(',')]),
    );
  });
});

describe('offRail.roots — evals/* authorization is exercised, not assumed', () => {
  it('AUTHORIZES a story whose targetFiles are the four eval suite paths', async () => {
    seedProject({
      offRail: { enabled: true, roots: realRoots },
      problemId: 'backlog.feat.test',
      targetFiles: EVAL_PATHS,
    });

    const res = await guardrailsOff(tmpDir, 'test', 'all', 'backlog.feat.test', 'test-project');

    expect(res.reason).not.toBe('non_core_work');
    expect(res.ok).toBe(true);
  });

  it('SCOPE BOUND: denies a nested docs/evals/x.json', async () => {
    seedProject({
      offRail: { enabled: true, roots: realRoots },
      problemId: 'backlog.feat.test',
      targetFiles: ['docs/evals/x.json'],
    });

    const res = await guardrailsOff(tmpDir, 'test', 'all', 'backlog.feat.test', 'test-project');

    expect(res.ok).toBe(false);
    expect(res.reason).toBe('non_core_work');
  });

  it('negative control: without evals/* the same eval paths are denied', async () => {
    seedProject({
      offRail: { enabled: true, roots: realRoots.filter((r) => r !== 'evals/*') },
      problemId: 'backlog.feat.test',
      targetFiles: EVAL_PATHS,
    });

    const res = await guardrailsOff(tmpDir, 'test', 'all', 'backlog.feat.test', 'test-project');

    expect(res.ok).toBe(false);
    expect(res.reason).toBe('non_core_work');
  });
});
