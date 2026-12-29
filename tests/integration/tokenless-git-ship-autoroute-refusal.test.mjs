/**
 * backlog.fix.tokenless-autoroute-git-ship-agents-unmapped
 *
 * A tokenless call to one of the fourteen git, ship and visual tools used to be auto-routed to the
 * LLM git or ship agent, which can commit, push, reset, tag, merge PRs and delete branches with no
 * session. Their TOOL_TO_AGENT_MAP entries are removed, so the armed token gate refuses the call,
 * except rks_git_state: a tokenless call on a local lane runs its read-only handler (admission row
 * session.token.tokenless-read-only, user decision) and the remote lane refuses it.
 *
 * Harness (precedent: tests/integration/supplied-invalid-token-autoroute-refusal.test.mjs): the
 * fixture env is set BEFORE server.mjs is imported, so loadProjectContext resolves to the fixture
 * root. callArmed sets NODE_ENV=production and clears RKS_TEST_MODE for one call, so the token gate
 * runs. It also clears RKS_SKIP_PREFLIGHT, which no longer skips preflight or the token gate
 * (backlog.fix.preflight-no-env-bypass). runAgent is mocked to RESOLVE, so an auto-route
 * would be observable: the spy fires and the body carries _autoRouted.
 *
 * Positive control: dendron_read_note. It routes through runAgent (not a directHandler) and stays
 * mapped after backlog.fix.tokenless-autoroute-write-agents-unmapped and
 * backlog.fix.tokenless-dendron-autoroute-bypasses-write-checks.
 *
 * The fixture repo is on branch staging: tokenless ship-tool calls reach preflight before the token
 * gate, and rks_release preflight (release_ready) refuses any other branch.
 */
import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

vi.mock('../../packages/mcp-rks/src/agents/runner.mjs', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, runAgent: vi.fn(async () => ({ ok: true, summary: 'auto-routed agent answer' })) };
});

const PROJECT_ID = 'routekit-shell-core';
const BRANCH = 'staging';
const SPAWN_MS = 10_000;
const CASE_MS = 120_000;
const CONTROL_TOOL = 'dendron_read_note';
const CONTROL_ARGS = { projectId: PROJECT_ID, filename: 'fixture.tokenless-note' };
const GATE_ENV = ['NODE_ENV', 'RKS_SKIP_PREFLIGHT', 'RKS_TEST_MODE'];
const FIXTURE_ENV = ['ROUTEKIT_PROJECT_ROOT', 'ROUTEKIT_PROJECT_ID', 'RKS_PROJECT_ROOT', 'RKS_VIA', 'RKS_VIA_DEFAULT', 'DENDRON_VAULT_PATH', 'ROUTEKIT_NOTES_DIR', 'HOME', 'USERPROFILE', 'XDG_CONFIG_HOME'];
const READ_ONLY_LANES = { ide: 'full', dispatch: 'full', call: 'read-only', mcp: 'read-only' };

const GIT_TOOLS = ['rks_git_branch', 'rks_checkout', 'rks_branch_repair', 'rks_git_merge', 'rks_reset', 'rks_revert', 'rks_tag', 'rks_cherry_pick', 'rks_sync_staging'];
const SHIP_TOOLS = ['rks_staging_pr', 'rks_staging_merge', 'rks_release'];
const HANDLED_TOOLS = ['rks_git_state', ...GIT_TOOLS, ...SHIP_TOOLS];
const UNMAPPED_TOOLS = [...HANDLED_TOOLS, 'rks_agent_visual'];
const TOOL_ARGS = {
  rks_git_state: {},
  rks_git_branch: { name: 'feature/tokenless', type: 'feature' },
  rks_checkout: { branch: 'main', force: true },
  rks_branch_repair: { branch: BRANCH, target: 'HEAD' },
  rks_git_merge: { targetBranch: 'main', deleteBranch: true },
  rks_reset: { mode: 'hard', target: 'HEAD' },
  rks_revert: { commit: 'HEAD' },
  rks_tag: { action: 'create', name: 'v9.9.9' },
  rks_cherry_pick: { commit: 'HEAD' },
  rks_sync_staging: { strategy: 'auto' },
  rks_staging_pr: { title: 'tokenless' },
  rks_staging_merge: { prNumber: 1 },
  rks_release: { version: 'patch' },
  rks_agent_visual: { request: 'Perform visual QA check' },
};
const argsFor = (tool, extra = {}) => ({ projectId: PROJECT_ID, ...TOOL_ARGS[tool], ...extra });

const prevEnv = Object.fromEntries(FIXTURE_ENV.map((k) => [k, process.env[k]]));
const tmpBase = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tokenless-git-ship-')));
// Temp HOME, set before any git spawn or server import: nothing in this file reads the real home
// (~/.config/routekit, ~/.ssh, ~/.gitconfig). Restored in afterAll through FIXTURE_ENV.
const tmpHome = path.join(tmpBase, 'home');
fs.mkdirSync(path.join(tmpHome, '.config'), { recursive: true });
process.env.HOME = tmpHome;
process.env.USERPROFILE = tmpHome;
process.env.XDG_CONFIG_HOME = path.join(tmpHome, '.config');
const git = (root, args) => spawnSync('git', args, { cwd: root, encoding: 'utf8', timeout: SPAWN_MS });
function gitOut(root, args) {
  const r = git(root, args);
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr || r.error}`);
  return r.stdout;
}

function makeFixture(name, extra = {}) {
  const root = path.join(tmpBase, name);
  fs.mkdirSync(path.join(root, '.rks'), { recursive: true });
  fs.mkdirSync(path.join(root, 'routekit'), { recursive: true });
  fs.mkdirSync(path.join(root, 'notes'), { recursive: true });
  const projectJson = { id: PROJECT_ID, root, kgFile: 'routekit/kg.yaml', notes: { vaultPath: 'notes' }, ...extra };
  fs.writeFileSync(path.join(root, '.rks', 'project.json'), JSON.stringify(projectJson, null, 2));
  fs.writeFileSync(path.join(root, 'routekit', 'kg.yaml'), 'project: fixture\n');
  fs.writeFileSync(path.join(root, '.gitignore'), '.rks/*\n!.rks/project.json\n');
  fs.writeFileSync(path.join(root, 'file.txt'), 'committed\n');
  gitOut(root, ['init', '-b', BRANCH]);
  gitOut(root, ['config', 'user.email', 'fixture@test.invalid']);
  gitOut(root, ['config', 'user.name', 'Fixture']);
  gitOut(root, ['config', 'commit.gpgsign', 'false']);
  gitOut(root, ['add', '-A']);
  gitOut(root, ['commit', '-m', 'fixture', '--no-verify']);
  return root;
}

const fixtureRoot = makeFixture('full-lane');
const readOnlyRoot = makeFixture('read-only-lane', { lanes: READ_ONLY_LANES });
process.env.ROUTEKIT_PROJECT_ROOT = fixtureRoot;
process.env.ROUTEKIT_PROJECT_ID = PROJECT_ID;
for (const k of ['RKS_PROJECT_ROOT', 'RKS_VIA', 'RKS_VIA_DEFAULT', 'DENDRON_VAULT_PATH', 'ROUTEKIT_NOTES_DIR']) delete process.env[k];

const { runAgent } = await import('../../packages/mcp-rks/src/agents/runner.mjs');
const { createServer, TOOL_TO_AGENT_MAP } = await import('../../packages/mcp-rks/src/server.mjs');
const { createSession, endSession } = await import('../../packages/mcp-rks/src/shared/governor-token.mjs');
const { getAgent, initProjectAgents } = await import('../../packages/mcp-rks/src/agents/registry.mjs');
const { READ_ONLY_TOOLS } = await import('../../packages/mcp-rks/src/shared/lane-policy.mjs');
const { createHandlerRegistry } = await import('../../packages/mcp-rks/src/server/handlers/registry.mjs');
const { registerGitHandlers } = await import('../../packages/mcp-rks/src/server/handlers/git.mjs');
const { registerShipHandlers } = await import('../../packages/mcp-rks/src/server/handlers/ship.mjs');
const { registerProjectMetaHandlers } = await import('../../packages/mcp-rks/src/server/handlers/project-meta.mjs');

async function callArmed(name, args) {
  const prev = Object.fromEntries(GATE_ENV.map((k) => [k, process.env[k]]));
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  const server = createServer();
  const client = new Client({ name: 'tokenless-git-ship-test', version: '0.0.0' }, { capabilities: {} });
  await Promise.all([server.connect(serverT), client.connect(clientT)]);
  process.env.NODE_ENV = 'production';
  delete process.env.RKS_SKIP_PREFLIGHT;
  delete process.env.RKS_TEST_MODE;
  try {
    const res = await client.callTool({ name, arguments: args });
    return res?.content?.[0]?.text ?? '';
  } finally {
    for (const k of GATE_ENV) { if (prev[k] === undefined) delete process.env[k]; else process.env[k] = prev[k]; }
    await client.close().catch(() => {});
  }
}

async function withLane(root, via, fn) {
  const prevRoot = process.env.ROUTEKIT_PROJECT_ROOT;
  const prevVia = process.env.RKS_VIA;
  process.env.ROUTEKIT_PROJECT_ROOT = root;
  process.env.RKS_VIA = via;
  try {
    return await fn();
  } finally {
    if (prevRoot === undefined) delete process.env.ROUTEKIT_PROJECT_ROOT; else process.env.ROUTEKIT_PROJECT_ROOT = prevRoot;
    if (prevVia === undefined) delete process.env.RKS_VIA; else process.env.RKS_VIA = prevVia;
  }
}

const parse = (body) => { try { return JSON.parse(body); } catch { return null; } };
const outcome = (tool, body) => ({ tool, error: parse(body)?.error ?? null, autoRouted: String(body).includes('_autoRouted') });
const refused = (tool) => ({ tool, error: 'unauthorized', autoRouted: false });
const snapshot = (root) => ({
  head: gitOut(root, ['rev-parse', 'HEAD']).trim(),
  branch: gitOut(root, ['rev-parse', '--abbrev-ref', 'HEAD']).trim(),
  branches: gitOut(root, ['branch', '--list', '--format=%(refname:short)']),
  tags: gitOut(root, ['tag', '--list']),
  status: gitOut(root, ['status', '--porcelain']),
});

beforeEach(() => {
  vi.mocked(runAgent).mockClear();
});

afterAll(() => {
  for (const k of FIXTURE_ENV) { if (prevEnv[k] === undefined) delete process.env[k]; else process.env[k] = prevEnv[k]; }
  try { fs.rmSync(tmpBase, { recursive: true, force: true }); } catch { /* best-effort */ }
});

describe('tokenless git and ship tools are not auto-routed', () => {
  it('TOOL_TO_AGENT_MAP has no git, ship or visual entry', () => {
    expect(UNMAPPED_TOOLS).toHaveLength(14);
    expect(UNMAPPED_TOOLS.filter((tool) => Object.hasOwn(TOOL_TO_AGENT_MAP, tool))).toEqual([]);
    const retiredAgents = Object.entries(TOOL_TO_AGENT_MAP)
      .filter(([, entry]) => ['git', 'ship', 'visual'].includes(entry?.agent))
      .map(([tool]) => tool);
    expect(retiredAgents).toEqual([]);
    // Non-vacuity: the map is still populated, so the empty filters above read a real object.
    expect(Object.hasOwn(TOOL_TO_AGENT_MAP, CONTROL_TOOL)).toBe(true);
  }, CASE_MS);

  it('positive control, a still-mapped tool reaches runAgent once', async () => {
    expect(TOOL_TO_AGENT_MAP[CONTROL_TOOL].directHandler).toBeUndefined();
    const body = await callArmed(CONTROL_TOOL, CONTROL_ARGS);
    expect(body).toContain('_autoRouted');
    expect(runAgent, 'the runAgent mock did not intercept; every zero in this file would be vacuous').toHaveBeenCalledTimes(1);
  }, CASE_MS);

  it('tokenless git tools are refused unauthorized with no agent run', async () => {
    expect(GIT_TOOLS).toHaveLength(9);
    const before = snapshot(fixtureRoot);
    const results = [];
    for (const tool of GIT_TOOLS) results.push(outcome(tool, await callArmed(tool, argsFor(tool))));
    expect(results).toEqual(GIT_TOOLS.map(refused));
    expect(runAgent).toHaveBeenCalledTimes(0);
    expect(snapshot(fixtureRoot)).toEqual(before);
  }, CASE_MS);

  it('a tokenless hard rks_reset leaves HEAD, index and working tree unchanged', async () => {
    const file = path.join(fixtureRoot, 'file.txt');
    fs.writeFileSync(file, 'staged\n');
    gitOut(fixtureRoot, ['add', 'file.txt']);
    fs.writeFileSync(file, 'unstaged\n');
    try {
      const read = () => ({
        head: gitOut(fixtureRoot, ['rev-parse', 'HEAD']).trim(),
        staged: gitOut(fixtureRoot, ['diff', '--cached']),
        unstaged: gitOut(fixtureRoot, ['diff']),
        bytes: fs.readFileSync(file).toString('base64'),
      });
      const before = read();
      expect(before.staged, 'fixture has no staged change').toContain('+staged');
      expect(before.unstaged, 'fixture has no unstaged change').toContain('+unstaged');
      const body = await callArmed('rks_reset', argsFor('rks_reset'));
      expect(outcome('rks_reset', body)).toEqual(refused('rks_reset'));
      expect(runAgent).toHaveBeenCalledTimes(0);
      expect(read()).toEqual(before);
    } finally {
      gitOut(fixtureRoot, ['reset', '--hard', 'HEAD']);
    }
  }, CASE_MS);

  it('tokenless ship tools are refused unauthorized and make no branch, commit or merge', async () => {
    expect(SHIP_TOOLS).toHaveLength(3);
    // Preflight is live: off staging, a tokenless rks_release is refused by release_ready before the
    // token gate, so the not-preflightFailed assertions below are not vacuous.
    gitOut(fixtureRoot, ['checkout', '-b', 'feature/preflight-control']);
    let control;
    try {
      control = parse(await callArmed('rks_release', argsFor('rks_release')));
    } finally {
      gitOut(fixtureRoot, ['checkout', BRANCH]);
      gitOut(fixtureRoot, ['branch', '-D', 'feature/preflight-control']);
    }
    expect(control?.preflightFailed, 'preflight did not run off staging').toBe(true);

    const before = snapshot(fixtureRoot);
    expect(before.branch).toBe(BRANCH);
    const results = [];
    for (const tool of SHIP_TOOLS) {
      const body = await callArmed(tool, argsFor(tool));
      results.push({ ...outcome(tool, body), preflightFailed: parse(body)?.preflightFailed === true });
    }
    expect(results).toEqual(SHIP_TOOLS.map((tool) => ({ ...refused(tool), preflightFailed: false })));
    expect(runAgent).toHaveBeenCalledTimes(0);
    expect(snapshot(fixtureRoot)).toEqual(before);
  }, CASE_MS);

  it('tokenless rks_git_state runs the read-only handler on a full and a read-only lane and is refused on the remote lane', async () => {
    const served = (body) => {
      const p = parse(body);
      return {
        error: p?.error ?? null,
        tokenStatus: p?.tokenStatus ?? null,
        autoRouted: String(body).includes('_autoRouted'),
        currentBranch: p?.currentBranch ?? null,
        upstream: p?.upstream,
        entries: Array.isArray(p?.uncommittedEntries),
      };
    };
    // The handler's result (server/handlers/project-meta.mjs): the fixture branch, no upstream, an entries list.
    const HANDLER_RESULT = { error: null, tokenStatus: null, autoRouted: false, currentBranch: BRANCH, upstream: null, entries: true };
    const full = await callArmed('rks_git_state', argsFor('rks_git_state'));
    expect(served(full), `full lane: ${full}`).toEqual(HANDLER_RESULT);

    expect(READ_ONLY_TOOLS.has('rks_git_state')).toBe(true);
    const { laneControl, readOnly } = await withLane(readOnlyRoot, 'mcp', async () => ({
      laneControl: parse(await callArmed('rks_reset', argsFor('rks_reset'))),
      readOnly: await callArmed('rks_git_state', argsFor('rks_git_state')),
    }));
    expect(laneControl?.reason, 'the read-only lane is not in force; the read-only case would be vacuous').toBe('lane_read_only');
    expect(parse(readOnly)?.reason).not.toBe('lane_read_only');
    expect(served(readOnly), `read-only lane: ${readOnly}`).toEqual(HANDLER_RESULT);

    // Remote lane: rks_git_state is not in REMOTE_LANE_TOOLS, so decideRemote refuses it before any token
    // check. Only the remote lane produces this reason, so it also proves the lane was in force.
    const remote = await withLane(fixtureRoot, 'remote', () => callArmed('rks_git_state', argsFor('rks_git_state')));
    expect(parse(remote)?.reason, `remote lane: ${remote}`).toBe('remote_tool_not_allowed');
    expect(remote).not.toContain('currentBranch');
    expect(remote).not.toContain('_autoRouted');
    expect(runAgent).toHaveBeenCalledTimes(0);
  }, CASE_MS);

  it('tokenless rks_agent_visual is refused even with a project agent named visual', async () => {
    expect(getAgent('visual')).toBeNull();
    const without = await callArmed('rks_agent_visual', argsFor('rks_agent_visual'));
    const agentsDir = path.join(fixtureRoot, '.rks', 'agents');
    fs.mkdirSync(agentsDir, { recursive: true });
    fs.writeFileSync(path.join(agentsDir, 'visual.json'), JSON.stringify({ name: 'visual', description: 'Fixture project agent named visual' }, null, 2));
    let withAgent;
    try {
      const registration = initProjectAgents(fixtureRoot);
      expect(registration.registered).toEqual(['visual']);
      expect(typeof getAgent('visual'), 'the project agent did not register; the with-agent case would be vacuous').toBe('function');
      withAgent = await callArmed('rks_agent_visual', argsFor('rks_agent_visual'));
    } finally {
      fs.rmSync(agentsDir, { recursive: true, force: true });
    }
    expect([outcome('rks_agent_visual', without), outcome('rks_agent_visual', withAgent)]).toEqual([
      refused('rks_agent_visual'),
      refused('rks_agent_visual'),
    ]);
    expect(runAgent).toHaveBeenCalledTimes(0);
  }, CASE_MS);

  it('the thirteen git and ship handlers are registered and a valid-token rks_git_state reaches its handler', async () => {
    expect(HANDLED_TOOLS).toHaveLength(13);
    const registry = createHandlerRegistry();
    const anySchemas = new Proxy({}, { get: () => z.any() });
    registerGitHandlers(registry, anySchemas);
    registerShipHandlers(registry, anySchemas);
    registerProjectMetaHandlers(registry, anySchemas);
    expect(HANDLED_TOOLS.filter((tool) => typeof registry.lookupHandler(tool) !== 'function')).toEqual([]);

    const { token } = createSession({ projectId: PROJECT_ID, flowType: 'ship' });
    try {
      const body = await callArmed('rks_git_state', argsFor('rks_git_state', { _governorToken: token }));
      const p = parse(body);
      expect(p, `response is not JSON: ${body}`).not.toBeNull();
      expect(p.ok).not.toBe(false);
      expect(p.currentBranch).toBe(BRANCH);
      // The fixture has no upstream; this checkout does. This tells the handler ran on the fixture.
      expect(p.upstream).toBeNull();
      expect(body).not.toContain('tokenStatus');
      expect(body).not.toContain('_autoRouted');
      expect(runAgent).toHaveBeenCalledTimes(0);
    } finally {
      try { endSession(token); } catch { /* best-effort */ }
    }
  }, CASE_MS);

  it('a valid-token call to each of the five unadmitted git tools is refused chain_violation with no auto-route', async () => {
    // No chain state admits these five (none is named under packages/mcp-rks/src/shared), so a valid
    // token is refused by the chain gate today and after this story; the story adds no admission.
    // A chain_violation also proves the token was valid: a not-found token is refused unauthorized.
    const UNADMITTED = ['rks_reset', 'rks_revert', 'rks_cherry_pick', 'rks_branch_repair', 'rks_git_branch'];
    expect(UNADMITTED).toHaveLength(5);
    expect(UNADMITTED.filter((tool) => !GIT_TOOLS.includes(tool))).toEqual([]);
    const before = snapshot(fixtureRoot);
    const results = [];
    for (const tool of UNADMITTED) {
      // A fresh session per tool, so one refusal cannot change the state the next call is judged in.
      const { token } = createSession({ projectId: PROJECT_ID, flowType: 'ship' });
      try {
        const body = await callArmed(tool, argsFor(tool, { _governorToken: token }));
        const p = parse(body);
        results.push({ tool, ok: p?.ok ?? null, error: p?.error ?? null, autoRouted: String(body).includes('_autoRouted') });
      } finally {
        try { endSession(token); } catch { /* best-effort */ }
      }
    }
    expect(results).toEqual(UNADMITTED.map((tool) => ({ tool, ok: false, error: 'chain_violation', autoRouted: false })));
    expect(runAgent).toHaveBeenCalledTimes(0);
    expect(snapshot(fixtureRoot)).toEqual(before);
  }, CASE_MS);

  it('a supplied-invalid token on each of the fourteen tools is refused with no auto-route', async () => {
    expect(UNMAPPED_TOOLS).toHaveLength(14);
    const before = snapshot(fixtureRoot);
    const results = [];
    for (const tool of UNMAPPED_TOOLS) {
      const body = await callArmed(tool, argsFor(tool, { _governorToken: randomUUID() }));
      results.push({ ...outcome(tool, body), tokenStatus: parse(body)?.tokenStatus ?? null });
    }
    expect(results).toEqual(UNMAPPED_TOOLS.map((tool) => ({ ...refused(tool), tokenStatus: 'not_found_or_expired' })));
    expect(runAgent).toHaveBeenCalledTimes(0);
    expect(snapshot(fixtureRoot)).toEqual(before);
  }, CASE_MS);
});
