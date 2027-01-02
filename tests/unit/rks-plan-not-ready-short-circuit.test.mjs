/**
 * Tests for the rks_plan pre-spawn readiness gate
 * (backlog.fix.rks-plan.not-ready-short-circuit).
 *
 * The rks_plan handler used to spawn a detached worker unconditionally; a not-ready story made
 * that worker die with worker_crashed. The fix adds a PRE-SPAWN gate that reuses runPlanReadyTool
 * (the same predicate rks_plan_ready uses) and returns a structured `not_ready` result instead of
 * spawning. The handler lives inside the MCP dispatch (not independently exported and importing
 * server.mjs pulls heavy top-level side effects), so the gate WIRING is pinned by source
 * introspection — the same pattern used for the rks_init handler tests — while the PREDICATE it
 * reuses is covered behaviourally against runPlanReadyTool.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { runPlanReadyTool } from '../../packages/mcp-rks/src/server/plan-ready.mjs';
import { resolveNotesDir } from '../../packages/mcp-rks/src/dendron.mjs';
import { readServerSurfaceSource, readToolHandlerSource } from '../_helpers/server-source.mjs';

// ─── Predicate behaviour: runPlanReadyTool is the single source of truth the gate reuses ──────

describe('runPlanReadyTool — not-ready predicate (reused by the pre-spawn gate)', () => {
  let projectRoot;
  let notesDir;
  beforeEach(() => {
    projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'rks-plan-notready-'));
    notesDir = resolveNotesDir(projectRoot);
    fs.mkdirSync(notesDir, { recursive: true });
  });
  afterEach(() => {
    try { fs.rmSync(projectRoot, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  it('a draft-phase story is NOT ready (phase_status), so the gate would short-circuit', async () => {
    fs.writeFileSync(
      path.join(notesDir, 'backlog.feat.draft-x.md'),
      `---\nid: "backlog.feat.draft-x"\nphase: "draft"\n---\n\n## Problem\n\nx\n`,
    );
    const r = await runPlanReadyTool({ projectId: 'test', problemId: 'backlog.feat.draft-x', projectRoot });
    expect(r.ready).toBe(false);
    expect(r.issues.some((i) => i.check === 'phase_status')).toBe(true);
  });

  it('a missing story is NOT ready (story_exists) — a structured result, never a crash', async () => {
    const r = await runPlanReadyTool({ projectId: 'test', problemId: 'nope.does.not.exist', projectRoot });
    expect(r.ready).toBe(false);
    expect(r.issues.some((i) => i.check === 'story_exists')).toBe(true);
  });
});

// ─── Gate wiring: the rks_plan handler short-circuits BEFORE spawning the worker ──────

// backlog.feat.guard-change-refused-before-build: the trust anchor is never read in this file.
import { vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
vi.mock('../../packages/mcp-rks/src/shared/guard-approval-verify.mjs', async (orig) => ({
  ...(await orig()),
  loadTrustAnchor: vi.fn(() => []),
}));

describe('rks_plan guard check', () => {
  const STORY_ID = 'backlog.feat.guard-plan-probe';
  const GUARD = '.rks/prompts/x.md';
  const TODAY = 'Refuse every write outside the story scope.';
  const ENV_KEYS = ['ROUTEKIT_PROJECT_ROOT', 'RKS_SKIP_READINESS', 'RKS_SKIP_PHASE_CHECK', 'RKS_SKIP_LLM', 'RKS_NO_AUTO_ANALYZE'];
  let savedEnv;
  const roots = [];
  beforeEach(() => {
    savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  });
  afterEach(() => {
    for (const k of ENV_KEYS) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
    while (roots.length) fs.rmSync(roots.pop(), { recursive: true, force: true });
  });

  function planFixture({ routekit = true, phase = 'arch-approved', target = GUARD } = {}) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rks-guard-plan-'));
    roots.push(root);
    fs.mkdirSync(path.join(root, '.rks', 'prompts'), { recursive: true });
    fs.writeFileSync(path.join(root, '.rks', 'project.json'), JSON.stringify({ id: 'guard-plan-fixture' }));
    fs.writeFileSync(path.join(root, GUARD), `# Fixture guard\n\n${TODAY}\n`);
    if (routekit) {
      fs.mkdirSync(path.join(root, 'packages', 'mcp-rks'), { recursive: true });
      fs.writeFileSync(path.join(root, 'packages', 'mcp-rks', 'package.json'), '{}\n');
    }
    const notesDir = resolveNotesDir(root);
    fs.mkdirSync(notesDir, { recursive: true });
    const review = JSON.stringify(JSON.stringify({ file: target, today: TODAY, after: 'The refusal stays.', result: 'kept' }));
    fs.writeFileSync(
      path.join(notesDir, `${STORY_ID}.md`),
      [
        '---',
        `id: "${STORY_ID}"`,
        'title: "Guard plan probe"',
        `phase: "${phase}"`,
        'arch_verdict: "approved"',
        'testRequirements:',
        '  - "something"',
        'targetFiles:',
        `  - path: "${target}"`,
        '    op: "edit"',
        'arch_guard_review:',
        `  - ${review}`,
        '---',
        '',
        '## Target Files',
        `- \`${target}\` - EDIT`,
        '',
      ].join('\n'),
    );
    process.env.ROUTEKIT_PROJECT_ROOT = root;
    process.env.RKS_SKIP_LLM = '1';
    process.env.RKS_NO_AUTO_ANALYZE = '1';
    return root;
  }

  // backlog.fix.test-suite-takes-real-governor-tokens: a tokened call runs with the token gate armed
  // (NODE_ENV=production, RKS_TEST_MODE and RKS_SKIP_PREFLIGHT cleared) under a temp HOME (HOME,
  // USERPROFILE and XDG_CONFIG_HOME); the env is restored and the temp HOME removed after it.
  const ARMED_GATE_KEYS = ['NODE_ENV', 'RKS_TEST_MODE', 'RKS_SKIP_PREFLIGHT', 'HOME', 'USERPROFILE', 'XDG_CONFIG_HOME', 'RKS_REGISTRY_PATH'];
  async function withArmedGate(fn) {
    const prev = Object.fromEntries(ARMED_GATE_KEYS.map((k) => [k, process.env[k]]));
    const gateHome = fs.mkdtempSync(path.join(os.tmpdir(), 'armed-gate-home-'));
    process.env.NODE_ENV = 'production';
    delete process.env.RKS_TEST_MODE;
    delete process.env.RKS_SKIP_PREFLIGHT;
    process.env.HOME = gateHome;
    process.env.USERPROFILE = gateHome;
    process.env.XDG_CONFIG_HOME = path.join(gateHome, '.config');
    // A temp project registry (the VITEST-only RKS_REGISTRY_PATH seam), never the live projects/index.jsonl.
    process.env.RKS_REGISTRY_PATH = path.join(gateHome, 'registry.jsonl');
    try {
      return await fn();
    } finally {
      for (const k of ARMED_GATE_KEYS) {
        if (prev[k] === undefined) delete process.env[k];
        else process.env[k] = prev[k];
      }
      fs.rmSync(gateHome, { recursive: true, force: true });
    }
  }

  async function callPlan(problemId) {
    const { createServer } = await import('../../packages/mcp-rks/src/server.mjs');
    const server = createServer();
    const client = new Client({ name: 'test', version: '0.0.0' }, { capabilities: {} });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(st), client.connect(ct)]);
    try {
      // A real story-flow session issued in this process, at a chain state that admits rks_plan.
      const { createSession, endSession } = await import('../../packages/mcp-rks/src/shared/governor-token.mjs');
      const { token } = createSession({ projectId: 'p', problemId, flowType: 'story', initialState: 'refining' });
      let r;
      try {
        r = await withArmedGate(() => client.callTool({ name: 'rks_plan', arguments: { projectId: 'p', problemId, _governorToken: token } }));
      } finally {
        endSession(token);
      }
      const text = r?.content?.[0]?.text ?? '';
      let parsed = null;
      try { parsed = JSON.parse(text); } catch { /* error text */ }
      return { text, parsed, isError: r?.isError === true };
    } finally {
      await client.close();
    }
  }

  it('still refuses when RKS_SKIP_READINESS is set', async () => {
    const root = planFixture();
    process.env.RKS_SKIP_READINESS = '1';
    const res = await callPlan(STORY_ID);
    expect(res.isError || res.parsed?.ok === false).toBe(true);
    expect(res.text).toContain('guard_change_needs_user');
    expect(res.parsed?.status).not.toBe('planning');
    expect(fs.existsSync(path.join(root, '.rks', 'state', 'guard-approvals'))).toBe(false);
    // Source witness: the handler's guard call is not inside its readiness block.
    const region = readToolHandlerSource('rks_plan');
    const readinessCall = region.indexOf('const readiness = await runPlanReadyTool(');
    expect(readinessCall).toBeGreaterThan(-1);
    const skipOpen = region.lastIndexOf('if (input.problemId) {', readinessCall);
    expect(skipOpen).toBeGreaterThan(-1);
    let depth = 0;
    let skipClose = -1;
    for (let i = region.indexOf('{', skipOpen); i < region.length; i++) {
      if (region[i] === '{') depth++;
      else if (region[i] === '}' && --depth === 0) { skipClose = i; break; }
    }
    const guardCalls = [...region.matchAll(/\bcheckGuardClearance\(/g)].map((m) => m.index);
    expect(guardCalls.length).toBeGreaterThan(0);
    expect(guardCalls.filter((i) => i > skipOpen && i < skipClose)).toEqual([]);
    expect(guardCalls[0]).toBeLessThan(region.indexOf('buildPlanWorkerSpawn('));
  });

  it('still refuses when RKS_SKIP_PHASE_CHECK is set', async () => {
    planFixture({ phase: 'ready' });
    process.env.RKS_SKIP_PHASE_CHECK = '1';
    process.env.RKS_SKIP_READINESS = '1';
    const res = await callPlan(STORY_ID);
    expect(res.isError || res.parsed?.ok === false).toBe(true);
    expect(res.text).toContain('guard_');
    expect(res.parsed?.status).not.toBe('planning');
  });

  it('refuses an rks-owned file in a child project', async () => {
    const outcomes = [];
    for (const skip of [false, true]) {
      const root = planFixture({ routekit: false });
      const childHasRksPackage = fs.existsSync(path.join(root, 'packages', 'mcp-rks', 'package.json'));
      if (skip) process.env.RKS_SKIP_READINESS = '1';
      else delete process.env.RKS_SKIP_READINESS;
      const res = await callPlan(STORY_ID);
      outcomes.push({
        skip,
        childHasRksPackage,
        refused: res.isError || res.parsed?.ok === false,
        inChild: res.text.includes('guard_change_in_child'),
        namesApprove: res.text.includes('routekit guard approve'),
      });
    }
    expect(outcomes).toHaveLength(2);
    expect(outcomes).toEqual([
      { skip: false, childHasRksPackage: false, refused: true, inChild: true, namesApprove: false },
      { skip: true, childHasRksPackage: false, refused: true, inChild: true, namesApprove: false },
    ]);
  });
});

describe('rks_plan handler — pre-spawn not_ready gate [source witness]', () => {
  // Isolate the rks_plan handler region (up to the next handler) so assertions don't match
  // the separate rks_plan_ready handler's runPlanReadyTool call.
  const region = readToolHandlerSource('rks_plan');
  const planIdx = readServerSurfaceSource().indexOf(region);
  const planReviewIdx = planIdx + region.length;

  it('the handler region was located', () => {
    expect(planIdx).toBeGreaterThan(-1);
    expect(planReviewIdx).toBeGreaterThan(planIdx);
  });

  it('the gate reuses runPlanReadyTool and returns a structured not_ready result', () => {
    expect(region).toContain('runPlanReadyTool');
    expect(region).toContain('status: "not_ready"');
    expect(region).toContain('issues: readiness.issues'); // parity: issues come from the predicate
  });

  it('the gate is guarded on problemId alone and no environment variable bypasses it', () => {
    const readinessCall = region.indexOf('const readiness = await runPlanReadyTool(');
    expect(readinessCall).toBeGreaterThan(-1);
    const gateOpen = region.lastIndexOf('if (input.problemId) {', readinessCall);
    expect(gateOpen).toBeGreaterThan(-1);
    expect(region.slice(gateOpen, readinessCall)).not.toContain('process.env');
    expect(region).not.toContain('RKS_SKIP_READINESS');
    expect(region).not.toMatch(/input\.problemId\s*&&\s*process\.env/);
  });

  it('the readiness check runs BEFORE the worker is spawned (no worker_crashed on not-ready)', () => {
    const gateIdx = region.indexOf('runPlanReadyTool');
    const spawnIdx = region.indexOf("buildPlanWorkerSpawn(");
    expect(gateIdx).toBeGreaterThan(-1);
    expect(spawnIdx).toBeGreaterThan(-1);
    expect(gateIdx).toBeLessThan(spawnIdx);
  });
});
