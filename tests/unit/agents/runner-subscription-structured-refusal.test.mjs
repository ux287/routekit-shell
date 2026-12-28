/**
 * backlog.fix.agent-run-subscription-structured-refusal
 *
 * In the subscription credential state (RKS_SUBSCRIPTION_CREDENTIAL=1, no ANTHROPIC_API_KEY) an
 * agent whose backend resolves to 'anthropic' returns the structured subscription_unavailable
 * refusal (fallback 'none') instead of the raw assertAnthropicCredential error.
 *
 * Unit tier. agents.yaml lives in a temp project root, env is stubbed per test, telemetry goes to
 * an injected _testCollector, and @anthropic-ai/sdk is mocked so an SDK construction is observable
 * and never reaches the network. No subprocess is spawned.
 */
import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';

const h = vi.hoisted(() => {
  const create = vi.fn(async () => ({
    content: [{ type: 'text', text: '{"ok":true,"answer":"sdk"}' }],
    stop_reason: 'end_turn',
    usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
  }));
  const ctor = vi.fn(function Anthropic() { this.messages = { create }; });
  // runAgent's failure-escalation branch emits agent.<name>.escalation through
  // ensureTelemetryStorage(config.projectRoot), not through _testCollector, so that seat is
  // replaced with a recording stub to make an escalation observable.
  const storage = { emit: vi.fn(), flush: vi.fn(async () => {}) };
  // Seam handles for the no-probe / no-status-write block. They live in vi.hoisted so they survive
  // vi.resetModules(); the vi.mock factories below re-apply the real implementation to the
  // pass-through spies each time a fresh module graph loads them.
  const execFile = vi.fn((cmd, args, opts, cb) => {
    // Never spawns: answer with a canned empty result, as tests/unit/claude-cli-probe.test.mjs does.
    const done = typeof opts === 'function' ? opts : cb;
    if (typeof done === 'function') done(null, '', '');
    return { on() { return this; }, once() { return this; }, kill() { return true; } };
  });
  const createProbeCache = vi.fn();
  const recordProbeStatus = vi.fn();
  return { create, ctor, storage, execFile, createProbeCache, recordProbeStatus };
});
vi.mock('@anthropic-ai/sdk', () => ({ default: h.ctor }));
vi.mock('@routekit/telemetry', async (importOriginal) => ({
  ...(await importOriginal()),
  ensureTelemetryStorage: vi.fn(() => h.storage),
}));
// Floor seam for "no claude probe": probe.mjs imports execFile from 'child_process'. Only execFile
// is replaced (non-spawning stub); spawn and every other export pass through.
vi.mock('child_process', async (importOriginal) => ({
  ...(await importOriginal()),
  execFile: h.execFile,
}));
// Cross-module seams only (gate.mjs -> createProbeCache, backend-dispatch.mjs -> recordProbeStatus).
// No spy on writeStatusFile or probeClaudeCli: their callers are same-module, so a zero is vacuous.
vi.mock('../../../packages/mcp-rks/src/llm/claude-cli/probe.mjs', async (importOriginal) => {
  const real = await importOriginal();
  h.createProbeCache.mockImplementation(real.createProbeCache);
  return { ...real, createProbeCache: h.createProbeCache };
});
vi.mock('../../../packages/mcp-rks/src/llm/claude-cli/subscription-status.mjs', async (importOriginal) => {
  const real = await importOriginal();
  h.recordProbeStatus.mockImplementation(real.recordProbeStatus);
  return { ...real, recordProbeStatus: h.recordProbeStatus };
});

import { runAgent } from '../../../packages/mcp-rks/src/agents/runner.mjs';
import { clearConfigCache } from '../../../packages/mcp-rks/src/agents/config.mjs';
import {
  SUBSCRIPTION_REFUSAL_REASON,
  buildSubscriptionRefusal,
  subscriptionFixHint,
  recordBootDotenvCopied,
  resetBootDotenvCopied,
} from '../../../packages/mcp-rks/src/llm/claude-cli/subscription-status.mjs';

const REPO_ROOT = path.resolve(import.meta.dirname, '../../..');
const RUNNER_SRC = fs.readFileSync(path.join(REPO_ROOT, 'packages/mcp-rks/src/agents/runner.mjs'), 'utf8');
const HAIKU = 'claude-haiku-4-5-20251001';
const SONNET = 'claude-sonnet-4-6';

const roots = [];
function projectRoot({ gitBackend = null } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rks-sub-refusal-'));
  roots.push(root);
  fs.mkdirSync(path.join(root, '.rks'), { recursive: true });
  fs.writeFileSync(
    path.join(root, '.rks', 'agents.yaml'),
    [
      'agents:', '  git:', `    model: ${HAIKU}`, ...(gitBackend ? [`    backend: ${gitBackend}`] : []),
      '  dendron:', `    model: ${HAIKU}`, '',
    ].join('\n'),
    'utf8',
  );
  return root;
}

function recorder() {
  const events = [];
  return { events, emit: (event, projectId, data) => { events.push({ event, projectId, data }); }, flush: async () => {} };
}

function baseConfig(name, root, extra = {}) {
  return {
    name,
    prompt: `You are the ${name} subscription-refusal test prompt.`,
    userMessage: 'show status',
    tools: [],
    inputSchema: z.object({ q: z.string() }),
    rawInput: { q: 'show status' },
    projectId: 'proj-sub-refusal',
    projectRoot: root,
    model: HAIKU,
    ...extra,
  };
}

const refusedEvents = (c, name) => c.events.filter((e) => e.event === `agent.${name}.backend_refused`);
const escalationEvents = (name) => h.storage.emit.mock.calls.filter((call) => call[0] === `agent.${name}.escalation`);

beforeEach(() => {
  for (const key of ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'RKS_GIT_BACKEND', 'RKS_DENDRON_BACKEND']) vi.stubEnv(key, '');
  vi.stubEnv('RKS_SUBSCRIPTION_CREDENTIAL', '1');
  resetBootDotenvCopied();
  clearConfigCache();
  h.ctor.mockClear();
  h.create.mockClear();
  h.storage.emit.mockClear();
});
afterEach(() => { resetBootDotenvCopied(); vi.unstubAllEnvs(); });
afterAll(() => {
  clearConfigCache();
  for (const r of roots) fs.rmSync(r, { recursive: true, force: true });
});

describe('subscription state: anthropic-backend agent refusal', () => {
  it('git agent returns subscription_unavailable with fallback none naming the agent', async () => {
    const r = await runAgent(baseConfig('git', projectRoot(), { _testCollector: recorder() }));
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('subscription_unavailable');
    expect(r.fallback).toBe('none');
    expect(r.message).toContain('agent git');
  });

  it('makes no Anthropic SDK call', async () => {
    await runAgent(baseConfig('git', projectRoot(), { _testCollector: recorder() }));
    expect(h.ctor).not.toHaveBeenCalled();
    expect(h.create).not.toHaveBeenCalled();
  });

  it('emits exactly one agent.git.backend_refused event', async () => {
    const c = recorder();
    await runAgent(baseConfig('git', projectRoot(), { _testCollector: c }));
    const refused = refusedEvents(c, 'git');
    expect(refused).toHaveLength(1);
    expect(refused[0].data).toMatchObject({ from: 'anthropic', reason: 'api_backend_only', fallback: 'none' });
  });

  it('emits started, backend_refused, then a terminal failed event and no complete', async () => {
    const c = recorder();
    await runAgent(baseConfig('git', projectRoot(), { _testCollector: c }));
    const gitEvents = c.events.filter((e) => e.event.startsWith('agent.git.'));
    expect(gitEvents.map((e) => e.event)).toEqual(['agent.git.started', 'agent.git.backend_refused', 'agent.git.failed']);
    const failed = gitEvents[2];
    expect(failed.data).toMatchObject({ error: 'subscription_unavailable', cause: 'api_backend_only' });
    expect(typeof failed.data.durationMs).toBe('number');
  });

  it('reports backendRefused.from anthropic and cause api_backend_only', async () => {
    const r = await runAgent(baseConfig('git', projectRoot(), { _testCollector: recorder() }));
    expect(r.reason).toBe('subscription_unavailable');
    expect(r.backendRefused?.from).toBe('anthropic');
    expect(r.cause).toBe('api_backend_only');
  });

  it('leads with the api_backend_only remedy, not claude auth status', async () => {
    const r = await runAgent(baseConfig('git', projectRoot(), { _testCollector: recorder() }));
    expect(r.reason).toBe('subscription_unavailable');
    expect(r.message).toContain(subscriptionFixHint({ cause: 'api_backend_only' }));
    expect(r.message).not.toContain('claude auth status');
    expect(subscriptionFixHint({ cause: 'agent_not_supported' })).toBe('retry, or check `claude auth status`');
  });

  it('names the API-key remedy, not a missing-credential error', async () => {
    const r = await runAgent(baseConfig('git', projectRoot(), { _testCollector: recorder() }));
    expect(r.message).toContain('set ANTHROPIC_API_KEY');
    expect(r.message).not.toContain('Missing required credential');
    expect(r.error).not.toContain('Missing required credential');
  });

  it('keys on the resolved backend: a dendron agent is refused the same way', async () => {
    const c = recorder();
    const r = await runAgent(baseConfig('dendron', projectRoot(), { _testCollector: c }));
    expect(r).toMatchObject({ ok: false, reason: 'subscription_unavailable', fallback: 'none' });
    expect(r.message).toContain('agent dendron');
    expect(refusedEvents(c, 'dendron')).toHaveLength(1);
    expect(h.ctor).not.toHaveBeenCalled();
  });

  it('does not escalate the refusal to the fallback model', async () => {
    const c = recorder();
    const attemptState = { beginAttempt: vi.fn() };
    const r = await runAgent(baseConfig('git', projectRoot(), { _testCollector: c, fallbackModel: SONNET, attemptState }));
    expect(r.reason).toBe('subscription_unavailable');
    expect(r._escalated).toBeUndefined();
    expect(attemptState.beginAttempt).toHaveBeenCalledTimes(1);
    expect(refusedEvents(c, 'git')).toHaveLength(1);
    expect(escalationEvents('git')).toHaveLength(0);
    expect(h.ctor).not.toHaveBeenCalled();
  });

  it('a claude-cli dispatcher refusal is not escalated to the fallback model', async () => {
    const refusal = { ...buildSubscriptionRefusal({ subject: 'agent git', cause: 'agent_not_supported' }), telemetryId: 'tid-refused' };
    const dispatcher = { execute: vi.fn(async () => refusal) };
    const attemptState = { beginAttempt: vi.fn() };
    const root = projectRoot({ gitBackend: 'claude-cli' });
    const r = await runAgent(baseConfig('git', root, {
      _testCollector: recorder(), fallbackModel: SONNET, attemptState, _backendDispatcher: dispatcher,
    }));
    expect(dispatcher.execute).toHaveBeenCalledTimes(1);
    expect(r.reason).toBe('subscription_unavailable');
    expect(r._escalated).toBeUndefined();
    expect(escalationEvents('git')).toHaveLength(0);
    expect(attemptState.beginAttempt).toHaveBeenCalledTimes(1);
    expect(h.ctor).not.toHaveBeenCalled();
  });

  it('control: a non-refusal dispatcher failure is escalated and recorded on the stub', async () => {
    // Positive control for the zero-escalation assertions above: the recording
    // ensureTelemetryStorage stub does observe an escalation when one happens.
    const dispatcher = { execute: vi.fn(async () => ({ ok: false, error: 'control failure', telemetryId: 'tid-control' })) };
    const attemptState = { beginAttempt: vi.fn() };
    const root = projectRoot({ gitBackend: 'claude-cli' });
    const r = await runAgent(baseConfig('git', root, {
      _testCollector: recorder(), fallbackModel: SONNET, attemptState, _backendDispatcher: dispatcher,
    }));
    expect(dispatcher.execute).toHaveBeenCalledTimes(2);
    expect(escalationEvents('git')).toHaveLength(1);
    expect(r._escalated).toMatchObject({ from: HAIKU, to: SONNET });
    expect(attemptState.beginAttempt).toHaveBeenCalledTimes(2);
  });

  it('a shortCircuit result is still returned without a refusal', async () => {
    const c = recorder();
    const shortCircuit = vi.fn(async () => ({ answer: 'short' }));
    const r = await runAgent(baseConfig('git', projectRoot(), { _testCollector: c, shortCircuit }));
    expect(r.ok).toBe(true);
    expect(r.answer).toBe('short');
    expect(refusedEvents(c, 'git')).toHaveLength(0);
    expect(h.ctor).not.toHaveBeenCalled();
  });

  it('an injected _testClient still runs in the subscription state', async () => {
    const c = recorder();
    const create = vi.fn(async () => ({
      content: [{ type: 'text', text: '{"ok":true,"answer":"test-client"}' }],
      stop_reason: 'end_turn',
      usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
    }));
    const r = await runAgent(baseConfig('git', projectRoot(), { _testCollector: c, _testClient: { messages: { create } } }));
    expect(create).toHaveBeenCalledTimes(1);
    expect(r.ok).toBe(true);
    expect(refusedEvents(c, 'git')).toHaveLength(0);
    expect(h.ctor).not.toHaveBeenCalled();
  });
});

describe('keyed and keyless states unchanged', () => {
  it('keyed: an anthropic-backend agent runs through the SDK as before', async () => {
    vi.stubEnv('ANTHROPIC_API_KEY', 'sk-ant-test-not-a-real-key');
    const c = recorder();
    const r = await runAgent(baseConfig('git', projectRoot(), { _testCollector: c }));
    expect(h.ctor).toHaveBeenCalledTimes(1);
    expect(h.create).toHaveBeenCalledTimes(1);
    expect(r.ok).toBe(true);
    expect(refusedEvents(c, 'git')).toHaveLength(0);
  });

  it('keyless: the existing assertAnthropicCredential error is returned', async () => {
    vi.stubEnv('RKS_SUBSCRIPTION_CREDENTIAL', '');
    const c = recorder();
    const r = await runAgent(baseConfig('git', projectRoot(), { _testCollector: c }));
    expect(r.ok).toBe(false);
    expect(r.reason).not.toBe('subscription_unavailable');
    expect(String(r.error)).toMatch(/Missing required credential ANTHROPIC_API_KEY/);
    expect(refusedEvents(c, 'git')).toHaveLength(0);
    expect(h.ctor).not.toHaveBeenCalled();
  });
});

describe('runner.mjs source shape', () => {
  it('loads subscription-status.mjs only through a dynamic import', () => {
    expect(/^\s*import\s[^(\n]*subscription-status/m.test(RUNNER_SRC)).toBe(false);
    expect(RUNNER_SRC).toMatch(/import\(\s*['"]\.\.\/llm\/claude-cli\/subscription-status\.mjs['"]\s*\)/);
  });

  it('pins the runner-local SUBSCRIPTION_REFUSAL_REASON literal to the exported constant', async () => {
    // Expected text is built from the imported constant, never from a second literal.
    expect(RUNNER_SRC).toContain(`const SUBSCRIPTION_REFUSAL_REASON = '${SUBSCRIPTION_REFUSAL_REASON}';`);
    const r = await runAgent(baseConfig('git', projectRoot(), { _testCollector: recorder() }));
    expect(r.reason).toBe(SUBSCRIPTION_REFUSAL_REASON);
  });
});

describe('subscription-status.mjs refusal shape', () => {
  it('buildSubscriptionRefusal without from keeps backendRefused.from claude-cli', () => {
    const legacy = buildSubscriptionRefusal({ subject: 'claude-cli', cause: 'unavailable' });
    expect(legacy.backendRefused.from).toBe('claude-cli');
    // Control: the from parameter is honoured when passed, so the default above is not vacuous.
    expect(buildSubscriptionRefusal({ subject: 'agent git', cause: 'api_backend_only', from: 'anthropic' }).backendRefused.from).toBe('anthropic');
  });
});

describe('opt-in read', () => {
  it('no projectRoot means no refusal', async () => {
    const c = recorder();
    const config = baseConfig('git', undefined, { _testCollector: c });
    delete config.projectRoot;
    expect(process.env.RKS_SUBSCRIPTION_CREDENTIAL).toBe('1');
    const r = await runAgent(config);
    expect(r.ok).toBe(false);
    expect(r.reason).not.toBe('subscription_unavailable');
    expect(String(r.error)).toMatch(/Missing required credential ANTHROPIC_API_KEY/);
    expect(refusedEvents(c, 'git')).toHaveLength(0);
    expect(h.ctor).not.toHaveBeenCalled();
  });

  it('a boot-dotenv-copied opt-in is discounted', async () => {
    const root = projectRoot();
    fs.writeFileSync(path.join(root, '.env'), '# no subscription opt-in here\n', 'utf8');
    recordBootDotenvCopied({ RKS_SUBSCRIPTION_CREDENTIAL: '1' });
    expect(process.env.RKS_SUBSCRIPTION_CREDENTIAL).toBe('1');
    const c = recorder();
    const r = await runAgent(baseConfig('git', root, { _testCollector: c }));
    expect(r.ok).toBe(false);
    expect(r.reason).not.toBe('subscription_unavailable');
    expect(String(r.error)).toMatch(/Missing required credential ANTHROPIC_API_KEY/);
    expect(refusedEvents(c, 'git')).toHaveLength(0);
    expect(h.ctor).not.toHaveBeenCalled();
  });
});

describe('subscription refusal: no claude probe, no status-file write', () => {
  // Fresh module graph per test: no probe cache or memoized default gate survives from the tests
  // above, so a regression that probed on the refusal path could not hide behind a warm cache.
  function clearSeamSpies() {
    // mockClear (not mockReset) keeps the pass-through implementations.
    h.execFile.mockClear();
    h.createProbeCache.mockClear();
    h.recordProbeStatus.mockClear();
  }

  async function freshGraph() {
    const runner = await import('../../../packages/mcp-rks/src/agents/runner.mjs');
    const gate = await import('../../../packages/mcp-rks/src/llm/claude-cli/gate.mjs');
    const dispatch = await import('../../../packages/mcp-rks/src/agents/executors/backend-dispatch.mjs');
    const status = await import('../../../packages/mcp-rks/src/llm/claude-cli/subscription-status.mjs');
    // Only calls made after the graph is loaded count toward the assertions below.
    clearSeamSpies();
    return { runner, gate, dispatch, status };
  }

  async function refusedGitRun(runner) {
    const root = projectRoot();
    const r = await runner.runAgent(baseConfig('git', root, { _testCollector: recorder() }));
    return { root, r };
  }

  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv('RKS_AGENT_TOOLS_SERVER', '');
    clearSeamSpies();
  });

  it('a refused call leaves no status file under the project root', async () => {
    const { runner, status } = await freshGraph();
    const { root, r } = await refusedGitRun(runner);
    expect(r.reason).toBe('subscription_unavailable');
    expect(fs.existsSync(path.join(root, status.STATUS_FILE_REL))).toBe(false);
  });

  it('control: a direct writeStatusFile call creates the status file', async () => {
    const { status } = await freshGraph();
    const root = projectRoot();
    const target = path.join(root, status.STATUS_FILE_REL);
    expect(fs.existsSync(target)).toBe(false);
    const res = await status.writeStatusFile(root, { ready: false, reason: 'not_installed', probedAt: new Date().toISOString() });
    expect(res?.ok).toBe(true);
    expect(fs.existsSync(target)).toBe(true);
  });

  it('a refused call never reaches child_process execFile', async () => {
    const { runner } = await freshGraph();
    const { r } = await refusedGitRun(runner);
    expect(r.reason).toBe('subscription_unavailable');
    expect(h.execFile).toHaveBeenCalledTimes(0);
  });

  it('control: a default gate probe reaches the execFile stub', async () => {
    const { gate } = await freshGraph();
    const claudeGate = gate.createClaudeCliGate();
    const probe = await claudeGate.probeCache.get({ parentEnv: { PATH: process.env.PATH ?? '', HOME: os.tmpdir() } });
    expect(h.execFile.mock.calls.length).toBeGreaterThanOrEqual(1);
    expect(probe?.ready).not.toBe(true);
  });

  it('a refused call never calls createProbeCache', async () => {
    const { runner } = await freshGraph();
    const { r } = await refusedGitRun(runner);
    expect(r.reason).toBe('subscription_unavailable');
    expect(h.createProbeCache).toHaveBeenCalledTimes(0);
  });

  it('control: createClaudeCliGate with no probeCache calls createProbeCache once', async () => {
    const { gate } = await freshGraph();
    gate.createClaudeCliGate();
    expect(h.createProbeCache).toHaveBeenCalledTimes(1);
  });

  it('a refused call never calls recordProbeStatus', async () => {
    const { runner } = await freshGraph();
    const { r } = await refusedGitRun(runner);
    expect(r.reason).toBe('subscription_unavailable');
    expect(h.recordProbeStatus).toHaveBeenCalledTimes(0);
  });

  it('control: a research dispatch through createBackendDispatcher calls recordProbeStatus once', async () => {
    const { gate, dispatch } = await freshGraph();
    const root = projectRoot();
    const notReady = { ready: false, reason: 'not_installed', detail: 'stubbed not-ready probe' };
    const probeCache = {
      get: vi.fn(async () => notReady),
      invalidate: vi.fn(),
      probedAt: vi.fn(() => Date.now()),
    };
    // No API key in the dispatcher env, so the not-ready probe cannot fall through to the API path.
    const env = { PATH: process.env.PATH ?? '', RKS_SUBSCRIPTION_CREDENTIAL: '1' };
    const claudeGate = gate.createClaudeCliGate({ probeCache });
    const dispatcher = dispatch.createBackendDispatcher({ gate: claudeGate, probeCache, env });
    const executeApi = vi.fn(async () => ({ ok: false, error: 'api path not used by this control' }));
    try {
      await dispatcher.execute(
        baseConfig('research', root, { _testCollector: recorder() }),
        { executeApi, systemText: 'control system text' },
      );
    } catch {
      // The control is about seam reach; the dispatch outcome itself is not under test here.
    }
    expect(h.recordProbeStatus).toHaveBeenCalledTimes(1);
    expect(h.recordProbeStatus.mock.calls[0][0].projectRoot).toBe(root);
  });
});
