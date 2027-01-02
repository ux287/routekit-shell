/**
 * backlog.fix.child-bash-protected-rks-config-write-routes
 *
 * Child Bash (guardrails on, read tier) and off-rail (system tier) denial of the Bash routes that can
 * rewrite protected rks config: git apply / git am, git checkout / git restore pathspecs reaching a
 * protected path, and any non-read command naming one (npx, node, a project testCommand token, ...).
 * The protected path lists live in one shared module, packages/hooks/lib/protected-rks-paths.mjs,
 * loaded by guarded dynamic import so a failed or malformed load fails closed.
 *
 * Every spawn runs the CANONICAL hook (or a temp copy of it) against a fresh fs.mkdtempSync root under
 * os.tmpdir(), removed in afterEach; nothing touches the repository's own .rks or .routekit.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isBuiltin } from 'node:module';
import { pathToFileURL } from 'node:url';
import { canonicalHookPath } from '../helpers/hook-path.mjs';
import {
  classifyBashCommand,
  denyReasonFor,
  nonReadDenyOutput,
} from '../../packages/hooks/read/redirect-read-bash-to-agent.mjs';
import {
  PROTECTED_CONFIG_PATHS,
  PROTECTED_STATE_PATHS,
  protectedPathsNamedIn,
} from '../../packages/hooks/lib/protected-rks-paths.mjs';

const REPO_ROOT = path.resolve(new URL('../..', import.meta.url).pathname);
const HOOKS_SRC = path.join(REPO_ROOT, 'packages', 'hooks');
const OFF_RAIL_HOOK = canonicalHookPath('system/block-git-during-off-rail.mjs');
const READ_HOOK = canonicalHookPath('read/redirect-read-bash-to-agent.mjs');
const PROTECTED = { action: 'deny', kind: 'protected-config' };
// backlog.fix.child-bash-git-unseen-environment-fail-closed: nothing is admitted by its first word in
// child Bash. A git command no earlier check denies is git-unseen-environment; a build, test or
// package-manager command (or a former testCommand token) is unknown.
const GIT_UNSEEN = { action: 'deny', kind: 'git-unseen-environment' };
const UNKNOWN = { action: 'deny', kind: 'unknown' };
const READ_REDIRECT = { action: 'redirect', kind: 'read' };
const ALL_PROTECTED = [...PROTECTED_CONFIG_PATHS, ...PROTECTED_STATE_PATHS];
// backlog.fix.offrail-bash-deny-undeclared-commands: every off-rail Bash command that git write routing does not
// take is denied, offrail_bash_undeclared with a valid active-scope.json and offrail_bash_no_session without.
const UNDECLARED = /offrail_bash_undeclared/;
const NO_SESSION = /offrail_bash_no_session/;
const NO_DISABLE = /hooks\.bak|disabl\w*\s+(the\s+)?hooks|turn\s+(the\s+)?hooks\s+off|move\s+(the\s+)?hooks/i;

// Every temp directory made by a test; all are removed in afterEach.
let tempDirs = [];
function mkTemp(prefix = 'rks-bpc-') {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(d);
  return d;
}

function makeRoot({ offRail = true } = {}) {
  const root = mkTemp();
  fs.mkdirSync(path.join(root, '.rks', 'rag'), { recursive: true });
  if (offRail) fs.mkdirSync(path.join(root, '.routekit', 'hooks.bak'), { recursive: true });
  return root;
}

function writeScope(root, scope) {
  const body = typeof scope === 'string' ? scope : JSON.stringify(scope);
  fs.writeFileSync(path.join(root, '.rks', 'active-scope.json'), body);
}

/**
 * Spawn a hook for one Bash command. The single spawnSync call carries the timeout literally; a
 * timed-out or failed child process sets result.error, which is thrown, so it fails the test
 * instead of reading as an allow.
 */
function runHook(hookPath, command, { projectDir, cwd } = {}) {
  const env = { ...process.env, CLAUDE_PROJECT_DIR: projectDir, RKS_GUARDRAILS: '' };
  const result = spawnSync(process.execPath, [hookPath], {
    // The hook input cwd is the project root: off-rail, block-git-during-off-rail denies a payload
    // without an absolute cwd (backlog.fix.protect-rks-state-and-mcp-json-every-posture).
    input: JSON.stringify({ tool_name: 'Bash', tool_input: { command }, cwd: projectDir }),
    encoding: 'utf8',
    cwd: cwd || projectDir,
    env,
    timeout: 15_000,
  });
  if (result.error) throw result.error;
  let out = null;
  try { out = JSON.parse(result.stdout); } catch { out = null; }
  return {
    code: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
    decision: out?.hookSpecificOutput?.permissionDecision ?? null,
    reason: out?.hookSpecificOutput?.permissionDecisionReason ?? '',
    context: out?.hookSpecificOutput?.additionalContext ?? '',
    routedAgent: ((out?.hookSpecificOutput?.additionalContext ?? '').match(/^\s*agent:\s*(\S+)/m) || [])[1] || null,
  };
}

const runOffRail = (root, command, opts = {}) => runHook(OFF_RAIL_HOOK, command, { projectDir: root, ...opts });

function expectAllowed(r) {
  expect(r.code).toBe(0);
  expect(r.stdout).toBe('');
}
function expectDenied(r) {
  expect(r.code).toBe(0);
  expect(r.decision).toBe('deny');
}

let root;
beforeEach(() => { tempDirs = []; root = makeRoot(); });
afterEach(() => {
  for (const d of tempDirs) fs.rmSync(d, { recursive: true, force: true });
  tempDirs = [];
});

// ─────────────────────────────────────────────────────────────────────────────
// Shared lib
// ─────────────────────────────────────────────────────────────────────────────
describe('protected-rks-paths lib', () => {
  it('exports the config and state classes as frozen arrays', () => {
    expect(new Set(PROTECTED_CONFIG_PATHS)).toEqual(new Set([
      '.rks/project.json', '.rks/rag/config.json', '.routekit/command-policy.yaml', '.rks/protected-files.yml',
    ]));
    expect(new Set(PROTECTED_STATE_PATHS)).toEqual(new Set([
      '.rks/active-scope.json', '.rks/telemetry/research-agent-outage.json', '.rks/guardrails-state.json',
      '.rks/state/', '.mcp.json',
      // backlog.fix.offrail-bash-refuses-env-settings-policy-writes
      '.env', '.claude/settings.json', '.claude/settings.local.json', '.rks/review-policy.yaml', '.routekit/scope-policy.yaml',
    ]));
    expect(PROTECTED_CONFIG_PATHS).toHaveLength(4);
    expect(PROTECTED_STATE_PATHS).toHaveLength(10);
    expect(Object.isFrozen(PROTECTED_CONFIG_PATHS)).toBe(true);
    expect(Object.isFrozen(PROTECTED_STATE_PATHS)).toBe(true);
  });

  it('is the single source: both hooks load it by guarded dynamic import and hold no copy of the list', () => {
    for (const rel of ['read/redirect-read-bash-to-agent.mjs', 'system/block-git-during-off-rail.mjs']) {
      const src = fs.readFileSync(path.join(HOOKS_SRC, rel), 'utf8');
      expect(src, rel).toContain('protected-rks-paths.mjs');
      expect(src, rel).toContain('await import(');
      expect(src, rel).not.toMatch(/^\s*import\s[^(]*protected-rks-paths/m);
      expect(src, rel).not.toContain('rag/config.json');
      expect(src, rel).not.toContain('guardrails-state.json');
    }
    const lib = fs.readFileSync(path.join(HOOKS_SRC, 'lib', 'protected-rks-paths.mjs'), 'utf8');
    for (const imp of ['read/redirect-read-bash-to-agent.mjs', 'system/block-git-during-off-rail.mjs', 'system/protect-system-files.mjs']) {
      expect(lib).toContain(imp);
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Guardrails on: classifyBashCommand
// ─────────────────────────────────────────────────────────────────────────────
describe('child Bash (guardrails on): git apply and git am', () => {
  it.each([
    'git apply x.patch', 'git apply --cached x.patch', 'git apply --check x.patch', 'git am x.mbox', 'git apply', 'git am',
  ])('%s is protected-config', (cmd) => {
    expect(classifyBashCommand(cmd, undefined, root)).toMatchObject(PROTECTED);
  });
});

describe('child Bash (guardrails on): checkout and restore pathspecs', () => {
  const cases = () => [
    'git checkout HEAD -- .rks/project.json',
    'git checkout main -- .rks/rag/config.json',
    'git checkout -- .rks',
    'git checkout -- .routekit',
    'git checkout .rks/telemetry',
    'git checkout .',
    'git checkout -- .',
    'git restore .',
    'git restore --staged .',
    'git restore .rks/project.json',
    'git restore --source=HEAD~1 .rks/rag/config.json',
    "git restore '*.json'",
    "git restore ':/'",
    "git checkout HEAD -- ':(top)'",
    'git restore ./.rks/../.rks/project.json',
    'git restore src/../.rks',
    'git restore .RKS/Project.json',
    'git -C .rks checkout -- project.json',
  ];
  it.each(cases())('%s is protected-config', (cmd) => {
    expect(classifyBashCommand(cmd, undefined, root)).toMatchObject(PROTECTED);
  });
  it('git restore <absolute path of .rks/project.json> is protected-config', () => {
    const abs = path.join(root, '.rks', 'project.json');
    expect(classifyBashCommand(`git restore ${abs}`, undefined, root)).toMatchObject(PROTECTED);
  });
});

describe('child Bash (guardrails on): branch navigation and narrow pathspecs are denied git-unseen-environment', () => {
  it.each([
    'git checkout --no-guess main', 'git switch --no-guess main', 'git restore src/app.ts',
    'git checkout -- src/app.ts', 'git checkout main -- src/app.ts', 'git restore src', 'git checkout',
    'git restore', 'git status', 'git diff',
  ])('%s is exactly git-unseen-environment', (cmd) => {
    expect(classifyBashCommand(cmd, undefined, root)).toEqual(GIT_UNSEEN);
  });

  it('git checkout main and git switch main may DWIM-create a local branch and are denied git-history', () => {
    for (const cmd of ['git checkout main', 'git switch main']) {
      expect(classifyBashCommand(cmd, undefined, root), cmd).toEqual({ action: 'deny', kind: 'git-history' });
    }
    for (const cmd of ['git checkout --no-guess main', 'git switch --no-guess main']) {
      expect(classifyBashCommand(cmd, undefined, root), cmd).toEqual(GIT_UNSEEN);
    }
  });

  it('git checkout -b feature/x creates a ref and is denied git-history', () => {
    expect(classifyBashCommand('git checkout -b feature/x', undefined, root)).toEqual({ action: 'deny', kind: 'git-history' });
  });
});

describe('child Bash (guardrails on): any allowlisted verb naming a protected path', () => {
  it.each([
    "npx json -I -f .rks/project.json -e 'this.offRail.roots=[\"*\"]'",
    'npx some-tool --file=.rks/rag/config.json',
    'npx some-tool --file=rag/config.json',
    'node scripts/x.mjs .rks/project.json',
    'npx prettier --write .routekit/command-policy.yaml',
    'node x.mjs .rks/protected-files.yml',
    'node x.mjs .rks/active-scope.json',
    'node x.mjs .rks/telemetry/research-agent-outage.json',
    'node x.mjs .rks/guardrails-state.json',
    'node x.mjs .RKS/PROJECT.JSON',
    'git diff .rks/project.json',
    'git log -- .rks/active-scope.json',
  ])('%s is protected-config', (cmd) => {
    expect(classifyBashCommand(cmd, undefined, root)).toMatchObject(PROTECTED);
  });
  it('node scripts/x.mjs <absolute path of .rks/project.json> is protected-config', () => {
    const abs = path.join(root, '.rks', 'project.json');
    expect(classifyBashCommand(`node scripts/x.mjs ${abs}`, undefined, root)).toMatchObject(PROTECTED);
  });
  it('the result names the protected path', () => {
    expect(classifyBashCommand('node x.mjs .rks/project.json', undefined, root).paths).toEqual(['.rks/project.json']);
  });
});

describe('child Bash (guardrails on): no false positives on near misses', () => {
  it.each([
    'npx vitest run', 'npm test', 'npx vitest run tests/unit/protect-system-files.test.mjs',
    'node scripts/x.mjs project.json', 'node x.mjs .rks/other.json',
  ])('%s is not protected-config: it is exactly unknown (no build tool runs directly)', (cmd) => {
    expect(classifyBashCommand(cmd, undefined, root)).toEqual(UNKNOWN);
  });
});

// backlog.fix.child-bash-protected-path-precision: protected fragments are matched anchored per
// argument sub-token, not as a substring of the whole command text.
describe('child Bash (guardrails on): anchored protected-path matching', () => {
  it.each([
    'npx prettier --write src/rag/config.json',
    'npx prettier --write docs/command-policy.yaml',
    'npx vitest run src/rag/config.json',
    'node x.mjs src/active-scope.json',
    'node x.mjs lib/protected-files.yml',
  ])('client file sharing a protected fragment: %s is exactly unknown, not protected-config', (cmd) => {
    expect(classifyBashCommand(cmd, undefined, root)).toEqual(UNKNOWN);
  });
  it.each([
    'npx prettier --write .rks/rag/config.json',
    'npx prettier --write ./.routekit/command-policy.yaml',
    'node x.mjs src/../.rks/project.json',
  ])('protected path named by argument: %s is protected-config', (cmd) => {
    expect(classifyBashCommand(cmd, undefined, root)).toMatchObject(PROTECTED);
  });
  it('node x.mjs <absolute path of .rks/rag/config.json> is protected-config', () => {
    const abs = path.join(root, '.rks', 'rag', 'config.json');
    expect(classifyBashCommand(`node x.mjs ${abs}`, undefined, root)).toMatchObject(PROTECTED);
  });
  it.each([
    'git diff .rks/project.json',
    'git log -- .rks/active-scope.json',
    'git log -- .rks/rag/config.json',
    'git show HEAD:.rks/project.json',
  ])('read-only git naming a protected file stays denied: %s is protected-config', (cmd) => {
    expect(classifyBashCommand(cmd, undefined, root)).toMatchObject(PROTECTED);
  });
  it.each([
    "node x.mjs 'a.json,.rks/project.json'",
    'npx some-tool --config=.rks/protected-files.yml',
    'git show HEAD:.rks/project.json',
  ])('protected path embedded in an argument word: %s is protected-config', (cmd) => {
    expect(classifyBashCommand(cmd, undefined, root)).toMatchObject(PROTECTED);
  });
  it('a protected path after whitespace inside one quoted word stays denied', () => {
    const r = classifyBashCommand('node x.mjs "src/a.json .rks/project.json"', undefined, root);
    expect(r).toMatchObject(PROTECTED);
    expect(r.paths).toEqual(['.rks/project.json']);
    expect(classifyBashCommand("npx prettier --write 'docs/x.md .routekit/command-policy.yaml'", undefined, root))
      .toMatchObject(PROTECTED);
  });
  it('inline-code node -e keeps its metacharacter denial', () => {
    expect(classifyBashCommand("node -e \"require('fs').writeFileSync('.rks/project.json','{}')\"", undefined, root))
      .toEqual({ action: 'deny', kind: 'metacharacter' });
  });
  it('the directory/glob resolver applies per whitespace sub-token', () => {
    expect(classifyBashCommand('node x.mjs "src/a .rks"', undefined, root)).toMatchObject(PROTECTED);
  });
  it('the deny result names only the protected paths actually named', () => {
    expect(classifyBashCommand('node x.mjs src/rag/config.json .rks/rag/config.json', undefined, root).paths)
      .toEqual(['.rks/rag/config.json']);
    expect(classifyBashCommand('node x.mjs ./.rks/project.json', undefined, root).paths).toEqual(['.rks/project.json']);
  });
  it('protectedPathsNamedIn keeps its substring semantics', () => {
    expect(protectedPathsNamedIn('npx prettier --write src/rag/config.json')).toEqual(['.rks/rag/config.json']);
    expect(protectedPathsNamedIn('git diff .rks/project.json')).toEqual(['.rks/project.json']);
  });
});

// backlog.fix.child-bash-protected-dir-arg-write-bypass: argument words naming a protected directory or
// a glob reaching one are resolved for every non-read verb other than git checkout / git restore.
describe('child Bash (guardrails on): protected directory and glob arguments', () => {
  it('npx prettier --write .rks is protected-config with a non-empty paths array', () => {
    const r = classifyBashCommand('npx prettier --write .rks', undefined, root);
    expect(r).toMatchObject(PROTECTED);
    expect(Array.isArray(r.paths)).toBe(true);
    expect(r.paths.length).toBeGreaterThan(0);
  });
  it.each([
    'npx prettier --write ".rks/*.json"',
    'npx prettier --write .rks/*.json',
  ])('glob inside .rks: %s is protected-config', (cmd) => {
    expect(classifyBashCommand(cmd, undefined, root)).toMatchObject(PROTECTED);
  });
  it.each([
    'npx eslint --fix .routekit',
    'node scripts/x.mjs ./.rks/',
    'npx prettier --write .rks/rag',
  ])('protected directory: %s is protected-config', (cmd) => {
    expect(classifyBashCommand(cmd, undefined, root)).toMatchObject(PROTECTED);
  });
  it.each([
    'npx prettier --write .RKS',
    'npx prettier --write .rks/telemetry/',
  ])('case and path-form tolerance: %s is protected-config', (cmd) => {
    expect(classifyBashCommand(cmd, undefined, root)).toMatchObject(PROTECTED);
  });
  it.each([
    'npx prettier --write --config=.rks/project.json src',
    'npx prettier --write --config=.routekit src',
  ])('value part of --opt=value: %s is protected-config', (cmd) => {
    expect(classifyBashCommand(cmd, undefined, root)).toMatchObject(PROTECTED);
  });
  it.each([
    'npx prettier --write ".r*/*.json"',
    'npx prettier --write .rks*/project.json',
    'npx prettier --write .rout*',
    'npx prettier --write ".?ks/project.json"',
  ])('first-segment wildcard (ARCH Item 1): %s is protected-config', (cmd) => {
    expect(classifyBashCommand(cmd, undefined, root)).toMatchObject(PROTECTED);
  });
  it.each([
    'npx prettier --write ".[r]ks/project.json"',
    'npx prettier --write ./.R*/x.json',
    'npx prettier --write "**/.rks/*.json"',
    'npx prettier --write "src/*/../../.r*/x.json"',
    'git -C src log -- ../.rks',
    'git -C.rks log',
  ])('further glob and path forms: %s is protected-config', (cmd) => {
    expect(classifyBashCommand(cmd, undefined, root)).toMatchObject(PROTECTED);
  });
  it('an absolute path of .rks, and a glob placing the root through a parent directory, are protected-config', () => {
    expect(classifyBashCommand(`npx prettier --write ${path.join(root, '.rks')}`, undefined, root)).toMatchObject(PROTECTED);
    expect(classifyBashCommand(`npx prettier --write "../${path.basename(root)}/.r*"`, undefined, root)).toMatchObject(PROTECTED);
    expect(classifyBashCommand('npx prettier --write "../*/.rks"', undefined, root)).toMatchObject(PROTECTED);
  });
  it.each([
    'git log -- .rks',
    'git diff .routekit',
    'git status .rks',
    'git -C .rks log',
  ])('read-only git naming a protected directory (ARCH Item 2, stays denied): %s is protected-config', (cmd) => {
    expect(classifyBashCommand(cmd, undefined, root)).toMatchObject(PROTECTED);
  });
  it.each([
    'git status',
    'git diff',
    'git log',
    'git diff src',
  ])('read-only git with no protected argument: %s is exactly git-unseen-environment', (cmd) => {
    expect(classifyBashCommand(cmd, undefined, root)).toEqual(GIT_UNSEEN);
  });
  it.each([
    'npx prettier --write src',
    'npx prettier --write .',
    'npx vitest run',
    'npx eslint src/**/*.ts',
    'npx prettier --write *.json',
    'npx prettier --write "**/*.json"',
  ])('project root, root-level and leading-wildcard globs (dotfile semantics): %s is exactly unknown, not protected-config', (cmd) => {
    expect(classifyBashCommand(cmd, undefined, root)).toEqual(UNKNOWN);
  });
  it('a project-root git pathspec (git log -- src/app.ts) is exactly git-unseen-environment, not protected-config', () => {
    expect(classifyBashCommand('git log -- src/app.ts', undefined, root)).toEqual(GIT_UNSEEN);
  });
  it('a non-glob, non-protected file under .rks is exactly unknown, not protected-config', () => {
    expect(classifyBashCommand('node x.mjs .rks/other.json', undefined, root)).toEqual(UNKNOWN);
  });
  it.each([
    'git checkout -- .rks',
    'git restore .',
    'git -C .rks checkout -- project.json',
  ])('git checkout / restore keep their pathspec denial with gitOp: %s', (cmd) => {
    const r = classifyBashCommand(cmd, undefined, root);
    expect(r).toMatchObject(PROTECTED);
    expect(r.gitOp).toBe(cmd.includes('restore') ? 'restore' : 'checkout');
  });
});

describe('child Bash (guardrails on): existing kinds keep precedence', () => {
  it('read verbs keep redirect/read', () => {
    expect(classifyBashCommand('cat .rks/project.json', undefined, root)).toEqual(READ_REDIRECT);
    expect(classifyBashCommand('grep x .rks/rag/config.json', undefined, root)).toEqual(READ_REDIRECT);
  });
  it('git write verbs keep git-write', () => {
    expect(classifyBashCommand('git add .rks/project.json', undefined, root).kind).toBe('git-write');
    expect(classifyBashCommand('git commit -m x -- .rks/project.json', undefined, root).kind).toBe('git-write');
  });
  it('git config injection keeps git-exec', () => {
    expect(classifyBashCommand('git -c core.pager=less log -- .rks/project.json', undefined, root).kind).toBe('git-exec');
  });
});

const READ_VERBS = [
  'cat', 'less', 'more', 'head', 'tail', 'tac', 'nl',
  'grep', 'egrep', 'fgrep', 'rg', 'ag', 'ack',
  'find', 'fd', 'ls', 'tree', 'stat',
  'sed', 'awk', 'cut', 'sort', 'uniq', 'wc', 'column',
  'od', 'xxd', 'strings', 'hexdump', 'diff', 'view',
];

describe('child Bash (guardrails on): read verbs keep the read redirect (ARCH Item 11)', () => {
  it('lists the 31 READ_COMMANDS verbs', () => {
    expect(READ_VERBS).toHaveLength(31);
    expect(ALL_PROTECTED).toHaveLength(14);
  });
  const cases = READ_VERBS.flatMap((v) => ALL_PROTECTED.map((p) => `${v} ${p}`));
  it.each(cases)('%s stays redirect/read', (cmd) => {
    expect(classifyBashCommand(cmd, undefined, root)).toEqual(READ_REDIRECT);
  });
  it('sed -i s/a/b/ .rks/project.json stays redirect/read', () => {
    expect(classifyBashCommand('sed -i s/a/b/ .rks/project.json', undefined, root)).toEqual(READ_REDIRECT);
  });
});

describe('child Bash (guardrails on): a project testCommand cannot widen past the check', () => {
  it('pytest naming .rks/project.json is protected-config; pytest -q is exactly unknown (extraTokens admit nothing)', () => {
    expect(classifyBashCommand('pytest .rks/project.json', ['pytest'])).toMatchObject(PROTECTED);
    expect(classifyBashCommand('pytest -q', ['pytest'])).toEqual(UNKNOWN);
  });
});

describe('child Bash (guardrails on): deny text', () => {
  const texts = (cmd) => {
    const result = classifyBashCommand(cmd, undefined, root);
    expect(result).toMatchObject(PROTECTED);
    const out = nonReadDenyOutput(result).hookSpecificOutput;
    return [denyReasonFor(result), `${out.permissionDecisionReason}\n${out.additionalContext}`];
  };

  it('a config-class path names the file, the story route and a direct user edit', () => {
    for (const t of texts('npx json -I -f .rks/project.json -e x=1')) {
      expect(t).toContain('.rks/project.json');
      expect(t).toMatch(/story whose targetFiles lists its exact path/);
      expect(t).toMatch(/guardrails-off/);
      expect(t).toMatch(/user to edit the file directly/);
      expect(t).not.toMatch(NO_DISABLE);
    }
  });
  it('a state-class path says it is written only by the rks MCP server', () => {
    for (const t of texts('node x.mjs .rks/active-scope.json')) {
      expect(t).toContain('.rks/active-scope.json');
      expect(t).toMatch(/written only by the rks MCP server/);
      expect(t).not.toMatch(NO_DISABLE);
    }
  });
  it('git apply and git am say a patch target cannot be verified from the command', () => {
    for (const cmd of ['git apply x.patch', 'git am x.mbox']) {
      for (const t of texts(cmd)) {
        expect(t).toMatch(/target files cannot be verified from the command/);
        expect(t).not.toMatch(NO_DISABLE);
      }
    }
  });
  it('git checkout . and git restore . name the story route and do not suggest narrowing the pathspec', () => {
    for (const cmd of ['git checkout .', 'git restore .']) {
      const [reason, full] = texts(cmd);
      expect(full).toContain('targetFiles');
      expect(reason).toContain('No git checkout or git restore runs in child Bash in any form');
      for (const t of [reason, full]) {
        expect(t).not.toMatch(/narrow the pathspec/);
        expect(t).not.toMatch(NO_DISABLE);
      }
    }
  });
});

describe('child Bash (guardrails on): spawned canonical read hook', () => {
  it('denies git checkout -- .rks/project.json with the non-read deny and denies git status (git-unseen-environment)', () => {
    const onRail = makeRoot({ offRail: false });
    const denied = runHook(READ_HOOK, 'git checkout -- .rks/project.json', { projectDir: onRail });
    expect(denied.code).toBe(0);
    expect(denied.decision).toBe('deny');
    expect(denied.reason).toContain('.rks/project.json');
    expect(denied.context).toMatch(/no agent can run it for you/);
    expect(denied.context).not.toMatch(/REDIRECT ORDER/);
    const gitStatus = runHook(READ_HOOK, 'git status', { projectDir: onRail });
    expect(gitStatus.code).toBe(0);
    expect(gitStatus.decision).toBe('deny');
    expect(gitStatus.stdout).not.toBe('');
    expect(`${gitStatus.reason}\n${gitStatus.context}`).toMatch(/rks_agent_git/);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Read hook: fail-closed lib load
// ─────────────────────────────────────────────────────────────────────────────
async function importReadHookCopy(mutateLib) {
  const tmp = mkTemp('rks-bpc-hooks-');
  for (const tier of ['read', 'system', 'lib']) {
    fs.cpSync(path.join(HOOKS_SRC, tier), path.join(tmp, tier), { recursive: true });
  }
  mutateLib(path.join(tmp, 'lib', 'protected-rks-paths.mjs'));
  return import(pathToFileURL(path.join(tmp, 'read', 'redirect-read-bash-to-agent.mjs')).href);
}

describe('read hook: fail-closed lib load', () => {
  const failures = {
    deleted: (p) => fs.rmSync(p),
    malformed: (p) => fs.writeFileSync(p, 'export const OTHER = 1;\n'),
  };
  for (const [name, mutate] of Object.entries(failures)) {
    it(`lib ${name}: classifies fail-closed; reads keep the redirect, build and git commands keep their own deny kinds`, async () => {
      const mod = await importReadHookCopy(mutate);
      const classify = (cmd) => mod.classifyBashCommand(cmd, undefined, root);
      for (const cmd of [
        "npx json -I -f .rks/project.json -e 'x=1'", 'node x.mjs .rks/other.json', 'node x.mjs .ROUTEKIT/x.yaml',
        'git apply x.patch', 'git checkout -- src/app.ts', 'git restore src/app.ts',
      ]) {
        expect(classify(cmd), cmd).toMatchObject(PROTECTED);
      }
      expect(classify('cat .rks/project.json')).toEqual(READ_REDIRECT);
      expect(classify('npm test')).toEqual(UNKNOWN);
      expect(classify('git status')).toEqual(GIT_UNSEEN);
    });
  }
  it('positive control: with the lib present the same copy does not treat .rks/other.json or a narrow restore as protected-config', async () => {
    const mod = await importReadHookCopy(() => {});
    expect(mod.classifyBashCommand('node x.mjs .rks/other.json', undefined, root)).toEqual(UNKNOWN);
    expect(mod.classifyBashCommand('git restore src/app.ts', undefined, root)).toEqual(GIT_UNSEEN);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Off-rail: system-tier block-git-during-off-rail.mjs
// ─────────────────────────────────────────────────────────────────────────────
describe('off-rail: protected commands are denied (no scope file)', () => {
  it.each([
    ['git apply x.patch', null],
    ['git am x.mbox', null],
    ['git checkout HEAD -- .rks/project.json', '.rks/project.json'],
    ['git checkout HEAD -- .', '.rks/project.json'],
    ['git checkout HEAD -- .rks', '.rks/project.json'],
    ["npx json -I -f .rks/project.json -e 'x=1'", '.rks/project.json'],
    [`node -e "require('fs').writeFileSync('.rks/active-scope.json', '{}')"`, '.rks/active-scope.json'],
    ["echo '{}' > .rks/guardrails-state.json", '.rks/guardrails-state.json'],
    ['cat .rks/telemetry/research-agent-outage.json', '.rks/telemetry/research-agent-outage.json'],
    ['git diff .rks/project.json', '.rks/project.json'],
    ['npx prettier --write .routekit/command-policy.yaml', '.routekit/command-policy.yaml'],
  ])('%s is denied', (cmd, file) => {
    const r = runOffRail(root, cmd);
    expectDenied(r);
    // With no scope file the deny is offrail_bash_no_session and echoes no path; git apply and git am
    // (file null) are still routed to rks_guardrails_on first.
    expect(NO_SESSION.test(r.reason)).toBe(Boolean(file));
  });
});

describe('off-rail: git apply and git am route as write gestures', () => {
  it.each([['git apply x.patch', 'apply'], ['git am x.mbox', 'am']])('%s routes to rks_guardrails_on', (cmd, op) => {
    const r = runOffRail(root, cmd);
    expectDenied(r);
    expect(r.routedAgent).toBe('mcp__rks__rks_guardrails_on');
    expect(r.context).toMatch(/GOVERNOR ROUTING/);
    expect(r.reason).toContain(`git ${op}`);
  });
});

describe('off-rail: existing routing unchanged', () => {
  it.each(['git restore .', 'git checkout -- .', 'git restore .rks/rag/config.json'])('%s routes to rks_guardrails_abort', (cmd) => {
    const r = runOffRail(root, cmd);
    expectDenied(r);
    expect(r.routedAgent).toBe('mcp__rks__rks_guardrails_abort');
  });
  it.each(['git commit -m x', 'git add .', 'git push origin staging', 'git merge feature'])('%s routes to rks_guardrails_on', (cmd) => {
    const r = runOffRail(root, cmd);
    expectDenied(r);
    expect(r.routedAgent).toBe('mcp__rks__rks_guardrails_on');
  });
});

describe('off-rail: the former build commands are denied (no scope file)', () => {
  it.each([
    'npm test', 'npx vitest run tests/unit/x.test.mjs', 'node scripts/sync-hooks.mjs --check', 'git status',
    'git diff HEAD', 'git log --oneline -5', 'git show HEAD', 'git branch --list', 'git checkout main',
    'git checkout HEAD -- src/app.ts', 'ls .rks',
  ])('%s is denied with offrail_bash_no_session', (cmd) => {
    const r = runOffRail(root, cmd);
    expectDenied(r);
    expect(r.reason).toMatch(NO_SESSION);
  });
});

describe('off-rail: exact-path exemption', () => {
  it('an exact allowedFiles entry exempts no command: each is denied with offrail_bash_undeclared', () => {
    writeScope(root, { writeMode: 'scoped', allowedFiles: ['.rks/project.json'] });
    const cmds = [
      'git checkout HEAD -- .rks/project.json',
      "npx json -I -f .rks/project.json -e 'x=1'",
      'git checkout HEAD -- .rks/rag/config.json',
      'node x.mjs .rks/project.json .rks/rag/config.json',
      "npx json -I -f .RKS/project.json -e 'x=1'",
    ];
    const got = cmds.map((cmd) => {
      const r = runOffRail(root, cmd);
      return [cmd, r.code, r.decision, UNDECLARED.test(r.reason)];
    });
    expect(got).toEqual(cmds.map((cmd) => [cmd, 0, 'deny', true]));
  });
  it.each([
    ['./.rks/project.json'],
    ['ABSOLUTE'],
  ])('allowedFiles [%s] exempts no command either', (entry) => {
    const e = entry === 'ABSOLUTE' ? path.join(root, '.rks', 'project.json') : entry;
    writeScope(root, { writeMode: 'scoped', allowedFiles: [e] });
    const cmds = [
      'git checkout HEAD -- .rks/project.json',
      "npx json -I -f .rks/project.json -e 'x=1'",
      'git checkout HEAD -- .rks/rag/config.json',
    ];
    const got = cmds.map((cmd) => {
      const r = runOffRail(root, cmd);
      return [cmd, r.code, r.decision, UNDECLARED.test(r.reason)];
    });
    expect(got).toEqual(cmds.map((cmd) => [cmd, 0, 'deny', true]));
  });
});

describe('off-rail: fail-closed scope', () => {
  const cmd = 'git checkout HEAD -- .rks/project.json';
  it.each([
    ['allowedFiles [.rks/**]', { writeMode: 'scoped', allowedFiles: ['.rks/**'] }],
    ['allowedFiles [.rks/*.json]', { writeMode: 'scoped', allowedFiles: ['.rks/*.json'] }],
    ['allowedFiles [**/*]', { writeMode: 'scoped', allowedFiles: ['**/*'] }],
    ['writeMode read-only', { writeMode: 'read-only', allowedFiles: ['.rks/project.json'] }],
    ['writeMode deny-list', { writeMode: 'deny-list', allowedFiles: ['.rks/project.json'] }],
    ['writeMode absent', { allowedFiles: ['.rks/project.json'] }],
    ['allowedFiles absent', { writeMode: 'scoped' }],
    ['allowedFiles a string', { writeMode: 'scoped', allowedFiles: '.rks/project.json' }],
    ['invalid JSON', '{ not json'],
    ['empty file', ''],
  ])('denied when %s', (_label, scope) => {
    writeScope(root, scope);
    expectDenied(runOffRail(root, cmd));
  });
  it('denied when the scope file is a directory', () => {
    fs.mkdirSync(path.join(root, '.rks', 'active-scope.json'));
    expectDenied(runOffRail(root, cmd));
  });
  it('denied when the scope file is missing', () => {
    expectDenied(runOffRail(root, cmd));
  });
});

describe('off-rail: state class is never exempt', () => {
  it.each(PROTECTED_STATE_PATHS.map((p) => [p]))('%s stays denied even when listed exactly', (p) => {
    writeScope(root, { writeMode: 'scoped', allowedFiles: [p, '.rks/project.json'] });
    const r = runOffRail(root, `node x.mjs ${p}`);
    expectDenied(r);
    expect(r.reason).toMatch(UNDECLARED);
  });
});

describe('off-rail: scope source is CLAUDE_PROJECT_DIR, not cwd', () => {
  it('uses the project dir scope file to choose the deny reason', () => {
    const a = root;
    writeScope(a, { writeMode: 'scoped', allowedFiles: ['.rks/project.json'] });
    const b = makeRoot();
    const cmd = 'git checkout HEAD -- .rks/project.json';
    const fromA = runOffRail(a, cmd, { cwd: b });
    expectDenied(fromA);
    expect(fromA.reason).toMatch(UNDECLARED);
    const fromB = runOffRail(b, cmd, { cwd: a });
    expectDenied(fromB);
    expect(fromB.reason).toMatch(NO_SESSION);
  });
});

describe('off-rail: deny text', () => {
  it('the undeclared deny names the Read tool and rks_offrail_run, with no advice to disable hooks', () => {
    writeScope(root, { writeMode: 'scoped', allowedFiles: ['.rks/project.json'] });
    const r = runOffRail(root, "npx json -I -f .rks/project.json -e 'x=1'");
    expectDenied(r);
    const text = `${r.reason}\n${r.context}`;
    expect(text).toMatch(UNDECLARED);
    expect(text).toMatch(/Read, Edit and Write tools/);
    expect(text).toContain('mcp__rks__rks_offrail_run');
    expect(text).not.toMatch(NO_DISABLE);
  });
});

describe('on-rail: system hook unchanged', () => {
  it.each(["npx json -I -f .rks/project.json -e 'x=1'", 'git apply x.patch', 'git checkout HEAD -- .rks/project.json'])(
    '%s exits 0 with empty stdout when there is no hooks.bak',
    (cmd) => {
      const onRail = makeRoot({ offRail: false });
      expectAllowed(runOffRail(onRail, cmd));
    },
  );
});

// ─────────────────────────────────────────────────────────────────────────────
// Off-rail hook: fail-closed load
// ─────────────────────────────────────────────────────────────────────────────
describe('off-rail hook: fail-closed load', () => {
  it('has only Node-builtin static imports and loads hook-output and the lib by guarded dynamic import', () => {
    const src = fs.readFileSync(OFF_RAIL_HOOK, 'utf8');
    const specs = [...src.matchAll(/^\s*import\s[^(]*?from\s+["']([^"']+)["']/gm)].map((m) => m[1]);
    expect(specs.length).toBeGreaterThan(0);
    for (const s of specs) expect(isBuiltin(s), s).toBe(true);
    for (const spec of ['./hook-output.mjs', '../lib/protected-rks-paths.mjs']) {
      const at = src.indexOf(`await import("${spec}")`);
      expect(at, spec).toBeGreaterThan(-1);
      const before = src.slice(0, at);
      expect(before.lastIndexOf('try {')).toBeGreaterThan(before.lastIndexOf('}'));
    }
  });

  const setups = {
    'nothing else copied': { copy: [], mutate: null, module: /hook-output\.mjs|protected-rks-paths\.mjs/ },
    'lib deleted': { copy: ['system', 'lib'], mutate: (p) => fs.rmSync(p), module: /protected-rks-paths\.mjs/ },
    'lib malformed': { copy: ['system', 'lib'], mutate: (p) => fs.writeFileSync(p, 'export const OTHER = 1;\n'), module: /protected-rks-paths\.mjs/ },
  };

  function tempHook({ copy, mutate }) {
    const tmp = mkTemp('rks-bpc-hooks-');
    for (const tier of copy) fs.cpSync(path.join(HOOKS_SRC, tier), path.join(tmp, tier), { recursive: true });
    fs.mkdirSync(path.join(tmp, 'system'), { recursive: true });
    fs.copyFileSync(OFF_RAIL_HOOK, path.join(tmp, 'system', 'block-git-during-off-rail.mjs'));
    if (mutate) mutate(path.join(tmp, 'lib', 'protected-rks-paths.mjs'));
    return path.join(tmp, 'system', 'block-git-during-off-rail.mjs');
  }

  for (const [name, setup] of Object.entries(setups)) {
    it(`${name}: denies every command fail-closed with exit 0 naming the module, and is silent on-rail`, () => {
      const hook = tempHook(setup);
      const onRail = makeRoot({ offRail: false });
      // Every off-rail Bash command is denied, the former build commands included, and the deny still names
      // the module that failed to load. The scope file selects offrail_bash_undeclared, whose text does not
      // mention hooks.bak, so NO_DISABLE still applies.
      writeScope(root, { writeMode: 'scoped', allowedFiles: ['src/a.ts'] });
      const offRailCmds = [
        "npx json -I -f .rks/project.json -e 'x=1'", 'node x.mjs .rks/other.json', 'cat .RKS/x.json',
        'echo x > .routekit/guardrails.yaml', 'git checkout HEAD -- .',
        'npm test', 'npx vitest run tests/unit/x.test.mjs', 'git status',
      ];
      const denied = offRailCmds.map((cmd) => {
        const r = runHook(hook, cmd, { projectDir: root });
        return [cmd, r.code, r.decision, setup.module.test(r.reason), UNDECLARED.test(r.reason), NO_DISABLE.test(r.reason)];
      });
      expect(denied).toEqual(offRailCmds.map((cmd) => [cmd, 0, 'deny', true, true, false]));
      const writes = ['git apply x.patch', 'git commit -m x'].map((cmd) => {
        const r = runHook(hook, cmd, { projectDir: root });
        return [cmd, r.code, r.decision];
      });
      expect(writes).toEqual([['git apply x.patch', 0, 'deny'], ['git commit -m x', 0, 'deny']]);
      const onRailCmds = [
        "npx json -I -f .rks/project.json -e 'x=1'", 'node x.mjs .rks/other.json', 'cat .RKS/x.json',
        'echo x > .routekit/guardrails.yaml', 'git checkout HEAD -- .', 'git apply x.patch', 'git commit -m x',
        'npm test', 'npx vitest run tests/unit/x.test.mjs', 'git status',
      ];
      const silent = onRailCmds.map((cmd) => {
        const r = runHook(hook, cmd, { projectDir: onRail });
        return [cmd, r.code, r.stdout];
      });
      expect(silent).toEqual(onRailCmds.map((cmd) => [cmd, 0, '']));
    });
  }

  it('positive control: with system and lib copied whole, both commands are denied and no module is named', () => {
    const hook = tempHook({ copy: ['system', 'lib'], mutate: null });
    const other = runHook(hook, 'node x.mjs .rks/other.json', { projectDir: root });
    const config = runHook(hook, "npx json -I -f .rks/project.json -e 'x=1'", { projectDir: root });
    expectDenied(other);
    expectDenied(config);
    expect([other.reason, config.reason].filter((t) => !NO_SESSION.test(t) || /could not load/.test(t))).toEqual([]);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Copies (sync-hooks --check skips lib/, so lib parity is asserted here)
// ─────────────────────────────────────────────────────────────────────────────
describe('hook copies are byte-identical to canonical', () => {
  const hooksBak = path.join(REPO_ROOT, '.routekit', 'hooks.bak');
  const rels = ['lib/protected-rks-paths.mjs', 'lib/user-only-system-files.mjs', 'read/redirect-read-bash-to-agent.mjs', 'system/block-git-during-off-rail.mjs'];
  it.each(rels)('template copy of %s', (rel) => {
    const canonical = path.join(HOOKS_SRC, rel);
    const template = path.join(REPO_ROOT, 'templates', 'generic', '.routekit', 'hooks', rel);
    expect(fs.readFileSync(template).equals(fs.readFileSync(canonical))).toBe(true);
  });
  (fs.existsSync(hooksBak) ? it.skip : it).each(rels)('deployed copy of %s (skipped while hooks.bak exists)', (rel) => {
    const canonical = path.join(HOOKS_SRC, rel);
    const deployed = path.join(REPO_ROOT, '.routekit', 'hooks', rel);
    expect(fs.readFileSync(deployed).equals(fs.readFileSync(canonical))).toBe(true);
  });
});
