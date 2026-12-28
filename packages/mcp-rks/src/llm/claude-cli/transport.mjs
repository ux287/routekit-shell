/**
 * Transport-generic claude -p helpers shared by the research agent executor and the one-shot
 * backend (llm/claude-cli/oneshot.mjs). Moved out of the executor, which re-exports these names.
 * parseStreamJson, summarizeRateLimit and isRateLimited move in the form
 * backlog.feat.claude-cli-rate-limit-event left them.
 * NOTE: no comment in this file may name the executor module file, the dispatcher module or the
 * agent tools MCP server module by file name: the tripwire test for that server is a substring
 * scan over every src file, comments included.
 */
import { spawn, execFileSync } from 'child_process';

export const KILL_GRACE_MS = 5_000;
// Bounded wait for 'close' after 'exit'. A descendant that inherited the child's stdout/stderr can
// keep the pipes open after the child itself has exited; 'close' then never fires.
export const STDIO_DRAIN_GRACE_MS = 2_000;
export const MAX_STDOUT_CHARS = 20 * 1024 * 1024;
export const MAX_STDERR_CHARS = 64 * 1024;
export const AUTH_RETRY_ERRORS = new Set(['authentication_failed', 'oauth_org_not_allowed', 'account_on_hold', 'billing_error']);
export const OVERLOAD_RETRY_ERRORS = new Set(['overloaded', 'server_error']);

export function parseStreamJson(stdout) {
  const out = { init: null, retries: [], result: null, rateLimit: null, malformedLines: 0 };
  for (const line of String(stdout || '').split('\n')) {
    const t = line.trim();
    if (!t) continue;
    let ev;
    try {
      ev = JSON.parse(t);
    } catch {
      out.malformedLines++;
      continue;
    }
    if (ev?.type === 'system' && ev.subtype === 'init') out.init = ev;
    else if (ev?.type === 'system' && ev.subtype === 'api_retry') out.retries.push(ev);
    else if (ev?.type === 'result') out.result = ev;
    // Latest rate_limit_event wins. Held in memory only; telemetry goes through summarizeRateLimit.
    else if (ev?.type === 'rate_limit_event' && ev.rate_limit_info && typeof ev.rate_limit_info === 'object') out.rateLimit = ev.rate_limit_info;
  }
  return out;
}

export function mapUsage(result) {
  const tokens = { in: 0, out: 0, cacheRead: 0, cacheCreate: 0 };
  const perModel = result && result.modelUsage && typeof result.modelUsage === 'object'
    ? Object.values(result.modelUsage)
    : [];
  if (perModel.length > 0) {
    for (const m of perModel) {
      tokens.in += Number(m?.inputTokens) || 0;
      tokens.out += Number(m?.outputTokens) || 0;
      tokens.cacheRead += Number(m?.cacheReadInputTokens) || 0;
      tokens.cacheCreate += Number(m?.cacheCreationInputTokens) || 0;
    }
    return tokens;
  }
  const u = result?.usage || {};
  tokens.in = Number(u.input_tokens) || 0;
  tokens.out = Number(u.output_tokens) || 0;
  tokens.cacheRead = Number(u.cache_read_input_tokens) || 0;
  tokens.cacheCreate = Number(u.cache_creation_input_tokens) || 0;
  return tokens;
}

// Whitelist projection of rate_limit_info for telemetry. Never carries uuid/session_id/account fields.
export function summarizeRateLimit(info) {
  if (!info || typeof info !== 'object') return null;
  const out = {};
  if (typeof info.status === 'string') out.status = info.status;
  if (typeof info.rateLimitType === 'string') out.rateLimitType = info.rateLimitType;
  if (Number.isFinite(info.resetsAt)) out.resetsAt = info.resetsAt;
  const fiveHour = info.unifiedWindows?.five_hour?.utilization;
  const sevenDay = info.unifiedWindows?.seven_day?.utilization;
  if (Number.isFinite(fiveHour)) out.fiveHourUtilization = fiveHour;
  if (Number.isFinite(sevenDay)) out.sevenDayUtilization = sevenDay;
  return Object.keys(out).length > 0 ? out : null;
}

// Only "allowed" is observed locally (claude 2.1.302). "allowed_warning" (>= 90% utilization, requests
// still succeed) and "rejected" are third-party-reported. Only "rejected" is limited; allowed,
// allowed_warning and unknown statuses fall through to the existing auth/overloaded/cli_error checks.
export function isRateLimited(info) {
  return Boolean(info && typeof info === 'object' && info.status === 'rejected');
}

// Process-tree termination (backlog.fix.claude-cli-child-process-tree-reaping). The claude child
// is spawned in its caller's session and process group (never in a new one), so on timeout or abort
// its tree is signalled pid by pid: SIGINT, SIGTERM after killGraceMs, SIGKILL after forceKillMs,
// then a forced settle after a further forceKillMs. Each step re-reads the process table with
// `ps -A -o pid=,ppid=` (macOS and Linux), bounded by PS_TIMEOUT_MS. No group signal is ever sent.
// win32, and a child with no numeric pid, use child.kill(signal) with no process-table walk.
export const FORCE_KILL_MS = 3_000;
export const PS_TIMEOUT_MS = 2_000;
// Worst case from the first signal to settlement: SIGTERM after KILL_GRACE_MS, SIGKILL after a
// further FORCE_KILL_MS, the forced settle after a further FORCE_KILL_MS, plus three bounded ps reads.
export const TREE_TERMINATION_MAX_MS = KILL_GRACE_MS + 2 * FORCE_KILL_MS + 3 * PS_TIMEOUT_MS;

// Runs whose child is still running; each entry is removed when its run settles.
const activeRuns = new Set();

function defaultListProcesses() {
  return execFileSync('ps', ['-A', '-o', 'pid=,ppid='], {
    encoding: 'utf8', timeout: PS_TIMEOUT_MS, stdio: ['ignore', 'pipe', 'ignore'],
  });
}

/**
 * Descendants of rootPid (breadth-first, rootPid excluded) from `ps -A -o pid=,ppid=` output.
 * A process-table read that throws yields an empty list.
 */
export function listDescendantPids(rootPid, { listProcesses = defaultListProcesses } = {}) {
  let table;
  try {
    table = String(listProcesses() ?? '');
  } catch {
    return [];
  }
  const byParent = new Map();
  for (const line of table.split('\n')) {
    const m = line.trim().match(/^(\d+)\s+(\d+)$/);
    if (!m) continue;
    const pid = Number(m[1]);
    const ppid = Number(m[2]);
    if (!byParent.has(ppid)) byParent.set(ppid, []);
    byParent.get(ppid).push(pid);
  }
  const out = [];
  const seen = new Set([rootPid]);
  const queue = [rootPid];
  while (queue.length > 0) {
    const parent = queue.shift();
    for (const pid of byParent.get(parent) || []) {
      if (seen.has(pid)) continue;
      seen.add(pid);
      out.push(pid);
      queue.push(pid);
    }
  }
  return out;
}

/**
 * Start the termination escalation on every running runChild child, wait for each run to settle
 * (bounded by TREE_TERMINATION_MAX_MS), and return the pids of the claude children whose first
 * signal was delivered by this call. Returns an empty list when no child is running.
 */
export async function terminateActiveChildren() {
  const runs = [...activeRuns];
  if (runs.length === 0) return [];
  const signalled = [];
  for (const run of runs) {
    // terminate() reports true only when this call delivered the first signal; a run whose
    // timeout or abort interruption was already in progress is waited for but not reported.
    if (run.terminate() && Number.isInteger(run.pid)) signalled.push(run.pid);
  }
  let bound = null;
  await Promise.race([
    Promise.all(runs.map((r) => r.done)),
    new Promise((r) => {
      bound = setTimeout(r, TREE_TERMINATION_MAX_MS);
      bound.unref?.();
    }),
  ]);
  if (bound) clearTimeout(bound);
  return signalled;
}

// Bounded stderr tail carried on each runChild progress observation.
export const PROGRESS_STDERR_TAIL_CHARS = 2_000;

/**
 * Fixed, secret-free stderrTail reported when the rolling cut left nothing safe to show. The failure
 * records carry no stderrBytes, so '' there would read as "the child wrote no stderr"; this marker
 * says content was withheld instead (backlog.fix.claude-cli-stderr-tail-secret-fragment, R9).
 */
export const STDERR_TAIL_WITHHELD_MARKER = '[stderr tail withheld after a rolling cut]';

/**
 * The stderr tail handed to progress consumers (backlog.fix.claude-cli-stderr-tail-secret-fragment).
 * Consumers scrub secrets from this text, and a secret cut by the rolling slice can lose the prefix
 * the scrub patterns key on. So once the rolling tail has been cut, everything up to and including
 * its first newline is dropped, and when nothing is left the result is STDERR_TAIL_WITHHELD_MARKER.
 * An uncut tail is returned unchanged.
 */
export function lineSafeStderrTail(tail, cut) {
  const text = String(tail ?? '');
  if (!cut) return text;
  const nl = text.indexOf('\n');
  const rest = nl === -1 ? '' : text.slice(nl + 1);
  return rest === '' ? STDERR_TAIL_WITHHELD_MARKER : rest;
}

/**
 * Spawn the child; resolves (never rejects) to { stdout, stderr, timedOut, aborted, exitCode, signal,
 * spawnError, signalsSent, exitObserved }. An optional AbortSignal interrupts the child the same way
 * the timeout does and sets aborted; an already-aborted signal resolves without spawning. Callers
 * that pass no signal (the research executor) see the previous behaviour plus aborted:false.
 * Interruption: SIGINT, SIGTERM after killGraceMs, SIGKILL after forceKillMs, sent to the child and
 * its descendants pid by pid (see the process-tree note above); if no close follows SIGKILL within
 * forceKillMs the run settles anyway. signalsSent lists each signal whose delivery to the claude
 * child did not throw; exitObserved is true once the child's 'exit' or 'close' was seen.
 * Settlement: 'close' settles as before. On 'exit' a stdio grace timer (stdioGraceMs, default
 * STDIO_DRAIN_GRACE_MS) starts; if 'close' does not follow within it, the stdout and stderr streams
 * are destroyed and the call settles with the exit code and signal from 'exit' plus
 * stdioHeldAfterExit: { stdoutEnded, stderrEnded, graceMs }. That field is present only then.
 * Every settlement clears the pending signal timers and removes the run from the active set.
 * Uses only portable child_process and stream events (exit, close, end, destroy).
 * Progress (backlog.fix.planner-llm-call-progress-and-timeout-evidence.heartbeat-and-timeout-state):
 * an optional onProgress(observation) is called after each stdout/stderr chunk and once more at
 * settle (timeout and abort included) with settled: true. An observation is { stdoutBytes,
 * stderrBytes, lastOutputAt, lastEventType, stderrTail }; lastEventType is the type of the last
 * complete stream-json line. Nothing is reported when no child was spawned (already-aborted signal
 * or a throwing spawn). A throwing onProgress is ignored. The resolved result gains no progress field.
 *
 * closeObserved (backlog.feat.routekit-doctor-claude-cli-plan-path): true only when the 'close'
 * listener settled the run; false when the stdio grace, the forced settle or a spawn error did.
 * Unlike exitObserved, it is never inferred from an 'exit' event.
 */
export function runChild({
  spawnImpl = spawn, binary, args, cwd, env, input, timeoutMs, signal = null,
  killGraceMs = KILL_GRACE_MS, forceKillMs = FORCE_KILL_MS, setTimer = setTimeout, clearTimer = clearTimeout,
  stdioGraceMs = STDIO_DRAIN_GRACE_MS, killImpl = process.kill.bind(process),
  listProcesses = defaultListProcesses, platform = process.platform,
  onProgress = null, now = Date.now,
}) {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let lastOutputAt = null;
    let lastEventType = null;
    let pendingLine = '';
    let spawned = false;
    // Rolling tail of the latest stderr, kept apart from the capped stderr buffer so it keeps
    // moving after that buffer is full. stderrTailCut records that the rolling slice has dropped
    // leading characters; the observation then carries the line-safe form (lineSafeStderrTail).
    let stderrTail = '';
    let stderrTailCut = false;
    const observation = () => ({
      stdoutBytes, stderrBytes, lastOutputAt, lastEventType,
      stderrTail: lineSafeStderrTail(stderrTail, stderrTailCut),
    });
    const report = (extra) => {
      if (typeof onProgress !== 'function' || !spawned) return;
      try { onProgress({ ...observation(), ...extra }); } catch { /* progress is best-effort */ }
    };
    const chunkBytes = (d) => (typeof d === 'string' ? Buffer.byteLength(d) : (Number(d?.length) || 0));
    const noteStdoutLines = (d) => {
      const lines = (pendingLine + String(d)).split('\n');
      pendingLine = lines.pop() ?? '';
      if (pendingLine.length > 64 * 1024) pendingLine = '';
      for (const line of lines) {
        const t = line.trim();
        if (!t) continue;
        try {
          const ev = JSON.parse(t);
          if (ev && typeof ev.type === 'string') lastEventType = ev.type;
        } catch { /* not a stream-json line */ }
      }
    };
    let timedOut = false;
    let aborted = false;
    let onAbort = null;
    let settled = false;
    let timer = null;
    let killTimer = null;
    let forceTimer = null;
    let settleTimer = null;
    let graceTimer = null;
    let stdoutEnded = false;
    let stderrEnded = false;
    let exitObserved = false;
    let closeObserved = false;
    let interrupting = false;
    const signalsSent = [];
    const knownDescendants = new Set();
    let run = null;
    let resolveDone = () => {};
    let sweepDescendants = () => {};
    const finish = (extra) => {
      if (settled) return;
      settled = true;
      // A run that settles after an interruption (for instance the claude child exited on SIGINT
      // and close or the stdio grace followed) clears its SIGTERM/SIGKILL timers below, so any
      // descendant that ignored SIGINT would never be escalated; once reparented, later walks
      // cannot find it either. Sweep every descendant seen during the interruption with SIGKILL.
      if (interrupting) sweepDescendants();
      if (timer) clearTimer(timer);
      if (killTimer) clearTimer(killTimer);
      if (forceTimer) clearTimer(forceTimer);
      if (settleTimer) clearTimer(settleTimer);
      if (graceTimer) clearTimer(graceTimer);
      if (onAbort) signal.removeEventListener('abort', onAbort);
      if (run) activeRuns.delete(run);
      report({ settled: true });
      resolve({
        stdout, stderr, timedOut, aborted, exitCode: null, signal: null, spawnError: null,
        signalsSent: [...signalsSent], exitObserved, closeObserved, ...extra,
      });
      resolveDone();
    };
    if (signal?.aborted) {
      aborted = true;
      finish({});
      return;
    }
    let child;
    try {
      child = spawnImpl(binary, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (err) {
      finish({ spawnError: err });
      return;
    }
    spawned = true;
    const pid = child?.pid;
    const byPid = platform !== 'win32' && Number.isInteger(pid) && pid > 0;
    // One escalation step: the claude child first, then every descendant seen at this or an
    // earlier step. Only the claude child's delivery decides whether the signal is recorded.
    const sendSignal = (sig) => {
      if (settled) return;
      if (!byPid) {
        try {
          child.kill(sig);
          signalsSent.push(sig);
        } catch { /* already gone */ }
        return;
      }
      for (const d of listDescendantPids(pid, { listProcesses })) {
        if (Number.isInteger(d) && d > 0 && d !== pid) knownDescendants.add(d);
      }
      try {
        killImpl(pid, sig);
        signalsSent.push(sig);
      } catch { /* already gone */ }
      for (const d of knownDescendants) {
        try { killImpl(d, sig); } catch { /* descendant already gone */ }
      }
    };
    sweepDescendants = () => {
      if (!byPid) return;
      for (const d of knownDescendants) {
        try { killImpl(d, 'SIGKILL'); } catch { /* descendant already gone */ }
      }
    };
    // Returns true only when this call started the escalation and its SIGINT reached the child.
    const interrupt = () => {
      if (settled || interrupting) return false;
      interrupting = true;
      const before = signalsSent.length;
      sendSignal('SIGINT');
      const delivered = signalsSent.length > before;
      if (settled) return delivered;
      killTimer = setTimer(() => {
        if (settled) return;
        sendSignal('SIGTERM');
        if (settled) return;
        forceTimer = setTimer(() => {
          if (settled) return;
          sendSignal('SIGKILL');
          if (settled) return;
          settleTimer = setTimer(() => finish({}), forceKillMs);
        }, forceKillMs);
      }, killGraceMs);
      return delivered;
    };
    run = {
      pid: Number.isInteger(pid) ? pid : undefined,
      signalsSent,
      terminate: interrupt,
      done: new Promise((r) => { resolveDone = r; }),
    };
    activeRuns.add(run);
    child.stdout?.on('data', (d) => {
      if (stdout.length < MAX_STDOUT_CHARS) stdout += d;
      stdoutBytes += chunkBytes(d);
      lastOutputAt = now();
      noteStdoutLines(d);
      report({});
    });
    child.stderr?.on('data', (d) => {
      if (stderr.length < MAX_STDERR_CHARS) stderr += d;
      const grownTail = stderrTail + d;
      if (grownTail.length > PROGRESS_STDERR_TAIL_CHARS) stderrTailCut = true;
      stderrTail = grownTail.slice(-PROGRESS_STDERR_TAIL_CHARS);
      stderrBytes += chunkBytes(d);
      lastOutputAt = now();
      report({});
    });
    child.stdout?.on('end', () => { stdoutEnded = true; });
    child.stderr?.on('end', () => { stderrEnded = true; });
    child.on('error', (err) => finish({ spawnError: err }));
    child.on('close', (code, exitSignal) => {
      exitObserved = true;
      if (!settled) closeObserved = true;
      finish({ exitCode: code, signal: exitSignal });
    });
    child.on('exit', (code, exitSignal) => {
      exitObserved = true;
      if (settled || graceTimer) return;
      graceTimer = setTimer(() => {
        if (settled) return;
        const held = { stdoutEnded, stderrEnded, graceMs: stdioGraceMs };
        try { child.stdout?.destroy?.(); } catch { /* best-effort */ }
        try { child.stderr?.destroy?.(); } catch { /* best-effort */ }
        finish({ exitCode: code, signal: exitSignal, stdioHeldAfterExit: held });
      }, stdioGraceMs);
    });
    if (signal) {
      onAbort = () => { aborted = true; interrupt(); };
      signal.addEventListener('abort', onAbort, { once: true });
    }
    timer = setTimer(() => {
      timedOut = true;
      interrupt();
    }, timeoutMs);
    try {
      child.stdin?.end(input || '');
    } catch { /* child closed stdin */ }
  });
}
