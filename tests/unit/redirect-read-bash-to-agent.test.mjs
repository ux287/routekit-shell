import { describe, it, expect, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { classifyBashCommand, denyReasonFor, denyOptionsFor, nonReadDenyOutput, ALLOWLIST, gitSubcommand, gitWriteKeylessDenyOutput, gitHistoryKeylessDenyOutput, gitUnseenEnvironmentKeylessDenyOutput } from '../../packages/hooks/read/redirect-read-bash-to-agent.mjs';
import * as hookModule from '../../packages/hooks/read/redirect-read-bash-to-agent.mjs';

// backlog.fix.child-bash-git-unseen-environment-fail-closed: nothing is admitted by its first word.
const UNSEEN = { action: 'deny', kind: 'git-unseen-environment' };
const UNKNOWN_DENY = { action: 'deny', kind: 'unknown' };

// backlog.fix.child-bash-read-boundary-bypass — Part 4 (secondary).
// Deny-by-default classifier for the child Bash read-redirect hook. Nothing runs by its first word
// (backlog.fix.child-bash-git-unseen-environment-fail-closed); recognized reads hand off to the
// Research Agent; anything else — including shell chaining/obfuscation — denies.

describe('classifyBashCommand — no first-word pass-through', () => {
  for (const [cmd, kind] of [['npm install', 'unknown'], ['npm run build', 'unknown'], ['node script.mjs', 'unknown'], ['npx vitest run', 'unknown'], ['git status', 'git-unseen-environment']]) {
    it(`denies: ${cmd}`, () => {
      expect(classifyBashCommand(cmd)).toEqual({ action: 'deny', kind });
    });
  }
});

describe('classifyBashCommand — reads redirect to the Research Agent', () => {
  for (const cmd of ['cat secrets.txt', 'grep token .env', 'find . -name "*.mjs"', 'rg apiKey', 'head -n5 x', 'ls -la']) {
    it(`redirects: ${cmd}`, () => {
      const r = classifyBashCommand(cmd);
      expect(r.action).toBe('redirect');
      expect(r.kind).toBe('read');
    });
  }
});

describe('classifyBashCommand — deny-by-default + chaining defense', () => {
  it('denies an unknown, non-allowlisted command', () => {
    const r = classifyBashCommand('somerandombinary --flag');
    expect(r.action).toBe('deny');
    expect(r.kind).toBe('unknown');
  });

  it('denies mkdir (mutation not on the allowlist)', () => {
    expect(classifyBashCommand('mkdir build').action).toBe('deny');
  });

  it('denies an allowlisted prefix chained to a read (no smuggling)', () => {
    const r = classifyBashCommand('npm run foo && cat secrets');
    expect(r.action).toBe('deny');
    expect(r.kind).toBe('metacharacter');
  });

  it('denies a pipe to a read', () => {
    expect(classifyBashCommand('cat a | grep b').action).toBe('deny');
  });

  it('denies command substitution', () => {
    expect(classifyBashCommand('echo $(cat /etc/passwd)').action).toBe('deny');
  });

  it('denies an env-prefixed read (leading token not allowlisted)', () => {
    // FOO=bar is the leading token, not "cat" — not allowlisted → deny.
    expect(classifyBashCommand('FOO=bar cat secrets').action).toBe('deny');
  });

  it('classification anchors on the leading token, not a substring', () => {
    // "node" appears in an arg but the command is a read → must redirect, not allow.
    expect(classifyBashCommand('grep node package.json').action).toBe('redirect');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// backlog.fix.child-bash-hook-deny-message-misstates-allowlist
// A metacharacter denial used to reuse "not on the child allowlist", so `node --version 2>&1`
// read as "node is not allowed" — the reporters (ux287-bpm, routekit-growth) chased the wrong cause.
// ─────────────────────────────────────────────────────────────────────────────
describe('deny reasons name the rule that actually fired', () => {
  it('bare `node --version` is denied as unknown (nothing is admitted by its first word)', () => {
    expect(classifyBashCommand('node --version')).toEqual({ action: 'deny', kind: 'unknown' });
  });

  it.each([
    'node --version 2>&1',
    `node -e 'import("./packages/mcp-rks/src/shared/commit-and-embed-note.mjs").then(m => m.commitAndEmbedNote({ projectRoot: process.cwd(), slug: "x", content: "..." })).then(r => console.log(JSON.stringify(r)))'`,
    'head -3 notes/backlog.md 2>&1',
    ['cd /tmp/repo &&', 'git', 'clean -f -- notes/x.md'].join(' '),
  ])('the reported command %s is denied as a metacharacter', (cmd) => {
    expect(classifyBashCommand(cmd)).toEqual({ action: 'deny', kind: 'metacharacter' });
  });

  it('exports ALLOWLIST as a frozen read-only view and the pure deny builders', () => {
    expect(Object.isFrozen(ALLOWLIST)).toBe(true);
    expect(typeof ALLOWLIST.has).toBe('function');
    expect(typeof denyReasonFor).toBe('function');
    expect(typeof denyOptionsFor).toBe('function');
    expect(typeof nonReadDenyOutput).toBe('function');
  });

  it('a metacharacter denial says so, keeps the rule text, and does not blame the allowlist', () => {
    const r = denyReasonFor(classifyBashCommand('node --version 2>&1'));
    expect(r).toMatch(/metacharacter/i);
    expect(r).toContain('before its leading verb is considered');
    expect(r).toContain('2>&1');
    expect(r).toMatch(/unquoted/i);
    expect(denyOptionsFor(classifyBashCommand('node --version 2>&1')).join('\n')).toMatch(/unquoted/i);
    expect(r).not.toContain('not on the child allowlist');
    expect(r).not.toContain('run directly');
    expect(r).not.toContain('route the work through a Governor');
  });

  it('an unknown verb names the governed rail, lists no allowlist and has no ellipsis', () => {
    const r = denyReasonFor(classifyBashCommand('somerandombinary --flag'));
    for (const s of ['rks_exec', 'testFiles', 'run_command', 'terminal']) expect(r).toContain(s);
    expect(r).not.toContain('not on the child allowlist');
    expect(r).not.toContain('…');
  });

  it('the unknown text ignores the allowlist argument (no command is admitted by its first word)', () => {
    const custom = new Set(['customtool']);
    const r = denyReasonFor({ action: 'deny', kind: 'unknown' }, custom);
    expect(r).toBe(denyReasonFor({ action: 'deny', kind: 'unknown' }));
    expect(r).not.toContain('customtool');
  });

  it('metacharacter and unknown reasons differ', () => {
    expect(denyReasonFor({ action: 'deny', kind: 'metacharacter' })).not.toBe(
      denyReasonFor({ action: 'deny', kind: 'unknown' }),
    );
  });

  it('the read-redirect text is unchanged', () => {
    const prefix = 'File reads/searches must go through the Research Agent';
    expect(denyReasonFor({ action: 'redirect', kind: 'read' }).startsWith(prefix)).toBe(true);
    expect(denyReasonFor(classifyBashCommand('cat notes/x.md')).startsWith(prefix)).toBe(true);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Revision (reopened scope): frozen allowlist view, non-read denials name the real options.
// ─────────────────────────────────────────────────────────────────────────────
const CO_AUTHOR_CMD = 'git -C /tmp/repo commit -m "fix: x" -m "Co-Authored-By: Name <name@example.com>"';
// A quoted metacharacter on a verb that is neither a read verb nor git: still a metacharacter denial (D2).
const QUOTED_META_NODE_CMD = `node -e 'require("fs").writeFileSync("x","y")'`;
const ROUTING_MARKERS = ['mcp__rks__rks_agent_research', 'GOVERNOR ROUTING', 'REDIRECT ORDER', 'run (needs governance)'];
// backlog.fix.child-bash-git-unseen-environment-fail-closed: no token is admitted by its first word.
const TOKENS = [];
const FORMER_TOKENS = ['node', 'npm', 'npx', 'pnpm', 'yarn', 'git', 'tsc', 'vitest', 'eslint', 'prettier'];

describe('peer witness: Co-Authored-By trailer', () => {
  it('the trailer command is a git-write denial now that its angle brackets are quoted (AC3)', () => {
    const r = classifyBashCommand(CO_AUTHOR_CMD);
    expect(r).toEqual({ action: 'deny', kind: 'git-write' });
    expect(r.kind).not.toBe('metacharacter');
    const reason = denyReasonFor(r);
    expect(reason).toContain('rawMessage');
    expect(reason).not.toContain('not on the child allowlist');
  });

  it('control: the same command without the trailer is not a metacharacter denial (it is a git-write denial)', () => {
    const r = classifyBashCommand('git -C /tmp/repo commit -m "fix: x"');
    expect(r).toEqual({ action: 'deny', kind: 'git-write' });
    expect(r.kind).not.toBe('metacharacter');
  });
});

describe('ALLOWLIST is an immutable read-only view', () => {
  it('cannot be widened, and the classifier is unaffected by attempts', () => {
    expect(ALLOWLIST.add).toBeUndefined();
    expect(ALLOWLIST.delete).toBeUndefined();
    expect(ALLOWLIST.clear).toBeUndefined();
    expect(() => { ALLOWLIST.add = () => {}; }).toThrow(TypeError);
    expect(() => { ALLOWLIST.has = () => true; }).toThrow(TypeError);
    expect(() => Set.prototype.add.call(ALLOWLIST, 'customtool')).toThrow(TypeError);
    expect(classifyBashCommand('customtool --flag')).toEqual({ action: 'deny', kind: 'unknown' });
  });

  it('is empty: none of the ten former tokens remains', () => {
    expect([...ALLOWLIST]).toEqual(TOKENS);
    expect(ALLOWLIST.size).toBe(0);
    expect(FORMER_TOKENS.filter((t) => ALLOWLIST.has(t))).toEqual([]);
    expect(ALLOWLIST.has('customtool')).toBe(false);
  });

  it('control: a plain frozen Set is still mutable (why a freeze alone was rejected)', () => {
    const s = Object.freeze(new Set(['a']));
    expect(() => s.add('b')).not.toThrow();
    expect(s.size).toBe(2);
  });
});

describe('nonReadDenyOutput / denyOptionsFor', () => {
  it('metacharacter case: deny envelope, real options, no routing', () => {
    const r = classifyBashCommand('node --version 2>&1');
    const out = nonReadDenyOutput(r).hookSpecificOutput;
    expect(out.hookEventName).toBe('PreToolUse');
    expect(out.permissionDecision).toBe('deny');
    expect(out.permissionDecisionReason).toBe(denyReasonFor(r));
    for (const s of ['rks_exec', 'run_command', 'terminal', '2>&1', 'split']) expect(out.additionalContext).toContain(s);
    for (const m of ROUTING_MARKERS) expect(out.additionalContext).not.toContain(m);
  });

  it('unknown case: names the governed rail, ignores a custom allowlist, no routing', () => {
    const r = classifyBashCommand('somerandombinary --flag');
    const out = nonReadDenyOutput(r).hookSpecificOutput;
    expect(out.permissionDecision).toBe('deny');
    expect(out.permissionDecisionReason).toBe(denyReasonFor(r));
    for (const s of ['rks_exec', 'run_command', 'terminal', 'testFiles']) expect(out.additionalContext).toContain(s);
    expect(out.additionalContext).not.toContain('These run directly');
    for (const m of ROUTING_MARKERS) expect(out.additionalContext).not.toContain(m);
    const custom = nonReadDenyOutput(r, new Set(['customtool'])).hookSpecificOutput.additionalContext;
    expect(custom).toBe(out.additionalContext);
    expect(custom).not.toContain('customtool');
  });

  it('denyOptionsFor returns kind-specific string arrays that lead with "not run"', () => {
    const meta = denyOptionsFor(classifyBashCommand('node --version 2>&1'));
    const unk = denyOptionsFor(classifyBashCommand('somerandombinary --flag'));
    for (const arr of [meta, unk]) {
      expect(Array.isArray(arr)).toBe(true);
      expect(arr.every((l) => typeof l === 'string')).toBe(true);
      expect(arr[0]).toMatch(/not run/i);
      expect(arr[0]).toMatch(/no agent can run it/i);
    }
    expect(meta).not.toEqual(unk);
  });
});

describe('main() wiring (spawned hook)', () => {
  const HOOK = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'packages', 'hooks', 'read', 'redirect-read-bash-to-agent.mjs');
  const dirs = [];
  function freshDir() {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'rks-bash-hook-'));
    dirs.push(d);
    return d;
  }
  function runHook(command, root, env = {}) {
    const base = { ...process.env, CLAUDE_PROJECT_DIR: root, RKS_GUARDRAILS: '' };
    const merged = { ...base, ...env };
    for (const [k, v] of Object.entries(merged)) if (v === undefined) delete merged[k];
    return execFileSync('node', [HOOK], {
      input: JSON.stringify({ tool_name: 'Bash', tool_input: { command } }),
      env: merged,
      encoding: 'utf8',
      timeout: 10_000,
    });
  }
  afterAll(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });

  for (const cmd of ['node --version 2>&1', 'somerandombinary --flag', QUOTED_META_NODE_CMD]) {
    it(`non-read denial is not routed to an agent: ${cmd}`, () => {
      const out = runHook(cmd, freshDir());
      expect(out).toContain('"permissionDecision":"deny"');
      expect(out).toContain('rks_exec');
      for (const m of ROUTING_MARKERS) expect(out).not.toContain(m);
    });
  }

  it('a non-read denial still emits a guardrail bump with no redirect agent', () => {
    const root = freshDir();
    runHook('node --version 2>&1', root);
    const file = path.join(root, '.rks', 'telemetry', `events-${new Date().toISOString().slice(0, 10)}.jsonl`);
    const events = fs.readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    const bump = events.find((e) => e.type === 'hook.guardrail_bump');
    expect(bump).toBeDefined();
    expect(bump.payload.blockedTool).toBe('Bash');
    expect(bump.payload.redirectAgent).toBeNull();
  });

  it('read routing is unchanged (keyed)', () => {
    const out = runHook('cat notes/x.md', freshDir(), { ANTHROPIC_API_KEY: 'test-sentinel-not-a-key' });
    expect(out).toContain('"permissionDecision":"deny"');
    expect(out).toContain('mcp__rks__rks_agent_research');
    expect(out).toContain('inspect/search:');
    expect(out).not.toContain('Build/run:');
  });

  it('read routing is unchanged (keyless)', () => {
    const out = runHook('cat notes/x.md', freshDir(), { ANTHROPIC_API_KEY: undefined, OPENAI_API_KEY: undefined });
    expect(out).toContain('"permissionDecision":"deny"');
    expect(out).toContain('mcp__rks__rks_agent_research');
    expect(out).toContain('inspect/search:');
    expect(out).toContain('rks_rag_query');
    expect(out).not.toContain('Build/run:');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// backlog.feat.child-bash-hook-allow-project-test-command
// A project's own .rks/project.json testCommand.cmd (exact first word) widens the allowlist;
// read verbs and interpreters are refused; config faults fail closed and are NAMED (R9).
// ─────────────────────────────────────────────────────────────────────────────
describe('project-declared testCommand', () => {
  const HOOK_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'packages', 'hooks', 'read', 'redirect-read-bash-to-agent.mjs');
  const tmps = [];
  afterAll(() => { for (const d of tmps) fs.rmSync(d, { recursive: true, force: true }); });

  // project: undefined → no .rks/project.json; 'DIR' → project.json is a directory; string → raw text.
  function project(config) {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'rks-testcmd-'));
    tmps.push(d);
    fs.mkdirSync(path.join(d, '.rks'), { recursive: true });
    const p = path.join(d, '.rks', 'project.json');
    if (config === 'DIR') fs.mkdirSync(p);
    else if (typeof config === 'string') fs.writeFileSync(p, config);
    else if (config !== undefined) fs.writeFileSync(p, JSON.stringify(config));
    return d;
  }
  function run(command, root, env = {}) {
    const merged = { ...process.env, CLAUDE_PROJECT_DIR: root, RKS_GUARDRAILS: '', ...env };
    for (const [k, v] of Object.entries(merged)) if (v === undefined) delete merged[k];
    const r = spawnSync('node', [HOOK_PATH], {
      input: JSON.stringify({ tool_name: 'Bash', tool_input: { command } }),
      env: merged,
      encoding: 'utf8',
      timeout: 10_000,
    });
    const out = r.stdout ? JSON.parse(r.stdout) : null;
    return { status: r.status, stdout: r.stdout || '', stderr: r.stderr || '', hso: out ? out.hookSpecificOutput : null };
  }
  const denied = (r) => r.hso && r.hso.permissionDecision === 'deny';
  // The plain unknown denial every project now receives: a declared testCommand changes nothing.
  const PLAIN_UNKNOWN = nonReadDenyOutput({ action: 'deny', kind: 'unknown' }).hookSpecificOutput;
  const PYTEST = { testCommand: { cmd: 'pytest', args: ['-q'] } };

  it('AC1: a declared pytest is denied, not run (no testCommand widening)', () => {
    const root = project(PYTEST);
    const r = run('pytest -q --no-cov --color=no tests/', root);
    expect(r.status).toBe(0);
    expect(denied(r)).toBe(true);
    expect(r.hso.permissionDecisionReason).toBe(PLAIN_UNKNOWN.permissionDecisionReason);
    expect(classifyBashCommand('pytest -q --no-cov --color=no tests/', ['pytest'])).toEqual(UNKNOWN_DENY);
  });

  it('AC2: no config, or no testCommand key, changes nothing', () => {
    for (const root of [project(undefined), project({ id: 'x' })]) {
      expect(denied(run('pytest -q tests/', root))).toBe(true);
    }
    expect(classifyBashCommand('pytest -q tests/')).toEqual({ action: 'deny', kind: 'unknown' });
  });

  it('AC3: malformed config and an EISDIR config widen nothing and never crash the hook', () => {
    const configs = ['{not json', { testCommand: 'pytest' }, { testCommand: ['pytest'] }, { testCommand: { args: [] } },
      { testCommand: { cmd: '   ' } }, { testCommand: { cmd: 'pytest', args: 'x' } }, 'DIR'];
    for (const c of configs) {
      const root = project(c);
      const r = run('pytest -q tests/', root);
      expect(r.status).toBe(0);
      expect(denied(r)).toBe(true);
      expect(r.stderr).not.toContain('Hook error');
      expect(r.hso.permissionDecisionReason).not.toContain('was ignored');
    }
  }, 30_000);

  it('read-boundary guard: a read verb as cmd admits nothing and reads still redirect', () => {
    const root = project({ testCommand: { cmd: 'cat' } });
    const read = run('cat notes/x.md', root);
    expect(read.stdout).toContain('mcp__rks__rks_agent_research');
    expect(read.stdout).toContain('inspect/search:');
    const unk = run('somerandombinary --flag', root);
    expect(denied(unk)).toBe(true);
    expect(unk.hso.permissionDecisionReason).toBe(PLAIN_UNKNOWN.permissionDecisionReason);
    expect(unk.hso.additionalContext).toBe(PLAIN_UNKNOWN.additionalContext);
    expect(denied(run('/bin/cat x', project({ testCommand: { cmd: '/bin/cat' } })))).toBe(true);
    expect(classifyBashCommand('cat x', ['cat'])).toEqual({ action: 'redirect', kind: 'read' });
  });

  it('AC4: metacharacters are still checked first', () => {
    expect(classifyBashCommand('pytest -q tests/ 2>&1', ['pytest']).kind).toBe('metacharacter');
    expect(classifyBashCommand('source venv/bin/activate && pytest -q tests/', ['pytest']).kind).toBe('metacharacter');
    const root = project(PYTEST);
    expect(denied(run('pytest -q tests/ 2>&1', root))).toBe(true);
    expect(denied(run('source venv/bin/activate && pytest -q tests/', root))).toBe(true);
  });

  it('AC5: the one-argument classifier reads no config', () => {
    project(PYTEST);
    expect(classifyBashCommand('pytest -q tests/').kind).toBe('unknown');
  });

  it('AC6: only the project config widens (not HOME, ~/.claude or env)', () => {
    const root = project({ id: 'x' });
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'rks-testcmd-home-'));
    tmps.push(home);
    fs.mkdirSync(path.join(home, '.rks'), { recursive: true });
    fs.writeFileSync(path.join(home, '.rks', 'project.json'), JSON.stringify(PYTEST));
    fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
    fs.writeFileSync(path.join(home, '.claude', 'settings.json'), JSON.stringify({ permissions: { allow: ['Bash(pytest:*)'] } }));
    const r = run('pytest -q tests/', root, { HOME: home, RKS_BASH_ALLOW: 'pytest' });
    expect(denied(r)).toBe(true);
    expect(r.hso.permissionDecisionReason).toContain('rks_exec');
  });

  it('AC7: no first word is admitted, interpreters included', () => {
    expect(denied(run('pytest tests/test_other.py --maxfail=1', project(PYTEST)))).toBe(true);
    const py = project({ testCommand: { cmd: 'python', args: ['-m', 'pytest'] } });
    expect(denied(run('python other_script.py', py))).toBe(true);
    expect(denied(run('python -m pytest -q tests/', py))).toBe(true);
    const vpy = project({ testCommand: { cmd: 'venv/bin/python' } });
    expect(denied(run('venv/bin/python other_script.py', vpy))).toBe(true);
    const interpreters = ['python', 'python3', 'bash', 'sh', 'env', 'uv'];
    expect(interpreters.map((cmd) => classifyBashCommand(`${cmd} x`, [cmd]))).toEqual(interpreters.map(() => UNKNOWN_DENY));
  }, 30_000);

  it('a path-shaped cmd admits nothing, exact or not', () => {
    const v = project({ testCommand: { cmd: 'venv/bin/pytest' } });
    expect(denied(run('venv/bin/pytest -q --no-cov --color=no tests/', v))).toBe(true);
    expect(denied(run('./venv/bin/pytest -q tests/', v))).toBe(true);
    expect(denied(run('pytest -q tests/', v))).toBe(true);
    const p = project(PYTEST);
    expect(denied(run('venv/bin/pytest -q tests/', p))).toBe(true);
    expect(denied(run('/tmp/x/pytest -q', p))).toBe(true);
  }, 30_000);

  it('the builtin ALLOWLIST is never widened and stays empty', () => {
    project(PYTEST);
    expect(ALLOWLIST.size).toBe(0);
    expect(ALLOWLIST.has('pytest')).toBe(false);
  });

  it('the denial renders no allowlist and does not name the declared command', () => {
    const r = run('somerandombinary --flag', project(PYTEST));
    expect(r.hso.permissionDecisionReason).not.toContain('pytest');
    expect(r.hso.additionalContext).not.toContain('pytest');
    const plain = run('somerandombinary --flag', project(undefined));
    expect(plain.hso.permissionDecisionReason).toBe(r.hso.permissionDecisionReason);
    expect(plain.hso.additionalContext).toBe(r.hso.additionalContext);
  });

  it('R9 retired spawned: a declared testCommand is never named as ignored, in the denial or in telemetry', () => {
    const py = project({ testCommand: { cmd: 'python', args: ['-m', 'pytest'] } });
    const a = run('python -m pytest -q tests/', py);
    expect(denied(a)).toBe(true);
    for (const f of [a.hso.permissionDecisionReason, a.hso.additionalContext]) {
      expect(f).not.toContain('was ignored');
      expect(f).not.toContain('interpreter');
    }
    const events = fs
      .readFileSync(path.join(py, '.rks', 'telemetry', `events-${new Date().toISOString().slice(0, 10)}.jsonl`), 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l))
      .filter((e) => e.payload && e.payload.hook === 'redirect-read-bash-to-agent');
    const last = events[events.length - 1].payload;
    expect(last.kind).toBe('unknown');
    expect(last.reason).not.toContain('was ignored');

    expect(run('pytest -q tests/', project('{not json')).hso.permissionDecisionReason).not.toContain('was ignored');
    expect(run('pytest -q tests/', project('DIR')).hso.permissionDecisionReason).not.toContain('was ignored');

    const expected = nonReadDenyOutput({ action: 'deny', kind: 'unknown' }).hookSpecificOutput;
    for (const root of [project(undefined), project({ id: 'x' }), project(PYTEST), py]) {
      const c = run('somerandombinary --flag', root);
      expect(c.hso.permissionDecisionReason).toBe(expected.permissionDecisionReason);
      expect(c.hso.additionalContext).toBe(expected.additionalContext);
    }
  }, 30_000);

  it('R9 retired pure: the testCommand loader and the ignored-line builder are no longer exported', () => {
    const gone = ['loadProjectAllowConfig', 'loadProjectAllowTokens', 'ignoredTestCommandLine'];
    expect(gone.filter((name) => hookModule[name] !== undefined)).toEqual([]);
  });

  it('R9 scope guard: metacharacter denials and read redirects carry no ignored line', () => {
    const meta = run('python x.py 2>&1', project({ testCommand: { cmd: 'python' } }));
    expect(meta.hso.permissionDecisionReason).not.toContain('was ignored');
    expect(meta.hso.additionalContext).not.toContain('was ignored');
    expect(run('cat notes/x.md', project({ testCommand: { cmd: 'cat' } })).stdout).not.toContain('was ignored');
  });

  it('a declared former builtin (npx) is denied and its denial is the plain unknown text', () => {
    const root = project({ testCommand: { cmd: 'npx' } });
    const r = run('npx vitest run', root);
    expect(denied(r)).toBe(true);
    expect(r.hso.permissionDecisionReason).toBe(PLAIN_UNKNOWN.permissionDecisionReason);
    expect(r.hso.additionalContext).toBe(PLAIN_UNKNOWN.additionalContext);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// backlog.fix.child-bash-git-write-verbs-bypass-ship-governor (re-land)
// git commit/add/rm/stage are denied before the leading-token allowlist. Keyed mode routes to a
// Governor (Ship Governor ad-hoc Path 3 with files + rawMessage, or rks_agent_git); keyless mode
// denies with no REDIRECT ORDER and points the user to their own terminal.
// ─────────────────────────────────────────────────────────────────────────────
const GIT_WRITE = { action: 'deny', kind: 'git-write' };
const ALLOWLISTED = { action: 'allow', kind: 'allowlisted' };

describe('classifyBashCommand — git write verbs', () => {
  it.each(['git commit -m x', 'git add notes/a.md', 'git rm notes/a.md', 'git stage notes/a.md'])(
    'denies %s as git-write',
    (cmd) => {
      expect(classifyBashCommand(cmd)).toEqual(GIT_WRITE);
    },
  );

  it.each([
    'git -C /tmp/repo commit -m fix',
    'git -c user.name=x commit -m y',
    'git --no-pager add .',
    'git --git-dir=.git rm a.md',
    'git --git-dir .git rm a.md',
    'git --work-tree=. add a.md',
    'git --git-dir .git --work-tree . commit -m x',
    'git -C/tmp/repo add a.md',
  ])('skips global options: %s is git-write', (cmd) => {
    expect(classifyBashCommand(cmd)).toEqual(GIT_WRITE);
  });

  it.each(['git log --grep commit', 'git show HEAD:notes/add.md', 'git show HEAD', 'git status', 'git -C add status'])(
    'subcommand detection is token-exact: %s is git-unseen-environment, not git-write',
    (cmd) => {
      expect(classifyBashCommand(cmd)).toEqual(UNSEEN);
    },
  );

  it('subcommand detection is token-exact: git commit-tree abc is git-history, not git-write', () => {
    expect(classifyBashCommand('git commit-tree abc')).toEqual({ action: 'deny', kind: 'git-history' });
  });

  it.each([
    'git status', 'git log --oneline -5', 'git diff', 'git rev-parse HEAD', 'git branch',
    'git mv a.md b.md', 'git',
  ])('other git subcommands deny git-unseen-environment: %s', (cmd) => {
    expect(classifyBashCommand(cmd)).toEqual(UNSEEN);
  });

  it.each(['git revert HEAD', 'git push'])('other git subcommands: %s is git-history', (cmd) => {
    expect(classifyBashCommand(cmd)).toEqual({ action: 'deny', kind: 'git-history' });
  });

  it.each(['npm install', 'node script.mjs', 'npx vitest run'])('former non-git allowlisted commands deny unknown: %s', (cmd) => {
    expect(classifyBashCommand(cmd)).toEqual(UNKNOWN_DENY);
  });

  it('project testCommand widening cannot admit a git write verb', () => {
    expect(classifyBashCommand('git commit -m x', ['git'])).toEqual(GIT_WRITE);
    expect(classifyBashCommand('git add a.md', ['git', 'pytest'])).toEqual(GIT_WRITE);
    expect(classifyBashCommand('git rm a.md', ['git'])).toEqual(GIT_WRITE);
    expect(classifyBashCommand('git stage a.md', ['git'])).toEqual(GIT_WRITE);
  });

  it('the metacharacter check still runs first for unquoted metacharacters', () => {
    expect(classifyBashCommand('git add x && git commit -m y')).toEqual({ action: 'deny', kind: 'metacharacter' });
  });

  // backlog.fix.bash-metachar-check-quote-aware
  it.each([
    'git commit -m "fix (scope): y"',
    CO_AUTHOR_CMD,
    'git "commit" -m x',
    'git co""mmit -m x',
    'git -C "my repo" commit -m x',
  ])('quote-aware: %s is git-write, not metacharacter (AC3, AC4)', (cmd) => {
    expect(classifyBashCommand(cmd)).toEqual(GIT_WRITE);
  });

  it.each(['git log --grep="a\\|b"', 'git log --format="%h (%s)"', 'git -C "my repo" status'])('quote-aware: %s passes the quote check and denies git-unseen-environment (AC5)', (cmd) => {
    expect(classifyBashCommand(cmd)).toEqual(UNSEEN);
  });

  it('quote-aware: a read verb with a quoted metacharacter still redirects to the Research Agent (AC5)', () => {
    expect(classifyBashCommand("grep -E 'a|b' file")).toEqual({ action: 'redirect', kind: 'read' });
  });

  it.each([
    QUOTED_META_NODE_CMD,
    'npx -y pkg "a;b"',
    'git -c "alias.x=!f() { :; }; f" x',
    "git -c'alias.x=!f() { :; }; f' x",
    "git --config-env 'a=B;' log",
    "git --config-env='a=B;' log",
    "git --exec-path '/tmp/(x)' log",
    "git --exec-path='/tmp/(x)' log",
  ])('D2: %s keeps its metacharacter denial (AC6)', (cmd) => {
    expect(classifyBashCommand(cmd)).toEqual({ action: 'deny', kind: 'metacharacter' });
  });

  it('D2: a project testCommand token gets no quote relaxation', () => {
    expect(classifyBashCommand('pytest -k "a or (b)"', ['pytest'])).toEqual({ action: 'deny', kind: 'metacharacter' });
  });

  it.each([
    'node --version 2>&1', 'git log | head', 'git status && git push', 'git log; rm x', 'git log $(rm x)',
    'git log `rm x`', 'git log > f', 'git log\nrm x', 'git log "x', "git log 'x", 'git log "$(rm x)"', 'git log "`rm x`"',
  ])('unquoted control, ambiguous quoting and 2>&1 stay metacharacter: %j (AC7, AC8)', (cmd) => {
    expect(classifyBashCommand(cmd)).toEqual({ action: 'deny', kind: 'metacharacter' });
  });

  it('ALLOWLIST no longer contains git', () => {
    expect(ALLOWLIST.has('git')).toBe(false);
    expect([...ALLOWLIST]).toEqual(TOKENS);
  });
});

describe('gitSubcommand', () => {
  it('returns the first non-option token after git global options', () => {
    expect(gitSubcommand(['git', '-C', '/tmp/repo', 'commit'])).toBe('commit');
    expect(gitSubcommand(['git', '-c', 'user.name=x', 'commit', '-m', 'y'])).toBe('commit');
    expect(gitSubcommand(['git', '--git-dir', '.git', 'rm', 'a.md'])).toBe('rm');
    expect(gitSubcommand(['git', '--git-dir=.git', 'rm', 'a.md'])).toBe('rm');
    expect(gitSubcommand(['git', '--no-pager', 'log'])).toBe('log');
    expect(gitSubcommand(['git', 'status'])).toBe('status');
  });

  it('returns null when there is no subcommand', () => {
    expect(gitSubcommand(['git'])).toBeNull();
    expect(gitSubcommand(['git', '--no-pager'])).toBeNull();
    expect(gitSubcommand(['git', '-C'])).toBeNull();
  });

  it('returns null without throwing for non-array input, and is pure', () => {
    for (const bad of [undefined, null, 'git commit', 42, {}, { length: 2, 0: 'git', 1: 'commit' }]) {
      expect(() => gitSubcommand(bad)).not.toThrow();
      expect(gitSubcommand(bad)).toBeNull();
    }
    const tokens = ['git', '-C', '/tmp/repo', 'commit'];
    const copy = [...tokens];
    expect(gitSubcommand(tokens)).toBe(gitSubcommand(tokens));
    expect(tokens).toEqual(copy);
  });
});

describe('denyReasonFor / gitWriteKeylessDenyOutput — git-write text', () => {
  it('names commit, add, rm and stage, the Path 3 route, and does not blame the allowlist', () => {
    const r = denyReasonFor(GIT_WRITE);
    for (const s of ['commit', 'add', 'rm', 'stage', 'rks_agent_git', 'rawMessage', 'files', 'Ship Governor']) expect(r).toContain(s);
    expect(r).not.toContain('not on the child allowlist');
    expect(r).not.toContain('mcp__rks__rks_agent_research');
    expect(r).not.toContain('run (needs governance)');
    expect(r).not.toBe(denyReasonFor({ action: 'deny', kind: 'unknown' }));
  });

  it('the keyless envelope is a plain deny with no routing, pointing to the terminal', () => {
    const out = gitWriteKeylessDenyOutput(GIT_WRITE).hookSpecificOutput;
    expect(out.hookEventName).toBe('PreToolUse');
    expect(out.permissionDecision).toBe('deny');
    expect(out.permissionDecisionReason).toBe(denyReasonFor(GIT_WRITE));
    const text = `${out.permissionDecisionReason}\n${out.additionalContext}`;
    for (const m of ['REDIRECT ORDER', 'GOVERNOR ROUTING', 'mcp__rks__rks_agent_research', 'run (needs governance)']) {
      expect(text).not.toContain(m);
    }
    expect(out.additionalContext).toMatch(/not run/i);
    expect(out.additionalContext).toContain('terminal');
  });
});

describe('main() wiring for git write verbs (spawned hook)', () => {
  const HOOK = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'packages', 'hooks', 'read', 'redirect-read-bash-to-agent.mjs');
  const KEYED = { ANTHROPIC_API_KEY: 'test-sentinel-not-a-key' };
  const KEYLESS = { ANTHROPIC_API_KEY: undefined, OPENAI_API_KEY: undefined };
  const dirs = [];
  function freshDir() {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'rks-bash-gitw-'));
    dirs.push(d);
    return d;
  }
  function run(command, root, env) {
    const merged = { ...process.env, CLAUDE_PROJECT_DIR: root, RKS_GUARDRAILS: '', ...env };
    for (const [k, v] of Object.entries(merged)) if (v === undefined) delete merged[k];
    const r = spawnSync('node', [HOOK], {
      input: JSON.stringify({ tool_name: 'Bash', tool_input: { command } }),
      env: merged,
      encoding: 'utf8',
      timeout: 10_000,
    });
    const stdout = r.stdout || '';
    const hso = stdout ? JSON.parse(stdout).hookSpecificOutput : null;
    const text = hso ? `${hso.permissionDecisionReason}\n${hso.additionalContext}` : '';
    return { status: r.status, stdout, hso, text };
  }
  function lastHookRecord(root) {
    const file = path.join(root, '.rks', 'telemetry', `events-${new Date().toISOString().slice(0, 10)}.jsonl`);
    const records = fs.readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
      .filter((e) => e.payload && e.payload.hook === 'redirect-read-bash-to-agent');
    return records[records.length - 1].payload;
  }
  function bumps(root) {
    const file = path.join(root, '.rks', 'telemetry', `events-${new Date().toISOString().slice(0, 10)}.jsonl`);
    return fs.readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((e) => e.type === 'hook.guardrail_bump');
  }
  afterAll(() => {
    for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
  });

  it.each(['git commit -m x', 'git add notes/a.md', 'git rm notes/a.md', 'git stage notes/a.md'])(
    'keyed: %s is denied with a REDIRECT ORDER naming mcp__rks__rks_agent_git',
    (cmd) => {
      const r = run(cmd, freshDir(), KEYED);
      expect(r.status).toBe(0);
      expect(r.hso.permissionDecision).toBe('deny');
      expect(r.text).toContain('REDIRECT ORDER');
      expect(r.text).toContain('mcp__rks__rks_agent_git');
      expect(r.text).not.toContain('run (needs governance)');
      expect(r.text).not.toContain('mcp__rks__rks_agent_research');
      expect(r.text).not.toMatch(/no agent can run it/i);
    },
    15_000,
  );

  it('keyed: the deny text names the verbatim-commit route (Ship Governor Path 3 with files + rawMessage)', () => {
    const r = run('git commit -m x', freshDir(), KEYED);
    expect(r.text).toContain('rawMessage');
    expect(r.text).toContain('files');
    expect(r.text).toMatch(/Ship Governor|\/ship/);
    expect(r.text).toMatch(/not run/i);
  }, 15_000);

  it('keyed: git rm points the user to their terminal and to files (D2)', () => {
    const r = run('git rm notes/a.md', freshDir(), KEYED);
    expect(r.hso.permissionDecision).toBe('deny');
    expect(r.text).toContain('terminal');
    expect(r.text).toContain('files');
  }, 15_000);

  it('keyless: git rm is denied and points the user to their terminal (D2)', () => {
    const r = run('git rm notes/a.md', freshDir(), KEYLESS);
    expect(r.hso.permissionDecision).toBe('deny');
    expect(r.text).toContain('terminal');
  }, 15_000);

  it('keyed: the telemetry record carries kind git-write and a single bump routes to rks_agent_git', () => {
    const root = freshDir();
    run('git commit -m x', root, KEYED);
    const entry = lastHookRecord(root);
    expect(entry.hook).toBe('redirect-read-bash-to-agent');
    expect(entry.kind).toBe('git-write');
    const b = bumps(root);
    expect(b).toHaveLength(1);
    expect(b[0].payload.hookName).toBe('redirect-read-bash-to-agent');
    expect(b[0].payload.redirectAgent).toBe('mcp__rks__rks_agent_git');
  }, 15_000);

  it('other denial kinds also carry their own kind in the telemetry record', () => {
    for (const [cmd, kind] of [['node --version 2>&1', 'metacharacter'], ['somerandombinary --flag', 'unknown'], ['cat notes/x.md', 'read']]) {
      const root = freshDir();
      run(cmd, root, KEYED);
      expect(lastHookRecord(root).kind).toBe(kind);
    }
  }, 30_000);

  it('keyless: git commit is still denied, with no REDIRECT ORDER, pointing to the terminal', () => {
    const root = freshDir();
    const r = run('git commit -m x', root, KEYLESS);
    expect(r.status).toBe(0);
    expect(r.hso.permissionDecision).toBe('deny');
    expect(r.text).not.toContain('REDIRECT ORDER');
    expect(r.text).not.toContain('GOVERNOR ROUTING');
    expect(r.text).not.toContain('mcp__rks__rks_agent_research');
    expect(r.text).not.toContain('run (needs governance)');
    expect(r.text).toMatch(/keyless/i);
    expect(r.text).toContain('terminal');
    expect(r.text).toMatch(/not run/i);
    expect(lastHookRecord(root).kind).toBe('git-write');
    const b = bumps(root);
    expect(b).toHaveLength(1);
    expect(b[0].payload.hookName).toBe('redirect-read-bash-to-agent');
    expect(b[0].payload.redirectAgent).toBeNull();
  }, 15_000);

  it('the outage fallthrough does not apply to git-write', () => {
    const root = freshDir();
    fs.mkdirSync(path.join(root, '.rks', 'telemetry'), { recursive: true });
    fs.writeFileSync(
      path.join(root, '.rks', 'telemetry', 'research-agent-outage.json'),
      JSON.stringify({ timestamp: new Date().toISOString(), category: 'network' }),
    );
    // Positive control: the marker is live, so a read falls through (allowed, no output).
    const read = run('cat notes/x.md', root, KEYED);
    expect(read.status).toBe(0);
    expect(read.stdout).toBe('');
    const r = run('git commit -m x', root, KEYED);
    expect(r.hso.permissionDecision).toBe('deny');
  }, 15_000);

  it('keyed: the quoted Co-Authored-By trailer commit is a git-write denial with a REDIRECT ORDER (AC3)', () => {
    const root = freshDir();
    const r = run(CO_AUTHOR_CMD, root, KEYED);
    expect(r.status).toBe(0);
    expect(r.hso.permissionDecision).toBe('deny');
    expect(r.text).toContain('REDIRECT ORDER');
    expect(r.text).toContain('mcp__rks__rks_agent_git');
    expect(lastHookRecord(root).kind).toBe('git-write');
  }, 15_000);

  it('keyless: the quoted Co-Authored-By trailer commit is a git-write denial with no REDIRECT ORDER (AC3)', () => {
    const root = freshDir();
    const r = run(CO_AUTHOR_CMD, root, KEYLESS);
    expect(r.status).toBe(0);
    expect(r.hso.permissionDecision).toBe('deny');
    expect(r.text).not.toContain('REDIRECT ORDER');
    expect(lastHookRecord(root).kind).toBe('git-write');
  }, 15_000);

  // ARCH round 2 (AC14): main()'s git-write routing names the dequoted subcommand. The credential env
  // is pinned explicitly so the run is keyed on any runner: a fake ANTHROPIC_API_KEY, OPENAI_API_KEY empty.
  const AC14_KEYED_ENV = { ANTHROPIC_API_KEY: 'test-sentinel-not-a-key', OPENAI_API_KEY: '' };
  it.each(['git -C "my repo" commit -m x', 'git "commit" -m x'])(
    'keyed: %s routes with a request beginning "git commit (blocked in Bash)" (AC14)',
    (cmd) => {
      const r = run(cmd, freshDir(), AC14_KEYED_ENV);
      expect(r.status).toBe(0);
      expect(r.hso.permissionDecision).toBe('deny');
      expect(r.text).toContain('REDIRECT ORDER');
      const paramsLine = r.hso.additionalContext.split('\n').find((l) => l.startsWith('  params: '));
      expect(paramsLine).toBeDefined();
      const params = JSON.parse(paramsLine.slice('  params: '.length));
      expect(params.request.startsWith('git commit (blocked in Bash)')).toBe(true);
    },
    15_000,
  );

  it('git status exits 0 and is denied, not run (git-unseen-environment)', () => {
    const root = freshDir();
    const r = run('git status', root, KEYED);
    expect(r.status).toBe(0);
    expect(r.hso.permissionDecision).toBe('deny');
    expect(lastHookRecord(root).kind).toBe('git-unseen-environment');
  }, 15_000);
});

// ─────────────────────────────────────────────────────────────────────────────
// backlog.fix.child-bash-git-shell-exec-bypass
// A git command that can reach a shell is denied with kind git-exec: a global option outside
// GIT_GLOBAL_OPTS_ALLOWLIST, a subcommand outside GIT_SUBCOMMAND_ALLOWLIST, an exec-taking or
// file-writing long option (two-way prefix match), or rebase short -x. Checked after git-write and
// before the allowlist; quote relaxation reads the same global-option predicate.
// ─────────────────────────────────────────────────────────────────────────────
const GIT_EXEC = { action: 'deny', kind: 'git-exec' };
const METACHAR = { action: 'deny', kind: 'metacharacter' };
const GIT_D1 = [
  'blame', 'branch', 'cat-file', 'checkout', 'cherry', 'cherry-pick', 'commit-tree', 'describe',
  'diff', 'fetch', 'for-each-ref', 'format-patch', 'log', 'ls-files', 'ls-tree', 'merge', 'merge-base', 'mv',
  'pull', 'push', 'range-diff', 'rebase', 'reflog', 'remote', 'reset', 'restore', 'rev-list', 'rev-parse',
  'revert', 'shortlog', 'show', 'show-ref', 'stash', 'status', 'switch', 'symbolic-ref', 'tag', 'version', 'worktree',
];
const GIT_ABSENT = [
  'config', 'clone', 'init', 'submodule', 'bisect', 'difftool', 'mergetool', 'filter-branch', 'archive',
  'daemon', 'instaweb', 'hook', 'credential', 'send-email', 'grep', 'help', 'ls-remote',
];

describe('classifyBashCommand — git-exec (backlog.fix.child-bash-git-shell-exec-bypass)', () => {
  it.each([
    "git -c 'alias.x=!touch pwned' x",
    'git -c core.pager=less log',
    'git "-c" alias.x=y x',
    'git -calias.x=y x',
    'git -C /tmp/repo -c core.pager=less log',
    'git --config-env=alias.x=E x',
    'git --exec-path=/tmp log',
    'git --exec-path',
    'git --attr-source status config alias.x y',
    'git --attr-source=HEAD status',
    'git --bogus status',
    'git --list-cmds=main',
  ])('AC1 global option off the allowlist: %s is git-exec', (cmd) => {
    expect(classifyBashCommand(cmd)).toEqual(GIT_EXEC);
  });

  it.each([
    "git config alias.x '!touch pwned'",
    'git config --get user.name',
    'git x',
    'git co main',
    'git submodule foreach ls',
    'git bisect run ls',
    'git clone -u x a b',
    'git grep -Ox foo',
    'git ls-remote -u x origin',
    'git help log',
    'git Config --get user.name',
    'git "config" alias.x y',
    'git --git-dir=.git x',
  ])('AC2 subcommand off the allowlist: %s is git-exec', (cmd) => {
    expect(classifyBashCommand(cmd)).toEqual(GIT_EXEC);
  });

  it.each(GIT_ABSENT)('AC2 deliberately absent: git %s is git-exec', (sub) => {
    expect(classifyBashCommand(`git ${sub}`)).toEqual(GIT_EXEC);
  });

  it('D1 lists 39 subcommands (am and apply are protected-config denies)', () => {
    expect(GIT_D1).toHaveLength(39);
  });

  // Bare forms that change history, refs or remotes (or a dual-mode bare form outside its read
  // forms) deny git-history: @see backlog.fix.child-bash-git-history-remote-verbs-ungoverned
  const GIT_D1_BARE_HISTORY = [
    'cherry-pick', 'commit-tree', 'fetch', 'merge', 'pull', 'push', 'rebase', 'reset', 'revert',
    'stash', 'symbolic-ref', 'worktree',
  ];

  it.each(GIT_D1.filter((s) => !GIT_D1_BARE_HISTORY.includes(s)))('D1: bare git %s passes the git-exec check and denies git-unseen-environment', (sub) => {
    expect(classifyBashCommand(`git ${sub}`)).toEqual(UNSEEN);
  });

  it.each(GIT_D1_BARE_HISTORY)('D1: bare git %s is on the subcommand allowlist but denies git-history', (sub) => {
    expect(classifyBashCommand(`git ${sub}`)).toEqual({ action: 'deny', kind: 'git-history' });
  });

  it('D1: bare git denies git-unseen-environment', () => {
    expect(classifyBashCommand('git')).toEqual(UNSEEN);
  });

  it.each([
    'git rebase -x ls main',
    'git rebase -ix ls main',
    'git rebase --exec=ls main',
    'git rebase --exe ls main',
    'git fetch --upload-pack=ls origin',
    'git fetch --upl=ls origin',
    'git pull --upload-pack ls',
    'git push --receive-pack=ls origin',
    'git push --exec=ls origin',
  ])('AC3 exec-taking option: %s is git-exec', (cmd) => {
    expect(classifyBashCommand(cmd)).toEqual(GIT_EXEC);
  });

  it.each([
    'git log --output=.git/config',
    'git log -1 --format=x --output .git/config',
    'git diff --output=x',
    'git show --output=x HEAD',
    'git log --outp=x',
    'git log --ou x',
    'git format-patch --output-directory=d HEAD~1',
    "git log -1 --format='[core]%n%x09fsmonitor = touch pwned3' --output=.git/config",
  ])('AC3 file-writing option: %s is git-exec', (cmd) => {
    expect(classifyBashCommand(cmd)).toEqual(GIT_EXEC);
  });

  it.each([
    "git rebase --exec 'make; rm -f x' main",
    "git rebase -x 'a | b' main",
    "git submodule foreach 'ls | wc -l'",
    "git bisect run 'a; b'",
    "git difftool -x 'a | b'",
    "git config alias.x '!ls; rm y'",
  ])('AC9 quoted-metacharacter exec command: %s is git-exec, not allowed', (cmd) => {
    expect(classifyBashCommand(cmd)).toEqual(GIT_EXEC);
  });

  it.each([
    'git -C /tmp/repo status',
    'git log --oneline -5',
    'git log -c HEAD',
    'git diff --exit-code',
    'git log --reverse',
    'git log --color=never',
    'git diff -- a.md',
  ])('AC4 boundary: %s is not git-exec and denies git-unseen-environment', (cmd) => {
    expect(classifyBashCommand(cmd)).toEqual(UNSEEN);
  });

  it.each([
    'git rebase -i main',
    'git rebase --edit-todo',
    'git fetch --unshallow origin',
    'git cherry-pick -x abc',
    'git branch --contains HEAD',
    'git fetch --tags origin',
  ])('AC4 boundary: %s is not git-exec but changes history, refs or remotes (git-history)', (cmd) => {
    expect(classifyBashCommand(cmd)).toEqual({ action: 'deny', kind: 'git-history' });
  });

  it.each([
    'git --no-pager log',
    'git -P log',
    'git --git-dir=.git status',
    'git --work-tree . status',
    'git -C/tmp/repo status',
    'git --git-dir .git --work-tree . status',
  ])('AC4 permitted global option: %s is not git-exec and denies git-unseen-environment', (cmd) => {
    expect(classifyBashCommand(cmd)).toEqual(UNSEEN);
  });

  it('AC5: git -c alias.x=y commit -m z is git-write, not git-exec', () => {
    expect(classifyBashCommand('git -c alias.x=y commit -m z')).toEqual(GIT_WRITE);
  });

  it('AC10: the canonical hook no longer contains gitHasShellCapableGlobal', () => {
    const src = fs.readFileSync(new URL('../../packages/hooks/read/redirect-read-bash-to-agent.mjs', import.meta.url), 'utf8');
    expect(src).not.toContain('gitHasShellCapableGlobal');
    // AC11 / rule 6 prose: the header comment and the quoteRelaxationApplies JSDoc no longer describe the D2 denylist.
    expect(src).not.toContain('-c / --config-env / --exec-path');
    expect(src).not.toContain('shell-capable global option');
  });

  it.each(["git --attr-source 'a;b' status", 'git --bogus "x(y)" log'])(
    'AC10: %s gets no quote relaxation (metacharacter)',
    (cmd) => {
      expect(classifyBashCommand(cmd)).toEqual(METACHAR);
    },
  );

  it.each(['git --git-dir="a b" log --format="%h (%s)"', 'git -C "my repo" status'])(
    'AC10: %s keeps quote relaxation (then denies git-unseen-environment, not metacharacter)',
    (cmd) => {
      expect(classifyBashCommand(cmd)).toEqual(UNSEEN);
    },
  );

  it('a project testCommand of git cannot admit git-exec', () => {
    expect(classifyBashCommand('git config alias.x y', ['git'])).toEqual(GIT_EXEC);
    expect(classifyBashCommand("git -c 'alias.x=!touch pwned' x", ['git'])).toEqual(GIT_EXEC);
    expect(classifyBashCommand('git --attr-source=HEAD status', ['git'])).toEqual(GIT_EXEC);
    expect(classifyBashCommand('git log --output=x', ['git'])).toEqual(GIT_EXEC);
  });
});

describe('denyReasonFor / denyOptionsFor / nonReadDenyOutput — git-exec text', () => {
  it('AC6: the reason names the shell risk and aliases, and does not blame the allowlist', () => {
    const r = denyReasonFor(GIT_EXEC);
    expect(r).toMatch(/shell/i);
    expect(r).toMatch(/alias/i);
    expect(r).not.toContain('not on the child allowlist');
    for (const kind of ['git-write', 'unknown', 'metacharacter']) {
      expect(r).not.toBe(denyReasonFor({ action: 'deny', kind }));
    }
  });

  it('AC6: the options say the command was not run, name the governed git route, and carry their own numbered-1 line', () => {
    const o = denyOptionsFor(GIT_EXEC);
    expect(Array.isArray(o)).toBe(true);
    for (const s of o) expect(typeof s).toBe('string');
    expect(o[0]).toMatch(/not run/i);
    expect(o[0]).not.toMatch(/no agent can run it/i);
    expect(o.join('\n')).toContain('rks_agent_git');
    const one = (arr) => arr.find((s) => s.startsWith('1. '));
    expect(one(o)).toBeDefined();
    expect(one(o)).not.toBe(one(denyOptionsFor(METACHAR)));
    expect(one(o)).not.toBe(one(denyOptionsFor({ action: 'deny', kind: 'unknown' })));
  });

  it('AC6: nonReadDenyOutput is a plain deny with no routing markers', () => {
    const out = nonReadDenyOutput(GIT_EXEC).hookSpecificOutput;
    expect(out.hookEventName).toBe('PreToolUse');
    expect(out.permissionDecision).toBe('deny');
    expect(out.permissionDecisionReason).toBe(denyReasonFor(GIT_EXEC));
    for (const m of ROUTING_MARKERS) expect(out.additionalContext).not.toContain(m);
  });

  it('AC11: the metacharacter reason and options line 1 describe the global-option allowlist, not the old denylist', () => {
    const r = denyReasonFor(METACHAR);
    const one = denyOptionsFor(METACHAR).find((s) => s.startsWith('1. '));
    expect(one).toBeDefined();
    for (const s of [r, one]) {
      expect(s).not.toContain('--config-env or --exec-path');
      expect(s).toContain('every global option before the subcommand is on the permitted list');
    }
    // Substrings existing tests pin stay in place.
    expect(r).toContain('before its leading verb is considered');
    expect(r).toContain('2>&1');
    expect(r).toMatch(/unquoted/i);
  });
});

describe('main() wiring for git-exec (spawned hook)', () => {
  const HOOK = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'packages', 'hooks', 'read', 'redirect-read-bash-to-agent.mjs');
  const KEYED = { ANTHROPIC_API_KEY: 'test-sentinel-not-a-key' };
  const KEYLESS = { ANTHROPIC_API_KEY: undefined, OPENAI_API_KEY: undefined };
  const dirs = [];
  function freshDir() {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'rks-bash-gitx-'));
    dirs.push(d);
    return d;
  }
  function run(command, root, env) {
    const merged = { ...process.env, CLAUDE_PROJECT_DIR: root, RKS_GUARDRAILS: '', ...env };
    for (const [k, v] of Object.entries(merged)) if (v === undefined) delete merged[k];
    const r = spawnSync('node', [HOOK], {
      input: JSON.stringify({ tool_name: 'Bash', tool_input: { command } }),
      env: merged,
      encoding: 'utf8',
      timeout: 10_000,
    });
    const stdout = r.stdout || '';
    const hso = stdout ? JSON.parse(stdout).hookSpecificOutput : null;
    const text = hso ? `${hso.permissionDecisionReason}\n${hso.additionalContext}` : '';
    return { status: r.status, stdout, hso, text };
  }
  function lastHookRecord(root) {
    const file = path.join(root, '.rks', 'telemetry', `events-${new Date().toISOString().slice(0, 10)}.jsonl`);
    const records = fs.readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
      .filter((e) => e.payload && e.payload.hook === 'redirect-read-bash-to-agent');
    return records[records.length - 1].payload;
  }
  function bumps(root) {
    const file = path.join(root, '.rks', 'telemetry', `events-${new Date().toISOString().slice(0, 10)}.jsonl`);
    return fs.readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((e) => e.type === 'hook.guardrail_bump');
  }
  afterAll(() => {
    for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
  });

  for (const [label, env] of [['keyed', KEYED], ['keyless', KEYLESS]]) {
    it.each(["git -c 'alias.x=!touch pwned' x", 'git config alias.x y'])(
      `AC6 ${label}: %s is denied git-exec with no routing and a single bump`,
      (cmd) => {
        const root = freshDir();
        const r = run(cmd, root, env);
        expect(r.status).toBe(0);
        expect(r.hso.permissionDecision).toBe('deny');
        expect(r.text).toContain('rks_exec');
        for (const m of ['REDIRECT ORDER', 'GOVERNOR ROUTING', 'mcp__rks__rks_agent_research', 'mcp__rks__rks_agent_git']) {
          expect(r.stdout).not.toContain(m);
        }
        const entry = lastHookRecord(root);
        expect(entry.hook).toBe('redirect-read-bash-to-agent');
        expect(entry.kind).toBe('git-exec');
        const b = bumps(root);
        expect(b).toHaveLength(1);
        expect(b[0].payload.blockedTool).toBe('Bash');
        expect(b[0].payload.redirectAgent).toBeNull();
      },
      15_000,
    );
  }

  it('the outage fallthrough does not apply to git-exec', () => {
    const root = freshDir();
    fs.mkdirSync(path.join(root, '.rks', 'telemetry'), { recursive: true });
    fs.writeFileSync(
      path.join(root, '.rks', 'telemetry', 'research-agent-outage.json'),
      JSON.stringify({ timestamp: new Date().toISOString(), category: 'network' }),
    );
    // Positive control: the marker is live, so a read falls through (allowed, no output).
    const read = run('cat notes/x.md', root, KEYED);
    expect(read.status).toBe(0);
    expect(read.stdout).toBe('');
    const r = run("git -c 'alias.x=!touch pwned' x", root, KEYED);
    expect(r.hso.permissionDecision).toBe('deny');
  }, 15_000);
});

describe('real git witnesses for git-exec (isolated temp repo, argv form, no shell)', () => {
  const dirs = [];
  afterAll(() => {
    for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
  });
  // Each repo gets an env built from scratch, never copied from process.env, so an inherited
  // GIT_DIR, GIT_WORK_TREE, GIT_INDEX_FILE, GIT_TEMPLATE_DIR or user/system config cannot apply.
  function isolatedRepo() {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'rks-bash-gitx-real-'));
    dirs.push(base);
    const home = path.join(base, 'home');
    const repo = path.join(base, 'repo');
    fs.mkdirSync(home);
    fs.mkdirSync(repo);
    const globalConfig = path.join(base, 'gitconfig-global');
    fs.writeFileSync(globalConfig, '');
    const env = {
      PATH: process.env.PATH,
      HOME: home,
      XDG_CONFIG_HOME: path.join(home, '.config'),
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: globalConfig,
      GIT_AUTHOR_NAME: 'rks test',
      GIT_AUTHOR_EMAIL: 'rks-test@example.invalid',
      GIT_COMMITTER_NAME: 'rks test',
      GIT_COMMITTER_EMAIL: 'rks-test@example.invalid',
    };
    const git = (args) => spawnSync('git', args, { cwd: repo, env, encoding: 'utf8', timeout: 15_000 });
    expect(git(['init', '-q']).status).toBe(0);
    const top = git(['rev-parse', '--show-toplevel']);
    expect(top.status).toBe(0);
    expect(fs.realpathSync(top.stdout.trim())).toBe(fs.realpathSync(repo));
    return { repo, git };
  }

  it('AC7: -c alias.x=!touch pwned then x runs a shell command, and the classifier denies its string form', () => {
    const { repo, git } = isolatedRepo();
    const r = git(['-c', 'alias.x=!touch pwned', 'x']);
    expect(r.error).toBeUndefined();
    expect(fs.existsSync(path.join(repo, 'pwned'))).toBe(true);
    expect(classifyBashCommand("git -c 'alias.x=!touch pwned' x")).toEqual(GIT_EXEC);
  }, 30_000);

  it('AC7: an alias cannot shadow a builtin (alias.status does not run)', () => {
    const { repo, git } = isolatedRepo();
    const r = git(['-c', 'alias.status=!touch pwned2', 'status']);
    expect(r.status).toBe(0);
    expect(fs.existsSync(path.join(repo, 'pwned2'))).toBe(false);
  }, 30_000);

  it('AC7: log --output can write .git/config, and a later status runs core.fsmonitor', () => {
    const { repo, git } = isolatedRepo();
    fs.writeFileSync(path.join(repo, 'a.txt'), 'a\n');
    expect(git(['add', 'a.txt']).status).toBe(0);
    expect(git(['commit', '-q', '-m', 'init']).status).toBe(0);
    const w = git(['log', '-1', '--format=[core]%n%x09fsmonitor = touch pwned3', '--output=.git/config']);
    expect(w.status).toBe(0);
    // Two status calls are deliberate (ARCH round 2 Item 3): in hook mode git may query core.fsmonitor
    // only once the index carries an fsmonitor token, so the first status may only write that token.
    git(['status']);
    git(['status']);
    // Not skipped or softened: if pwned3 is absent after both calls, the premise is refuted and Build reports it.
    expect(fs.existsSync(path.join(repo, 'pwned3'))).toBe(true);
    expect(classifyBashCommand("git log -1 --format='[core]%n%x09fsmonitor = touch pwned3' --output=.git/config")).toEqual(GIT_EXEC);
  }, 30_000);
});

// backlog.fix.child-bash-testcommand-admits-gh: a testCommand.cmd whose first word is the GitHub
// CLI or a shell assignment adds nothing to the child Bash allowlist, and extraTokens cannot add it.
describe('testCommand refuses gh and shell assignments', () => {
  const HOOK_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'packages', 'hooks', 'read', 'redirect-read-bash-to-agent.mjs');
  const tmps = [];
  afterAll(() => { for (const d of tmps) fs.rmSync(d, { recursive: true, force: true }); });

  function project(config) {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'rks-testcmd-gh-'));
    tmps.push(d);
    fs.mkdirSync(path.join(d, '.rks'), { recursive: true });
    fs.writeFileSync(path.join(d, '.rks', 'project.json'), JSON.stringify(config));
    return d;
  }
  const withCmd = (cmd) => project({ testCommand: { cmd } });
  function run(command, root, toolName = 'Bash') {
    const merged = { ...process.env, CLAUDE_PROJECT_DIR: root, RKS_GUARDRAILS: '' };
    const toolInput = toolName === 'Bash' ? { command } : { issueIdOrKey: 'X-1' };
    const r = spawnSync('node', [HOOK_PATH], {
      input: JSON.stringify({ tool_name: toolName, tool_input: toolInput }),
      env: merged,
      encoding: 'utf8',
      timeout: 10_000,
    });
    const out = r.stdout ? JSON.parse(r.stdout) : null;
    return { status: r.status, stdout: r.stdout || '', stderr: r.stderr || '', hso: out ? out.hookSpecificOutput : null };
  }
  const denied = (r) => !!(r.hso && r.hso.permissionDecision === 'deny');

  it('AC1 a gh-family cmd admits nothing (extraTokens ignored)', () => {
    const cases = [
      ['gh', 'gh'], ['/usr/bin/gh', '/usr/bin/gh'], ['GH', 'GH'], ['gh.exe', 'gh.exe'],
      ['C:\\tools\\gh.exe', 'C:\\tools\\gh.exe'], ['gh pr merge 1', 'gh'],
    ];
    expect(cases.map(([cmd, first]) => [cmd, classifyBashCommand(`${first} pr merge 1`, [first]).action])).toEqual(cases.map(([cmd]) => [cmd, 'deny']));
  });

  it('AC1 with cmd gh, gh commands are denied as unknown', () => {
    const root = withCmd('gh');
    for (const command of ['gh pr view 1', 'gh pr merge 1', 'gh api x']) {
      const r = run(command, root);
      expect(r.status).toBe(0);
      expect(denied(r)).toBe(true);
      expect(classifyBashCommand(command, ['gh'])).toEqual({ action: 'deny', kind: 'unknown' });
    }
  });

  it('AC2 an assignment cmd admits nothing (extraTokens ignored)', () => {
    const cases = [['GH_HOST=x gh pr merge 1', 'GH_HOST=x'], ['FOO= node x', 'FOO='], ['A+=b npm test', 'A+=b']];
    expect(cases.map(([cmd, first]) => [cmd, classifyBashCommand(cmd, [first])])).toEqual(cases.map(([cmd]) => [cmd, { action: 'deny', kind: 'unknown' }]));
  });

  it('AC2 a Bash command starting with the assignment word is denied', () => {
    const cases = [
      ['GH_HOST=x gh pr merge 1', ['GH_HOST=x gh pr merge 1', 'GH_HOST=x node y']],
      ['FOO= node x', ['FOO= node x']],
      ['A+=b npm test', ['A+=b npm test']],
    ];
    for (const [cmd, commands] of cases) {
      const root = withCmd(cmd);
      for (const command of commands) {
        const r = run(command, root);
        expect(r.status).toBe(0);
        expect(denied(r)).toBe(true);
      }
    }
  });

  it('AC3 the denial is the plain unknown text: no ignored-setting line remains', () => {
    const plain = denyReasonFor({ action: 'deny', kind: 'unknown' });
    const gh = run('gh pr merge 1', withCmd('gh'));
    expect(denied(gh)).toBe(true);
    expect(gh.hso.permissionDecisionReason).toBe(plain);
    const asg = run('GH_HOST=x gh pr merge 1', withCmd('GH_HOST=x gh pr merge 1'));
    expect(denied(asg)).toBe(true);
    expect(asg.hso.permissionDecisionReason).toBe(plain);
    expect([gh, asg].filter((r) => r.hso.permissionDecisionReason.includes('was ignored'))).toEqual([]);
    expect(hookModule.ignoredTestCommandLine).toBeUndefined();
  });

  it('AC4 gh or an assignment passed in extraTokens does not allow a command', () => {
    const cases = [
      ['gh', 'gh pr merge 1'], ['/usr/bin/gh', '/usr/bin/gh pr merge 1'], ['gh.exe', 'gh.exe pr merge 1'],
      ['GH_HOST=x', 'GH_HOST=x gh pr merge 1'], ['FOO=', 'FOO= node x'],
    ];
    for (const [token, command] of cases) {
      expect(classifyBashCommand(command, [token])).toEqual({ action: 'deny', kind: 'unknown' });
    }
  });

  it('AC5 ordinary runners add nothing either, ghostrunner included', () => {
    const runners = [['pytest', 'pytest'], ['./run-tests.sh', './run-tests.sh'], ['make test', 'make'], ['ghostrunner', 'ghostrunner']];
    expect(runners.map(([cmd, first]) => [cmd, classifyBashCommand(`${first} x`, [first])])).toEqual(runners.map(([cmd]) => [cmd, { action: 'deny', kind: 'unknown' }]));
    const r = run('make test', withCmd('make test'));
    expect(r.status).toBe(0);
    expect(denied(r)).toBe(true);
    expect(classifyBashCommand('ghostrunner x', ['ghostrunner'])).toEqual({ action: 'deny', kind: 'unknown' });
  });

  it('AC7 a non-Bash tool call exits 0 with no output', () => {
    const r = run('', withCmd('gh'), 'mcp__atlassian__getJiraIssue');
    expect(r.status).toBe(0);
    expect(r.stdout).toBe('');
  });
});

// @see backlog.fix.child-bash-git-history-remote-verbs-ungoverned
const GIT_HISTORY = { action: 'deny', kind: 'git-history' };

describe('classifyBashCommand — git-history', () => {
  const ALWAYS = ['push', 'pull', 'fetch', 'merge', 'rebase', 'reset', 'revert', 'cherry-pick', 'commit-tree'];

  it.each([
    ...ALWAYS.map((v) => `git ${v}`),
    'git push origin main', 'git reset --hard HEAD~1', 'git rebase main', 'git cherry-pick -x abc', 'git commit-tree abc',
    'git -C /tmp/repo push', 'git --git-dir=.git merge x', 'git --no-pager fetch',
    "git merge 'feature/x'", 'git push origin "main"',
  ])('always-denied subcommands deny git-history bare, with arguments, behind permitted globals and with quoted arguments: %s', (cmd) => {
    expect(classifyBashCommand(cmd)).toEqual(GIT_HISTORY);
  });

  it.each([
    'git branch -D x', 'git branch newname', 'git tag v1', 'git tag -d v1', 'git remote add o u',
    'git remote set-url origin u', 'git stash', 'git stash drop', 'git reflog expire --all',
    'git worktree add ../w', 'git symbolic-ref HEAD refs/heads/x',
  ])('dual-mode write forms deny git-history: %s', (cmd) => {
    expect(classifyBashCommand(cmd)).toEqual(GIT_HISTORY);
  });

  it.each([
    'git branch', "git branch --list 'fe*'", 'git branch -a', 'git branch --show-current', 'git tag -l',
    'git remote -v', 'git remote get-url origin', 'git symbolic-ref --short HEAD',
  ])('read forms that print no commit metadata are not git-history and deny git-unseen-environment: %s', (cmd) => {
    expect(classifyBashCommand(cmd)).toEqual(UNSEEN);
  });

  it.each(['git reflog', 'git stash list', 'git worktree list', 'git branch -v'])(
    'read forms that print commit metadata are not git-history and deny git-unseen-environment: %s',
    (cmd) => {
      expect(classifyBashCommand(cmd)).toEqual(UNSEEN);
    },
  );

  it.each([
    'git branch --contains HEAD', 'git branch --bogus', 'git remote show origin', 'git stash bogus',
    'git worktree prune', 'git symbolic-ref -d HEAD',
  ])('unenumerated dual-mode forms fail closed to git-history: %s', (cmd) => {
    expect(classifyBashCommand(cmd)).toEqual(GIT_HISTORY);
  });

  it.each([
    'git checkout -b x', 'git checkout -B x', 'git checkout -bx', 'git checkout --orphan x',
    'git switch -c x', 'git switch -C x', 'git switch --create x', 'git switch --orphan x',
  ])('ref-creating checkout and switch forms deny git-history while plain forms keep their classification: %s denies', (cmd) => {
    expect(classifyBashCommand(cmd)).toEqual(GIT_HISTORY);
  });

  it.each(['git checkout -- src/app.ts', 'git checkout main -- src/app.ts'])(
    'ref-creating checkout and switch forms deny git-history while plain forms keep their classification: %s is not git-history and denies git-unseen-environment',
    (cmd) => {
      expect(classifyBashCommand(cmd)).toEqual(UNSEEN);
    },
  );

  it.each(['git push origin main', 'git merge x', 'git reset --hard HEAD~1', 'git branch -D x'])(
    'project testCommand widening cannot admit a git-history command: %s',
    (cmd) => {
      expect(classifyBashCommand(cmd, ['git'])).toEqual(GIT_HISTORY);
    },
  );

  it('git-write, git-exec and protected-config keep precedence over git-history', () => {
    expect(classifyBashCommand('git commit -m x')).toEqual({ action: 'deny', kind: 'git-write' });
    for (const cmd of [
      'git -c a=b push', 'git push --receive-pack=x origin', 'git rebase -x ls main', 'git fetch --upload-pack=ls origin',
    ]) {
      expect(classifyBashCommand(cmd)).toEqual({ action: 'deny', kind: 'git-exec' });
    }
    expect(classifyBashCommand('git checkout -b x -- .rks/project.json')).toMatchObject({ action: 'deny', kind: 'protected-config' });
  });
});

describe('denyReasonFor — git-history text', () => {
  it('names /ship, /ops, /release, rks_agent_git and the user terminal and never says no agent can run it', () => {
    const text = denyReasonFor({ action: 'deny', kind: 'git-history' });
    for (const s of ['/ship', '/ops', '/release', 'rks_agent_git', 'terminal']) expect(text).toContain(s);
    expect(text).not.toMatch(/no agent can run it/i);
  });
});

// @see backlog.fix.child-bash-checkout-switch-track-guess-ref-creation
describe('classifyBashCommand — checkout/switch ref creation', () => {
  it('AC1 checkout --track, --track=<mode>, -t and a -t cluster deny git-history', () => {
    for (const cmd of ['git checkout --track origin/x', 'git checkout --track=direct origin/x', 'git checkout -t origin/x', 'git checkout -qt origin/x']) {
      expect(classifyBashCommand(cmd), cmd).toEqual(GIT_HISTORY);
    }
  });

  it('AC2 switch --track and -t, and checkout or switch --guess, deny git-history', () => {
    for (const cmd of ['git switch --track origin/x', 'git switch -t origin/x', 'git switch --guess x', 'git checkout --guess x']) {
      expect(classifyBashCommand(cmd), cmd).toEqual(GIT_HISTORY);
    }
  });

  it('AC3 a bare branch or commit target outside pathspec mode denies git-history', () => {
    for (const cmd of ['git checkout x', 'git switch x', 'git checkout main', 'git switch main', 'git checkout x --', 'git checkout origin/x', 'git checkout src/app.ts']) {
      expect(classifyBashCommand(cmd), cmd).toEqual(GIT_HISTORY);
    }
  });

  it('AC4 pathspec, no-target, previous-branch, --no-guess and --detach forms are not git-history and deny git-unseen-environment', () => {
    const cmds = [
      'git checkout -- src/app.ts', 'git checkout main -- src/app.ts', 'git checkout', 'git switch', 'git checkout -',
      'git checkout --no-guess main', 'git switch --no-guess main', 'git switch --detach main', 'git switch -d main',
      'git checkout --detach main', 'git checkout --no-track --no-guess main',
    ];
    expect(cmds.map((cmd) => [cmd, classifyBashCommand(cmd)])).toEqual(cmds.map((cmd) => [cmd, UNSEEN]));
  });

  it('AC5 the git-history deny text names --track/-t, --guess, a bare branch name and the governed routes, with no direct-run form', () => {
    const text = denyReasonFor({ action: 'deny', kind: 'git-history' });
    const named = ['--track', '-t', '--guess', 'bare branch name', 'rks_checkout', '/ship', '/ops', '/release', 'rks_agent_git', 'terminal'];
    expect(named.filter((s) => !text.includes(s))).toEqual([]);
    expect(['run it directly', 'put -- before the path', 'use git restore'].filter((s) => text.includes(s))).toEqual([]);
  });

  it('AC6 predecessor ref-creating denials and protected-config precedence are unchanged', () => {
    for (const cmd of [
      'git checkout -b x', 'git checkout -B x', 'git checkout -bx', 'git checkout --orphan x',
      'git switch -c x', 'git switch -C x', 'git switch --create x', 'git switch --orphan x',
    ]) {
      expect(classifyBashCommand(cmd), cmd).toEqual(GIT_HISTORY);
    }
    for (const cmd of ['git checkout -b x -- .rks/project.json', 'git checkout HEAD -- .rks/project.json']) {
      expect(classifyBashCommand(cmd), cmd).toMatchObject({ action: 'deny', kind: 'protected-config' });
    }
  });

  it('AC7 templates/base/CLAUDE.md Bash in this project names the ref-creating checkout/switch forms and the /ops route, with no direct-run form', () => {
    const md = fs.readFileSync(new URL('../../templates/base/CLAUDE.md', import.meta.url), 'utf8');
    const start = md.indexOf('## Bash in this project');
    expect(start).toBeGreaterThan(-1);
    const rest = md.slice(start + 1);
    const end = rest.indexOf('\n## ');
    const section = end === -1 ? rest : rest.slice(0, end);
    const named = ['`--track`/`-t`', '`--guess`', 'bare branch name', '`/ops`', '`rks_checkout`'];
    expect(named.filter((s) => !section.includes(s))).toEqual([]);
    expect(['run it directly', 'may also be run directly', 'To restore a file directly'].filter((s) => section.includes(s))).toEqual([]);
  });
});

describe('main() wiring for git-history (spawned hook)', () => {
  const HOOK = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'packages', 'hooks', 'read', 'redirect-read-bash-to-agent.mjs');
  const KEYED = { ANTHROPIC_API_KEY: 'test-sentinel-not-a-key' };
  const KEYLESS = { ANTHROPIC_API_KEY: undefined, OPENAI_API_KEY: undefined };
  const dirs = [];
  function freshDir() {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'rks-bash-gith-'));
    dirs.push(d);
    return d;
  }
  function run(command, root, env) {
    const merged = { ...process.env, CLAUDE_PROJECT_DIR: root, RKS_GUARDRAILS: '', ...env };
    for (const [k, v] of Object.entries(merged)) if (v === undefined) delete merged[k];
    const r = spawnSync('node', [HOOK], {
      input: JSON.stringify({ tool_name: 'Bash', tool_input: { command } }),
      env: merged,
      encoding: 'utf8',
      timeout: 10_000,
    });
    const stdout = r.stdout || '';
    const hso = stdout ? JSON.parse(stdout).hookSpecificOutput : null;
    const text = hso ? `${hso.permissionDecisionReason}\n${hso.additionalContext}` : '';
    return { status: r.status, stdout, hso, text };
  }
  afterAll(() => {
    for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
  });

  it('keyed git push origin main is denied with a REDIRECT ORDER to mcp__rks__rks_agent_git', () => {
    const r = run('git push origin main', freshDir(), KEYED);
    expect(r.status).toBe(0);
    expect(r.hso.permissionDecision).toBe('deny');
    expect(r.text).toContain('REDIRECT ORDER');
    expect(r.text).toContain('mcp__rks__rks_agent_git');
    expect(r.text).not.toMatch(/no agent can run it/i);
  }, 15_000);

  it('keyless git push origin main is denied with no REDIRECT ORDER and a run-it-in-your-terminal instruction', () => {
    const r = run('git push origin main', freshDir(), KEYLESS);
    expect(r.hso.permissionDecision).toBe('deny');
    expect(r.text).not.toContain('REDIRECT ORDER');
    expect(r.text).toMatch(/run this git command in their own terminal/);
  }, 15_000);

  it('git-history denial telemetry records kind git-history', () => {
    const root = freshDir();
    run('git push origin main', root, KEYED);
    const file = path.join(root, '.rks', 'telemetry', `events-${new Date().toISOString().slice(0, 10)}.jsonl`);
    const records = fs.readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
      .filter((e) => e.payload && e.payload.hook === 'redirect-read-bash-to-agent');
    expect(records[records.length - 1].payload.kind).toBe('git-history');
  }, 15_000);
});

describe('templates/base/CLAUDE.md git-history docs', () => {
  it('Bash in this project states history, ref and remote git subcommands are denied and names the governed routes', () => {
    const md = fs.readFileSync(new URL('../../templates/base/CLAUDE.md', import.meta.url), 'utf8');
    const start = md.indexOf('## Bash in this project');
    expect(start).toBeGreaterThan(-1);
    const rest = md.slice(start + 1);
    const section = rest.slice(0, rest.indexOf('\n## ') === -1 ? undefined : rest.indexOf('\n## '));
    const runsDirectly = section.split('\n').find((l) => l.includes('runs directly')) || '';
    for (const v of ['push', 'merge', 'reset', 'rebase', 'pull']) expect(runsDirectly).not.toContain(`\`${v}\``);
    expect(runsDirectly).not.toContain('`checkout`');
    // branch and tag may be named only as qualified read forms.
    if (/`branch`|`tag`/.test(runsDirectly)) expect(runsDirectly).toMatch(/read forms of/);
    expect(section).toMatch(/change history, refs or remotes are denied/);
    for (const s of ['/ship', '/ops', '/release', 'rks_agent_git']) expect(section).toContain(s);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// backlog.fix.child-bash-git-unseen-environment-fail-closed (folds in
// backlog.fix.child-bash-build-tools-fail-closed). Claude Code runs the CLAUDE_ENV_FILE contents before
// each Bash command and the hook is not given that file, so nothing is admitted by its first word:
// every git command no earlier check denies is git-unseen-environment, and build, test and
// package-manager commands (and any project testCommand) are unknown.
// ─────────────────────────────────────────────────────────────────────────────
const M2_HOOK = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'packages', 'hooks', 'read', 'redirect-read-bash-to-agent.mjs');
// The keyed sentinel is bound to its own name first, so no credential key in this file is followed
// by a quoted literal value (the ship reviewer's secret pattern). Any non-empty value is a credential
// to the hook; an undefined key is deleted from the child env by m2Run, which clears an inherited one.
const M2_SENTINEL = 'test-sentinel-not-a-key';
const M2_KEYED = { ANTHROPIC_API_KEY: M2_SENTINEL, OPENAI_API_KEY: undefined };
const M2_KEYLESS = { ANTHROPIC_API_KEY: undefined, OPENAI_API_KEY: undefined };
const M2_DIRECT_RUN = [/run (it|them) directly/i, /git itself runs directly/, /Rewrite the git command/, /narrow the pathspec/, /put -- before the path/, /use git restore/];
const m2Dirs = [];
afterAll(() => { for (const d of m2Dirs) fs.rmSync(d, { recursive: true, force: true }); });
// config undefined: no .rks/project.json; anything else is written as JSON.
function m2Project(config) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'rks-bash-m2-'));
  m2Dirs.push(d);
  if (config !== undefined) {
    fs.mkdirSync(path.join(d, '.rks'), { recursive: true });
    fs.writeFileSync(path.join(d, '.rks', 'project.json'), JSON.stringify(config));
  }
  return d;
}
function m2Run(command, root, env = M2_KEYED) {
  const merged = { ...process.env, CLAUDE_PROJECT_DIR: root, RKS_GUARDRAILS: '', ...env };
  for (const [k, v] of Object.entries(merged)) if (v === undefined) delete merged[k];
  const r = spawnSync('node', [M2_HOOK], {
    input: JSON.stringify({ tool_name: 'Bash', tool_input: { command } }),
    env: merged,
    encoding: 'utf8',
    timeout: 10_000,
  });
  const stdout = r.stdout || '';
  const hso = stdout ? JSON.parse(stdout).hookSpecificOutput : null;
  const text = hso ? [hso.permissionDecisionReason, hso.additionalContext].join('\n') : '';
  return { status: r.status, stdout, hso, text };
}
function m2Events(root) {
  const file = path.join(root, '.rks', 'telemetry', `events-${new Date().toISOString().slice(0, 10)}.jsonl`);
  return fs.readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
}
function m2LastKind(root) {
  const records = m2Events(root).filter((e) => e.payload && e.payload.hook === 'redirect-read-bash-to-agent');
  return records[records.length - 1].payload.kind;
}
function m2BumpCount(root) {
  return m2Events(root).filter((e) => e.type === 'hook.guardrail_bump').length;
}
function m2Outage(root) {
  fs.mkdirSync(path.join(root, '.rks', 'telemetry'), { recursive: true });
  fs.writeFileSync(path.join(root, '.rks', 'telemetry', 'research-agent-outage.json'), JSON.stringify({ timestamp: new Date().toISOString(), category: 'network' }));
}
const m2Denied = (r) => r.status === 0 && !!r.hso && r.hso.permissionDecision === 'deny';
const m2Classify = (cmds, extra) => cmds.map((c) => [c, classifyBashCommand(c, extra)]);

describe('classifyBashCommand — git-unseen-environment', () => {
  it('AC1 each listed direct git command denies git-unseen-environment', () => {
    const cmds = [
      'git status', 'git diff', 'git log --oneline -5', 'git show HEAD', 'git blame README.md', 'git branch',
      'git branch --show-current', 'git rev-parse --abbrev-ref HEAD', 'git -C /tmp/repo status', 'git --no-pager log',
      'git ls-files', 'git switch --no-guess main', 'git checkout -- src/app.ts', 'git restore src', 'git stash list', 'git version',
    ];
    expect(m2Classify(cmds)).toEqual(cmds.map((c) => [c, UNSEEN]));
  });

  it('superseded content-read forms deny git-unseen-environment', () => {
    const cmds = [
      'git cat-file -p HEAD:src/app.ts', 'git reflog', 'git ls-tree HEAD', 'git -C sub show HEAD:x', 'git --git-dir=x log',
      'git range-diff a b c', 'git format-patch --stdout -1', 'git shortlog', 'git stash show -p', 'git worktree list',
      'git branch -v', 'git status -v', 'git checkout -p', 'git rev-parse HEAD', 'git log -p', 'git log --grep commit',
      'git diff HEAD~1 -- src/app.ts', 'git show HEAD:src/app.ts', 'git',
    ];
    expect(m2Classify(cmds)).toEqual(cmds.map((c) => [c, UNSEEN]));
  });

  it('quoted and split git words deny git-unseen-environment', () => {
    const cmds = ['"git" status', "g''it log", 'git log --format="%h (%s)"', 'git log --grep="a\\|b"', 'git -C "my repo" status'];
    expect(m2Classify(cmds)).toEqual(cmds.map((c) => [c, UNSEEN]));
  });

  it('a path, .exe or case variant of git denies git-unseen-environment', () => {
    const cmds = ['/usr/bin/git status', '/usr/local/bin/git log', './git status', 'bin/git.exe status', 'GIT status', 'Git.exe log', '/usr/bin/GIT status'];
    expect(m2Classify(cmds)).toEqual(cmds.map((c) => [c, UNSEEN]));
  });

  it('wrapped git invocations are denied', () => {
    const cmds = ['env git show', 'command git log', 'exec git status', 'nohup git log', 'time git log', 'sudo git log', 'xargs git log', '\\git status'];
    expect(cmds.map((c) => [c, classifyBashCommand(c).action])).toEqual(cmds.map((c) => [c, 'deny']));
  });

  it('AC2 commands already denied keep their kind', () => {
    const cases = [
      ['git commit -m x', 'git-write'], ['git -c k=v show', 'git-exec'], ['git -c core.pager=less log', 'git-exec'],
      ['git config core.pager x', 'git-exec'], ['git apply x.patch', 'protected-config'],
      ['git checkout -- .rks/project.json', 'protected-config'], ['git push', 'git-history'], ['git switch main', 'git-history'],
      ['GIT_PAGER=x git log', 'unknown'], ['git log | head', 'metacharacter'],
    ];
    const seen = cases.map(([c]) => { const r = classifyBashCommand(c); return [c, r.action, r.kind]; });
    expect(seen).toEqual(cases.map(([c, kind]) => [c, 'deny', kind]));
  });

  it('AC3 ALLOWLIST is empty and frozen: neither git nor any build tool remains', () => {
    const tools = ['git', 'node', 'npm', 'npx', 'pnpm', 'yarn', 'tsc', 'vitest', 'eslint', 'prettier'];
    expect(tools.filter((t) => ALLOWLIST.has(t))).toEqual([]);
    expect(ALLOWLIST.size).toBe(0);
    expect([...ALLOWLIST]).toEqual([]);
    expect(Object.isFrozen(ALLOWLIST)).toBe(true);
  });

  it('AC4 extraTokens naming git never admits a git command', () => {
    const cases = [['/usr/bin/git status', ['/usr/bin/git']], ['git status', ['git']], ['git.exe log', ['git.exe']]];
    expect(cases.map(([c, extra]) => [c, classifyBashCommand(c, extra)])).toEqual(cases.map(([c]) => [c, UNSEEN]));
  });

  it('Loader removed: the testCommand loader is gone from the module and from the hook source', () => {
    const gone = ['loadProjectAllowConfig', 'loadProjectAllowTokens', 'ignoredTestCommandLine'];
    expect(gone.filter((name) => hookModule[name] !== undefined)).toEqual([]);
    const src = fs.readFileSync(M2_HOOK, 'utf8');
    const banned = ['loadProjectAllowConfig', 'effectiveAllowlist', 'ignoredTestCommandLine', 'IGNORED_WHY', 'readProjectTestCommand', 'was ignored ('];
    expect(banned.filter((s) => src.includes(s))).toEqual([]);
  });
});

describe('main() wiring for git-unseen-environment (spawned hook)', () => {
  it('keyed: a direct git command is denied with telemetry kind git-unseen-environment and one bump', () => {
    const cmds = ['git status', 'git show HEAD', 'git -C sub log', 'git branch --show-current', 'git rev-parse --abbrev-ref HEAD'];
    const seen = cmds.map((c) => {
      const root = m2Project(undefined);
      const r = m2Run(c, root, M2_KEYED);
      return [c, m2Denied(r), m2LastKind(root), m2BumpCount(root)];
    });
    expect(seen).toEqual(cmds.map((c) => [c, true, 'git-unseen-environment', 1]));
  }, 60_000);

  it('keyless: a direct git command is denied and points to the terminal', () => {
    const root = m2Project(undefined);
    const r = m2Run('git status', root, M2_KEYLESS);
    expect(m2Denied(r)).toBe(true);
    expect(m2LastKind(root)).toBe('git-unseen-environment');
    expect(r.text).toContain('terminal');
    expect(r.text).not.toMatch(/run (it|them) directly/i);
  }, 15_000);

  it('a project testCommand of git does not admit git status', () => {
    const a = m2Run('git status', m2Project({ testCommand: { cmd: 'git' } }));
    const b = m2Run('/usr/bin/git status', m2Project({ testCommand: { cmd: '/usr/bin/git' } }));
    expect([m2Denied(a), m2Denied(b)]).toEqual([true, true]);
  }, 30_000);

  it('the outage fallthrough does not apply to git-unseen-environment', () => {
    const root = m2Project(undefined);
    m2Outage(root);
    // Positive control: the breadcrumb is live, so a read falls through (allowed, no output).
    const read = m2Run('cat notes/x.md', root);
    expect([read.status, read.stdout]).toEqual([0, '']);
    expect([m2Denied(m2Run('git show HEAD', root)), m2Denied(m2Run('git log', root))]).toEqual([true, true]);
  }, 30_000);

  it('keyed: the git-unseen-environment deny never says no agent can run it', () => {
    const r = m2Run('git status', m2Project(undefined), M2_KEYED);
    expect(m2Denied(r)).toBe(true);
    expect(['rks_git_state', 'rks_agent_git'].filter((s) => !r.stdout.includes(s))).toEqual([]);
    expect(r.stdout).not.toMatch(/no agent can run it/i);
  }, 15_000);
});

describe('deny text for git-unseen-environment', () => {
  it('AC5 the reason names CLAUDE_ENV_FILE and the governed routes', () => {
    const r = denyReasonFor(UNSEEN);
    const names = ['CLAUDE_ENV_FILE', 'rks_git_state', 'Research Agent', '/ship', '/ops', 'rks_checkout', 'rks_agent_git', 'terminal'];
    expect(names.filter((s) => !r.includes(s))).toEqual([]);
    expect(r).not.toContain('not on the child allowlist');
    const others = ['read', 'git-write', 'git-history', 'git-exec', 'metacharacter', 'unknown'].map((kind) => denyReasonFor({ action: 'deny', kind }));
    others.push(denyReasonFor({ action: 'deny', kind: 'protected-config', paths: ['.rks/project.json'] }));
    expect(others.filter((t) => t === r)).toEqual([]);
  });

  it('AC5 no deny reason, option text, keyless output or hook source line advises running git directly', () => {
    const results = [
      { action: 'redirect', kind: 'read' }, GIT_WRITE, GIT_HISTORY, GIT_EXEC, UNSEEN, METACHAR, UNKNOWN_DENY,
      { action: 'deny', kind: 'protected-config', paths: ['.rks/project.json'], gitOp: 'checkout' },
      { action: 'deny', kind: 'protected-config', paths: ['.rks/project.json'], gitOp: 'restore' },
      { action: 'deny', kind: 'protected-config', paths: [], gitOp: 'apply' },
      { action: 'deny', kind: 'protected-config', paths: [], libUnavailable: true },
    ];
    const fields = (out) => [out.hookSpecificOutput.permissionDecisionReason, out.hookSpecificOutput.additionalContext];
    const texts = results.flatMap((r) => [
      denyReasonFor(r), ...denyOptionsFor(r), ...fields(nonReadDenyOutput(r)), ...fields(gitWriteKeylessDenyOutput(r)),
      ...fields(gitHistoryKeylessDenyOutput(r)), ...fields(gitUnseenEnvironmentKeylessDenyOutput(r)),
    ]);
    expect(texts.filter((t) => M2_DIRECT_RUN.some((p) => p.test(t)))).toEqual([]);
    const lines = fs.readFileSync(M2_HOOK, 'utf8').split('\n');
    expect(lines.filter((l) => M2_DIRECT_RUN.some((p) => p.test(l)))).toEqual([]);
  });
});

describe('git-unseen-environment docs', () => {
  it('AC6 root CLAUDE.md no longer says the child hook admits git directly', () => {
    const md = fs.readFileSync(new URL('../../CLAUDE.md', import.meta.url), 'utf8');
    const lines = md.split('\n').filter((l) => l.includes('redirect-read-bash-to-agent.mjs'));
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.filter((l) => l.includes('deliberately admits') || l.includes('and other global options for allowlisted subcommands'))).toEqual([]);
    expect(lines.some((l) => /git does not run directly/i.test(l))).toBe(true);
  });
});

describe('classifyBashCommand — build tools fail closed', () => {
  it('AC8 each build, test and package-manager command denies unknown', () => {
    const cmds = [
      'npm test', 'npm install', 'npm run build', 'npm exec x', 'npx vitest run', 'npx tsc --noEmit', 'node scripts/x.mjs',
      'node --version', 'pnpm test', 'pnpm dlx x', 'yarn test', 'yarn dlx x', 'tsc', 'tsc -p .', 'vitest run', 'eslint .',
      'prettier --check .', '"npm" test', "n''px x", '/usr/bin/node x.mjs', './node_modules/.bin/vitest run',
    ];
    expect(m2Classify(cmds)).toEqual(cmds.map((c) => [c, UNKNOWN_DENY]));
  });

  it('shell-string launchers deny unknown with and without extraTokens', () => {
    const cmds = ["npx -c 'git log'", "npm exec -c 'git status'", 'npx -c "git log"', 'npm exec -- git log', 'pnpm exec git log', 'yarn exec git log'];
    const extra = ['npx', 'npm', 'pnpm', 'yarn'];
    expect([...m2Classify(cmds), ...m2Classify(cmds, extra)]).toEqual([...cmds, ...cmds].map((c) => [c, UNKNOWN_DENY]));
  });

  it('extraTokens never admit a command', () => {
    const cases = [
      ['make test', ['make']], ['/usr/bin/git status', ['/usr/bin/git']], ['/usr/bin/node x.mjs', ['/usr/bin/node']],
      ['./node_modules/.bin/vitest run', ['./node_modules/.bin/vitest']], ['npx vitest run', ['npx']], ['pytest -q', ['pytest']],
      ['ghostrunner x', ['ghostrunner']],
    ];
    expect(cases.map(([c, extra]) => [c, classifyBashCommand(c, extra).action])).toEqual(cases.map(([c]) => [c, 'deny']));
  });

  it('gh and shell assignments passed as extraTokens deny unknown', () => {
    const cases = [
      ['gh pr view 1', ['gh']], ['gh pr merge 1', ['gh']], ['/usr/bin/gh pr merge 1', ['/usr/bin/gh']], ['gh.exe pr merge 1', ['gh.exe']],
      ['GH_HOST=x gh pr merge 1', ['GH_HOST=x']], ['FOO= node x', ['FOO=']],
    ];
    expect(cases.map(([c, extra]) => [c, classifyBashCommand(c, extra)])).toEqual(cases.map(([c]) => [c, UNKNOWN_DENY]));
  });

  it('wrapper words passed as extraTokens never admit', () => {
    const cases = ['command', 'exec', 'nice'].flatMap((w) => [[`${w} git log`, w], [`${w} npm test`, w], [`${w} --version`, w]]);
    expect(cases.map(([c, w]) => [c, classifyBashCommand(c, [w]).action])).toEqual(cases.map(([c]) => [c, 'deny']));
  });

  it('AC12 classification of reads, protected config, metacharacters and git is unchanged', () => {
    const cases = [
      ['cat x', 'redirect', 'read'], ['cp a b', 'deny', 'unknown'], ['node -p 1 .rks/project.json', 'deny', 'protected-config'],
      ['npx prettier --write .rks/rag/config.json', 'deny', 'protected-config'], ['npm test | head', 'deny', 'metacharacter'],
      ['npx -y pkg "a;b"', 'deny', 'metacharacter'], ['git commit -m x', 'deny', 'git-write'], ['git push', 'deny', 'git-history'],
      ['git -c core.pager=less log', 'deny', 'git-exec'], ['git status', 'deny', 'git-unseen-environment'],
    ];
    const seen = cases.map(([c]) => { const r = classifyBashCommand(c); return [c, r.action, r.kind]; });
    expect(seen).toEqual(cases);
  });
});

describe('deny text for build tools (unknown)', () => {
  it('AC11 the unknown reason and options name rks_exec, testFiles, run_command and the terminal', () => {
    const reason = denyReasonFor(UNKNOWN_DENY);
    const options = denyOptionsFor(UNKNOWN_DENY).join('\n');
    const names = ['rks_exec', 'testFiles', 'run_command', 'terminal'];
    expect([reason, options].map((t) => names.filter((s) => !t.includes(s)))).toEqual([[], []]);
    expect(reason).toMatch(/do not run directly/i);
  });

  it('AC11 neither unknown text says a command runs directly or prints an empty list', () => {
    const texts = [denyReasonFor(UNKNOWN_DENY), denyOptionsFor(UNKNOWN_DENY).join('\n')];
    const stale = ['Allowlisted build/run commands', 'These run directly', 'Use an allowlisted command', 'not on the child allowlist'];
    expect(texts.map((t) => stale.filter((s) => t.includes(s)))).toEqual([[], []]);
    expect(texts.filter((t) => /(?<!not )\bruns? directly/i.test(t))).toEqual([]);
    const empty = [denyReasonFor(UNKNOWN_DENY, new Set()), denyOptionsFor(UNKNOWN_DENY, new Set()).join('\n')];
    expect(empty.filter((t) => t.includes('()') || /directly:\s*\.?$/m.test(t))).toEqual([]);
  });
});

describe('main() wiring for build tools (spawned hook)', () => {
  it('AC10 a declared testCommand of make or npx is denied as unknown with no routing, even under an outage', () => {
    const cases = [['make test', { cmd: 'make', args: ['test'] }], ['npx vitest run', { cmd: 'npx', args: ['vitest', 'run'] }]];
    const markers = ['REDIRECT ORDER', 'GOVERNOR ROUTING', 'mcp__rks__rks_agent_research'];
    const seen = cases.map(([c, testCommand]) => {
      const root = m2Project({ testCommand });
      const r = m2Run(c, root, M2_KEYED);
      return [c, m2Denied(r), markers.filter((m) => r.stdout.includes(m)), m2LastKind(root)];
    });
    expect(seen).toEqual(cases.map(([c]) => [c, true, [], 'unknown']));
    const outageRoot = m2Project({ testCommand: { cmd: 'make', args: ['test'] } });
    m2Outage(outageRoot);
    // Positive control: the breadcrumb is live, so a read falls through (allowed, no output).
    const read = m2Run('cat notes/x.md', outageRoot);
    expect([read.status, read.stdout]).toEqual([0, '']);
    expect([m2Denied(m2Run('make test', outageRoot)), m2Denied(m2Run('npx vitest run', outageRoot))]).toEqual([true, true]);
  }, 60_000);

  it('a gh or assignment testCommand admits nothing', () => {
    const gh = m2Project({ testCommand: { cmd: 'gh' } });
    const asg = m2Project({ testCommand: { cmd: 'GH_HOST=x gh pr merge 1' } });
    const runs = [[gh, 'gh pr view 1'], [gh, 'gh pr merge 1'], [asg, 'GH_HOST=x gh pr merge 1'], [asg, 'GH_HOST=x node y']];
    expect(runs.map(([root, c]) => [c, m2Denied(m2Run(c, root))])).toEqual(runs.map(([, c]) => [c, true]));
  }, 60_000);

  it('a wrapper-word testCommand admits nothing', () => {
    const runs = ['command', 'exec', 'nice'].flatMap((w) => {
      const root = m2Project({ testCommand: { cmd: w } });
      return [`${w} git log`, `${w} git status`, `${w} npm test`].map((c) => [root, c]);
    });
    expect(runs.map(([root, c]) => [c, m2Denied(m2Run(c, root))])).toEqual(runs.map(([, c]) => [c, true]));
  }, 90_000);

  it('shell-string launchers are denied with and without a project config', () => {
    const roots = [m2Project({ testCommand: { cmd: 'npx', args: ['vitest', 'run'] } }), m2Project(undefined)];
    const runs = roots.flatMap((root) => ["npx -c 'git log'", "npm exec -c 'git status'"].map((c) => [root, c]));
    expect(runs.map(([root, c]) => [c, m2Denied(m2Run(c, root))])).toEqual(runs.map(([, c]) => [c, true]));
  }, 60_000);

  it('former testCommand admissions are denied and never say was ignored', () => {
    const a = m2Run('pytest -q --no-cov --color=no tests/', m2Project({ testCommand: { cmd: 'pytest', args: ['-q'] } }));
    const b = m2Run('venv/bin/pytest -q tests/', m2Project({ testCommand: { cmd: 'venv/bin/pytest' } }));
    expect([m2Denied(a), m2Denied(b)]).toEqual([true, true]);
    expect([a, b].filter((r) => r.text.includes('was ignored'))).toEqual([]);
  }, 30_000);

  it('AC11 spawned: the npm test denial names rks_exec and testFiles', () => {
    const r = m2Run('npm test', m2Project({ testCommand: { cmd: 'npm', args: ['test'] } }));
    expect(m2Denied(r)).toBe(true);
    const fields = [r.hso.permissionDecisionReason, r.hso.additionalContext];
    expect(fields.map((t) => ['rks_exec', 'testFiles'].filter((s) => !t.includes(s)))).toEqual([[], []]);
    expect(fields.filter((t) => t.includes('These run directly') || t.includes('was ignored'))).toEqual([]);
  }, 15_000);
});

describe('hook copies stay byte-identical to canonical', () => {
  const canonical = new URL('../../packages/hooks/read/redirect-read-bash-to-agent.mjs', import.meta.url);
  const template = new URL('../../templates/generic/.routekit/hooks/read/redirect-read-bash-to-agent.mjs', import.meta.url);
  const deployed = new URL('../../.routekit/hooks/read/redirect-read-bash-to-agent.mjs', import.meta.url);

  it('the template copy matches canonical', () => {
    expect(fs.readFileSync(template).equals(fs.readFileSync(canonical))).toBe(true);
  });

  it.skipIf(!fs.existsSync(deployed))(
    'the deployed copy matches canonical (skipped while the read tier is relocated to .routekit/hooks.bak during guardrails-off)',
    () => {
      expect(fs.readFileSync(deployed).equals(fs.readFileSync(canonical))).toBe(true);
    },
  );
});
