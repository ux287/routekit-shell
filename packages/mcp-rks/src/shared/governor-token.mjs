import crypto from "crypto";
import fs from "fs";
import path from "path";
import { checkStateAllowed, getNextState, transitionOnResult, isTerminal, classifyChainRefusal, getStates, getStartState } from "./governor-state.mjs";
// backlog.feat.admission-decision-table-decide: admission is decided by the table; the tool lists
// below and checkAllowedTool / checkToolArgs are projections of it.
import { decide, argsRefusal, COMMON_TOOL_NAMES, UNPROTECTED_TOOL_NAMES, DENDRON_WRITE_TOOLS, REATTACHED_OFFRAIL_TOOL_NAMES, REATTACHED_OFFRAIL_ROW_ID } from "./admission-table.mjs";
import { parseFrontmatter } from "./frontmatter.mjs";
// shared -> workflow. Verified acyclic: phases.mjs is a leaf with no imports of its own, and
// governor-token.mjs had no prior workflow/ edge. arch-verdict.mjs is likewise acyclic from
// here: its only import is node:crypto, so it can never reach back into shared/
// (backlog.fix.governor-init-resumes-session-stale-against-story).
import { phaseAllows } from "../workflow/phases.mjs";
import { noteSubjectDigest, noteV1SubjectDigest, noteLegacySubjectDigest, notePreCarveOutSubjectDigest, ARCH_SUBJECT_VERSION } from "../workflow/arch-verdict.mjs";
import { getTelemetryCollector } from "@routekit/telemetry";
// backlog.feat.project-lease-actor-attribution: the project lease lives in its own leaf module
// (it imports nothing from here), so this file carries no lock primitive of its own.
import { releaseLease, refreshLease, resetLeases, setSessionLivenessProbe, verifyLease, LEASE_LOST, leaseListedTokens, REMOTE_IDLE_MS, markLeasePendingStash, reattachOffRailOwner } from "./project-lease.mjs";
import { isLiveRootUnderTest, refuseLiveRootDeletion } from "./live-root-guard.mjs";

// backlog.fix.lease-release-contended-result-discarded-by-callers: a release result is volunteered
// only when it reports contended: true (the rule handlers/governance.mjs applies). A module-local
// const, NOT exported: project-lease.test.mjs pins this file's top-level `export function` list.
const contendedOnly = (r) => (r && r.contended === true ? { ...r } : null);

// Best-effort telemetry for chain-state rejections (backlog.feat.chain-violation-telemetry-server-slice).
// NEVER throws into the caller — a telemetry failure must not block or alter the chain_violation
// return value. Local (non-exported) on purpose. Fires only on the REJECTION path (zero overhead
// on allowed calls). The canonical collector envelope is used (no hand-rolled shape).
function emitChainViolation(session, { blockedTool, flowType, state, violationKind, message, expectedTools } = {}) {
  try {
    getTelemetryCollector().emit("chain.violation", session?.projectId || null, {
      blockedTool,
      flowType: flowType ?? session?.flowType ?? null,
      state: state ?? session?.state ?? null,
      expectedTools: Array.isArray(expectedTools) ? expectedTools : [],
      violationKind,
      problemId: session?.problemId ?? null,
      sessionId: session?.token ?? null,
      message: message ?? null,
    });
  } catch {
    /* best-effort: telemetry must never block the chain */
  }
}

/**
 * Governor session token store with disk persistence.
 *
 * Sessions live in-memory (governorSessions Map) for fast access,
 * with a file-backed persistence layer (.rks/governor-session.json)
 * that survives MCP server process restarts.
 *
 * Lifecycle:
 *   1. Governor calls rks_governor_init → createSession() → persisted to disk
 *   2. Subsequent MCP calls include the token for validation
 *   3. If the server restarts, validateToken() rehydrates from disk
 *   4. endSession() or resetToken() cleans up both memory and disk
 *
 * Phase 1 (state machine): supports multiple concurrent sessions via Map.
 * Each session tracks flowType and allowed tools.
 * Phase 2 (state tracking): sessions track current state and enforce sequencing.
 */

// ── Session TTL ──────────────────────────────────────────────────────
/** Session TTL in milliseconds (30 minutes) */
const MAX_AGE_MS = 30 * 60 * 1000;

/**
 * backlog.fix.refine-noop-escalation-false-positive: how many CONSECUTIVE `refine_apply.noop`
 * results escalate the run. 1 was the old behaviour and terminated healthy builds on a single
 * false positive; 2 means "it happened again after the Governor had a populated skipped-ledger
 * to act on", which is the evidence that the story genuinely cannot converge.
 */
const NOOP_ESCALATION_THRESHOLD = 2;

// ── Session persistence ──────────────────────────────────────────────

/** @type {string|null} Resolved project root for persistence path */
let _projectRoot = null;

// ── Stash cleanup registry ───────────────────────────────────────────
// Maps token → async cleanup function to call on session end.
// Allows callers (e.g. server.mjs) to register a stash pop that fires automatically
// when the session reaches a terminal state.
const _pendingStashCleanup = new Map();

// ── In-flight stash pops ─────────────────────────────────────────────
// Maps token → Promise<{ token, projectId, ok, error }> for a pop that endSession
// has FIRED but that has not settled yet.
//
// endSession is synchronous and has three call sites, none of which can await it
// (advanceStateOnResult alone has 18 callers in server.mjs, and endSession has 64
// references across 14 test files — making it async would convert every one of
// those into a new floating promise, relocating this defect rather than fixing
// it). So the promise is RETAINED here instead of dropped, and awaited once at the
// wire layer via flushPendingStashPops(). Without that, a process exiting straight
// after endSession loses the restore and the user's work stays stashed with
// nothing having reported a failure.
const _pendingStashPops = new Map();

/**
 * Set the project root for session persistence.
 * Must be called before createSession if persistence is desired.
 * @param {string} root - Absolute path to the project root
 */
export function setProjectRoot(root) {
  _projectRoot = root;
}

/**
 * The governor-token session root, or null (backlog.feat.project-lease-actor-attribution §5b).
 * The SINGLE root source for every project-lease operation: init, the rks_agent_research
 * bootstrap, endSession, touchSession and the three guardrails handlers. A plain function exported
 * through the `export { ... }` list at the foot of this file, never a top-level `export function`.
 * @returns {string|null}
 */
function getSessionProjectRoot() {
  return _projectRoot;
}

// backlog.fix.governor-session-identity-process-global — ONE RECORD PER TOKEN.
//
// The old layout was a single slot (.rks/governor-session.json): a second createSession
// overwrote the first's record and ending ANY session deleted whatever was there, so restart
// recovery recovered at most one of N sessions, possibly the wrong one. Records now live at
// .rks/session/governor/<token>.json — .rks/session/ is already gitignored in the child
// templates and this repo. The legacy slot is never written; it is read once as a migration
// source by loadPersistedSession.

/** @returns {string|null} the per-token record directory for the current project root */
function getSessionDir() {
  if (!_projectRoot) return null;
  return path.join(_projectRoot, ".rks", "session", "governor");
}

/** @returns {string|null} the persisted record path for one token */
function getSessionFilePath(token) {
  const dir = getSessionDir();
  if (!dir || !token || !/^[A-Za-z0-9-]+$/.test(String(token))) return null;
  return path.join(dir, `${token}.json`);
}

/** @returns {string|null} the legacy single-slot path (read-only migration source) */
function getLegacySessionFilePath() {
  if (!_projectRoot) return null;
  return path.join(_projectRoot, ".rks", "governor-session.json");
}

/**
 * Persist one session to its own record. Best-effort — failures are silently ignored.
 * @param {GovernorSession} session
 */
function persistSession(session) {
  const filePath = getSessionFilePath(session?.token);
  if (!filePath) return;
  try {
    const dir = path.dirname(filePath);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(filePath, JSON.stringify(session, null, 2));
  } catch { /* best-effort */ }
}

/**
 * The liveness rule for restart recovery and orphaned-guardrail detection: not terminal for its
 * flow, and active within MAX_AGE_MS. concurrentSessions uses it only as a pre-filter; what it
 * counts is narrowed further to CONCURRENT_ACTIVITY_WINDOW_MS (describeOtherSessions,
 * backlog.fix.concurrent-sessions-counts-returned-governors). A persisted record in
 * `executing` is additionally not live (treated as crashed). The in-memory resume path does
 * NOT use this — an idle in-memory Governor still resumes (governor-init resume contract).
 */
function isLiveSession(session, { persisted = false } = {}) {
  if (!session?.token) return false;
  if (session.state && session.flowType && isTerminal(session.flowType, session.state)) return false;
  if (persisted && session.state === "executing") return false;
  // backlog.feat.remote-surface-lane: a remote-lane session uses the shorter REMOTE_IDLE_MS window,
  // so an idle remote persisted record is not rehydrated (and stops counting as live elsewhere).
  const maxAge = session.via === "remote" ? REMOTE_IDLE_MS : MAX_AGE_MS;
  return Date.now() - (session.lastActivity || session.createdAt || 0) <= maxAge;
}

/**
 * A persisted record that isLiveSession rejects only because it is `executing`: not terminal for
 * its flow, and its own activity within MAX_AGE_MS.
 */
function isExecutingOnly(session) {
  if (!session?.token || session.state !== "executing") return false;
  if (session.flowType && isTerminal(session.flowType, session.state)) return false;
  return Date.now() - (session.lastActivity || session.createdAt || 0) <= MAX_AGE_MS;
}

/** Read one record file. @returns {GovernorSession|null} */
function readRecord(filePath) {
  try {
    if (!filePath || !fs.existsSync(filePath)) return null;
    const data = JSON.parse(fs.readFileSync(filePath, "utf8"));
    return data?.token && data?.projectId ? data : null;
  } catch {
    return null;
  }
}

/**
 * Load a persisted session by token. Returns it only when it is live; a terminal, executing
 * or expired record is deleted (only that record) and null returned. Falls back to the legacy
 * single slot once, for sessions persisted before per-token records existed.
 * @param {string} token
 * @returns {GovernorSession|null}
 */
function loadPersistedSession(token) {
  const filePath = getSessionFilePath(token);
  let data = readRecord(filePath);
  let source = filePath;
  if (!data) {
    const legacy = readRecord(getLegacySessionFilePath());
    if (legacy && legacy.token === token) {
      data = legacy;
      source = getLegacySessionFilePath();
    }
  }
  if (!data || data.token !== token) return null;
  if (!isLiveSession(data, { persisted: true })) {
    // backlog.fix.project-lease-executing-holder-and-offrail-retry (1b): a record rejected ONLY
    // because it is `executing` (not terminal, own activity within MAX_AGE_MS) is not resumed or
    // rehydrated, but it is kept and its lease is not released: the lease decides that holder's
    // liveness (a busy Build mid-rks_exec in another process must not lose its lock here).
    if (isExecutingOnly(data)) return null;
    // backlog.fix.offrail-session-token-survives-mcp-restart: a per-token record whose token is the
    // offRailToken of a live off-rail lease is the off-rail owner, idle because off-rail work edits
    // files directly. It is kept and returned live instead of being unlinked with its lease entry.
    // When ownership could not be checked under the lease lock the record is kept and the token is
    // refused this time, so a contended lock can never destroy the owner's record.
    if (source === filePath) {
      const kept = keepOffRailOwnerRecord(data);
      if (kept && kept.hold === true) return null;
      if (kept && kept.session) return kept.session;
    }
    try { fs.unlinkSync(source); } catch { /* ignore */ }
    // backlog.feat.project-lease-actor-attribution: a record judged dead here is gone for good, so
    // its project-lease entry goes with it (otherwise the lease would wait out a grace window for a
    // session record that will never reappear).
    // backlog.fix.lease-release-contended-result-discarded-by-callers: this path returns null, so a
    // release refused by lock contention has no result channel; it is logged (the source already
    // emitted lease.release_contended).
    try {
      const expired = contendedOnly(releaseLease({ projectRoot: _projectRoot, token, reason: "expired" }));
      if (expired) console.error(`[governor-token] contended lease release on dead session record (op expired, holderKey ${expired.holderKey}); the record is removed, the lease entry may outlive it`);
    } catch { /* best-effort */ }
    return null;
  }
  return data;
}

// ── Off-rail owner re-attach (backlog.fix.offrail-session-token-survives-mcp-restart) ──
//
// Plain functions, never a top-level `export function`: several suites bound source windows in this
// file with indexOf("\nexport function"), and project-lease.test.mjs pins that list.
//
// The project lease is the only server-held record that knows a session is off-rail: rks_guardrails_off
// writes the converting token to the holder's offRailToken. A token is re-attached only when it is
// EXACTLY the offRailToken of a live (not orphaned), non-remote off-rail holder, re-checked by
// reattachOffRailOwner under the lease lock. No tool input, caller flag, actor, via, client or problemId
// takes part in the decision. guardrailsDisabled is neither read nor set: nothing in production sets it
// (setGuardrailsDisabled has no caller), and a re-attached session carrying it would be refused its own
// exit (endOffRailSession reports end_blocked) and would restore guardrails when it ends.
//
// A re-attached session (kept or rebuilt) is marked reattachedFromLease. The admission table's
// session.chain.reattached-offrail-exits-only row then refuses it every tool outside
// REATTACHED_OFFRAIL_TOOL_NAMES, so the re-attach restores only the way out of off-rail, never the
// session's full chain authority (chainAdmissionRefusal answers that row with its own body).

/**
 * A per-token record that isLiveSession rejected, whose token owns a live off-rail lease of the same
 * project. Returns { session } (kept: activity refreshed, marked reattachedFromLease so admission limits it to
 * the off-rail exits, persisted, returned live), { hold: true } (an
 * owning holder was seen but the lease lock refused the re-check, or the check threw: keep the record,
 * refuse the token this time, log it with console.error, never the token), or null for every other record, which takes the existing expiry path unchanged. A remote-lane,
 * executing or terminal record is never kept here; validateToken re-attaches its token afresh once the
 * expiry path has removed the record.
 * @param {GovernorSession} data
 * @returns {{ session: GovernorSession } | { hold: true } | null}
 */
function keepOffRailOwnerRecord(data) {
  if (!data?.token || !data.projectId || data.via === "remote" || data.state === "executing") return null;
  if (data.state && data.flowType && isTerminal(data.flowType, data.state)) return null;
  let owner = null;
  try {
    owner = reattachOffRailOwner({ projectRoot: _projectRoot, token: data.token, projectId: data.projectId });
  } catch (e) {
    // A check that failed proves nothing either way: keep the record and refuse the token this time,
    // exactly as for contention, so a throw can never reach the expiry path and destroy the owner's record.
    console.error(`[governor-token] off-rail owner re-attach check failed on idle session record (project ${data.projectId}, ${e?.code ?? e?.name ?? "error"}); the record is kept and the token is refused this time`);
    return { hold: true };
  }
  if (owner && owner.contended === true) {
    console.error(`[governor-token] contended off-rail owner re-attach check on idle session record (project ${data.projectId}); the record is kept and the token is refused this time`);
    return { hold: true };
  }
  if (!owner || owner.reattached !== true) return null;
  const session = { ...data, lastActivity: Date.now(), reattachedFromLease: true };
  persistSession(session);
  return { session };
}

/**
 * validateToken's last resort: the token has no in-memory session and no persisted record, and it is the
 * offRailToken of a live off-rail holder. The session is rebuilt from the lease record alone and
 * persisted: projectId, problemId (the holder's offRailProblemId), flowType (the holder's, else story with
 * a problemId and open without), the holder's actor / via / client / runId, the flow's start state, and
 * guardrailsDisabled false. reattachOffRailOwner has put the token back in the holder's sessions map, so
 * checkLease reports it held off-rail. Returns null, writing nothing, for every other token, when the check
 * is contended or throws (logged with console.error, never the token), and while any
 * record exists for the token (an executing record kept by loadPersistedSession is never overwritten).
 * @param {string} token
 * @returns {GovernorSession|null}
 */
function rehydrateOffRailOwner(token) {
  if (typeof token !== "string" || !/^[A-Za-z0-9-]+$/.test(token)) return null;
  if (readRecord(getSessionFilePath(token))) return null;
  let owner = null;
  try {
    owner = reattachOffRailOwner({ projectRoot: _projectRoot, token });
  } catch (e) {
    console.error(`[governor-token] off-rail owner re-attach check failed with no session record (${e?.code ?? e?.name ?? "error"}); nothing is written and the token is refused this time`);
    return null;
  }
  if (owner && owner.contended === true) {
    console.error("[governor-token] contended off-rail owner re-attach check with no session record; nothing is written and the token is refused this time");
    return null;
  }
  if (!owner || owner.reattached !== true || !owner.projectId) return null;
  const flowType = owner.flowType || (owner.problemId ? "story" : "open");
  const now = Date.now();
  const session = {
    token,
    projectId: owner.projectId,
    flowType,
    sessionType: flowType,
    problemId: owner.problemId ?? null,
    state: getStartState(flowType),
    guardrailsDisabled: false,
    createdAt: now,
    lastActivity: now,
    toolCallCounts: {},
    consecutiveNoopCounts: {},
    actor: owner.actor ?? null,
    via: owner.via ?? null,
    client: owner.client ?? null,
    runId: owner.runId ?? null,
    role: null,
    reattachedFromLease: true,
  };
  persistSession(session);
  return session;
}

/** Every persisted record under the current project root (read-only; no cleanup). */
function listPersistedSessions() {
  const dir = getSessionDir();
  if (!dir || !fs.existsSync(dir)) return [];
  const out = [];
  try {
    for (const name of fs.readdirSync(dir)) {
      if (!name.endsWith(".json")) continue;
      const rec = readRecord(path.join(dir, name));
      if (rec) out.push(rec);
    }
  } catch { /* best-effort */ }
  return out;
}

/**
 * Remove the persisted record for ONE token — never another session's.
 * @param {string} token
 */
function removePersistedSession(token) {
  const filePath = getSessionFilePath(token);
  if (!filePath) return;
  try {
    if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
  } catch { /* best-effort */ }
}

/** Remove every persisted governor record (and the legacy slot) for the project root. */
function removeAllPersistedSessions() {
  if (isLiveRootUnderTest(_projectRoot)) refuseLiveRootDeletion("governor session records", getSessionDir());
  const dir = getSessionDir();
  try {
    if (dir && fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
  } catch { /* best-effort */ }
  const legacy = getLegacySessionFilePath();
  try {
    if (legacy && fs.existsSync(legacy)) fs.unlinkSync(legacy);
  } catch { /* best-effort */ }
}

// ── Dead-record sweep (backlog.fix.governor-session-records-never-swept) ──
//
// Plain functions exported through the trailing `export { ... }` list, never a top-level
// `export function`: several suites bound source windows in this file with
// indexOf("\nexport function").

/** Margin past MAX_AGE_MS that covers the touchSession persistence lag (persisted lastActivity lags). */
const SESSION_SWEEP_THRESHOLD_MS = 4 * MAX_AGE_MS;
/** Per-call cap on successful removals, so one init never blocks on an unbounded directory. */
const SESSION_SWEEP_MAX_REMOVALS = 200;

/** @returns {string|null} the sweep audit log path (outside the record directory) */
function getSessionSweepAuditPath() {
  if (!_projectRoot) return null;
  return path.join(_projectRoot, ".rks", "session", "governor-sweep.jsonl");
}

/**
 * The "provably dead" predicate. A record is dead only when ALL hold: it is not in the in-memory
 * session map; its token is not listed by any project-lease holder (live or not, disk or memory);
 * and it is terminal for its flow or its max(lastActivity, createdAt) is older than
 * SESSION_SWEEP_THRESHOLD_MS. Fails closed: a missing token/projectId, or a lease-token argument
 * that is not a Set, is never dead.
 * @returns {"terminal"|"aged"|null} the matching rule, or null when the record is not provably dead
 */
function provablyDeadRule(rec, { leaseTokens, now = Date.now() } = {}) {
  if (!rec || typeof rec !== "object" || !rec.token || !rec.projectId) return null;
  if (!(leaseTokens instanceof Set)) return null;
  if (governorSessions.has(rec.token)) return null;
  if (leaseTokens.has(rec.token)) return null;
  if (rec.state && rec.flowType && isTerminal(rec.flowType, rec.state)) return "terminal";
  const last = Math.max(Number(rec.lastActivity) || 0, Number(rec.createdAt) || 0);
  if (now - last > SESSION_SWEEP_THRESHOLD_MS) return "aged";
  return null;
}

/** @returns {boolean} whether the record is provably dead (see provablyDeadRule) */
function isProvablyDeadRecord(rec, { leaseTokens, now = Date.now() } = {}) {
  return provablyDeadRule(rec, { leaseTokens, now }) !== null;
}

/** One governor.session_sweep summary event. Best-effort. */
function emitSessionSweepTelemetry(result) {
  try {
    getTelemetryCollector().emit("governor.session_sweep", null, { ...result, pid: process.pid });
  } catch { /* best-effort */ }
}

/**
 * Remove provably dead governor session records under the current project root. Bounded
 * (SESSION_SWEEP_MAX_REMOVALS successful unlinks per call), audited (one JSON line per removal in
 * .rks/session/governor-sweep.jsonl) and fail-closed: unparseable, incomplete or misnamed records
 * are kept and counted as skipped, and the sweep refuses outright while an off-rail session may be
 * live. Never touches the legacy .rks/governor-session.json slot and never releases a lease.
 * @returns {object} success { ran: true, removed, skipped, failed, capped, refused: null },
 *   refusal { ran: false, refused, reason, removed: 0 }, or { ran: false, reason: "no_project_root" }.
 *   refused is one of live_root_under_test (VITEST set and the root is the live repository root;
 *   checked first, non-throwing), hooks_bak, guard_state or open_offrail_session.
 */
function sweepDeadSessionRecords({ now = Date.now() } = {}) {
  const root = _projectRoot;
  if (!root) return { ran: false, reason: "no_project_root" };

  const refuse = (refused, reason) => {
    const result = { ran: false, refused, reason, removed: 0 };
    emitSessionSweepTelemetry(result);
    return result;
  };
  if (isLiveRootUnderTest(root)) {
    return refuse("live_root_under_test", "sweep refused: the project root is the live repository root and VITEST is set");
  }
  if (fs.existsSync(path.join(root, ".routekit", "hooks.bak"))) {
    return refuse("hooks_bak", "sweep refused: .routekit/hooks.bak exists, so an off-rail session may be live");
  }
  const guard = readOffRailGuardState(root);
  if (guard.exists && (guard.unparseable || guard.active !== true)) {
    return refuse("guard_state", guard.unparseable
      ? "sweep refused: guard state .rks/guardrails-state.json is unparseable"
      : "sweep refused: guard state .rks/guardrails-state.json does not read active === true, so an off-rail session may be live");
  }
  const open = findOpenOffRailSession(root);
  if (open) {
    return refuse("open_offrail_session", `sweep refused: open off-rail session ${open.sessionId} in .rks/guardrails-off-sessions.jsonl`);
  }

  const result = { ran: true, removed: 0, skipped: 0, failed: 0, capped: false, refused: null };
  const dir = getSessionDir();
  if (!dir || !fs.existsSync(dir)) return result;

  const leaseTokens = leaseListedTokens(root);
  let names;
  try {
    names = fs.readdirSync(dir).filter((n) => n.endsWith(".json")).sort();
  } catch {
    return result;
  }
  const auditPath = getSessionSweepAuditPath();

  for (const name of names) {
    if (result.removed >= SESSION_SWEEP_MAX_REMOVALS) {
      result.capped = true;
      break;
    }
    const filePath = path.join(dir, name);
    let rec;
    try {
      rec = JSON.parse(fs.readFileSync(filePath, "utf8"));
    } catch {
      result.skipped++;
      continue;
    }
    if (!rec || typeof rec !== "object" || !rec.token || !rec.projectId || name !== `${rec.token}.json`) {
      result.skipped++;
      continue;
    }
    const rule = provablyDeadRule(rec, { leaseTokens, now });
    if (!rule) continue;
    try {
      fs.unlinkSync(filePath);
    } catch (e) {
      if (e && e.code === "ENOENT") result.skipped++; // already_gone: another process won the race
      else result.failed++;
      continue;
    }
    result.removed++;
    try {
      fs.appendFileSync(auditPath, JSON.stringify({
        token: rec.token,
        projectId: rec.projectId,
        flowType: rec.flowType ?? null,
        state: rec.state ?? null,
        problemId: rec.problemId ?? null,
        lastActivity: rec.lastActivity ?? null,
        createdAt: rec.createdAt ?? null,
        rule,
        sweptAt: new Date(now).toISOString(),
        pid: process.pid,
      }) + "\n");
    } catch { /* best-effort */ }
  }

  if (result.removed > 0 || result.failed > 0 || result.skipped > 0) emitSessionSweepTelemetry(result);
  return result;
}

// ── Governor Sessions Map ───────────────────────────────────────────

/**
 * @typedef {Object} GovernorSession
 * @property {string} token - The session token
 * @property {string} projectId - Project this session is bound to
 * @property {'story'|'open'|'qa'|'ship'} flowType - Flow type (explicit or inferred)
 * @property {'story'|'open'|'qa'|'ship'} sessionType - Session type (same as flowType, exposed for convenience)
 * @property {string|null} problemId - Backlog story ID (null for open flow)
 * @property {string} state - Current state in the state machine
 * @property {number} createdAt - Timestamp of session creation
 * @property {number} lastActivity - Timestamp of last tool call
 * @property {'research'|null} [role] - Init-declared open-flow session role (null when absent)
 */

/** @type {Map<string, GovernorSession>} */
const governorSessions = new Map();

// ── Flow-type tool sets (redirect metadata) ─────────────────────────
//
// backlog.feat.assert-tool-allowed-wire-or-delete: STORY_FLOW_TOOLS, OPEN_FLOW_TOOLS and
// OPS_FLOW_TOOLS ADMIT NOTHING. Admission is decided by the admission table (admission-table.mjs,
// whose per-state chain rows replaced the per-state tables in governor-state.mjs). The only reader of these sets is isOpsOnlyTool, which uses them
// to choose the redirect text of an unauthorized response. Adding a tool here grants no access.

/**
 * Tools of the story-based flow (refine → plan → exec → ship). Redirect metadata only.
 */
export const STORY_FLOW_TOOLS = new Set([
  'rks_refine',
  'rks_refine_apply',
  'rks_agent_research',
  'rks_agent_external_research',
  'rks_exhaustive_search',
  'rks_agent_git',
  'rks_agent_visual',
  'rks_plan',
  'rks_plan_review',
  'rks_plan_ready',
  'rks_exec',
  'rks_exec_abort',
  // rks_ship removed — protected; admitted only by the story-flow state machine (executed)
  'rks_preflight',
  'rks_analyze',
  'rks_agent_dendron',
  // Dendron tools (first admitted for the retired Build-time decompose path; narrowing this
  // admission is tool-allowlist policy, deferred to the decision-table work)
  'dendron_create_note',
  'dendron_edit_note',
  'dendron_read_note',
  'dendron_update_field',
  'dendron_update_fields',
]);

/**
 * Tools of the open/notes flow (research → create/edit notes). Redirect metadata only.
 */
export const OPEN_FLOW_TOOLS = new Set([
  'rks_agent_research',
  'rks_agent_external_research',
  // rks_fetch_raw is a research-governor toolbox member: same open-flow paths as
  // external_research. Registered + PROTECTED (network egress → default-deny
  // allowlist), so it needs an explicit flow-allowlist entry to be reachable.
  // Open flow ONLY — story/ops flows intentionally excluded (see governor-state.mjs).
  'rks_fetch_raw',
  'rks_exhaustive_search',
  'rks_agent_recovery',
  'rks_agent_git',
  'rks_agent_visual',
  'rks_agent_dendron',
  'dendron_create_note',
  'dendron_edit_note',
  'dendron_read_note',
  'dendron_update_field',
  'dendron_update_fields',
  // backlog.feat.dendron-rename-note-wikilinks: open flow ONLY (not STORY_FLOW_TOOLS); the
  // per-state admission lives in governor-state.mjs OPEN_STATES.
  'dendron_rename_note',
  // backlog.feat.remote-inbox-owner-review: owner-side inbox review, open flow ONLY (not
  // STORY_FLOW_TOOLS); per-state admission in governor-state.mjs OPEN_STATES (init, writing).
  'rks_inbox_review',
  // backlog.feat.arch-verdict-monotone-ledger: ARCH inits with no problemId, so
  // it runs the OPEN flow. Without this entry the verdict call returns
  // chain_violation and ARCH can record a verdict by no path at all.
  'rks_arch_verdict',
  'rks_preflight',
  // backlog.fix.governor-state-tool-admission-gaps (Instance 2, Layer 2): PO and ARCH run the
  // open flow, so readiness was observable only by a story-flow (Build) Governor. Layer 3
  // admits it in concern-separating, test-file-scanning and writing (governor-state.mjs).
  // The server's rks_plan_ready handler runs the probe READ-ONLY for any non-story session
  // (isPlanReadyReadOnly in server/plan-ready.mjs), so admission here opens no phase write.
  'rks_plan_ready',
]);

/**
 * Tools of the ops flow (runtime command execution — no plan/exec cycle). Redirect metadata only.
 * For operational tasks like checking balances, scanning signals, running scripts.
 */
export const OPS_FLOW_TOOLS = new Set([
  'rks_agent_run',
  'rks_agent_git',
  'rks_agent_research',
  'rks_agent_external_research',
  'rks_exhaustive_search',
  'rks_agent_recovery',
  'rks_project_get',
  'rks_preflight',
  'rks_telemetry_query',
  'rks_telemetry_report',
  'rks_rag_query',
  'rks_release',
  'rks_promote',
  'rks_sync_staging',
  'rks_tag',
  'rks_checkout',
  'rks_branch_delete',
  'dendron_read_note',
]);

/**
 * Tools always allowed regardless of flow type. A projection of the admission table's list
 * (admission-table.mjs COMMON_TOOL_NAMES, where each membership is explained).
 */
export const COMMON_TOOLS = new Set(COMMON_TOOL_NAMES);

// ── Legacy singleton (kept for backward compat during transition) ───

/** @type {string | null} */
let _activeToken = null;

/** @type {string | null} */
let _sessionId = null;

// ── Story 1: Core token CRUD ────────────────────────────────────────

/**
 * Generate a cryptographically random session token.
 * Optionally binds the token to a session ID for scoping.
 * @param {string} [sessionId] - Optional session identifier to bind to this token
 * @returns {string} A UUID v4 token
 */
export function generateToken(sessionId) {
  if (sessionId) {
    _sessionId = sessionId;
  }
  return crypto.randomUUID();
}

/**
 * Store the active session token in memory.
 * @param {string} token
 */
export function setToken(token) {
  _activeToken = token;
}

/**
 * Retrieve the current session token.
 * @returns {string | null} The active token, or null if not initialized
 */
export function getToken() {
  return _activeToken;
}

/**
 * Validate a provided token against the stored session token.
 * Also checks the governorSessions Map.
 * @param {string} provided - The token to validate
 * @returns {boolean} True if the provided token matches a valid session
 */
export function validateToken(provided) {
  if (!provided) return false;
  // backlog.feat.remote-surface-lane: a remote-lane in-memory session idle past REMOTE_IDLE_MS is
  // refused here, BEFORE the Map and the legacy _activeToken checks can accept it.
  const _mem = governorSessions.get(provided);
  if (_mem && _mem.via === "remote" && Date.now() - (_mem.lastActivity || _mem.createdAt || 0) > REMOTE_IDLE_MS) return false;
  // Check sessions Map first (Phase 1 path)
  if (governorSessions.has(provided)) return true;
  // Legacy singleton fallback
  if (_activeToken && _activeToken === provided) return true;
  // Disk rehydration: if token not in memory, try loading from persisted session.
  // This handles MCP server process restarts during a Governor chain.
  const persisted = loadPersistedSession(provided);
  if (persisted && persisted.token === provided) {
    // Rehydrate into memory
    governorSessions.set(persisted.token, persisted);
    _activeToken = persisted.token;
    _sessionId = persisted.projectId;
    return true;
  }
  // backlog.fix.offrail-session-token-survives-mcp-restart: no live record (a restart after the record
  // was removed, or the owner ended its session while the project stayed off-rail). Only the
  // offRailToken of a live off-rail lease is re-attached; every other token is refused as before.
  const owner = rehydrateOffRailOwner(provided);
  if (owner) {
    governorSessions.set(owner.token, owner);
    _activeToken = owner.token;
    _sessionId = owner.projectId;
    return true;
  }
  return false;
}

/**
 * backlog.feat.remote-surface-lane-isolation: token validity for the REMOTE lane. The session record the
 * token names (in memory, else its persisted record read without side effects) must carry via === "remote"; only then is
 * validateToken consulted. The via check runs first so a non-remote token is never rehydrated into
 * memory nor accepted through the legacy _activeToken fallback by a remote-lane call. A plain function exported
 * through the trailing `export { ... }` list, never a top-level `export function` (project-lease.test.mjs pins the
 * top-level `export function` names, not this list).
 * @param {string} provided
 * @returns {boolean}
 */
function validateRemoteToken(provided) {
  if (!provided) return false;
  // Side-effect-free resolve: NOT loadPersistedSession (it unlinks a dead record and releases its lease)
  // and no legacy-slot fallback (that slot predates via). A remote-lane check never mutates another
  // lane's session record or lease.
  const record = governorSessions.get(provided) || readRecord(getSessionFilePath(provided));
  if (!record || record.token !== provided || record.via !== "remote") return false;
  return validateToken(provided);
}

// ── Story 2: Token scope & reset ────────────────────────────────────

/**
 * Clear both the active token and session binding.
 * Also clears all governor sessions.
 * Used when a Governor session ends or needs to be recycled.
 */
export function resetToken() {
  _activeToken = null;
  _sessionId = null;
  governorSessions.clear();
  // backlog.feat.project-lease-actor-attribution: lease records go with the session records, so no
  // holder outlives the sessions it was keyed on.
  resetLeases({ projectRoot: _projectRoot });
  removeAllPersistedSessions();
}

// ── Phase 1: Session management ─────────────────────────────────────

/**
 * Create a new governor session with flowType inference or explicit override.
 *
 * flowType resolution (in priority order):
 *   1. Explicit flowType param → use as-is
 *   2. problemId provided → 'story'
 *   3. Neither → 'open'
 *
 * @param {{ projectId: string, problemId?: string, flowType?: 'story'|'open'|'qa'|'ship'|'ops', initialState?: string }} opts
 *   initialState (backlog.fix.story-ship-unreachable-from-fresh-session): optional starting chain
 *   state, default getStartState(flowType). Honoured only when it names a state of getStates(flowType);
 *   any other value falls back to getStartState(flowType). Its only production caller is handleGovernorInit.
 *   token, actor, via, client, runId, lease (backlog.feat.project-lease-actor-attribution §6):
 *   optional. token is the id under which handleGovernorInit / the rks_agent_research bootstrap
 *   already acquired the project lease (acquire precedes creation, so a refusal mints nothing);
 *   absent, a fresh one is generated. actor/via/client/runId are persisted on the record and
 *   carried in the governor.init payload with the lease mode and holderKey. A session created
 *   without going through acquireLease holds no lease.
 *   role (backlog.fix.open-flow-research-session-backlog-create-gate): optional init-declared
 *   session role ('research'), stored on the record (null when absent) and persisted with it.
 * @returns {{ token: string, flowType: string, session: GovernorSession }}
 */
export function createSession({ projectId, problemId, flowType: explicitFlowType, initialState, token: presetToken, actor = null, via = null, client = null, runId = null, lease = null, role = null }) {
  const token = typeof presetToken === 'string' && /^[A-Za-z0-9-]+$/.test(presetToken) ? presetToken : crypto.randomUUID();
  const flowType = explicitFlowType || (problemId ? 'story' : 'open');
  const now = Date.now();
  const flowStates = getStates(flowType) || {};
  const startState = typeof initialState === 'string'
    && Object.prototype.hasOwnProperty.call(flowStates, initialState)
    ? initialState
    : getStartState(flowType);

  /** @type {GovernorSession} */
  const session = {
    token,
    projectId,
    flowType,
    sessionType: flowType,
    problemId: problemId || null,
    state: startState,
    guardrailsDisabled: false,
    createdAt: now,
    lastActivity: now,
    toolCallCounts: {},
    // backlog.fix.refine-noop-escalation-false-positive: consecutive-no-op streaks, keyed by
    // result key. Drives escalate-on-repeat in `advanceStateOnResult`; reset by any other result.
    consecutiveNoopCounts: {},
    // backlog.feat.project-lease-actor-attribution §6: self-reported attribution, not authentication.
    actor: actor ?? null,
    via: via ?? null,
    client: client ?? null,
    runId: runId ?? null,
    // backlog.fix.open-flow-research-session-backlog-create-gate: init-declared session role
    // (self-reported, like actor). 'research' makes openBacklogCreateRefusal refuse backlog.*
    // creates for this open session regardless of the PO chain traversed. null when absent.
    role: role ?? null,
  };

  governorSessions.set(token, session);
  // Also set legacy singleton for backward compat
  _activeToken = token;
  _sessionId = projectId;
  // Persist to disk for server restart recovery
  persistSession(session);

  // Emit governor.init lifecycle event (best-effort). backlog.feat.project-lease-actor-attribution:
  // the payload also carries actor, via, client, runId, leaseMode and holderKey.
  const initAttribution = { actor: session.actor, via: session.via, client: session.client, runId: session.runId, leaseMode: lease?.mode ?? null, holderKey: lease?.holderKey ?? null };
  try {
    const collector = getTelemetryCollector();
    collector.emit("governor.init", projectId, { projectId, flowType, sessionId: token, ...initAttribution });
  } catch (e) { /* telemetry is best-effort */ }

  return { token, flowType, session };
}

/**
 * Retrieve a governor session by token.
 * @param {string} token
 * @returns {GovernorSession|null}
 */
export function getSession(token) {
  return governorSessions.get(token) || null;
}

/**
 * Record how a stash auto-pop settled.
 *
 * A PLAIN function, deliberately not exported: several suites bound a source
 * window with `src.indexOf("\nexport function", start + 1)` over this file, and a
 * new top-level `export function` would truncate one of those windows. See the
 * note above `resolveStoryPhase`.
 *
 * Emits the raw event name rather than an EventTypes constant, matching the
 * `governor.init` emit above — that event is likewise absent from the registry in
 * packages/telemetry/src/types.mjs, and nothing consumes EventTypes to gate or
 * classify an emit. Registry reconciliation is owned by
 * backlog.fix.unknown-telemetry-events.
 *
 * Best-effort: telemetry must never be able to fail a stash restore.
 */
function emitStashPopOutcome(projectId, payload) {
  try {
    getTelemetryCollector().emit("governor.stash_pop", projectId, payload);
  } catch { /* telemetry is best-effort */ }
}

/**
 * End a specific governor session.
 *
 * backlog.feat.project-lease-actor-attribution §4/§4a (Carrier): releases the token from its
 * project-lease holder through ONE releaseLease call and returns that call's result unchanged
 * ({ released, holderKey, remaining?, store }), or null when there was no session or the session
 * held no lease. The release never touches the off-rail active-scope file or any guard-state file.
 * @param {string} token
 * @returns {object|null}
 */
export function endSession(token) {
  const session = governorSessions.get(token);
  let lease = null;
  if (session) {
    try {
      lease = releaseLease({ projectRoot: _projectRoot, token, reason: 'session_end' });
    } catch (e) {
      console.error(`[governor-token] project lease release failed on session end: ${e?.message ?? e}`);
    }
  }
  if (session?.guardrailsDisabled) {
    const restored = restoreGuardrails({ component: "endSession", sessionId: token, projectId: session.projectId ?? null });
    if (restored) {
      console.error('[governor-token] Auto-restored guardrails on session end');
    }
  }
  // Auto-pop any pending stash registered for this session
  if (_pendingStashCleanup.has(token)) {
    const cleanupFn = _pendingStashCleanup.get(token);
    _pendingStashCleanup.delete(token);
    if (session?.pendingStash) {
      console.error('[governor-token] Auto-popping pending stash on session end');
      // CAPTURED HERE, while the session is still live. The pop settles AFTER the
      // session is dropped from the registry below, so a flush-time lookup by
      // token returns null; and the module-level `_projectRoot` is a singleton
      // reflecting the last setProjectRoot call, not necessarily this session's
      // project. session.projectId is the same value the summary emit below
      // already reads.
      //
      // NB: this comment deliberately avoids writing the registry-delete call or
      // the summary event name as literals — a source-text assertion in
      // tests/unit/session-tool-telemetry.test.mjs locates them by indexOf and
      // would match the prose instead of the code.
      const projectId = session.projectId ?? null;
      // RETAINED, not dropped. The outcome reflects how the pop SETTLED, never
      // merely that it was fired.
      const popPromise = Promise.resolve()
        .then(() => cleanupFn())
        .then(() => {
          emitStashPopOutcome(projectId, { token, ok: true });
          return { token, projectId, ok: true, error: null };
        })
        .catch((e) => {
          const error = e?.message ?? String(e);
          console.error('[governor-token] Stash auto-pop failed:', error);
          emitStashPopOutcome(projectId, { token, ok: false, error });
          return { token, projectId, ok: false, error };
        });
      _pendingStashPops.set(token, popPromise);
    }
  }
  // Emit tool_summary before removing session data
  try {
    if (session) {
      const collector = getTelemetryCollector();
      collector.emit("governor.tool_summary", session.projectId, {
        sessionId: token,
        projectId: session.projectId,
        flowType: session.flowType,
        toolCallCounts: session.toolCallCounts || {},
        durationMs: Date.now() - (session.createdAt || Date.now()),
      });
    }
  } catch (e) { /* telemetry is best-effort */ }

  governorSessions.delete(token);
  if (_activeToken === token) {
    _activeToken = null;
    _sessionId = null;
  }
  removePersistedSession(token);
  return lease ?? null;
}

/**
 * Await every stash auto-pop that endSession has fired but not yet settled.
 *
 * PLACEMENT IS CONSTRAINED, and the constraint is load-bearing. This declaration
 * sits immediately after `endSession` and before `setGuardrailsDisabled`. It MUST
 * NOT be moved between `checkAllowedTool` and `advanceState`: two suites that this
 * story does not edit — tests/unit/research-agent-self-bootstrap.test.mjs (:85,
 * :92, :104) and tests/unit/wire-classify-chain-refusal.test.mjs (:199) — bound a
 * window over exactly that span with `indexOf("\nexport function", start + 1)`,
 * and `export async function` is invisible to that delimiter. A declaration placed
 * inside the span would silently over-extend both windows: their assertions would
 * still pass, while no longer measuring the function they name. A test-level
 * placement guard pins this so a future move reddens CI instead.
 *
 * Returns the settled outcomes so a caller can report a failed restore rather than
 * discovering it from stderr. Resolves to [] when nothing was pending.
 *
 * @returns {Promise<Array<{token: string, projectId: string|null, ok: boolean, error: string|null}>>}
 */
export async function flushPendingStashPops() {
  if (_pendingStashPops.size === 0) return [];
  const inFlight = [..._pendingStashPops.values()];
  // Cleared BEFORE the await: an endSession that fires during the await registers
  // into an empty map and is picked up by the next flush, rather than being
  // dropped by a clear that runs afterwards.
  _pendingStashPops.clear();
  return Promise.all(inFlight);
}

/**
 * Mark guardrails as disabled for a session.
 * @param {string} token
 * @param {boolean} [disabled=true]
 */
export function setGuardrailsDisabled(token, disabled = true) {
  const session = governorSessions.get(token);
  if (session) {
    session.guardrailsDisabled = disabled;
    // Persisted so the flag survives an MCP restart (backlog.fix.governor-session-identity-process-global).
    persistSession(session);
  }
}

// ── hooks.bak provenance + off-rail record (backlog.fix.offrail-hooks-bak-orphan-restore-fail-closed) ──
//
// NON-EXPORTED plain functions on purpose: several suites bound source windows in this file with
// indexOf("\nexport function"); a plain `function` is invisible to that delimiter.
//
// The provenance record shape is shared with server/guardrails-audit.mjs: it lives in
// .rks/guardrails-off-sessions.jsonl, carries the discriminator kind "hooks_bak_provenance", and
// NEVER carries problemId, startedAt, endedAt or aborted (readers that merge the log by sessionId
// skip marked lines; commit-story-index keys only lines with a problemId).
const HOOKS_BAK_PROVENANCE_KIND = "hooks_bak_provenance";
const OFF_RAIL_GUARD_STATE_REL = path.join(".rks", "guardrails-state.json");
const OFF_RAIL_SESSION_LOG_REL = path.join(".rks", "guardrails-off-sessions.jsonl");

/**
 * Read the off-rail guard state WITHOUT the fail-open default readGuardState uses.
 * @returns {{exists: boolean, unparseable: boolean, active: *, sessionId: string|null}}
 */
function readOffRailGuardState(projectRoot) {
  const p = path.join(projectRoot, OFF_RAIL_GUARD_STATE_REL);
  if (!fs.existsSync(p)) return { exists: false, unparseable: false, active: undefined, sessionId: null };
  try {
    const parsed = JSON.parse(fs.readFileSync(p, "utf8"));
    const obj = parsed && typeof parsed === "object" ? parsed : {};
    return { exists: true, unparseable: false, active: obj.active, sessionId: typeof obj.sessionId === "string" ? obj.sessionId : null };
  } catch {
    return { exists: true, unparseable: true, active: undefined, sessionId: null };
  }
}

/**
 * Find an OPEN off-rail session (start entry with no matching end) in the session log.
 * Mirrors getActiveSession in guardrails-audit.mjs (not exported there), including the skip of
 * provenance-marked lines so a provenance record can neither open nor close a session.
 */
function findOpenOffRailSession(projectRoot) {
  const p = path.join(projectRoot, OFF_RAIL_SESSION_LOG_REL);
  if (!fs.existsSync(p)) return null;
  let lines;
  try {
    lines = fs.readFileSync(p, "utf8").split("\n").filter(Boolean);
  } catch {
    return null;
  }
  const sessions = new Map();
  for (const line of lines) {
    let entry;
    try { entry = JSON.parse(line); } catch { continue; }
    if (!entry || typeof entry !== "object" || !entry.sessionId) continue;
    if (entry.kind === HOOKS_BAK_PROVENANCE_KIND) continue;
    sessions.set(entry.sessionId, { ...(sessions.get(entry.sessionId) || {}), ...entry });
  }
  let latest = null;
  for (const s of sessions.values()) {
    if (s.startedAt && !s.endedAt) {
      if (!latest || new Date(s.startedAt) > new Date(latest.startedAt)) latest = s;
    }
  }
  return latest;
}

/**
 * Append a hooks.bak removal provenance record to the session log (creating .rks first) and emit
 * a telemetry event carrying the same fields. Best-effort: never throws into the caller.
 * @returns {object|null} the record as written, or null if it could not be written
 */
function recordHooksBakProvenance(projectRoot, { component, sessionId = null, reason, projectId = null } = {}) {
  const record = {
    kind: HOOKS_BAK_PROVENANCE_KIND,
    component: component || "governor-token",
    sessionId: typeof sessionId === "string" ? sessionId : null,
    pid: process.pid,
    timestamp: new Date().toISOString(),
    reason: reason || "hooks.bak removed",
  };
  let written = null;
  try {
    const logPath = path.join(projectRoot, OFF_RAIL_SESSION_LOG_REL);
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
    fs.appendFileSync(logPath, JSON.stringify(record) + "\n");
    written = record;
  } catch (e) {
    console.warn(`[governor-token] Failed to record hooks.bak provenance: ${e.message}`);
  }
  try {
    getTelemetryCollector().emit("guardrails.hooks_bak_removed", projectId, {
      component: record.component,
      sessionId: record.sessionId,
      pid: record.pid,
      timestamp: record.timestamp,
      reason: record.reason,
    });
  } catch { /* telemetry is best-effort */ }
  return written;
}

/**
 * Move hooks.bak back to hooks and record provenance for the removal.
 * @returns {{restored: boolean, provenance: object|null}}
 */
function restoreGuardrailsWithProvenance(context = {}) {
  if (!_projectRoot) return { restored: false, provenance: null };
  const hooksDir = path.join(_projectRoot, '.routekit', 'hooks');
  const bakDir = path.join(_projectRoot, '.routekit', 'hooks.bak');
  if (!fs.existsSync(bakDir)) return { restored: false, provenance: null };
  try {
    if (fs.existsSync(hooksDir)) {
      fs.rmSync(hooksDir, { recursive: true });
    }
    fs.renameSync(bakDir, hooksDir);
  } catch (e) {
    console.warn(`[governor-token] Failed to restore guardrails: ${e.message}`);
    return { restored: false, provenance: null };
  }
  const provenance = recordHooksBakProvenance(_projectRoot, {
    component: context.component || "restoreGuardrails",
    sessionId: context.sessionId ?? null,
    reason: context.reason || "restoreGuardrails renamed hooks.bak back to .routekit/hooks",
    projectId: context.projectId ?? null,
  });
  return { restored: true, provenance };
}

/**
 * Restore guardrails by moving hooks.bak back to hooks.
 * Writes a provenance record (session log + telemetry) for the hooks.bak removal.
 * @param {{component?: string, sessionId?: string|null, reason?: string, projectId?: string|null}} [context]
 * @returns {boolean} true if restored, false if no-op
 */
export function restoreGuardrails(context = {}) {
  return restoreGuardrailsWithProvenance(context).restored;
}

/**
 * Detect orphaned guardrails (hooks.bak exists but no off-rail session owns it).
 *
 * Fail closed: hooks.bak is KEPT when EITHER the guard state file exists and does not parse to
 * `active === true` (active=false, any other value, or unparseable), OR the session log has an
 * open session. Governor-session liveness alone is never sufficient evidence of an orphan.
 *
 * Called bare it returns a boolean. Called with `{ outcome: true }` it returns
 * `{ restored, reason, provenance }`.
 * @param {{outcome?: boolean, projectId?: string|null, caller?: string}} [options]
 * @returns {boolean|{restored: boolean, reason: string, provenance: object|null}}
 */
export function detectOrphanedGuardrails(options = {}) {
  const wantOutcome = options?.outcome === true;
  const done = (o) => (wantOutcome ? o : o.restored);
  const kept = (reason) => done({ restored: false, reason, provenance: null });
  if (!_projectRoot) return kept("no project root set");
  const bakDir = path.join(_projectRoot, '.routekit', 'hooks.bak');
  if (!fs.existsSync(bakDir)) return kept("no hooks.bak present");
  // The off-rail record decides first: the guard state file, then the session log.
  const guard = readOffRailGuardState(_projectRoot);
  if (guard.exists && guard.unparseable) {
    return kept(
      "hooks.bak kept: guard state file .rks/guardrails-state.json is unparseable (could not be parsed as JSON), " +
      "so whether an off-rail session is live is unknown. rks_guardrails_on will read it as 'already on'. " +
      "Recovery: rewrite .rks/guardrails-state.json as valid JSON with \"active\": false, then run rks_guardrails_on to restore the hooks from hooks.bak."
    );
  }
  if (guard.exists && guard.active !== true) {
    return kept(
      `hooks.bak kept: guard state .rks/guardrails-state.json records active=${JSON.stringify(guard.active ?? null)}` +
      `${guard.sessionId ? ` (off-rail session ${guard.sessionId})` : ""}. Run rks_guardrails_on to end the off-rail session and restore the hooks.`
    );
  }
  const openSession = findOpenOffRailSession(_projectRoot);
  if (openSession) {
    return kept(
      `hooks.bak kept: open off-rail session ${openSession.sessionId} in .rks/guardrails-off-sessions.jsonl (started ${openSession.startedAt}).`
    );
  }
  // If any active session exists, don't restore
  if (governorSessions.size > 0) return kept("hooks.bak kept: a governor session is active in this process");
  // After a restart the Map is empty, but a live persisted record means a Governor (possibly
  // the off-rail owner) is about to resume — re-arming hooks under it is the bug this guards.
  // Read-only scan: nothing is rehydrated or deleted here.
  if (listPersistedSessions().some((rec) => isLiveSession(rec, { persisted: true }))) {
    return kept("hooks.bak kept: a live persisted governor session record exists");
  }
  const reason =
    `genuine orphan: hooks.bak present with guard state ${guard.exists ? "active=true" : "absent"}, ` +
    `no open off-rail session and no live governor session` +
    `${options?.caller ? ` (detected by ${options.caller})` : ""}`;
  const { restored, provenance } = restoreGuardrailsWithProvenance({
    component: "detectOrphanedGuardrails",
    sessionId: null,
    reason,
    projectId: options?.projectId ?? null,
  });
  if (restored) {
    console.error('[governor-token] Restored orphaned guardrails (no active session)');
    return done({ restored: true, reason, provenance });
  }
  return done({ restored: false, reason: "hooks.bak restore failed", provenance: null });
}

/**
 * Touch a session's lastActivity timestamp.
 * @param {string} token
 */
export function touchSession(token) {
  const session = governorSessions.get(token);
  if (session) {
    session.lastActivity = Date.now();
    // backlog.feat.project-lease-actor-attribution §3: keep the holder's ON-DISK liveness current
    // (throttled inside refreshLease); a no-op for a token that holds no lease.
    try { refreshLease({ projectRoot: _projectRoot, token }); } catch { /* best-effort */ }
  }
}

/**
 * backlog.fix.project-lease-post-init-verification-and-conversion-window (D3): re-verify the project
 * lease of a session about to use a PROTECTED tool. server.mjs runs it inside the validateToken block
 * before checkAllowedTool / advanceState, so a refused call leaves the chain state untouched.
 *
 * Returns null when the call may proceed: the session's holder record is present, or the session holds
 * no lease (createSession-direct, memory-store without a holder, or a lease ended deliberately by
 * endSession, rks_guardrails_on / rks_guardrails_abort or a created-holder rollback), or its LOST
 * holder (reclaimed while the session was idle) was re-acquired because nothing conflicting is live.
 * Otherwise returns a structured refusal shaped like project_leased:
 * { ok: false, reason: "lease_lost", holder, requested, message } — server.mjs returns it as-is.
 * Best-effort on internal errors (admits, never throws). A plain function exported through the
 * `export { ... }` list at the foot of this file, never a top-level `export function`.
 * @param {string} token
 * @param {string} [toolName]
 * @returns {object|null}
 */
function verifySessionLease(token, toolName = null) {
  let v;
  try { v = verifyLease({ projectRoot: _projectRoot, token }); } catch { return null; }
  if (!v || v.ok) return null;
  const holder = v.holder ?? null;
  const reason = v.reason === "project_leased" ? LEASE_LOST : v.reason;
  return {
    ok: false,
    reason,
    holder,
    requested: v.requested ?? null,
    ...(v.store === "memory" ? { lease: { store: "memory", degraded: "no_project_root" } } : {}),
    message: reason === LEASE_LOST
      ? `This Governor session's project lease was lost (its holder was reclaimed while the session was idle) and another live Governor now holds the project (${holder?.flowType ?? 'off-rail'} flow${holder?.problemId ? ` for ${holder.problemId}` : ''}, since ${holder?.since ?? 'unknown'}). ${toolName ?? 'The call'} was not performed. Wait for that Governor to end and retry, or end this session with rks_governor_end.`
      : `This Governor session's project lease was lost and re-acquiring it is in progress in another process. ${toolName ?? 'The call'} was not performed; retry.`,
  };
}

/**
 * Check if a tool is allowed for the given governor session.
 * backlog.feat.admission-decision-table-decide: a derived wrapper over the admission table. It
 * evaluates the session-stage decision (decide) for a valid token, then applies the same
 * chain-admission effects (applyChainAdmissionEffects) and builds the same refusal body
 * (chainAdmissionRefusal) the server uses on its own admission path, so a direct call returns the
 * same value and makes the same session mutations as before.
 * Returns null if allowed, or a structured error object if blocked.
 *
 * @param {string} token - Governor session token
 * @param {string} toolName - The tool being called
 * @param {object} [args] - The call's arguments. When supplied, the argument-aware checks in
 *   checkToolArgs (namespace allowlist, open-flow PO backlog gate, proto-story guard) run after
 *   the state check admits the call; when omitted, no arg check runs.
 * @returns {{ ok: false, error: string, tool: string, message: string, state: string, flowType: string } | null}
 */
/**
 * backlog.feat.wire-classify-chain-refusal
 *
 * Read a story's current phase from disk, or return null if it cannot be determined.
 *
 * NON-EXPORTED on purpose, and that is load-bearing rather than stylistic. Several suites
 * bound a source window with `src.indexOf("\nexport function", start + 1)` to slice
 * `checkAllowedTool` and `endSession`. A new top-level `export function`
 * anywhere in this file would truncate one of those windows and silently weaken or break the
 * assertion inside it. A plain `function` is invisible to that matcher at any position.
 *
 * THE INVARIANT IS NOW TRUE-IN-PART, and the difference matters. Of the three suites that
 * slice this file, only tests/unit/session-tool-telemetry.test.mjs was widened to also match
 * `export async function`; tests/unit/research-agent-self-bootstrap.test.mjs and
 * tests/unit/wire-classify-chain-refusal.test.mjs still use the narrow delimiter. So an
 * `export async function` is invisible to those two, and the protection for them is
 * POSITIONAL: `flushPendingStashPops` is pinned immediately after `endSession`, outside the
 * `checkAllowedTool`→`advanceState` span those two suites bound. A plain `function` remains
 * safe anywhere; an `export async function` is safe only outside that span.
 *
 * NEVER THROWS. This runs inside the chain-refusal path (`chainAdmissionRefusal`), which
 * server.mjs reaches after its session-stage `decide()` on every governed tool call and which
 * the `checkAllowedTool` wrapper other callers use also reaches — so a throw here would fail
 * every MCP call in the session, including the ones needed to diagnose it. Concretely: an
 * existing test calls `checkAllowedTool` with `problemId: 'story-1'` for a note that does not
 * exist on disk and lands on this path. Missing note, unreadable file, unparseable frontmatter, and a null
 * `_projectRoot` all degrade to null, which `classifyChainRefusal` treats as "phase unknown"
 * and reports as `state`-blocked rather than inventing a phase verdict.
 *
 * @param {string|null|undefined} problemId
 * @returns {string|null}
 */
function resolveStoryPhase(problemId) {
  if (!problemId || typeof problemId !== "string") return null;
  if (!_projectRoot) return null;
  // problemId reaches here from caller-supplied tool arguments and is interpolated into a
  // path. Dendron ids are dot-delimited and never contain separators or traversal segments,
  // so anything that does is malformed or hostile — refuse rather than normalise it.
  if (/[\\/]/.test(problemId) || problemId.split(".").includes("..")) return null;
  try {
    const notePath = path.join(_projectRoot, "notes", `${problemId}.md`);
    if (!fs.existsSync(notePath)) return null;
    const parsed = parseFrontmatter(fs.readFileSync(notePath, "utf8"));
    const phase = parsed?.data?.phase;
    return typeof phase === "string" && phase !== "" ? phase : null;
  } catch {
    return null;
  }
}

/**
 * backlog.fix.governor-init-resumes-session-stale-against-story
 *
 * Read the story's phase and subject digest (noteSubjectDigest: body minus ARCH Guidance,
 * targetFiles, testRequirements) from notes/<problemId>.md. Used to record the subject a plan
 * was admitted against, and by rks_governor_init to detect a planned chain gone stale.
 *
 * NEVER THROWS; an unobservable value is null, never a placeholder. The digest is reported
 * ONLY when the phase is: gray-matter caches a file object before parsing it, so a malformed
 * note throws on its first parse in a process and returns an unparsed cached object on every
 * later one — without this gate a repeated read would yield a digest of junk.
 *
 * Declared as a plain function (exported only through the trailing export list) and placed
 * above checkAllowedTool, outside the source windows other suites slice. It reimplements the
 * same guards as the function above rather than calling into the chain-refusal path.
 *
 * @param {string|null|undefined} problemId
 * `legacyDigest` is noteLegacySubjectDigest of the same parsed note — comparison-only, so a
 * planSubjectDigest persisted before backlog.fix.arch-subject-digest-guidance-boundary-whitespace
 * still matches unchanged content. Writers record `digest` only.
 * `preCarveOutDigest` is notePreCarveOutSubjectDigest, comparison-only on the same terms: a
 * planSubjectDigest persisted before backlog.fix.arch-subject-digest-excludes-refine-context-sections
 * still matches unchanged content.
 * `v1Digest` is noteV1SubjectDigest, the version-1 (pre-whitespace-normalisation) digest: an
 * UNVERSIONED planSubjectDigest (no current planSubjectVersion) is compared against it in place of
 * `digest` (backlog.fix.arch-subject-digest-whitespace-robust). Writers record `digest` only, with
 * planSubjectVersion ARCH_SUBJECT_VERSION.
 *
 * @returns {{ phase: string|null, digest: string|null, v1Digest: string|null, legacyDigest: string|null, preCarveOutDigest: string|null }}
 */
function readStorySubject(problemId) {
  const none = { phase: null, digest: null, v1Digest: null, legacyDigest: null, preCarveOutDigest: null };
  if (!problemId || typeof problemId !== "string") return none;
  if (!_projectRoot) return none;
  if (/[\\/]/.test(problemId) || problemId.split(".").includes("..")) return none;
  try {
    const notePath = path.join(_projectRoot, "notes", `${problemId}.md`);
    if (!fs.existsSync(notePath)) return none;
    const parsed = parseFrontmatter(fs.readFileSync(notePath, "utf8"));
    const rawPhase = parsed?.data?.phase;
    const phase = typeof rawPhase === "string" && rawPhase !== "" ? rawPhase : null;
    if (phase === null) return none;
    return {
      phase,
      digest: noteSubjectDigest(parsed),
      v1Digest: noteV1SubjectDigest(parsed),
      legacyDigest: noteLegacySubjectDigest(parsed),
      preCarveOutDigest: notePreCarveOutSubjectDigest(parsed),
    };
  } catch {
    return none;
  }
}

export function checkAllowedTool(token, toolName, args) {
  // The token is taken as valid (the caller validated it). COMMON_TOOLS admit with or without a
  // session; any other tool needs the session to be in the map.
  const session = governorSessions.get(token) ?? null;
  const decision = decide({
    tool: toolName,
    args,
    session,
    context: { stage: 'session', tokenPresent: true, tokenValid: true, tokenGateArmed: true, leaseRefused: false },
  });
  applyChainAdmissionEffects(session, toolName, args, decision);
  return chainAdmissionRefusal(session, toolName, args, decision);
}

/**
 * Advance the session state after a tool call.
 * Should be called BEFORE the tool executes (on tool entry).
 *
 * @param {string} token - Governor session token
 * @param {string} toolName - The tool that was called
 * @returns {{ previousState: string, newState: string, transitioned: boolean, leaseRelease?: object } | null}
 *   leaseRelease: present only on a terminal transition whose endSession release reported
 *   contended: true (that result, copied).
 */
export function advanceState(token, toolName) {
  const session = governorSessions.get(token);
  if (!session) return null;

  const previousState = session.state;
  const newState = getNextState(session.flowType, previousState, toolName);

  if (newState !== previousState) {
    session.state = newState;
    // backlog.feat.dendron-write-arg-checks-close-bypasses: the open-flow PO backlog gate is keyed
    // to the chain TRAVERSED, not the current state. The only open-flow edge into
    // test-file-scanning is concern-separating + rks_agent_research, so entering it proves the PO
    // research traversal (init -> researching -> concern-separating -> test-file-scanning). The
    // flag persists with the session and is never cleared by a later transition (writing keeps it);
    // only revertStateOnFailure of this entry clears it.
    if (session.flowType === 'open' && newState === 'test-file-scanning') {
      session.openBacklogCreateAdmitted = true;
    }
    // backlog.fix.governor-init-resumes-session-stale-against-story: observe the story subject
    // when rks_plan is ADMITTED, not when its result lands — rks_refine / rks_refine_apply can
    // move the session out of planning while the plan worker runs, so plan.ok may arrive after
    // an amendment. advanceStateOnResult promotes this on the plan.ok that reaches planned.
    if (toolName === 'rks_plan' && newState === 'planning' && typeof session.problemId === 'string') {
      const admitted = readStorySubject(session.problemId).digest;
      // The fingerprint version travels with the digest (backlog.fix.arch-subject-digest-whitespace-robust).
      if (admitted) {
        session.pendingPlanSubjectDigest = admitted;
        session.pendingPlanSubjectVersion = ARCH_SUBJECT_VERSION;
      } else {
        delete session.pendingPlanSubjectDigest;
        delete session.pendingPlanSubjectVersion;
      }
    }
    // backlog.fix.lease-release-contended-result-discarded-by-callers: a contended terminal release
    // is volunteered as leaseRelease; otherwise the transition object is unchanged.
    let leaseRelease = null;
    if (isTerminal(session.flowType, newState)) {
      leaseRelease = contendedOnly(endSession(token));
    } else {
      persistSession(session);
    }
    return { previousState, newState, transitioned: true, ...(leaseRelease ? { leaseRelease } : {}) };
  }

  return { previousState, newState: previousState, transitioned: false };
}

/**
 * backlog.fix.governor-phase-state-desync-and-recovery
 *
 * Undo an entry transition whose tool then FAILED.
 *
 * advanceState runs on tool ENTRY, before the tool body, and commits unconditionally — so a
 * call that fails still moves the chain. That is how the observed wedge formed: two
 * rks_agent_research calls died on "Agent exceeded max turns (7)", each having already
 * demoted `planned` -> `refining`, where rks_exec is forbidden. The story phase had
 * independently advanced to `executing`, which rks_plan rejects. Both exits closed at once.
 *
 * A failed call did no work, so it has no claim on the chain's position. Entry transitions
 * stay (they are needed to gate in-flight calls); they are simply not durable across a
 * failure.
 *
 * Deliberately conservative: this ONLY reverts to `previousState`, and only when the session
 * is still sitting on the state the entry transition produced. If anything else has moved the
 * session in the meantime — a result transition, a nested call — the rollback is declined
 * rather than guessed at. A terminal state is never resurrected: endSession already ran and
 * re-creating the session would be a different bug than the one this fixes.
 *
 * @param {string} token
 * @param {{ previousState: string, newState: string, transitioned: boolean } | null} transition
 * @returns {{ reverted: boolean, from?: string, to?: string, reason?: string }}
 */
export function revertStateOnFailure(token, transition) {
  if (!transition?.transitioned) return { reverted: false, reason: "no_transition" };
  const session = governorSessions.get(token);
  if (!session) return { reverted: false, reason: "no_session" };
  if (session.state !== transition.newState) {
    return { reverted: false, reason: "state_moved_since_entry" };
  }
  session.state = transition.previousState;
  // backlog.feat.dendron-write-arg-checks-close-bypasses: undo the open-flow backlog-gate flag the
  // reverted entry set. The open table has no edge from writing back into the research states, so
  // the flag cannot have been true before an entry into test-file-scanning: clearing is exact.
  if (session.flowType === 'open' && transition.newState === 'test-file-scanning') {
    delete session.openBacklogCreateAdmitted;
  }
  persistSession(session);
  return { reverted: true, from: transition.newState, to: transition.previousState };
}

/**
 * Advance the session state based on a tool's result.
 * Should be called AFTER the tool completes (on tool exit).
 *
 * @param {string} token - Governor session token
 * @param {string} resultKey - e.g., 'plan.ok', 'plan.failed', 'exec.ok'
 * @returns {{ previousState: string, newState: string, transitioned: boolean, resultKey?: string, effectiveResultKey?: string, leaseRelease?: object } | null}
 *   leaseRelease: present only on a terminal transition whose endSession release reported
 *   contended: true (that result, copied).
 */
export function advanceStateOnResult(token, resultKey) {
  const session = governorSessions.get(token);
  if (!session) return null;

  const previousState = session.state;

  // ── backlog.fix.refine-noop-escalation-false-positive: CONSECUTIVE-NO-OP COUNTER ──
  //
  // The anti-loop guarantee used to be "escalate on the first no-op", which killed healthy builds
  // whenever the no-op was a false positive. It is now "escalate on a REPEATED no-op", which needs
  // state across calls — hence a counter on the session, following the `toolCallCounts` precedent
  // (init at session creation, lazy-init here for rehydrated sessions, persisted on write).
  //
  // THIS MUST SIT OUTSIDE THE `newState !== previousState` BRANCH BELOW. The mandated target for a
  // first `refine_apply.noop` is a SELF-LOOP (refining -> refining),
  // because only that state permits rks_refine / rks_refine_apply / rks_plan together. So
  // `newState === previousState` is the EXPECTED outcome and that branch never runs on this key.
  // Incrementing or persisting inside it would silently never happen, and the counter would read 0
  // forever — the escalation would then be unreachable rather than merely delayed.
  let effectiveResultKey = resultKey;
  let counterMutated = false;
  if (resultKey === 'refine_apply.noop') {
    session.consecutiveNoopCounts = session.consecutiveNoopCounts || {};
    const next = (session.consecutiveNoopCounts[resultKey] || 0) + 1;
    session.consecutiveNoopCounts[resultKey] = next;
    counterMutated = true;
    if (next >= NOOP_ESCALATION_THRESHOLD) {
      // Substitute the key the state table is keyed on. The caller is told which key actually
      // drove the transition via `effectiveResultKey`, so telemetry cannot claim the wrong one.
      effectiveResultKey = 'refine_apply.noop_repeated';
    }
  } else if (session.consecutiveNoopCounts && Object.keys(session.consecutiveNoopCounts).length > 0) {
    // Any other result means the story moved: the run is no longer stuck, so the streak resets.
    // "Consecutive" is the whole point — a cumulative count would escalate a healthy long build.
    session.consecutiveNoopCounts = {};
    counterMutated = true;
  }

  const newState = transitionOnResult(session.flowType, previousState, effectiveResultKey);

  if (newState !== previousState) {
    session.state = newState;
    // backlog.fix.governor-init-resumes-session-stale-against-story: promote the subject
    // captured at rks_plan admission. No pending value (unobservable at admission) clears any
    // earlier plan's digest instead of inheriting it. The note is not re-read here.
    if (resultKey === 'plan.ok' && newState === 'planned') {
      const pending = session.pendingPlanSubjectDigest;
      if (typeof pending === 'string' && pending !== '') {
        session.planSubjectDigest = pending;
        // Promoted together with the digest it describes; a pending digest without a version
        // stays unversioned.
        if (session.pendingPlanSubjectVersion !== undefined) session.planSubjectVersion = session.pendingPlanSubjectVersion;
        else delete session.planSubjectVersion;
      } else {
        delete session.planSubjectDigest;
        delete session.planSubjectVersion;
      }
      delete session.pendingPlanSubjectDigest;
      delete session.pendingPlanSubjectVersion;
    }
    // backlog.fix.lease-release-contended-result-discarded-by-callers: as in advanceState.
    let leaseRelease = null;
    if (isTerminal(session.flowType, newState)) {
      leaseRelease = contendedOnly(endSession(token));
    } else {
      persistSession(session);
    }
    return { previousState, newState, transitioned: true, resultKey, effectiveResultKey, ...(leaseRelease ? { leaseRelease } : {}) };
  }

  // Self-loop (or an unmapped key): state is unchanged, but the counter may not be. Persist it so a
  // later MCP request sees the streak — without this the repeat can never be observed.
  if (counterMutated) persistSession(session);

  return { previousState, newState: previousState, transitioned: false, resultKey, effectiveResultKey };
}

/**
 * Check if the session is in a terminal state.
 *
 * @param {string} token
 * @returns {boolean}
 */
export function isSessionTerminal(token) {
  const session = governorSessions.get(token);
  if (!session) return false;
  return isTerminal(session.flowType, session.state);
}

/**
 * Record that a stash save was performed for this session and register
 * a cleanup function to auto-pop it when the session ends.
 *
 * @param {string} token - Governor session token
 * @param {() => Promise<void>} cleanupFn - Async function that pops the stash
 */
export function setPendingStash(token, cleanupFn) {
  const session = governorSessions.get(token);
  if (!session) return;
  session.pendingStash = true;
  // Registered on every mirror outcome: the auto-pop cleanup must not depend on the lease write.
  _pendingStashCleanup.set(token, cleanupFn);
  return mirrorPendingStash(session, token, true);
}

/**
 * Mirror a session's pendingStash flag onto its project-lease holder record and report the
 * observed outcome (backlog.fix.lease-pending-stash-mirror-contention). A contended write is
 * retried once. A second contention or a thrown error leaves the in-memory flag standing,
 * records session.leaseMirror and logs one console.error line. A result with no holder for
 * the token (memory store, no lease) is not an error and records nothing.
 *
 * @returns {{ marked: boolean, contended?: boolean, retried: boolean, error?: string }}
 */
function mirrorPendingStash(session, token, pendingStash) {
  const attempt = () => markLeasePendingStash({ projectRoot: _projectRoot, token, pendingStash });
  let retried = false;
  let result;
  try {
    result = attempt();
    if (result?.contended === true) {
      retried = true;
      result = attempt();
    }
  } catch (err) {
    const error = err?.message ?? String(err);
    session.leaseMirror = { pendingStash, marked: false, error };
    console.error(`[rks] pendingStash lease mirror failed for session ${String(token).slice(0, 8)}: ${error}`);
    return { marked: false, retried, error };
  }
  if (result?.marked === true) {
    session.leaseMirror = null;
    return { marked: true, retried };
  }
  if (result?.contended === true) {
    session.leaseMirror = { pendingStash, marked: false, contended: true };
    console.error(`[rks] pendingStash lease mirror contended for session ${String(token).slice(0, 8)}: the lease record may not show pendingStash ${pendingStash}`);
    return { marked: false, contended: true, retried };
  }
  return { marked: false, retried };
}

/**
 * Clear the pending stash for this session (called after a successful pop or drop).
 *
 * @param {string} token - Governor session token
 */
export function clearPendingStash(token) {
  const session = governorSessions.get(token);
  _pendingStashCleanup.delete(token);
  if (!session) return;
  session.pendingStash = false;
  return mirrorPendingStash(session, token, false);
}

// ── Story 3: Unauthorized response helpers ──────────────────────────

/**
 * Build a standardized unauthorized-access response object.
 * @param {string} toolName - The tool that was called without authorization
 * @returns {object} A structured error response directing the caller to launch a Governor
 *
 * backlog.fix.unauthorized-redirect-names-no-governed-route: redirect.action is tool-aware.
 * An ops-only tool (in OPS_FLOW_TOOLS, absent from STORY_FLOW_TOOLS and OPEN_FLOW_TOOLS) is
 * admitted only by the ops flow, so the action names the /ops (or /release) skill and
 * flowType 'ops'. It deliberately does NOT name subagent_type governor: that agent lacks
 * rks_promote, and /ops launches its own agent type. Every other tool is routed to the
 * matching skill, which launches a Governor with subagent_type governor.
 */
export function unauthorizedResponse(toolName, { tokenSupplied = false } = {}) {
  // backlog.fix.autoroute-untokened-dendron-update-field — a caller that SENT a _governorToken
  // which did not validate (another process's token this process cannot find, or an expired one)
  // is told so, instead of reading as if no token had been sent. tokenStatus is the indicator;
  // the no-token message string is unchanged.
  return {
    ok: false,
    error: "unauthorized",
    tool: toolName,
    tokenStatus: tokenSupplied ? "not_found_or_expired" : "missing",
    message: tokenSupplied
      ? "A _governorToken was supplied but does not match a live Governor session (not found or expired). Start a new session — do not reuse the token."
      : "This tool requires Governor authorization. Do not call it directly — launch a Governor instead.",
    remedy: "Call rks_governor_init({ projectId }) and pass the returned token as _governorToken, with projectId, on this call",
    redirect: {
      action: unauthorizedRedirectAction(toolName),
      reason: "MCP tools require a valid Governor session token obtained via rks_governor_init"
    }
  };
}

/**
 * True when only the ops flow admits the tool.
 * @param {string} toolName
 * @returns {boolean}
 */
function isOpsOnlyTool(toolName) {
  return OPS_FLOW_TOOLS.has(toolName) && !STORY_FLOW_TOOLS.has(toolName) && !OPEN_FLOW_TOOLS.has(toolName);
}

/**
 * The governed route an unauthorized caller should take for this tool.
 * @param {string} toolName
 * @returns {string}
 */
function unauthorizedRedirectAction(toolName) {
  if (isOpsOnlyTool(toolName)) {
    const skill = toolName === 'rks_release' ? "the /release skill (or /ops)" : "the /ops skill";
    return `Use ${skill}, whose Governor calls rks_governor_init({ flowType: 'ops' }) before ${toolName}; only the ops flow admits this tool`;
  }
  return "Use the matching skill (e.g. /build, /research, /po, /ship), which launches a Governor via Task(subagent_type: governor)";
}

/**
 * Gate a tool call behind token validation.
 * Returns null if the token is valid (caller should proceed),
 * or an unauthorizedResponse object if invalid (caller should return it).
 * @param {string} provided - The token provided by the caller
 * @param {string} toolName - The tool being invoked
 * @returns {object | null} null if authorized, error response object if not
 */
export function requireToken(provided, toolName) {
  if (validateToken(provided)) {
    return null;
  }
  return unauthorizedResponse(toolName, { tokenSupplied: Boolean(provided) });
}

// ── Story 4: Tool protection allow-list ─────────────────────────────

/**
 * Tools that do NOT require a Governor session token. A projection of the admission table's list
 * (admission-table.mjs UNPROTECTED_TOOL_NAMES, where each membership is explained).
 *
 * rks_ship and rks_story_ship are protected: a call without a live token is
 * refused, and a tokened call is gated by the session's state machine.
 */
export const UNPROTECTED_TOOLS = new Set(UNPROTECTED_TOOL_NAMES);

/**
 * Check whether a tool requires Governor token authorization.
 * @param {string} toolName - The tool name to check
 * @returns {boolean} True if the tool requires a token, false if it's unprotected
 */
export function isProtectedTool(toolName) {
  return !UNPROTECTED_TOOLS.has(toolName);
}

// ── Story 5: Tool authorization abstraction ─────────────────────────

// NAMESPACE_ALLOWLIST and DENDRON_WRITE_TOOLS live in admission-table.mjs with the named argument
// predicates that read them; DENDRON_WRITE_TOOLS stays on this file's trailing export list.

/**
 * Argument-aware admission checks for a call the state machine already admitted
 * (backlog.feat.assert-tool-allowed-wire-or-delete folded them in from the uncalled second
 * admission function). backlog.feat.admission-decision-table-decide: the checks are the args rows
 * of the admission table and their named predicates (admission-table.mjs):
 *
 *   1. Dendron namespace allowlist (NAMESPACE_ALLOWLIST) for DENDRON_WRITE_TOOLS with a filename.
 *   2. Open-flow PO backlog gate: no `backlog.*` create until the session has traversed the PO
 *      research chain into test-file-scanning (session.openBacklogCreateAdmitted, set by advanceState).
 *   3. Proto-story guard: `phase: ready` only from open or qa flow.
 *
 * Used by checkTokenToolArgs (agent-mediated writes). A plain, NON-EXPORTED function on purpose:
 * several suites slice this file on "\nexport function". It must not call the chain-refusal
 * classifier, which stays on the state-machine refusal only. Each refusal keeps checkAllowedTool's
 * shape and emits chain.violation with a violationKind naming the check that observed it.
 *
 * @param {object} session
 * @param {string} toolName
 * @param {object} [args]
 * @returns {null | { ok: false, error: string, tool: string, flowType: string, state: string, sessionType?: string, message: string }}
 */
function checkToolArgs(session, toolName, args) {
  const refusal = argsRefusal({ tool: toolName, args, session });
  if (!refusal) return null;
  emitArgsViolation(session, toolName, refusal);
  return argsRefusalBody(session, toolName, refusal);
}

/** chain.violation for an args refusal, with the violationKind of the check that observed it. */
function emitArgsViolation(session, toolName, refusal) {
  emitChainViolation(session, {
    blockedTool: toolName,
    flowType: session.flowType,
    state: session.state,
    violationKind: refusal.violationKind,
    message: refusal.message,
  });
}

/** The refusal body of an args refusal (the shape checkToolArgs has always returned). */
function argsRefusalBody(session, toolName, refusal) {
  return {
    ok: false,
    error: refusal.error,
    tool: toolName,
    flowType: session.flowType,
    state: session.state,
    sessionType: session.sessionType,
    message: refusal.message,
  };
}

/**
 * backlog.feat.admission-decision-table-decide: the chain-admission side effects, performed OUTSIDE
 * decide (which is pure) and driven by its session-stage result. Called by server.mjs after the
 * session-stage decision when a valid token is present, and by the checkAllowedTool wrapper.
 *
 *   - lease or token/route decision, COMMON_TOOLS, or no session in the map: no effect (each
 *     returned before any of these effects when they were inline in checkAllowedTool);
 *   - otherwise session.lastActivity is set, whatever the outcome;
 *   - an admitted call increments session.toolCallCounts[tool] by exactly one (endSession reports
 *     the counts in governor.tool_summary);
 *   - a chain-state refusal emits one chain.violation (violationKind state_machine), no increment;
 *   - an args refusal emits the chain.violation checkToolArgs emits, no increment.
 *
 * A plain function exported through the trailing `export { ... }` list.
 * @param {object|null} session - the in-map session, or null
 * @param {string} toolName
 * @param {object} [args]
 * @param {{ effect: string, layer: string|null }} decision - decide's session-stage result
 */
function applyChainAdmissionEffects(session, toolName, args, decision) {
  if (!session || COMMON_TOOLS.has(toolName)) return;
  if (decision.layer !== 'chain' && decision.layer !== 'args') return;

  // Touch activity timestamp
  session.lastActivity = Date.now();

  if (decision.effect === 'allow') {
    session.toolCallCounts = session.toolCallCounts || {};
    session.toolCallCounts[toolName] = (session.toolCallCounts[toolName] || 0) + 1;
    return;
  }
  if (decision.layer === 'args') {
    const refusal = argsRefusal({ tool: toolName, args, session });
    if (refusal) emitArgsViolation(session, toolName, refusal);
    return;
  }
  // Tool not allowed in current state — chain violation
  emitChainViolation(session, {
    blockedTool: toolName,
    flowType: session.flowType,
    state: session.state,
    violationKind: "state_machine",
    message: checkStateAllowed(session.flowType, session.state, toolName).error || undefined,
  });
}

/**
 * backlog.feat.admission-decision-table-decide: the response body of a chain-layer or args-layer
 * session-stage refusal, or null for an admitted call. The body is the one checkAllowedTool has
 * always returned for that outcome. Shared by server.mjs and the checkAllowedTool wrapper; it holds
 * this file's only call of the chain-refusal classifier. Pure apart from the classifier's story
 * phase read; it emits nothing (applyChainAdmissionEffects does).
 *
 * A plain function exported through the trailing `export { ... }` list.
 * @param {object|null} session - the in-map session, or null
 * @param {string} toolName
 * @param {object} [args]
 * @param {{ effect: string, layer: string|null }} decision - decide's session-stage result
 * @returns {object|null}
 */
function chainAdmissionRefusal(session, toolName, args, decision) {
  if (decision.effect !== 'deny') return null;
  if (!session) {
    // Token validated but session not in Map — reject.
    // Self-bootstrapping agents (rks_agent_research) create a real session before calling tools.
    return {
      ok: false,
      error: 'unauthorized',
      tool: toolName,
      message: `No active Governor session for token. Call rks_governor_init first.`,
    };
  }

  if (decision.layer === 'args') {
    const refusal = argsRefusal({ tool: toolName, args, session });
    if (refusal) return argsRefusalBody(session, toolName, refusal);
  }

  // backlog.fix.offrail-session-token-survives-mcp-restart: a session re-attached from the off-rail
  // lease is refused every tool outside REATTACHED_OFFRAIL_TOOL_NAMES (admission-table.mjs). It gets
  // its own body, so the caller is told why instead of being sent to a chain state that would not
  // admit the tool either. No story phase is read for it.
  if (decision.matchedRule === REATTACHED_OFFRAIL_ROW_ID) {
    return {
      ok: false,
      error: "chain_violation",
      reason: "reattached_offrail_exits_only",
      tool: toolName,
      flowType: session.flowType,
      state: session.state,
      allowedTools: [...REATTACHED_OFFRAIL_TOOL_NAMES],
      message: `Blocked: '${toolName}' is not allowed for a session re-attached from the off-rail lease. It may call only ${REATTACHED_OFFRAIL_TOOL_NAMES.join(", ")}. Leave off-rail, then start a new Governor with rks_governor_init.`,
    };
  }
  const stateCheck = checkStateAllowed(session.flowType, session.state, toolName);
  // backlog.feat.wire-classify-chain-refusal: enrich the refusal so a WEDGE is diagnosable.
  //
  // Two records gate a story-flow call and neither can see the other — the chain state on the
  // session, and the phase in the story's frontmatter. When they disagree the caller gets a
  // refusal from whichever layer it hit first, with no signal that the other is also blocking,
  // and bounces between them without converging.
  //
  // Placed HERE, at the refusal site, and nowhere earlier. The classifier recomputes
  // state-blocking itself (from the admission table's per-state chain row) rather than calling
  // checkStateAllowed, so it does not honour STATE_BYPASS_TOOLS or the COMMON_TOOLS early return.
  // A chain-state refusal is reached only after both of those admitted nothing, so its
  // recomputation agrees with the real gate — upstream it would not.
  //
  // Never throws: resolveStoryPhase degrades to null, and a null phase makes the classifier
  // report `state` rather than guessing.
  let refusalClassification = null;
  try {
    refusalClassification = classifyChainRefusal({
      flowType: session.flowType,
      chainState: session.state,
      storyPhase: resolveStoryPhase(session.problemId),
      tool: toolName,
      phaseAllows,
    });
  } catch { /* classification is diagnostic — never let it break the refusal itself */ }

  return {
    ok: false,
    error: "chain_violation",
    tool: toolName,
    flowType: session.flowType,
    state: session.state,
    message: stateCheck.error ||
      `Blocked: '${toolName}' is not allowed in state '${session.state}' (${session.flowType} flow). ` +
      `Focus on the chain. If something failed, return { status: 'failed' } with the error.`,
    // Hoisted onto the refusal object itself, not nested under a sub-key: a caller reads
    // `violation.blockedBy`, not `violation.refusal.blockedBy`. Only the fields the classifier
    // ADDS are lifted — its `chainState`, `tool` and `message` are deliberately dropped here
    // because `state`, `tool` and `message` above already carry those values, and two spellings
    // of one fact is how a response object starts drifting from itself.
    ...(refusalClassification
      ? {
        blockedBy: refusalClassification.blockedBy,
        wedged: refusalClassification.wedged,
        recovery: refusalClassification.recovery,
        storyPhase: refusalClassification.storyPhase,
      }
      : {}),
  };
}

/**
 * backlog.feat.dendron-write-arg-checks-close-bypasses: run checkToolArgs for a WRITE made inside
 * an agent (rks_agent_dendron, rks_agent_run -> dendron, recovery fix_dendron), where the wrapper
 * tool was admitted but the note the LLM writes was never seen by checkAllowedTool.
 *
 * Resolves the session as the server's admission path does (in memory, else a live persisted
 * record rehydrated into memory). With no live session it refuses (fail closed). It does NOT run
 * the state-admission check: the wrapper was already admitted, and ops states admit no dendron
 * tool directly. A plain function exported through the trailing `export { ... }` list.
 * @param {string} token
 * @param {string} toolName - the MCP dendron tool name the server would have checked
 * @param {object} args
 * @returns {null | { ok: false, error: string, tool: string, message: string }}
 */
function checkTokenToolArgs(token, toolName, args) {
  let session = token ? governorSessions.get(token) : undefined;
  if (!session && token) {
    const persisted = loadPersistedSession(token);
    if (persisted && persisted.token === token) {
      governorSessions.set(persisted.token, persisted);
      session = persisted;
    }
  }
  if (!session) {
    return {
      ok: false,
      error: 'unauthorized',
      tool: toolName,
      message: `No active Governor session for token. Agent-mediated dendron writes require a live session.`,
    };
  }
  session.lastActivity = Date.now();
  return checkToolArgs(session, toolName, args);
}

/**
 * The writeGuard an agent factory receives: undefined for a tokenless call (mirrors server.mjs,
 * whose session-stage chain and args admission applies only when a token is present), otherwise a
 * closure over the token.
 * @param {string|undefined|null} activeToken
 * @returns {undefined | ((toolName: string, args: object) => (null | object))}
 */
function agentWriteGuardFor(activeToken) {
  if (!activeToken) return undefined;
  return (toolName, args) => checkTokenToolArgs(activeToken, toolName, args);
}

// ── Caller-scoped session resolution (backlog.fix.governor-session-identity-process-global) ──
//
// Declared as plain functions and exported through one `export {}` list: several suites bound
// source windows with indexOf("\nexport function", ...) over this file, and a new top-level
// `export function` would move one of those windows.

/**
 * The session a caller OWNS: same projectId, flowType and (non-null) problemId. In memory
 * first — with no liveness filter, so an idle in-memory Governor still resumes — then, after
 * a restart, a live persisted record, which is rehydrated into memory.
 * @returns {string|null} token
 */
function findOwnedSession({ projectId, flowType, problemId }) {
  if (!problemId) return null;
  const match = (s) => s.projectId === projectId && s.flowType === flowType && s.problemId === problemId;
  let best = null;
  for (const s of governorSessions.values()) {
    if (match(s) && (!best || (s.lastActivity || 0) > (best.lastActivity || 0))) best = s;
  }
  if (best) return best.token;
  const candidates = listPersistedSessions()
    .filter(match)
    .sort((a, b) => (b.lastActivity || 0) - (a.lastActivity || 0));
  for (const rec of candidates) {
    const live = loadPersistedSession(rec.token); // deletes a dead record it examines
    if (live) {
      governorSessions.set(live.token, live);
      return live.token;
    }
  }
  return null;
}

/**
 * backlog.fix.concurrent-sessions-counts-returned-governors: the activity window behind
 * concurrentSessions. A peer counts as concurrent only when its last activity is within this
 * window (or it is executing in this process). isLiveSession (MAX_AGE_MS) stays the restart and
 * orphaned-guardrail rule; here it is only the pre-filter.
 */
const CONCURRENT_ACTIVITY_WINDOW_MS = 10 * 60 * 1000;

/**
 * Every OTHER live session for this project, one entry per peer: live in-memory sessions, plus
 * live persisted records not held in memory (after a restart a peer Governor exists only on disk
 * until it next calls in). The isLiveSession filter and exclusions are the pre-filter; `counted`
 * is true when the peer's idle time is within CONCURRENT_ACTIVITY_WINDOW_MS, or when an in-memory
 * session is `executing` (a long rks_exec refreshes lastActivity only at dispatch entry). An idle
 * unended peer (a Governor that returned without rks_governor_end) is listed with counted: false.
 * No entry carries another session's token.
 * @returns {Array<{ flowType: string|null, state: string|null, problemId: string|null, idleMs: number, counted: boolean }>}
 */
function describeOtherSessions(projectId, excludeToken = null) {
  const now = Date.now();
  const entry = (s, inMemory) => {
    const idleMs = Math.max(0, now - (s.lastActivity || s.createdAt || 0));
    return {
      flowType: s.flowType ?? null,
      state: s.state ?? null,
      problemId: s.problemId ?? null,
      idleMs,
      counted: idleMs <= CONCURRENT_ACTIVITY_WINDOW_MS || (inMemory && s.state === "executing"),
    };
  };
  const out = [];
  for (const s of governorSessions.values()) {
    if (s.token === excludeToken || s.projectId !== projectId) continue;
    if (isLiveSession(s)) out.push(entry(s, true));
  }
  for (const rec of listPersistedSessions()) {
    if (rec.token === excludeToken || rec.projectId !== projectId || governorSessions.has(rec.token)) continue;
    if (isLiveSession(rec, { persisted: true })) out.push(entry(rec, false));
  }
  return out;
}

/**
 * How many OTHER sessions for this project are concurrent: the `counted` entries of
 * describeOtherSessions (live, and active within CONCURRENT_ACTIVITY_WINDOW_MS or executing in
 * this process).
 */
function countConcurrentSessions(projectId, excludeToken = null) {
  return describeOtherSessions(projectId, excludeToken).filter((e) => e.counted).length;
}

/**
 * backlog.feat.project-lease-actor-attribution §3: how the project lease sees one of its sessions.
 * A holder is live while at least one of its sessions is live by THIS file's liveness rule as
 * observable here: the in-memory session first, else the persisted record (not terminal). Unlike
 * isLiveSession (restart recovery, orphaned guardrails, and the pre-filter of concurrentSessions), a persisted `executing`
 * record is NOT by itself dead to the lease: a peer process sees a busy Build mid-rks_exec exactly
 * this way (backlog.fix.project-lease-executing-holder-and-offrail-retry D1). `executing` is reported
 * separately; the lease decides it by the later of the record's activity and its own refreshed stamp
 * against LEASE_MAX_AGE_MS, so a genuinely crashed exec is still reclaimed once that window passes.
 * Registered into project-lease.mjs below so that module stays a leaf. A token with neither an
 * in-memory session nor a record reads as unknown.
 * @returns {{ known: boolean, live?: boolean, terminal?: boolean, executing?: boolean, lastActivity?: number }}
 */
function leaseSessionProbe(token) {
  const mem = governorSessions.get(token);
  if (mem) {
    const terminal = Boolean(mem.state && mem.flowType && isTerminal(mem.flowType, mem.state));
    return { known: true, live: !terminal, terminal, executing: mem.state === "executing", lastActivity: mem.lastActivity || mem.createdAt || 0 };
  }
  const rec = readRecord(getSessionFilePath(token));
  if (!rec) return { known: false };
  const terminal = Boolean(rec.state && rec.flowType && isTerminal(rec.flowType, rec.state));
  return { known: true, live: !terminal, terminal, executing: rec.state === "executing", lastActivity: rec.lastActivity || rec.createdAt || 0 };
}
setSessionLivenessProbe(leaseSessionProbe);

export { findOwnedSession, countConcurrentSessions, describeOtherSessions, CONCURRENT_ACTIVITY_WINDOW_MS, readStorySubject, DENDRON_WRITE_TOOLS, getSessionProjectRoot, verifySessionLease, sweepDeadSessionRecords, isProvablyDeadRecord, SESSION_SWEEP_THRESHOLD_MS, SESSION_SWEEP_MAX_REMOVALS, validateRemoteToken, checkTokenToolArgs, agentWriteGuardFor, applyChainAdmissionEffects, chainAdmissionRefusal };
