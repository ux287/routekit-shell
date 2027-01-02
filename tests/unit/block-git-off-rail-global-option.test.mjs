/**
 * block-git-during-off-rail: git global options before the verb must not hide a write.
 * Story: backlog.fix.off-rail-git-global-option-hides-push
 *
 * Runs the canonical hook as a child process with hooks.bak present (off-rail), the same
 * way tests/unit/block-git-off-rail-text-mention.test.mjs does.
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
const CANONICAL_HOOK = path.join(REPO_ROOT, 'packages/hooks', HOOK_REL);
const TEMPLATE_HOOK = path.join(REPO_ROOT, 'templates/generic/.routekit/hooks', HOOK_REL);
const DEPLOYED_CANDIDATES = [
  path.join(REPO_ROOT, '.routekit/hooks', HOOK_REL),
  path.join(REPO_ROOT, '.routekit/hooks.bak', HOOK_REL),
];
const SHIP = 'mcp__rks__rks_guardrails_on';
const ABORT = 'mcp__rks__rks_guardrails_abort';

function runHook(command, projectDir, { offRail = true } = {}) {
  if (offRail) fs.mkdirSync(path.join(projectDir, '.routekit', 'hooks.bak'), { recursive: true });
  const result = spawnSync('node', [CANONICAL_HOOK], {
    // Off-rail the hook denies a payload without an absolute cwd (backlog.fix.protect-rks-state-and-mcp-json-every-posture).
    input: JSON.stringify({ tool_name: 'Bash', tool_input: { command }, cwd: projectDir }),
    encoding: 'utf8',
    env: { ...process.env, CLAUDE_PROJECT_DIR: projectDir, RKS_GUARDRAILS: '' },
    timeout: 15000,
  });
  let hso = {};
  try {
    hso = JSON.parse(result.stdout).hookSpecificOutput || {};
  } catch {
    hso = {};
  }
  const context = hso.additionalContext || '';
  return {
    exitCode: result.status,
    stdout: result.stdout || '',
    decision: hso.permissionDecision,
    reason: hso.permissionDecisionReason || '',
    routedAgent: (context.match(/^\s*agent:\s*(\S+)/m) || [])[1] || null,
  };
}

function verdict(r) {
  if (r.exitCode === 0 && r.stdout.trim() === '') return 'allow';
  if (r.decision !== 'deny') return `unexpected:${r.exitCode}`;
  if (r.routedAgent === SHIP || r.routedAgent === ABORT) return r.routedAgent;
  // backlog.fix.offrail-bash-deny-undeclared-commands: every off-rail Bash command routeGitWrite does not route.
  if (/offrail_bash_(undeclared|no_session)/.test(r.reason)) return 'offrail-bash';
  return 'deny-other';
}

const SHIP_WITH_OPTION = [
  ['git -c user.name=x commit -m y', 'commit'],
  ['git --git-dir=.git push', 'push'],
  ['git --work-tree . push', 'push'],
  ['git --no-pager push', 'push'],
];
const DISCARD_WITH_OPTION = ['git -C some/dir reset --hard', 'git -C some/dir checkout -- .'];
const READ_WITH_OPTION = ['git -C some/dir status', 'git -C some/dir log', 'git -C some/dir diff'];

// Verdicts observed before this change, for commands with no global option.
const REGRESSION_TABLE = [
  ['git reset --hard HEAD', ABORT],
  ['git restore .', ABORT],
  ['git stash push -m wip', ABORT],
  ['git clean -fd', ABORT],
  ['git checkout -- .', ABORT],
  ['git checkout -- src/app.ts', ABORT],
  ['git add .', SHIP],
  ['git commit -m x', SHIP],
  ['git push', SHIP],
  ['git merge feature', SHIP],
  ['git rebase main', SHIP],
  ['git cherry-pick abc123', SHIP],
  ['git revert abc123', SHIP],
  ['git rm a.md', SHIP],
  ['git tag v1.0.0', SHIP],
  ['git apply x.patch', SHIP],
  ['git am x.patch', SHIP],
  // Allowed before backlog.fix.offrail-bash-deny-undeclared-commands; every one is now the off-rail Bash deny.
  ['git status', 'offrail-bash'],
  ['git log --oneline -5', 'offrail-bash'],
  ['git diff HEAD', 'offrail-bash'],
  ['git show HEAD', 'offrail-bash'],
  ['git branch --list', 'offrail-bash'],
  ['git checkout main', 'offrail-bash'],
  ['git checkout HEAD -- src/app.ts', 'offrail-bash'],
  ['git tag -l', 'offrail-bash'],
];

describe('block-git-during-off-rail global options before the verb', () => {
  let projectDir;
  beforeEach(() => {
    projectDir = makeTempDir('block-git-global-opt');
  });

  it('denies git -C some/dir push with the same reason and ship redirect as git push', () => {
    const plain = runHook('git push', projectDir);
    const withOption = runHook('git -C some/dir push', projectDir);
    expect(plain.decision).toBe('deny');
    expect(withOption.decision).toBe('deny');
    expect(withOption.routedAgent).toBe(SHIP);
    expect(withOption.routedAgent).toBe(plain.routedAgent);
    expect(withOption.reason).toBe(plain.reason);
    expect(withOption.reason).toContain('(git push detected)');
  });

  it('denies -c, --git-dir=, --work-tree and --no-pager writes with the ship redirect', () => {
    const bad = [];
    for (const [cmd, verb] of SHIP_WITH_OPTION) {
      const r = runHook(cmd, projectDir);
      if (r.decision !== 'deny' || r.routedAgent !== SHIP || !r.reason.includes(`git ${verb}`)) {
        bad.push([cmd, r.decision, r.routedAgent, r.reason]);
      }
    }
    expect(bad).toEqual([]);
  });

  it('routes git -C some/dir reset --hard and git -C some/dir checkout -- . to the discard redirect', () => {
    const got = DISCARD_WITH_OPTION.map((c) => [c, verdict(runHook(c, projectDir))]);
    expect(got).toEqual(DISCARD_WITH_OPTION.map((c) => [c, ABORT]));
  });

  it('denies git -C some/dir status, log and diff with the off-rail Bash deny', () => {
    const got = READ_WITH_OPTION.map((c) => [c, verdict(runHook(c, projectDir))]);
    expect(got).toEqual(READ_WITH_OPTION.map((c) => [c, 'offrail-bash']));
  });

  it('keeps the read-only tag rule behind a global option', () => {
    expect(verdict(runHook('git -C some/dir tag -l', projectDir))).toBe('offrail-bash');
    expect(verdict(runHook('git -C some/dir tag v1', projectDir))).toBe(SHIP);
  });

  it('keeps every verdict from before the change for commands without a global option', () => {
    const mismatches = [];
    for (const [cmd, expected] of REGRESSION_TABLE) {
      const got = verdict(runHook(cmd, projectDir));
      if (got !== expected) mismatches.push([cmd, expected, got]);
    }
    expect(mismatches).toEqual([]);
  });

  it('denies plain-text mentions of a git write behind a global option with the off-rail Bash deny, not a redirect', () => {
    const mentions = ["echo 'git -C some/dir push'", "grep -n 'git --no-pager push' notes.md"];
    const got = mentions.map((c) => [c, verdict(runHook(c, projectDir))]);
    expect(got).toEqual(mentions.map((c) => [c, 'offrail-bash']));
  });

  it('keeps the regex block when the command cannot be parsed', () => {
    expect(verdict(runHook("git push 'unterminated", projectDir))).toBe(SHIP);
  });

  it('still denies a protected pathspec behind -C', () => {
    const r = runHook('git -C .rks checkout -- project.json', projectDir);
    expect(r.exitCode).toBe(0);
    expect(r.decision).toBe('deny');
  });

  it('prints nothing without an off-rail session', () => {
    const onRail = makeTempDir('block-git-global-opt-onrail');
    const commands = [
      'git -C some/dir push',
      ...SHIP_WITH_OPTION.map(([c]) => c),
      ...DISCARD_WITH_OPTION,
      ...READ_WITH_OPTION,
      'git -C some/dir tag v1',
    ];
    const noisy = [];
    for (const c of commands) {
      const r = runHook(c, onRail, { offRail: false });
      if (r.exitCode !== 0 || r.stdout.trim() !== '') noisy.push(c);
    }
    expect(noisy).toEqual([]);
  });

  it('keeps the canonical, deployed and template copies byte-identical', () => {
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
});
