/**
 * backlog.feat.routekit-doctor-claude-cli-plan-path: `routekit doctor claude-cli` runs the plan
 * worker's exact claude -p path with a tiny prompt and reports what happened.
 * Real-process tests use a fake claude (RKS_CLAUDE_BIN) and run on macOS and Linux; only win32
 * skips them. The file name contains `claude-cli` so it joins the macOS lane. No /proc use.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { fileURLToPath } from 'node:url';
import { runDoctorClaudeCli } from '../../packages/cli/src/project/doctor-claude-cli.mjs';
import { buildPlanWorkerSpawn } from '../../packages/mcp-rks/src/server/plan-worker-spawn.mjs';
import { createClaudeCliGate } from '../../packages/mcp-rks/src/llm/claude-cli/gate.mjs';
// backend.mjs is imported before oneshot.mjs: oneshot.mjs imports backend.mjs, so if the mocked
// oneshot.mjs factory loaded backend.mjs first (through importOriginal), backend.mjs would bind the
// original createClaudeCliOneShotBackend instead of the pass-through spy below.
import { resolveBackend } from '../../packages/mcp-rks/src/llm/backend.mjs';
import { createClaudeCliOneShotBackend, buildOneShotArgs } from '../../packages/mcp-rks/src/llm/claude-cli/oneshot.mjs';
import { runChild, STDERR_TAIL_WITHHELD_MARKER } from '../../packages/mcp-rks/src/llm/claude-cli/transport.mjs';

// Pass-through spy (AC12): every call reaches the real createClaudeCliOneShotBackend, so the
// onRun tests below are unaffected; the timeout-forwarding test reads the recorded arguments.
vi.mock('../../packages/mcp-rks/src/llm/claude-cli/oneshot.mjs', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, createClaudeCliOneShotBackend: vi.fn(actual.createClaudeCliOneShotBackend) };
});

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const WORKER = path.join(ROOT, 'packages', 'mcp-rks', 'bin', 'plan-worker.mjs');
const IS_WIN = process.platform === 'win32';
const SECRET = 'sk-ant-api03-' + 'Z'.repeat(48);
const SENTINEL = 'doctor-sentinel-value-7f3a';
const NOW = 1_800_000_000_000;
const jl = (...evs) => evs.map((e) => JSON.stringify(e)).join('\n') + '\n';
const INIT = { type: 'system', subtype: 'init', mcp_servers: [] };
const SUCCESS = { type: 'result', subtype: 'success', is_error: false, result: 'pong', total_cost_usd: 0, modelUsage: {} };
const OBSERVATION_KEYS = ['binary', 'args', 'cwd', 'strippedEnvKeys', 'stdinBytes', 'elapsedMs', 'exitCode', 'signal', 'timedOut', 'aborted', 'spawnError', 'stdioClosed', 'stderrTail'];

const tmpDirs = [];
function tmp(prefix) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(d);
  return d;
}
afterEach(() => {
  vi.unstubAllEnvs();
  for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function git(cwd, ...args) {
  return spawnSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd, encoding: 'utf8', timeout: 15_000 });
}

function makeProject({ plannerClaudeCli = true } = {}) {
  const root = tmp('rks-doctor-cc-proj-');
  fs.mkdirSync(path.join(root, '.rks'), { recursive: true });
  fs.mkdirSync(path.join(root, 'notes'), { recursive: true });
  fs.writeFileSync(path.join(root, 'notes', 'root.md'), '# root\n');
  const backend = plannerClaudeCli ? 'claude-cli' : 'anthropic';
  fs.writeFileSync(path.join(root, '.rks', 'agents.yaml'), `agents:\n  llm-planner:\n    backend: ${backend}\n`);
  git(root, 'init', '-q');
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '-m', 'init');
  return root;
}

function listTree(root) {
  const out = [];
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, e.name);
      const rel = path.relative(root, abs).split(path.sep).join('/');
      if (rel === '.git' || rel.startsWith('.git/')) continue;
      if (e.isDirectory()) walk(abs);
      else out.push(`${rel}:${fs.statSync(abs).mtimeMs}`);
    }
  };
  walk(root);
  return out
    .filter((r) => !r.startsWith('.rks/plan-logs/') && !r.startsWith('.rks/doctor-claude-cli-') && !r.startsWith('.rks/telemetry/'))
    .sort();
}

// mode: ok | nonzero | hang | grandchild | noisy
function writeFakeClaude(mode) {
  const dir = tmp('rks-fake-claude-');
  const record = path.join(dir, 'record.jsonl');
  const bin = path.join(dir, 'claude');
  const script = [
    '#!/usr/bin/env node',
    "const fs = require('fs');",
    "const cp = require('child_process');",
    'const argv = process.argv.slice(2);',
    "if (argv[0] === '--version') { process.stdout.write('2.1.334 (Claude Code)\\n'); process.exit(0); }",
    "if (argv[0] === 'auth') { process.stdout.write(JSON.stringify({ loggedIn: true, authMethod: 'claude.ai' })); process.exit(0); }",
    "let stdin = '';",
    "process.stdin.on('data', (c) => { stdin += c; });",
    "process.stdin.on('end', () => {",
    `  fs.appendFileSync(${JSON.stringify(record)}, JSON.stringify({ argv, cwd: process.cwd(), stdin, envKeys: Object.keys(process.env) }) + '\\n');`,
    `  const mode = ${JSON.stringify(mode)};`,
    "  if (mode === 'hang') { setTimeout(() => {}, 60000); return; }",
    "  if (mode === 'nonzero') { process.stderr.write('boom\\n'); process.exit(3); }",
    `  if (mode === 'noisy') process.stderr.write('x'.repeat(5000) + '\\n' + 'key ' + ${JSON.stringify(SECRET)} + '\\n');`,
    "  if (mode === 'grandchild') cp.spawn(process.execPath, ['-e', 'setTimeout(() => {}, 8000)'], { stdio: ['ignore', 'inherit', 'inherit'], detached: true, timeout: 8000 }).unref();",
    `  process.stdout.write(${JSON.stringify(jl(INIT, SUCCESS))});`,
    '  process.exit(0);',
    '});',
  ].join('\n');
  fs.writeFileSync(bin, script + '\n');
  fs.chmodSync(bin, 0o755);
  const records = () => (fs.existsSync(record)
    ? fs.readFileSync(record, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))
    : []);
  return { bin, record, records };
}

// Keyless by default (ARCH items 2 and 3): the worker inherits process.env through
// buildPlanWorkerSpawn, and its dotenv.config does not overwrite a key that is already present,
// so '' here keeps the host's and the install-root .env's credentials out of every real-process
// test (no API fallback, no real API call). A test that needs a key passes it in opts.env, which is
// applied after these defaults.
const KEYLESS = { ANTHROPIC_API_KEY: '', OPENAI_API_KEY: '', ROUTEKIT_LLM_PROVIDER: '' };

async function doctor(projectRoot, fake, opts = {}) {
  const { env: envOverrides = {}, ...doctorOpts } = opts;
  vi.stubEnv('RKS_CLAUDE_BIN', fake.bin);
  vi.stubEnv('RKS_SUBSCRIPTION_CREDENTIAL', '1');
  vi.stubEnv('RKS_DOCTOR_SENTINEL', SENTINEL);
  for (const [k, v] of Object.entries({ ...KEYLESS, ...envOverrides })) vi.stubEnv(k, v);
  const chunks = [];
  const result = await runDoctorClaudeCli({
    shellRoot: ROOT, projectRoot, projectId: 'doctor-cc-test', timeoutMs: 10_000, graceMs: 5_000,
    json: true, stdout: (s) => chunks.push(String(s)), ...doctorOpts,
  });
  return { ...result, out: chunks.join('') };
}

function recordingSpawn() {
  const calls = [];
  const impl = (command, args, options) => {
    calls.push({ command, args, options });
    const child = new EventEmitter();
    child.pid = 424242;
    child.kill = () => true;
    child.unref = () => {};
    setImmediate(() => { child.emit('exit', 0, null); child.emit('close', 0, null); });
    return child;
  };
  return { impl, calls };
}

function expectSpawnParity(call, projectRoot, { detached } = {}) {
  const paramsFile = call.args[call.args.length - 1];
  // The doctor opens its own worker log under .rks/plan-logs/ and passes that fd as logFd, as
  // rks_plan does (handlers/planner.mjs passes logFd: workerLogFd), so the expected spawn is built
  // with the same logFd; buildPlanWorkerSpawn maps a null logFd to 'ignore'.
  const exp = buildPlanWorkerSpawn({ workerScript: WORKER, paramsFile, projectRoot, logFd: call.options.stdio[2] });
  const { stdio: gotStdio, env: gotEnv, detached: gotDetached, ...gotRest } = call.options;
  const { stdio: expStdio, env: expEnv, detached: expDetached, ...expRest } = exp.options;
  expect(call.command).toBe(exp.command);
  expect(call.args).toEqual(exp.args);
  expect(gotRest).toEqual(expRest);
  expect(Object.keys(gotEnv).sort()).toEqual(Object.keys(expEnv).sort());
  expect(gotStdio).toEqual(expStdio);
  expect(gotDetached).toBe(detached === undefined ? expDetached : detached);
}

describe('routing', () => {
  it('doctor claude-cli branch precedes the unchanged doctor branch', () => {
    const src = fs.readFileSync(path.join(ROOT, 'packages', 'cli', 'bin', 'routekit.js'), 'utf8');
    const plain = src.indexOf('if (cmd === "doctor") {');
    const cc = src.search(/cmd\s*===\s*["']doctor["'][^\n]*claude-cli/);
    expect(plain).toBeGreaterThan(-1);
    expect(cc).toBeGreaterThan(-1);
    expect(cc).toBeLessThan(plain);
    expect(src).toContain('doctor-claude-cli.mjs');
    expect(src.slice(plain)).toMatch(/runDoctor\(\{\s*shellRoot/);
  });
});

describe('spawn parity', () => {
  it('default spawn mode passes buildPlanWorkerSpawn output unchanged', async () => {
    const projectRoot = makeProject();
    const s = recordingSpawn();
    await runDoctorClaudeCli({ shellRoot: ROOT, projectRoot, projectId: 'p', spawnMode: 'default', spawnImpl: s.impl, timeoutMs: 1_000, graceMs: 500, stdout: () => {} });
    expect(s.calls).toHaveLength(1);
    expectSpawnParity(s.calls[0], projectRoot);
  });

  it('detached and attached override only options.detached', async () => {
    const run = async (mode) => {
      const projectRoot = makeProject();
      const s = recordingSpawn();
      await runDoctorClaudeCli({ shellRoot: ROOT, projectRoot, projectId: 'p', spawnMode: mode, spawnImpl: s.impl, timeoutMs: 1_000, graceMs: 500, stdout: () => {} });
      return { projectRoot, calls: s.calls };
    };
    const detachedRun = await run('detached');
    const attachedRun = await run('attached');
    expect(detachedRun.calls).toHaveLength(1);
    expect(attachedRun.calls).toHaveLength(1);
    expectSpawnParity(detachedRun.calls[0], detachedRun.projectRoot, { detached: true });
    expectSpawnParity(attachedRun.calls[0], attachedRun.projectRoot, { detached: false });
  });
});

describe.skipIf(IS_WIN)('probe mode side effects', () => {
  it('writes no marker, run folder, note or commit', async () => {
    const projectRoot = makeProject();
    const head = git(projectRoot, 'rev-parse', 'HEAD').stdout.trim();
    const before = listTree(projectRoot);
    await doctor(projectRoot, writeFakeClaude('ok'));
    expect(git(projectRoot, 'rev-parse', 'HEAD').stdout.trim()).toBe(head);
    expect(listTree(projectRoot)).toEqual(before);
  }, 60_000);
});

describe.skipIf(IS_WIN)('planner call parity', () => {
  it("fake claude receives the planner's argv, scratch cwd, stdin and env keys", async () => {
    const projectRoot = makeProject();
    const fake = writeFakeClaude('ok');
    // Its own fake key, applied after the helper's keyless defaults, so strippedEnvKeys has
    // ANTHROPIC_API_KEY to report; the fake claude succeeds, so the one-shot never falls back to the API.
    const { report } = await doctor(projectRoot, fake, { env: { ANTHROPIC_API_KEY: 'sk-ant-should-be-stripped' } });
    const [rec] = fake.records();
    expect(rec).toBeDefined();
    const val = (flag) => (rec.argv.includes(flag) ? rec.argv[rec.argv.indexOf(flag) + 1] : undefined);
    expect(rec.argv).toEqual(buildOneShotArgs({
      model: val('--model'), systemPromptFile: val('--system-prompt-file'),
      mcpConfigFile: val('--mcp-config'), sessionId: val('--session-id'),
    }));
    // rec.cwd is the fake claude's process.cwd(), already a resolved path; the one-shot removes its
    // scratch dir after the call, so it cannot be realpath'd here.
    expect(rec.cwd).not.toBe(fs.realpathSync(projectRoot));
    expect(rec.cwd.startsWith(fs.realpathSync(os.tmpdir()))).toBe(true);
    expect(rec.stdin.length).toBeGreaterThan(0);
    expect(rec.stdin.length).toBeLessThan(200);
    expect(rec.envKeys).toContain('RKS_DOCTOR_SENTINEL');
    expect(report.child.strippedEnvKeys).toContain('ANTHROPIC_API_KEY');
    for (const k of report.child.strippedEnvKeys) expect(rec.envKeys).not.toContain(k);
  }, 60_000);
});

describe.skipIf(IS_WIN)('report fields', () => {
  it('report carries child observation and worker exit fields', async () => {
    const { report } = await doctor(makeProject(), writeFakeClaude('ok'));
    for (const k of ['elapsedMs', 'exitCode', 'signal', 'timedOut', 'stdioClosed', 'stderrTail']) expect(report.child).toHaveProperty(k);
    expect(typeof report.child.elapsedMs).toBe('number');
    expect(report.worker).toHaveProperty('exitCode');
    expect(report.worker).toHaveProperty('signal');
    expect(typeof report.worker.elapsedMs).toBe('number');
  }, 60_000);
});

describe.skipIf(IS_WIN)('report scrubbing', () => {
  it('stderr tail is capped at 2000 chars and secret literals are scrubbed', async () => {
    const { report, out } = await doctor(makeProject(), writeFakeClaude('noisy'));
    expect(report.child.stderrTail.length).toBeGreaterThan(0);
    expect(report.child.stderrTail.length).toBeLessThanOrEqual(2000);
    expect(report.child.stderrTail).not.toContain('x'.repeat(8));
    expect(report.child.stderrTail).not.toBe(STDERR_TAIL_WITHHELD_MARKER);
    expect(report.child.stderrTail).toContain('key ');
    expect(out).not.toContain(SECRET);
    expect(JSON.stringify(report)).not.toContain(SECRET);
  }, 60_000);

  it('report contains no environment value', async () => {
    const { report, out } = await doctor(makeProject(), writeFakeClaude('ok'));
    expect(out).not.toContain(SENTINEL);
    expect(JSON.stringify(report)).not.toContain(SENTINEL);
  }, 60_000);
});

describe.skipIf(IS_WIN)('outcomes', () => {
  it('success exits 0', async () => {
    const { exitCode, report } = await doctor(makeProject(), writeFakeClaude('ok'));
    expect(exitCode).toBe(0);
    expect(report.child.exitCode).toBe(0);
    expect(report.child.stdioClosed).toBe(true);
    expect(report.oneShot.text.length).toBeGreaterThan(0);
  }, 60_000);

  it('non-zero claude exit gives exit code 1', async () => {
    const { exitCode, report } = await doctor(makeProject(), writeFakeClaude('nonzero'));
    expect(exitCode).toBe(1);
    expect(report.child.exitCode).toBe(3);
  }, 60_000);

  it('unresponsive claude gives exit code 1 with timedOut true', async () => {
    const { exitCode, report } = await doctor(makeProject(), writeFakeClaude('hang'), { timeoutMs: 3_000, graceMs: 10_000 });
    expect(exitCode).toBe(1);
    expect(report.child.timedOut).toBe(true);
  }, 60_000);

  it('grandchild holding stdout gives exit code 1 with stdioClosed false', async () => {
    const { exitCode, report } = await doctor(makeProject(), writeFakeClaude('grandchild'), { timeoutMs: 5_000, graceMs: 10_000 });
    expect(exitCode).toBe(1);
    expect(report.child.stdioClosed).toBe(false);
  }, 60_000);
});

describe.skipIf(IS_WIN)('backend selection', () => {
  it('planner not on claude-cli gives exit code 2 and spawns no claude', async () => {
    const fake = writeFakeClaude('ok');
    const { exitCode, out } = await doctor(makeProject({ plannerClaudeCli: false }), fake, { json: false });
    expect(exitCode).toBe(2);
    expect(out).toMatch(/planner does not use claude-cli/);
    // Keyless worker env: resolveBackend throws for the null provider and the caught message is the reason.
    expect(out).toMatch(/Unsupported provider/);
    expect(fake.records()).toHaveLength(0);
  }, 60_000);

  it('keyless resolveBackend throw is reported as plannerBackend null with the reason', async () => {
    const fake = writeFakeClaude('ok');
    const { exitCode, report } = await doctor(makeProject({ plannerClaudeCli: false }), fake);
    expect(exitCode).toBe(2);
    expect(report.plannerBackend).toBeNull();
    expect(report.plannerBackendReason).toMatch(/Unsupported provider/);
    expect(fake.records()).toHaveLength(0);
  }, 60_000);
});

describe.skipIf(IS_WIN)('json output', () => {
  it('--json prints one parseable object with every field', async () => {
    const projectRoot = makeProject();
    const { out } = await doctor(projectRoot, writeFakeClaude('ok'));
    const parsed = JSON.parse(out.trim());
    expect(parsed.projectRoot).toBe(projectRoot);
    expect(parsed.spawn).toHaveProperty('detached');
    expect(parsed.worker).toHaveProperty('pid');
    expect(parsed).toHaveProperty('plannerBackend');
    for (const k of ['version', 'authMethod', 'ready']) expect(parsed.probe).toHaveProperty(k);
    for (const k of OBSERVATION_KEYS) expect(parsed.child).toHaveProperty(k);
    expect(parsed).toHaveProperty('oneShot');
    for (const k of ['exitCode', 'signal', 'elapsedMs', 'logPath']) expect(parsed.worker).toHaveProperty(k);
  }, 60_000);
});

describe.skipIf(IS_WIN)('worker bound', () => {
  it('hung worker is terminated after timeout plus grace', async () => {
    const projectRoot = makeProject();
    const spawnImpl = () => {
      const proc = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore', timeout: 15_000 });
      const guard = setTimeout(() => proc.kill('SIGKILL'), 15_000);
      proc.on('close', () => clearTimeout(guard));
      return proc;
    };
    const { exitCode, report } = await runDoctorClaudeCli({ shellRoot: ROOT, projectRoot, projectId: 'p', timeoutMs: 300, graceMs: 300, spawnImpl, stdout: () => {} });
    expect(exitCode).toBe(1);
    expect(report.worker.terminated).toBe(true);
  }, 30_000);
});

describe('resolveBackend timeoutMs', () => {
  it('resolveBackend forwards timeoutMs to the one-shot only when given', () => {
    const projectRoot = tmp('rks-doctor-cc-select-');
    fs.mkdirSync(path.join(projectRoot, '.rks'), { recursive: true });
    fs.writeFileSync(path.join(projectRoot, '.rks', 'agents.yaml'), 'agents:\n  llm-planner:\n    backend: claude-cli\n');
    const env = { provider: 'anthropic', model: null, anthropicKey: 'sk-ant-test', openaiKey: 'sk-openai-test' };
    const spy = vi.mocked(createClaudeCliOneShotBackend);
    spy.mockClear();
    const without = resolveBackend({ env, caller: 'planner', pinProvider: 'anthropic', projectRoot });
    const withTimeout = resolveBackend({ env, caller: 'planner', pinProvider: 'anthropic', projectRoot, timeoutMs: 3_000 });
    expect(without.id).toBe('claude-cli');
    expect(withTimeout.id).toBe('claude-cli');
    expect(spy).toHaveBeenCalledTimes(2);
    expect(Object.keys(spy.mock.calls[0][0]).sort()).toEqual(['apiBackend', 'caller']);
    expect(spy.mock.calls[0][0].caller).toBe('planner');
    expect(Object.keys(spy.mock.calls[1][0]).sort()).toEqual(['apiBackend', 'caller', 'timeoutMs']);
    expect(spy.mock.calls[1][0]).toMatchObject({ caller: 'planner', timeoutMs: 3_000 });
  });
});

describe('probe branch sources', () => {
  it('plan-worker loads the probe sources by dynamic import after the SIGHUP registration and adds no SIGHUP, spawn-mode or flushTelemetry call', () => {
    // Whole-file reads with durable regexes (no fixed source window). backend.mjs statically imports
    // clients.mjs, so a static backend.mjs or llm/planner.mjs import would load clients.mjs before
    // dotenv.config; the existing clients.mjs-only static-import check would not see it.
    const src = fs.readFileSync(WORKER, 'utf8');
    const count = (re) => [...src.matchAll(re)].length;
    const sighupAt = src.search(/process\.on\(\s*['"]SIGHUP['"]/);
    const backendImportAt = src.search(/await import\(\s*['"]\.\.\/src\/llm\/backend\.mjs['"]\s*\)/);
    expect(sighupAt).toBeGreaterThan(-1);
    expect(backendImportAt).toBeGreaterThan(sighupAt);
    expect(src).not.toMatch(/^\s*import\s[^;]*\/llm\/(?:backend|planner|clients)\.mjs/m);
    expect(src).not.toMatch(/^\s*export\s[^;]*from\s*['"][^'"]*\/llm\/(?:backend|planner|clients)\.mjs/m);
    expect(src).not.toMatch(/^\s*import\s[^;]*planner-llm\.mjs/m);
    expect(src).not.toMatch(/import\(\s*['"][^'"]*planner-llm\.mjs/);
    expect(src).toContain('TEST_GEN_SYSTEM_PROMPT');
    expect(src).toContain('loadEnv');
    expect(count(/process\.on\(\s*['"]SIGHUP['"]/g)).toBe(1);
    expect(count(/spawnMode platform=/g)).toBe(1);
    expect(count(/await flushTelemetry\(\);/g)).toBe(2);
  });
});

describe.skipIf(IS_WIN)('timeout forwarding', () => {
  it('--timeout-ms bounds the claude child inside the worker', async () => {
    // graceMs is large, so the worker bound (timeoutMs + graceMs) is not what stops the hung claude:
    // only the timeoutMs forwarded through resolveBackend to runChild can make child.timedOut true
    // while the worker itself exits on its own.
    const { exitCode, report } = await doctor(makeProject(), writeFakeClaude('hang'), { timeoutMs: 3_000, graceMs: 20_000 });
    expect(exitCode).toBe(1);
    expect(report.child.timedOut).toBe(true);
    expect(report.child.elapsedMs).toBeLessThan(30_000);
    expect(report.worker.terminated).toBe(false);
  }, 60_000);
});

function scriptedSpawn() {
  return (binary, args, opts) => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.stdin = { end: () => {} };
    child.kill = (sig) => { setImmediate(() => child.emit('close', null, sig)); return true; };
    setImmediate(() => {
      child.stderr.emit('data', 'warn\n');
      child.stdout.emit('data', jl(INIT, SUCCESS));
      child.emit('exit', 0, null);
      child.emit('close', 0, null);
    });
    return child;
  };
}
// Emits a success stream and exit but never close, so runChild settles on the stdio grace.
function exitOnlySpawn() {
  return () => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stdout.destroy = () => {};
    child.stderr = new EventEmitter();
    child.stderr.destroy = () => {};
    child.stdin = { end: () => {} };
    child.kill = () => true;
    setImmediate(() => {
      child.stdout.emit('data', jl(INIT, SUCCESS));
      child.emit('exit', 0, null);
    });
    return child;
  };
}
function oneShotBackend(spawnImpl = scriptedSpawn()) {
  const probeCache = { get: vi.fn(async () => ({ ready: true, authMethod: 'claude.ai', version: '2.1.334' })), invalidate: vi.fn() };
  const gate = createClaudeCliGate({ probeCache, now: () => NOW });
  const apiBackend = { id: 'anthropic', complete: vi.fn(async () => ({ content: 'from api', usage: null, usageEmitted: true })), createMessage: vi.fn() };
  const collector = { events: [], emit() {}, flush: async () => {} };
  return createClaudeCliOneShotBackend({
    apiBackend, caller: 'planner', gate, env: { ANTHROPIC_API_KEY: 'sk-ant-test-not-real' },
    spawnImpl, collector, now: () => NOW, timeoutMs: 5_000,
  });
}
const REQUEST = () => ({
  model: 'claude-haiku-4-5-20251001', prompt: 'Reply with the single word pong.', systemPrompt: 'SYS', maxTokens: 64,
  context: { projectId: 'p', problemId: 'backlog.x', sessionId: 's' },
});

describe('oneshot onRun', () => {
  it('onRun receives one observation per child with every field', async () => {
    const observations = [];
    await oneShotBackend().complete({ ...REQUEST(), onRun: (o) => observations.push(o) });
    expect(observations).toHaveLength(1);
    for (const k of OBSERVATION_KEYS) expect(observations[0]).toHaveProperty(k);
    expect(observations[0].exitCode).toBe(0);
    expect(observations[0].stdioClosed).toBe(true);
  });

  it('complete without onRun returns the unchanged result shape', async () => {
    const without = await oneShotBackend().complete(REQUEST());
    const withRun = await oneShotBackend().complete({ ...REQUEST(), onRun: () => {} });
    expect(without.content).toBe('pong');
    expect(Object.keys(without).sort()).toEqual(Object.keys(withRun).sort());
    expect(without).not.toHaveProperty('observation');
    expect(without).not.toHaveProperty('onRun');
  });

  it('onRun reports stdioClosed false when the run settled without a close event', async () => {
    const observations = [];
    await oneShotBackend(exitOnlySpawn()).complete({ ...REQUEST(), onRun: (o) => observations.push(o) });
    expect(observations).toHaveLength(1);
    expect(observations[0].exitCode).toBe(0);
    expect(observations[0].stdioClosed).toBe(false);
  }, 15_000);
});

function bareChild(pid = 5151) {
  const child = new EventEmitter();
  child.pid = pid;
  child.stdout = new EventEmitter();
  child.stdout.destroy = vi.fn();
  child.stderr = new EventEmitter();
  child.stderr.destroy = vi.fn();
  child.stdin = { end: vi.fn() };
  child.kill = vi.fn(() => true);
  return child;
}

function manualTimers() {
  const timers = [];
  const setTimer = vi.fn((fn, ms) => { timers.push({ fn, ms, id: timers.length + 1 }); return timers.length; });
  const clearTimer = vi.fn();
  return { timers, setTimer, clearTimer };
}

describe('runChild closeObserved', () => {
  it('closeObserved is true only when the close event settled the run', async () => {
    const child = bareChild();
    const { setTimer, clearTimer } = manualTimers();
    const pending = runChild({
      spawnImpl: () => child, binary: 'claude', args: ['-p'], cwd: ROOT, env: {}, input: 'x',
      timeoutMs: 60_000, stdioGraceMs: 13, setTimer, clearTimer,
    });
    child.emit('exit', 0, null);
    child.emit('close', 0, null);
    const res = await pending;
    expect(res.exitCode).toBe(0);
    expect(res.closeObserved).toBe(true);
  });

  it('a run settled by the stdio grace, the forced settle or a spawn error reports closeObserved false', async () => {
    const graceChild = bareChild();
    const g = manualTimers();
    const gracePending = runChild({
      spawnImpl: () => graceChild, binary: 'claude', args: ['-p'], cwd: ROOT, env: {}, input: 'x',
      timeoutMs: 60_000, stdioGraceMs: 13, setTimer: g.setTimer, clearTimer: g.clearTimer,
    });
    graceChild.emit('exit', 0, null);
    g.timers.find((t) => t.ms === 13).fn();
    const grace = await gracePending;

    // Forced settle (reaping story): timeout, SIGINT/SIGTERM/SIGKILL to a child that never exits or closes.
    const forced = await runChild({
      spawnImpl: () => bareChild(5252), binary: 'claude', args: ['-p'], cwd: ROOT, env: {}, input: 'x',
      timeoutMs: 20, killGraceMs: 20, forceKillMs: 20, killImpl: vi.fn(), listProcesses: () => '', platform: 'linux',
    });

    const failedSpawn = await runChild({
      spawnImpl: () => { throw new Error('spawn claude ENOENT'); }, binary: 'claude', args: ['-p'], cwd: ROOT, env: {}, input: 'x',
      timeoutMs: 1_000,
    });

    expect(grace.stdioHeldAfterExit).toBeTruthy();
    expect(grace.closeObserved).toBe(false);
    expect(forced.timedOut).toBe(true);
    expect(forced.closeObserved).toBe(false);
    expect(failedSpawn.spawnError).toBeTruthy();
    expect(failedSpawn.closeObserved).toBe(false);
  }, 15_000);
});

describe('portability', () => {
  it('no /proc use in the doctor module, the worker or the one-shot', () => {
    const files = [
      'packages/cli/src/project/doctor-claude-cli.mjs', 'packages/mcp-rks/bin/plan-worker.mjs',
      'packages/mcp-rks/src/llm/claude-cli/oneshot.mjs', 'packages/mcp-rks/src/llm/claude-cli/transport.mjs',
    ];
    const sources = files.map((rel) => [rel, fs.readFileSync(path.join(ROOT, rel), 'utf8')]);
    expect(sources.filter(([, src]) => src.length === 0).map(([rel]) => rel)).toEqual([]);
    expect(sources.filter(([, src]) => src.includes('/proc')).map(([rel]) => rel)).toEqual([]);
  });
});
