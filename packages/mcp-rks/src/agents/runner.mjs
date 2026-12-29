/**
 * Agent Runner
 *
 * General-purpose agent execution engine that runs inside the MCP server.
 * Agents call tools as local functions (no hooks, no MCP round-trip).
 *
 * Architecture: AD #2 (MCP tool wrapping agent logic),
 *               AD #3 (contract enforcement via Zod),
 *               AD #4 (fresh context per invocation),
 *               AD #5 (structured failure + telemetry)
 */

import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { zodToJsonSchema } from './zod-to-json-schema.mjs';
import { ensureTelemetryStorage } from '@routekit/telemetry';
import { redactValueSecretsOnly, redactStringSecretsOnly } from '@routekit/telemetry/redact';
import { assertAnthropicCredential } from '../llm/credential-preflight.mjs';
import { resolveAgentBackend } from './config.mjs';
import { DEFAULT_SONNET_MODEL } from '../shared/default-models.mjs';

// backlog.fix.hook-fallthrough-on-research-agent-outage
// Classify a research failure's error string. Returns { type, category } where type is
// 'infrastructure' (the API/network/billing is down — a genuine outage), 'capability' (the agent
// is UP but produced a bad/unparseable/over-length output — must NOT be treated as an outage), or
// 'unknown' (ambiguous — fail closed, never an outage). Capability faults are checked FIRST so a
// message like "exceeded max turns" can't be mis-caught by the timeout branch.
export function classifyAgentError(error) {
  if (typeof error !== 'string' || !error) return { type: 'unknown', category: 'unknown' };
  const e = error.toLowerCase();
  if (e.includes('not valid json') || e.includes('output validation failed') ||
      e.includes('empty response') || e.includes('exceeded max turns')) {
    return { type: 'capability', category: 'capability_fault' };
  }
  if (/\b5\d\d\b/.test(error) || e.includes('internal server error') || e.includes('bad gateway') ||
      e.includes('service unavailable') || e.includes('overloaded')) {
    return { type: 'infrastructure', category: 'server_5xx' };
  }
  if (e.includes('credit balance') || e.includes('credit-balance') || e.includes('billing') ||
      e.includes('quota') || e.includes('insufficient') || e.includes('429')) {
    return { type: 'infrastructure', category: 'billing' };
  }
  if (/\b401\b/.test(error) || /\b403\b/.test(error) || e.includes('unauthorized') ||
      e.includes('forbidden') || e.includes('authentication') || e.includes('invalid api key') ||
      e.includes('invalid x-api-key') || e.includes('permission denied')) {
    return { type: 'infrastructure', category: 'auth' };
  }
  if (e.includes('econnrefused') || e.includes('econnreset') || e.includes('enotfound') ||
      e.includes('network') || e.includes('socket hang') || e.includes('fetch failed') ||
      e.includes('connection error') || e.includes('connection refused')) {
    return { type: 'infrastructure', category: 'network' };
  }
  if (e.includes('timeout') || e.includes('timed out') || e.includes('aborterror') || e.includes('aborted')) {
    return { type: 'infrastructure', category: 'timeout' };
  }
  return { type: 'unknown', category: 'unknown' };
}

function researchOutageBreadcrumbPath(projectRoot) {
  return path.join(projectRoot, '.rks', 'telemetry', 'research-agent-outage.json');
}

/** Write the outage breadcrumb the read hooks consult. Best-effort; never breaks the agent. */
function writeResearchOutageBreadcrumb(projectRoot, category) {
  try {
    const file = researchOutageBreadcrumbPath(projectRoot);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ timestamp: new Date().toISOString(), category }), 'utf8');
  } catch { /* best-effort */ }
}

/** Clear the outage breadcrumb (recovery closes the fallthrough). Best-effort. */
function clearResearchOutageBreadcrumb(projectRoot) {
  try { fs.rmSync(researchOutageBreadcrumbPath(projectRoot), { force: true }); } catch { /* best-effort */ }
}

/**
 * Record/clear the outage breadcrumb after a research invocation. A successful result (ok:true —
 * including a legitimate not-found `{ok:true, advisory:true, answer:''}`) means the agent is up →
 * clear. An infra-classified failure → write. A capability fault or ambiguous error → leave the
 * breadcrumb untouched (no write, no clear). Only the research agent participates.
 */
export function recordResearchOutage(config, result, deps = {}) {
  const write = deps.write || writeResearchOutageBreadcrumb;
  const clear = deps.clear || clearResearchOutageBreadcrumb;
  try {
    const projectRoot = config && config.projectRoot;
    const name = config && config.name;
    const isResearch = typeof name === 'string' && name.includes('research');
    if (!projectRoot || !isResearch || !result) return;
    if (result.ok) { clear(projectRoot); return; }
    if (result.ok === false && classifyAgentError(result.error).type === 'infrastructure') {
      write(projectRoot, classifyAgentError(result.error).category);
    }
    // capability / unknown → leave breadcrumb as-is
  } catch { /* best-effort: breadcrumb must never break the agent */ }
}

const DEFAULT_MAX_TURNS = 10;
const DEFAULT_TIMEOUT_MS = 120_000;
const DEFAULT_MODEL = DEFAULT_SONNET_MODEL;
// Ceiling only — billed on tokens actually generated, not reserved. Raised 4096→8192 so a
// large-but-valid JSON output no longer truncates → invalid_json → a full fallback-model
// escalation (the escalation double-spend this ceiling was causing).
// See backlog.feat.escalation-same-model-retry.
const DEFAULT_MAX_TOKENS = 8192;

// The structured no-API-key refusal reason (SUBSCRIPTION_REFUSAL_REASON in
// ../llm/claude-cli/subscription-status.mjs), held here as a literal so this module keeps loading
// that file only through a dynamic import. A result carrying it is never re-run on the fallback
// model: a stronger model cannot supply a missing credential.
// See backlog.fix.agent-run-subscription-structured-refusal.
const SUBSCRIPTION_REFUSAL_REASON = 'subscription_unavailable';

/**
 * Subscription-state refusal for the Anthropic SDK path of _executeAgent
 * (backlog.fix.agent-run-subscription-structured-refusal). Returns the structured
 * subscription_unavailable refusal when ANTHROPIC_API_KEY is not set AND the server-side
 * subscription opt-in is on for config.projectRoot; otherwise null, and the caller falls through to
 * assertAnthropicCredential() exactly as before.
 *
 *  - Opt-in: serverOptInOn({ projectRoot, env: process.env, discountBootCopy: true }), the read
 *    resolveInitCredential's default path makes, so a boot-dotenv-copied opt-in is discounted and
 *    the project .env re-read as the hooks read it. No claude probe, no status-file write.
 *  - No projectRoot: serverOptInOn is false, so no refusal (today's credential error).
 *  - backendRefused.from is 'anthropic': the backend this call site runs, which is the one refused.
 *  - A failed dynamic import returns null: today's behaviour, never a new failure mode.
 */
async function subscriptionRefusalForApiPath(config) {
  let status;
  try {
    status = await import('../llm/claude-cli/subscription-status.mjs');
  } catch {
    return null;
  }
  if (status.hasAnthropicApiKey(process.env)) return null;
  if (!status.serverOptInOn({ projectRoot: config.projectRoot, env: process.env, discountBootCopy: true })) return null;
  return status.buildSubscriptionRefusal({
    subject: `agent ${config.name}`,
    cause: status.API_BACKEND_ONLY_CAUSE,
    from: 'anthropic',
  });
}

/**
 * Deterministic, byte-stable self-escalation instruction appended to the system prompt of every
 * fallback-enabled agent running its PRIMARY model. Tells the agent to emit a top-level
 * `"escalate": true` in its JSON ONLY when genuinely low-confidence, so runAgent can re-run it
 * once on the stronger fallback model. Must remain a single fixed string (no per-call IDs /
 * timestamps) appended at a fixed position so the ephemeral system-prompt cache prefix stays
 * valid. See backlog.feat.planner-self-escalation-signal.
 */
const SELF_ESCALATION_INSTRUCTION =
  '\n\nSELF-ESCALATION: If you are genuinely low-confidence in your output — the requirements are ambiguous or underspecified, the output is high-stakes or hard to reverse, or a more capable model would materially improve the result — add "escalate": true to your JSON output so a stronger model can take over. Otherwise omit it or set it false. Do not escalate for routine, well-specified tasks — unnecessary escalation wastes the cheaper-model savings.';

/**
 * Strip the internal `_selfEscalate` control marker from a result before it leaves runAgent, so no
 * caller ever observes it. Returns a new object without the key (or the value unchanged when it is
 * absent / not an object). See backlog.feat.planner-self-escalation-signal.
 */
const stripSelfEscalate = (r) => {
  if (r && typeof r === 'object' && '_selfEscalate' in r) {
    const { _selfEscalate, ...rest } = r;
    return rest;
  }
  return r;
};

/**
 * Run an agent with automatic model escalation on failure.
 *
 * If the agent fails and a fallbackModel is configured (different from the
 * primary model), the runner retries the entire invocation with the fallback.
 * This handles max_turns_exceeded, timeouts, and parse errors transparently —
 * the caller only sees the final result.
 *
 * @param {object} config
 * @param {string} config.name - Agent name (e.g., "product-owner")
 * @param {string} config.prompt - System prompt for the agent
 * @param {string} config.userMessage - User message to send
 * @param {Array} config.tools - Tools available to the agent
 * @param {import('zod').ZodType} config.inputSchema - Input validation schema
 * @param {import('zod').ZodType} config.outputSchema - Output validation schema
 * @param {object} config.rawInput - Raw input to validate
 * @param {string} [config.model] - Model to use
 * @param {string} [config.fallbackModel] - Model to escalate to on failure
 * @param {number} [config.maxTurns] - Max tool-use round trips
 * @param {number} [config.timeoutMs] - Overall timeout
 * @param {string} config.projectId - For telemetry
 * @param {string} [config.projectRoot] - Project root path (for telemetry storage)
 * @param {Function} [config.onMaxTurns] - Optional loop-exit hook, `(result, { maxTurns, turns })
 *   => result`, called only on a max-turns exit and before the escalation gate. Absent = today's
 *   result unchanged (backlog.fix.git-agent-max-turns-verified-final-state; git agent only).
 * @returns {Promise<object>} Validated result (never throws)
 */
/**
 * System prompt exactly as _executeAgent builds it (same self-escalation rule), for executors that
 * run outside this process. Kept beside SELF_ESCALATION_INSTRUCTION so the two cannot drift.
 * See backlog.feat.agent-backend-selection-research.
 */
function buildSystemText(config) {
  const model = config.model || DEFAULT_MODEL;
  return (config.fallbackModel && model !== config.fallbackModel && !config._isEscalation)
    ? config.prompt + SELF_ESCALATION_INSTRUCTION
    : config.prompt;
}

/**
 * Backend selection (backlog.feat.agent-backend-selection-research). Every attempt runAgent makes
 * (first run, same-model retry, failure escalation, self-escalation) goes through here, so the
 * escalation ladder is unchanged and each attempt is one executor run. Backend 'anthropic' (the
 * default) is _executeAgent exactly as before. 'claude-cli' is opt-in per agent and loads the
 * dispatcher lazily, so nothing new is imported while the flag is off. An injected _testClient, or
 * a vitest run without an injected _backendDispatcher, always takes the in-process API path, so no
 * test can reach a real claude binary.
 */
async function _executeSelected(config) {
  let backend = 'anthropic';
  try {
    backend = resolveAgentBackend(config.name, config.projectRoot);
  } catch {
    backend = 'anthropic';
  }
  const underTest = Boolean(process.env.VITEST) && !config._backendDispatcher;
  if (backend !== 'claude-cli' || config._testClient || underTest) return _executeAgent(config);
  const dispatcher = config._backendDispatcher
    || (await import('./executors/backend-dispatch.mjs')).getDefaultBackendDispatcher();
  return dispatcher.execute(config, { executeApi: _executeAgent, systemText: buildSystemText(config) });
}

export async function runAgent(config) {
  // backlog.fix.project-agent-run-structured-refusal: a config with no executable contract is
  // refused here, BEFORE the first _executeAgent call, so no LLM call, same-model retry or
  // escalation can run. Project agents (.rks/agents/*.json, source 'project') are registered but
  // carry no prompt, input schema or raw input; any other config without a callable
  // inputSchema.parse gets a distinct reason so the field never names an unobserved agent kind.
  const refusal = refuseNonExecutableConfig(config);
  if (refusal) return refusal;

  // Runner-owned attempt lifecycle (backlog.feat.runner-attempt-lifecycle). _runAttempt is the ONLY
  // runAgent caller of _executeSelected: before each attempt (primary, same-model retry, failure
  // escalation, self-escalation) it calls config.attemptState?.beginAttempt(ctx) exactly once with
  // ctx = { index, kind, model, resumed }. index counts attempts actually made; model comes from the
  // config the attempt runs with; resumed is true exactly when _resumeMessages is passed. A backend
  // API fallback runs inside one _executeSelected call, so it never begins a new attempt.
  let attemptIndex = 0;
  const _runAttempt = (attemptConfig, kind) => {
    const ctx = {
      index: attemptIndex++,
      kind,
      model: attemptConfig.model ?? DEFAULT_MODEL,
      resumed: Boolean(attemptConfig._resumeMessages),
    };
    config.attemptState?.beginAttempt(ctx);
    return _executeSelected(attemptConfig);
  };

  let result = await _runAttempt(config, 'primary');

  // backlog.fix.hook-fallthrough-on-research-agent-outage: every terminal result the caller sees
  // passes through finish(), which writes/clears the research-outage breadcrumb the read hooks
  // consult. Applied at ALL return sites so an escalated result updates the breadcrumb too.
  const finish = (r) => { recordResearchOutage(config, r); return r; };

  const { fallbackModel, model = DEFAULT_MODEL, _isEscalation, _sameModelRetried } = config;

  // Same-model retry (cheap) BEFORE model escalation, for transient parse/validation failures.
  // A one-off invalid_json or output_validation_failed is usually fixed by re-running the SAME
  // (cheaper) model — far cheaper than a full fallback-model re-run that (proven in practice)
  // often still fails. Gated by _sameModelRetried so it fires AT MOST once and cannot recurse.
  // NOT for timeout (a retry would just time out) or max_turns (a stronger model genuinely
  // helps there — those fall straight through to escalation below).
  // See backlog.feat.escalation-same-model-retry.
  const isRetryableFailure = !result.ok && (
    result.error === 'Agent output is not valid JSON' ||
    (typeof result.error === 'string' && result.error.startsWith('Output validation failed:'))
  );
  if (isRetryableFailure && !_isEscalation && !_sameModelRetried) {
    const retryResult = await _runAttempt({ ...config, _sameModelRetried: true }, 'same_model_retry');
    // Adopt the retry result whether ok or not: an ok retry must fall through to the self-escalation
    // branch below (it can carry _selfEscalate); a failed retry falls through to model escalation.
    // See backlog.feat.planner-self-escalation-signal.
    result = retryResult;
  }

  // Post-run verification (backlog.feat.escalation-safe-side-effecting-agents, guard 1). A
  // config.verify hook compares the agent's ok claims with observed state. A refuted claim turns
  // the result into ok:false so the escalation gate below fires; a verifier that cannot observe
  // leaves ok unchanged and attaches verification.observed false. Runs at most once per LLM run.
  result = await applyPostRunVerification(config, result, { model, attempt: 'primary' });

  // Model escalation: if agent failed and fallbackModel is set, retry with better model
  // A subscription_unavailable refusal (the anthropic-path refusal in _executeAgent, or the
  // claude-cli dispatcher's) is returned as-is: no escalation event, no second attempt, no _escalated.
  if (!result.ok && result.reason !== SUBSCRIPTION_REFUSAL_REASON && fallbackModel && model !== fallbackModel && !_isEscalation) {
    // Emit escalation telemetry
    let collector;
    try {
      collector = config.projectRoot ? ensureTelemetryStorage(config.projectRoot) : { emit: () => {} };
    } catch { collector = { emit: () => {} }; }
    try {
      collector.emit(`agent.${config.name}.escalation`, config.projectId, {
        from: model,
        to: fallbackModel,
        originalError: result.error,
        originalTelemetryId: result.telemetryId,
      });
    } catch { /* best-effort */ }

    const escalatedRun = await _runAttempt({
      ...config,
      model: fallbackModel,
      _isEscalation: true,
      ...(result.error?.startsWith('Agent exceeded max turns') && result._messages
        ? { _resumeMessages: result._messages }
        : {}),
    }, 'escalation');
    // A refuted escalated result is returned with ok:false — there is no third run.
    const escalatedResult = await applyPostRunVerification(config, escalatedRun, { model: fallbackModel, attempt: 'escalation' });
    escalatedResult._escalated = {
      from: model,
      to: fallbackModel,
      originalError: result.error,
    };
    return finish(stripSelfEscalate(escalatedResult));
  }

  // Self-escalation (quality signal): an OK result whose LLM emitted escalate:true re-runs once on
  // the stronger fallback model. Mirrors the failure-escalation branch above but gates on
  // result.ok + the internal _selfEscalate marker. Mutually exclusive with the failure branch
  // (that one requires !result.ok). The escalated run carries _isEscalation:true, so its own gate
  // (!_isEscalation) prevents a re-entrant loop even if it re-emits escalate:true.
  // See backlog.feat.planner-self-escalation-signal.
  if (result.ok && result._selfEscalate && fallbackModel && model !== fallbackModel && !_isEscalation) {
    let collector;
    if (config._testCollector) {
      collector = config._testCollector;
    } else {
      try {
        collector = config.projectRoot ? ensureTelemetryStorage(config.projectRoot) : { emit: () => {} };
      } catch { collector = { emit: () => {} }; }
    }
    try {
      collector.emit(`agent.${config.name}.self_escalation`, config.projectId, {
        from: model,
        to: fallbackModel,
        reason: 'self_signal',
      });
    } catch { /* best-effort */ }

    const escalatedRun = await _runAttempt({ ...config, model: fallbackModel, _isEscalation: true }, 'self_escalation');
    const escalated = await applyPostRunVerification(config, escalatedRun, { model: fallbackModel, attempt: 'self_escalation' });
    return finish(stripSelfEscalate(escalated));
  }

  return finish(stripSelfEscalate(result));
}

/**
 * Post-run verification seam (backlog.feat.escalation-safe-side-effecting-agents, guard 1).
 *
 * Verifier contract — config.verify(result, ctx) may return:
 *   { ok: true }                 accepted: the claims match observed state
 *   { ok: false, mismatch }      refuted: the result becomes ok:false with an error naming the mismatch
 *   { observed: false, reason }  could not observe (gh failing, note unreadable, git error)
 * A throw is treated as could-not-observe with the thrown message as the reason. In the
 * could-not-observe case result.ok is UNCHANGED and verification.observed is false — it is never
 * reported as verified. Only ok results are verified; a result that already failed is returned
 * as-is. Every outcome emits agent.<name>.verification { observed, reason, ok } through
 * config._testCollector when present, otherwise ensureTelemetryStorage(projectRoot), otherwise a
 * no-op (the same precedence as the self-escalation emit).
 *
 * @param {object} config - The runAgent config (carries verify, name, projectId, projectRoot)
 * @param {object} result - The result of one LLM run
 * @param {{ model: string, attempt: string }} ctx - Which run is being verified
 * @returns {Promise<object>} The result, possibly refuted, with `verification` attached
 */
async function applyPostRunVerification(config, result, ctx) {
  if (!config || typeof config.verify !== 'function') return result;
  if (!result || result.ok !== true) return result;

  let verification;
  try {
    const verdict = await config.verify(result, { ...ctx, projectRoot: config.projectRoot });
    if (verdict && verdict.observed === false) {
      verification = { observed: false, reason: String(verdict.reason || 'verifier could not observe state') };
    } else if (verdict && verdict.ok === false) {
      verification = { observed: true, ok: false, mismatch: String(verdict.mismatch || 'claim refuted by observed state') };
    } else if (verdict && verdict.ok === true) {
      verification = { observed: true, ok: true };
    } else {
      verification = { observed: false, reason: 'verifier returned no verdict' };
    }
  } catch (err) {
    verification = { observed: false, reason: String(err?.message || err || 'verifier threw') };
  }

  let collector;
  if (config._testCollector) {
    collector = config._testCollector;
  } else {
    try {
      collector = config.projectRoot ? ensureTelemetryStorage(config.projectRoot) : { emit: () => {} };
    } catch { collector = { emit: () => {} }; }
  }
  try {
    collector.emit(`agent.${config.name}.verification`, config.projectId, {
      observed: verification.observed,
      reason: verification.reason ?? verification.mismatch,
      ok: verification.observed ? verification.ok : undefined,
      model: ctx.model,
      attempt: ctx.attempt,
      telemetryId: result.telemetryId,
    });
  } catch { /* best-effort */ }

  if (verification.observed && verification.ok === false) {
    return {
      ...result,
      ok: false,
      error: `Post-run verification failed: ${verification.mismatch}`,
      verification,
    };
  }
  return { ...result, verification };
}

/**
 * Structured refusal for an agent config that cannot be executed by _executeAgent.
 * Returns null when the config has a callable inputSchema.parse and is not a project agent.
 * See backlog.fix.project-agent-run-structured-refusal.
 *
 * @param {object} config - Agent config passed to runAgent
 * @returns {object|null} Refusal result, or null when the config is executable
 */
function refuseNonExecutableConfig(config) {
  const name = config && typeof config.name === 'string' ? config.name : undefined;
  if (config && config.source === 'project') {
    return {
      ok: false,
      reason: 'project_agent_not_executable',
      agent: name,
      error: `Project agent '${name}' from .rks/agents/ is registered but not executable in this version: project agent definitions carry no executable contract.`,
      hint: 'Run the operation directly in a terminal, or use a built-in rks agent for this task.',
    };
  }
  const schema = config ? config.inputSchema : undefined;
  if (!schema || typeof schema.parse !== 'function') {
    return {
      ok: false,
      reason: 'agent_config_not_executable',
      agent: name,
      error: `Agent config '${name}' is not executable: it has no input schema with a callable parse.`,
      hint: 'Supply an agent config with an inputSchema, outputSchema, prompt and rawInput, or use a built-in rks agent.',
    };
  }
  return null;
}

/**
 * Conversation-prefix caching (multi-turn tool-use loop).
 *
 * Anthropic caches by PREFIX MATCH and READS at the cache_control breakpoints present in the
 * CURRENT request (each walking backward at most 20 content blocks). The static system+last-tool
 * prefix these agents send is small — below Haiku 4.5's 4096-token minimum cacheable prefix — so
 * marking only that prefix creates NO cache entry (verified live: cacheCreate:0 on a 40k-token,
 * 7-turn research run). The ~40k tokens actually re-sent each turn are the GROWING transcript
 * (assistant turns + tool_result RAG snippets). To cache that, mark the last content block of the
 * most-recently-appended turn each round: turn N then reads the turns 1..N-1 prefix and writes the
 * extended prefix.
 *
 * Invariants:
 *  - Anthropic allows a MAX of 4 cache_control breakpoints; the static prefix already uses up to 2
 *    (system + last tool). Keep a SLIDING WINDOW of at most the 2 most-recent conversation markers
 *    (current-turn boundary + previous-turn boundary — the read anchor that matches last turn's
 *    write, and stays inside the 20-block lookback even when a turn appends many tool blocks). Strip
 *    older markers first so the total never exceeds 4.
 *  - The initial user message has string content; convert it to block form so a breakpoint can
 *    attach. The conversion is IDEMPOTENT (guarded on `typeof content === 'string'`) — on the
 *    _resumeMessages escalation path messages[0] arrives already block-form, and a naive re-wrap
 *    would double-wrap it and corrupt the bytes the model receives.
 *  - cache_control is a breakpoint marker, not cached content — toggling it turn to turn does not
 *    invalidate the prefix, and the text the model receives is unchanged (billing-only).
 *
 * See backlog.fix.conversation-prefix-caching.
 */
function applyConversationCacheBreakpoints(messages) {
  if (!Array.isArray(messages) || messages.length === 0) return;

  // 1. Clean slate: strip conversation markers from every prior boundary (bounds the count).
  for (const m of messages) {
    if (Array.isArray(m.content)) {
      for (const block of m.content) {
        if (block && typeof block === 'object' && block.cache_control) delete block.cache_control;
      }
    }
  }

  // 2. Mark the current-turn boundary (last message) and the previous-turn boundary (last-2, since
  //    each turn appends exactly assistant + tool_result). At most 2 conversation breakpoints.
  const lastIdx = messages.length - 1;
  for (const idx of [lastIdx, lastIdx - 2]) {
    if (idx < 0) continue;
    const msg = messages[idx];
    if (!msg) continue;
    // Idempotent string -> block conversion: only wrap when still a string (never re-wrap an
    // already-block message, e.g. messages[0] resumed via _resumeMessages on an escalated run).
    if (typeof msg.content === 'string') {
      msg.content = [{ type: 'text', text: msg.content }];
    }
    if (Array.isArray(msg.content) && msg.content.length > 0) {
      const lastBlock = msg.content[msg.content.length - 1];
      if (lastBlock && typeof lastBlock === 'object') {
        lastBlock.cache_control = { type: 'ephemeral' };
      }
    }
  }
}

/**
 * Core agent execution — called by runAgent directly and on escalation.
 */
async function _executeAgent(config) {
  const {
    name,
    prompt,
    userMessage,
    tools = [],
    inputSchema,
    outputSchema,
    rawInput,
    model = DEFAULT_MODEL,
    maxTurns = DEFAULT_MAX_TURNS,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    projectId,
    problemId,
    projectRoot,
    shortCircuit,
    onMaxTurns,
    _testCollector,
    _testClient,
  } = config;

  const telemetryId = crypto.randomUUID();
  const startTime = Date.now();

  // Set up telemetry (best-effort)
  let collector;
  if (_testCollector) {
    collector = _testCollector;
  } else {
    try {
      collector = projectRoot ? ensureTelemetryStorage(projectRoot) : { emit: () => {} };
    } catch {
      collector = { emit: () => {} };
    }
  }

  // Token accounting lives at function scope so the outer catch can see it
  // (backlog.fix.llm-token-usage-complete-coverage): a run whose later turn throws still
  // reports the tokens already spent. `tokensReported` flips once any emit carrying tokens
  // has gone out, so the outer catch never repeats them.
  const tokenAccum = { in: 0, out: 0, cacheRead: 0, cacheCreate: 0 };
  let completedTurns = 0;
  let tokensReported = false;
  // problemId plumbing only: added to agent.<name>.* payloads when the config supplies one.
  const problemIdField = typeof problemId === 'string' && problemId ? { problemId } : {};

  const emitTelemetry = (event, data) => {
    try {
      // Tag every SDK-path agent event with the model actually used for THIS invocation
      // (the fallback model on an escalated run — _executeAgent is re-invoked with
      // model: fallbackModel). Makes the model-mix flip + per-model cost verifiable from
      // telemetry, which previously only the HTTP-path llm.token_usage carried.
      // `...data` still wins where a call site sets model explicitly (e.g. 'started').
      // See backlog.fix.agent-telemetry-tag-model.
      // D1 visibility (backlog.feat.agent-backend-selection-research): an API run standing in for a
      // refused or failed claude-cli attempt carries fallbackFrom + fallbackReason. Absent otherwise.
      const fallbackField = config._backendFallback
        ? { fallbackFrom: config._backendFallback.from, fallbackReason: config._backendFallback.reason }
        : {};
      collector.emit(`agent.${name}.${event}`, projectId, { telemetryId, model, ...problemIdField, ...fallbackField, ...data });
      if (data?.tokens != null) tokensReported = true;
    } catch { /* best-effort */ }
  };

  emitTelemetry('started', { model, maxTurns, toolCount: tools.length, inputSummary: (userMessage || '').slice(0, 200) });

  try {
    // 1. Validate input
    const input = inputSchema.parse(rawInput);

    // 1b. Short-circuit: agent provides a fast path for known-simple requests
    //     (e.g., verbatim file reads that don't need LLM processing)
    if (typeof shortCircuit === 'function') {
      try {
        const shortResult = await shortCircuit(input);
        if (shortResult != null) {
          const durationMs = Date.now() - startTime;
          if (outputSchema) {
            try {
              const validated = outputSchema.parse(shortResult);
              emitTelemetry('complete', { turns: 0, durationMs, shortCircuit: true, outputSummary: JSON.stringify(shortResult).slice(0, 200) });
              try { await collector.flush(); } catch { /* best-effort */ }
              return { ...validated, telemetryId };
            } catch { /* validation failed, fall through to LLM */ }
          } else {
            emitTelemetry('complete', { turns: 0, durationMs, shortCircuit: true, outputSummary: JSON.stringify(shortResult).slice(0, 200) });
            try { await collector.flush(); } catch { /* best-effort */ }
            return { ok: true, ...shortResult, telemetryId };
          }
        }
      } catch { /* short-circuit error, fall through to LLM */ }
    }

    // 2. Create Anthropic client (lazy-loaded to avoid CI import failures)
    let client;
    if (_testClient) {
      client = _testClient;
    } else {
      // Invoke-time credential gate (shared guard) — clear, value-free error before the SDK is
      // constructed on a keyless boot, instead of an opaque @anthropic-ai/sdk construction error.
      // Subscription state with no API key: the structured refusal instead of the raw credential
      // error. Reached only after the shortCircuit fast path (1b) and only on the non-_testClient
      // branch, so neither changes meaning; the 'started' event above has already been emitted.
      const subscriptionRefusal = await subscriptionRefusalForApiPath(config);
      if (subscriptionRefusal) {
        emitTelemetry('backend_refused', {
          from: subscriptionRefusal.backendRefused.from,
          reason: subscriptionRefusal.cause,
          fallback: subscriptionRefusal.fallback,
        });
        // Terminal event: every exit after 'started' emits complete or failed, as the keyless
        // assertAnthropicCredential throw does through the outer catch.
        emitTelemetry('failed', {
          error: subscriptionRefusal.reason,
          cause: subscriptionRefusal.cause,
          durationMs: Date.now() - startTime,
        });
        try { await collector.flush(); } catch { /* best-effort */ }
        return { ...subscriptionRefusal, telemetryId };
      }
      assertAnthropicCredential();
      const { default: Anthropic } = await import('@anthropic-ai/sdk');
      client = new Anthropic();
    }

    // 3. Convert tools to Anthropic format. Mark the LAST tool with cache_control so the
    // stable tools prefix is cached (Anthropic prompt caching → ~90% input savings on repeat
    // turns of the multi-turn loop and back-to-back same-agent calls, 5-min TTL). The system
    // block below carries a second breakpoint for the tools+system prefix.
    // See backlog.feat.llm-prompt-caching.
    const anthropicTools = tools.map(t => ({
      name: t.name,
      description: t.description,
      input_schema: zodToJsonSchema(t.inputSchema),
    }));
    if (anthropicTools.length > 0) {
      anthropicTools[anthropicTools.length - 1].cache_control = { type: 'ephemeral' };
    }

    // Build tool lookup for dispatch
    const toolMap = new Map(tools.map(t => [t.name, t]));

    // 4. Agent loop
    const messages = config._resumeMessages
      ? [...config._resumeMessages]
      : [{ role: 'user', content: userMessage }];
    let turns = 0;

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);

    // Self-escalation prompt injection: for a fallback-enabled agent on its PRIMARY model, append
    // the deterministic escalate instruction to the system prompt. Non-mutating (config.prompt is
    // never touched — only this local systemText), byte-stable (same bytes every run → prompt-cache
    // safe), and gated by !_isEscalation so the fallback/self-escalation re-run gets the raw prompt.
    // See backlog.feat.planner-self-escalation-signal.
    const systemText = (config.fallbackModel && model !== config.fallbackModel && !config._isEscalation)
      ? prompt + SELF_ESCALATION_INSTRUCTION
      : prompt;

    try {
      while (turns < maxTurns) {
        turns++;

        // Conversation-prefix caching: mark the growing transcript so multi-turn tool-use agents
        // actually hit the cache. Sliding window keeps total breakpoints <= 4 and is idempotent on
        // the resumed messages[0]. See backlog.fix.conversation-prefix-caching.
        applyConversationCacheBreakpoints(messages);

        const response = await client.messages.create({
          model,
          max_tokens: DEFAULT_MAX_TOKENS,
          // Stable system prefix cached (ephemeral). Only billing changes — output is identical.
          system: [{ type: 'text', text: systemText, cache_control: { type: 'ephemeral' } }],
          messages,
          tools: anthropicTools.length > 0 ? anthropicTools : undefined,
        });
        completedTurns++;

        tokenAccum.in += response.usage?.input_tokens ?? 0;
        tokenAccum.out += response.usage?.output_tokens ?? 0;
        tokenAccum.cacheRead += response.usage?.cache_read_input_tokens ?? 0;
        tokenAccum.cacheCreate += response.usage?.cache_creation_input_tokens ?? 0;

        // Check for tool use
        const toolUseBlocks = response.content.filter(b => b.type === 'tool_use');

        if (toolUseBlocks.length === 0 || response.stop_reason === 'end_turn') {
          // Agent is done — extract final text
          clearTimeout(timeout);
          const textBlock = response.content.find(b => b.type === 'text');
          const rawText = textBlock?.text?.trim() || '';

          try { await collector.flush(); } catch { /* best-effort */ }
          return finalizeResult({
            name, rawText, outputSchema, telemetryId, emitTelemetry, startTime, turns, tokens: tokenAccum,
          });
        }

        // Execute tools locally and build tool_result messages
        const assistantContent = response.content;
        const toolResults = [];

        for (const toolUse of toolUseBlocks) {
          const tool = toolMap.get(toolUse.name);
          if (!tool) {
            emitTelemetry('tool_call', { tool: toolUse.name, ok: false, error: 'unknown_tool' });
            toolResults.push({
              type: 'tool_result',
              tool_use_id: toolUse.id,
              content: JSON.stringify({ error: `Unknown tool: ${toolUse.name}` }),
              is_error: true,
            });
            continue;
          }

          const toolStart = Date.now();
          try {
            const result = await tool.execute(toolUse.input);
            const toolExtras = {};
            if (toolUse.name === 'read_file') {
              toolExtras.path = toolUse.input.path;
            } else if (toolUse.name === 'rag_query') {
              toolExtras.query = toolUse.input.q;
              toolExtras.hitCount = Array.isArray(result?.matches) ? result.matches.length : undefined;
            }
            // ok is OBSERVED from the resolved result (same rule as the claude-cli tools process):
            // a budget refusal or a string error result did not succeed.
            const toolOutcome = result?.budgetExhausted
              ? { ok: false, budgetExhausted: result.budgetExhausted }
              : typeof result?.error === 'string'
                ? { ok: false, error: result.error }
                : { ok: true };
            emitTelemetry('tool_call', { tool: toolUse.name, ...toolOutcome, durationMs: Date.now() - toolStart, ...toolExtras });
            toolResults.push({
              type: 'tool_result',
              tool_use_id: toolUse.id,
              content: JSON.stringify(result),
            });
          } catch (err) {
            const toolExtras = {};
            if (toolUse.name === 'read_file') {
              toolExtras.path = toolUse.input.path;
            } else if (toolUse.name === 'rag_query') {
              toolExtras.query = toolUse.input.q;
            }
            emitTelemetry('tool_call', { tool: toolUse.name, ok: false, error: err.message, durationMs: Date.now() - toolStart, ...toolExtras });
            toolResults.push({
              type: 'tool_result',
              tool_use_id: toolUse.id,
              content: JSON.stringify({ error: err.message }),
              is_error: true,
            });
          }
        }

        // Append assistant response and tool results for next turn
        messages.push({ role: 'assistant', content: assistantContent });
        messages.push({ role: 'user', content: toolResults });
      }

      // Max turns exceeded — graceful degradation (backlog.feat.agent-turn-ceiling-graceful-degradation).
      // Instead of discarding all work, route the last assistant text through the SAME finalizeResult
      // path and stamp truncated:true. A usable partial → ok:true+truncated (the runAgent escalation
      // gate is `!result.ok`, so it does NOT fire — the caller consumes the partial). An empty or
      // unparseable partial → ok:false with the max-turns error + _messages, so the existing
      // escalation/_resumeMessages path fires exactly as before.
      clearTimeout(timeout);
      emitTelemetry('failed', { error: 'max_turns_exceeded', turns, durationMs: Date.now() - startTime, tokens: tokenAccum });
      try { await collector.flush(); } catch { /* best-effort */ }
      const lastAssistant = [...messages].reverse().find(m => m.role === 'assistant');
      const partialText = Array.isArray(lastAssistant?.content)
        ? lastAssistant.content.filter(b => b.type === 'text').map(b => b.text || '').join('\n').trim()
        : (typeof lastAssistant?.content === 'string' ? lastAssistant.content.trim() : '');
      // Suppress finalizeResult's own telemetry — the single max_turns_exceeded emit above is the
      // canonical signal for this invocation; here we only want its parse/validate logic.
      const partial = finalizeResult({
        name, rawText: partialText, outputSchema, telemetryId, emitTelemetry: () => {}, startTime, turns, tokens: tokenAccum,
      });
      const maxTurnsResult = {
        ...partial,
        truncated: true,
        _messages: messages,
        ...(partial.ok ? {} : { error: `Agent exceeded max turns (${maxTurns})` }),
      };
      // Optional loop-exit hook (backlog.fix.git-agent-max-turns-verified-final-state). Absent for
      // every agent but git, so their max-turns result is exactly the one above. It runs here, inside
      // the attempt, so it always precedes runAgent's escalation gate: a hook-verified ok:true never
      // escalates. truncated and _messages are re-stamped so a hook cannot drop what the escalation
      // resume needs; a hook that throws leaves the result above unchanged.
      if (typeof onMaxTurns === 'function') {
        try {
          const hooked = await onMaxTurns(maxTurnsResult, { maxTurns, turns });
          if (hooked && typeof hooked === 'object') {
            return { ...hooked, truncated: true, _messages: messages };
          }
        } catch { /* best-effort: fall through to the unhooked result */ }
      }
      return maxTurnsResult;

    } catch (err) {
      clearTimeout(timeout);
      throw err; // Re-throw to be caught by outer catch
    }

  } catch (err) {
    const durationMs = Date.now() - startTime;
    const errorMessage = err.name === 'AbortError'
      ? `Agent timed out after ${timeoutMs}ms`
      : err.message;

    // Keep the tokens already spent in completed turns, unless an earlier emit in this
    // invocation (max-turns failed, or a finalizeResult emit) already carried them.
    const tokensField = completedTurns > 0 && !tokensReported ? { tokens: { ...tokenAccum } } : {};
    emitTelemetry('failed', { error: errorMessage, durationMs, ...tokensField });
    try { await collector.flush(); } catch { /* best-effort */ }

    return {
      ok: false,
      error: errorMessage,
      telemetryId,
    };
  }
}

/**
 * Scan for the FIRST complete, parseable JSON object/array in `s`, restarting from each
 * candidate opening brace/bracket. The scan is string-literal/escape aware so a `}`/`]`
 * inside a JSON string value does not close the structure early. Returns the parsed value,
 * or undefined if none parses. See backlog.fix.research-agent-output-contract-reliability.
 */
function scanFirstJson(s) {
  if (typeof s !== 'string') return undefined;
  for (let startIdx = 0; startIdx < s.length; startIdx++) {
    const opener = s[startIdx];
    if (opener !== '{' && opener !== '[') continue;
    const closer = opener === '{' ? '}' : ']';
    let depth = 0, inStr = false, esc = false;
    for (let i = startIdx; i < s.length; i++) {
      const ch = s[i];
      if (inStr) {
        if (esc) esc = false;
        else if (ch === '\\') esc = true;
        else if (ch === '"') inStr = false;
        continue;
      }
      if (ch === '"') { inStr = true; continue; }
      if (ch === opener) depth++;
      else if (ch === closer) {
        depth--;
        if (depth === 0) {
          try { return JSON.parse(s.slice(startIdx, i + 1)); }
          catch { break; } // not valid from this start — try the next opener
        }
      }
    }
  }
  return undefined;
}

/**
 * Extract a JSON value from agent output that may be pure JSON, wrapped in a ```json markdown
 * fence (framing-tolerant), surrounded by prose, wrapped in XML/HTML tags, or contain MULTIPLE
 * blocks. Always yields the FIRST complete JSON object — fixing the prior bug where a naive
 * indexOf('{')..lastIndexOf('}') slice spanned across blocks and produced invalid JSON, losing
 * a successful run to a spurious invalid_json failure. Returns undefined only when no valid JSON
 * can be extracted (the genuine invalid_json case, which still drives the failure/escalation path).
 * @see backlog.fix.research-agent-output-contract-reliability
 */
export function extractJsonFromText(text) {
  if (typeof text !== 'string') return undefined;
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  // 1. Whole text is valid JSON.
  try { return JSON.parse(trimmed); } catch { /* fall through */ }
  // 2. First markdown-fenced block (```json ... ``` or ``` ... ```), tolerant of framing.
  const fence = trimmed.match(/```(?:json)?[ \t]*\r?\n?([\s\S]*?)```/i);
  if (fence) {
    const v = scanFirstJson(fence[1]);
    if (v !== undefined) return v;
  }
  // 3. XML/HTML-tag-stripped (LLMs that wrap JSON in <result>/<invoke> tags).
  const stripped = trimmed.replace(/<[^>]+>/g, '');
  if (stripped !== trimmed) {
    const v = scanFirstJson(stripped);
    if (v !== undefined) return v;
  }
  // 4. First balanced JSON object/array anywhere in the prose.
  return scanFirstJson(trimmed);
}

/**
 * Parse and validate the agent's final text output.
 *
 * SECURITY: every value this function hands back to the caller/transcript (answer, parsed
 * output incl. sources[].snippet, the invalid_json rawText, and the output_validation_failed
 * `partial` branch) is scrubbed through redactValueSecretsOnly — a secret arriving via a RAG
 * snippet must never survive into the returned object. The outputSummary in the emitted
 * telemetry is likewise scrubbed (defense in depth with the storage.write() redaction gate).
 * A "redact values" instruction to the agent is NOT a control; this is. Exported for the
 * output-redaction witness (mirrors the extractJsonFromText export). See
 * backlog.security.agent-env-secret-leak-redaction.
 */
export function finalizeResult({ name, rawText, outputSchema, telemetryId, emitTelemetry, startTime, turns, tokens }) {
  const durationMs = Date.now() - startTime;

  if (!rawText) {
    emitTelemetry('failed', { error: 'empty_response', turns, durationMs, tokens });
    return redactValueSecretsOnly({ ok: false, error: 'Agent returned empty response', telemetryId });
  }

  const safeSummary = redactStringSecretsOnly(rawText.slice(0, 200));

  // Extract JSON tolerantly: pure JSON, ```json fences, surrounding prose, XML wrappers, or
  // multiple blocks — always the FIRST complete object (string-aware balanced scan). undefined
  // means genuinely no JSON, which preserves the invalid_json failure + escalation path.
  // See backlog.fix.research-agent-output-contract-reliability.
  const parsed = extractJsonFromText(rawText);

  // Read + strip the `escalate` CONTROL signal BEFORE any outputSchema.parse / return: capture the
  // agent's low-confidence flag, then delete it so a strict Zod schema never sees the unknown field
  // and it never leaks into answer/partial/no-schema returns. Surfaced to runAgent only via the
  // internal `_selfEscalate` marker on OK results. See backlog.feat.planner-self-escalation-signal.
  let wantsEscalate = false;
  if (parsed !== null && typeof parsed === 'object') {
    wantsEscalate = parsed.escalate === true;
    delete parsed.escalate;
  }

  if (parsed === undefined) {
    if (outputSchema) {
      // MECHANISM 1 (backlog.fix.recovery-agent-fabricated-command-output) — the
      // prose-passthrough hole, and the SUFFICIENT fix for the observed incident.
      //
      // This branch used to return `rawText` to the caller. When an agent cannot perform
      // what it was asked to do, it may respond with prose instead of schema-valid JSON —
      // and that prose was handed straight back. The recovery agent exploited exactly this:
      // asked for the result of a command it had no capability to run, it hand-rendered a
      // fake terminal transcript ("EXIT STATUS: 1") naming a drift file that exists in
      // neither hook tree, and the caller read it as findings. The real command exits 0.
      //
      // The text is NOT surfaced to the caller. It still reaches telemetry, scrubbed and
      // truncated, so the failure stays debuggable without being readable as a result.
      //
      // The error string is load-bearing VERBATIM: tests/unit/research-agent-outage-fallthrough.test.mjs
      // matches it literally to assert classifyAgentError(...).type === 'capability', and
      // runner.mjs:173 consumes it. Only the payload SHAPE changes here.
      emitTelemetry('failed', {
        error: 'invalid_json',
        turns,
        durationMs,
        tokens,
        outputSummary: safeSummary,
      });
      return redactValueSecretsOnly({
        ok: false,
        error: 'Agent output is not valid JSON',
        // Machine-detectable: the caller branches on this instead of string-matching,
        // and there is no prose field to mistake for an answer.
        validated: false,
        unparsedLength: rawText.length,
        telemetryId,
      });
    }
    // No schema — return raw text as answer
    emitTelemetry('complete', { turns, durationMs, outputSummary: safeSummary, tokens });
    return redactValueSecretsOnly({ ok: true, answer: rawText, telemetryId });
  }

  // Validate against output schema if provided
  if (outputSchema) {
    try {
      // LLMs often return explicit null instead of omitting keys.
      // Zod .optional() allows undefined but not null, so strip nulls first.
      const sanitized = stripNulls(parsed);
      const validated = outputSchema.parse(sanitized);
      // Sources-sanitization observability (backlog.fix.research-agent-sources-sanitized-emit):
      // if the schema recorded a sources[] drop during THIS parse, surface it as exactly one
      // agent.research.sources_sanitized event. Runs synchronously here (no await between parse
      // and consume) so parallel runs cannot clobber each other's record; consume-once clears it.
      // Optional-chained hook keeps the generic runner decoupled from research.mjs; wrapped
      // best-effort so a telemetry/hook fault never throws and never mutates `validated`.
      try {
        const _sanMeta = outputSchema?._consumeSanitizationMeta?.();
        if (_sanMeta && _sanMeta.dropped > 0) {
          emitTelemetry('sources_sanitized', { dropped: _sanMeta.dropped, kept: _sanMeta.kept });
        }
      } catch { /* best-effort: never break the validated result */ }
      // backlog.fix.research-agent-budget-observed-not-asserted: when the output schema stamped a
      // budget (the research agent's does), copy it onto the event UNCHANGED, so an unobserved budget
      // arrives as { observed: false, exhausted: [] }. Schemas that stamp none add no key.
      const budgetField = validated && typeof validated === 'object' && validated.budget !== undefined
        ? { budget: validated.budget } : {};
      emitTelemetry('complete', { turns, durationMs, validated: true, outputSummary: safeSummary, tokens, ...budgetField });
      const okResult = { ...validated, telemetryId };
      if (wantsEscalate) okResult._selfEscalate = true;
      return redactValueSecretsOnly(okResult);
    } catch (err) {
      emitTelemetry('failed', { error: 'output_validation_failed', zodError: err.message, turns, durationMs, tokens });
      return redactValueSecretsOnly({
        ok: false,
        error: `Output validation failed: ${err.message}`,
        partial: parsed,
        telemetryId,
      });
    }
  }

  // No schema — return parsed JSON as-is
  emitTelemetry('complete', { turns, durationMs, outputSummary: safeSummary, tokens });
  const okResult = { ok: true, ...parsed, telemetryId };
  if (wantsEscalate) okResult._selfEscalate = true;
  return redactValueSecretsOnly(okResult);
}

/**
 * Recursively replace null values with undefined so Zod .optional() accepts them.
 * LLMs frequently emit {"field": null} instead of omitting the key.
 */
function stripNulls(obj) {
  if (obj === null) return undefined;
  if (Array.isArray(obj)) return obj.map(stripNulls);
  if (typeof obj === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(obj)) {
      if (v !== null) {
        out[k] = typeof v === 'object' ? stripNulls(v) : v;
      }
      // null values are simply omitted (become undefined via missing key)
    }
    return out;
  }
  return obj;
}
