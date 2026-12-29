/**
 * Off-rail halt record: read-side helpers shared by guardrails-audit.mjs and landing code
 * (backlog.feat.off-rail-halted-ship-resume, Solutions 15-17). LEAF MODULE: imports only node
 * built-ins, so no rks module can form an import cycle through it. Writing and clearing the
 * record stay in guardrails-audit.mjs (writeOffRailHaltRecord, clearOffRailHaltRecord via
 * settleOffRailHaltOnLanding).
 */
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";

export const OFFRAIL_SESSION_LOG_REL = ".rks/guardrails-off-sessions.jsonl";
export const OFFRAIL_HALTS_DIR_REL = ".rks/state/offrail-halts";

const GIT_TIMEOUT_MS = 15000;
const HEX40 = /^[0-9a-f]{40}$/;
const BRANCH_REF_PREFIX = "refs/heads/";
const BRANCH_NAME_CHARS = /^[A-Za-z0-9._\/+-]+$/;

/**
 * Solution 19: a plain local branch name, a strict subset of `git check-ref-format --branch`.
 * Spawns nothing. A name that fails is never qualified, so it is never measured.
 */
export function isPlainBranchName(name) {
  if (typeof name !== "string" || name.length === 0 || name.length > 255) return false;
  if (!BRANCH_NAME_CHARS.test(name)) return false;
  if (name === "HEAD" || name.startsWith("refs/") || name.startsWith("-") || name.startsWith("/") || name.endsWith("/")) return false;
  if (name.includes("..") || name.includes("//")) return false;
  for (const part of name.split("/")) {
    if (part.startsWith(".") || part.endsWith(".") || part.endsWith(".lock")) return false;
  }
  return true;
}

/** Solution 19: { ok: true, ref: "refs/heads/<name>" } or { ok: false, error }. Every branch-meaning caller goes through this. */
export function toBranchRef(name) {
  if (!isPlainBranchName(name)) return { ok: false, error: `not a plain branch name: ${JSON.stringify(name)}` };
  return { ok: true, ref: `${BRANCH_REF_PREFIX}${name}` };
}

export function offRailHaltRecordPath(projectRoot, problemId) {
  return path.join(projectRoot, OFFRAIL_HALTS_DIR_REL, `${problemId}.json`);
}

const RECOVERY_KINDS = new Set(["recoveryBranch", "workingBranch"]);
const nonEmpty = (v) => typeof v === "string" && v.length > 0;
const isObj = (v) => !!v && typeof v === "object" && !Array.isArray(v);

/** Solution 18: null for a well-formed record, else a one-line defect. */
export function validateOffRailHaltRecordShape(rec, problemId) {
  if (!isObj(rec)) return "record is not a JSON object";
  if (rec.schemaVersion !== 1) return "schemaVersion is not 1";
  if (rec.problemId !== problemId) return "problemId does not match the filename stem";
  if (!nonEmpty(rec.haltReason)) return "haltReason is not a non-empty string";
  if (!nonEmpty(rec.haltedAt)) return "haltedAt is not a non-empty string";
  if (!nonEmpty(rec.baseBranch)) return "baseBranch is not a non-empty string";
  if (!isPlainBranchName(rec.baseBranch)) return "baseBranch is not a plain branch name";
  if (typeof rec.commitId !== "string" || !HEX40.test(rec.commitId)) return "commitId is not 40 hex characters";
  if (typeof rec.sessionStartCommit !== "string" || !HEX40.test(rec.sessionStartCommit)) return "sessionStartCommit is not 40 hex characters";
  const loc = rec.recoveryLocation;
  if (!isObj(loc) || !RECOVERY_KINDS.has(loc.kind) || !nonEmpty(loc.branch)) return "recoveryLocation is malformed";
  if (!isPlainBranchName(loc.branch)) return "recoveryLocation.branch is not a plain branch name";
  if (!Object.prototype.hasOwnProperty.call(rec, "reviewHaltChain")) return "reviewHaltChain is missing";
  const c = rec.reviewHaltChain;
  if (c !== null && (!isObj(c) || !nonEmpty(c.firstHaltReason) || !nonEmpty(c.reviewPolicyDigest))) return "reviewHaltChain is malformed";
  return null;
}

/**
 * Solution 18: { status: "absent", path } | { status: "present", path, record } | { status: "unreadable", path, error }.
 * absent ONLY for an lstat that fails with ENOENT. Never throws. No existsSync: it is false on EACCES too.
 */
export function inspectOffRailHaltRecord(projectRoot, problemId) {
  let p = null;
  try {
    if (!nonEmpty(projectRoot)) return { status: "unreadable", path: null, error: "projectRoot is not a non-empty string" };
    if (!nonEmpty(problemId) || problemId === "." || problemId === ".." || problemId.includes("/") || problemId.includes("\\") || problemId.includes("\0")) {
      return { status: "unreadable", path: null, error: "problemId is not a usable record name" };
    }
    p = offRailHaltRecordPath(projectRoot, problemId);
    let st;
    try {
      st = fs.lstatSync(p);
    } catch (err) {
      if (err && err.code === "ENOENT") return { status: "absent", path: p };
      return { status: "unreadable", path: p, error: String(err?.message || err) };
    }
    if (!st.isFile()) return { status: "unreadable", path: p, error: "record path is not a regular file" };
    const rec = JSON.parse(fs.readFileSync(p, "utf8"));
    const defect = validateOffRailHaltRecordShape(rec, problemId);
    if (defect) return { status: "unreadable", path: p, error: defect };
    return { status: "present", path: p, record: rec };
  } catch (err) {
    return { status: "unreadable", path: p, error: String(err?.message || err) };
  }
}

/** The record when present, else null. null means ABSENT OR UNREADABLE: no guard decides on it (Solution 18). */
export function readOffRailHaltRecord(projectRoot, problemId) {
  const r = inspectOffRailHaltRecord(projectRoot, problemId);
  return r.status === "present" ? r.record : null;
}

function gitOut(projectRoot, args) {
  const r = spawnSync("git", args, { cwd: projectRoot, encoding: "utf8", timeout: GIT_TIMEOUT_MS });
  if (r.error) return { ok: false, error: String(r.error.message || r.error) };
  if (r.status !== 0) return { ok: false, error: `git ${args[0]} exited ${r.status}` };
  return { ok: true, out: String(r.stdout || "").trim() };
}

function count(projectRoot, args) {
  const r = gitOut(projectRoot, args);
  if (!r.ok) return r;
  if (!/^\d+$/.test(r.out)) return { ok: false, error: `non-integer count: ${r.out}` };
  return { ok: true, n: Number(r.out) };
}

/**
 * Solution 19: resolve exactly HEAD or refs/heads/<plain name> to a 40-hex commit id. Any other ref
 * form is refused before any spawn. A branch is read with `git show-ref --verify`, which requires the
 * exact ref path, so no tag (neither refs/tags/<name> nor refs/tags/refs/heads/<name>) can answer.
 */
function resolveRefToCommit(projectRoot, ref) {
  let oid;
  if (ref === "HEAD") {
    oid = "HEAD";
  } else if (typeof ref === "string" && ref.startsWith(BRANCH_REF_PREFIX) && isPlainBranchName(ref.slice(BRANCH_REF_PREFIX.length))) {
    const sr = gitOut(projectRoot, ["show-ref", "--verify", "--hash", "--", ref]);
    if (!sr.ok) return sr;
    if (!HEX40.test(sr.out)) return { ok: false, error: `${ref} did not resolve to a full object id` };
    oid = sr.out;
  } else {
    return { ok: false, error: "ref is neither HEAD nor refs/heads/<plain branch name>" };
  }
  const pc = gitOut(projectRoot, ["rev-parse", "--verify", "--quiet", `${oid}^{commit}`]);
  if (!pc.ok) return pc;
  if (!HEX40.test(pc.out)) return { ok: false, error: `${ref} did not peel to a full commit id` };
  return { ok: true, sha: pc.out };
}

function checkRangeInputs(projectRoot, record) {
  if (!nonEmpty(projectRoot)) return { ok: false, error: "projectRoot is not a non-empty string" };
  const commitId = record?.commitId;
  const start = record?.sessionStartCommit;
  if (typeof commitId !== "string" || !HEX40.test(commitId)) return { ok: false, error: "commitId is not 40 hex characters" };
  if (typeof start !== "string" || !HEX40.test(start)) return { ok: false, error: "sessionStartCommit is not 40 hex characters" };
  return { ok: true, commitId, start };
}

/**
 * Solution 20: the commit-id form, and the ONLY place the range formula is written. sha is a literal
 * 40-hex lowercase object id, never a name: anything else is ok false with no spawn. The peel must
 * print sha itself, so an annotated tag object (which peels to another commit) is refused. Never throws.
 */
export function measureHaltedRangeAtCommit({ projectRoot, record, sha } = {}) {
  try {
    const inputs = checkRangeInputs(projectRoot, record);
    if (!inputs.ok) return { ok: false, error: inputs.error };
    const { commitId, start } = inputs;
    if (typeof sha !== "string" || !HEX40.test(sha)) return { ok: false, error: "sha is not 40 lowercase hex characters" };
    const pc = gitOut(projectRoot, ["rev-parse", "--verify", "--quiet", `${sha}^{commit}`]);
    if (!pc.ok) return { ok: false, error: pc.error };
    if (pc.out !== sha) return { ok: false, error: `${sha} is not itself a commit object` };
    const total = count(projectRoot, ["rev-list", "--count", commitId, `^${start}`, "--"]);
    if (!total.ok) return { ok: false, error: total.error };
    const missing = count(projectRoot, ["rev-list", "--count", commitId, `^${start}`, `^${sha}`, "--"]);
    if (!missing.ok) return { ok: false, error: missing.error };
    return { ok: true, sha, total: total.n, missing: missing.n, containsAll: missing.n === 0, containsAny: missing.n < total.n };
  } catch (err) {
    return { ok: false, error: String(err?.message || err) };
  }
}

/** Solution 15: the one definition of "contains halted work". ref is HEAD or refs/heads/<plain name> (Solution 19); a SHA is refused. Never throws. */
export function measureHaltedRangeInRef({ projectRoot, record, ref } = {}) {
  try {
    const inputs = checkRangeInputs(projectRoot, record);
    if (!inputs.ok) return { ok: false, error: inputs.error };
    const resolved = resolveRefToCommit(projectRoot, ref);
    if (!resolved.ok) return { ok: false, error: resolved.error };
    const m = measureHaltedRangeAtCommit({ projectRoot, record, sha: resolved.sha });
    if (!m.ok) return { ok: false, error: m.error };
    return { ok: true, ref, sha: m.sha, total: m.total, missing: m.missing, containsAll: m.containsAll, containsAny: m.containsAny };
  } catch (err) {
    return { ok: false, error: String(err?.message || err) };
  }
}

/**
 * Solution 16: the rail's own failed-clear settle entry for this problemId's record, or null.
 * Synchronous, file reads only, no spawn, no write, never throws. Containment is NOT decided here:
 * the caller runs measureHaltedRangeInRef against toBranchRef(record.baseBranch).ref (refs/heads/<baseBranch>) after a non-null result.
 */
export function getOffRailHaltClearRetryEntry({ projectRoot, problemId } = {}) {
  try {
    const inspected = inspectOffRailHaltRecord(projectRoot, problemId);
    if (inspected.status !== "present") return null;
    const record = inspected.record;
    const same = (m) => !!m && typeof m === "object" && m.problemId === record.problemId && m.commitId === record.commitId && m.haltedAt === record.haltedAt;
    const text = fs.readFileSync(path.join(projectRoot, OFFRAIL_SESSION_LOG_REL), "utf8");
    const starts = new Map();
    const ended = new Set();
    let last = null;
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      let e;
      try { e = JSON.parse(line); } catch { continue; }
      if (!e || typeof e !== "object" || typeof e.sessionId !== "string") continue;
      if (e.startedAt) starts.set(e.sessionId, e);
      if (e.endedAt) ended.add(e.sessionId);
      if (e.haltRecordSettledAt && same(e.haltRecordCleared)) last = e;
    }
    if (!last || last.haltRecordCleared.cleared !== false || last.haltRecordCleared.kept !== false) return null;
    const start = starts.get(last.sessionId);
    if (!start || start.problemId !== record.problemId) return null;
    if (!same(start.resumedHalt) && !same(start.supersededHalt)) return null;
    if (!ended.has(last.sessionId)) return null;
    return { sessionId: last.sessionId, problemId: record.problemId, commitId: record.commitId, haltedAt: record.haltedAt, haltRecordSettledAt: last.haltRecordSettledAt, haltRecordCleared: last.haltRecordCleared };
  } catch {
    return null;
  }
}
