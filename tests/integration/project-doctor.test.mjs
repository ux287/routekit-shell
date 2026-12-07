/**
 * Integration test for `routekit doctor`.
 *
 * Spawns the real CLI binary against a complete fake-ecosystem temp tree:
 *   - A "shell" temp dir with canonical+template hooks and a registry.
 *   - One drifted child (.mcp.json pinned to wrong shell, schemaVersion behind).
 *   - One pinned:true child whose .mcp.json drift should NOT be repaired.
 *
 * The first run reports findings and applies fixes; the second run reports
 * clean (idempotency).
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const SPAWN_TIMEOUT = 60_000;

// backlog.fix.doctor-child-runtime-gitignore-repair-and-tracked-audit — deterministic git.
// Check 9b spawns real git in each child. The CLI under test and every fixture git call get an
// env the host cannot steer: every inherited GIT_* variable except GIT_EXEC_PATH is dropped (an
// inherited GIT_DIR would aim git at another repository), discovery stops at os.tmpdir() (so a
// temp dir is never inside an enclosing work tree, whatever the host layout), and system/global
// git config is ignored. Precedent: tests/unit/attach-existing-repo-branch-check.test.mjs.
function isolatedGitEnv() {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (!k.startsWith('GIT_') || k === 'GIT_EXEC_PATH') env[k] = v;
  }
  env.GIT_CEILING_DIRECTORIES = [os.tmpdir(), fs.realpathSync(os.tmpdir())].join(path.delimiter);
  env.GIT_CONFIG_NOSYSTEM = '1';
  env.GIT_CONFIG_GLOBAL = os.devNull;
  return env;
}
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const CLI = path.join(REPO_ROOT, 'packages/cli/bin/routekit.js');

// backlog.fix.child-hook-registration-repair-and-audit — doctor Check 6 needs the shell's
// hook manifest (name → tiered path) and the child's hook scripts actually on disk. Both
// fixtures below gained them; see the comments at each site for why neither is optional.
const HOOK_MANIFEST = JSON.parse(
  fs.readFileSync(path.join(REPO_ROOT, '.routekit', 'hooks-manifest.json'), 'utf8'),
);

function setupShell() {
  const shellRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'doctor-int-shell-'));
  fs.mkdirSync(path.join(shellRoot, 'packages', 'hooks', 'write'), { recursive: true });
  fs.mkdirSync(path.join(shellRoot, 'templates', 'generic', '.routekit', 'hooks', 'write'), { recursive: true });
  fs.mkdirSync(path.join(shellRoot, 'projects'), { recursive: true });
  fs.mkdirSync(path.join(shellRoot, '.routekit', 'hooks'), { recursive: true });
  const sample = '// canonical sample hook\n';
  fs.writeFileSync(path.join(shellRoot, 'packages/hooks/write/sample.mjs'), sample);
  fs.writeFileSync(path.join(shellRoot, 'templates/generic/.routekit/hooks/write/sample.mjs'), sample);
  // backlog.fix.doctor-hook-drift-fixer-books-unverified-success: a real shell ships every
  // manifest-named hook in both trees. Seed them with the same stub content setupChild uses, so
  // Check 2 sees no orphan for the child's copies and Check 6's registration still resolves.
  for (const rel of manifestHookRelPaths()) {
    for (const tree of ['packages/hooks', 'templates/generic/.routekit/hooks']) {
      const p = path.join(shellRoot, tree, rel);
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, '// stub hook\n');
    }
  }

  // backlog.fix.doctor-fixture-invalid-shell-no-skills: a shell has SKILLS. This fixture used to
  // build one without any, and doctor was happy to sync children from it — which is precisely the
  // bug backlog.fix.shell-self-sync-skill-wipe-health-gate closed: syncProject now refuses a shell
  // that has no skills to give, rather than silently reporting "Synced 0 file(s)" and exit 0. That
  // silence is what let a real shell get its skills wiped and still pass every check.
  //
  // So this is not padding to make a test go green — the fixture was asserting that doctor is happy
  // about a broken shell. One real skill makes it an actual shell, and the existing "first run must
  // exit 0" assertion means what it says again. Nothing downstream needs more: agents and the
  // rksVersion stamp are both optional and guarded (sync.mjs), so no package.json is required here.
  const skillDir = path.join(shellRoot, '.claude', 'skills', 'doctor');
  fs.mkdirSync(skillDir, { recursive: true });
  fs.writeFileSync(path.join(skillDir, 'SKILL.md'), '---\nname: doctor\n---\n\n# doctor\n');

  // A real shell SHIPS .routekit/hooks-manifest.json. Without it Check 6 takes the
  // manifest-unload branch, which is NON-RECOVERABLE by construction (there is nothing
  // canonical to write) and therefore unrepairable by any fixer — forcing both runs
  // below non-zero. Fail-closed is the deliberate policy; the fixture was the thing that
  // was wrong.
  fs.writeFileSync(
    path.join(shellRoot, '.routekit', 'hooks-manifest.json'),
    JSON.stringify(HOOK_MANIFEST, null, 2),
  );
  return shellRoot;
}

/** The tiered "<tier>/<name>.mjs" of every hook the canonical registration names. */
function manifestHookRelPaths() {
  return [...new Set(Object.values(HOOK_MANIFEST).map((e) => e.path).filter(Boolean))];
}

function setupChild({ pinned = false, mcpPointsToShell = null, settings = undefined } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'doctor-int-child-'));
  fs.mkdirSync(path.join(root, '.routekit', 'hooks'), { recursive: true });
  fs.mkdirSync(path.join(root, '.rks'), { recursive: true });

  // INDEPENDENTLY of the manifest above: .routekit/hooks used to be an EMPTY directory
  // here, so once the Check 6 fixer wrote the canonical registration, every registered
  // command pointed at a file that does not exist in the child — condition (d) — and the
  // second run stayed non-zero on the fixer's OWN output. A governed child has the hook
  // scripts; seeding them is what makes "first wet run exits 0" reachable at all.
  for (const rel of manifestHookRelPaths()) {
    const p = path.join(root, '.routekit', 'hooks', rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, '// stub hook\n');
  }
  // `settings` opts a case into a specific .claude/settings.json shape (Check 6 fixtures);
  // omitted, the child has none — the routekit-growth-adjacent "born ungoverned" state.
  if (settings !== undefined) {
    fs.mkdirSync(path.join(root, '.claude'), { recursive: true });
    fs.writeFileSync(
      path.join(root, '.claude', 'settings.json'),
      typeof settings === 'string' ? settings : JSON.stringify(settings, null, 2),
    );
  }
  fs.mkdirSync(path.join(root, 'routekit'), { recursive: true });
  // .rks/project.json — used for pinned read.
  fs.writeFileSync(
    path.join(root, '.rks/project.json'),
    JSON.stringify(pinned ? { id: 'child-x', pinned: true } : { id: 'child-x' }, null, 2),
  );
  // routekit/project.json — used by metadata.js for migrateConfig.
  fs.writeFileSync(
    path.join(root, 'routekit/project.json'),
    JSON.stringify({
      id: 'child-x',
      root,
      schemaVersion: 1,
      notes: { vaultPath: 'notes', dendronConfig: 'dendron.yml' },
      rag: { indexPath: 'routekit/rag/index.lance', enabled: true },
      kg: { configPath: 'routekit/kg.yaml' },
      llm: { providerEnvVar: 'ROUTEKIT_LLM_PROVIDER' },
      createdAt: Date.now(),
      updatedAt: Date.now(),
    }, null, 2),
  );
  const pointer = mcpPointsToShell
    ? path.join(mcpPointsToShell, 'packages/mcp-rks/bin/mcp-rks.mjs')
    : '/old/shell/packages/mcp-rks/bin/mcp-rks.mjs';
  fs.writeFileSync(
    path.join(root, '.mcp.json'),
    JSON.stringify({
      mcpServers: { rks: { command: 'node', args: [pointer], env: { ROUTEKIT_PROJECT_ID: 'child-x' } } },
    }, null, 2),
  );
  return root;
}

describe('routekit doctor — integration', () => {
  let shellRoot;
  let driftedChild;

  beforeEach(() => {
    shellRoot = setupShell();
    driftedChild = setupChild({ pinned: false });
    fs.writeFileSync(
      path.join(shellRoot, 'projects/index.jsonl'),
      JSON.stringify({ id: 'child-x', root: driftedChild, stack: 'app' }) + '\n',
    );
  });

  afterEach(() => {
    for (const dir of [shellRoot, driftedChild]) {
      if (dir) fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  function runDoctor(args = []) {
    return spawnSync(process.execPath, [CLI, 'doctor', ...args], {
      cwd: shellRoot,
      encoding: 'utf8',
      timeout: SPAWN_TIMEOUT,
      env: {
        ...isolatedGitEnv(),
        ROUTEKIT_SHELL_ROOT: shellRoot,
        ROUTEKIT_PROJECT_ID: 'routekit-shell-core',
      },
    });
  }

  it('reports drift on a drifted child and applies fixes; second run is clean', () => {
    const r1 = runDoctor([]);
    expect(r1.error).toBeUndefined();
    // The doctor subprocess must actually launch and succeed — a non-launching
    // CLI (e.g. a stale REPO_ROOT resolving to a nonexistent path) must fail
    // loudly here, not slip silently to the repin assertion below.
    expect(r1.status, `doctor first run must exit 0; stderr: ${r1.stderr}`).toBe(0);
    // First run repins the drifted child.
    const repinnedArgs = JSON.parse(fs.readFileSync(path.join(driftedChild, '.mcp.json'), 'utf8'));
    expect(repinnedArgs.mcpServers.rks.args[0]).toBe(
      path.join(shellRoot, 'packages/mcp-rks/bin/mcp-rks.mjs'),
    );
    // Second run sees no drift.
    const r2 = runDoctor([]);
    expect(r2.error).toBeUndefined();
    expect(r2.status, `stderr: ${r2.stderr}`).toBe(0);
  });

  // backlog.fix.doctor-child-runtime-gitignore-repair-and-tracked-audit — CLI VISIBILITY of Check 9.
  it('renders each appended runtime rule and each tracked runtime file for the child', () => {
    const g = (args) => {
      const r = spawnSync('git', args, { cwd: driftedChild, encoding: 'utf8', timeout: 15_000, env: isolatedGitEnv() });
      expect(r.error, `git ${args.join(' ')}`).toBeUndefined();
      expect(r.status, `git ${args.join(' ')}: ${r.stderr}`).toBe(0);
      return r.stdout;
    };
    g(['init', '-q']);
    expect(fs.realpathSync(g(['rev-parse', '--show-toplevel']).trim())).toBe(fs.realpathSync(driftedChild));
    fs.mkdirSync(path.join(driftedChild, '.rks/session/governor'), { recursive: true });
    fs.writeFileSync(path.join(driftedChild, '.rks/session/governor/abc.json'), '{}\n');
    g(['add', '-f', '.rks/session/governor/abc.json']);
    g(['-c', 'user.email=t@example.com', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', 'commit', '--no-verify', '-qm', 'seed']);

    const r = runDoctor([]);
    expect(r.error).toBeUndefined();
    const out = r.stdout || '';
    expect(out).toContain('child-x');
    // Each rule must appear on the 9a line itself: '.rks/session/' would otherwise also match the
    // 9b file line '.rks/session/governor/abc.json'.
    const added = out.split('\n').find((l) => l.includes('child child-x: runtime .gitignore: added ')) || '';
    for (const rule of [
      '.rks/runs/',
      '.rks/session/',
      '.rks/fetch-cache/',
      '.rks/state/interventions.jsonl',
      '.rks/test-runner-debug.json',
      '.rks/test-runner-full-output.txt',
    ]) {
      expect(added, out).toContain(rule);
    }
    expect(out).toContain('.rks/session/governor/abc.json');
    expect(out).toMatch(/child child-x: tracked runtime artifacts: 1 tracked/);
    // A tracked runtime artifact is non-recoverable: reported, never untracked.
    expect(r.status).toBe(1);
    expect(g(['ls-files']).split('\n')).toContain('.rks/session/governor/abc.json');
  });

  // Same story — ARCH Item 10 / R9: a skipped 9b audit must not render like a clean one.
  // driftedChild is mkdtemp under os.tmpdir() (:73). That alone does NOT make it non-git: TMPDIR
  // may sit inside a work tree on some host, and an inherited GIT_DIR overrides discovery. Non-git
  // status is established by construction (isolatedGitEnv(), which runDoctor also passes to the
  // CLI) and then MEASURED below under that same env, never assumed.
  it('renders the Check 9b skip reason for a non-git child', () => {
    const probe = spawnSync('git', ['rev-parse', '--is-inside-work-tree'], {
      cwd: driftedChild, encoding: 'utf8', timeout: 15_000, env: isolatedGitEnv(),
    });
    expect(probe.error, 'git must be installed and runnable for this witness').toBeUndefined();
    expect(fs.existsSync(path.join(driftedChild, '.git')), 'fixture must not carry its own .git').toBe(false);
    expect(probe.status, `precondition: under isolatedGitEnv() the fixture is not a git work tree (stdout ${probe.stdout})`).not.toBe(0);

    const r = runDoctor([]);
    expect(r.error).toBeUndefined();
    const out = r.stdout || '';
    const line = out.split('\n').find((l) => l.includes('child child-x: tracked runtime artifacts: audit skipped — '));
    expect(line, out).toBeDefined();
    expect(line.split('audit skipped — ')[1].trim()).toMatch(/^not a git work tree: \S/);
    expect(out).not.toMatch(/child child-x: tracked runtime artifacts: ok/);
  });

  it('--dry-run does not modify .mcp.json', () => {
    const before = fs.readFileSync(path.join(driftedChild, '.mcp.json'), 'utf8');
    const r = runDoctor(['--dry-run']);
    expect(r.error).toBeUndefined();
    const after = fs.readFileSync(path.join(driftedChild, '.mcp.json'), 'utf8');
    expect(after).toBe(before);
    expect(r.stdout || '').toContain('DRY RUN');
  });

  // backlog.fix.child-hook-registration-repair-and-audit — CLI VISIBILITY.
  // A finding present only in the returned object is invisible to the operator, which is
  // precisely how a child stayed ungoverned while `routekit doctor` printed health.
  it('renders a per-child hook-registration line and REPAIRS the routekit-growth shape', () => {
    fs.rmSync(driftedChild, { recursive: true, force: true });
    // Hook scripts on disk, .claude/settings.json carrying ONLY mcpServers — no hooks key.
    driftedChild = setupChild({
      mcpPointsToShell: shellRoot,
      settings: { mcpServers: { rks: { command: 'node', args: [] } } },
    });
    fs.writeFileSync(
      path.join(shellRoot, 'projects/index.jsonl'),
      JSON.stringify({ id: 'child-x', root: driftedChild, stack: 'app' }) + '\n',
    );

    const r = runDoctor([]);
    expect(r.error).toBeUndefined();
    expect(r.stdout || '').toMatch(/child child-x: hook registration:/);
    // Recoverable and repaired → exit 0, and the child is genuinely governed afterwards.
    expect(r.status, `stderr: ${r.stderr}`).toBe(0);
    const after = JSON.parse(fs.readFileSync(path.join(driftedChild, '.claude/settings.json'), 'utf8'));
    expect(Object.keys(after.hooks || {})).toEqual(['PreToolUse', 'PostToolUse']);
    expect(after.mcpServers).toEqual({ rks: { command: 'node', args: [] } }); // merge, not clobber
  });

  it('an unparseable child settings.json renders the line, is REFUSED, and exits non-zero', () => {
    fs.rmSync(driftedChild, { recursive: true, force: true });
    driftedChild = setupChild({ mcpPointsToShell: shellRoot, settings: '{ not valid json' });
    fs.writeFileSync(
      path.join(shellRoot, 'projects/index.jsonl'),
      JSON.stringify({ id: 'child-x', root: driftedChild, stack: 'app' }) + '\n',
    );
    const settingsPath = path.join(driftedChild, '.claude/settings.json');
    const before = fs.readFileSync(settingsPath, 'utf8');

    const r = runDoctor([]);
    expect(r.error).toBeUndefined();
    expect(r.stdout || '').toMatch(/child child-x: hook registration:.*unparseable/);
    expect(r.status).not.toBe(0); // the exit code reflects the finding
    expect(fs.readFileSync(settingsPath, 'utf8')).toBe(before); // never clobbered
  });

  // backlog.fix.child-rks-permission-allow-list — Check 7 CLI visibility + repair.
  const CHECKPOINTS = [
    'mcp__rks__rks_guardrails_off',
    'mcp__rks__rks_release',
    'mcp__rks__rks_publish',
    'mcp__rks__rks_publish_profiles',
  ];
  function useCheck7Child() {
    fs.rmSync(driftedChild, { recursive: true, force: true });
    driftedChild = setupChild({
      mcpPointsToShell: shellRoot,
      settings: { mcpServers: { rks: { command: 'node', args: [] } } },
    });
    fs.writeFileSync(
      path.join(shellRoot, 'projects/index.jsonl'),
      JSON.stringify({ id: 'child-x', root: driftedChild, stack: 'app' }) + '\n',
    );
    return path.join(driftedChild, '.claude/settings.json');
  }

  it('renders a per-child rks permissions line, repairs it, and a second run is byte-stable', () => {
    const settingsPath = useCheck7Child();
    const r1 = runDoctor([]);
    expect(r1.error).toBeUndefined();
    expect(r1.stdout || '').toMatch(/child child-x: rks permissions:.*mcp__rks__\*/);
    expect(r1.status, `stderr: ${r1.stderr}`).toBe(0);
    const after = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    expect(after.permissions.allow).toContain('mcp__rks__*');
    for (const t of CHECKPOINTS) expect(after.permissions.ask).toContain(t);
    const bytes = fs.readFileSync(settingsPath, 'utf8');
    const r2 = runDoctor([]);
    expect(r2.status, `stderr: ${r2.stderr}`).toBe(0);
    expect(fs.readFileSync(settingsPath, 'utf8')).toBe(bytes);
  });

  it('--dry-run prints the rks permissions line and leaves settings.json unchanged', () => {
    const settingsPath = useCheck7Child();
    const before = fs.readFileSync(settingsPath, 'utf8');
    const r = runDoctor(['--dry-run']);
    expect(r.error).toBeUndefined();
    expect(r.stdout || '').toMatch(/child child-x: rks permissions:/);
    expect(fs.readFileSync(settingsPath, 'utf8')).toBe(before);
  });

  it('pinned:true child with .mcp.json drift exits non-zero; args[0] unchanged', () => {
    // Replace the drifted child with a pinned one.
    fs.rmSync(driftedChild, { recursive: true, force: true });
    driftedChild = setupChild({ pinned: true });
    fs.writeFileSync(
      path.join(shellRoot, 'projects/index.jsonl'),
      JSON.stringify({ id: 'child-x', root: driftedChild, stack: 'app' }) + '\n',
    );
    const beforeArgs = JSON.parse(fs.readFileSync(path.join(driftedChild, '.mcp.json'), 'utf8'));
    const r = runDoctor([]);
    expect(r.error).toBeUndefined();
    expect(r.status).not.toBe(0); // non-recoverable finding.
    const afterArgs = JSON.parse(fs.readFileSync(path.join(driftedChild, '.mcp.json'), 'utf8'));
    expect(afterArgs.mcpServers.rks.args[0]).toBe(beforeArgs.mcpServers.rks.args[0]);
    expect(r.stdout || '').toMatch(/NON-RECOVERABLE/);
  });

  // backlog.fix.child-agent-prompts-never-refreshed-and-drift-invisible — CLI visibility of a
  // Check-2 (syncProject) overwrite of a differing child prompt file.
  it('prints each Check-2 prompt difference with the child id, file path and backup path', () => {
    // Shell ships an agent prompt; the child has a differing copy.
    fs.mkdirSync(path.join(shellRoot, '.rks', 'prompts'), { recursive: true });
    fs.writeFileSync(path.join(shellRoot, '.rks', 'prompts', 'agent-research.md'), '# research agent (shell, current)\n');
    fs.mkdirSync(path.join(driftedChild, '.rks', 'prompts'), { recursive: true });
    const childPrior = '# research agent (child, attach-time)\n';
    fs.writeFileSync(path.join(driftedChild, '.rks', 'prompts', 'agent-research.md'), childPrior);
    // Guarantee Check-2 hooks drift so the syncProject fixer runs: a template hook the child lacks.
    fs.writeFileSync(
      path.join(shellRoot, 'templates', 'generic', '.routekit', 'hooks', 'write', 'prompt-delivery-drift.mjs'),
      '// template-only hook\n',
    );

    const r = runDoctor([]);
    expect(r.error).toBeUndefined();
    const out = r.stdout || '';
    expect(out, r.stderr).toMatch(/child child-x: hooks drift/);
    const line = out.split('\n').find((l) => l.includes('.rks/prompts/agent-research.md')) || '';
    expect(line, out).toContain('child-x');
    const m = /(\.rks\/\.backup\/\S+\.bak\.\d+)/.exec(line);
    expect(m, line).not.toBeNull();
    const backupAbs = path.join(driftedChild, m[1]);
    expect(fs.existsSync(backupAbs)).toBe(true);
    expect(fs.readFileSync(backupAbs, 'utf8')).toBe(childPrior);
  });

  // backlog.fix.routekit-doctor-cli-prints-prompt-drift — Check 11 CLI visibility against a real fixture.
  const promptLines = (r) => (r.stdout || '')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.startsWith('child child-x: prompt drift:'));
  function shellPrompt(name, text) {
    fs.mkdirSync(path.join(shellRoot, '.rks', 'prompts'), { recursive: true });
    fs.writeFileSync(path.join(shellRoot, '.rks', 'prompts', name), text);
  }
  function childPrompt(name, text) {
    fs.mkdirSync(path.join(driftedChild, '.rks', 'prompts'), { recursive: true });
    fs.writeFileSync(path.join(driftedChild, '.rks', 'prompts', name), text);
  }

  it('Check 11: a drifted child prompt prints one prompt drift line with the post-sync result', () => {
    shellPrompt('agent-research.md', '# research agent (shell, current)\n');
    childPrompt('agent-research.md', '# research agent (child, stale)\n');
    // Same Check-2 trigger as the Check-2 prompt-difference test above: syncProject runs.
    fs.writeFileSync(
      path.join(shellRoot, 'templates', 'generic', '.routekit', 'hooks', 'write', 'prompt-delivery-drift.mjs'),
      '// template-only hook\n',
    );
    const r = runDoctor([]);
    expect(r.error).toBeUndefined();
    const lines = promptLines(r);
    expect(lines, r.stdout).toHaveLength(1);
    expect(lines[0]).toContain('drifted: agent-research.md');
    expect(lines[0]).toMatch(/— after sync: ok$/);
    expect(lines[0]).not.toContain('.rks/prompts/');
  });

  it('Check 11: --dry-run names drifted and missing prompts and says the sync would run', () => {
    shellPrompt('agent-research.md', '# research agent (shell)\n');
    shellPrompt('governor-qa.md', '# qa governor (shell)\n');
    childPrompt('agent-research.md', '# research agent (child)\n');
    const r = runDoctor(['--dry-run']);
    expect(r.error).toBeUndefined();
    const lines = promptLines(r);
    expect(lines, r.stdout).toHaveLength(1);
    expect(lines[0]).toContain('drifted: agent-research.md');
    expect(lines[0]).toContain('missing: governor-qa.md');
    expect(lines[0]).toMatch(/\(would sync\)$/);
    expect(lines[0]).not.toContain('after sync');
    expect(fs.existsSync(path.join(driftedChild, '.rks', 'prompts', 'governor-qa.md'))).toBe(false);
  });

  // backlog.fix.doctor-check11-fixer-names-failing-step — end-to-end witness for the sync-throws branch.
  // The child's .rks/prompts is a regular file: detection reports every shell prompt missing (no throw),
  // and the real syncProject's mkdir over that file throws. Check 2 must stay idle so that Check 11
  // runs its OWN real syncProject: setupChild omits the shell template's write/sample.mjs (hook drift,
  // so Check 2 would sync and Check 11 would only re-check), so the child gets a copy of it here.
  it('Check 11: a real syncProject that throws prints result unknown and an attributed NON-RECOVERABLE line', () => {
    fs.copyFileSync(
      path.join(shellRoot, 'templates', 'generic', '.routekit', 'hooks', 'write', 'sample.mjs'),
      path.join(driftedChild, '.routekit', 'hooks', 'write', 'sample.mjs'),
    );
    shellPrompt('agent-research.md', '# research agent (shell)\n');
    fs.mkdirSync(path.join(driftedChild, '.rks'), { recursive: true });
    fs.writeFileSync(path.join(driftedChild, '.rks', 'prompts'), 'not a directory\n');
    const r = runDoctor([]);
    expect(r.error).toBeUndefined();
    const lines = promptLines(r);
    expect(lines, r.stdout).toHaveLength(1);
    expect(lines[0]).toMatch(/fix or re-check failed, result unknown \(see NON-RECOVERABLE\)$/);
    const nrLines = `${r.stdout}\n${r.stderr}`
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l.includes('NON-RECOVERABLE check=11 id=child-x'));
    expect(nrLines, `${r.stdout}\n${r.stderr}`).toHaveLength(1);
    expect(nrLines[0]).toContain('prompt drift fixer syncProject failed');
    expect(nrLines[0]).toContain('EEXIST');
    expect(r.status).not.toBe(0);
  });

  it('Check 11: a child whose prompts match the shell prints prompt drift: ok', () => {
    shellPrompt('agent-research.md', '# research agent (same)\n');
    childPrompt('agent-research.md', '# research agent (same)\n');
    const r = runDoctor(['--dry-run']);
    expect(r.error).toBeUndefined();
    expect(promptLines(r), r.stdout).toEqual(['child child-x: prompt drift: ok']);
  });

  it('Check 11: a skipped check prints skipped with its reason, never ok', () => {
    expect(fs.existsSync(path.join(shellRoot, '.rks', 'prompts'))).toBe(false);
    const r = runDoctor(['--dry-run']);
    expect(r.error).toBeUndefined();
    const lines = promptLines(r);
    expect(lines, r.stdout).toHaveLength(1);
    expect(lines[0].startsWith('child child-x: prompt drift: skipped — '), lines[0]).toBe(true);
    expect(lines[0]).toContain('the shell has no .rks/prompts');
    expect(lines[0]).not.toContain('prompt drift: ok');
  });

  it('Check 11: an unreadable child prompt prints UNVERIFIABLE with its reason', () => {
    shellPrompt('agent-research.md', '# research agent (shell)\n');
    // A directory where the prompt file should be: hashing it throws, so the check cannot judge it.
    fs.mkdirSync(path.join(driftedChild, '.rks', 'prompts', 'agent-research.md'), { recursive: true });
    const r = runDoctor(['--dry-run']);
    expect(r.error).toBeUndefined();
    const lines = promptLines(r);
    expect(lines, r.stdout).toHaveLength(1);
    expect(lines[0].startsWith('child child-x: prompt drift: UNVERIFIABLE — '), lines[0]).toBe(true);
    expect(lines[0]).toContain('prompt drift check against');
    expect(lines[0]).not.toContain('prompt drift: ok');
    expect(r.status).not.toBe(0);
  });

  it('prints no prompt-difference line when the shell has no .rks/prompts', () => {
    expect(fs.existsSync(path.join(shellRoot, '.rks', 'prompts'))).toBe(false);
    const r = runDoctor([]);
    expect(r.error).toBeUndefined();
    const lines = (r.stdout || '').split('\n');
    expect(lines.some((l) => l.includes('fixers applied:')), r.stdout).toBe(true);
    expect(lines.filter((l) => l.includes('.rks/prompts/'))).toEqual([]);
  });
});
