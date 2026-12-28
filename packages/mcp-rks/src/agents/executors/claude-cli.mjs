/**
 * claude -p executor for rks agents (backlog.feat.agent-backend-selection-research; filed
 * originally as backlog.feat.claude-cli-executor, absorbed 2026-10-17)
 *
 * Runs ONE whole agent invocation as a `claude -p` child billed to the user's Claude
 * subscription, as a drop-in for runner.mjs _executeAgent (same result shape). rks keeps control:
 *  - prompt: config.systemText (built by runner.mjs with its own self-escalation rule) replaces
 *    Claude Code's default system prompt via --system-prompt-file;
 *  - model: --model <resolved id>; no --fallback-model (rks owns escalation);
 *  - tools: --tools "" + --strict-mcp-config with ONLY the rks-agent-tools server;
 *  - output: --json-schema from the Zod source, then rks's own finalizeResult validation;
 *  - cost record: modelUsage -> { in, out, cacheRead, cacheCreate } on the terminal event, tagged
 *    backend:'claude-cli', billing:'subscription'.
 * Refuses unless the caller passes a ready claude.ai probe result (llm/claude-cli/probe.mjs),
 * and spawns with that probe's stripped environment, so the child can never bill the API.
 * Degradations the run survives (unparseable stream lines, a dropped --json-schema) are reported
 * on the terminal event and on result.backendMeta, never swallowed (evidence-bound reporting R9).
 */
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawn } from 'child_process';
import { fileURLToPath } from 'url';
import { ensureTelemetryStorage } from '@routekit/telemetry';
import { finalizeResult } from '../runner.mjs';
import { zodToJsonSchema } from '../zod-to-json-schema.mjs';
import { buildSubscriptionEnv, SUBSCRIPTION_AUTH_METHODS } from '../../llm/claude-cli/probe.mjs';
import { AGENT_TOOLS_SERVER_NAME, READ_ONLY_TOOLS } from '../agent-tools-mcp-server.mjs';
import {
  runChild, parseStreamJson, mapUsage, summarizeRateLimit, isRateLimited,
  KILL_GRACE_MS, AUTH_RETRY_ERRORS, OVERLOAD_RETRY_ERRORS,
} from '../../llm/claude-cli/transport.mjs';

// Moved to llm/claude-cli/transport.mjs (shared with the one-shot backend); re-exported unchanged so
// existing importers (claude-cli-executor.test.mjs, claude-cli-rate-limit-event.test.mjs) keep resolving.
export { runChild, parseStreamJson, mapUsage, summarizeRateLimit, isRateLimited, KILL_GRACE_MS };

export const DEFAULT_CLI_TIMEOUT_MS = 180_000;
export const CLI_BACKEND = 'claude-cli';
const AGENT_TOOLS_SERVER_PATH = fileURLToPath(new URL('../agent-tools-mcp-server.mjs', import.meta.url));
const KNOWN_OUTCOMES = new Set(['healthy', 'thin_results', 'no_results', 'retrieval_failed']);

/** Billing label derived from an observed probe result; null unless the probe saw subscription auth. */
export function billingForProbe(probe) {
  return probe && probe.ready === true && SUBSCRIPTION_AUTH_METHODS.includes(probe.authMethod) ? 'subscription' : null;
}

/** Fixed, byte-stable notice appended to the system prompt (D3: read-only tool set). */
export function buildToolsNotice(agent) {
  const names = (READ_ONLY_TOOLS[agent] || []).map((n) => `mcp__${AGENT_TOOLS_SERVER_NAME}__${n}`);
  return `\n\nTOOLS IN THIS SESSION: only ${names.join(', ')} are available. They are the tools named above, under the mcp__${AGENT_TOOLS_SERVER_NAME}__ prefix. Note-writing tools are not available in this session.`;
}

/**
 * stdio MCP config for the rks-agent-tools server. --backend and --billing are the launcher flags
 * backlog.feat.agent-tools-mcp-server reads to tag its tool_call events; each is emitted only when
 * a value is supplied, so the server omits the tag rather than asserting one it did not observe.
 */
export function buildMcpConfig({
  agent, projectId, projectRoot, telemetryId, model, outcomesFile, budgetFile, backend, billing, namedPaths,
  nodePath = process.execPath, serverPath = AGENT_TOOLS_SERVER_PATH,
}) {
  const args = [
    serverPath,
    '--agent', agent,
    '--project', projectId,
    '--root', projectRoot,
    '--telemetry-id', telemetryId,
    '--model', model,
    '--outcomes-file', outcomesFile,
  ];
  if (budgetFile) args.push('--budget-file', budgetFile);
  if (backend) args.push('--backend', backend);
  if (billing) args.push('--billing', billing);
  // The parent's existing named-path set (backlog.fix.research-agent-named-path-read), only when
  // non-empty, so the server args are exactly those built before when nothing is named.
  if (Array.isArray(namedPaths) && namedPaths.length > 0) args.push('--named-paths', JSON.stringify(namedPaths));
  return {
    mcpServers: {
      [AGENT_TOOLS_SERVER_NAME]: {
        type: 'stdio',
        command: nodePath,
        args,
        env: { RKS_AGENT_TOOLS_SERVER: '1' },
      },
    },
  };
}

export function buildClaudeArgs({ model, maxTurns, systemPromptFile, mcpConfigFile, jsonSchema, sessionId }) {
  const args = [
    '-p',
    '--output-format', 'stream-json',
    '--verbose',
    '--model', model,
    '--max-turns', String(maxTurns),
    '--system-prompt-file', systemPromptFile,
    '--tools', '',
    '--strict-mcp-config',
    '--mcp-config', mcpConfigFile,
    '--allowedTools', `mcp__${AGENT_TOOLS_SERVER_NAME}`,
    '--permission-mode', 'dontAsk',
    '--permission-prompts', 'none',
    '--disable-slash-commands',
    '--no-session-persistence',
    '--session-id', sessionId,
  ];
  if (jsonSchema) args.push('--json-schema', JSON.stringify(jsonSchema));
  return args;
}

/** null = the run succeeded at the transport level. capability:true = no API fallback. */
export function classifyCliFailure({ spawnError, timedOut, exitCode, stream, maxTurns, timeoutMs }) {
  if (spawnError) return { reason: 'spawn_failed', error: `claude-cli spawn failed: ${spawnError.message || spawnError}` };
  if (timedOut) return { reason: 'timeout', error: `Agent timed out after ${timeoutMs}ms` };
  const servers = Array.isArray(stream?.init?.mcp_servers) ? stream.init.mcp_servers : null;
  if (servers) {
    const ours = servers.find((s) => s?.name === AGENT_TOOLS_SERVER_NAME);
    if (!ours || ours.status !== 'connected') {
      return { reason: 'tools_unavailable', error: `claude-cli: ${AGENT_TOOLS_SERVER_NAME} MCP server not connected (${ours ? ours.status : 'absent'})` };
    }
    const others = servers.filter((s) => s?.name !== AGENT_TOOLS_SERVER_NAME).map((s) => s?.name);
    if (others.length > 0) {
      return { reason: 'unexpected_mcp_servers', error: `claude-cli: unexpected MCP servers loaded: ${others.join(', ')}` };
    }
  }
  const result = stream?.result;
  if (result && result.subtype === 'error_max_turns') {
    return { reason: 'max_turns', capability: true, error: `Agent exceeded max turns (${maxTurns})` };
  }
  if (!result || result.is_error === true || exitCode !== 0) {
    const detail = String(result?.result ?? '').slice(0, 300);
    const retryErrors = (stream?.retries || []).map((r) => r?.error).filter(Boolean);
    const limitedInfo = isRateLimited(stream?.rateLimit) ? stream.rateLimit : null;
    if (limitedInfo || retryErrors.includes('rate_limit') || /usage limit|rate limit|limit reached/i.test(detail)) {
      const resetsAt = limitedInfo && Number.isFinite(limitedInfo.resetsAt) ? limitedInfo.resetsAt : null;
      return { reason: 'rate_limit', error: `claude-cli rate_limit: ${detail || 'rate limited'}`, ...(resetsAt !== null ? { resetsAt } : {}) };
    }
    if (retryErrors.some((e) => AUTH_RETRY_ERRORS.has(e))) return { reason: 'auth', error: `claude-cli authentication failed: ${detail}` };
    if (retryErrors.some((e) => OVERLOAD_RETRY_ERRORS.has(e))) return { reason: 'overloaded', error: `claude-cli overloaded: ${detail}` };
    // A model the account cannot use surfaces either as an api_retry model_not_found or only on the
    // result event (top-level error model_not_found, or api_error_status 404).
    if (retryErrors.includes('model_not_found') || result?.error === 'model_not_found' || result?.api_error_status === 404) {
      const modelDetail = detail || (result?.error ? String(result.error).slice(0, 300) : '');
      return { reason: 'model_unavailable', error: `claude-cli model unavailable: ${modelDetail}` };
    }
    return { reason: 'cli_error', error: `claude-cli exited ${exitCode}${detail ? `: ${detail}` : ''}` };
  }
  return null;
}

export function readOutcomes(file) {
  let text = '';
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return [];
  }
  const out = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      const outcome = JSON.parse(line)?.outcome;
      if (KNOWN_OUTCOMES.has(outcome)) out.push(outcome);
    } catch { /* skip malformed line */ }
  }
  return out;
}

/**
 * Tool-budget counter state written by the rks-agent-tools process
 * (backlog.fix.research-agent-budget-observed-not-asserted). null when the file is missing,
 * unreadable or not a JSON object: the caller then reports the budget as not observed.
 */
export function readBudgetState(file) {
  try {
    const state = JSON.parse(fs.readFileSync(file, 'utf8'));
    return state !== null && typeof state === 'object' && !Array.isArray(state) ? state : null;
  } catch {
    return null;
  }
}

export async function runClaudeCliAgent(config, deps = {}) {
  const {
    name, userMessage, inputSchema, outputSchema, rawInput, shortCircuit,
    model, maxTurns = 10, projectId, problemId, projectRoot, prompt, systemText,
    _outputSchemaZod, _retrieval, _budget, _namedPaths, _testCollector,
  } = config;
  const probe = deps.probeResult;
  const billing = billingForProbe(probe);
  if (!billing) {
    return {
      ok: false,
      error: 'claude-cli refused: subscription auth not verified',
      backendFailure: { reason: 'unavailable' },
    };
  }

  const parentEnv = deps.env || process.env;
  const binary = deps.binary || parentEnv.RKS_CLAUDE_BIN || 'claude';
  const timeoutMs = deps.timeoutMs || DEFAULT_CLI_TIMEOUT_MS;
  const telemetryId = crypto.randomUUID();
  const startTime = Date.now();

  let collector = _testCollector || deps.collector;
  if (!collector) {
    try {
      collector = projectRoot ? ensureTelemetryStorage(projectRoot) : { emit: () => {} };
    } catch {
      collector = { emit: () => {} };
    }
  }
  const flush = async () => { try { await collector.flush?.(); } catch { /* best-effort */ } };
  const baseTags = {
    telemetryId,
    model,
    backend: CLI_BACKEND,
    billing,
    claudeVersion: probe.version,
    authMethod: probe.authMethod,
    ...(typeof problemId === 'string' && problemId ? { problemId } : {}),
  };
  let runMeta = {};
  const emitTelemetry = (event, data) => {
    try { collector.emit(`agent.${name}.${event}`, projectId, { ...baseTags, ...runMeta, ...data }); } catch { /* best-effort */ }
  };

  emitTelemetry('started', { maxTurns, inputSummary: (userMessage || '').slice(0, 200) });

  // Input validation + short-circuit: parity with _executeAgent (runner.mjs).
  let input;
  try {
    input = inputSchema.parse(rawInput);
  } catch (err) {
    emitTelemetry('failed', { error: err.message, durationMs: Date.now() - startTime });
    await flush();
    return { ok: false, error: err.message, telemetryId };
  }
  if (typeof shortCircuit === 'function') {
    try {
      const sc = await shortCircuit(input);
      if (sc != null) {
        const validated = outputSchema ? outputSchema.parse(sc) : { ok: true, ...sc };
        emitTelemetry('complete', { turns: 0, durationMs: Date.now() - startTime, shortCircuit: true, outputSummary: JSON.stringify(sc).slice(0, 200) });
        await flush();
        return { ...validated, telemetryId };
      }
    } catch { /* fall through to the CLI run, as _executeAgent falls through to the LLM */ }
  }

  let scratch = null;
  let backendMeta = null;
  try {
    scratch = fs.mkdtempSync(path.join(deps.tmpdir || os.tmpdir(), 'rks-claude-cli-'));
    const systemPromptFile = path.join(scratch, 'system-prompt.txt');
    const mcpConfigFile = path.join(scratch, 'mcp-config.json');
    const outcomesFile = path.join(scratch, 'retrieval-outcomes.jsonl');
    // Lives in the scratch dir, so it is removed with it.
    const budgetFile = path.join(scratch, 'tool-budget.json');
    fs.writeFileSync(systemPromptFile, `${systemText ?? prompt ?? ''}${buildToolsNotice(name)}`, 'utf8');
    fs.writeFileSync(mcpConfigFile, JSON.stringify(buildMcpConfig({
      agent: name, projectId, projectRoot, telemetryId, model, outcomesFile,
      ...(_budget ? { budgetFile } : {}),
      backend: CLI_BACKEND, billing,
      ...(Array.isArray(_namedPaths) && _namedPaths.length > 0 ? { namedPaths: _namedPaths } : {}),
      ...(deps.serverPath ? { serverPath: deps.serverPath } : {}),
    })), 'utf8');

    let jsonSchema = null;
    let jsonSchemaError = null;
    const zodSource = _outputSchemaZod || (outputSchema && outputSchema._def ? outputSchema : null);
    if (zodSource) {
      try {
        jsonSchema = zodToJsonSchema(zodSource);
      } catch (err) {
        jsonSchema = null;
        jsonSchemaError = String(err?.message || err).slice(0, 200);
      }
    }
    backendMeta = { malformedLines: 0, jsonSchemaDropped: jsonSchemaError !== null };
    const args = buildClaudeArgs({ model, maxTurns, systemPromptFile, mcpConfigFile, jsonSchema, sessionId: crypto.randomUUID() });
    const { env } = buildSubscriptionEnv(parentEnv);
    const run = await runChild({ spawnImpl: deps.spawn || spawn, binary, args, cwd: scratch, env, input: userMessage, timeoutMs });

    const stream = parseStreamJson(run.stdout);
    backendMeta = {
      malformedLines: stream.malformedLines, jsonSchemaDropped: jsonSchemaError !== null,
      ...(run.stdioHeldAfterExit ? { stdioHeldAfterExit: run.stdioHeldAfterExit } : {}),
    };
    const tokens = mapUsage(stream.result);
    const hasTokens = tokens.in + tokens.out + tokens.cacheRead + tokens.cacheCreate > 0;
    const r = stream.result || {};
    runMeta = {
      ...(r.num_turns != null ? { numTurns: r.num_turns } : {}),
      ...(r.session_id ? { sessionId: r.session_id } : {}),
      ...(r.total_cost_usd != null ? { costUsdEstimate: r.total_cost_usd } : {}),
      ...(r.duration_api_ms != null ? { durationApiMs: r.duration_api_ms } : {}),
      ...(stream.retries.length > 0 ? { apiRetries: stream.retries.length } : {}),
      // R9: degradations the run survived are volunteered on the terminal event.
      ...(stream.malformedLines > 0 ? { malformedLines: stream.malformedLines } : {}),
      ...(jsonSchemaError !== null ? { jsonSchemaDropped: true, jsonSchemaError } : {}),
      ...(summarizeRateLimit(stream.rateLimit) ? { rateLimit: summarizeRateLimit(stream.rateLimit) } : {}),
    };

    const failure = classifyCliFailure({ spawnError: run.spawnError, timedOut: run.timedOut, exitCode: run.exitCode, stream, maxTurns, timeoutMs });
    if (failure) {
      emitTelemetry('failed', { error: failure.reason, durationMs: Date.now() - startTime, ...(hasTokens ? { tokens } : {}) });
      await flush();
      return {
        ok: false,
        error: failure.error,
        telemetryId,
        backendMeta,
        ...(failure.capability ? {} : { backendFailure: { reason: failure.reason, ...(failure.resetsAt != null ? { resetsAt: failure.resetsAt } : {}) } }),
      };
    }

    // Replay the tools server's rag_query outcomes BEFORE the parse that consumes the record.
    if (_retrieval && typeof _retrieval.record === 'function') {
      for (const outcome of readOutcomes(outcomesFile)) _retrieval.record(outcome);
    }
    // Replay the tools process's budget counters BEFORE the parse that stamps them. A missing or
    // unreadable state file means the budget was not observed: it is reported as
    // { observed: false, exhausted: [] }, never as zero counts. The same replay restores the tools
    // process's named reads (read_file paths entries with named: true), from which namedPaths[].read
    // is stamped; an unobserved state stamps read: null on every named path, never false
    // (backlog.fix.research-agent-named-path-read).
    if (_budget && typeof _budget.replay === 'function') {
      const state = readBudgetState(budgetFile);
      if (!state || !_budget.replay(state)) _budget.markUnobserved?.();
    }
    const so = r.structured_output;
    const rawText = so !== undefined && so !== null ? JSON.stringify(so) : String(r.result ?? '').trim();
    const finalized = finalizeResult({
      name, rawText, outputSchema, telemetryId, emitTelemetry, startTime, turns: r.num_turns ?? 0, tokens,
    });
    await flush();
    return { ...finalized, backendMeta };
  } catch (err) {
    const message = err?.message || String(err);
    emitTelemetry('failed', { error: message, durationMs: Date.now() - startTime });
    await flush();
    return {
      ok: false,
      error: `claude-cli executor error: ${message}`,
      telemetryId,
      ...(backendMeta ? { backendMeta } : {}),
      backendFailure: { reason: 'executor_error' },
    };
  } finally {
    if (scratch && !deps.keepScratch) {
      try { fs.rmSync(scratch, { recursive: true, force: true }); } catch { /* best-effort */ }
    }
  }
}
