/**
 * block-git-during-off-rail: git words in text vs git commands.
 * Story: backlog.fix.off-rail-git-text-read-as-command
 *
 * Group 1 (may run git): today's deny and redirect.
 * Group 2 (plain-text mention via cat/tee/echo/printf/grep): allowed.
 * Group 3 (python/python3/node/perl/sed/awk script with a quoted mention): denied with an
 * honest message and no ship or abort redirect.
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
const HOOKS_SRC = path.join(REPO_ROOT, 'packages/hooks');
const CANONICAL_HOOK = path.join(HOOKS_SRC, HOOK_REL);
const TEMPLATE_HOOK = path.join(REPO_ROOT, 'templates/generic/.routekit/hooks', HOOK_REL);
const DEPLOYED_CANDIDATES = [
  path.join(REPO_ROOT, '.routekit/hooks', HOOK_REL),
  path.join(REPO_ROOT, '.routekit/hooks.bak', HOOK_REL),
];
const SHIP = 'mcp__rks__rks_guardrails_on';
const ABORT = 'mcp__rks__rks_guardrails_abort';

function runHook(hookPath, command, projectDir, { offRail = true } = {}) {
  if (offRail) fs.mkdirSync(path.join(projectDir, '.routekit', 'hooks.bak'), { recursive: true });
  const result = spawnSync('node', [hookPath], {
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
    context,
    routedAgent: (context.match(/^\s*agent:\s*(\S+)/m) || [])[1] || null,
  };
}

function honestProblems(r) {
  const text = `${r.reason}\n${r.context}`;
  const problems = [];
  if (r.decision !== 'deny') problems.push(`decision ${r.decision}`);
  for (const re of [/git words/i, /does not know/i, /nothing was run/i, /still open/i, /Edit or Write tool/i]) {
    if (!re.test(text)) problems.push(`missing ${re}`);
  }
  for (const banned of ['rks_guardrails_on', 'rks_guardrails_abort', 'done with your changes', 'DISCARD']) {
    if (text.includes(banned)) problems.push(`contains ${banned}`);
  }
  return problems;
}

function verdict(r) {
  if (r.exitCode === 0 && r.stdout.trim() === '') return 'allow';
  if (r.decision !== 'deny') return `unexpected:${r.exitCode}`;
  if (r.routedAgent === SHIP || r.routedAgent === ABORT) return r.routedAgent;
  // backlog.fix.offrail-bash-deny-undeclared-commands: every off-rail Bash command routeGitWrite does not route.
  if (/offrail_bash_(undeclared|no_session)/.test(r.reason)) return 'offrail-bash';
  return honestProblems(r).length === 0 ? 'group3' : 'deny-other';
}

const CAT_PUSH = "cat > notes.txt <<'EOF'\nrun git push when done\nEOF";
const CAT_RESET = "cat > notes.txt <<'EOF'\nthen git reset --hard\nEOF";
const ECHO_PUSH = "echo 'run git push later'";
const GREP_PUSH = "grep -n 'git push' notes.md";
const GROUP2 = [CAT_PUSH, CAT_RESET, ECHO_PUSH, GREP_PUSH];

const PY_HEREDOC = "python3 - <<'EOF'\nimport pathlib\np = pathlib.Path('notes.md')\np.write_text(p.read_text() + 'Never run git push here.')\nEOF";
const NODE_HEREDOC = "node --input-type=module - <<'EOF'\n// keep git stash push out of this script\nconsole.log('ok');\nEOF";
const SCRIPT_ONE_LINERS = [
  "python -c 'print(\"git push\")'",
  "python3 -c 'print(\"git push\")'",
  "node -e 'console.log(\"git push\")'",
  "perl -e 'print \"git push\"'",
  "sed -i 's/old/git push/' notes.md",
  "awk '{print \"git push\"}' notes.md",
];
const GROUP3 = [PY_HEREDOC, NODE_HEREDOC, ...SCRIPT_ONE_LINERS];

const PUSH_DENIED = [
  'git push',
  'git push origin x',
  '/usr/bin/git push',
  'true && git push',
  'echo hi\ngit push',
  'bash -c "git push"',
  "sh <<'E'\ngit push\nE",
  "eval 'git push'",
  'echo "$(git push)"',
  'echo `git push`',
  "echo 'git push' | sh",
  'cat <<E\n$(git push)\nE',
  "cat <<'E'\ntext\nE\ngit push",
  "cat > x.sh <<'E'\ngit push\nE\nsh x.sh",
];

const NEVER_A_MENTION = [
  ["sh -c 'git push'", SHIP],
  ["bash -c 'git push'", SHIP],
  ['xargs git push', SHIP],
  ['env git push', SHIP],
  ["ssh host 'git push'", SHIP],
  ["bash -c 'git reset --hard'", ABORT],
  ["FOO=1 echo 'git push'", SHIP],
  ['echo "git push $HOME"', SHIP],
  ['echo "git push\\n"', SHIP],
  ["echo 'git push' | cat", SHIP],
  ["echo 'git push'; ls", SHIP],
  ["cat <(echo 'git push')", SHIP],
  ["echo 'git push' && git commit -m x", SHIP],
];

const DISCARD = ['git reset --hard HEAD', 'git restore .', 'git stash push -m wip', 'git clean -fd', 'git checkout -- .'];

const REGRESSION_TABLE = [
  ...DISCARD.map((c) => [c, ABORT]),
  ['git add .', SHIP],
  ['git commit -m x', SHIP],
  ['git merge feature', SHIP],
  ['git tag v1.0.0', SHIP],
  ['git apply x.patch', SHIP],
  ...PUSH_DENIED.map((c) => [c, SHIP]),
  ...NEVER_A_MENTION,
  ...GROUP3.map((c) => [c, 'group3']),
  ...GROUP2.map((c) => [c, 'offrail-bash']),
];

function tempHooks(mutate) {
  const tmp = makeTempDir('block-git-text-hooks');
  for (const tier of ['system', 'lib']) {
    fs.cpSync(path.join(HOOKS_SRC, tier), path.join(tmp, tier), { recursive: true });
  }
  const hook = path.join(tmp, HOOK_REL);
  if (mutate) fs.writeFileSync(hook, mutate(fs.readFileSync(hook, 'utf8')));
  return hook;
}

describe('block-git-during-off-rail git words in text', () => {
  let projectDir;
  beforeEach(() => {
    projectDir = makeTempDir('block-git-text');
  });

  it('denies a quoted heredoc written with cat > file that mentions git push or git reset with the off-rail Bash deny, not a redirect', () => {
    const got = [CAT_PUSH, CAT_RESET].map((c) => [c, verdict(runHook(CANONICAL_HOOK, c, projectDir))]);
    expect(got).toEqual([[CAT_PUSH, 'offrail-bash'], [CAT_RESET, 'offrail-bash']]);
  });

  it('denies a Python heredoc edit script that mentions git push with the honest message', () => {
    const r = runHook(CANONICAL_HOOK, PY_HEREDOC, projectDir);
    expect(r.exitCode).toBe(0);
    expect(honestProblems(r)).toEqual([]);
  });

  it('denies a node module heredoc whose comment mentions git stash push with the honest message', () => {
    const r = runHook(CANONICAL_HOOK, NODE_HEREDOC, projectDir);
    expect(r.exitCode).toBe(0);
    expect(honestProblems(r)).toEqual([]);
  });

  it('denies one-line python, python3, node, perl, sed and awk scripts that mention git push with the honest message', () => {
    const bad = [];
    for (const c of SCRIPT_ONE_LINERS) {
      const problems = honestProblems(runHook(CANONICAL_HOOK, c, projectDir));
      if (problems.length) bad.push([c, problems]);
    }
    expect(bad).toEqual([]);
  });

  it('denies echo and grep that only mention git push with the off-rail Bash deny, not a redirect', () => {
    const got = [ECHO_PUSH, GREP_PUSH].map((c) => [c, verdict(runHook(CANONICAL_HOOK, c, projectDir))]);
    expect(got).toEqual([[ECHO_PUSH, 'offrail-bash'], [GREP_PUSH, 'offrail-bash']]);
  });

  it('denies real and hidden git pushes with the ship redirect', () => {
    const bad = [];
    for (const c of PUSH_DENIED) {
      const r = runHook(CANONICAL_HOOK, c, projectDir);
      if (r.decision !== 'deny' || r.routedAgent !== SHIP || !r.reason.includes('(git push detected)')) bad.push(c);
    }
    expect(bad).toEqual([]);
  });

  it('never treats shells, assignments, pipes, chains or unsafe quoting as a mention', () => {
    const bad = [];
    for (const [c, expected] of NEVER_A_MENTION) {
      const got = verdict(runHook(CANONICAL_HOOK, c, projectDir));
      if (got !== expected) bad.push([c, expected, got]);
    }
    expect(bad).toEqual([]);
  });

  it('gives the ship redirect for unbalanced quotes and two heredocs', () => {
    const cmds = ["echo 'git push", "cat <<'A' <<'B'\ngit push\nA\ntext\nB"];
    const got = cmds.map((c) => verdict(runHook(CANONICAL_HOOK, c, projectDir)));
    expect(got).toEqual([SHIP, SHIP]);
  });

  it('gives the ship redirect when the mention classifier throws', () => {
    const decl = 'function classifyGitMention(';
    expect(fs.readFileSync(CANONICAL_HOOK, 'utf8')).toContain(decl);
    const intact = tempHooks(null);
    expect(verdict(runHook(intact, CAT_PUSH, projectDir))).toBe('offrail-bash');
    const faulted = tempHooks((src) =>
      src.replace(decl, 'function classifyGitMention() { throw new Error("forced classifier fault"); }\nfunction classifyGitMentionUnused('),
    );
    const r = runHook(faulted, CAT_PUSH, projectDir);
    expect(r.decision).toBe('deny');
    expect(r.routedAgent).toBe(SHIP);
    expect(r.reason).toContain('(git push detected)');
    expect(r.reason).not.toMatch(/hook-output\.mjs|protected-rks-paths\.mjs/);
  });

  it('keeps every verdict from before the change except plain-text mentions', () => {
    const mismatches = [];
    for (const [c, expected] of REGRESSION_TABLE) {
      const got = verdict(runHook(CANONICAL_HOOK, c, projectDir));
      if (got !== expected) mismatches.push([c, expected, got]);
    }
    const allowed = REGRESSION_TABLE.filter(([, e]) => e === 'allow').map(([c]) => c);
    expect(mismatches).toEqual([]);
    // No off-rail Bash command is allowed any more (backlog.fix.offrail-bash-deny-undeclared-commands).
    expect(allowed).toEqual([]);
  });

  it('routes discard verbs to abort and keeps the read-only tag rule', () => {
    const got = DISCARD.map((c) => verdict(runHook(CANONICAL_HOOK, c, projectDir)));
    expect(got).toEqual(DISCARD.map(() => ABORT));
    expect(verdict(runHook(CANONICAL_HOOK, 'git tag -l', projectDir))).toBe('offrail-bash');
    expect(verdict(runHook(CANONICAL_HOOK, 'git tag v1', projectDir))).toBe(SHIP);
  });

  it('still denies a plain-text mention that names a protected rks file', () => {
    const r = runHook(CANONICAL_HOOK, "grep -n 'git push' .rks/project.json", projectDir);
    expect(r.decision).toBe('deny');
    expect(r.reason).toMatch(/offrail_bash_(undeclared|no_session)/);
  });

  it('prints nothing without an off-rail session', () => {
    const onRail = makeTempDir('block-git-text-onrail');
    const noisy = [];
    for (const c of [...GROUP2, ...GROUP3, 'git push', 'git reset --hard HEAD']) {
      const r = runHook(CANONICAL_HOOK, c, onRail, { offRail: false });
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
