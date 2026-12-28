/**
 * backlog.fix.redirect-edit-mixed-field-keyless-coverage
 *
 * Spawns the CANONICAL redirect-edit-to-governor.mjs (canonicalHookPath, never a .bak or live
 * copy) with mixed-field and single-field write payloads under a keyless session and a keyed
 * session. Each case runs in a temp CLAUDE_PROJECT_DIR holding notes/keyless-notes.<leaf>.md
 * and src/app.mjs, with no .env, no .rks/state/llm-backend.json and no .rks/active-scope.json.
 * Deny = exit 0 + stdout JSON hookSpecificOutput.permissionDecision "deny"; allow = exit 0 +
 * empty stdout. Per-case results are collected and asserted after each loop with a case count.
 */
import { describe, it, expect, afterAll } from 'vitest';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { canonicalHookPath } from '../helpers/hook-path.mjs';

const REL = 'write/redirect-edit-to-governor.mjs';
const HOOK = canonicalHookPath(REL);
const SPAWN_TIMEOUT_MS = 15_000;
const SENTINEL = 'sk-ant-test-sentinel-not-a-real-key';
const NOTES_BASENAME = 'keyless-notes.mixed-field-demo.md';

const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'rks-mixed-field-'));
const HOME_DIR = path.join(TMP_ROOT, 'home');
const XDG_DIR = path.join(TMP_ROOT, 'xdg');
fs.mkdirSync(HOME_DIR, { recursive: true });
fs.mkdirSync(XDG_DIR, { recursive: true });

afterAll(() => {
  fs.rmSync(TMP_ROOT, { recursive: true, force: true });
});

function makeProject(label) {
  const dir = fs.mkdtempSync(path.join(TMP_ROOT, `${label}-`));
  fs.mkdirSync(path.join(dir, 'notes'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  const notes = path.join(dir, 'notes', NOTES_BASENAME);
  const nonNotes = path.join(dir, 'src', 'app.mjs');
  fs.writeFileSync(notes, '# demo\n');
  fs.writeFileSync(nonNotes, 'export const x = 1;\n');
  return { dir, notes, nonNotes };
}

/** Child env: credential keys and opt-in removed; key set only for the keyed cell; temp HOME last. */
function childEnv(dir, { key }) {
  const env = { ...process.env, CLAUDE_PROJECT_DIR: dir };
  delete env.ANTHROPIC_API_KEY;
  delete env.OPENAI_API_KEY;
  delete env.RKS_SUBSCRIPTION_CREDENTIAL;
  delete env.RKS_GUARDRAILS;
  delete env.ROUTEKIT_PROJECT_ROOT;
  if (key) env.ANTHROPIC_API_KEY = SENTINEL;
  env.HOME = HOME_DIR;
  env.USERPROFILE = HOME_DIR;
  env.XDG_CONFIG_HOME = XDG_DIR;
  return env;
}

function collectStrings(value, out = []) {
  if (typeof value === 'string') out.push(value);
  else if (Array.isArray(value)) value.forEach((v) => collectStrings(v, out));
  else if (value && typeof value === 'object') Object.values(value).forEach((v) => collectStrings(v, out));
  return out;
}

function runHook(dir, toolName, toolInput, { key }) {
  const res = spawnSync(process.execPath, [HOOK], {
    input: JSON.stringify({ tool_name: toolName, tool_input: toolInput }),
    encoding: 'utf8',
    timeout: SPAWN_TIMEOUT_MS,
    cwd: dir,
    env: childEnv(dir, { key }),
  });
  const stdout = (res.stdout || '').trim();
  let parsed = null;
  try { parsed = stdout ? JSON.parse(stdout) : null; } catch { parsed = null; }
  return {
    status: res.status,
    stdout,
    decision: parsed?.hookSpecificOutput?.permissionDecision ?? null,
    strings: parsed ? collectStrings(parsed) : [],
    timedOut: res.error?.code === 'ETIMEDOUT',
  };
}

function mixedPayloads({ notes, nonNotes }) {
  return [
    { label: 'Edit notes file_path + non-notes path', tool: 'Edit', input: { file_path: notes, path: nonNotes, old_string: 'a', new_string: 'b' } },
    { label: 'Edit non-notes file_path + notes path', tool: 'Edit', input: { file_path: nonNotes, path: notes, old_string: 'a', new_string: 'b' } },
    { label: 'MultiEdit notes file_path + non-notes path', tool: 'MultiEdit', input: { file_path: notes, path: nonNotes, edits: [{ old_string: 'a', new_string: 'b' }] } },
    { label: 'MultiEdit non-notes file_path + notes path', tool: 'MultiEdit', input: { file_path: nonNotes, path: notes, edits: [{ old_string: 'a', new_string: 'b' }] } },
    { label: 'NotebookEdit notes notebook_path + non-notes file_path', tool: 'NotebookEdit', input: { notebook_path: notes, file_path: nonNotes, new_source: 'x' } },
    { label: 'NotebookEdit non-notes notebook_path + notes file_path', tool: 'NotebookEdit', input: { notebook_path: nonNotes, file_path: notes, new_source: 'x' } },
  ];
}

function singlePayloads(target) {
  return [
    { label: 'Edit', tool: 'Edit', input: { file_path: target, old_string: 'a', new_string: 'b' } },
    { label: 'MultiEdit', tool: 'MultiEdit', input: { file_path: target, edits: [{ old_string: 'a', new_string: 'b' }] } },
    { label: 'NotebookEdit', tool: 'NotebookEdit', input: { notebook_path: target, new_source: 'x' } },
  ];
}

function runAll(project, cases, { key }) {
  return cases.map((c) => ({ label: c.label, ...runHook(project.dir, c.tool, c.input, { key }) }));
}

describe('redirect-edit-to-governor mixed-field keyless coverage', () => {
  it('keyless session denies every mixed notes and non-notes payload', () => {
    const project = makeProject('keyless-mixed');
    const results = runAll(project, mixedPayloads(project), { key: false });
    expect(results.length).toBe(6);
    expect(results.filter((r) => r.timedOut).map((r) => r.label)).toEqual([]);
    const denied = results.filter((r) => r.status === 0 && r.decision === 'deny').map((r) => r.label);
    expect(denied).toEqual(results.map((r) => r.label));
  });

  it('keyless mixed-payload denial names the non-notes path, not the keyless-notes path', () => {
    const project = makeProject('keyless-naming');
    const results = runAll(project, mixedPayloads(project), { key: false });
    expect(results.length).toBe(6);
    const named = results
      .filter((r) => r.decision === 'deny')
      .filter((r) => r.strings.some((s) => s.includes(project.nonNotes)))
      .filter((r) => !r.strings.some((s) => s.includes(NOTES_BASENAME)))
      .map((r) => r.label);
    expect(named).toEqual(results.map((r) => r.label));
  });

  it('keyed session denies every mixed notes and non-notes payload', () => {
    const project = makeProject('keyed-mixed');
    const results = runAll(project, mixedPayloads(project), { key: true });
    expect(results.length).toBe(6);
    expect(results.filter((r) => r.timedOut).map((r) => r.label)).toEqual([]);
    const denied = results.filter((r) => r.status === 0 && r.decision === 'deny').map((r) => r.label);
    expect(denied).toEqual(results.map((r) => r.label));
  });

  it('keyless session allows a single keyless-notes target for Edit, MultiEdit and NotebookEdit', () => {
    const project = makeProject('keyless-notes-single');
    const results = runAll(project, singlePayloads(project.notes), { key: false });
    expect(results.length).toBe(3);
    const allowed = results.filter((r) => r.status === 0 && r.stdout === '').map((r) => r.label);
    expect(allowed).toEqual(['Edit', 'MultiEdit', 'NotebookEdit']);
  });

  it('keyless session denies a single non-notes target for Edit, MultiEdit and NotebookEdit with one exit code', () => {
    const project = makeProject('keyless-nonnotes-single');
    const results = runAll(project, singlePayloads(project.nonNotes), { key: false });
    expect(results.length).toBe(3);
    const denied = results.filter((r) => r.decision === 'deny').map((r) => r.label);
    expect(denied).toEqual(['Edit', 'MultiEdit', 'NotebookEdit']);
    const exitCodes = new Set(results.map((r) => r.status));
    expect(exitCodes.size).toBe(1);
  });

  it('keyed session denies a single keyless-notes target for Edit, MultiEdit and NotebookEdit', () => {
    const project = makeProject('keyed-notes-single');
    const results = runAll(project, singlePayloads(project.notes), { key: true });
    expect(results.length).toBe(3);
    const denied = results.filter((r) => r.status === 0 && r.decision === 'deny').map((r) => r.label);
    expect(denied).toEqual(['Edit', 'MultiEdit', 'NotebookEdit']);
  });

  it('two keyless-notes path fields are allowed keyless and denied keyed', () => {
    const project = makeProject('two-notes');
    const second = path.join(project.dir, 'notes', 'keyless-notes.mixed-field-second.md');
    fs.writeFileSync(second, '# second\n');
    const cases = mixedPayloads({ notes: project.notes, nonNotes: second });
    const keyless = runAll(project, cases, { key: false });
    const keyed = runAll(project, cases, { key: true });
    expect(keyless.length).toBe(6);
    expect(keyed.length).toBe(6);
    expect([...keyless, ...keyed].filter((r) => r.timedOut).map((r) => r.label)).toEqual([]);
    const allowedKeyless = keyless.filter((r) => r.status === 0 && r.stdout === '').map((r) => r.label);
    const deniedKeyed = keyed.filter((r) => r.status === 0 && r.decision === 'deny').map((r) => r.label);
    expect(allowedKeyless).toEqual(cases.map((c) => c.label));
    expect(deniedKeyed).toEqual(cases.map((c) => c.label));
  });

  it('the three copies of redirect-edit-to-governor.mjs are byte-identical', () => {
    const root = process.cwd();
    const canonical = path.join(root, 'packages/hooks', REL);
    const live = path.join(root, '.routekit/hooks', REL);
    const bak = path.join(root, '.routekit/hooks.bak', REL);
    const deployed = fs.existsSync(live) ? live : bak;
    const template = path.join(root, 'templates/generic/.routekit/hooks', REL);
    const copies = [canonical, deployed, template];
    const missing = copies.filter((p) => !fs.existsSync(p));
    expect(missing).toEqual([]);
    const [a, b, c] = copies.map((p) => fs.readFileSync(p));
    expect(a.equals(b)).toBe(true);
    expect(a.equals(c)).toBe(true);
  });

  it('every copy gates the active-scope and keyless-notes exits on the single notAllowed evaluation', () => {
    const root = process.cwd();
    const live = path.join(root, '.routekit/hooks', REL);
    const copies = [
      path.join(root, 'packages/hooks', REL),
      fs.existsSync(live) ? live : path.join(root, '.routekit/hooks.bak', REL),
      path.join(root, 'templates/generic/.routekit/hooks', REL),
    ];
    const mustContain = [
      'notAllowed.length > 0 ? notAllowed[0] : writePaths[0]',
      'notAllowed.length === 0 && filePath && isFileInActiveScope(filePath)) process.exit(0);',
      'notAllowed.length === 0 && filePath && isKeyless() && isKeylessNotesTarget(filePath)) process.exit(0);',
    ];
    const mustNotContain = [
      'if (filePath && isFileInActiveScope(filePath)) process.exit(0);',
      'if (filePath && isKeyless() && isKeylessNotesTarget(filePath)) process.exit(0);',
      'writePaths.find((p) => !isAllowedAlone(p))',
    ];
    const failures = [];
    let checked = 0;
    for (const file of copies) {
      checked += 1;
      const src = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
      const filterCount = src.split('writePaths.filter((p) => !isAllowedAlone(p))').length - 1;
      if (filterCount !== 1) failures.push(`${file}: notAllowed filter occurs ${filterCount} times`);
      for (const s of mustContain) if (!src.includes(s)) failures.push(`${file}: missing ${s}`);
      for (const s of mustNotContain) if (src.includes(s)) failures.push(`${file}: still has ${s}`);
      const iScopeExit = src.indexOf('isFileInActiveScope(filePath)) process.exit(0)');
      const iGovernor = src.indexOf('buildRedirectOutput(');
      if (!(iScopeExit > -1 && iScopeExit < iGovernor)) failures.push(`${file}: scope exit not before buildRedirectOutput`);
    }
    expect(checked).toBe(3);
    expect(failures).toEqual([]);
  });

  it('active scope allows a single in-scope target and denies every mixed in-scope and out-of-scope payload', () => {
    const project = makeProject('scoped');
    const other = path.join(project.dir, 'src', 'other.mjs');
    fs.writeFileSync(other, 'export const y = 2;\n');
    fs.mkdirSync(path.join(project.dir, '.rks'), { recursive: true });
    fs.writeFileSync(
      path.join(project.dir, '.rks', 'active-scope.json'),
      JSON.stringify({ writeMode: 'scoped', allowedFiles: [project.nonNotes], problemId: 'backlog.fix.sample', sessionId: 's1' }),
    );
    const single = runAll(project, singlePayloads(project.nonNotes), { key: true });
    const mixed = runAll(project, mixedPayloads({ notes: project.nonNotes, nonNotes: other }), { key: true });
    expect(single.length).toBe(3);
    expect(mixed.length).toBe(6);
    expect([...single, ...mixed].filter((r) => r.timedOut).map((r) => r.label)).toEqual([]);
    const allowed = single.filter((r) => r.status === 0 && r.stdout === '').map((r) => r.label);
    expect(allowed).toEqual(['Edit', 'MultiEdit', 'NotebookEdit']);
    const deniedNamingOther = mixed
      .filter((r) => r.status === 0 && r.decision === 'deny')
      .filter((r) => r.strings.some((s) => s.includes(other)))
      .map((r) => r.label);
    expect(deniedNamingOther).toEqual(mixed.map((r) => r.label));
  });
});
