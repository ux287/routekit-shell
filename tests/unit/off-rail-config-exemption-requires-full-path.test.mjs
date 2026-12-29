// backlog.fix.off-rail-config-exemption-requires-full-path: an allowedFiles entry exempts a protected
// config path from block-git-during-off-rail only when the command writes its full path in exact case.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { canonicalHookPath } from '../helpers/hook-path.mjs';
import { isOffRailSession, deployedEqualsCommitted } from '../helpers/off-rail-deployed-hooks.mjs';

const HOOK = canonicalHookPath('system/block-git-during-off-rail.mjs');
const COPIES = [
  'packages/hooks/system/block-git-during-off-rail.mjs',
  '.routekit/hooks/system/block-git-during-off-rail.mjs',
  'templates/generic/.routekit/hooks/system/block-git-during-off-rail.mjs',
];
const SCOPE = { writeMode: 'scoped', allowedFiles: ['.rks/project.json'] };
const FULL_PATH_RULE = /only when the command writes its full path/;
const NAMES_PROTECTED = /this command names protected rks file/;
const ENTERED_PROTECTED = /inside \.rks or \.routekit/;

let root;

function makeOffRailRoot() {
  const r = fs.mkdtempSync(path.join(os.tmpdir(), 'rks-fullpath-'));
  fs.mkdirSync(path.join(r, '.rks', 'state'), { recursive: true });
  fs.mkdirSync(path.join(r, '.routekit', 'hooks.bak'), { recursive: true });
  fs.writeFileSync(path.join(r, '.rks', 'project.json'), '{}');
  return r;
}

function writeScope(r, scope) {
  fs.writeFileSync(path.join(r, '.rks', 'active-scope.json'), JSON.stringify(scope));
}

/** One hook run. A spawn error or timeout throws, so it never reads as allow. */
function run(command, { cwd = root } = {}) {
  const env = { ...process.env, CLAUDE_PROJECT_DIR: root, RKS_GUARDRAILS: '' };
  delete env.CDPATH;
  const res = spawnSync(process.execPath, [HOOK], {
    input: JSON.stringify({ tool_name: 'Bash', tool_input: { command }, cwd }),
    env,
    encoding: 'utf8',
    timeout: 15_000,
  });
  if (res.error) throw res.error;
  const stdout = (res.stdout || '').trim();
  let out = null;
  try { out = stdout ? JSON.parse(stdout) : null; } catch { out = null; }
  return {
    status: res.status,
    stdout,
    decision: out?.hookSpecificOutput?.permissionDecision ?? null,
    reason: out?.hookSpecificOutput?.permissionDecisionReason ?? '',
  };
}

beforeEach(() => { root = makeOffRailRoot(); });
afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

describe('off-rail config exemption requires the full path', () => {
  it('denies a config path reached only through the hook input cwd, naming the path and the full-path rule', () => {
    writeScope(root, SCOPE);
    const r = run("npx json -I -f project.json -e 'x=1'", { cwd: path.join(root, '.rks') });
    expect(r.decision).toBe('deny');
    expect(r.reason).toContain('.rks/project.json');
    expect(r.reason).toMatch(FULL_PATH_RULE);
    expect(r.reason).toMatch(/exact case/);
  });

  it('still allows a command that writes the full path in exact case from the project root', () => {
    writeScope(root, SCOPE);
    const checkout = run('git checkout HEAD -- .rks/project.json');
    expect(checkout.status, 'git checkout').toBe(0);
    expect(checkout.decision, 'git checkout').not.toBe('deny');
    const json = run("npx json -I -f .rks/project.json -e 'x=1'");
    expect(json.status, 'npx json').toBe(0);
    expect(json.decision, 'npx json').not.toBe('deny');
  });

  it('does not count the full path inside a longer path name before it', () => {
    writeScope(root, SCOPE);
    const r = run('cat project.json x.rks/project.json', { cwd: path.join(root, '.rks') });
    expect(r.decision).toBe('deny');
    expect(r.reason).toContain('.rks/project.json');
    expect(r.reason).toMatch(FULL_PATH_RULE);
    expect(r.reason).not.toMatch(NAMES_PROTECTED);
  });

  it('does not count the full path inside a longer path name after it', () => {
    writeScope(root, SCOPE);
    const r = run('cat project.json .rks/project.json.bak', { cwd: path.join(root, '.rks') });
    expect(r.decision).toBe('deny');
    expect(r.reason).toContain('.rks/project.json');
    expect(r.reason).toMatch(FULL_PATH_RULE);
    expect(r.reason).not.toMatch(NAMES_PROTECTED);
  });

  it('has no module-level unwrittenExempt Set mutated in a filter predicate in any hook copy', () => {
    const repo = process.cwd();
    for (const rel of COPIES) {
      const src = fs.readFileSync(path.join(repo, rel), 'utf8');
      expect(src, rel).not.toMatch(/^const unwrittenExempt\b/m);
      expect(src.includes('unwrittenExempt.add('), rel).toBe(false);
    }
  });

  it('denies a walk-reached relative reference even when the full path is written elsewhere in the command', () => {
    writeScope(root, SCOPE);
    const r = run('cat project.json .rks/project.json', { cwd: path.join(root, '.rks') });
    expect(r.decision).toBe('deny');
    expect(r.reason).toMatch(FULL_PATH_RULE);
    expect(r.reason).toContain('.rks/project.json');
  });

  it('names the reaching word as the cause when the full path is written elsewhere', () => {
    writeScope(root, SCOPE);
    const r = run('cat project.json .rks/project.json', { cwd: path.join(root, '.rks') });
    expect(r.decision).toBe('deny');
    expect(r.reason).not.toContain('without writing the full path in exact case');
    expect(r.reason).toMatch(FULL_PATH_RULE);
    expect(r.reason).toContain('.rks/project.json');
    expect(r.reason.split('.rks/project.json').join('')).toContain('project.json');
    expect(r.reason).toContain('.rks/project.json through the word "project.json", which does not itself write that full path');
  });

  it('attributes a config path reached inside a nested shell string to its reaching word', () => {
    writeScope(root, SCOPE);
    const r = run("bash -c 'cat project.json' .rks/project.json", { cwd: path.join(root, '.rks') });
    expect(r.decision).toBe('deny');
    expect(r.reason).toMatch(FULL_PATH_RULE);
    expect(r.reason).not.toContain('without writing the full path in exact case');
    expect(r.reason.split('.rks/project.json').join('')).toContain('project.json');
    expect(r.reason).toContain('through the word "project.json"');
  });

  it('denies a backslash-written config path with the full-path reason', () => {
    writeScope(root, SCOPE);
    const r = run("npx json -I -f '.rks\\project.json' -e 'x=1'");
    expect(r.decision).toBe('deny');
    expect(r.reason).toMatch(FULL_PATH_RULE);
  });

  it('denies a dot-slash-prefixed config path with the full-path reason', () => {
    writeScope(root, SCOPE);
    const r = run("npx json -I -f ./.rks/project.json -e 'x=1'");
    expect(r.decision).toBe('deny');
    expect(r.reason).toMatch(FULL_PATH_RULE);
  });

  it('states the full path is not written when it appears only as the tail of a longer path', () => {
    writeScope(root, SCOPE);
    const r = run("npx json -I -f ./.rks/project.json -e 'x=1'");
    expect(r.decision).toBe('deny');
    expect(r.reason).toContain('without writing the full path in exact case');
  });

  it('denies the config path as the tail of an absolute path with the full-path reason', () => {
    writeScope(root, SCOPE);
    const r = run('cat /tmp/.rks/project.json');
    expect(r.decision).toBe('deny');
    expect(r.reason).toMatch(FULL_PATH_RULE);
  });

  it('allows the full path written inside double quotes from the project root', () => {
    writeScope(root, SCOPE);
    const r = run("npx json -I -f \".rks/project.json\" -e 'x=1'");
    expect(r.status).toBe(0);
    expect(r.decision).not.toBe('deny');
  });

  it('allows the full path written inside single quotes from the project root', () => {
    writeScope(root, SCOPE);
    const r = run("npx json -I -f '.rks/project.json' -e 'x=1'");
    expect(r.status).toBe(0);
    expect(r.decision).not.toBe('deny');
  });

  it('allows the full path equals-joined to an option from the project root', () => {
    writeScope(root, SCOPE);
    const r = run('node x.mjs --file=.rks/project.json');
    expect(r.status).toBe(0);
    expect(r.decision).not.toBe('deny');
  });

  it('keeps the entered-directory reason for cd .rks with a relative config path', () => {
    writeScope(root, SCOPE);
    const r = run("cd .rks && npx json -I -f project.json -e 'x=1'");
    expect(r.decision).toBe('deny');
    expect(r.reason).toMatch(ENTERED_PROTECTED);
    expect(r.reason).not.toMatch(FULL_PATH_RULE);
    expect(r.reason).not.toMatch(NAMES_PROTECTED);
  });

  it('still denies a miscased config path and a state path with the protected-path reason', () => {
    writeScope(root, { writeMode: 'scoped', allowedFiles: ['.rks/project.json', '.rks/state/x'] });
    const miscased = run("npx json -I -f .RKS/project.json -e 'x=1'");
    expect(miscased.decision, 'miscased').toBe('deny');
    expect(miscased.reason).toMatch(NAMES_PROTECTED);
    expect(miscased.reason).not.toMatch(FULL_PATH_RULE);
    const state = run('node x.mjs .rks/state/x');
    expect(state.decision, 'state').toBe('deny');
    expect(state.reason).toMatch(NAMES_PROTECTED);
    expect(state.reason).not.toMatch(FULL_PATH_RULE);
  });

  it('keeps the protected-path reason for a walk-reached config path when no scope exempts it', () => {
    // No active-scope.json: the command was denied before this change and keeps its reason.
    const r = run("npx json -I -f project.json -e 'x=1'", { cwd: path.join(root, '.rks') });
    expect(r.decision).toBe('deny');
    expect(r.reason).toMatch(NAMES_PROTECTED);
    expect(r.reason).toContain('.rks/project.json');
    expect(r.reason).not.toMatch(FULL_PATH_RULE);
  });

  // @see backlog.fix.off-rail-exemption-per-part-full-path
  const COMMA_JOINED = 'node x.mjs --file=x/../.rks/project.json,.rks/project.json';
  const COLON_JOINED = 'node x.mjs --file=x/../.rks/project.json:.rks/project.json';

  it('denies a comma-joined word whose resolving part does not write the full path', () => {
    writeScope(root, SCOPE);
    const r = run(COMMA_JOINED);
    expect(r.decision).toBe('deny');
    expect(r.reason).toMatch(FULL_PATH_RULE);
    expect(r.reason).toContain('.rks/project.json');
  });

  it('denies a colon-joined word whose resolving part does not write the full path', () => {
    writeScope(root, SCOPE);
    const r = run(COLON_JOINED);
    expect(r.decision).toBe('deny');
    expect(r.reason).toMatch(FULL_PATH_RULE);
    expect(r.reason).toContain('.rks/project.json');
  });

  it('names the reaching part as the cause for comma- and colon-joined words', () => {
    writeScope(root, SCOPE);
    const reasons = [COMMA_JOINED, COLON_JOINED].map((cmd) => run(cmd).reason);
    expect(reasons.filter((r) => !r.includes('x/../.rks/project.json'))).toEqual([]);
    expect(reasons.filter((r) => !r.includes('through the part "x/../.rks/project.json" of the word'))).toEqual([]);
    expect(reasons.filter((r) => r.includes('without writing the full path in exact case'))).toEqual([]);
  });

  it('denies a joined resolving part inside a nested shell string', () => {
    writeScope(root, SCOPE);
    const r = run(`bash -c '${COMMA_JOINED}'`);
    expect(r.decision).toBe('deny');
    expect(r.reason).toMatch(FULL_PATH_RULE);
    expect(r.reason).toContain('.rks/project.json');
  });

  it('still allows the quoted and equals-joined full path from the project root', () => {
    writeScope(root, SCOPE);
    const results = [
      "npx json -I -f \".rks/project.json\" -e 'x=1'",
      "npx json -I -f '.rks/project.json' -e 'x=1'",
      'node x.mjs --file=.rks/project.json',
    ].map((cmd) => ({ cmd, ...run(cmd) }));
    expect(results.filter((r) => r.status !== 0 || r.decision === 'deny').map((r) => r.cmd)).toEqual([]);
  });

  // @see backlog.fix.off-rail-exemption-joined-delimiter-deny
  function expectJoinedDeny(r) {
    expect(r.decision).toBe('deny');
    expect(r.reason).toMatch(FULL_PATH_RULE);
    expect(r.reason).toContain('.rks/project.json');
  }

  it('denies the exempt path comma-joined to other text', () => {
    writeScope(root, SCOPE);
    expectJoinedDeny(run('node x.mjs --file=a.json,.rks/project.json'));
  });

  it('denies the exempt path colon-joined to other text', () => {
    writeScope(root, SCOPE);
    expectJoinedDeny(run('node x.mjs x:.rks/project.json'));
  });

  it('denies the exempt path joined on both sides', () => {
    writeScope(root, SCOPE);
    expectJoinedDeny(run('node x.mjs x:.rks/project.json:y'));
  });

  it('denies the exempt path joined after it by a comma, equals or colon', () => {
    writeScope(root, SCOPE);
    for (const cmd of [
      'node x.mjs --file=.rks/project.json,',
      'node x.mjs --file=.rks/project.json=y',
      'node x.mjs --file=.rks/project.json:y',
    ]) {
      const r = run(cmd);
      expect(r.decision, cmd).toBe('deny');
      expect(r.reason, cmd).toMatch(FULL_PATH_RULE);
      expect(r.reason, cmd).toContain('.rks/project.json');
    }
  });

  it('denies a joined exempt path inside a nested shell string', () => {
    writeScope(root, SCOPE);
    expectJoinedDeny(run("bash -c 'node x.mjs --file=a.json,.rks/project.json'"));
  });

  it('names the joining delimiter as the cause', () => {
    writeScope(root, SCOPE);
    const comma = run('node x.mjs --file=a.json,.rks/project.json');
    const colon = run('node x.mjs x:.rks/project.json');
    expect(comma.decision).toBe('deny');
    expect(colon.decision).toBe('deny');
    expect(comma.reason).toContain('","');
    expect(colon.reason).toContain('":"');
    for (const reason of [comma.reason, colon.reason]) {
      expect(reason).not.toContain('without writing the full path in exact case');
      expect(reason).not.toContain('which does not itself write that full path');
    }
  });

  it('still allows the unjoined full-path forms under the delimiter rule', () => {
    writeScope(root, SCOPE);
    const results = [
      "npx json -I -f .rks/project.json -e 'x=1'",
      "npx json -I -f \".rks/project.json\" -e 'x=1'",
      "npx json -I -f '.rks/project.json' -e 'x=1'",
      'node x.mjs --file=.rks/project.json',
    ].map((cmd) => ({ cmd, ...run(cmd) }));
    expect(results.filter((r) => r.status !== 0 || r.decision === 'deny').map((r) => r.cmd)).toEqual([]);
  });

  it('keeps the word cause when a joined occurrence is also present', () => {
    writeScope(root, SCOPE);
    const r = run('cat project.json x:.rks/project.json', { cwd: path.join(root, '.rks') });
    expect(r.decision).toBe('deny');
    expect(r.reason).toContain('through the word "project.json", which does not itself write that full path');
    expect(r.reason).not.toContain('joined to other text by');
  });

  it('keeps the three hook copies byte-identical', () => {
    const repo = process.cwd();
    const [canonical, ...copies] = COPIES.map((rel) => fs.readFileSync(path.join(repo, rel)));
    // backlog.fix.offrail-bash-refuses-env-settings-policy-writes: the rks_guardrails_on hook deploy writes the
    // deployed copy (COPIES[1]) from packages/hooks. During an off-rail session it may until then still be
    // HEAD's committed copy; any other content is a mismatch. The template copy must always equal canonical.
    const offRailHead = (i) => i === 0 && isOffRailSession(repo) && deployedEqualsCommitted(repo, 'system/block-git-during-off-rail.mjs');
    const mismatched = copies.map((buf, i) => (buf.equals(canonical) || offRailHead(i) ? null : COPIES[i + 1])).filter(Boolean);
    expect(copies).toHaveLength(2);
    expect(mismatched).toEqual([]);
  });
});
