/**
 * backlog.fix.off-rail-hook-walk-command-once
 *
 * block-git-during-off-rail walks a Bash command once, in main(), and hands that one result to
 * blockedProtectedPaths and protectedDenyText. The followed-context line of a protected-path deny
 * appears exactly when that walk completed and reported followed, and no denial is loosened.
 *
 * The hook runs as a spawned node process (the canonical packages/hooks copy, or a temp copy whose
 * lib/protected-rks-paths.mjs is replaced by a planted lib) against fresh fs.mkdtempSync roots under
 * os.tmpdir(), removed in afterEach. Command strings are only handed to the hook as input; no test
 * executes them.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { canonicalHookPath } from '../helpers/hook-path.mjs';
import { isOffRailSession, deployedEqualsCommitted } from '../helpers/off-rail-deployed-hooks.mjs';

const REPO_ROOT = path.resolve(new URL('../..', import.meta.url).pathname);
const HOOKS_SRC = path.join(REPO_ROOT, 'packages', 'hooks');
const HOOK_REL = 'system/block-git-during-off-rail.mjs';
const OFF_RAIL_HOOK = canonicalHookPath(HOOK_REL);
// Canonical first; the deployed and template copies must match it byte for byte.
const COPIES = [
  `packages/hooks/${HOOK_REL}`,
  `.routekit/hooks/${HOOK_REL}`,
  `templates/generic/.routekit/hooks/${HOOK_REL}`,
];

const STATE_DIR = '.rks/state/';
const MCP = '.mcp.json';
const CONFIG = '.rks/project.json';
// The followed-context line begins "A cd, pushd or directory option (...) in the command was followed".
const CD_FOLLOWED = /in the command was followed/;
const NAMES_PROTECTED = /names protected rks file/;
const ENTERED_TEXT = /changes directory into/;
const NOT_FOLLOWED = /could not be followed/;
// main()'s reason for a ( or ) that may be part of a glob group (the parenGlob path).
const PAREN_REASON = /Off-rail: this command could not be followed: /;
// Its quoted string holds a ( right after a word, so main()'s walk throws parenGlob; it also names .mcp.json.
const PAREN_MCP = `node -e "require('fs').writeFileSync(process.argv[1], '{}')" .mcp.json`;
// A call of walkCommand, not its definition.
const WALK_CALL = /(?<!function\s)\bwalkCommand\s*\(/g;

// Planted libs: the loader accepts the two path arrays and the three functions it checks.
const LIB_HEADER = [
  "export const PROTECTED_CONFIG_PATHS = Object.freeze(['.rks/project.json']);",
  "export const PROTECTED_STATE_PATHS = Object.freeze(['.rks/state/', '.mcp.json']);",
  'export function exemptConfigPaths() { return new Set(); }',
];
// The whole-command lookup in blockedProtectedPaths throws before any hit; the walk's per-word
// lookup (no whitespace) of .rks/state/x names .rks/state/, so main()'s walk completes with a hit.
const WHOLE_COMMAND_THROWS_LIB = [
  ...LIB_HEADER,
  "export function protectedPathsNamedIn(t) { if (/\\s/.test(String(t))) throw new Error('planted whole-command failure'); return String(t) === '.rks/state/x' ? ['.rks/state/'] : []; }",
  'export function pathspecProtectedPaths() { return []; }',
  '',
].join('\n');
// The whole-command lookup names .rks/project.json, then the git pathspec lookup throws; the walk's
// per-word lookup of .rks/state/x names .rks/state/.
const PATHSPEC_THROWS_LIB = [
  ...LIB_HEADER,
  "export function protectedPathsNamedIn(t) { if (/\\s/.test(String(t))) return ['.rks/project.json']; return String(t) === '.rks/state/x' ? ['.rks/state/'] : []; }",
  "export function pathspecProtectedPaths() { throw new Error('planted pathspec failure'); }",
  '',
].join('\n');

const temps = [];
function mkTemp(prefix) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  temps.push(d);
  return d;
}
afterEach(() => {
  while (temps.length) fs.rmSync(temps.pop(), { recursive: true, force: true });
});

/** A temp project root with .rks/state and .routekit/hooks.bak, so the hook sees an off-rail session. */
function makeOffRailRoot() {
  const r = mkTemp('rks-wco-');
  fs.mkdirSync(path.join(r, '.rks', 'state'), { recursive: true });
  fs.mkdirSync(path.join(r, '.routekit', 'hooks.bak'), { recursive: true });
  return r;
}

function writeScope(r, scope) {
  fs.writeFileSync(path.join(r, '.rks', 'active-scope.json'), JSON.stringify(scope));
}

/**
 * One hook run for a Bash command, with the hook input cwd set to inputCwd (the project root by
 * default) and CDPATH removed from the hook environment. A spawn error, including a timeout, throws.
 */
function runOffRail(projectDir, command, { hookFile = OFF_RAIL_HOOK, inputCwd = projectDir } = {}) {
  const hookEnv = { ...process.env, CLAUDE_PROJECT_DIR: projectDir, RKS_GUARDRAILS: '' };
  delete hookEnv.CDPATH;
  const result = spawnSync(process.execPath, [hookFile], {
    input: JSON.stringify({ tool_name: 'Bash', tool_input: { command }, cwd: inputCwd }),
    encoding: 'utf8',
    cwd: projectDir,
    env: hookEnv,
    timeout: 15_000,
  });
  if (result.error) throw new Error(`hook spawn failed (${command}): ${result.error.message}`);
  let out = null;
  try { out = JSON.parse(result.stdout); } catch { out = null; }
  return {
    code: result.status,
    stdout: result.stdout,
    decision: out?.hookSpecificOutput?.permissionDecision ?? null,
    reason: out?.hookSpecificOutput?.permissionDecisionReason ?? '',
    context: out?.hookSpecificOutput?.additionalContext ?? '',
  };
}

/** A temp copy of the system and lib tiers whose lib/protected-rks-paths.mjs is source. Returns the copied hook. */
function hookCopyWithLib(source) {
  const tmp = mkTemp('rks-wco-hooks-');
  for (const tier of ['system', 'lib']) fs.cpSync(path.join(HOOKS_SRC, tier), path.join(tmp, tier), { recursive: true });
  fs.writeFileSync(path.join(tmp, 'lib', 'protected-rks-paths.mjs'), source);
  return path.join(tmp, HOOK_REL);
}

describe('block-git-during-off-rail walks the command once', () => {
  it('each hook copy calls walkCommand exactly once, inside main()', () => {
    const got = COPIES.map((rel) => {
      const src = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
      const calls = [...src.matchAll(WALK_CALL)].map((m) => m.index);
      const mainAt = src.indexOf('async function main(');
      return [rel, calls.length, mainAt > -1 && calls.every((at) => at > mainAt)];
    });
    expect(got).toEqual(COPIES.map((rel) => [rel, 1, true]));
  });

  it('the deployed and template copies are byte-identical to the canonical hook', () => {
    const canonical = fs.readFileSync(path.join(REPO_ROOT, COPIES[0]));
    expect(canonical.length).toBeGreaterThan(0);
    // backlog.fix.offrail-bash-refuses-env-settings-policy-writes: the rks_guardrails_on hook deploy writes the
    // deployed copy (COPIES[1]) from packages/hooks. During an off-rail session it may until then still be
    // HEAD's committed copy; any other content fails. The template copy must always equal canonical.
    const offRailHead = (rel) => rel === COPIES[1] && isOffRailSession(REPO_ROOT) && deployedEqualsCommitted(REPO_ROOT, HOOK_REL);
    const same = COPIES.slice(1).map((rel) => [rel, fs.readFileSync(path.join(REPO_ROOT, rel)).equals(canonical) || offRailHead(rel)]);
    expect(same).toEqual(COPIES.slice(1).map((rel) => [rel, true]));
  });
});

describe('block-git-during-off-rail deny from the main walk result', () => {
  it('a protected path reached only through a followed change of directory is denied by name with the followed line', () => {
    const root = makeOffRailRoot();
    const cmds = ['cd .rks && cp a state/x', 'env -C .rks cp a state/x'];
    const got = cmds.map((cmd) => {
      const r = runOffRail(root, cmd);
      return [cmd, r.code, r.decision, r.reason.includes(STATE_DIR), NAMES_PROTECTED.test(r.reason), CD_FOLLOWED.test(r.context)];
    });
    expect(got).toEqual(cmds.map((cmd) => [cmd, 0, 'deny', true, true, true]));
  });

  it('a config path reached only through the walk stays denied when an exact allowedFiles entry lists it', () => {
    const root = makeOffRailRoot();
    const cmd = "cd .rks && npx json -I -f project.json -e 'x=1'";
    // No active scope, so nothing is exempt: main()'s walk hit .rks/project.json is denied by name,
    // with the followed line from that walk.
    const unscoped = runOffRail(root, cmd);
    expect(unscoped.code).toBe(0);
    expect(unscoped.decision).toBe('deny');
    expect(unscoped.reason).toMatch(NAMES_PROTECTED);
    expect(unscoped.reason).toContain(CONFIG);
    expect(unscoped.context).toMatch(CD_FOLLOWED);
    writeScope(root, { writeMode: 'scoped', allowedFiles: [CONFIG] });
    // Positive control: the same scope exempts the path when the command names it in exact case.
    const named = runOffRail(root, "npx json -I -f .rks/project.json -e 'x=1'");
    expect(named.code).toBe(0);
    expect(named.stdout).toBe('');
    // The exact allowedFiles entry exempts the walk hit (namedInExactCase finds no miscased form), as it
    // did before this change, so blockedProtectedPaths returns nothing and the cd into .rks is denied by
    // the entered-directory reason instead. The command stays denied either way.
    const walked = runOffRail(root, cmd);
    expect(walked.code).toBe(0);
    expect(walked.decision).toBe('deny');
    expect(walked.reason).toMatch(ENTERED_TEXT);
    expect(walked.reason).toContain('changes directory into .rks,');
    expect(walked.reason).not.toMatch(NAMES_PROTECTED);
  });

  it('a walk that completes without following a change of directory gives no followed line', () => {
    const root = makeOffRailRoot();
    const fromRks = runOffRail(root, 'cp a state/x', { inputCwd: path.join(root, '.rks') });
    const named = runOffRail(root, 'node x.mjs .rks/state/x.json');
    expect([fromRks.decision, fromRks.reason.includes(STATE_DIR), CD_FOLLOWED.test(fromRks.context)]).toEqual(['deny', true, false]);
    expect([named.decision, named.reason.includes(STATE_DIR), CD_FOLLOWED.test(named.context)]).toEqual(['deny', true, false]);
  });

  it('the parenGlob path gives no followed line, and a completed walk that followed a cd does', () => {
    const root = makeOffRailRoot();
    const paren = runOffRail(root, `cd src && ${PAREN_MCP}`);
    expect(paren.code).toBe(0);
    expect(paren.decision).toBe('deny');
    expect(paren.reason).toContain(MCP);
    expect(paren.reason).not.toMatch(PAREN_REASON);
    expect(paren.context).not.toMatch(CD_FOLLOWED);
    // Control: the same cd with no parenthesis completes the walk, which reports followed.
    const followed = runOffRail(root, 'cd src && node x.mjs .mcp.json');
    expect(followed.decision).toBe('deny');
    expect(followed.reason).toContain(MCP);
    expect(followed.context).toMatch(CD_FOLLOWED);
  });
});

describe('block-git-during-off-rail blockedProtectedPaths fail-closed catch', () => {
  it('when the whole-command lookup throws before any hit, every protected path of the lib is denied', () => {
    const hook = hookCopyWithLib(WHOLE_COMMAND_THROWS_LIB);
    const root = makeOffRailRoot();
    const r = runOffRail(root, 'cp a .rks/state/x', { hookFile: hook });
    expect(r.code).toBe(0);
    expect(r.decision).toBe('deny');
    expect(r.reason).toMatch(NAMES_PROTECTED);
    expect([CONFIG, STATE_DIR, MCP].filter((p) => !r.reason.includes(p))).toEqual([]);
  });

  it('when the pathspec lookup throws after a hit, the hits so far and the main walk hits are denied', () => {
    const hook = hookCopyWithLib(PATHSPEC_THROWS_LIB);
    const root = makeOffRailRoot();
    const r = runOffRail(root, 'git checkout HEAD -- .rks/state/x', { hookFile: hook });
    expect(r.code).toBe(0);
    expect(r.decision).toBe('deny');
    expect(r.reason).toContain(CONFIG);
    expect(r.reason).toContain(STATE_DIR);
    // Not the all-paths fallback: hits were collected before the throw.
    expect(r.reason).not.toContain(MCP);
  });
});

describe('block-git-during-off-rail denials are not loosened', () => {
  it('commands denied before the change stay denied with the same reason class, and build commands stay allowed', () => {
    const root = makeOffRailRoot();
    const denied = [
      ['cd .rks && cp a state/x', 'names'],
      ['node x.mjs .rks/project.json', 'names'],
      [PAREN_MCP, 'names'],
      ['cd .rks', 'entered'],
      ['git -C .rks status', 'entered'],
      ['cd "$X" && cp a b', 'not-followed'],
      ['cp a .r(k)s/state/x', 'paren'],
    ];
    const classOf = (reason) => (NAMES_PROTECTED.test(reason) ? 'names'
      : ENTERED_TEXT.test(reason) ? 'entered'
        : PAREN_REASON.test(reason) ? 'paren'
          : NOT_FOLLOWED.test(reason) ? 'not-followed' : 'other');
    const got = denied.map(([cmd]) => {
      const r = runOffRail(root, cmd);
      return [cmd, r.code, r.decision, classOf(r.reason)];
    });
    expect(got).toEqual(denied.map(([cmd, cls]) => [cmd, 0, 'deny', cls]));
    const allowedCmds = ['cd src && ls', 'npm test', 'git status'];
    const allowed = allowedCmds.map((cmd) => {
      const r = runOffRail(root, cmd);
      return [cmd, r.code, r.stdout];
    });
    expect(allowed).toEqual(allowedCmds.map((cmd) => [cmd, 0, '']));
  });
});
