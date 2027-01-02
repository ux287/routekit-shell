/**
 * backlog.fix.protect-rks-state-and-mcp-json-every-posture
 *
 * .rks/state/ (a directory entry) and .mcp.json are never-exemptible entries of the shared protected
 * state list (packages/hooks/lib/protected-rks-paths.mjs), and its PROTECTED_STATE_NOTES export holds
 * their deny text. protect-system-files denies Edit, Write, MultiEdit and NotebookEdit to them in every
 * posture, block-git-during-off-rail denies off-rail Bash naming them (also through cd and pushd), and
 * the child read hook classifies non-read commands naming them as protected-config. The shell
 * registration of protect-system-files is tested by backlog.fix.protect-system-files-registered-in-shell.
 *
 * Hooks run as spawned node processes (the canonical packages/hooks copy, or a temp copy of it) against
 * fresh fs.mkdtempSync roots under os.tmpdir(), removed in afterEach; nothing writes the repository's
 * own .rks or .routekit.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { canonicalHookPath } from '../helpers/hook-path.mjs';
import { isOffRailSession, deployedEqualsCommitted, committedDeployedHook } from '../helpers/off-rail-deployed-hooks.mjs';
import * as protectedLib from '../../packages/hooks/lib/protected-rks-paths.mjs';
import { classifyBashCommand, denyReasonFor } from '../../packages/hooks/read/redirect-read-bash-to-agent.mjs';

const {
  PROTECTED_CONFIG_PATHS,
  PROTECTED_STATE_PATHS,
  protectedPathsNamedIn,
  protectedPathsAnchoredIn,
  pathspecProtectedPaths,
  exemptConfigPaths,
} = protectedLib;
// Read through the namespace: a lib without the export fails the tests that use it, not the file load.
const NOTES = protectedLib.PROTECTED_STATE_NOTES;
const note = (entry) => (NOTES && NOTES[entry]) || { what: '<no note>', writers: '<no note>', route: '<no note>' };

const REPO_ROOT = path.resolve(new URL('../..', import.meta.url).pathname);
const HOOKS_SRC = path.join(REPO_ROOT, 'packages', 'hooks');
const PSF_HOOK = canonicalHookPath('system/protect-system-files.mjs');
const OFF_RAIL_HOOK = canonicalHookPath('system/block-git-during-off-rail.mjs');
const IS_WIN = process.platform === 'win32';
// Per-test budget for the many-spawn cases (each spawn is also individually bounded).
const SLOW = { timeout: 120_000 };
const NO_DISABLE = /hooks\.bak|disabl/i;
const SERVER_ONLY = /runtime state written only by the rks MCP server/;
const CONFIG_STORY = /build a story whose targetFiles lists the exact path/;
// The followed-context line begins "A cd, pushd or directory option (...) in the command was followed".
const CD_FOLLOWED = /in the command was followed/;
const NO_ABS_CWD = /hook input carries no absolute cwd/;
const ENTERED_PROTECTED = /inside \.rks or \.routekit/;
const NOT_FOLLOWED = /could not be followed/;
const NAMES_PROTECTED = /names protected rks file/;
const NO_EXEMPTION = 'No story or off-rail scope can exempt it.';
// backlog.fix.offrail-bash-deny-undeclared-commands: off-rail, every Bash command that is not a git
// write is denied. With a valid .rks/active-scope.json the reason carries offrail_bash_undeclared;
// with .routekit/hooks.bak and no valid scope file it carries offrail_bash_no_session.
const UNDECLARED = /offrail_bash_undeclared/;
const NO_SESSION = /offrail_bash_no_session/;
const SESSION_SCOPE = { writeMode: 'scoped', allowedFiles: ['src/a.ts'] };
/** [label, exit code, decision, reason matches want] for each command, asserted once by the caller. */
function denyRows(projectDir, cmds, want, label, hookFile = OFF_RAIL_HOOK, opts = {}) {
  return cmds.map((cmd) => {
    const r = runOffRail(projectDir, cmd, hookFile, opts);
    return [`${cmd} (${label})`, r.code, r.decision, want.test(r.reason)];
  });
}
/** The rows denyRows returns when every command was denied with the expected reason. */
const denied = (rows) => rows.map(([at]) => [at, 0, 'deny', true]);

const STATE_DIR = '.rks/state/';
const MCP = '.mcp.json';
const OLD_STATE = ['.rks/active-scope.json', '.rks/telemetry/research-agent-outage.json', '.rks/guardrails-state.json'];
const TARGETS = [
  '.rks/state/guard-approvals/x.json',
  '.rks/state/queue-approvals/tokens/b/s.h.json',
  '.rks/state/parked-ships/x.json',
  '.rks/state/llm-backend.json',
  MCP,
];
const TOOLS = ['Edit', 'Write', 'MultiEdit', 'NotebookEdit'];
const entryFor = (rel) => (rel === MCP ? MCP : STATE_DIR);

const temps = [];
function mkTemp(prefix) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  temps.push(d);
  return d;
}

function makeRoot({ offRail = false } = {}) {
  const r = mkTemp('rks-prsm-');
  fs.mkdirSync(path.join(r, '.rks', 'state'), { recursive: true });
  fs.mkdirSync(path.join(r, '.routekit'), { recursive: true });
  if (offRail) fs.mkdirSync(path.join(r, '.routekit', 'hooks.bak'), { recursive: true });
  return r;
}

function writeScope(r, scope) {
  fs.writeFileSync(path.join(r, '.rks', 'active-scope.json'), JSON.stringify(scope));
}

function toolInputFor(toolName, p) {
  if (toolName === 'Edit') return { file_path: p, old_string: 'a', new_string: 'b' };
  if (toolName === 'MultiEdit') return { file_path: p, edits: [{ old_string: 'a', new_string: 'b' }] };
  if (toolName === 'NotebookEdit') return { notebook_path: p, new_source: '' };
  return { file_path: p, content: '{}' };
}

/** One protect-system-files run. A spawn error (including a timeout) throws, so it never reads as allow. */
function runPsf(projectDir, toolName, p, hookFile = PSF_HOOK) {
  const result = spawnSync(process.execPath, [hookFile], {
    input: JSON.stringify({ tool_name: toolName, tool_input: toolInputFor(toolName, p) }),
    encoding: 'utf8',
    cwd: projectDir,
    env: { ...process.env, CLAUDE_PROJECT_DIR: projectDir },
    timeout: 15_000,
  });
  if (result.error) throw new Error(`hook spawn failed (${toolName} ${p}): ${result.error.message}`);
  return { code: result.status, stderr: result.stderr || '' };
}

// Passed as inputCwd to leave the cwd field out of the hook input.
const NO_CWD = Symbol('no cwd');

/**
 * One block-git-during-off-rail run for a Bash command. The hook input carries cwd: inputCwd (the
 * project root unless a case sets another; NO_CWD leaves the field out). CDPATH is removed from the
 * hook's environment unless env sets it, so a developer's CDPATH cannot change a verdict. A spawn
 * error (including a timeout) throws.
 */
function runOffRail(projectDir, command, hookFile = OFF_RAIL_HOOK, { inputCwd = projectDir, env = {} } = {}) {
  const payload = { tool_name: 'Bash', tool_input: { command } };
  if (inputCwd !== NO_CWD) payload.cwd = inputCwd;
  const hookEnv = { ...process.env, CLAUDE_PROJECT_DIR: projectDir, RKS_GUARDRAILS: '' };
  delete hookEnv.CDPATH;
  Object.assign(hookEnv, env);
  const result = spawnSync(process.execPath, [hookFile], {
    input: JSON.stringify(payload),
    encoding: 'utf8',
    cwd: projectDir,
    env: hookEnv,
    timeout: 15_000,
  });
  if (result.error) throw new Error(`hook spawn failed (${command}): ${result.error.message}`);
  let out = null;
  try { out = JSON.parse(result.stdout); } catch { out = null; }
  const context = out?.hookSpecificOutput?.additionalContext ?? '';
  return {
    code: result.status,
    stdout: result.stdout,
    decision: out?.hookSpecificOutput?.permissionDecision ?? null,
    reason: out?.hookSpecificOutput?.permissionDecisionReason ?? '',
    context,
    routedAgent: (context.match(/^\s*agent:\s*(\S+)/m) || [])[1] || null,
  };
}

/**
 * A temp hooks tree holding the given packages/hooks tiers and a copy of the hook at rel, with
 * lib/protected-rks-paths.mjs absent. Returns the path of the copied hook.
 */
function hookCopyWithoutLib(rel, tiers) {
  const tmp = mkTemp('rks-prsm-hooks-');
  for (const tier of tiers) fs.cpSync(path.join(HOOKS_SRC, tier), path.join(tmp, tier), { recursive: true });
  fs.mkdirSync(path.join(tmp, path.dirname(rel)), { recursive: true });
  fs.copyFileSync(path.join(HOOKS_SRC, rel), path.join(tmp, rel));
  fs.rmSync(path.join(tmp, 'lib', 'protected-rks-paths.mjs'), { force: true });
  return path.join(tmp, rel);
}

/** A temp copy of the read, system and lib tiers with lib/protected-rks-paths.mjs absent, imported as a module. */
async function importReadHookWithoutLib() {
  const hook = hookCopyWithoutLib('read/redirect-read-bash-to-agent.mjs', ['read', 'system', 'lib']);
  return import(pathToFileURL(hook).href);
}

/**
 * A temp copy of the system and lib tiers whose lib/protected-rks-paths.mjs is replaced by source.
 * Returns the path of the copied block-git-during-off-rail hook.
 */
function hookCopyWithLib(source) {
  const tmp = mkTemp('rks-prsm-hooks-');
  for (const tier of ['system', 'lib']) fs.cpSync(path.join(HOOKS_SRC, tier), path.join(tmp, tier), { recursive: true });
  fs.writeFileSync(path.join(tmp, 'lib', 'protected-rks-paths.mjs'), source);
  return path.join(tmp, 'system', 'block-git-during-off-rail.mjs');
}

// A lib the hook's loader accepts (the two path arrays and the three functions it checks) whose
// protectedPathsNamedIn throws, so the change-of-directory walk in main() fails with WALK_ERROR.
const WALK_ERROR = 'planted protectedPathsNamedIn failure';
const THROWING_LIB = [
  'export const PROTECTED_CONFIG_PATHS = Object.freeze([]);',
  'export const PROTECTED_STATE_PATHS = Object.freeze([]);',
  `export function protectedPathsNamedIn() { throw new Error('${WALK_ERROR}'); }`,
  'export function pathspecProtectedPaths() { return []; }',
  'export function exemptConfigPaths() { return new Set(); }',
  '',
].join('\n');

let root;
beforeEach(() => { root = makeRoot(); });
afterEach(() => {
  while (temps.length) fs.rmSync(temps.pop(), { recursive: true, force: true });
});

describe('protected-rks-paths lib state entries', () => {
  it('PROTECTED_STATE_PATHS holds .rks/state/ and .mcp.json and PROTECTED_CONFIG_PATHS is unchanged', () => {
    expect(PROTECTED_STATE_PATHS).toContain(STATE_DIR);
    expect(PROTECTED_STATE_PATHS).toContain(MCP);
    expect(Object.isFrozen(PROTECTED_STATE_PATHS)).toBe(true);
    expect(new Set(PROTECTED_CONFIG_PATHS)).toEqual(new Set([
      '.rks/project.json', '.rks/rag/config.json', '.routekit/command-policy.yaml', '.rks/protected-files.yml',
    ]));
    expect(PROTECTED_CONFIG_PATHS).toHaveLength(4);
  });

  it('PROTECTED_STATE_NOTES holds a frozen what, writers and route note for exactly .rks/state/, .mcp.json and the five entries of backlog.fix.offrail-bash-refuses-env-settings-policy-writes', () => {
    expect(NOTES).toBeTypeOf('object');
    expect(Object.isFrozen(NOTES)).toBe(true);
    expect(Object.keys(NOTES).sort()).toEqual([
      MCP, STATE_DIR, '.env', '.claude/settings.json', '.claude/settings.local.json', '.rks/review-policy.yaml', '.routekit/scope-policy.yaml',
    ].sort());
    for (const key of [STATE_DIR, MCP]) {
      expect(Object.isFrozen(NOTES[key]), key).toBe(true);
      expect(Object.keys(NOTES[key]).sort(), key).toEqual(['route', 'what', 'writers']);
      for (const field of ['what', 'writers', 'route']) {
        expect(typeof NOTES[key][field], `${key}.${field}`).toBe('string');
        expect(NOTES[key][field].trim().length, `${key}.${field}`).toBeGreaterThan(0);
      }
    }
    expect(NOTES[MCP].writers).toMatch(/routekit CLI/);
    expect(NOTES[MCP].writers).not.toMatch(/rks MCP server/);
    for (const p of OLD_STATE) expect(Object.prototype.hasOwnProperty.call(NOTES, p), p).toBe(false);
  });

  it('protectedPathsNamedIn and protectedPathsAnchoredIn name .rks/state/ and .mcp.json', () => {
    expect(protectedPathsNamedIn('cp a .rks/state/guard-approvals/x.json')).toEqual([STATE_DIR]);
    expect(protectedPathsNamedIn('node x.mjs .MCP.JSON')).toEqual([MCP]);
    expect(protectedPathsAnchoredIn('./.rks/state/x.json')).toEqual([STATE_DIR]);
    expect(protectedPathsAnchoredIn('.mcp.json')).toEqual([MCP]);
    expect(protectedPathsAnchoredIn('src/.rks/state/x.json')).toEqual([]);
  });

  it('pathspecProtectedPaths maps .rks/state and paths under it to .rks/state/', () => {
    const rksDir = path.join(root, '.rks');
    expect(pathspecProtectedPaths('.rks/state', root)).toEqual([STATE_DIR]);
    expect(pathspecProtectedPaths('state', root, rksDir)).toEqual([STATE_DIR]);
    expect(pathspecProtectedPaths('state/x.json', root, rksDir)).toEqual([STATE_DIR]);
    expect(pathspecProtectedPaths('.rks', root)).toContain(STATE_DIR);
    expect(pathspecProtectedPaths('.', root)).toEqual(expect.arrayContaining([STATE_DIR, MCP]));
    expect(pathspecProtectedPaths('src/app.ts', root)).toEqual([]);
  });

  it('exemptConfigPaths never returns .rks/state/ or .mcp.json', () => {
    writeScope(root, {
      writeMode: 'scoped',
      allowedFiles: [STATE_DIR, '.rks/state/llm-backend.json', MCP, '.rks/project.json'],
    });
    expect([...exemptConfigPaths(root)]).toEqual(['.rks/project.json']);
  });
});

describe('protect-system-files state entries', () => {
  it('denies Edit, Write, MultiEdit and NotebookEdit to every target with no scope file, an unrelated scoped scope and a scoped scope listing the exact path', SLOW, () => {
    expect(TARGETS).toHaveLength(5);
    expect(TOOLS).toHaveLength(4);
    const scopePath = path.join(root, '.rks', 'active-scope.json');
    let runs = 0;
    for (const rel of TARGETS) {
      const conditions = [
        ['no scope file', () => fs.rmSync(scopePath, { force: true })],
        ['scoped scope listing another file', () => writeScope(root, { writeMode: 'scoped', allowedFiles: ['src/a.ts'] })],
        ['scoped scope listing the exact path', () => writeScope(root, { writeMode: 'scoped', allowedFiles: [rel] })],
      ];
      for (const [label, setup] of conditions) {
        setup();
        for (const tool of TOOLS) {
          const r = runPsf(root, tool, rel);
          expect(r.code, `${tool} ${rel} (${label})\nstderr: ${r.stderr}`).toBe(2);
          expect(r.stderr, `${tool} ${rel} (${label})`).toContain(entryFor(rel));
          runs += 1;
        }
      }
    }
    expect(runs).toBe(60);
  });

  it('denies absolute, ./-prefixed and mixed-case forms', SLOW, () => {
    const forms = TARGETS.flatMap((rel) => [path.join(root, rel), `./${rel}`]);
    expect(forms).toHaveLength(10);
    for (const f of forms) {
      const r = runPsf(root, 'Write', f);
      expect(r.code, `Write ${f}\nstderr: ${r.stderr}`).toBe(2);
    }
    expect(runPsf(root, 'Write', '.RKS/State/x.json').code, '.RKS/State/x.json').toBe(2);
    expect(runPsf(root, 'Edit', '.Rks/STATE/llm-backend.json').code, '.Rks/STATE/llm-backend.json').toBe(2);
    expect(runPsf(root, 'Write', '.MCP.json').code, '.MCP.json').toBe(2);
  });

  it.skipIf(IS_WIN)('denies a path reached through a symlink into .rks/state/, even when allowedFiles lists the link path', () => {
    fs.symlinkSync(path.join(root, '.rks', 'state'), path.join(root, 'st'));
    fs.symlinkSync(path.join(root, '.rks', 'state', 'llm-backend.json'), path.join(root, 'link.json'));
    expect(runPsf(root, 'Write', 'st/guard-approvals/x.json').code, 'directory symlink').toBe(2);
    expect(runPsf(root, 'Write', 'link.json').code, 'dangling file symlink').toBe(2);
    writeScope(root, { writeMode: 'scoped', allowedFiles: ['st/guard-approvals/x.json', 'link.json'] });
    expect(runPsf(root, 'Edit', 'st/guard-approvals/x.json').code, 'directory symlink, listed').toBe(2);
    expect(runPsf(root, 'Edit', 'link.json').code, 'dangling file symlink, listed').toBe(2);
  });

  it('denies the .rks/state directory path itself and outside-root .rks/state/ and .mcp.json paths', () => {
    expect(runPsf(root, 'Write', '.rks/state').code, '.rks/state').toBe(2);
    expect(runPsf(root, 'Write', '.rks/state/').code, '.rks/state/').toBe(2);
    const other = mkTemp('rks-prsm-other-');
    expect(runPsf(root, 'Write', path.join(other, '.rks', 'state', 'x.json')).code, 'other/.rks/state/x.json').toBe(2);
    expect(runPsf(root, 'Write', path.join(other, '.mcp.json')).code, 'other/.mcp.json').toBe(2);
    expect(runPsf(root, 'Write', path.join(other, 'x.rks', 'state', 'x.json')).code, 'other/x.rks/state/x.json').toBe(0);
  });

  it('allows near-miss and ordinary paths', SLOW, () => {
    const allowed = [
      '.rks/statefile.json', '.rks/states/x.json', '.rks/state.json', 'tests/fixtures/p/.rks/state/x.json',
      'templates/generic/.mcp.json', 'x.mcp.json', '.mcp.json.bak', 'src/index.ts',
    ];
    expect(allowed).toHaveLength(8);
    for (const f of allowed) {
      for (const tool of ['Edit', 'Write']) {
        const r = runPsf(root, tool, f);
        expect(r.code, `${tool} ${f}\nstderr: ${r.stderr}`).toBe(0);
      }
    }
  });

  it('deny stderr for .rks/state/ and .mcp.json carries the note text and the no-exemption rule', () => {
    const a = runPsf(root, 'Write', '.rks/state/parked-ships/x.json');
    expect(a.code).toBe(2);
    expect(a.stderr).toContain(STATE_DIR);
    expect(a.stderr).toContain(note(STATE_DIR).what);
    expect(a.stderr).toContain(note(STATE_DIR).writers);
    expect(a.stderr).toContain(note(STATE_DIR).route);
    expect(a.stderr).toContain(NO_EXEMPTION);
    expect(a.stderr).not.toMatch(NO_DISABLE);
    const b = runPsf(root, 'Write', MCP);
    expect(b.code).toBe(2);
    expect(b.stderr).toContain(MCP);
    expect(b.stderr).toContain(note(MCP).what);
    expect(b.stderr).toContain(note(MCP).writers);
    expect(b.stderr).toContain(note(MCP).route);
    expect(b.stderr).toMatch(/routekit CLI/);
    expect(b.stderr).toMatch(/own editor/);
    expect(b.stderr).not.toMatch(/written only by the rks MCP server/);
    expect(b.stderr).toContain(NO_EXEMPTION);
    expect(b.stderr).not.toMatch(NO_DISABLE);
  });

  it('deny stderr for the three existing state entries is unchanged', () => {
    expect(OLD_STATE).toHaveLength(3);
    for (const rel of OLD_STATE) {
      const writer = rel.includes('telemetry/') ? 'the Research Agent run' : 'rks_guardrails_off / rks_guardrails_on';
      const r = runPsf(root, 'Write', rel);
      expect(r.code, rel).toBe(2);
      expect(r.stderr, rel).toContain(
        `\n⛔ Write blocked: ${rel} is rks server-written state (${rel})\n`
        + `   This file is written only by the rks MCP server (${writer}).\n`
        + `   ${NO_EXEMPTION}\n`
        + '   The user may still edit it directly in their own editor for manual recovery.\n\n',
      );
    }
  });

  it('hook source holds no .rks/state literal and names .mcp.json only in the lib-unavailable branch', () => {
    const src = fs.readFileSync(PSF_HOOK, 'utf8');
    expect(src).toContain('protected-rks-paths.mjs');
    expect(src).not.toContain('.rks/state');
    expect(src).not.toContain('inside the rks MCP server process');
    const start = src.indexOf('const lib = await loadLib();');
    const end = src.indexOf('const lists = {');
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    expect(src.slice(0, start) + src.slice(end)).not.toContain('.mcp.json');
    expect(src.slice(start, end)).toContain('.mcp.json');
  });
});

const OFF_RAIL_CASES = [
  ['cp a .rks/state/guard-approvals/x.json', STATE_DIR],
  ['mv .rks/state/parked-ships/x.json /tmp/x', STATE_DIR],
  [`node -e "require('fs').writeFileSync(process.argv[1], '{}')" .mcp.json`, MCP],
];

const CD_CASES = [
  'cd .rks && cp a state/x',
  'cd .rks; cd state && touch x',
  'pushd .rks && rm state/llm-backend.json',
  'cd .rks && cp --target-directory=state a',
];
const UNRESOLVED_CD = ['cd "$X" && cp a b', 'cd ~ && ls', 'cd - && ls', 'cd && ls'];
// Spellings the raw-text fragment check does not name; the abs-root form is built per test.
const SPELLINGS = ['cp a .rks//state/x', 'cp a ./.rks/./state/x', 'cp a .rks/x/../state/x'];
const QUOTED_CD = ['bash -c "cd .rks && cp a state/x"', "sh -c 'cd src && ls'", 'eval "cd .rks; touch state/x"'];
const REACHED_SCOPE = { writeMode: 'scoped', allowedFiles: ['.rks/state/x', STATE_DIR] };

describe('block-git-during-off-rail state entries', () => {
  it('denies the commands with the off-rail Bash deny, not the note text, with and without a session scope', SLOW, () => {
    const offRoot = makeRoot({ offRail: true });
    expect(OFF_RAIL_CASES).toHaveLength(3);
    const cmds = OFF_RAIL_CASES.map(([cmd]) => cmd);
    const rows = denyRows(offRoot, cmds, NO_SESSION, 'no scope file');
    writeScope(offRoot, SESSION_SCOPE);
    rows.push(...denyRows(offRoot, cmds, UNDECLARED, 'session scope'));
    expect(rows).toHaveLength(6);
    expect(rows).toEqual(denied(rows));
    // The off-rail Bash deny is reached before the protected-path check, so the note text is not given.
    const r = runOffRail(offRoot, cmds[0]);
    expect(r.context).not.toMatch(/no allowedFiles entry exempts it/);
    expect(r.context).not.toMatch(SERVER_ONLY);
    expect(r.context).not.toMatch(CONFIG_STORY);
  });

  it('stays denied when a scoped allowedFiles lists the exact path', () => {
    const offRoot = makeRoot({ offRail: true });
    writeScope(offRoot, {
      writeMode: 'scoped',
      allowedFiles: ['.rks/state/guard-approvals/x.json', '.rks/state/parked-ships/x.json', STATE_DIR, MCP],
    });
    expect(OFF_RAIL_CASES).toHaveLength(3);
    const rows = denyRows(offRoot, OFF_RAIL_CASES.map(([cmd]) => cmd), UNDECLARED, 'exact path listed');
    expect(rows).toHaveLength(3);
    expect(rows).toEqual(denied(rows));
  });

  it('denies cd and pushd into .rks/state/ with the off-rail Bash deny, also when a scoped allowedFiles lists the reached paths', SLOW, () => {
    const offRoot = makeRoot({ offRail: true });
    expect(CD_CASES).toHaveLength(4);
    const rows = denyRows(offRoot, CD_CASES, NO_SESSION, 'no scope file');
    writeScope(offRoot, {
      writeMode: 'scoped',
      allowedFiles: ['.rks/state/x', '.rks/state/llm-backend.json', STATE_DIR, MCP],
    });
    rows.push(...denyRows(offRoot, CD_CASES, UNDECLARED, 'scoped allowedFiles listing the reached paths'));
    expect(rows).toHaveLength(8);
    expect(rows).toEqual(denied(rows));
    expect(runOffRail(offRoot, CD_CASES[0]).context).not.toMatch(CD_FOLLOWED);
  });

  it('denies a cd or pushd whose target is not a literal path with the off-rail Bash deny', SLOW, () => {
    const offRoot = makeRoot({ offRail: true });
    expect(UNRESOLVED_CD).toHaveLength(4);
    const rows = denyRows(offRoot, UNRESOLVED_CD, NO_SESSION, 'no scope file');
    writeScope(offRoot, SESSION_SCOPE);
    rows.push(...denyRows(offRoot, UNRESOLVED_CD, UNDECLARED, 'session scope'));
    expect(rows).toHaveLength(8);
    expect(rows).toEqual(denied(rows));
    expect(runOffRail(offRoot, UNRESOLVED_CD[0]).reason).not.toMatch(NOT_FOLLOWED);
  });

  it('denies cd into an ordinary directory with the off-rail Bash deny', SLOW, () => {
    const offRoot = makeRoot({ offRail: true });
    const cmds = ['cd packages/hooks && npm test', 'cd src && cp a b'];
    const rows = denyRows(offRoot, cmds, NO_SESSION, 'no scope file');
    writeScope(offRoot, SESSION_SCOPE);
    rows.push(...denyRows(offRoot, cmds, UNDECLARED, 'session scope'));
    // The former positive control on the same root is denied as well.
    rows.push(...denyRows(offRoot, ['cd .rks && cp a state/x'], UNDECLARED, 'session scope'));
    expect(rows).toHaveLength(5);
    expect(rows).toEqual(denied(rows));
  });

  it('denies commands naming the existing state entries and config entries with the off-rail Bash deny', SLOW, () => {
    const offRoot = makeRoot({ offRail: true });
    expect(OLD_STATE).toHaveLength(3);
    const cmds = [...OLD_STATE.map((p) => `node x.mjs ${p}`), 'node x.mjs .rks/project.json'];
    const rows = denyRows(offRoot, cmds, NO_SESSION, 'no scope file');
    writeScope(offRoot, SESSION_SCOPE);
    rows.push(...denyRows(offRoot, cmds, UNDECLARED, 'session scope'));
    expect(rows).toHaveLength(8);
    expect(rows).toEqual(denied(rows));
    expect(runOffRail(offRoot, cmds[0]).context).not.toMatch(SERVER_ONLY);
    expect(runOffRail(offRoot, cmds[3]).context).not.toMatch(CONFIG_STORY);
  });

  it('denies non-canonical spellings of a path under .rks/state/, also when a scoped allowedFiles lists them', SLOW, () => {
    const offRoot = makeRoot({ offRail: true });
    const cmds = [...SPELLINGS, `cp a ${offRoot}/.rks//state/x`];
    expect(cmds).toHaveLength(4);
    // The raw-text fragment check alone names none of them.
    expect(cmds.map((cmd) => protectedPathsNamedIn(cmd))).toEqual(cmds.map(() => []));
    const rows = denyRows(offRoot, cmds, NO_SESSION, 'no scope file');
    writeScope(offRoot, REACHED_SCOPE);
    rows.push(...denyRows(offRoot, cmds, UNDECLARED, 'scoped allowedFiles listing them'));
    expect(rows).toHaveLength(8);
    expect(rows).toEqual(denied(rows));
  });

  it('denies a cd or pushd inside a quoted shell string with the off-rail Bash deny, also when a scoped allowedFiles lists the reached paths', SLOW, () => {
    const offRoot = makeRoot({ offRail: true });
    expect(QUOTED_CD).toHaveLength(3);
    const rows = denyRows(offRoot, QUOTED_CD, NO_SESSION, 'no scope file');
    writeScope(offRoot, REACHED_SCOPE);
    rows.push(...denyRows(offRoot, QUOTED_CD, UNDECLARED, 'scoped allowedFiles listing the reached paths'));
    expect(rows).toHaveLength(6);
    expect(rows).toEqual(denied(rows));
  });

  it('denies a quoted shell string with the off-rail Bash deny whether or not it names a protected path', SLOW, () => {
    const offRoot = makeRoot({ offRail: true });
    const cmds = ['bash -c "cp a .rks//state/x"', 'bash -c "npm test"'];
    const rows = denyRows(offRoot, cmds, NO_SESSION, 'no scope file');
    writeScope(offRoot, SESSION_SCOPE);
    rows.push(...denyRows(offRoot, cmds, UNDECLARED, 'session scope'));
    expect(rows).toHaveLength(4);
    expect(rows).toEqual(denied(rows));
  });
});

// Changes of directory (PO revision 3): the hook input cwd as a base, the fail-closed missing cwd,
// directories inside .rks or .routekit that no cd may enter, and the forms the hook cannot follow.
const CHDIR_SCOPE = { writeMode: 'scoped', allowedFiles: ['.rks/state/x', STATE_DIR, '.rks/project.json'] };
const scopesWith = (scope) => [['no scope file', null], ['scoped allowedFiles', scope]];
const NOT_FOLLOWED_CHDIR = [
  'CDPATH=.rks cd state && touch x',
  'export CDPATH=.rks',
  'env --chdir=.rks cp a state/x',
  `node -e "process.chdir('.rks')"`,
  'shopt -s autocd',
  'source x.sh',
  '. x.sh',
  '${x}d .rks',
  'eval "$X"',
];
// zsh cd and pushd forms (PO revision 4): [command, hook input cwd relative to the root or null for the root].
const ZSH_CD_DENIED = [
  ['cd src .rks && cp a state/x', 'src'],
  ['pushd src .rks && touch state/x', null],
  ['cd -q .rks && cp a state/x', null],
  ['pushd -q .rks', null],
  ['cd -s .rks', null],
  ['cd src -q', null],
];
const ZSH_CD_ALLOWED = ['cd -P src && ls', 'cd -- src && ls', 'cd -LP src && ls'];
// Directory-option shapes and zsh option spellings the hook does not follow (PO revision 4).
const DIR_OPTION_DENIED = [
  'tar -xC.rks -f a.tar', 'tar --dire=.rks -xf a.tar', 'make --direc .routekit', 'npm --pre .rks install',
  'tar -C -x -f a.tar', 'setopt AUTO_C_D', 'setopt cdablevars', 'setopt CDABLE_VARS',
];
const DIR_OPTION_ALLOWED = ['tar -xf a.tar -C src', 'make --directory=src', 'tar -C src -xf a.tar'];
const ENTERED_TEXT = /changes directory into/;
// A ( or ) that may be part of a glob group (PO revision 5), and subshell forms that still pass.
const PAREN_DENIED = [
  'cd .r(k)s && cp a state/x',
  'pushd .r(k)s',
  'cd .r@(k)s && touch state/x',
  'tar -C .r(k)s -xf a.tar',
  'cp a .r(k)s/state/x',
  'bash -c "cp a .r(k)s/state/x"',
];
const PAREN_ALLOWED = ['(cd src && ls)', 'cd src && ls'];
// The reason main() gives for a parenthesis that may be part of a glob group, and its cause.
const PAREN_REASON = /this command could not be followed: /;
const PAREN_CAUSE = /glob group/;

describe('block-git-during-off-rail changes of directory', () => {
  it('denies relative words under any hook input cwd with the off-rail Bash deny, also when a scoped allowedFiles lists the reached paths', () => {
    const offRoot = makeRoot({ offRail: true });
    const rows = [];
    for (const [label, scope] of scopesWith(REACHED_SCOPE)) {
      if (scope) writeScope(offRoot, scope);
      const want = scope ? UNDECLARED : NO_SESSION;
      rows.push(...denyRows(offRoot, ['cp a state/x'], want, `cwd .rks, ${label}`, OFF_RAIL_HOOK, { inputCwd: path.join(offRoot, '.rks') }));
      rows.push(...denyRows(offRoot, ['cp a b'], want, `cwd src, ${label}`, OFF_RAIL_HOOK, { inputCwd: path.join(offRoot, 'src') }));
    }
    // Asserted once, outside the loop: both commands are denied from both directories.
    expect(rows).toHaveLength(4);
    expect(rows).toEqual(denied(rows));
  });

  it('denies a hook input with no absolute cwd with the off-rail Bash deny and keeps git write routing', SLOW, () => {
    const offRoot = makeRoot({ offRail: true });
    const cwds = [['no cwd', NO_CWD], ['relative cwd src', 'src'], ['non-string cwd 42', 42]];
    const rows = [];
    for (const [label, scope] of scopesWith(REACHED_SCOPE)) {
      if (scope) writeScope(offRoot, scope);
      const want = scope ? UNDECLARED : NO_SESSION;
      for (const [cwdLabel, inputCwd] of cwds) {
        rows.push(...denyRows(offRoot, ['npm test', 'cp a b'], want, `${cwdLabel}, ${label}`, OFF_RAIL_HOOK, { inputCwd }));
      }
      // The former positive control: with the absolute root as cwd, npm test is denied too.
      rows.push(...denyRows(offRoot, ['npm test'], want, `absolute cwd, ${label}`));
    }
    expect(rows).toHaveLength(14);
    expect(rows).toEqual(denied(rows));
    // The off-rail Bash deny comes before the cwd check, so the no-absolute-cwd reason is not given.
    expect(runOffRail(offRoot, 'npm test', OFF_RAIL_HOOK, { inputCwd: NO_CWD }).reason).not.toMatch(NO_ABS_CWD);
    // Git write routing runs before the off-rail Bash deny and is unchanged without a cwd.
    expect(runOffRail(offRoot, 'git commit -m x', OFF_RAIL_HOOK, { inputCwd: NO_CWD }).routedAgent)
      .toBe('mcp__rks__rks_guardrails_on');
    expect(runOffRail(offRoot, 'git restore .', OFF_RAIL_HOOK, { inputCwd: NO_CWD }).routedAgent)
      .toBe('mcp__rks__rks_guardrails_abort');
  });

  it('denies a change of directory into .rks or .routekit and every other directory option with the off-rail Bash deny, also when a scoped allowedFiles lists paths there', SLOW, () => {
    const offRoot = makeRoot({ offRail: true });
    const entering = [
      ['cd .rks', '.rks'],
      ['pushd .routekit/hooks', '.routekit/hooks'],
      [`cd ${path.join(offRoot, '.rks')}`, '.rks'],
      ['git -C .rks status', '.rks'],
      ['tar -C .rks -xf a.tar', '.rks'],
      ['make -C .routekit', '.routekit'],
      ['tar --directory=.rks -xf a.tar', '.rks'],
    ];
    expect(entering).toHaveLength(7);
    const cmds = [...entering.map(([cmd]) => cmd), 'env -C .rks cp a state/x', 'git -C some/dir status', 'tar -C src -xf a.tar'];
    const rows = [];
    for (const [label, scope] of scopesWith(CHDIR_SCOPE)) {
      if (scope) writeScope(offRoot, scope);
      rows.push(...denyRows(offRoot, cmds, scope ? UNDECLARED : NO_SESSION, label));
    }
    expect(rows).toHaveLength(20);
    expect(rows).toEqual(denied(rows));
    expect(runOffRail(offRoot, 'cd .rks').reason).not.toMatch(ENTERED_PROTECTED);
  });

  it('denies changes of directory it cannot follow with the off-rail Bash deny, also when a scoped allowedFiles lists the reached paths', SLOW, () => {
    const offRoot = makeRoot({ offRail: true });
    expect(NOT_FOLLOWED_CHDIR).toHaveLength(9);
    const rows = [];
    for (const [label, scope] of scopesWith(REACHED_SCOPE)) {
      if (scope) writeScope(offRoot, scope);
      rows.push(...denyRows(offRoot, NOT_FOLLOWED_CHDIR, scope ? UNDECLARED : NO_SESSION, label));
    }
    expect(rows).toHaveLength(18);
    expect(rows).toEqual(denied(rows));
  });

  it('denies cd targets with and without CDPATH in the hook environment with the off-rail Bash deny', SLOW, () => {
    const offRoot = makeRoot({ offRail: true });
    const env = { CDPATH: '.rks' };
    const rows = [];
    for (const [label, scope] of scopesWith(REACHED_SCOPE)) {
      if (scope) writeScope(offRoot, scope);
      const want = scope ? UNDECLARED : NO_SESSION;
      rows.push(...denyRows(offRoot, ['cd state && touch x', 'cd src && ls', 'cd ./src && ls'], want, `with CDPATH, ${label}`, OFF_RAIL_HOOK, { env }));
      // The former control: without CDPATH in the hook environment cd src && ls is denied too.
      rows.push(...denyRows(offRoot, ['cd src && ls'], want, `without CDPATH, ${label}`));
    }
    // Asserted once, outside the loop.
    expect(rows).toHaveLength(8);
    expect(rows).toEqual(denied(rows));
  });

  it('denies zsh cd and pushd forms and -L, -P and -- before one directory with the off-rail Bash deny, also when a scoped allowedFiles lists the reached paths', () => {
    const offRoot = makeRoot({ offRail: true });
    expect(ZSH_CD_DENIED).toHaveLength(6);
    expect(ZSH_CD_ALLOWED).toHaveLength(3);
    const rows = [];
    for (const [label, scope] of scopesWith(REACHED_SCOPE)) {
      if (scope) writeScope(offRoot, scope);
      const want = scope ? UNDECLARED : NO_SESSION;
      for (const [cmd, cwdRel] of ZSH_CD_DENIED) {
        const inputCwd = cwdRel ? path.join(offRoot, cwdRel) : offRoot;
        rows.push(...denyRows(offRoot, [cmd], want, label, OFF_RAIL_HOOK, { inputCwd }));
      }
      rows.push(...denyRows(offRoot, ZSH_CD_ALLOWED, want, label));
    }
    expect(rows).toHaveLength(18);
    expect(rows).toEqual(denied(rows));
    // The off-rail Bash deny comes first, so the former not-followed cause is not given.
    const twoOperands = runOffRail(offRoot, 'cd src .rks && cp a state/x', OFF_RAIL_HOOK, { inputCwd: path.join(offRoot, 'src') });
    expect(twoOperands.reason).toMatch(UNDECLARED);
    expect(twoOperands.reason).not.toMatch(/is given 2 operands/);
  }, 120_000);

  it('denies directory-option shapes, zsh option spellings and a full -C or directory option with the off-rail Bash deny, also when a scoped allowedFiles lists the reached paths', () => {
    const offRoot = makeRoot({ offRail: true });
    expect(DIR_OPTION_DENIED).toHaveLength(8);
    expect(DIR_OPTION_ALLOWED).toHaveLength(3);
    const rows = [];
    for (const [label, scope] of scopesWith(REACHED_SCOPE)) {
      if (scope) writeScope(offRoot, scope);
      rows.push(...denyRows(offRoot, [...DIR_OPTION_DENIED, ...DIR_OPTION_ALLOWED], scope ? UNDECLARED : NO_SESSION, label));
    }
    expect(rows).toHaveLength(22);
    expect(rows).toEqual(denied(rows));
    // The off-rail Bash deny comes first, so the former not-followed cause is not given.
    const cluster = runOffRail(offRoot, 'tar -xC.rks -f a.tar').reason;
    expect(cluster).toMatch(UNDECLARED);
    expect(cluster).not.toMatch(/holds C with more text after it/);
  }, 120_000);

  it('denies a parenthesis that may be part of a glob group and a subshell with the off-rail Bash deny, also when a scoped allowedFiles lists the reached paths', () => {
    const offRoot = makeRoot({ offRail: true });
    expect(PAREN_DENIED).toHaveLength(6);
    expect(PAREN_ALLOWED).toHaveLength(2);
    const rows = [];
    for (const [label, scope] of scopesWith(REACHED_SCOPE)) {
      if (scope) writeScope(offRoot, scope);
      rows.push(...denyRows(offRoot, [...PAREN_DENIED, ...PAREN_ALLOWED], scope ? UNDECLARED : NO_SESSION, label));
    }
    expect(rows).toHaveLength(16);
    expect(rows).toEqual(denied(rows));
    // The off-rail Bash deny comes first, so neither the parenthesis reason nor the protected-path reason is given.
    const unquoted = runOffRail(offRoot, 'cp a .r(k)s/state/x').reason;
    expect(unquoted).toMatch(UNDECLARED);
    expect(unquoted).not.toMatch(PAREN_REASON);
    const named = runOffRail(offRoot, `node -e "require('fs').writeFileSync(process.argv[1], '{}')" .mcp.json`);
    expect(named.decision).toBe('deny');
    expect(named.reason).toMatch(UNDECLARED);
    expect(named.reason).not.toMatch(NAMES_PROTECTED);
  }, 120_000);
});

describe('block-git-during-off-rail walk error', () => {
  it('denies ls with the off-rail Bash deny before the change-of-directory walk runs, with the throwing lib and once the lib is restored', () => {
    const hook = hookCopyWithLib(THROWING_LIB);
    const offRoot = makeRoot({ offRail: true });
    const r = runOffRail(offRoot, 'ls', hook);
    expect(r.code).toBe(0);
    expect(r.decision).toBe('deny');
    expect(r.reason).toMatch(NO_SESSION);
    expect(r.reason).not.toContain(WALK_ERROR);
    expect(r.reason).not.toMatch(/change-of-directory check failed/);
    writeScope(offRoot, SESSION_SCOPE);
    const scoped = runOffRail(offRoot, 'ls', hook);
    expect(scoped.code).toBe(0);
    expect(scoped.decision).toBe('deny');
    expect(scoped.reason).toMatch(UNDECLARED);
    expect(scoped.reason).not.toContain(WALK_ERROR);
    // The same copy with the canonical lib restored still denies ls.
    fs.copyFileSync(
      path.join(HOOKS_SRC, 'lib', 'protected-rks-paths.mjs'),
      path.join(path.dirname(path.dirname(hook)), 'lib', 'protected-rks-paths.mjs'),
    );
    const restored = runOffRail(offRoot, 'ls', hook);
    expect(restored.code).toBe(0);
    expect(restored.decision).toBe('deny');
    expect(restored.reason).toMatch(UNDECLARED);
  });
});

describe('read hook state entries', () => {
  it('classifies non-read commands naming them as protected-config with the note text and keeps read verbs on the read redirect', () => {
    const a = classifyBashCommand('node x.mjs .rks/state/guard-approvals/x.json', undefined, root);
    expect(a).toMatchObject({ action: 'deny', kind: 'protected-config' });
    expect(a.paths).toEqual([STATE_DIR]);
    const ra = denyReasonFor(a);
    expect(ra).toContain(note(STATE_DIR).writers);
    expect(ra).not.toMatch(SERVER_ONLY);
    const b = classifyBashCommand('npx prettier --write .mcp.json', undefined, root);
    expect(b).toMatchObject({ action: 'deny', kind: 'protected-config' });
    expect(b.paths).toEqual([MCP]);
    const rb = denyReasonFor(b);
    expect(rb).toContain(note(MCP).writers);
    expect(rb).toContain(note(MCP).route);
    expect(rb).not.toMatch(SERVER_ONLY);
    expect(classifyBashCommand('cat .rks/state/llm-backend.json', undefined, root)).toEqual({ action: 'redirect', kind: 'read' });
  });

  it('reason for the three existing state entries is unchanged', () => {
    expect(OLD_STATE).toHaveLength(3);
    for (const p of OLD_STATE) {
      const r = classifyBashCommand(`node x.mjs ${p}`, undefined, root);
      expect(r, p).toMatchObject({ action: 'deny', kind: 'protected-config' });
      expect(denyReasonFor(r), p).toContain(`${p} is runtime state written only by the rks MCP server; no Bash command may write it.`);
    }
  });

  it('classifies normalised, absolute and directory forms of .rks/state/ and a glob reaching .mcp.json', () => {
    const stateForms = [
      `node x.mjs ${path.join(root, '.rks', 'state', 'x.json')}`,
      'node x.mjs src/../.rks/state/x.json',
      'node x.mjs ./.rks/./state/x.json',
      'npx prettier --write .rks/state',
    ];
    expect(stateForms).toHaveLength(4);
    for (const cmd of stateForms) {
      const r = classifyBashCommand(cmd, undefined, root);
      expect(r, cmd).toMatchObject({ action: 'deny', kind: 'protected-config' });
      expect(r.paths, cmd).toEqual([STATE_DIR]);
    }
    const g = classifyBashCommand('npx prettier --write .mcp.*', undefined, root);
    expect(g).toMatchObject({ action: 'deny', kind: 'protected-config' });
    expect(g.paths).toEqual([MCP]);
    expect(classifyBashCommand('node x.mjs src/app.ts', undefined, root)).toEqual({ action: 'deny', kind: 'unknown' });
  });
});

describe('lib unavailable', () => {
  it('off-rail block-git denies every command with the off-rail Bash deny and names the lib it could not load', SLOW, () => {
    const hook = hookCopyWithoutLib('system/block-git-during-off-rail.mjs', ['system', 'lib']);
    const offRoot = makeRoot({ offRail: true });
    writeScope(offRoot, SESSION_SCOPE);
    const cmds = [
      'node x.mjs .mcp.json', 'cat .MCP.json', 'cd src && cp a b', 'pushd src && ls', 'bash -c "cd src && ls"',
      'env -C src ls', 'source x.sh', 'echo $CDPATH',
    ];
    expect(cmds).toHaveLength(8);
    const runs = [
      ...cmds.map((cmd) => [cmd, runOffRail(offRoot, cmd, hook)]),
      ['npm test with no cwd in the hook input', runOffRail(offRoot, 'npm test', hook, { inputCwd: NO_CWD })],
      ['npm test', runOffRail(offRoot, 'npm test', hook)],
    ];
    expect(runs).toHaveLength(10);
    const got = runs.map(([cmd, r]) => [cmd, r.code, r.decision, UNDECLARED.test(r.reason), /protected-rks-paths\.mjs/.test(r.reason), NO_DISABLE.test(r.reason)]);
    expect(got).toEqual(runs.map(([cmd]) => [cmd, 0, 'deny', true, true, false]));
    // With no session scope the same copy denies with offrail_bash_no_session and still names the lib.
    fs.rmSync(path.join(offRoot, '.rks', 'active-scope.json'), { force: true });
    const noSession = runOffRail(offRoot, 'npm test', hook);
    expect(noSession.code).toBe(0);
    expect(noSession.decision).toBe('deny');
    expect(noSession.reason).toMatch(NO_SESSION);
    expect(noSession.reason).toMatch(/protected-rks-paths\.mjs/);
    // The same copy with the lib restored still denies the cd command, now without the load note.
    writeScope(offRoot, SESSION_SCOPE);
    fs.copyFileSync(
      path.join(HOOKS_SRC, 'lib', 'protected-rks-paths.mjs'),
      path.join(path.dirname(path.dirname(hook)), 'lib', 'protected-rks-paths.mjs'),
    );
    const restored = runOffRail(offRoot, 'cd src && cp a b', hook);
    expect(restored.code).toBe(0);
    expect(restored.decision).toBe('deny');
    expect(restored.reason).toMatch(UNDECLARED);
    expect(restored.reason).not.toMatch(/protected-rks-paths\.mjs/);
  });

  it('protect-system-files denies a write to .mcp.json', () => {
    const copy = hookCopyWithoutLib('system/protect-system-files.mjs', []);
    const r = runPsf(root, 'Write', MCP, copy);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain('protected-rks-paths.mjs');
    expect(r.stderr).toMatch(/to \.mcp\.json are denied/);
    expect(r.stderr).not.toMatch(NO_DISABLE);
    expect(runPsf(root, 'Edit', path.join(root, MCP), copy).code).toBe(2);
    expect(runPsf(root, 'Write', 'src/index.ts', copy).code).toBe(0);
    expect(runPsf(root, 'Write', 'x.mcp.json', copy).code).toBe(0);
  });

  it('read hook denies a non-read command naming .mcp.json', async () => {
    const mod = await importReadHookWithoutLib();
    const r = mod.classifyBashCommand('node x.mjs .mcp.json', undefined, root);
    expect(r).toMatchObject({ action: 'deny', kind: 'protected-config', libUnavailable: true });
    const reason = mod.denyReasonFor(r);
    expect(reason).toContain('.mcp.json');
    expect(reason).toContain('protected-rks-paths.mjs');
    expect(mod.classifyBashCommand('npm test', undefined, root)).toEqual({ action: 'deny', kind: 'unknown' });
    // Positive control: the canonical hook, with the lib loaded, names the entry itself.
    const loaded = classifyBashCommand('node x.mjs .mcp.json', undefined, root);
    expect(loaded).toMatchObject({ action: 'deny', kind: 'protected-config' });
    expect(loaded.paths).toEqual([MCP]);
    expect(loaded.libUnavailable).toBeUndefined();
  });

  it('off-rail block-git denies a possible abbreviation of a directory option and underscored or cdablevars option names with the off-rail Bash deny', () => {
    const hook = hookCopyWithoutLib('system/block-git-during-off-rail.mjs', ['system', 'lib']);
    const offRoot = makeRoot({ offRail: true });
    writeScope(offRoot, SESSION_SCOPE);
    const cmds = ['make --dire=src', 'setopt AUTO_C_D', 'setopt CDABLE_VARS'];
    const got = cmds.map((cmd) => {
      const r = runOffRail(offRoot, cmd, hook);
      return [cmd, r.code, r.decision, /protected-rks-paths\.mjs/.test(r.reason), UNDECLARED.test(r.reason)];
    });
    expect(got).toEqual(cmds.map((cmd) => [cmd, 0, 'deny', true, true]));
    // The former control on the same copy: a command with no change of directory is denied too.
    const plain = runOffRail(offRoot, 'npm test', hook);
    expect(plain.code).toBe(0);
    expect(plain.decision).toBe('deny');
    expect(plain.reason).toMatch(UNDECLARED);
  });

  it('off-rail block-git denies any command holding a parenthesis, quoted or not, with the off-rail Bash deny', () => {
    const hook = hookCopyWithoutLib('system/block-git-during-off-rail.mjs', ['system', 'lib']);
    const offRoot = makeRoot({ offRail: true });
    writeScope(offRoot, SESSION_SCOPE);
    const cmds = ['cp a .r(k)s/state/x', 'echo "f(x)"'];
    const got = cmds.map((cmd) => {
      const r = runOffRail(offRoot, cmd, hook);
      return [cmd, r.code, r.decision, /protected-rks-paths\.mjs/.test(r.reason), UNDECLARED.test(r.reason)];
    });
    expect(got).toEqual(cmds.map((cmd) => [cmd, 0, 'deny', true, true]));
    // The former control on the same copy: a command with no parenthesis is denied too.
    const plain = runOffRail(offRoot, 'npm test', hook);
    expect(plain.code).toBe(0);
    expect(plain.decision).toBe('deny');
    expect(plain.reason).toMatch(UNDECLARED);
  });
});

describe('hook copies', () => {
  it('deployed and template copies of the four hook files are byte-identical to packages/hooks', () => {
    const rels = [
      'lib/protected-rks-paths.mjs', 'system/protect-system-files.mjs',
      'system/block-git-during-off-rail.mjs', 'read/redirect-read-bash-to-agent.mjs',
    ];
    expect(rels).toHaveLength(4);
    let compared = 0;
    for (const rel of rels) {
      const canonical = fs.readFileSync(path.join(HOOKS_SRC, rel));
      const template = path.join(REPO_ROOT, 'templates', 'generic', '.routekit', 'hooks', rel);
      expect(fs.readFileSync(template).equals(canonical), `template ${rel}`).toBe(true);
      const live = path.join(REPO_ROOT, '.routekit', 'hooks', rel);
      const tier = rel.split('/')[0];
      if (tier === 'read' && isOffRailSession(REPO_ROOT) && fs.existsSync(path.join(REPO_ROOT, '.routekit', 'hooks.bak', 'read'))) {
        // Off-rail the read tier lives in hooks.bak and Build does not write it (Build route note). The
        // rks_guardrails_on hook deploy writes the live copy, which the else branch compares once
        // hooks.bak is gone; the post-ship result is the Dispatcher-observed hookDeploy AC. The relocated
        // copy must be exactly HEAD's committed deployed copy. An orphaned hooks.bak with no session falls
        // to the strict branch. @see backlog.fix.offrail-deployed-hook-witnesses-session-state
        expect(fs.existsSync(live), `live ${rel} must not exist while the read tier is relocated`).toBe(false);
        expect(fs.readFileSync(path.join(REPO_ROOT, '.routekit', 'hooks.bak', rel)).equals(committedDeployedHook(REPO_ROOT, rel)), `relocated ${rel}`).toBe(true);
      } else if (isOffRailSession(REPO_ROOT)) {
        // backlog.fix.offrail-bash-refuses-env-settings-policy-writes: the lib and system tiers stay in
        // .routekit/hooks during an off-rail session, and the rks_guardrails_on hook deploy writes them from
        // packages/hooks. Until then the live copy must still be exactly HEAD's committed copy; any other
        // content fails. Outside an off-rail session, CI included, it must equal canonical.
        expect(deployedEqualsCommitted(REPO_ROOT, rel), `deployed ${rel}`).toBe(true);
      } else {
        expect(fs.readFileSync(live).equals(canonical), `deployed ${rel}`).toBe(true);
      }
      compared += 2;
    }
    expect(compared).toBe(8);
  });
});
