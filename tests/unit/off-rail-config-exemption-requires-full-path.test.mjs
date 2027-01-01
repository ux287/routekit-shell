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
// backlog.fix.offrail-bash-deny-undeclared-commands: every off-rail Bash command that git write routing does not
// take is denied, so the full-path, protected-path and entered-directory reasons are no longer reached here.
const UNDECLARED = /offrail_bash_undeclared/;
const NO_SESSION = /offrail_bash_no_session/;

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
  it('denies a config path reached only through the hook input cwd with offrail_bash_undeclared', () => {
    writeScope(root, SCOPE);
    const r = run("npx json -I -f project.json -e 'x=1'", { cwd: path.join(root, '.rks') });
    expect(r.decision).toBe('deny');
    expect(r.reason).toMatch(UNDECLARED);
  });

  it('denies a command that writes the full path in exact case from the project root with offrail_bash_undeclared', () => {
    writeScope(root, SCOPE);
    const checkout = run('git checkout HEAD -- .rks/project.json');
    expect(checkout.status, 'git checkout').toBe(0);
    expect(checkout.decision, 'git checkout').toBe('deny');
    expect(checkout.reason, 'git checkout').toMatch(UNDECLARED);
    const json = run("npx json -I -f .rks/project.json -e 'x=1'");
    expect(json.status, 'npx json').toBe(0);
    expect(json.decision, 'npx json').toBe('deny');
    expect(json.reason, 'npx json').toMatch(UNDECLARED);
  });

  it('denies the full path inside a longer path name before it with offrail_bash_undeclared', () => {
    writeScope(root, SCOPE);
    const r = run('cat project.json x.rks/project.json', { cwd: path.join(root, '.rks') });
    expect(r.decision).toBe('deny');
    expect(r.reason).toMatch(UNDECLARED);
  });

  it('denies the full path inside a longer path name after it with offrail_bash_undeclared', () => {
    writeScope(root, SCOPE);
    const r = run('cat project.json .rks/project.json.bak', { cwd: path.join(root, '.rks') });
    expect(r.decision).toBe('deny');
    expect(r.reason).toMatch(UNDECLARED);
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
    expect(r.reason).toMatch(UNDECLARED);
  });

  it('denies a word-reached config path when the full path is written elsewhere with offrail_bash_undeclared', () => {
    writeScope(root, SCOPE);
    const r = run('cat project.json .rks/project.json', { cwd: path.join(root, '.rks') });
    expect(r.decision).toBe('deny');
    expect(r.reason).toMatch(UNDECLARED);
  });

  it('denies a config path reached inside a nested shell string with offrail_bash_undeclared', () => {
    writeScope(root, SCOPE);
    const r = run("bash -c 'cat project.json' .rks/project.json", { cwd: path.join(root, '.rks') });
    expect(r.decision).toBe('deny');
    expect(r.reason).toMatch(UNDECLARED);
  });

  it('denies a backslash-written config path with offrail_bash_undeclared', () => {
    writeScope(root, SCOPE);
    const r = run("npx json -I -f '.rks\\project.json' -e 'x=1'");
    expect(r.decision).toBe('deny');
    expect(r.reason).toMatch(UNDECLARED);
  });

  it('denies a dot-slash-prefixed config path with offrail_bash_undeclared', () => {
    writeScope(root, SCOPE);
    const r = run("npx json -I -f ./.rks/project.json -e 'x=1'");
    expect(r.decision).toBe('deny');
    expect(r.reason).toMatch(UNDECLARED);
  });

  it('denies a config path written only as the tail of a longer path with offrail_bash_undeclared', () => {
    writeScope(root, SCOPE);
    const r = run("npx json -I -f ./.rks/project.json -e 'x=1'");
    expect(r.decision).toBe('deny');
    expect(r.reason).toMatch(UNDECLARED);
  });

  it('denies the config path as the tail of an absolute path with offrail_bash_undeclared', () => {
    writeScope(root, SCOPE);
    const r = run('cat /tmp/.rks/project.json');
    expect(r.decision).toBe('deny');
    expect(r.reason).toMatch(UNDECLARED);
  });

  it('denies the full path written inside double quotes from the project root with offrail_bash_undeclared', () => {
    writeScope(root, SCOPE);
    const r = run("npx json -I -f \".rks/project.json\" -e 'x=1'");
    expect(r.status).toBe(0);
    expect(r.decision).toBe('deny');
    expect(r.reason).toMatch(UNDECLARED);
  });

  it('denies the full path written inside single quotes from the project root with offrail_bash_undeclared', () => {
    writeScope(root, SCOPE);
    const r = run("npx json -I -f '.rks/project.json' -e 'x=1'");
    expect(r.status).toBe(0);
    expect(r.decision).toBe('deny');
    expect(r.reason).toMatch(UNDECLARED);
  });

  it('denies the full path equals-joined to an option from the project root with offrail_bash_undeclared', () => {
    writeScope(root, SCOPE);
    const r = run('node x.mjs --file=.rks/project.json');
    expect(r.status).toBe(0);
    expect(r.decision).toBe('deny');
    expect(r.reason).toMatch(UNDECLARED);
  });

  it('denies cd .rks with a relative config path with offrail_bash_undeclared', () => {
    writeScope(root, SCOPE);
    const r = run("cd .rks && npx json -I -f project.json -e 'x=1'");
    expect(r.decision).toBe('deny');
    expect(r.reason).toMatch(UNDECLARED);
  });

  it('still denies a miscased config path and a state path, now with offrail_bash_undeclared', () => {
    writeScope(root, { writeMode: 'scoped', allowedFiles: ['.rks/project.json', '.rks/state/x'] });
    const miscased = run("npx json -I -f .RKS/project.json -e 'x=1'");
    expect(miscased.decision, 'miscased').toBe('deny');
    expect(miscased.reason).toMatch(UNDECLARED);
    const state = run('node x.mjs .rks/state/x');
    expect(state.decision, 'state').toBe('deny');
    expect(state.reason).toMatch(UNDECLARED);
  });

  it('denies a walk-reached config path with offrail_bash_no_session when no scope file exists', () => {
    // No active-scope.json: with hooks.bak present this is an off-rail Bash command with no session.
    const r = run("npx json -I -f project.json -e 'x=1'", { cwd: path.join(root, '.rks') });
    expect(r.decision).toBe('deny');
    expect(r.reason).toMatch(NO_SESSION);
    expect(r.reason).not.toMatch(UNDECLARED);
  });

  // @see backlog.fix.off-rail-exemption-per-part-full-path
  const COMMA_JOINED = 'node x.mjs --file=x/../.rks/project.json,.rks/project.json';
  const COLON_JOINED = 'node x.mjs --file=x/../.rks/project.json:.rks/project.json';

  it('denies a comma-joined word whose resolving part does not write the full path', () => {
    writeScope(root, SCOPE);
    const r = run(COMMA_JOINED);
    expect(r.decision).toBe('deny');
    expect(r.reason).toMatch(UNDECLARED);
  });

  it('denies a colon-joined word whose resolving part does not write the full path', () => {
    writeScope(root, SCOPE);
    const r = run(COLON_JOINED);
    expect(r.decision).toBe('deny');
    expect(r.reason).toMatch(UNDECLARED);
  });

  it('denies comma- and colon-joined words with offrail_bash_undeclared', () => {
    writeScope(root, SCOPE);
    const results = [COMMA_JOINED, COLON_JOINED].map((cmd) => ({ cmd, ...run(cmd) }));
    expect(results.filter((r) => r.decision !== 'deny' || !UNDECLARED.test(r.reason)).map((r) => r.cmd)).toEqual([]);
  });

  it('denies a joined resolving part inside a nested shell string', () => {
    writeScope(root, SCOPE);
    const r = run(`bash -c '${COMMA_JOINED}'`);
    expect(r.decision).toBe('deny');
    expect(r.reason).toMatch(UNDECLARED);
  });

  it('denies the quoted and equals-joined full path from the project root with offrail_bash_undeclared', () => {
    writeScope(root, SCOPE);
    const results = [
      "npx json -I -f \".rks/project.json\" -e 'x=1'",
      "npx json -I -f '.rks/project.json' -e 'x=1'",
      'node x.mjs --file=.rks/project.json',
    ].map((cmd) => ({ cmd, ...run(cmd) }));
    expect(results.filter((r) => r.decision !== 'deny' || !UNDECLARED.test(r.reason)).map((r) => r.cmd)).toEqual([]);
  });

  // @see backlog.fix.off-rail-exemption-joined-delimiter-deny
  function expectJoinedDeny(r) {
    expect(r.decision).toBe('deny');
    expect(r.reason).toMatch(UNDECLARED);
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
    const results = [
      'node x.mjs --file=.rks/project.json,',
      'node x.mjs --file=.rks/project.json=y',
      'node x.mjs --file=.rks/project.json:y',
    ].map((cmd) => ({ cmd, ...run(cmd) }));
    expect(results.filter((r) => r.decision !== 'deny' || !UNDECLARED.test(r.reason)).map((r) => r.cmd)).toEqual([]);
  });

  it('denies a joined exempt path inside a nested shell string', () => {
    writeScope(root, SCOPE);
    expectJoinedDeny(run("bash -c 'node x.mjs --file=a.json,.rks/project.json'"));
  });

  it('denies comma- and colon-joined exempt paths with offrail_bash_undeclared', () => {
    writeScope(root, SCOPE);
    const comma = run('node x.mjs --file=a.json,.rks/project.json');
    const colon = run('node x.mjs x:.rks/project.json');
    expect(comma.decision).toBe('deny');
    expect(colon.decision).toBe('deny');
    expect(comma.reason).toMatch(UNDECLARED);
    expect(colon.reason).toMatch(UNDECLARED);
  });

  it('denies the unjoined full-path forms with offrail_bash_undeclared', () => {
    writeScope(root, SCOPE);
    const results = [
      "npx json -I -f .rks/project.json -e 'x=1'",
      "npx json -I -f \".rks/project.json\" -e 'x=1'",
      "npx json -I -f '.rks/project.json' -e 'x=1'",
      'node x.mjs --file=.rks/project.json',
    ].map((cmd) => ({ cmd, ...run(cmd) }));
    expect(results.filter((r) => r.decision !== 'deny' || !UNDECLARED.test(r.reason)).map((r) => r.cmd)).toEqual([]);
  });

  it('denies a word-reached path beside a joined occurrence with offrail_bash_undeclared', () => {
    writeScope(root, SCOPE);
    const r = run('cat project.json x:.rks/project.json', { cwd: path.join(root, '.rks') });
    expect(r.decision).toBe('deny');
    expect(r.reason).toMatch(UNDECLARED);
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
