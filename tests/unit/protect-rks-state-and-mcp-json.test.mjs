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
import { isOffRailSession, deployedEqualsCanonicalOrCommitted } from '../helpers/off-rail-deployed-hooks.mjs';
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
  it('denies the commands with the note text, not the server-only or config-story text', () => {
    const offRoot = makeRoot({ offRail: true });
    expect(OFF_RAIL_CASES).toHaveLength(3);
    for (const [cmd, entry] of OFF_RAIL_CASES) {
      const r = runOffRail(offRoot, cmd);
      expect(r.code, cmd).toBe(0);
      expect(r.decision, cmd).toBe('deny');
      expect(r.reason, cmd).toContain(entry);
      expect(r.context, cmd).toContain(note(entry).what);
      expect(r.context, cmd).toContain(note(entry).writers);
      expect(r.context, cmd).toContain(note(entry).route);
      expect(r.context, cmd).toMatch(/no allowedFiles entry exempts it/);
      expect(r.context, cmd).not.toMatch(SERVER_ONLY);
      expect(r.context, cmd).not.toMatch(CONFIG_STORY);
    }
  });

  it('stays denied when a scoped allowedFiles lists the exact path', () => {
    const offRoot = makeRoot({ offRail: true });
    writeScope(offRoot, {
      writeMode: 'scoped',
      allowedFiles: ['.rks/state/guard-approvals/x.json', '.rks/state/parked-ships/x.json', STATE_DIR, MCP],
    });
    expect(OFF_RAIL_CASES).toHaveLength(3);
    for (const [cmd, entry] of OFF_RAIL_CASES) {
      const r = runOffRail(offRoot, cmd);
      expect(r.decision, cmd).toBe('deny');
      expect(r.reason, cmd).toContain(entry);
    }
  });

  it('follows cd and pushd into .rks/state/, also when a scoped allowedFiles lists the reached paths', () => {
    const offRoot = makeRoot({ offRail: true });
    expect(CD_CASES).toHaveLength(4);
    const scopes = [
      ['no scope file', null],
      ['scoped allowedFiles listing the reached paths', {
        writeMode: 'scoped',
        allowedFiles: ['.rks/state/x', '.rks/state/llm-backend.json', STATE_DIR, MCP],
      }],
    ];
    for (const [label, scope] of scopes) {
      if (scope) writeScope(offRoot, scope);
      for (const cmd of CD_CASES) {
        const r = runOffRail(offRoot, cmd);
        expect(r.decision, `${cmd} (${label})`).toBe('deny');
        expect(r.reason, `${cmd} (${label})`).toContain(STATE_DIR);
        expect(r.context, `${cmd} (${label})`).toMatch(CD_FOLLOWED);
      }
    }
  });

  it('denies a cd or pushd whose target is not a literal path', () => {
    const offRoot = makeRoot({ offRail: true });
    expect(UNRESOLVED_CD).toHaveLength(4);
    for (const cmd of UNRESOLVED_CD) {
      const r = runOffRail(offRoot, cmd);
      expect(r.code, cmd).toBe(0);
      expect(r.decision, cmd).toBe('deny');
      expect(r.reason, cmd).toMatch(NOT_FOLLOWED);
      expect(r.reason, cmd).not.toMatch(NAMES_PROTECTED);
    }
  });

  it('does not deny cd into an ordinary directory', () => {
    const offRoot = makeRoot({ offRail: true });
    for (const cmd of ['cd packages/hooks && npm test', 'cd src && cp a b']) {
      const r = runOffRail(offRoot, cmd);
      expect(r.code, cmd).toBe(0);
      expect(r.stdout, cmd).toBe('');
    }
    // Positive control on the same root: the hook is loaded and the session is off-rail.
    expect(runOffRail(offRoot, 'cd .rks && cp a state/x').decision).toBe('deny');
  });

  it('context lines for the existing state entries and for config entries are unchanged', () => {
    const offRoot = makeRoot({ offRail: true });
    expect(OLD_STATE).toHaveLength(3);
    for (const p of OLD_STATE) {
      const r = runOffRail(offRoot, `node x.mjs ${p}`);
      expect(r.decision, p).toBe('deny');
      expect(r.context, p).toContain(`${p}: runtime state written only by the rks MCP server; no Bash command may write it, and no allowedFiles entry exempts it.`);
      expect(r.context, p).not.toMatch(CD_FOLLOWED);
    }
    const c = runOffRail(offRoot, 'node x.mjs .rks/project.json');
    expect(c.decision).toBe('deny');
    expect(c.context).toContain('.rks/project.json: to change it, build a story whose targetFiles lists the exact path guardrails-off (an exact allowedFiles entry of this off-rail session exempts it), or ask the user to edit the file directly.');
  });

  it('denies non-canonical spellings of a path under .rks/state/, also when a scoped allowedFiles lists them', () => {
    const offRoot = makeRoot({ offRail: true });
    const cmds = [...SPELLINGS, `cp a ${offRoot}/.rks//state/x`];
    expect(cmds).toHaveLength(4);
    // The raw-text fragment check alone names none of them, so the word normalisation is what denies.
    for (const cmd of cmds) expect(protectedPathsNamedIn(cmd), cmd).toEqual([]);
    for (const [label, scope] of [['no scope file', null], ['scoped allowedFiles listing them', REACHED_SCOPE]]) {
      if (scope) writeScope(offRoot, scope);
      for (const cmd of cmds) {
        const r = runOffRail(offRoot, cmd);
        expect(r.code, `${cmd} (${label})`).toBe(0);
        expect(r.decision, `${cmd} (${label})`).toBe('deny');
        expect(r.reason, `${cmd} (${label})`).toContain(STATE_DIR);
      }
    }
  });

  it('denies a cd or pushd inside a quoted shell string as not followed, also when a scoped allowedFiles lists the reached paths', () => {
    const offRoot = makeRoot({ offRail: true });
    expect(QUOTED_CD).toHaveLength(3);
    for (const [label, scope] of [['no scope file', null], ['scoped allowedFiles listing the reached paths', REACHED_SCOPE]]) {
      if (scope) writeScope(offRoot, scope);
      for (const cmd of QUOTED_CD) {
        const r = runOffRail(offRoot, cmd);
        expect(r.code, `${cmd} (${label})`).toBe(0);
        expect(r.decision, `${cmd} (${label})`).toBe('deny');
        expect(r.reason, `${cmd} (${label})`).toMatch(NOT_FOLLOWED);
        expect(r.reason, `${cmd} (${label})`).not.toMatch(NAMES_PROTECTED);
      }
    }
  });

  it('checks the words of a quoted shell string and allows one that names no protected path', () => {
    const offRoot = makeRoot({ offRail: true });
    // Positive control on the same root: a quoted string naming a .rks/state/ spelling is denied.
    const named = runOffRail(offRoot, 'bash -c "cp a .rks//state/x"');
    expect(named.decision).toBe('deny');
    expect(named.reason).toContain(STATE_DIR);
    const plain = runOffRail(offRoot, 'bash -c "npm test"');
    expect(plain.code).toBe(0);
    expect(plain.stdout).toBe('');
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
  it('resolves relative words under the hook input cwd, also when a scoped allowedFiles lists the reached paths', () => {
    const offRoot = makeRoot({ offRail: true });
    const results = [];
    for (const [label, scope] of scopesWith(REACHED_SCOPE)) {
      if (scope) writeScope(offRoot, scope);
      const inRks = runOffRail(offRoot, 'cp a state/x', OFF_RAIL_HOOK, { inputCwd: path.join(offRoot, '.rks') });
      const inSrc = runOffRail(offRoot, 'cp a b', OFF_RAIL_HOOK, { inputCwd: path.join(offRoot, 'src') });
      results.push([label, inRks.code, inRks.decision, inRks.reason.includes(STATE_DIR), inSrc.code, inSrc.stdout]);
    }
    // Asserted once, outside the loop: cp a state/x from <root>/.rks is denied naming .rks/state/, cp a b from <root>/src is allowed.
    expect(results).toEqual([
      ['no scope file', 0, 'deny', true, 0, ''],
      ['scoped allowedFiles', 0, 'deny', true, 0, ''],
    ]);
  });

  it('denies a hook input with no absolute cwd before judging the command and keeps git write routing', SLOW, () => {
    const offRoot = makeRoot({ offRail: true });
    const cwds = [['no cwd', NO_CWD], ['relative cwd src', 'src'], ['non-string cwd 42', 42]];
    let runs = 0;
    for (const [label, scope] of scopesWith(REACHED_SCOPE)) {
      if (scope) writeScope(offRoot, scope);
      for (const [cwdLabel, inputCwd] of cwds) {
        for (const cmd of ['npm test', 'cp a b']) {
          const at = `${cmd} (${cwdLabel}, ${label})`;
          const r = runOffRail(offRoot, cmd, OFF_RAIL_HOOK, { inputCwd });
          expect(r.code, at).toBe(0);
          expect(r.decision, at).toBe('deny');
          expect(r.reason, at).toMatch(NO_ABS_CWD);
          expect(r.reason, at).not.toMatch(NAMES_PROTECTED);
          runs += 1;
        }
      }
      // Positive control on the same root and scope: with the absolute root as cwd, npm test is allowed.
      expect(runOffRail(offRoot, 'npm test').stdout, label).toBe('');
    }
    expect(runs).toBe(12);
    // Git write routing runs before the cwd check and is unchanged without a cwd.
    expect(runOffRail(offRoot, 'git commit -m x', OFF_RAIL_HOOK, { inputCwd: NO_CWD }).routedAgent)
      .toBe('mcp__rks__rks_guardrails_on');
    expect(runOffRail(offRoot, 'git restore .', OFF_RAIL_HOOK, { inputCwd: NO_CWD }).routedAgent)
      .toBe('mcp__rks__rks_guardrails_abort');
  });

  it('denies a change of directory into .rks or .routekit, naming the directory entered, also when a scoped allowedFiles lists paths there', SLOW, () => {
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
    for (const [label, scope] of scopesWith(CHDIR_SCOPE)) {
      if (scope) writeScope(offRoot, scope);
      for (const [cmd, dir] of entering) {
        const at = `${cmd} (${label})`;
        const r = runOffRail(offRoot, cmd);
        expect(r.code, at).toBe(0);
        expect(r.decision, at).toBe('deny');
        expect(r.reason, at).toContain(`changes directory into ${dir}`);
        expect(r.reason, at).toMatch(ENTERED_PROTECTED);
        expect(r.reason, at).not.toMatch(NAMES_PROTECTED);
      }
      const viaEnv = runOffRail(offRoot, 'env -C .rks cp a state/x');
      expect(viaEnv.decision, `env -C .rks cp a state/x (${label})`).toBe('deny');
      expect(viaEnv.reason, `env -C .rks cp a state/x (${label})`).toContain(STATE_DIR);
      for (const cmd of ['git -C some/dir status', 'tar -C src -xf a.tar']) {
        const r = runOffRail(offRoot, cmd);
        expect(r.code, `${cmd} (${label})`).toBe(0);
        expect(r.stdout, `${cmd} (${label})`).toBe('');
      }
    }
  });

  it('denies changes of directory it cannot follow, also when a scoped allowedFiles lists the reached paths', SLOW, () => {
    const offRoot = makeRoot({ offRail: true });
    expect(NOT_FOLLOWED_CHDIR).toHaveLength(9);
    for (const [label, scope] of scopesWith(REACHED_SCOPE)) {
      if (scope) writeScope(offRoot, scope);
      for (const cmd of NOT_FOLLOWED_CHDIR) {
        const at = `${cmd} (${label})`;
        const r = runOffRail(offRoot, cmd);
        expect(r.code, at).toBe(0);
        expect(r.decision, at).toBe('deny');
        expect(r.reason, at).toMatch(NOT_FOLLOWED);
        expect(r.reason, at).not.toMatch(NAMES_PROTECTED);
      }
    }
  });

  it('denies a bare relative cd target while CDPATH is set in the hook environment', () => {
    const offRoot = makeRoot({ offRail: true });
    const env = { CDPATH: '.rks' };
    const verdicts = [];
    for (const [label, scope] of scopesWith(REACHED_SCOPE)) {
      if (scope) writeScope(offRoot, scope);
      for (const cmd of ['cd state && touch x', 'cd src && ls']) {
        const r = runOffRail(offRoot, cmd, OFF_RAIL_HOOK, { env });
        verdicts.push([`${cmd} (${label})`, r.decision, NOT_FOLLOWED.test(r.reason), NAMES_PROTECTED.test(r.reason)]);
      }
      const dotted = runOffRail(offRoot, 'cd ./src && ls', OFF_RAIL_HOOK, { env });
      verdicts.push([`cd ./src && ls with CDPATH (${label})`, dotted.code, dotted.stdout]);
      // Control: without CDPATH in the hook environment the same cd src && ls is allowed.
      const plain = runOffRail(offRoot, 'cd src && ls');
      verdicts.push([`cd src && ls without CDPATH (${label})`, plain.code, plain.stdout]);
    }
    // Asserted once, outside the loop.
    expect(verdicts).toEqual([
      ['cd state && touch x (no scope file)', 'deny', true, false],
      ['cd src && ls (no scope file)', 'deny', true, false],
      ['cd ./src && ls with CDPATH (no scope file)', 0, ''],
      ['cd src && ls without CDPATH (no scope file)', 0, ''],
      ['cd state && touch x (scoped allowedFiles)', 'deny', true, false],
      ['cd src && ls (scoped allowedFiles)', 'deny', true, false],
      ['cd ./src && ls with CDPATH (scoped allowedFiles)', 0, ''],
      ['cd src && ls without CDPATH (scoped allowedFiles)', 0, ''],
    ]);
  });

  it('denies zsh cd and pushd forms it does not follow and allows -L, -P and -- before one directory, also when a scoped allowedFiles lists the reached paths', () => {
    const offRoot = makeRoot({ offRail: true });
    expect(ZSH_CD_DENIED).toHaveLength(6);
    expect(ZSH_CD_ALLOWED).toHaveLength(3);
    const wrong = [];
    for (const [label, scope] of scopesWith(REACHED_SCOPE)) {
      if (scope) writeScope(offRoot, scope);
      for (const [cmd, cwdRel] of ZSH_CD_DENIED) {
        const inputCwd = cwdRel ? path.join(offRoot, cwdRel) : offRoot;
        const r = runOffRail(offRoot, cmd, OFF_RAIL_HOOK, { inputCwd });
        if (r.code !== 0 || r.decision !== 'deny' || !NOT_FOLLOWED.test(r.reason)
          || NAMES_PROTECTED.test(r.reason) || ENTERED_TEXT.test(r.reason)) {
          wrong.push([`${cmd} (${label})`, r.code, r.decision, r.reason]);
        }
      }
      for (const cmd of ZSH_CD_ALLOWED) {
        const r = runOffRail(offRoot, cmd);
        if (r.code !== 0 || r.stdout !== '') wrong.push([`${cmd} (${label})`, r.code, r.stdout]);
      }
    }
    expect(wrong).toEqual([]);
    // The causes name the shape that was not followed.
    const twoOperands = runOffRail(offRoot, 'cd src .rks && cp a state/x', OFF_RAIL_HOOK, { inputCwd: path.join(offRoot, 'src') });
    expect(twoOperands.reason).toMatch(/is given 2 operands/);
    expect(runOffRail(offRoot, 'cd -q .rks && cp a state/x').reason).toMatch(/is given -q, an option the hook does not follow/);
  }, 120_000);

  it('denies directory-option shapes it does not follow and zsh option spellings, and allows a full -C or directory option, also when a scoped allowedFiles lists the reached paths', () => {
    const offRoot = makeRoot({ offRail: true });
    expect(DIR_OPTION_DENIED).toHaveLength(8);
    expect(DIR_OPTION_ALLOWED).toHaveLength(3);
    const wrong = [];
    for (const [label, scope] of scopesWith(REACHED_SCOPE)) {
      if (scope) writeScope(offRoot, scope);
      for (const cmd of DIR_OPTION_DENIED) {
        const r = runOffRail(offRoot, cmd);
        if (r.code !== 0 || r.decision !== 'deny' || !NOT_FOLLOWED.test(r.reason)
          || NAMES_PROTECTED.test(r.reason) || ENTERED_TEXT.test(r.reason)) {
          wrong.push([`${cmd} (${label})`, r.code, r.decision, r.reason]);
        }
      }
      for (const cmd of DIR_OPTION_ALLOWED) {
        const r = runOffRail(offRoot, cmd);
        if (r.code !== 0 || r.stdout !== '') wrong.push([`${cmd} (${label})`, r.code, r.stdout]);
      }
    }
    expect(wrong).toEqual([]);
    // The causes name the shape that was not followed.
    expect(runOffRail(offRoot, 'tar -xC.rks -f a.tar').reason).toMatch(/the option cluster -xC\.rks holds C with more text after it/);
    expect(runOffRail(offRoot, 'npm --pre .rks install').reason).toMatch(/may be an abbreviation of a directory option/);
    expect(runOffRail(offRoot, 'tar -C -x -f a.tar').reason).toMatch(/which begins with - and may be an option rather than a directory/);
    expect(runOffRail(offRoot, 'setopt CDABLE_VARS').reason).toMatch(/cdablevars/);
  }, 120_000);

  it('denies a parenthesis that may be part of a glob group as not followed and allows a subshell, also when a scoped allowedFiles lists the reached paths', () => {
    const offRoot = makeRoot({ offRail: true });
    expect(PAREN_DENIED).toHaveLength(6);
    expect(PAREN_ALLOWED).toHaveLength(2);
    const wrong = [];
    for (const [label, scope] of scopesWith(REACHED_SCOPE)) {
      if (scope) writeScope(offRoot, scope);
      for (const cmd of PAREN_DENIED) {
        const r = runOffRail(offRoot, cmd);
        if (r.code !== 0 || r.decision !== 'deny' || !NOT_FOLLOWED.test(r.reason) || !PAREN_REASON.test(r.reason)
          || !PAREN_CAUSE.test(r.reason) || NAMES_PROTECTED.test(r.reason) || ENTERED_TEXT.test(r.reason)) {
          wrong.push([`${cmd} (${label})`, r.code, r.decision, r.reason]);
        }
      }
      for (const cmd of PAREN_ALLOWED) {
        const r = runOffRail(offRoot, cmd);
        if (r.code !== 0 || r.stdout !== '') wrong.push([`${cmd} (${label})`, r.code, r.stdout]);
      }
    }
    expect(wrong).toEqual([]);
    // The cause says where the parenthesis stands: unquoted in the command, or in a quoted string the hook re-reads.
    expect(runOffRail(offRoot, 'cp a .r(k)s/state/x').reason).toMatch(/the command holds an unquoted \(/);
    const quoted = runOffRail(offRoot, 'bash -c "cp a .r(k)s/state/x"').reason;
    expect(quoted).toMatch(/a quoted string in the command, which the hook reads as a possible bash -c, sh -c or eval string, holds a \(/);
    expect(quoted).not.toMatch(/unquoted/);
    // A state entry named in the same command keeps the protected-path reason, which names it.
    const named = runOffRail(offRoot, `node -e "require('fs').writeFileSync(process.argv[1], '{}')" .mcp.json`);
    expect(named.decision).toBe('deny');
    expect(named.reason).toContain(MCP);
    expect(named.reason).not.toMatch(PAREN_REASON);
  }, 120_000);
});

describe('block-git-during-off-rail walk error', () => {
  it('denies fail-closed with the walk-error reason when the change-of-directory walk throws, and allows ls once the lib is restored', () => {
    const hook = hookCopyWithLib(THROWING_LIB);
    const offRoot = makeRoot({ offRail: true });
    const r = runOffRail(offRoot, 'ls', hook);
    expect(r.code).toBe(0);
    expect(r.decision).toBe('deny');
    expect(r.reason).toContain(`change-of-directory check failed with an error (${WALK_ERROR})`);
    expect(r.reason).toMatch(/denied fail-closed/);
    expect(r.reason).not.toMatch(ENTERED_TEXT);
    expect(r.reason).not.toMatch(NAMES_PROTECTED);
    expect(r.reason).not.toMatch(NOT_FOLLOWED);
    // Positive control: the same copy with the canonical lib restored allows ls.
    fs.copyFileSync(
      path.join(HOOKS_SRC, 'lib', 'protected-rks-paths.mjs'),
      path.join(path.dirname(path.dirname(hook)), 'lib', 'protected-rks-paths.mjs'),
    );
    const restored = runOffRail(offRoot, 'ls', hook);
    expect(restored.code).toBe(0);
    expect(restored.stdout).toBe('');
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
    expect(classifyBashCommand('node x.mjs src/app.ts', undefined, root)).toEqual({ action: 'allow', kind: 'allowlisted' });
  });
});

describe('lib unavailable', () => {
  it('off-rail block-git denies a command naming .mcp.json or holding cd or pushd', () => {
    const hook = hookCopyWithoutLib('system/block-git-during-off-rail.mjs', ['system', 'lib']);
    const offRoot = makeRoot({ offRail: true });
    const denied = [
      'node x.mjs .mcp.json', 'cat .MCP.json', 'cd src && cp a b', 'pushd src && ls', 'bash -c "cd src && ls"',
      'env -C src ls', 'source x.sh', 'echo $CDPATH',
    ];
    expect(denied).toHaveLength(8);
    const runs = [
      ...denied.map((cmd) => [cmd, runOffRail(offRoot, cmd, hook)]),
      ['npm test with no cwd in the hook input', runOffRail(offRoot, 'npm test', hook, { inputCwd: NO_CWD })],
    ];
    expect(runs).toHaveLength(9);
    for (const [cmd, r] of runs) {
      expect(r.code, cmd).toBe(0);
      expect(r.decision, cmd).toBe('deny');
      expect(r.reason, cmd).toMatch(/protected-rks-paths\.mjs/);
      expect(r.reason, cmd).toContain('.mcp.json');
      expect(r.reason, cmd).toMatch(/cd or pushd/);
      expect(r.reason, cmd).not.toMatch(NO_DISABLE);
    }
    const plain = runOffRail(offRoot, 'npm test', hook);
    expect(plain.code).toBe(0);
    expect(plain.stdout).toBe('');
    // Positive control: the same copy with the lib restored allows the cd command.
    fs.copyFileSync(
      path.join(HOOKS_SRC, 'lib', 'protected-rks-paths.mjs'),
      path.join(path.dirname(path.dirname(hook)), 'lib', 'protected-rks-paths.mjs'),
    );
    const restored = runOffRail(offRoot, 'cd src && cp a b', hook);
    expect(restored.code).toBe(0);
    expect(restored.stdout).toBe('');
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
    expect(mod.classifyBashCommand('npm test', undefined, root)).toEqual({ action: 'allow', kind: 'allowlisted' });
    // Positive control: the canonical hook, with the lib loaded, names the entry itself.
    const loaded = classifyBashCommand('node x.mjs .mcp.json', undefined, root);
    expect(loaded).toMatchObject({ action: 'deny', kind: 'protected-config' });
    expect(loaded.paths).toEqual([MCP]);
    expect(loaded.libUnavailable).toBeUndefined();
  });

  it('off-rail block-git denies a possible abbreviation of a directory option and underscored or cdablevars option names', () => {
    const hook = hookCopyWithoutLib('system/block-git-during-off-rail.mjs', ['system', 'lib']);
    const offRoot = makeRoot({ offRail: true });
    const cmds = ['make --dire=src', 'setopt AUTO_C_D', 'setopt CDABLE_VARS'];
    const got = cmds.map((cmd) => {
      const r = runOffRail(offRoot, cmd, hook);
      return [cmd, r.code, r.decision, /protected-rks-paths\.mjs/.test(r.reason), r.reason.includes('cdablevars'), r.reason.includes('abbreviation')];
    });
    expect(got).toEqual(cmds.map((cmd) => [cmd, 0, 'deny', true, true, true]));
    // Control on the same copy: a command with no change of directory is still allowed.
    const plain = runOffRail(offRoot, 'npm test', hook);
    expect(plain.code).toBe(0);
    expect(plain.stdout).toBe('');
  });

  it('off-rail block-git denies any command holding a parenthesis, quoted or not', () => {
    const hook = hookCopyWithoutLib('system/block-git-during-off-rail.mjs', ['system', 'lib']);
    const offRoot = makeRoot({ offRail: true });
    // Neither command names .rks, .routekit or .mcp.json, a cd word, a directory option or chdir text,
    // so only the parenthesis test of the lib-unavailable branch can deny them.
    const cmds = ['cp a .r(k)s/state/x', 'echo "f(x)"'];
    const got = cmds.map((cmd) => {
      const r = runOffRail(offRoot, cmd, hook);
      return [cmd, r.code, r.decision, /protected-rks-paths\.mjs/.test(r.reason), r.reason.includes('commands holding a parenthesis')];
    });
    expect(got).toEqual(cmds.map((cmd) => [cmd, 0, 'deny', true, true]));
    // Control on the same copy: a command with no parenthesis and no change of directory is still allowed.
    const plain = runOffRail(offRoot, 'npm test', hook);
    expect(plain.code).toBe(0);
    expect(plain.stdout).toBe('');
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
      if (tier === 'read' && fs.existsSync(path.join(REPO_ROOT, '.routekit', 'hooks.bak', 'read'))) {
        // Off-rail the read tier lives in hooks.bak and Build does not write it (Build route note). The
        // rks_guardrails_on hook deploy writes the live copy, which the else branch compares once
        // hooks.bak is gone; the post-ship result is the Dispatcher-observed hookDeploy AC.
        expect(fs.existsSync(live), `live ${rel} must not exist while the read tier is relocated`).toBe(false);
        expect(fs.existsSync(path.join(REPO_ROOT, '.routekit', 'hooks.bak', rel)), `relocated ${rel}`).toBe(true);
      } else if (isOffRailSession(REPO_ROOT)) {
        // backlog.fix.offrail-bash-refuses-env-settings-policy-writes: the lib and system tiers stay in
        // .routekit/hooks during an off-rail session, and the rks_guardrails_on hook deploy writes them from
        // packages/hooks. Until then the live copy must equal canonical or still be HEAD's committed copy;
        // any other content fails. In CI and outside an off-rail session it must equal canonical.
        expect(deployedEqualsCanonicalOrCommitted(REPO_ROOT, rel), `deployed ${rel}`).toBe(true);
      } else {
        expect(fs.readFileSync(live).equals(canonical), `deployed ${rel}`).toBe(true);
      }
      compared += 2;
    }
    expect(compared).toBe(8);
  });
});
