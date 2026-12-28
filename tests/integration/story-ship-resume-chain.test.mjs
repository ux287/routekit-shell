import { describe, it, expect, vi, beforeEach, afterEach, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

// backlog.fix.story-ship-advance-stale-ref-and-resume-gating (finding 4): a RESUMED working-branch
// ship driven through rks_story_ship with a governor token against real git. runStoryShipTool is
// NOT mocked (tests/integration/story-ship-chain-result.test.mjs mocks it); only the branch config,
// the branch-protection guard and the reviewer are stubbed, each spread over the real module.

const h = vi.hoisted(() => ({
  runReview: vi.fn(async () => ({ ok: true, verdict: 'pass', findings: [] })),
}));
vi.mock('../../packages/mcp-rks/src/server/project.mjs', async (importOriginal) => ({
  ...(await importOriginal()),
  getBranchConfig: vi.fn(() => ({ working: 'staging', integration: 'staging', production: 'main' })),
  getWorkflowConfig: vi.fn(() => ({ autoMergeIntegration: false })),
}));
vi.mock('../../packages/mcp-rks/src/server/branch-protection.mjs', async (importOriginal) => ({
  ...(await importOriginal()),
  assertNotOnProtectedBranch: vi.fn(),
}));
vi.mock('../../packages/mcp-rks/src/server/review.mjs', async (importOriginal) => ({
  ...(await importOriginal()),
  runReview: h.runReview,
  loadReviewPolicy: vi.fn(() => ({ enabled: true })),
  redactReview: vi.fn((r) => r),
}));

const { createServer } = await import('../../packages/mcp-rks/src/server.mjs');
const { createSession, getSession, endSession, setProjectRoot, getSessionProjectRoot } = await import(
  '../../packages/mcp-rks/src/shared/governor-token.mjs'
);

const PROJECT_ID = 'routekit-shell-core';
const STORY_ID = 'backlog.feat.resume-chain';
const ARCHIVED_ID = 'backlog.z_implemented.feat.resume-chain';
const TRAILER = `Story: ${STORY_ID}`;
// backlog.fix.test-module-git-env-temp-home-sweep: the env is built from process.env at spawn time, so it
// carries the file's temp HOME.
const GIT_ENV = () => ({ ...process.env, GIT_AUTHOR_NAME: 'test', GIT_AUTHOR_EMAIL: 'test@test.com', GIT_COMMITTER_NAME: 'test', GIT_COMMITTER_EMAIL: 'test@test.com' });

// HOME (with XDG_CONFIG_HOME inside it, and GIT_CONFIG_GLOBAL unset) is a temp dir for every git spawn this
// file makes or causes; code under test inherits process.env. Set before any spawn, restored after the file
// (deleted when it was unset), and the temp dir removed.
let sweepSavedHome;
let sweepSavedEnv;
let sweepTempHome;
beforeAll(() => {
  sweepSavedHome = process.env.HOME;
  sweepSavedEnv = { XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL, USERPROFILE: process.env.USERPROFILE };
  sweepTempHome = fs.mkdtempSync(path.join(os.tmpdir(), 'rks-git-env-home-'));
  process.env.HOME = sweepTempHome;
  process.env.XDG_CONFIG_HOME = path.join(sweepTempHome, '.config');
  process.env.USERPROFILE = sweepTempHome;
  delete process.env.GIT_CONFIG_GLOBAL;
});
afterAll(() => {
  if (sweepSavedHome === undefined) delete process.env.HOME; else process.env.HOME = sweepSavedHome;
  for (const [key, value] of Object.entries(sweepSavedEnv || {})) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  if (sweepTempHome) fs.rmSync(sweepTempHome, { recursive: true, force: true });
});

function git(cwd, args) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', timeout: 15_000, env: GIT_ENV() });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
  return r.stdout.trim();
}

function noteFile(dir, id = STORY_ID) {
  return path.join(dir, 'notes', `${id}.md`);
}

function phaseOf(dir, id = STORY_ID) {
  const p = noteFile(dir, id);
  if (!fs.existsSync(p)) return null;
  return fs.readFileSync(p, 'utf8').match(/^phase:\s*"?([^"\n]+)"?\s*$/m)?.[1] ?? null;
}

const stepOf = (result, name) => (result.steps || []).find((s) => s.step === name);

// The fixture repo IS the pinned project root: session records land under its .rks/, which the
// committed .gitignore keeps out of the working tree. The story commit is local only (stranded),
// so the ship takes the resume path.
function makeFixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rks-ship-resume-chain-'));
  const bare = fs.mkdtempSync(path.join(os.tmpdir(), 'rks-ship-resume-chain-origin-'));
  git(bare, ['init', '--bare', '-q', '-b', 'staging']);
  git(dir, ['init', '-q', '-b', 'staging']);
  git(dir, ['config', 'user.email', 'test@test.com']);
  git(dir, ['config', 'user.name', 'test']);
  fs.writeFileSync(path.join(dir, '.gitignore'), '.rks/\n');
  fs.mkdirSync(path.join(dir, '.rks'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, '.rks', 'project.json'),
    JSON.stringify({ id: PROJECT_ID, root: dir, kgFile: 'routekit/kg.yaml', branches: { working: 'staging', integration: 'staging', production: 'main' } }, null, 2),
  );
  fs.mkdirSync(path.join(dir, 'routekit'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'routekit', 'kg.yaml'), 'project: fixture\n');
  fs.mkdirSync(path.join(dir, 'notes'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'README.md'), '# test\n');
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-q', '-m', 'init']);
  git(dir, ['remote', 'add', 'origin', bare]);
  git(dir, ['push', '-q', 'origin', 'staging']);
  fs.writeFileSync(noteFile(dir), `---\nid: "${STORY_ID}"\nphase: "executed"\n---\n\nbody\n`);
  fs.writeFileSync(path.join(dir, 'feature.txt'), 'feature\n');
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-q', '-m', 'feat: implement', '-m', TRAILER]);
  return { dir, bare };
}

function rejectPushes(bare, on) {
  const hook = path.join(bare, 'hooks', 'pre-receive');
  if (on) {
    fs.mkdirSync(path.dirname(hook), { recursive: true });
    fs.writeFileSync(hook, '#!/bin/sh\necho "remote rejected: Internal Server Error" >&2\nexit 1\n', { mode: 0o755 });
  } else {
    fs.rmSync(hook, { force: true });
  }
}

// backlog.fix.test-suite-takes-real-governor-tokens: a tokened call runs with the token gate armed
// (NODE_ENV=production, RKS_TEST_MODE and RKS_SKIP_PREFLIGHT cleared) and the env is restored after it.
// The file-level temp HOME (beforeAll) stands; the call also reads a temp project registry (the
// VITEST-only RKS_REGISTRY_PATH seam), never the live projects/index.jsonl, removed after it.
const ARMED_GATE_KEYS = ['NODE_ENV', 'RKS_TEST_MODE', 'RKS_SKIP_PREFLIGHT', 'RKS_REGISTRY_PATH'];
async function withArmedGate(fn) {
  const prev = Object.fromEntries(ARMED_GATE_KEYS.map((k) => [k, process.env[k]]));
  const registryDir = fs.mkdtempSync(path.join(os.tmpdir(), 'armed-gate-registry-'));
  process.env.NODE_ENV = 'production';
  delete process.env.RKS_TEST_MODE;
  delete process.env.RKS_SKIP_PREFLIGHT;
  process.env.RKS_REGISTRY_PATH = path.join(registryDir, 'registry.jsonl');
  try {
    return await fn();
  } finally {
    for (const k of ARMED_GATE_KEYS) {
      if (prev[k] === undefined) delete process.env[k];
      else process.env[k] = prev[k];
    }
    fs.rmSync(registryDir, { recursive: true, force: true });
  }
}

async function callStoryShip(args) {
  const server = createServer();
  const client = new Client({ name: 'test', version: '0.0.0' }, { capabilities: {} });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(st), client.connect(ct)]);
  try {
    return await withArmedGate(() => client.callTool({ name: 'rks_story_ship', arguments: args }));
  } finally {
    await client.close();
  }
}

let fixture;
let prevProjectRoot;
let prevProjectId;
let prevSessionRoot;
const pendingTokens = new Set();

function executedSession() {
  const { token } = createSession({ projectId: PROJECT_ID, problemId: STORY_ID });
  pendingTokens.add(token);
  getSession(token).state = 'executed';
  return token;
}

describe('tokened resumed rks_story_ship applies its observed result to the governor chain', () => {
  beforeEach(() => {
    h.runReview.mockClear();
    fixture = makeFixture();
    prevProjectRoot = process.env.ROUTEKIT_PROJECT_ROOT;
    prevProjectId = process.env.ROUTEKIT_PROJECT_ID;
    prevSessionRoot = getSessionProjectRoot();
    process.env.ROUTEKIT_PROJECT_ROOT = fixture.dir;
    process.env.ROUTEKIT_PROJECT_ID = PROJECT_ID;
    setProjectRoot(fixture.dir);
  });

  afterEach(() => {
    for (const token of pendingTokens) endSession(token);
    pendingTokens.clear();
    if (prevProjectRoot === undefined) delete process.env.ROUTEKIT_PROJECT_ROOT;
    else process.env.ROUTEKIT_PROJECT_ROOT = prevProjectRoot;
    if (prevProjectId === undefined) delete process.env.ROUTEKIT_PROJECT_ID;
    else process.env.ROUTEKIT_PROJECT_ID = prevProjectId;
    setProjectRoot(prevSessionRoot);
    if (fixture) {
      fs.rmSync(fixture.dir, { recursive: true, force: true });
      fs.rmSync(fixture.bare, { recursive: true, force: true });
    }
    fixture = undefined;
  });

  it('a resumed ship that pushes the stranded story commit advances the chain to shipped and ends the session', async () => {
    const implSha = git(fixture.dir, ['rev-parse', 'staging']);
    expect(git(fixture.bare, ['rev-parse', 'staging'])).not.toBe(implSha);
    const token = executedSession();
    // shipped is terminal for the story flow and ends the session: hold the reference.
    const session = getSession(token);
    const r = await callStoryShip({ projectId: PROJECT_ID, problemId: STORY_ID, _governorToken: token });
    const result = JSON.parse(r.content[0].text);
    expect(stepOf(result, 'push_working')?.ok).toBe(true);
    expect(result.ok).toBe(true);
    expect(result.idempotent).not.toBe(true);
    expect(git(fixture.bare, ['merge-base', '--is-ancestor', implSha, 'staging'])).toBe('');
    expect(phaseOf(fixture.dir, ARCHIVED_ID)).toBe('integrated');
    expect(session.state).toBe('shipped');
    expect(getSession(token)).toBeNull();
  });

  it('a resumed ship whose push_working is rejected returns the chain to executed, and a retry on the same token is admitted and ships', async () => {
    const before = git(fixture.bare, ['rev-parse', 'staging']);
    rejectPushes(fixture.bare, true);
    const token = executedSession();
    const r1 = await callStoryShip({ projectId: PROJECT_ID, problemId: STORY_ID, _governorToken: token });
    const failed = JSON.parse(r1.content[0].text);
    expect(failed.ok).toBe(false);
    expect(failed.failedStep).toBe('push_working');
    expect(stepOf(failed, 'mark_implemented')).toBeUndefined();
    expect(git(fixture.bare, ['rev-parse', 'staging'])).toBe(before);
    expect(phaseOf(fixture.dir)).toBe('executed');
    expect(getSession(token).state).toBe('executed');

    rejectPushes(fixture.bare, false);
    const session = getSession(token);
    const r2 = await callStoryShip({ projectId: PROJECT_ID, problemId: STORY_ID, _governorToken: token });
    expect(r2.content[0].text).not.toContain('chain_violation');
    const retried = JSON.parse(r2.content[0].text);
    expect(stepOf(retried, 'push_working')?.ok).toBe(true);
    expect(retried.ok).toBe(true);
    expect(session.state).toBe('shipped');
    expect(getSession(token)).toBeNull();
  });
});
