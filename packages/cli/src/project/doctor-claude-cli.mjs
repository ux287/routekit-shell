// `routekit doctor claude-cli`: run the plan worker's exact claude -p path with a tiny
// prompt and report what happened (backlog.feat.routekit-doctor-claude-cli-plan-path).
//
// The command spawns the real packages/mcp-rks/bin/plan-worker.mjs with the command, args and
// options buildPlanWorkerSpawn returns (what rks_plan uses), in probe mode: the worker resolves the
// planner's backend and, when it is the claude-cli one-shot, makes one planner one-shot call with a
// tiny prompt and writes a result JSON. Unlike rks_plan, this command waits for the worker, bounded
// by timeoutMs + graceMs, and terminates it past that bound. Portable: no Linux-only API.
import fs from "fs";
import path from "path";
import { spawn } from "child_process";
import { buildPlanWorkerSpawn } from "../../../mcp-rks/src/server/plan-worker-spawn.mjs";
import { redactStringSecretsOnly } from "../../../telemetry/src/redact.mjs";
import { loadProjects } from "./index.js";

export const DEFAULT_PROBE_TIMEOUT_MS = 120_000;
export const DEFAULT_WORKER_GRACE_MS = 30_000;
// After SIGTERM the worker ends its claude process tree (bounded by the transport's
// TREE_TERMINATION_MAX_MS, 17 000 ms by default) before exiting; SIGKILL follows past this wait.
export const DEFAULT_TERMINATE_WAIT_MS = 20_000;
export const STDERR_TAIL_CHARS = 2_000;
export const SPAWN_MODES = Object.freeze(["default", "detached", "attached"]);
export const NOT_CLAUDE_CLI_LINE = "the planner does not use claude-cli on this project";

/** Scrub secret literals, then keep the last STDERR_TAIL_CHARS characters. */
export function scrubStderrTail(text) {
  const scrubbed = String(redactStringSecretsOnly(String(text ?? "")) ?? "");
  return scrubbed.slice(-STDERR_TAIL_CHARS);
}

/**
 * Resolve the project to probe: by registered id when given, else the registered project whose root
 * contains cwd (the deepest such root). Returns { projectId, projectRoot } or { error }.
 */
export function resolveDoctorProject({ shellRoot, projectId = null, cwd = process.cwd(), load = loadProjects } = {}) {
  let records = [];
  try { records = load(shellRoot) || []; } catch { records = []; }
  if (projectId) {
    const rec = records.find((r) => r?.id === projectId);
    if (!rec?.root) return { error: `project '${projectId}' is not registered with this shell` };
    return { projectId: rec.id, projectRoot: path.resolve(rec.root) };
  }
  const here = path.resolve(cwd);
  let best = null;
  for (const rec of records) {
    if (!rec?.root) continue;
    const root = path.resolve(rec.root);
    const rel = path.relative(root, here);
    const inside = rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
    if (inside && (!best || root.length > best.projectRoot.length)) best = { projectId: rec.id, projectRoot: root };
  }
  return best || { error: `no registered project contains ${here}; pass --project <id>` };
}

function waitForExit(child, ms) {
  return new Promise((resolve) => {
    let done = false;
    let timer = null;
    const finish = (value) => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      resolve(value);
    };
    if (child.exitCode != null || child.signalCode != null) {
      finish({ exited: true, exitCode: child.exitCode ?? null, signal: child.signalCode ?? null });
      return;
    }
    child.once("exit", (code, signal) => finish({ exited: true, exitCode: code ?? null, signal: signal ?? null }));
    child.once("error", (err) => finish({ exited: true, exitCode: null, signal: null, error: String(err?.message || err) }));
    timer = setTimeout(() => finish({ exited: false }), ms);
  });
}

function readJsonOrNull(file) {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return null; }
}

function rmQuiet(file) {
  try { fs.rmSync(file, { force: true }); } catch { /* best-effort */ }
}

function computeExitCode(result) {
  if (!result) return 1;
  if (result.plannerBackend !== "claude-cli") return 2;
  const child = result.child;
  const text = result.oneShot?.text;
  const ok = child && child.exitCode === 0 && child.stdioClosed === true
    && typeof text === "string" && text.trim().length > 0
    && !result.oneShot?.refusal && !result.oneShot?.fallbackReason && !result.oneShot?.error;
  return ok ? 0 : 1;
}

function formatReport(report) {
  const lines = [];
  const w = report.worker;
  lines.push(`routekit doctor claude-cli — exit=${report.exitCode}`);
  lines.push(`  project: ${report.projectId ?? "?"} (${report.projectRoot})`);
  lines.push(`  spawn: mode=${report.spawn.mode} detached=${report.spawn.detached} worker pid=${w.pid ?? "none"}`);
  if (report.plannerBackend !== "claude-cli" && report.result) {
    const reason = report.plannerBackendReason ? ` (${report.plannerBackendReason})` : "";
    lines.push(`  planner backend: ${report.plannerBackend ?? "none"} — ${NOT_CLAUDE_CLI_LINE}${reason}`);
  } else {
    lines.push(`  planner backend: ${report.plannerBackend ?? "unknown"}`);
  }
  if (report.probe) lines.push(`  claude probe: version=${report.probe.version ?? "?"} authMethod=${report.probe.authMethod ?? "?"} ready=${report.probe.ready}`);
  const c = report.child;
  if (c) {
    lines.push(`  claude child: exitCode=${c.exitCode} signal=${c.signal} timedOut=${c.timedOut} stdioClosed=${c.stdioClosed} elapsedMs=${c.elapsedMs}${c.spawnError ? ` spawnError=${c.spawnError}` : ""}`);
    lines.push(`  claude child: binary=${c.binary} cwd=${c.cwd} stdinBytes=${c.stdinBytes} strippedEnvKeys=${(c.strippedEnvKeys || []).join(",") || "none"}`);
    if (c.stderrTail) lines.push(`  claude stderr tail:\n${c.stderrTail.split("\n").map((l) => `    ${l}`).join("\n")}`);
  } else if (report.plannerBackend === "claude-cli") {
    lines.push("  claude child: not spawned");
  }
  const o = report.oneShot;
  if (o) {
    if (o.text) lines.push(`  one-shot text: ${JSON.stringify(o.text.slice(0, 200))}`);
    if (o.refusal) lines.push(`  one-shot refusal: ${o.refusal.cause ?? o.refusal.reason}${o.refusal.message ? ` — ${o.refusal.message}` : ""}`);
    if (o.fallbackReason) lines.push(`  one-shot fell back to the API: ${o.fallbackReason}`);
    if (o.error) lines.push(`  one-shot error: ${o.error}`);
  }
  lines.push(`  worker: exitCode=${w.exitCode} signal=${w.signal} elapsedMs=${w.elapsedMs} terminated=${w.terminated}${w.spawnError ? ` spawnError=${w.spawnError}` : ""}`);
  if (!report.result) lines.push("  worker wrote no probe result (see the worker log)");
  lines.push(`  worker log: ${w.logPath}`);
  return lines.join("\n") + "\n";
}

export async function runDoctorClaudeCli({
  shellRoot, projectRoot, projectId = null,
  timeoutMs = DEFAULT_PROBE_TIMEOUT_MS, graceMs = DEFAULT_WORKER_GRACE_MS,
  terminateWaitMs = DEFAULT_TERMINATE_WAIT_MS,
  spawnMode = "default", spawnImpl = spawn, json = false,
  stdout = (s) => process.stdout.write(s),
} = {}) {
  if (!SPAWN_MODES.includes(spawnMode)) throw new Error(`--spawn-mode must be one of ${SPAWN_MODES.join(", ")}`);
  const workerScript = path.join(shellRoot, "packages", "mcp-rks", "bin", "plan-worker.mjs");
  const rksDir = path.join(projectRoot, ".rks");
  const logDir = path.join(rksDir, "plan-logs");
  fs.mkdirSync(logDir, { recursive: true });
  const stamp = `${Date.now()}-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
  const resultPath = path.join(rksDir, `doctor-claude-cli-${stamp}.json`);
  const paramsFile = path.join(rksDir, `doctor-claude-cli-params-${stamp}.json`);
  const logPath = path.join(logDir, `doctor-claude-cli-${stamp}.log`);

  let logFd = null;
  try { logFd = fs.openSync(logPath, "a"); } catch { logFd = null; }
  const built = buildPlanWorkerSpawn({ workerScript, paramsFile, projectRoot, logFd });
  const detached = spawnMode === "detached" ? true : spawnMode === "attached" ? false : built.options.detached;
  const options = { ...built.options, detached };
  fs.writeFileSync(paramsFile, JSON.stringify({
    probe: "claude-cli",
    input: { projectId },
    _resultPath: resultPath,
    spawnMode: { platform: process.platform, detached, requested: spawnMode },
    timeoutMs,
  }));

  const worker = { pid: null, exitCode: null, signal: null, elapsedMs: null, terminated: false, logPath, spawnError: null };
  const startedAt = Date.now();
  let child = null;
  try {
    child = spawnImpl(built.command, built.args, options);
    worker.pid = Number.isInteger(child?.pid) ? child.pid : null;
  } catch (err) {
    worker.spawnError = String(err?.message || err);
  }
  if (logFd != null) {
    try { fs.closeSync(logFd); } catch { /* best-effort */ }
  }

  if (child) {
    let outcome = await waitForExit(child, timeoutMs + graceMs);
    if (!outcome.exited) {
      worker.terminated = true;
      try { child.kill("SIGTERM"); } catch { /* already gone */ }
      outcome = await waitForExit(child, terminateWaitMs);
      if (!outcome.exited) {
        try { child.kill("SIGKILL"); } catch { /* already gone */ }
        outcome = await waitForExit(child, 5_000);
      }
    }
    worker.exitCode = outcome.exitCode ?? null;
    worker.signal = outcome.signal ?? null;
    if (outcome.error) worker.spawnError = outcome.error;
  }
  worker.elapsedMs = Date.now() - startedAt;

  const result = readJsonOrNull(resultPath);
  rmQuiet(resultPath);
  rmQuiet(paramsFile);

  const childObs = result?.child
    ? { ...result.child, stderrTail: scrubStderrTail(result.child.stderrTail) }
    : null;
  const report = {
    projectId,
    projectRoot,
    spawn: { mode: spawnMode, detached },
    plannerBackend: result ? (result.plannerBackend ?? null) : null,
    plannerBackendReason: result?.plannerBackendReason ?? null,
    probe: {
      version: result?.probe?.version ?? null,
      authMethod: result?.probe?.authMethod ?? null,
      ready: result?.probe?.ready ?? null,
      ...(result?.probe?.reason ? { reason: result.probe.reason } : {}),
    },
    child: childObs,
    oneShot: {
      text: result?.oneShot?.text ?? null,
      refusal: result?.oneShot?.refusal ?? null,
      fallbackReason: result?.oneShot?.fallbackReason ?? null,
      error: result?.oneShot?.error ?? null,
    },
    worker,
    result: result ? "written" : null,
    exitCode: 1,
  };
  report.exitCode = computeExitCode(result ? { ...result, child: childObs } : null);
  if (report.oneShot.refusal?.message) report.oneShot.refusal.message = String(redactStringSecretsOnly(report.oneShot.refusal.message));
  if (report.oneShot.error) report.oneShot.error = String(redactStringSecretsOnly(report.oneShot.error));

  stdout(json ? `${JSON.stringify(report)}\n` : formatReport(report));
  return { exitCode: report.exitCode, report };
}
