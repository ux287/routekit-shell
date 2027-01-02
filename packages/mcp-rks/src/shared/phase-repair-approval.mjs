// The only approval that releases an enforcement-held phase in rks_phase_repair, and the approval that
// rks_guardrails_review_preview reports (backlog.feat.phase-repair-enforcement-approval-signed).
// A record counts only through a verified security-key signature over the exact bytes of every file it
// approves: never through its location, its author, the CLI that wrote it or a tool argument.
// It is signed under the guard-approval namespace with the same key and trust anchor; its message header
// "routekit-phase-approval v1" keeps it apart from a guard approval (v1 or v2), so neither replays as the other.
// Every doubt answers "not verified" or "unverifiable", never "verified".
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { GuardApprovalUnverifiable, loadTrustAnchor, verifyApprovalSignature } from "./guard-approval-verify.mjs";

export const PHASE_APPROVAL_HEADER = "routekit-phase-approval v1\n";
export const PHASE_APPROVALS_PARTS = [".rks", "state", "phase-approvals"];
const STORY_ID = /^backlog\.[A-Za-z0-9._-]+$/;
const STORY_LINE = /^story (backlog\.[A-Za-z0-9._-]+)$/;
const FILE_LINE = /^file (\S+) ([0-9a-f]{64}|absent)$/;
const DIGEST = /^(?:[0-9a-f]{64}|absent)$/;
const FULL_SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const GIT_MAX_BUFFER = 64 * 1024 * 1024;

/**
 * The command the user runs to approve: the only route past the enforcement hold. With files, it names
 * every file the check compares (sorted, de-duplicated, unsafe paths left out because they can never be
 * signed), so the CLI signs exactly those and not the working-tree changes. With a full commit sha and at
 * least one file, it adds --at=<commit>, so the CLI signs their bytes at that commit: rks_phase_repair
 * compares the bytes at the evidence commit, which a shipped story no longer has in its working-tree diff.
 * With no file it is the bare command.
 */
export function phaseApproveCommand(storyId, { files = [], commit = null } = {}) {
  const paths = [...new Set((Array.isArray(files) ? files : []).filter((f) => safeRelPath(f)))].sort();
  const pathPart = paths.length > 0 ? ` ${paths.join(" ")}` : "";
  const atPart = paths.length > 0 && typeof commit === "string" && FULL_SHA.test(commit) ? ` --at=${commit}` : "";
  return `routekit phase approve ${storyId}${pathPart}${atPart}`;
}

/** True for a project-relative path: no whitespace, no backslash, not absolute, no empty, "." or ".." segment. */
export function safeRelPath(p) {
  if (typeof p !== "string" || p === "" || /[\s\\]/.test(p) || p.startsWith("/")) return false;
  return p.split("/").every((seg) => seg !== "" && seg !== "." && seg !== "..");
}

/**
 * The exact text the user's security key signs. files: [{ path, sha256 }], sha256 lowercase hex or "absent".
 * Throws on a malformed story id, an empty list, an unsafe path, a malformed digest or a path given twice.
 * File lines are sorted by path (code-unit order) whatever the input order.
 */
export function phaseApprovalMessage({ storyId, files } = {}) {
  if (typeof storyId !== "string" || !STORY_ID.test(storyId)) throw new Error(`not a story id: ${JSON.stringify(storyId)}`);
  if (!Array.isArray(files) || files.length === 0) throw new Error("a phase approval needs at least one file");
  const seen = new Set();
  const lines = [];
  for (const f of files) {
    const p = f?.path;
    const d = f?.sha256;
    if (!safeRelPath(p)) throw new Error(`not a project-relative path: ${JSON.stringify(p)}`);
    if (typeof d !== "string" || !DIGEST.test(d)) throw new Error(`not a SHA-256 or "absent" for ${p}`);
    if (seen.has(p)) throw new Error(`path given twice: ${p}`);
    seen.add(p);
    lines.push({ p, d });
  }
  lines.sort((a, b) => (a.p < b.p ? -1 : a.p > b.p ? 1 : 0));
  return `${PHASE_APPROVAL_HEADER}story ${storyId}\n${lines.map(({ p, d }) => `file ${p} ${d}\n`).join("")}`;
}

/**
 * { storyId, files: Map(path -> digest) } for exactly what phaseApprovalMessage builds, or null for anything
 * else: the header, one story line, at least one file line, paths strictly ascending, every line
 * newline-terminated, and nothing more.
 */
export function parsePhaseApprovalMessage(text) {
  if (typeof text !== "string" || !text.startsWith(PHASE_APPROVAL_HEADER) || !text.endsWith("\n")) return null;
  const lines = text.slice(PHASE_APPROVAL_HEADER.length).split("\n");
  lines.pop(); // the empty string after the final newline
  const head = STORY_LINE.exec(lines.shift() ?? "");
  if (!head || lines.length === 0) return null;
  const files = new Map();
  let prev = null;
  for (const line of lines) {
    const m = FILE_LINE.exec(line);
    if (!m || !safeRelPath(m[1])) return null;
    if (prev !== null && !(m[1] > prev)) return null;
    files.set(m[1], m[2]);
    prev = m[1];
  }
  return { storyId: head[1], files };
}

export function sha256Hex(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

/** The SHA256: fingerprint (ssh-keygen -l form) of the public key inside an armored SSH signature, or null. */
export function signerFingerprint(armored) {
  try {
    const head = "-----BEGIN SSH SIGNATURE-----";
    const foot = "-----END SSH SIGNATURE-----";
    const text = String(armored).trim();
    if (!text.startsWith(head) || !text.endsWith(foot)) return null;
    const blob = Buffer.from(text.slice(head.length, -foot.length).replace(/\s+/g, ""), "base64");
    if (blob.length < 14 || blob.subarray(0, 6).toString("latin1") !== "SSHSIG") return null;
    const len = blob.readUInt32BE(10);
    const key = blob.subarray(14, 14 + len);
    if (len === 0 || key.length !== len) return null;
    return `SHA256:${crypto.createHash("sha256").update(key).digest("base64").replace(/=+$/, "")}`;
  } catch {
    return null;
  }
}

/** A file's bytes at a commit, or null when the commit's tree does not contain the path. Any git failure throws. */
export function bytesAtCommit(projectRoot, commit, relPath) {
  if (!safeRelPath(relPath)) throw new Error(`not a project-relative path: ${JSON.stringify(relPath)}`);
  const opts = { cwd: projectRoot, maxBuffer: GIT_MAX_BUFFER, stdio: ["ignore", "pipe", "pipe"] };
  const listed = execFileSync("git", ["ls-tree", "-z", "--full-tree", commit, "--", relPath], { ...opts, encoding: "utf8" });
  if (listed === "") return null;
  return execFileSync("git", ["cat-file", "blob", `${commit}:${relPath}`], opts);
}

/** A file's bytes in the working tree, or null when it does not exist. Any other read failure throws. */
export function bytesInWorkingTree(projectRoot, relPath) {
  if (!safeRelPath(relPath)) throw new Error(`not a project-relative path: ${JSON.stringify(relPath)}`);
  try {
    return fs.readFileSync(path.join(projectRoot, relPath));
  } catch (err) {
    if (err?.code === "ENOENT") return null;
    throw err;
  }
}

/** The stored record for storyId: { status: "missing" | "unreadable" | "present", file, ... }. Never throws. */
export function readPhaseApprovalRecord(projectRoot, storyId) {
  if (typeof storyId !== "string" || !STORY_ID.test(storyId)) return { status: "unreadable", file: null, error: "not a story id" };
  const file = path.join(projectRoot, ...PHASE_APPROVALS_PARTS, `${storyId}.json`);
  let raw;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch (err) {
    if (err?.code === "ENOENT") return { status: "missing", file };
    return { status: "unreadable", file, error: err?.message || String(err) };
  }
  let rec;
  try {
    rec = JSON.parse(raw);
  } catch (err) {
    return { status: "unreadable", file, error: `not JSON (${err?.message || err})` };
  }
  if (!rec || typeof rec !== "object" || rec.storyId !== storyId || typeof rec.message !== "string" || typeof rec.signature !== "string") {
    return { status: "unreadable", file, error: "not a phase approval record for this story" };
  }
  return { status: "present", file, message: rec.message, signature: rec.signature };
}

/**
 * Verify the stored phase approval of storyId over the bytes bytesOf(path) returns for each of files.
 * Returns { status: "verified", fingerprint, files: [{ path, sha256 }], ... }, { status: "missing" | "invalid", message, ... }
 * or { status: "unverifiable", reason, message, ... }; every result carries approveCommand. Never throws.
 * loadAnchor and bytesOf exist for tests and the two wrappers below; no tool argument reaches them.
 */
export function verifyPhaseApproval({ projectRoot, storyId, files, bytesOf, commit = null, loadAnchor = loadTrustAnchor } = {}) {
  const approveCommand = phaseApproveCommand(storyId, { files, commit });
  const wanted = [...new Set((Array.isArray(files) ? files : []).filter((f) => typeof f === "string" && f !== ""))].sort();
  if (wanted.length === 0) return { status: "invalid", approveCommand, message: "No enforcement files were named, so there is nothing to verify." };
  const rec = readPhaseApprovalRecord(projectRoot, storyId);
  if (rec.status === "missing") {
    return { status: "missing", approveCommand, recordFile: rec.file, message: `No signed phase approval is stored for ${storyId}. The user approves the enforcement change by running '${approveCommand}' in their own terminal.` };
  }
  if (rec.status !== "present") {
    return { status: "invalid", approveCommand, recordFile: rec.file, message: `The phase approval record cannot be used (${rec.error}). The user runs '${approveCommand}' again.` };
  }
  let anchorKeys;
  try {
    anchorKeys = loadAnchor();
  } catch (err) {
    const reason = err instanceof GuardApprovalUnverifiable && typeof err.reason === "string" ? err.reason : "anchor_unreadable";
    return { status: "unverifiable", reason, approveCommand, recordFile: rec.file, message: String(err?.message || err) };
  }
  if (!verifyApprovalSignature({ message: rec.message, armored: rec.signature, anchorKeys })) {
    return { status: "invalid", approveCommand, recordFile: rec.file, message: `The stored phase approval for ${storyId} is not signed by an enrolled security key with PIN and touch. The user runs '${approveCommand}' again.` };
  }
  const parsed = parsePhaseApprovalMessage(rec.message);
  if (!parsed || parsed.storyId !== storyId) {
    return { status: "invalid", approveCommand, recordFile: rec.file, message: `The signed message is not a routekit-phase-approval v1 message for ${storyId}.` };
  }
  const covered = [];
  const mismatched = [];
  for (const p of wanted) {
    if (!safeRelPath(p)) {
      mismatched.push({ path: p, problem: "unsafe_path" });
      continue;
    }
    if (!parsed.files.has(p)) {
      mismatched.push({ path: p, problem: "not_signed" });
      continue;
    }
    let buf;
    try {
      buf = bytesOf(p);
    } catch (err) {
      return { status: "unverifiable", reason: "bytes_unreadable", approveCommand, recordFile: rec.file, message: `${p} could not be read (${err?.message || err}).` };
    }
    const actual = buf === null || buf === undefined ? "absent" : sha256Hex(buf);
    if (actual !== parsed.files.get(p)) {
      mismatched.push({ path: p, problem: "bytes_differ", signed: parsed.files.get(p), actual });
      continue;
    }
    covered.push({ path: p, sha256: actual });
  }
  if (mismatched.length > 0) {
    return {
      status: "invalid",
      approveCommand,
      recordFile: rec.file,
      mismatched,
      message:
        `The signed phase approval for ${storyId} does not cover the exact bytes of: ${mismatched.map((x) => `${x.path} (${x.problem})`).join(", ")}. The user signs the bytes that ship with '${approveCommand}'.` +
        (mismatched.some((x) => x.problem === "unsafe_path")
          ? " A path marked unsafe_path (whitespace, a backslash, an absolute path, or an empty, '.' or '..' segment) can never be signed, so no phase approval can release the hold for it; the file must be renamed in a new change."
          : ""),
    };
  }
  const fingerprint = signerFingerprint(rec.signature);
  if (!fingerprint) return { status: "invalid", approveCommand, recordFile: rec.file, message: "The signing key's fingerprint could not be read." };
  return { status: "verified", fingerprint, files: covered, approveCommand, recordFile: rec.file, message: `Signed by ${fingerprint}.` };
}

/**
 * rks_phase_repair's check: the bytes of every enforcement file of the review record at the evidence commit.
 * null when the record lists no enforcement file. Never throws.
 */
export function phaseApprovalFor(projectRoot, storyId, reviewRecord, evidenceCommit) {
  const files = Array.isArray(reviewRecord?.enforcementFiles) ? reviewRecord.enforcementFiles.filter((f) => typeof f === "string" && f !== "") : [];
  if (files.length === 0) return null;
  if (typeof evidenceCommit !== "string" || !FULL_SHA.test(evidenceCommit)) {
    return { status: "unverifiable", reason: "no_evidence_commit", approveCommand: phaseApproveCommand(storyId, { files }), message: `The evidence commit '${evidenceCommit}' is not a full sha, so the signed bytes cannot be compared.` };
  }
  try {
    return verifyPhaseApproval({ projectRoot, storyId, files, commit: evidenceCommit, bytesOf: (p) => bytesAtCommit(projectRoot, evidenceCommit, p) });
  } catch (err) {
    return { status: "unverifiable", reason: "verify_threw", approveCommand: phaseApproveCommand(storyId, { files, commit: evidenceCommit }), message: String(err?.message || err) };
  }
}

/** The preview's report: the working-tree bytes of the given enforcement files. Never throws; decides nothing. */
export function previewPhaseApproval(projectRoot, storyId, files) {
  try {
    if (typeof storyId !== "string" || !STORY_ID.test(storyId)) {
      return { status: "missing", approveCommand: null, message: "The off-rail session names no story, so no phase approval can apply." };
    }
    return verifyPhaseApproval({ projectRoot, storyId, files, bytesOf: (p) => bytesInWorkingTree(projectRoot, p) });
  } catch (err) {
    return { status: "unverifiable", reason: "verify_threw", approveCommand: null, message: String(err?.message || err) };
  }
}
