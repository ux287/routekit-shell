/**
 * backlog.fix.offrail-bash-refuses-env-settings-policy-writes
 *
 * Off-rail Bash (system/block-git-during-off-rail.mjs) and system/protect-system-files.mjs refuse writes to
 * .env files, the .claude settings files, .rks/review-policy.yaml and .routekit/scope-policy.yaml, and no
 * allowedFiles entry exempts them. Every project root is an fs.mkdtempSync temp dir: the real project .env
 * and .claude/settings.json are never read or written. A protected path appears only as command text or as
 * a path under a temp root, and the assertions are on decisions, exit codes and deny text.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  PROTECTED_CONFIG_PATHS,
  PROTECTED_STATE_PATHS,
  PROTECTED_STATE_NOTES,
  protectedPathsNamedIn,
  protectedPathsAnchoredIn,
  pathspecProtectedPaths,
  exemptConfigPaths,
  namesEnvFile,
} from '../../packages/hooks/lib/protected-rks-paths.mjs';
import { isOffRailSession, deployedEqualsCommitted } from '../helpers/off-rail-deployed-hooks.mjs';

const REPO_ROOT = path.resolve(new URL('../..', import.meta.url).pathname);
const HOOKS_SRC = path.join(REPO_ROOT, 'packages', 'hooks');
const OFF_RAIL_HOOK = path.join(HOOKS_SRC, 'system', 'block-git-during-off-rail.mjs');
const PSF_HOOK = path.join(HOOKS_SRC, 'system', 'protect-system-files.mjs');
const ENV_ENTRY = '.env';
const NEW_ENTRIES = [
  ENV_ENTRY,
  '.claude/settings.json',
  '.claude/settings.local.json',
  '.rks/review-policy.yaml',
  '.routekit/scope-policy.yaml',
];
const WRITE_TOOLS = ['Edit', 'Write', 'MultiEdit', 'NotebookEdit'];
const SENTINEL = 'PLANTED-SENTINEL-7f3a91';
const SPAWN_TIMEOUT_MS = 15_000;
const SLOW = { timeout: 120_000 };
const NO_NOTE = Object.freeze({ what: '<no note>', writers: '<no note>', route: '<no note>' });
const noteFor = (entry) => (PROTECTED_STATE_NOTES && PROTECTED_STATE_NOTES[entry]) || NO_NOTE;

const temps = [];

function mkTemp(prefix) {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  temps.push(d);
  return d;
}

afterEach(() => {
  while (temps.length) fs.rmSync(temps.pop(), { recursive: true, force: true });
});

/** A temp project root. Planted files hold a sentinel, so a deny that echoed file content is caught. */
function makeRoot({ offRail = true } = {}) {
  const r = mkTemp('rks-obre-');
  fs.mkdirSync(path.join(r, '.rks'), { recursive: true });
  fs.mkdirSync(path.join(r, '.routekit'), { recursive: true });
  fs.mkdirSync(path.join(r, '.claude'), { recursive: true });
  if (offRail) fs.mkdirSync(path.join(r, '.routekit', 'hooks.bak'), { recursive: true });
  fs.writeFileSync(path.join(r, ENV_ENTRY), `PLANTED=${SENTINEL}\n`);
  fs.writeFileSync(path.join(r, '.claude', 'settings.json'), JSON.stringify({ planted: SENTINEL }));
  fs.writeFileSync(path.join(r, '.rks', 'review-policy.yaml'), `planted: ${SENTINEL}\n`);
  fs.writeFileSync(path.join(r, '.routekit', 'scope-policy.yaml'), `planted: ${SENTINEL}\n`);
  return r;
}

function writeScope(root, scope) {
  fs.writeFileSync(path.join(root, '.rks', 'active-scope.json'), JSON.stringify(scope));
}

function runOffRail(root, command, { hook = OFF_RAIL_HOOK, inputCwd = root } = {}) {
  const env = { ...process.env, CLAUDE_PROJECT_DIR: root, RKS_GUARDRAILS: '' };
  delete env.CDPATH;
  const result = spawnSync(process.execPath, [hook], {
    input: JSON.stringify({ tool_name: 'Bash', tool_input: { command }, cwd: inputCwd }),
    encoding: 'utf8',
    cwd: root,
    env,
    timeout: SPAWN_TIMEOUT_MS,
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

function toolInputFor(toolName, p) {
  if (toolName === 'Edit') return { file_path: p, old_string: 'a', new_string: 'b' };
  if (toolName === 'MultiEdit') return { file_path: p, edits: [{ old_string: 'a', new_string: 'b' }] };
  if (toolName === 'NotebookEdit') return { notebook_path: p, new_source: '' };
  return { file_path: p, content: 'x' };
}

function runPsf(root, toolName, p, hook = PSF_HOOK) {
  const result = spawnSync(process.execPath, [hook], {
    input: JSON.stringify({ tool_name: toolName, tool_input: toolInputFor(toolName, p) }),
    encoding: 'utf8',
    cwd: root,
    env: { ...process.env, CLAUDE_PROJECT_DIR: root },
    timeout: SPAWN_TIMEOUT_MS,
  });
  if (result.error) throw new Error(`hook spawn failed (${toolName} ${p}): ${result.error.message}`);
  return { code: result.status, stderr: result.stderr || '' };
}

/** A copy of the system and lib tiers with lib/protected-rks-paths.mjs removed. */
function offRailHookWithoutLib() {
  const tmp = mkTemp('rks-obre-hooks-');
  for (const tier of ['system', 'lib']) fs.cpSync(path.join(HOOKS_SRC, tier), path.join(tmp, tier), { recursive: true });
  fs.rmSync(path.join(tmp, 'lib', 'protected-rks-paths.mjs'), { force: true });
  return path.join(tmp, 'system', 'block-git-during-off-rail.mjs');
}

/** A lone copy of protect-system-files.mjs with no lib directory beside it. */
function psfHookWithoutLib() {
  const tmp = mkTemp('rks-obre-psf-');
  fs.mkdirSync(path.join(tmp, 'system'), { recursive: true });
  const copy = path.join(tmp, 'system', 'protect-system-files.mjs');
  fs.copyFileSync(PSF_HOOK, copy);
  return copy;
}

describe('protected-rks-paths: the dotenv, settings and policy entries', () => {
  it('PROTECTED_STATE_PATHS holds the five entries and PROTECTED_CONFIG_PATHS holds none of them', () => {
    expect(NEW_ENTRIES.filter((e) => !PROTECTED_STATE_PATHS.includes(e))).toEqual([]);
    expect(NEW_ENTRIES.filter((e) => PROTECTED_CONFIG_PATHS.includes(e))).toEqual([]);
  });

  it('PROTECTED_STATE_NOTES holds a frozen what, writers and route note for each of the five entries', () => {
    const shapes = NEW_ENTRIES.map((e) => {
      const n = PROTECTED_STATE_NOTES ? PROTECTED_STATE_NOTES[e] : undefined;
      const fieldsOk = !!n && ['what', 'writers', 'route'].every((f) => typeof n[f] === 'string' && n[f].trim().length > 0);
      return [e, !!n && Object.isFrozen(n), n ? Object.keys(n).sort() : null, fieldsOk];
    });
    expect(shapes).toEqual(NEW_ENTRIES.map((e) => [e, true, ['route', 'what', 'writers'], true]));
  });

  it('the new notes name the real writers of the dotenv, settings and scope policy files', () => {
    const w = (e) => noteFor(e).writers;
    expect([
      /rks_onboarder/.test(w(ENV_ENTRY)),
      /routekit CLI/.test(w('.claude/settings.json')),
      /routekit CLI/.test(w('.routekit/scope-policy.yaml')),
      NEW_ENTRIES.filter((e) => w(e).trim() === 'the user'),
    ]).toEqual([true, true, true, []]);
  });

  it('exemptConfigPaths never returns any of the five entries, even when a scoped allowedFiles lists them exactly', () => {
    const root = makeRoot();
    writeScope(root, { writeMode: 'scoped', allowedFiles: [...NEW_ENTRIES, '.rks/project.json'] });
    expect([...exemptConfigPaths(root)]).toEqual(['.rks/project.json']);
  });

  it('protectedPathsNamedIn maps every dotenv file spelling to the dotenv entry', () => {
    const texts = ['touch .env', 'cp a .env.local', 'cp a a/.env', 'node x.mjs --env-file=.env'];
    expect(texts.map((t) => protectedPathsNamedIn(t).includes(ENV_ENTRY))).toEqual([true, true, true, true]);
  });

  it('protectedPathsNamedIn does not map near-miss dotenv spellings to the dotenv entry', () => {
    const texts = ['node x.mjs process.env.X', 'ls .envrc', 'cp a foo.env', 'cp .env.example b'];
    expect(texts.map((t) => protectedPathsNamedIn(t).includes(ENV_ENTRY))).toEqual([false, false, false, false]);
  });

  it('protectedPathsAnchoredIn maps anchored dotenv sub-tokens and rejects the example file and the rc file', () => {
    const hits = ['.env', './.env.local', '.ENV'].map((s) => protectedPathsAnchoredIn(s).includes(ENV_ENTRY));
    const misses = ['.env.example', '.envrc'].map((s) => protectedPathsAnchoredIn(s).includes(ENV_ENTRY));
    expect([hits, misses]).toEqual([[true, true, true], [false, false]]);
  });

  it('namesEnvFile matches a dotenv path component at any depth and never the example file', () => {
    expect(typeof namesEnvFile).toBe('function');
    const hits = ['.env', 'sub/dir/.env.production', 'cp a .env.local'].map((s) => namesEnvFile(s));
    const misses = ['.env.example', 'process.env', 'foo.env', '.envrc', '.environment'].map((s) => namesEnvFile(s));
    expect([hits, misses]).toEqual([[true, true, true], [false, false, false, false, false]]);
  });

  it('protectedPathsNamedIn maps the settings and policy fragments to their entries', () => {
    const cases = [
      ['cp a .claude/settings.json', '.claude/settings.json'],
      ['cp a .claude/settings.local.json', '.claude/settings.local.json'],
      ['cp a .rks/review-policy.yaml', '.rks/review-policy.yaml'],
      ['cp a .routekit/scope-policy.yaml', '.routekit/scope-policy.yaml'],
    ];
    expect(cases.map(([t, entry]) => protectedPathsNamedIn(t).includes(entry))).toEqual([true, true, true, true]);
  });

  it('pathspecProtectedPaths expands the claude dir to both settings entries and resolves a bare settings name against the claude dir', () => {
    const root = makeRoot();
    expect([...pathspecProtectedPaths('.claude', root)].sort()).toEqual(['.claude/settings.json', '.claude/settings.local.json']);
    expect(pathspecProtectedPaths('settings.json', root, path.join(root, '.claude'))).toEqual(['.claude/settings.json']);
  });
});

describe('off-rail Bash: block-git-during-off-rail', () => {
  it('denies a command naming a dotenv file, either settings file or either policy file', SLOW, () => {
    const root = makeRoot();
    const cmds = [
      'touch .env',
      'cp a .env.local',
      'cp a config/.env',
      'cp a .claude/settings.json',
      'cp a .claude/settings.local.json',
      'cp a .rks/review-policy.yaml',
      'cp a .routekit/scope-policy.yaml',
    ];
    const got = cmds.map((cmd) => {
      const r = runOffRail(root, cmd);
      return [cmd, r.code, r.decision];
    });
    expect(got).toEqual(cmds.map((cmd) => [cmd, 0, 'deny']));
  });

  it('denies reaching the project settings file through cd into the claude dir or a hook input cwd inside it, with the off-rail Bash deny', SLOW, () => {
    const root = makeRoot();
    const viaCd = runOffRail(root, 'cd .claude && cp a settings.json');
    const viaCwd = runOffRail(root, 'cp a settings.json', { inputCwd: path.join(root, '.claude') });
    expect([viaCd.decision, viaCwd.decision]).toEqual(['deny', 'deny']);
    // backlog.fix.offrail-bash-deny-undeclared-commands: every off-rail Bash command is denied before the
    // protected-path check; this root has hooks.bak and no scope file, so the reason is offrail_bash_no_session.
    expect([viaCd.reason, viaCwd.reason].map((r) => /offrail_bash_no_session/.test(r))).toEqual([true, true]);
    expect(`${viaCwd.reason}\n${viaCwd.context}`).not.toContain(SENTINEL);
  });

  it('no allowedFiles entry exempts any of the five entries', SLOW, () => {
    const root = makeRoot();
    writeScope(root, { writeMode: 'scoped', allowedFiles: [...NEW_ENTRIES, '.rks/project.json'] });
    const got = NEW_ENTRIES.map((e) => [e, runOffRail(root, `cp a ${e}`).decision]);
    expect(got).toEqual(NEW_ENTRIES.map((e) => [e, 'deny']));
    // The former positive control: the exactly listed config path is denied too, with offrail_bash_undeclared.
    const listed = runOffRail(root, "npx json -I -f .rks/project.json -e 'x=1'");
    expect([listed.code, listed.decision, /offrail_bash_undeclared/.test(listed.reason)]).toEqual([0, 'deny', true]);
  });

  it('routes git checkout -- and git restore of the claude dir to rks_guardrails_abort, and denies a checkout of a commit with the off-rail Bash deny', SLOW, () => {
    const root = makeRoot();
    // The discard routing runs before the off-rail Bash deny and is unchanged: deny, abort redirect.
    const discards = ['git checkout -- .claude', 'git restore .claude'].map((cmd) => runOffRail(root, cmd));
    expect(discards.map((r) => [r.decision, r.context.includes('agent: mcp__rks__rks_guardrails_abort')]))
      .toEqual([['deny', true], ['deny', true]]);
    // A checkout of a commit is not routed, so the off-rail Bash deny refuses it (no scope file here).
    const fromCommit = runOffRail(root, 'git checkout HEAD -- .claude');
    expect([fromCommit.code, fromCommit.decision, /offrail_bash_no_session/.test(fromCommit.reason)])
      .toEqual([0, 'deny', true]);
  });

  it('denies commands whose only dotenv-like text is a near miss with the off-rail Bash deny', SLOW, () => {
    const root = makeRoot();
    const cmds = ['node x.mjs process.env.HOME', 'ls .envrc', 'cp a foo.env', 'cp .env.example b'];
    const got = cmds.map((cmd) => {
      const r = runOffRail(root, cmd);
      return [cmd, r.code, r.decision, /offrail_bash_no_session/.test(r.reason)];
    });
    expect(got).toEqual(cmds.map((cmd) => [cmd, 0, 'deny', true]));
  });

  it('each deny carries the off-rail Bash deny text and no content of the named file', SLOW, () => {
    const root = makeRoot();
    const rows = NEW_ENTRIES.map((e) => {
      const r = runOffRail(root, `cp a ${e}`);
      const text = `${r.reason}\n${r.context}`;
      return [e, r.decision, /offrail_bash_no_session/.test(r.reason), text.includes(SENTINEL)];
    });
    expect(rows).toEqual(NEW_ENTRIES.map((e) => [e, 'deny', true, false]));
  });

  it('when the lib cannot load, the off-rail Bash deny refuses every command and names the lib', SLOW, () => {
    const hook = offRailHookWithoutLib();
    const root = makeRoot();
    // The former plain control, npm test, is denied as well.
    const cmds = ['cp a .claude/x.json', 'cp a .env', 'npm test'];
    const got = cmds.map((cmd) => {
      const r = runOffRail(root, cmd, { hook });
      return [cmd, r.code, r.decision, /protected-rks-paths\.mjs/.test(r.reason), /offrail_bash_no_session/.test(r.reason)];
    });
    expect(got).toEqual(cmds.map((cmd) => [cmd, 0, 'deny', true, true]));
  });
});

describe('protect-system-files: dotenv and policy files', () => {
  it('refuses Edit, Write, MultiEdit and NotebookEdit to every dotenv spelling in every posture, with or without the lib', SLOW, () => {
    const files = ['.env', '.env.local', 'sub/.env', '.ENV'];
    const hooks = [['lib', PSF_HOOK], ['no lib', psfHookWithoutLib()]];
    const roots = [['off-rail', makeRoot({ offRail: true })], ['on-rail', makeRoot({ offRail: false })]];
    const notRefused = [];
    for (const [hookLabel, hook] of hooks) {
      for (const [posture, root] of roots) {
        for (const f of files) {
          for (const tool of WRITE_TOOLS) {
            const r = runPsf(root, tool, f, hook);
            if (r.code !== 2) notRefused.push(`${hookLabel} ${posture} ${tool} ${f}: exit ${r.code}`);
          }
        }
      }
    }
    expect(notRefused).toEqual([]);
  });

  it('does not refuse the dotenv example file by the dotenv rule, with or without the lib', SLOW, () => {
    const root = makeRoot();
    const hooks = [['lib', PSF_HOOK], ['no lib', psfHookWithoutLib()]];
    const refused = [];
    for (const [hookLabel, hook] of hooks) {
      for (const tool of WRITE_TOOLS) {
        const r = runPsf(root, tool, '.env.example', hook);
        if (r.code !== 0) refused.push(`${hookLabel} ${tool}: exit ${r.code}`);
      }
    }
    expect(refused).toEqual([]);
  });

  it('refuses the review and scope policy files as state even when a scoped allowedFiles entry names them', SLOW, () => {
    const root = makeRoot();
    const policies = ['.rks/review-policy.yaml', '.routekit/scope-policy.yaml'];
    writeScope(root, { writeMode: 'scoped', allowedFiles: policies });
    const rows = [];
    for (const rel of policies) {
      for (const tool of ['Write', 'Edit']) {
        const r = runPsf(root, tool, rel);
        rows.push([
          rel,
          tool,
          r.code,
          r.stderr.includes(noteFor(rel).what),
          r.stderr.includes('No story or off-rail scope can exempt it'),
          r.stderr.includes(SENTINEL),
        ]);
      }
    }
    expect(rows).toEqual(policies.flatMap((rel) => ['Write', 'Edit'].map((tool) => [rel, tool, 2, true, true, false])));
  });
});

describe('hook copies stay byte-identical', () => {
  it('each edited hook file is byte-identical in the canonical and template copies, and its deployed copy equals canonical or, during an off-rail session, HEAD', () => {
    const files = ['lib/protected-rks-paths.mjs', 'system/protect-system-files.mjs', 'system/block-git-during-off-rail.mjs'];
    // The deployed tree (.routekit/hooks) is written by the rks_guardrails_on hook deploy from packages/hooks,
    // not by the off-rail build. During an off-rail session (isOffRailSession) a deployed copy must therefore
    // still be exactly HEAD's committed copy; any other content fails. Outside an off-rail session, CI
    // included, the deployed copy must equal canonical. The template copy must always equal canonical.
    // @see backlog.fix.offrail-deployed-hook-witnesses-session-state
    const offRail = isOffRailSession(REPO_ROOT);
    const rows = files.map((rel) => {
      const canonical = fs.readFileSync(path.join(HOOKS_SRC, rel));
      const template = fs.readFileSync(path.join(REPO_ROOT, 'templates', 'generic', '.routekit', 'hooks', rel));
      const deployedOk = offRail
        ? deployedEqualsCommitted(REPO_ROOT, rel)
        : fs.readFileSync(path.join(REPO_ROOT, '.routekit', 'hooks', rel)).equals(canonical);
      return [rel, deployedOk, canonical.equals(template)];
    });
    expect(rows).toEqual(files.map((rel) => [rel, true, true]));
  });
});
