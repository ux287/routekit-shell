/**
 * Subscription credential status and Governor capability admission
 * (backlog.feat.keyless-backend-aware-credential-presence, AC1, AC6, AC7-AC9).
 *
 * Lives here, not in server/handlers/governance.mjs (GV-TR15 allows that file one named
 * function) and not in tools/governor-init.mjs (governor-init-session-isolation.test.mjs pins its
 * single Date.now()). governance.mjs makes one awaited call to resolveInitCredential.
 *
 *   1. API-key-only predicates: pure env checks, no file read, never hasLlmCredential (which now
 *      also answers true for an opted-in, ready subscription and so cannot say "a key exists").
 *   2. Init-time probe and status-file writer: <projectRoot>/.rks/state/llm-backend.json, read by
 *      the hooks (packages/hooks/system/credential-presence.mjs). probedAt is the probe cache's
 *      OBSERVED probe time, never the write time. The file never holds a credential value.
 *   3. Per-flow capability admission. Fails closed to REFUSE: admitting a flow whose planner
 *      cannot run produces a wedged Build, not safety.
 *   4. The structured no-API-key refusal the claude -p paths return instead of a false fallback.
 */
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import {
  RECOGNIZED_CREDENTIAL_KEYS,
  SUBSCRIPTION_OPT_IN_KEY,
  SUBSCRIPTION_STATUS_FILE_SEGMENTS,
  isSubscriptionOptInOn,
} from '../../../../hooks/system/credential-presence.mjs';
import { resolveAgentBackend } from '../../agents/config.mjs';
import { DEFAULT_PROBE_TTL_MS, MIN_CLAUDE_VERSION } from './probe.mjs';
import { getDefaultClaudeCliGate } from './gate.mjs';

export const STATUS_FILE_REL = path.join(...SUBSCRIPTION_STATUS_FILE_SEGMENTS);
export const STATUS_FILE_KEYS = Object.freeze(['ready', 'authMethod', 'version', 'reason', 'probedAt', 'ttlMs', 'agentsYamlDigest']);
export const SUBSCRIPTION_REFUSAL_REASON = 'subscription_unavailable';
/**
 * Refusal cause for a run that reached the Anthropic SDK path (agents/runner.mjs _executeAgent) in
 * the subscription state with no ANTHROPIC_API_KEY: the agent has no Claude subscription backend.
 * See backlog.fix.agent-run-subscription-structured-refusal.
 */
export const API_BACKEND_ONLY_CAUSE = 'api_backend_only';

const nonEmpty = (v) => typeof v === 'string' && v.trim() !== '';

// ---------------------------------------------------------------------------------------------
// 1. API-key-only predicates (no file read)
// ---------------------------------------------------------------------------------------------

/** Init credential 'api': any recognized key non-empty in env. */
export function hasAnyApiKey(env = process.env) {
  if (!env || typeof env !== 'object') return false;
  return RECOGNIZED_CREDENTIAL_KEYS.some((k) => nonEmpty(env[k]));
}

/**
 * Research-dispatcher refusal predicate: the API fallback (runner's executeApi) asserts exactly
 * ANTHROPIC_API_KEY (credential-preflight.mjs assertAnthropicCredential), so an OPENAI-only
 * machine has no fallback either.
 */
export function hasAnthropicApiKey(env = process.env) {
  return Boolean(env && typeof env === 'object' && nonEmpty(env.ANTHROPIC_API_KEY));
}

// The provider-to-key map of credential-preflight.mjs (PROVIDER_REQUIRED_KEY), keyed by backend id.
export const PROVIDER_API_KEYS = Object.freeze({ anthropic: 'ANTHROPIC_API_KEY', openai: 'OPENAI_API_KEY' });

/** One-shot refusal predicate: the key of apiBackend's provider. Unknown provider → no key (refuse). */
export function hasProviderApiKey(providerId, env = process.env) {
  const key = Object.prototype.hasOwnProperty.call(PROVIDER_API_KEYS, providerId) ? PROVIDER_API_KEYS[providerId] : null;
  return Boolean(key && env && typeof env === 'object' && nonEmpty(env[key]));
}

// ---------------------------------------------------------------------------------------------
// 2. Status file
// ---------------------------------------------------------------------------------------------

/** Exactly the seven documented keys; no credential value (or any other probe field) can reach the file. */
export function buildStatusRecord(probe, { probedAt = null, ttlMs = DEFAULT_PROBE_TTL_MS, agentsYamlDigest = null } = {}) {
  return {
    ready: probe?.ready === true,
    authMethod: typeof probe?.authMethod === 'string' ? probe.authMethod : null,
    version: typeof probe?.version === 'string' ? probe.version : null,
    reason: typeof probe?.reason === 'string' ? probe.reason : null,
    probedAt: Number.isFinite(probedAt) ? probedAt : null,
    ttlMs,
    agentsYamlDigest: typeof agentsYamlDigest === 'string' ? agentsYamlDigest : null,
  };
}

/** Informational only in this story: no consumer reads it. */
export function agentsYamlDigestFor(projectRoot) {
  try {
    const raw = fs.readFileSync(path.join(projectRoot, '.rks', 'agents.yaml'));
    return crypto.createHash('sha256').update(raw).digest('hex');
  } catch {
    return null;
  }
}

/** Write via temp file + rename, so a hook never reads a half-written file. Never throws. */
export function writeStatusFile(projectRoot, record) {
  const file = path.join(String(projectRoot ?? ''), STATUS_FILE_REL);
  let tmp = null;
  try {
    if (!projectRoot) throw new Error('projectRoot is required');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(record), 'utf8');
    fs.renameSync(tmp, file);
    return { ok: true, path: file };
  } catch (err) {
    if (tmp) {
      try { fs.rmSync(tmp, { force: true }); } catch { /* best-effort */ }
    }
    return { ok: false, path: file, error: err?.message || String(err) };
  }
}

/**
 * Record a probe result the cache holds. Writes only when projectRoot is known and the cache
 * exposes an observed probe time (probedAt()); otherwise nothing is written, because a
 * write-time stamp would claim a freshness nobody observed. Never throws.
 */
export function recordProbeStatus({ projectRoot, probe, probeCache } = {}) {
  try {
    if (!projectRoot) return { ok: false, skipped: 'no_project_root' };
    const probedAt = typeof probeCache?.probedAt === 'function' ? probeCache.probedAt() : null;
    if (!Number.isFinite(probedAt)) return { ok: false, skipped: 'no_observed_probe_time' };
    const record = buildStatusRecord(probe, {
      probedAt,
      ttlMs: DEFAULT_PROBE_TTL_MS,
      agentsYamlDigest: agentsYamlDigestFor(projectRoot),
    });
    return writeStatusFile(projectRoot, record);
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  }
}

// ---------------------------------------------------------------------------------------------
// 3. Capability admission
// ---------------------------------------------------------------------------------------------

export const FLOWS = Object.freeze(['research', 'po', 'qa', 'arch', 'build-offrail', 'build-onrail', 'ship', 'release', 'external-research']);

/**
 * mcp__rks__ tool -> the LLM-backed agents it runs ([] = no LLM call). Kept current with
 * .rks/prompts/governor-*.md by tests/unit/governor-init-credential-capabilities.test.mjs, which
 * fails on any prompt tool (mcp__rks__-prefixed or an unprefixed `rks_x(` / `dendron_x(` call)
 * this map does not classify. rks_agent_run is classified per call by agentsForToolCall, not here.
 *
 * backlog.fix.ship-flow-deterministic-no-llm: every per-agent registry tool
 * (agents/registry.mjs toolName) is classified by the registry agent it runs, and the
 * deterministic git / ship / project tools map to [] — each traced on its tokened handler path
 * (handlers/project-meta.mjs, handlers/git.mjs, tools/git-push.mjs, handlers/ship.mjs ->
 * server/git-tools.mjs -> server/git/*.mjs) to no runAgent, credential preflight, one-shot or
 * LLM client call.
 */
export const TOOL_AGENTS = Object.freeze({
  rks_governor_init: [],
  // backlog.feat.governor-session-end: ends the caller's own session; runs no LLM agent.
  rks_governor_end: [],
  rks_agent_research: ['research'],
  rks_agent_external_research: ['external-research'],
  // Per-agent registry tools (agents/registry.mjs), each running its registry agent.
  rks_agent_validate_story: ['product-owner'],
  rks_agent_git: ['git'],
  rks_agent_dendron: ['dendron'],
  rks_agent_telemetry: ['telemetry'],
  rks_agent_ship: ['ship'],
  rks_agent_cycle_complete: ['cycle-complete'],
  rks_agent_story: ['story'],
  rks_agent_delivery: ['delivery'],
  rks_agent_recovery: ['recovery'],
  rks_agent_plan: ['planner'],
  // Deterministic git / ship / project tools: no LLM on the tokened handler path.
  rks_git_state: [],
  rks_git_commit: [],
  rks_git_push: [],
  rks_git_merge: [],
  rks_staging_pr: [],
  rks_staging_merge: [],
  rks_cycle_complete: [],
  rks_project_get: [],
  rks_release: [],
  rks_exhaustive_search: [],
  rks_rag_embed: [],
  rks_arch_verdict: [],
  rks_test_block_check: [],
  dendron_create_note: [],
  dendron_edit_note: [],
  dendron_rename_note: [], // backlog.feat.dendron-rename-note-wikilinks: deterministic, no LLM agent
  rks_inbox_review: [], // backlog.feat.remote-inbox-owner-review: deterministic, no LLM agent
  dendron_read_note: [],
  dendron_update_field: [],
  dendron_update_fields: [],
  rks_analyze: ['llm-planner'],
  rks_plan: ['llm-planner'],
  rks_refine: ['llm-planner'],
  rks_refine_apply: [],
  rks_plan_ready: [],
  rks_plan_review: ['reviewer'],
  rks_exec: ['reviewer', 'qa-agent'],
  rks_story_ship: ['reviewer'],
});

/**
 * The LLM-backed agents one prompt tool call runs, or null when the call is unclassified (which
 * the admission test treats as a failure, and admission would treat as refuse).
 *
 * rks_agent_run is classified per call. governor-qa.md calls it with `command` and no `agent`:
 * the handler (server/handlers/agent-bootstrap.mjs) looks up getAgent(undefined) and returns an
 * "Unknown agent" payload before any runAgent call, so that call runs NO LLM agent and does not
 * block QA. A call naming an agent runs that agent.
 */
export function agentsForToolCall(tool, callText = '') {
  const name = String(tool || '').replace(/^mcp__rks__/, '');
  if (name === 'rks_agent_run') {
    const text = String(callText || '');
    const agent = /\bagent\s*:\s*['"]([\w.-]+)['"]/.exec(text);
    if (agent) return [agent[1]];
    if (/\bcommand\s*:/.test(text)) return [];
    return null;
  }
  return Object.prototype.hasOwnProperty.call(TOOL_AGENTS, name) ? [...TOOL_AGENTS[name]] : null;
}

/**
 * Flow -> the LLM-backed agents it REQUIRES, in call order (the first unadmitted one is reported
 * as the blocker). External research is optional in Research and PO and is reported on its own
 * 'external-research' flow. Off-rail Build is Dispatcher-driven: research only, and its ship
 * review is advisory (D-2). A flow missing from this map is refused.
 */
export const FLOW_AGENTS = Object.freeze({
  research: Object.freeze(['research']),
  po: Object.freeze(['research']),
  qa: Object.freeze(['research']),
  arch: Object.freeze(['research']),
  'build-offrail': Object.freeze(['research']),
  'build-onrail': Object.freeze(['research', 'llm-planner', 'reviewer', 'qa-agent']),
  ship: Object.freeze([]),
  release: Object.freeze([]),
  'external-research': Object.freeze(['external-research']),
});

/**
 * Agents that can run on the subscription: research (the research dispatcher) and the four
 * claude -p one-shot callers (oneshot.mjs ONESHOT_SELECTION_KEYS values). A different list from the
 * research dispatcher's CLAUDE_CLI_SUPPORTED_AGENTS.
 */
export const SUBSCRIPTION_CAPABLE_AGENTS = Object.freeze(['research', 'llm-planner', 'reviewer', 'qa-agent', 'external-research']);

/** The one-shot agents resolveInitCredential resolves into agentBackends (agents.yaml keys). */
export const ONESHOT_AGENT_KEYS = Object.freeze(['llm-planner', 'reviewer', 'qa-agent', 'external-research']);

/**
 * { <flow>: 'admitted' | { blocked: <agent or reason> } }. Fails closed to refuse: an unknown
 * credential, an unmapped flow or any thrown error blocks.
 *
 * Under credential 'subscription' an agent is admitted only when the probe is ready, the agent is
 * in SUBSCRIPTION_CAPABLE_AGENTS, and its resolved backend is claude-cli: research reads
 * researchBackend (an agentBackends.research entry is ignored); every other agent reads
 * agentBackends[agent]. An omitted agentBackends gives no one-shot agent a backend.
 */
export function admitFlows({ credential, researchBackend = null, agentBackends = {}, probe = null, flows = FLOWS, flowAgents = FLOW_AGENTS } = {}) {
  const backends = agentBackends && typeof agentBackends === 'object' ? agentBackends : {};
  const backendOf = (agent) => (agent === 'research'
    ? researchBackend
    : (Object.prototype.hasOwnProperty.call(backends, agent) ? backends[agent] : null));
  const capabilities = {};
  for (const flow of flows) {
    try {
      const agents = Object.prototype.hasOwnProperty.call(flowAgents, flow) ? flowAgents[flow] : null;
      if (!Array.isArray(agents)) { capabilities[flow] = { blocked: 'unmapped_flow' }; continue; }
      if (credential === 'api') { capabilities[flow] = 'admitted'; continue; }
      if (credential !== 'subscription') { capabilities[flow] = { blocked: 'no_credential' }; continue; }
      const probeReady = probe?.ready === true;
      const blocker = agents.find((a) => !(probeReady && SUBSCRIPTION_CAPABLE_AGENTS.includes(a) && backendOf(a) === 'claude-cli'));
      capabilities[flow] = blocker ? { blocked: blocker } : 'admitted';
    } catch {
      capabilities[flow] = { blocked: 'admission_error' };
    }
  }
  return capabilities;
}

// ---------------------------------------------------------------------------------------------
// Boot dotenv provenance for the subscription opt-in (backlog.fix.subscription-opt-in-read-consistency)
// ---------------------------------------------------------------------------------------------
//
// bin/mcp-rks.mjs loads the project .env and then the rks repo-root .env into process.env at
// boot. A RKS_SUBSCRIPTION_CREDENTIAL value those loads COPIED in would otherwise pin the server's
// opt-in for its lifetime, while the hooks re-read the project .env per call. The boot records
// which opt-in keys were dotenv-copied (absent before both dotenv.config calls, present after);
// resolveInitCredential's default path discounts exactly those and reads the project .env, as the
// hooks do. Anything not recorded (a shell export, a vi.stubEnv value, a process where the boot
// never ran) is env-set and honored. RECOGNIZED_CREDENTIAL_KEYS provenance is separate and unchanged.

/** The keys whose boot dotenv provenance is recorded. */
export const BOOT_PROVENANCE_KEYS = Object.freeze([SUBSCRIPTION_OPT_IN_KEY]);

/** key -> the value the boot dotenv load copied into process.env. Empty until the boot records. */
const bootDotenvCopied = new Map();

/**
 * Pure classification rule: a key absent from `presentBefore` (the keys already in process.env
 * before both dotenv.config calls) and defined in `envAfter` was copied by dotenv. A key present
 * before is never classified as copied (dotenv does not override it).
 * @returns {Record<string, string>} copied key -> value
 */
export function classifyBootDotenvCopied(presentBefore, envAfter, keys = BOOT_PROVENANCE_KEYS) {
  const before = presentBefore instanceof Set ? presentBefore : new Set(Array.isArray(presentBefore) ? presentBefore : Object.keys(presentBefore || {}));
  const after = envAfter && typeof envAfter === 'object' ? envAfter : {};
  const out = {};
  for (const key of keys) {
    if (!before.has(key) && typeof after[key] === 'string') out[key] = after[key];
  }
  return out;
}

/** Boot seam: record the dotenv-copied keys (replaces any earlier record). */
export function recordBootDotenvCopied(copied = {}) {
  bootDotenvCopied.clear();
  for (const [key, value] of Object.entries(copied || {})) {
    if (BOOT_PROVENANCE_KEYS.includes(key) && typeof value === 'string') bootDotenvCopied.set(key, value);
  }
}

/** Test seam: forget the boot record. */
export function resetBootDotenvCopied() {
  bootDotenvCopied.clear();
}

/** True when process.env[key] still holds the value the boot dotenv load copied in. */
export function isBootDotenvCopied(key, env = process.env) {
  return bootDotenvCopied.has(key) && env === process.env && process.env[key] === bootDotenvCopied.get(key);
}

/**
 * The opt-in value the server environment defines, for the "already set in the server env"
 * decision: process.env's value unless the boot dotenv load copied it (then undefined); any other
 * env object is taken as-is.
 */
export function serverEnvOptInValue(env = process.env) {
  if (!env || typeof env !== 'object') return undefined;
  if (env === process.env && isBootDotenvCopied(SUBSCRIPTION_OPT_IN_KEY)) return undefined;
  return env[SUBSCRIPTION_OPT_IN_KEY];
}

/**
 * The server-side opt-in decision. With `discountBootCopy` (resolveInitCredential's default path)
 * a process.env value the boot dotenv load copied in is dropped, so the project .env is read as
 * the hooks read it. Otherwise it is isSubscriptionOptInOn on `env` with CLAUDE_PROJECT_DIR set to
 * projectRoot, exactly as before.
 */
export function serverOptInOn({ projectRoot, env = process.env, discountBootCopy = false } = {}) {
  const optInEnv = { ...(env && typeof env === 'object' ? env : {}) };
  if (projectRoot) optInEnv.CLAUDE_PROJECT_DIR = projectRoot;
  else delete optInEnv.CLAUDE_PROJECT_DIR;
  if (discountBootCopy && env === process.env && isBootDotenvCopied(SUBSCRIPTION_OPT_IN_KEY)) {
    delete optInEnv[SUBSCRIPTION_OPT_IN_KEY];
  }
  return Boolean(projectRoot) && isSubscriptionOptInOn(optInEnv);
}

/**
 * Called once from rks_governor_init. With no API key and the opt-in on, probes through the
 * gate's shared probe cache (a fresh hit spawns nothing) and writes the status file, so hooks see
 * a fresh file before the first Governor's research call. Opt-in off: no probe, no file. Never
 * throws; any failure yields credential 'none' with every flow blocked.
 */
export async function resolveInitCredential({ projectRoot, env, gate = null } = {}) {
  try {
    // An explicitly passed env is honored as-is; only the default (process.env) path discounts a
    // boot-dotenv-copied opt-in value.
    const discountBootCopy = env === undefined;
    if (discountBootCopy) env = process.env;
    if (hasAnyApiKey(env)) return { credential: 'api', capabilities: admitFlows({ credential: 'api' }) };
    if (!projectRoot || !serverOptInOn({ projectRoot, env, discountBootCopy })) {
      return { credential: 'none', capabilities: admitFlows({ credential: 'none' }) };
    }
    const g = gate || getDefaultClaudeCliGate();
    const probe = await g.probeCache.get({ parentEnv: env });
    const record = buildStatusRecord(probe, {
      probedAt: typeof g.probeCache.probedAt === 'function' ? g.probeCache.probedAt() : null,
      ttlMs: DEFAULT_PROBE_TTL_MS,
      agentsYamlDigest: agentsYamlDigestFor(projectRoot),
    });
    const statusFile = writeStatusFile(projectRoot, record);
    const researchBackend = resolveAgentBackend('research', projectRoot);
    const agentBackends = Object.fromEntries(ONESHOT_AGENT_KEYS.map((k) => [k, resolveAgentBackend(k, projectRoot)]));
    return {
      credential: 'subscription',
      capabilities: admitFlows({ credential: 'subscription', researchBackend, agentBackends, probe }),
      subscription: { ready: record.ready, reason: record.reason, researchBackend },
      statusFile,
    };
  } catch (err) {
    return { credential: 'none', capabilities: admitFlows({ credential: null }), error: err?.message || String(err) };
  }
}

// ---------------------------------------------------------------------------------------------
// 4. Structured no-API-key refusal (D-3)
// ---------------------------------------------------------------------------------------------

const VERSION_REASONS = new Set(['version_failed', 'version_unparseable', 'version_too_old']);

/** The fix, named for the probe reason (or the transport cause when no probe failed). */
export function subscriptionFixHint({ cause, probeReason } = {}) {
  if (probeReason === 'binary_not_found') {
    return `install Claude Code CLI ${MIN_CLAUDE_VERSION} or later, then run \`claude /login\` with a claude.ai account`;
  }
  if (VERSION_REASONS.has(probeReason)) return `upgrade Claude Code CLI to ${MIN_CLAUDE_VERSION} or later`;
  if (probeReason) return `run \`claude /login\` with a claude.ai subscription account (Claude Code CLI ${MIN_CLAUDE_VERSION} or later)`;
  if (cause === 'rate_limit' || cause === 'cooldown') return 'wait for the subscription rate limit to reset, then retry';
  if (cause === 'busy') return 'retry when the running claude -p calls finish';
  if (cause === 'timeout') return 'raise RKS_LLM_TIMEOUT_MS in the rks MCP server env and restart the MCP server, or reduce the prompt size';
  if (cause === 'auth') return 'run `claude /login` with a claude.ai subscription account';
  if (cause === API_BACKEND_ONLY_CAUSE) return 'this agent has no Claude subscription backend and runs only on the Anthropic API; run the operation directly in a terminal';
  return 'retry, or check `claude auth status`';
}

/**
 * The structured refusal a claude -p path returns when it cannot run and there is no API key to
 * fall back to. fallback is always 'none': nothing was sent to an API.
 */
export function buildSubscriptionRefusal({ subject, cause, probeReason = null, detail = null, retryAfter = null, keyName = 'ANTHROPIC_API_KEY', from = 'claude-cli' } = {}) {
  const what = subject || 'claude-cli';
  const probePart = probeReason ? ` (probe: ${probeReason})` : '';
  const message = `${what} could not run on the Claude subscription: ${cause}${probePart}. No ${keyName} is set, so there is no API fallback and nothing was sent to an API. Fix: ${subscriptionFixHint({ cause, probeReason })}, or set ${keyName}.`;
  return {
    ok: false,
    reason: SUBSCRIPTION_REFUSAL_REASON,
    cause,
    ...(probeReason ? { probeReason } : {}),
    ...(detail && detail !== probeReason ? { detail } : {}),
    fallback: 'none',
    ...(retryAfter ? { retryAfter } : {}),
    error: message,
    message,
    backendRefused: { from, reason: cause, ...(probeReason ? { probeReason } : {}) },
  };
}

/** ISO time the gate's cool-down ends, or null when not cooling down. */
export function retryAfterFor(gate) {
  try {
    if (!gate?.inCooldown?.()) return null;
    const until = gate.state?.().cooldownUntil;
    return Number.isFinite(until) ? new Date(until).toISOString() : null;
  } catch {
    return null;
  }
}
