/**
 * block-git-during-off-rail: git commands that only look (stash list, stash show, apply --check).
 *
 * They stay refused, but the refusal must not tell the agent to ship or discard the work.
 * Everything else keeps its current output, pinned whole by todaysOutput() below.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isOffRailSession, deployedEqualsCommitted } from '../helpers/off-rail-deployed-hooks.mjs';
import { makeTempDir } from '../helpers/tmp.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const HOOK_REL = 'system/block-git-during-off-rail.mjs';
const HOOKS_DIR = path.join(REPO_ROOT, 'packages/hooks');
const CANONICAL_HOOK = path.join(HOOKS_DIR, HOOK_REL);
const TEMPLATE_HOOK = path.join(REPO_ROOT, 'templates/generic/.routekit/hooks', HOOK_REL);
const DEPLOYED_CANDIDATES = [
  path.join(REPO_ROOT, '.routekit/hooks', HOOK_REL),
  path.join(REPO_ROOT, '.routekit/hooks.bak', HOOK_REL),
];
const TEST_TIMEOUT = 60_000;

const LIST = ['git stash list', 'git -C dir stash list', 'git --no-pager stash list'];
const SHOW = ['git stash show', 'git stash show -p stash@{0}', 'git -C dir stash show'];
const CHECK = ['git apply --check x.patch', 'git -C dir apply --check x.patch'];
const LOOKING = [...LIST, ...SHOW, ...CHECK];

// [command, where it is routed today, the git verbs named today]
const MIXED = [
  ['git stash list && git stash drop', 'abort', 'stash'],
  ['git stash show -p | git apply', 'abort', 'stash, apply'],
  ['git stash list && git commit -m x', 'abort', 'stash, commit'],
  ['git stash list && git checkout -- .', 'abort', 'stash, checkout --'],
  ['git apply --check x.patch && git apply x.patch', 'ship', 'apply'],
];
const NOT_A_LOOKING_FORM = [
  ['git apply --check --apply x.patch', 'ship', 'apply'],
  ['git apply --check --no-check x.patch', 'ship', 'apply'],
  ['git apply --check --frobnicate x.patch', 'ship', 'apply'],
  ['git apply x.patch -- --check', 'ship', 'apply'],
  ['git stash --list', 'abort', 'stash'],
  ['bash -c "git stash list"', 'abort', 'stash'],
];
const PLAIN = [
  ['git stash', 'abort', 'stash'],
  ['git stash push -m wip', 'abort', 'stash'],
  ['git stash pop', 'abort', 'stash'],
  ['git apply x.patch', 'ship', 'apply'],
];

let projectDir;
beforeEach(() => {
  projectDir = makeTempDir('block-git-looking');
  fs.mkdirSync(path.join(projectDir, '.routekit', 'hooks.bak'), { recursive: true });
});

function run(command, hookPath = CANONICAL_HOOK) {
  const result = spawnSync(process.execPath, [hookPath], {
    input: JSON.stringify({ tool_name: 'Bash', tool_input: { command } }),
    encoding: 'utf8',
    cwd: projectDir,
    env: { ...process.env, CLAUDE_PROJECT_DIR: projectDir, RKS_GUARDRAILS: '' },
    timeout: 15_000,
  });
  if (result.error) throw result.error;
  let output = null;
  try {
    output = JSON.parse(result.stdout).hookSpecificOutput;
  } catch {
    // silent or unparseable output stays null
  }
  const text = output ? `${output.permissionDecisionReason}\n${output.additionalContext}` : '';
  return { command, exitCode: result.status, stdout: result.stdout, output, text };
}

const TODAY = {
  abort: (ops) => ({
    reason: `Off-rail: raw git ${ops} is disabled. This looks like you want to DISCARD the off-rail work — use rks_guardrails_abort (throws away all changes + restores hooks, no commit/push).`,
    agent: 'mcp__rks__rks_guardrails_abort',
    instructions: [
      'Call mcp__rks__rks_guardrails_abort with the projectId and the _governorToken of the session that called rks_guardrails_off to discard all off-rail changes (hard reset to the session-start commit), restore the hooks, and end the session WITHOUT committing or pushing.',
      'If you actually meant to KEEP and ship the work, call mcp__rks__rks_guardrails_on with the same projectId and _governorToken instead.',
    ],
  }),
  ship: (ops) => ({
    reason: `Looks like you're done with your changes — completing the off-rail session (git ${ops} detected).`,
    agent: 'mcp__rks__rks_guardrails_on',
    instructions: [
      'Call mcp__rks__rks_guardrails_on with the projectId and the _governorToken of the session that called rks_guardrails_off to commit, branch, open a PR, merge, and complete the cycle automatically.',
      'If you meant to THROW AWAY this off-rail work instead, call mcp__rks__rks_guardrails_abort with the same projectId and _governorToken.',
    ],
  }),
};

/** The whole output the hook gives today. Only the project id is taken from the actual output. */
function todaysOutput(route, ops, actual) {
  const line = /^ {2}params: (.*)$/m.exec(actual?.additionalContext ?? '');
  const { projectId } = JSON.parse(line ? line[1] : '{}');
  const params = JSON.stringify({ projectId });
  const { reason, agent, instructions } = TODAY[route](ops);
  return {
    hookEventName: 'PreToolUse',
    permissionDecision: 'deny',
    permissionDecisionReason: reason,
    additionalContext: [
      `REDIRECT ORDER: Route to Governor. Do NOT call ${agent} or the original tool directly.`,
      `Context: ${params}`,
      ...instructions,
      '',
      'GOVERNOR ROUTING:',
      `  agent: ${agent}`,
      `  params: ${params}`,
      `  project: ${projectId}`,
    ].join('\n'),
  };
}

/** Actual and expected output for each [command, route, ops] row. */
function compare(rows, hookPath) {
  const results = rows.map(([command, route, ops]) => ({ ...run(command, hookPath), route, ops }));
  return {
    actual: results.map((r) => ({ command: r.command, output: r.output })),
    expected: results.map((r) => ({ command: r.command, output: todaysOutput(r.route, r.ops, r.output) })),
  };
}

/** The commands whose result fails the predicate. */
const failing = (results, ok) => results.filter((r) => !ok(r)).map((r) => r.command);

describe('off-rail git commands that only look', () => {
  it('still refuses the three looking commands, also behind a git global option', () => {
    const results = LOOKING.map((command) => run(command));
    expect(failing(results, (r) => r.exitCode === 0 && r.output?.permissionDecision === 'deny')).toEqual([]);
    expect(results).toHaveLength(LOOKING.length);
  }, TEST_TIMEOUT);

  it('says nothing was run and the session is still open, and names no ship or discard tool', () => {
    const results = LOOKING.map((command) => run(command));
    expect(failing(results, (r) => /nothing was run/i.test(r.text))).toEqual([]);
    expect(failing(results, (r) => /still open/i.test(r.text))).toEqual([]);
    expect(failing(results, (r) => !/REDIRECT ORDER|rks_guardrails_on|rks_guardrails_abort/.test(r.stdout))).toEqual([]);
  }, TEST_TIMEOUT);

  it('the stash list message names rks_stash with action list and the token, and warns about the default', () => {
    const results = LIST.map((command) => run(command));
    expect(failing(results, (r) => r.text.includes('rks_stash') && r.text.includes('action: "list"'))).toEqual([]);
    expect(failing(results, (r) => r.text.includes('_governorToken'))).toEqual([]);
    expect(failing(results, (r) => /sav(?:e|es|ing) a stash/i.test(r.text))).toEqual([]);
  }, TEST_TIMEOUT);

  it('the stash show and apply check messages say no rks tool does this and the user can be asked', () => {
    const results = [...SHOW, ...CHECK].map((command) => run(command));
    expect(failing(results, (r) => /no rks tool/i.test(r.text))).toEqual([]);
    expect(failing(results, (r) => /ask the user/i.test(r.text))).toEqual([]);
  }, TEST_TIMEOUT);

  it('a command holding two looking forms gets the guidance for both', () => {
    const r = run('git stash list && git apply --check x.patch');
    expect(r.output?.permissionDecision).toBe('deny');
    expect(r.text).toContain('action: "list"');
    expect(r.text).toMatch(/no rks tool/i);
    expect(r.stdout).not.toMatch(/REDIRECT ORDER|rks_guardrails_on|rks_guardrails_abort/);
  }, TEST_TIMEOUT);

  it('a command that also holds another git write keeps exactly the current output', () => {
    const { actual, expected } = compare(MIXED);
    expect(actual).toEqual(expected);
    expect(actual).toHaveLength(MIXED.length);
  }, TEST_TIMEOUT);

  it('apply with --apply, an unrecognised form and a quoted command keep exactly the current output', () => {
    const { actual, expected } = compare(NOT_A_LOOKING_FORM);
    expect(actual).toEqual(expected);
    expect(actual).toHaveLength(NOT_A_LOOKING_FORM.length);
  }, TEST_TIMEOUT);

  it('an error in the looking-form check keeps exactly the current output', () => {
    const tree = path.join(makeTempDir('block-git-looking-error'), 'hooks');
    fs.cpSync(HOOKS_DIR, tree, { recursive: true });
    const source = fs.readFileSync(CANONICAL_HOOK, 'utf8');
    const broken = source.replace(/function lookingGitForms\([^)]*\) \{/, (head) => `${head}\n  throw new Error('injected');`);
    expect(broken).not.toBe(source);
    const hookPath = path.join(tree, HOOK_REL);
    fs.writeFileSync(hookPath, broken);
    const { actual, expected } = compare([
      ['git stash list', 'abort', 'stash'],
      ['git apply --check x.patch', 'ship', 'apply'],
    ], hookPath);
    expect(actual).toEqual(expected);
  }, TEST_TIMEOUT);

  it('plain stash, stash push, stash pop and apply keep exactly the current output', () => {
    const { actual, expected } = compare(PLAIN);
    expect(actual).toEqual(expected);
    expect(actual).toHaveLength(PLAIN.length);
  }, TEST_TIMEOUT);

  it('copied without its helper files the hook still refuses the three commands, with the off-rail Bash deny naming the module it could not load', () => {
    const lone = path.join(makeTempDir('block-git-looking-lone'), HOOK_REL);
    fs.mkdirSync(path.dirname(lone), { recursive: true });
    fs.copyFileSync(CANONICAL_HOOK, lone);
    const results = LOOKING.map((command) => run(command, lone));
    expect(failing(results, (r) => r.output?.permissionDecision === 'deny')).toEqual([]);
    // backlog.fix.offrail-bash-deny-undeclared-commands: without system/hook-output.mjs no git write is routed,
    // so the builtin-only off-rail Bash deny refuses them; this project root has no scope file.
    expect(failing(results, (r) => r.text.includes('offrail_bash_no_session') && r.text.includes('could not load system/hook-output.mjs'))).toEqual([]);
  }, TEST_TIMEOUT);

  it('copied without its helper files, inside an off-rail session with a valid scope file, the hook refuses the three commands as undeclared and names the module it could not load', () => {
    const lone = path.join(makeTempDir('block-git-looking-lone-scoped'), HOOK_REL);
    fs.mkdirSync(path.dirname(lone), { recursive: true });
    fs.copyFileSync(CANONICAL_HOOK, lone);
    fs.mkdirSync(path.join(projectDir, '.rks'), { recursive: true });
    fs.writeFileSync(path.join(projectDir, '.rks', 'active-scope.json'), JSON.stringify({ allowedFiles: ['src/example.mjs'] }));
    const results = LOOKING.map((command) => run(command, lone));
    expect(results).toHaveLength(LOOKING.length);
    expect(failing(results, (r) => r.exitCode === 0 && r.output?.permissionDecision === 'deny')).toEqual([]);
    expect(failing(results, (r) => r.text.includes('offrail_bash_undeclared') && r.text.includes('could not load system/hook-output.mjs'))).toEqual([]);
    expect(failing(results, (r) => !r.text.includes('offrail_bash_no_session'))).toEqual([]);
  }, TEST_TIMEOUT);

  it('a helper file without emitGuardrailBump still gives the new refusal', () => {
    const hookPath = path.join(makeTempDir('block-git-looking-stub'), HOOK_REL);
    fs.mkdirSync(path.dirname(hookPath), { recursive: true });
    fs.copyFileSync(CANONICAL_HOOK, hookPath);
    fs.writeFileSync(path.join(path.dirname(hookPath), 'hook-output.mjs'), [
      "export const getProjectId = () => 'stub';",
      "export const buildRedirectOutput = () => ({ hookSpecificOutput: { permissionDecisionReason: 'stub redirect' } });",
      'export const denyWithRedirect = (o) => { process.stdout.write(JSON.stringify(o)); process.exit(0); };',
      '',
    ].join('\n'));
    const r = run('git stash list', hookPath);
    expect(r.output?.permissionDecision).toBe('deny');
    expect(r.text).toMatch(/still open/i);
  }, TEST_TIMEOUT);

  it('each refusal records one guardrail bump event that names no ship or discard tool', () => {
    ['git stash list', 'git stash show', 'git apply --check x.patch'].map((command) => run(command));
    const dir = path.join(projectDir, '.rks', 'telemetry');
    const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith('.jsonl')) : [];
    const events = files
      .flatMap((f) => fs.readFileSync(path.join(dir, f), 'utf8').split('\n').filter(Boolean))
      .map((line) => JSON.parse(line))
      .filter((e) => e.type === 'hook.guardrail_bump');
    expect(events.map((e) => e.payload.hookName)).toEqual(Array(3).fill('block-git-during-off-rail'));
    expect(JSON.stringify(events.map((e) => e.payload.redirectAgent))).not.toMatch(/rks_guardrails_(?:on|abort)/);
  }, TEST_TIMEOUT);

  it('canonical, deployed and template copies are byte-identical', () => {
    const deployed = DEPLOYED_CANDIDATES.find((p) => fs.existsSync(p));
    expect(deployed, 'deployed copy in .routekit/hooks or .routekit/hooks.bak').toBeTruthy();
    const canonical = fs.readFileSync(CANONICAL_HOOK);
    // backlog.fix.offrail-bash-refuses-env-settings-policy-writes: the system tier stays in .routekit/hooks
    // during an off-rail session, and the rks_guardrails_on hook deploy writes it from packages/hooks. Until
    // then the deployed copy must still be exactly HEAD's committed copy; any other content fails, a copy equal
    // to a canonical that differs from HEAD included. Outside an off-rail session (CI included) it must equal
    // canonical. @see backlog.fix.offrail-deployed-hook-witnesses-session-state
    const offRailLive = isOffRailSession(REPO_ROOT) && deployed === DEPLOYED_CANDIDATES[0];
    const deployedOk = offRailLive
      ? deployedEqualsCommitted(REPO_ROOT, HOOK_REL)
      : fs.readFileSync(deployed).equals(canonical);
    expect(deployedOk).toBe(true);
    expect(fs.readFileSync(TEMPLATE_HOOK).equals(canonical)).toBe(true);
  });

  it('CLAUDE.md explains the refusal after the off-rail build steps', () => {
    const md = fs.readFileSync(path.join(REPO_ROOT, 'CLAUDE.md'), 'utf8');
    const start = md.indexOf('4. `rks_guardrails_on({ projectId, _governorToken: token })`');
    const end = md.indexOf('**`rks_guardrails_off` gate responses**');
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const found = md.slice(start, end).split(/\n\s*\n/).filter((p) => p.includes('`git stash list`'));
    expect(found).toHaveLength(1);
    expect(found[0]).toContain('`git stash show`');
    expect(found[0]).toContain('`git apply --check`');
    expect(found[0]).toMatch(/nothing was run and the session is still open/i);
    expect(found[0]).toMatch(/rks_stash\([^)]*action: "list"/);
  });
});
