#!/usr/bin/env node

// ── Plan Worker: background child process for plan generation ────────
// Spawned by rks_plan (server/handlers/planner.mjs) with the command, args and
// options buildPlanWorkerSpawn (server/plan-worker-spawn.mjs) returns, then unref().
// Platform rule: on darwin (macOS) the worker is NOT detached, so neither it nor
// its claude -p child starts in a new session; other platforms keep detached: true.
// Either way it survives the MCP server's death and restarts (on POSIX a child is
// not killed when its parent exits) — writes results to pending-plan.json
// and plan.json on disk. plan_review reads from disk.
//
// Usage: node plan-worker.mjs <params-file-path>

// ISO-8601 timestamp on every console.error / console.warn line of the worker log (and console.log,
// which the redirect below routes through console.error). The module imports nothing, so it is
// imported first and installed as the first statement: every worker log line, dotenv's included,
// is stamped (backlog.fix.plan-worker-timestamps-before-first-log).
import { installIsoTimestamps } from '../src/shared/iso-timestamps.mjs';
installIsoTimestamps(console);

// darwin: the worker shares the spawner's session (not detached), so a hang-up delivered to that
// session must not end it. Log the signal and keep running; no exit, no flush. Registered directly
// after the timestamp install, before dotenv, the params read and every dynamic import, so a hang-up
// during startup is also survived. RKS_PLAN_WORKER_PLATFORM overrides the platform for tests only;
// unset, the gate is the real platform (backlog.fix.plan-worker-sighup-early-and-real-process-evidence).
const workerPlatform = process.env.RKS_PLAN_WORKER_PLATFORM || process.platform;
if (workerPlatform === 'darwin') {
  process.on('SIGHUP', () => {
    console.error(`[plan-worker] received SIGHUP (pid ${process.pid}); ignoring it and continuing plan generation`);
  });
}

// Defensive: redirect console.log to stderr (not strictly needed since
// this process is not an MCP server, but runPlanTool and its deps use
// console.error already — this catches any stray console.log calls).
console.log = (...args) => console.error(...args);

import dotenv from 'dotenv';
import { fileURLToPath } from 'url';
import path from 'path';
import fs from 'fs';
import { execSync } from 'child_process';
// transport.mjs imports only child_process, so this static import loads nothing that reads
// RKS_LLM_* before dotenv.config below (clients.mjs stays a dynamic import).
import { terminateActiveChildren, TREE_TERMINATION_MAX_MS } from '../src/llm/claude-cli/transport.mjs';
// plan-marker.mjs imports only fs, so this static import is equally safe before dotenv.config.
import { writeOwnedPendingPlanMarkerUpdate } from '../src/server/plan-marker.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Load .env from project root (same as mcp-rks.mjs: bin → mcp-rks → packages → root)
const projectRoot = path.resolve(__dirname, '..', '..', '..');
// backlog.fix.lane-and-lease-identity-not-from-project-env: the worker starts with the server's
// process.env (buildPlanWorkerSpawn), which bin/mcp-rks.mjs has already cleared of .env copies of these
// launcher-only keys. This load must not copy them back. Snapshot presence before it; after it, delete
// any key absent before and present now. Keep this list equal to TOKEN_GATE_BYPASS_KEYS plus
// LAUNCH_IDENTITY_KEYS in bin/mcp-rks.mjs. Presence only: never store or log a value.
const LAUNCH_ONLY_ENV_KEYS = ['RKS_SKIP_PREFLIGHT', 'RKS_TEST_MODE', 'NODE_ENV', 'RKS_VIA', 'RKS_VIA_DEFAULT', 'RKS_DISPATCH_RUN_ID', 'RKS_ACTOR'];
const launchOnlyPresentBeforeDotenv = new Set(LAUNCH_ONLY_ENV_KEYS.filter((key) => process.env[key] !== undefined));
dotenv.config({ path: path.join(projectRoot, '.env') });
for (const key of LAUNCH_ONLY_ENV_KEYS) {
  if (!launchOnlyPresentBeforeDotenv.has(key) && process.env[key] !== undefined) {
    delete process.env[key];
    console.error(`[plan-worker] removed ${key} loaded from .env: launcher-set variables are not taken from .env files`);
  }
}

// Ensure ROUTEKIT_PROJECT_ROOT is set. The server passes the planned project's root in
// the spawn env and also spawns with cwd = that root, so a manual run falls back to the
// cwd. Never the install root above: for a child project that would point the worker at
// the shell's notes (backlog.fix.plan-worker-project-root-defaults-to-install-dir).
if (!process.env.ROUTEKIT_PROJECT_ROOT) {
  process.env.ROUTEKIT_PROJECT_ROOT = process.cwd();
}

// ── Read params ──────────────────────────────────────────────────────
const paramsPath = process.argv[2];
if (!paramsPath || !fs.existsSync(paramsPath)) {
  console.error('[plan-worker] FATAL: params file not found:', paramsPath);
  process.exit(1);
}

let params;
try {
  params = JSON.parse(fs.readFileSync(paramsPath, 'utf8'));
  // Clean up params file immediately
  try { fs.unlinkSync(paramsPath); } catch { /* best-effort */ }
} catch (err) {
  console.error('[plan-worker] FATAL: failed to read params:', err.message);
  process.exit(1);
}

// Which spawn mode rks_plan requested, plus this process's pid and parent pid, so a worker
// log states which mode ran (backlog.fix.plan-worker-macos-no-new-session).
const spawnMode = params.spawnMode ?? null;
console.error(`[plan-worker] pid ${process.pid}, ppid ${process.ppid}, spawnMode platform=${spawnMode?.platform ?? 'unknown'} detached=${spawnMode?.detached ?? 'unknown'}`);

// ── Probe mode (`routekit doctor claude-cli`) ─────────────────────────
// backlog.feat.routekit-doctor-claude-cli-plan-path. A params file with probe: 'claude-cli' skips
// runPlanTool, the pending-plan marker, git and notes. It resolves the backend as the planner does
// (loadEnv, caller 'planner'), with the project root passed explicitly and the doctor's timeoutMs,
// makes one tiny one-shot call through the planner's path and writes a result JSON to _resultPath.
// Every module is loaded by dynamic import here, after dotenv.config and the SIGHUP registration.
if (params.probe === 'claude-cli') {
  process.on('SIGTERM', () => {
    terminateActiveChildren().catch(() => []).finally(() => process.exit(143));
  });
  process.on('SIGINT', () => {
    terminateActiveChildren().catch(() => []).finally(() => process.exit(130));
  });
  const result = {
    probeMode: 'claude-cli',
    pid: process.pid,
    projectRoot: process.env.ROUTEKIT_PROJECT_ROOT,
    plannerBackend: null,
    plannerBackendReason: null,
    probe: { version: null, authMethod: null, ready: null, reason: null },
    child: null,
    oneShot: { text: null, refusal: null, fallbackReason: null, error: null },
  };
  let redact = (s) => s;
  try {
    ({ redactStringSecretsOnly: redact } = await import('@routekit/telemetry/redact'));
  } catch { /* scrubbed again by the doctor */ }
  console.error(`[plan-worker] probe claude-cli: projectRoot ${result.projectRoot}`);
  try {
    const { resolveBackend } = await import('../src/llm/backend.mjs');
    const { TEST_GEN_SYSTEM_PROMPT } = await import('../src/llm/planner.mjs');
    const { loadEnv } = await import('../src/llm/clients.mjs');
    const env = loadEnv();
    let backend = null;
    try {
      backend = resolveBackend({
        env, caller: 'planner', projectRoot: process.env.ROUTEKIT_PROJECT_ROOT,
        ...(Number.isFinite(params.timeoutMs) ? { timeoutMs: params.timeoutMs } : {}),
      });
      result.plannerBackend = backend?.id ?? null;
    } catch (err) {
      // No provider and no API key, and the planner not opted into claude-cli: resolveBackend throws.
      result.plannerBackendReason = String(err?.message || err);
    }
    console.error(`[plan-worker] probe claude-cli: planner backend ${result.plannerBackend}${result.plannerBackendReason ? ` (${result.plannerBackendReason})` : ''}`);
    if (result.plannerBackend === 'claude-cli') {
      const { getDefaultClaudeCliGate } = await import('../src/llm/claude-cli/gate.mjs');
      // The one-shot reads the same default gate's probe cache, so this adds no second probe.
      const probe = await getDefaultClaudeCliGate().probeCache.get({ parentEnv: process.env });
      result.probe = {
        version: probe?.version ?? null, authMethod: probe?.authMethod ?? null,
        ready: probe?.ready ?? null, reason: probe?.reason ?? null,
      };
      try {
        const res = await backend.complete({
          model: env.model,
          prompt: 'This is a connectivity check. Reply with the single word: pong',
          systemPrompt: TEST_GEN_SYSTEM_PROMPT,
          context: { projectId: params.input?.projectId ?? null, caller: 'planner' },
          onRun: (observation) => {
            result.child = { ...observation, stderrTail: String(redact(String(observation?.stderrTail ?? '')) ?? '').slice(-2000) };
          },
        });
        result.oneShot.text = typeof res?.content === 'string' ? res.content : null;
        if (res?.ok === false) result.oneShot.refusal = { reason: res.reason ?? null, cause: res.cause ?? null, message: res.message ?? null };
        if (res?.backendFallback) result.oneShot.fallbackReason = res.backendFallback.reason ?? null;
      } catch (err) {
        result.oneShot.error = String(err?.message || err);
      }
    }
  } catch (err) {
    result.oneShot.error = result.oneShot.error || String(err?.message || err);
    console.error(`[plan-worker] probe claude-cli failed: ${err?.message || err}`);
  }
  try {
    if (params._resultPath) fs.writeFileSync(params._resultPath, JSON.stringify(result, null, 2));
  } catch (err) {
    console.error(`[plan-worker] probe claude-cli: result not written: ${err?.message || err}`);
  }
  console.error(`[plan-worker] probe claude-cli done (child exit ${result.child?.exitCode ?? 'none'})`);
  await terminateActiveChildren().catch(() => []);
  process.exit(0);
}

const markerPath = params._markerPath;
// This run's identity, minted by rks_plan and written to the marker it owns
// (backlog.fix.plan-worker-run-isolation). The worker writes only to that marker.
const runId = params._runId ?? null;

// ── Telemetry (best-effort, never throws) ────────────────────────────
// The detached worker MUST connect the per-project telemetry store, else collector.flush() silently
// no-ops (storage is null) and every plan.* event buffers and dies at process.exit — the cause of
// operations.plan reading 0/0/0. Connect ctx.record.root/.rks/telemetry (the SAME store the
// main-process reader + cost-report query — NOT the install-root `projectRoot` above), and flush
// before exit (the scheduled flush timer is .unref()'d, so process.exit would kill it).
// See backlog.feat.plan-exec-telemetry-lifecycle-events.
let emitTelemetry = () => {};
let telemetryCollector = null;
try {
  const { getTelemetryCollector, ensureTelemetryStorage } = await import('@routekit/telemetry');
  const { loadContext } = await import('../src/server/project.mjs');
  const collector = getTelemetryCollector();
  const ctx = await loadContext(params.input?.projectId);
  ensureTelemetryStorage(ctx.record.root);
  telemetryCollector = collector;
  emitTelemetry = (event, data) => {
    try { collector.emit(event, params.input?.projectId, data); } catch { /* best-effort */ }
  };
} catch {
  emitTelemetry = () => {}; // Telemetry unavailable — silently no-op
  telemetryCollector = null;
}

// Bound on how long the worker waits, after the done marker is written, for LLM requests a
// caller stopped awaiting (a planner call that lost callOnce's withTimeout race) so their
// llm.token_usage events reach the store. Equals the planner's TEST_GEN_TIMEOUT_MS; deliberately
// not DEFAULT_LLM_TIMEOUT_MS. See backlog.fix.llm-token-usage-complete-coverage.
const LLM_DRAIN_TIMEOUT_MS = 60000;

async function flushTelemetry() {
  if (!telemetryCollector) return;
  // Drain outstanding LLM requests (best-effort). clients.mjs is loaded with a dynamic import
  // here, never statically: it reads RKS_LLM_* at module load, so it must first evaluate after
  // dotenv.config above. ESM caches by URL, so this is the planner's instance and registry.
  try {
    const { awaitOutstandingLlmRequests } = await import('../src/llm/clients.mjs');
    const { drained, abandoned } = await awaitOutstandingLlmRequests({ timeoutMs: LLM_DRAIN_TIMEOUT_MS });
    if (abandoned > 0) {
      console.error(`[plan-worker] ${abandoned} LLM request(s) still outstanding after ${LLM_DRAIN_TIMEOUT_MS}ms; their token usage is not recorded (drained: ${drained})`);
      emitTelemetry('plan.worker.llm_drain_abandoned', { abandoned, drained, timeoutMs: LLM_DRAIN_TIMEOUT_MS, problemId: params.input?.problemId });
    }
  } catch (err) {
    console.error('[plan-worker] llm drain failed:', err?.message ?? err);
  }
  try { await telemetryCollector.flush(); } catch { /* best-effort */ }
}

// Ownership-checked: writes only when the on-disk marker carries this run's identity. A newer
// rks_plan run that replaced the marker is never handed this run's result.
function updateMarker(updates) {
  try {
    const written = writeOwnedPendingPlanMarkerUpdate(markerPath, runId, updates);
    if (written.outcome === 'superseded') {
      console.error(`[plan-worker] superseded: marker runId ${written.markerRunId} is not this worker's runId ${written.runId}; result not written to the marker`);
      emitTelemetry('plan.worker.superseded', {
        pid: process.pid,
        runId: written.runId,
        markerRunId: written.markerRunId,
        problemId: params.input?.problemId,
        ok: updates?.ok !== false,
      });
    } else if (written.outcome === 'no_marker') {
      console.error(`[plan-worker] no pending-plan marker at ${markerPath}; result not written (runId ${runId})`);
    }
  } catch (err) {
    console.error('[plan-worker] failed to update marker:', err.message);
  }
}

// Log each claude child (and its process tree) this worker had to terminate.
// backlog.fix.claude-cli-child-process-tree-reaping.
function logTerminatedChildren(pids, reason) {
  for (const pid of pids || []) {
    console.error(`[plan-worker] terminated claude child pid ${pid} and its process tree (${reason})`);
  }
}

// SIGTERM/SIGINT: end the claude process tree before exiting. Worst case for this handler is
// TREE_TERMINATION_MAX_MS (17 000 ms with the defaults) for the tree, plus the telemetry flush;
// a terminator should send SIGTERM first and wait at least TREE_TERMINATION_MAX_MS before any SIGKILL.
let terminatingOnSignal = false;
function onTerminationSignal(sig) {
  if (terminatingOnSignal) return;
  terminatingOnSignal = true;
  console.error(`[plan-worker] received ${sig}; terminating claude children (bounded by ${TREE_TERMINATION_MAX_MS}ms)`);
  terminateActiveChildren()
    .then((pids) => logTerminatedChildren(pids, sig))
    .then(() => telemetryCollector?.flush())
    .catch(() => { /* best-effort */ })
    .finally(() => process.exit(sig === 'SIGINT' ? 130 : 143));
}
process.on('SIGTERM', () => onTerminationSignal('SIGTERM'));
process.on('SIGINT', () => onTerminationSignal('SIGINT'));

// ── Run plan generation ──────────────────────────────────────────────
console.error(`[plan-worker] Starting plan generation (pid: ${process.pid})`);
console.error(`[plan-worker] projectId: ${params.input?.projectId}, problemId: ${params.input?.problemId}`);
emitTelemetry('plan.worker.start', { pid: process.pid, problemId: params.input?.problemId });
const startTime = Date.now();

// Progress channel (backlog.fix.planner-llm-call-progress-and-timeout-evidence.heartbeat-and-timeout-state):
// each planner LLM heartbeat beat writes { progress: { stdoutBytes, lastOutputAt, at } } to this
// run's own marker, which rks_plan_review reads for its "planning" response. Dynamic imports: the
// planner module loads clients.mjs, which must first evaluate after dotenv.config above. The
// worker's planner runs in this process, so it sees the same module instance and its sink.
if (markerPath && runId) {
  try {
    const { setLlmProgressSink } = await import('../src/llm/planner.mjs');
    const { createMarkerProgressSink } = await import('../src/server/plan-marker.mjs');
    setLlmProgressSink(createMarkerProgressSink({ markerPath, runId }));
  } catch (err) {
    console.error('[plan-worker] progress sink not installed:', err?.message ?? err);
  }
}

try {
  const { runPlanTool } = await import('../src/server/planner.mjs');
  const { loadContext } = await import('../src/server/project.mjs');

  // The worker does not run the planner's repository checks: the ONNX embedding model causes
  // SIGILL in detached processes. The server checked the branch and the story before spawning us;
  // the origin, clean-tree and search-index checks do not run on this path.
  const res = await runPlanTool(params.input, { checkRepoState: false });

  // Post-plan: git commit phase change (belt-and-suspenders — runPlanTool
  // may have already committed, but this catches edge cases).
  if (res.ok && res.problemId) {
    try {
      const ctx = await loadContext(params.input.projectId);
      execSync(`git add notes/${res.problemId}.md && git commit -m "chore(backlog): advance ${res.problemId} to planned"`, {
        cwd: ctx.record.root, stdio: 'pipe',
      });
    } catch { /* Non-fatal: runPlanTool may have already committed */ }
  }

  // Update marker: done + ok. Shape is built by the SHARED helper so the test can
  // assert against the real code path rather than a simulation that drifts.
  const { buildMarkerUpdate } = await import('../src/server/plan-marker.mjs');
  const markerUpdate = buildMarkerUpdate(res);
  updateMarker(markerUpdate);
  emitTelemetry('plan.worker.done', { pid: process.pid, ok: res.ok !== false, problemId: params.input?.problemId, durationMs: Date.now() - startTime });
  console.error(`[plan-worker] Plan generation completed (ok: ${res.ok !== false})`);
  logTerminatedChildren(await terminateActiveChildren().catch(() => []), 'worker exit');
  await flushTelemetry();
  process.exit(0);

} catch (err) {
  // Update marker: done + failed
  updateMarker({ done: true, ok: false, failureClass: "worker_crashed", error: err.message || String(err), completedAt: Date.now() });
  emitTelemetry('plan.worker.done', { pid: process.pid, ok: false, error: err.message || String(err), problemId: params.input?.problemId, durationMs: Date.now() - startTime });
  console.error(`[plan-worker] Plan generation failed: ${err.message || err}`);
  logTerminatedChildren(await terminateActiveChildren().catch(() => []), 'worker exit');
  await flushTelemetry();
  process.exit(1);
}
