// `routekit phase approve <storyId> [<path>...] [--at=<commit>] [--key=<file>] [--path=<projectRoot>]`: the user signs
// the exact bytes of an enforcement change with their enrolled FIDO security key
// (backlog.feat.phase-repair-enforcement-approval-signed). A convenience only: the server trusts the signature, never
// this command, its terminal check or the file it writes. Only sign and print may be injected; the terminal check
// reads process.stdin and process.stdout and nothing else.
import { execFileSync, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { guardPositionals } from "./guard.js";

const STORY_ID = /^backlog\.[A-Za-z0-9._-]+$/;
const COMMIT_ISH = /^[0-9a-f]{7,64}$/;
const DEFAULT_KEY = path.join(os.homedir(), ".ssh", "routekit_guard_1");
const APPROVALS_PARTS = [".rks", "state", "phase-approvals"];
const USAGE = "Usage: routekit phase approve <storyId> [<path>...] [--at=<commit>] [--key=<your security key file>] [--path=<projectRoot>]";

// The phase-approval helpers and the verifier, from the MCP server package. Any failure throws.
async function loadModules() {
  const approval = await import("../../../mcp-rks/src/shared/phase-repair-approval.mjs");
  const verify = await import("../../../mcp-rks/src/shared/guard-approval-verify.mjs");
  return { ...approval, loadTrustAnchor: verify.loadTrustAnchor, verifyApprovalSignature: verify.verifyApprovalSignature };
}

// Signs message with the security key at keyFile, under the guard-approval namespace (the phase message header keeps
// it apart from a guard approval). The key asks the user for its PIN and a touch.
function sshSign(keyFile, message) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rks-phase-sign-"));
  try {
    const msg = path.join(dir, "approval.txt");
    fs.writeFileSync(msg, message);
    const res = spawnSync("ssh-keygen", ["-Y", "sign", "-n", "routekit-guard-approval", "-f", keyFile, msg], { stdio: "inherit", timeout: 120_000 });
    if (res.status !== 0) throw new Error(`ssh-keygen -Y sign failed (${res.error?.message || res.signal || `status ${res.status}`}).`);
    return fs.readFileSync(`${msg}.sig`, "utf8");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function git(projectRoot, args) {
  return execFileSync("git", args, { cwd: projectRoot, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
}

/** Text safe to print: every control character except newline and tab is shown as \xNN, never sent raw. */
export function escapeControl(text) {
  return String(text).replace(/[\x00-\x08\x0b-\x1f\x7f\x9b]/g, (c) => `\\x${c.charCodeAt(0).toString(16).padStart(2, "0")}`);
}

/** Every path that differs from HEAD in the working tree, tracked or untracked, sorted, and the untracked subset. */
export function workingTreeChanges(projectRoot) {
  const tracked = git(projectRoot, ["diff", "--name-only", "--no-renames", "-z", "HEAD"]).split("\0").filter(Boolean);
  const untracked = git(projectRoot, ["ls-files", "--others", "--exclude-standard", "-z"]).split("\0").filter(Boolean);
  return { paths: [...new Set([...tracked, ...untracked])].sort(), untracked: new Set(untracked) };
}

export async function handlePhaseCommand({ sub, kv = {}, args = [] } = {}, deps = {}) {
  // The terminal check is never taken from deps, so a caller cannot pretend to be a terminal.
  const isTTY = Boolean(process.stdin.isTTY && process.stdout.isTTY);
  const { sign = sshSign, print = console.log } = deps;
  const [storyId, ...named] = guardPositionals(args);
  if (sub !== "approve" || typeof storyId !== "string" || !STORY_ID.test(storyId) || new Set(named).size !== named.length) {
    return { ok: false, reason: "usage", error: USAGE };
  }
  const at = kv.at === undefined ? null : String(kv.at);
  if (at !== null && !COMMIT_ISH.test(at)) return { ok: false, reason: "usage", error: `--at takes a commit sha. ${USAGE}` };
  if (at !== null && named.length === 0) return { ok: false, reason: "usage", error: `--at needs the paths to approve, as the refusal named them. ${USAGE}` };
  if (!isTTY) {
    return { ok: false, reason: "not_a_terminal", error: "Run this yourself in an interactive terminal, with your security key plugged in. The key will ask for its PIN and a touch." };
  }
  const projectRoot = path.resolve(kv.path || process.cwd());
  const m = await loadModules();
  // The trust anchor is loaded before anything is printed or signed, so an unverifiable anchor costs no touch.
  let anchorKeys;
  try {
    anchorKeys = m.loadTrustAnchor();
  } catch (err) {
    return { ok: false, reason: "phase_approval_unverifiable", anchorReason: err?.reason ?? "anchor_unreadable", error: `${err?.message || err} Nothing was signed or recorded.` };
  }
  let commit = null;
  let files;
  try {
    if (at !== null) commit = git(projectRoot, ["rev-parse", "--verify", `${at}^{commit}`]).trim();
    const changes = commit === null ? workingTreeChanges(projectRoot) : { paths: [], untracked: new Set() };
    const list = named.length > 0 ? named : changes.paths;
    if (list.length === 0) {
      return { ok: false, reason: "nothing_to_approve", error: "No file differs from HEAD, so there is nothing to sign. For a story that already shipped, pass --at=<evidence commit> and the enforcement files the refusal named." };
    }
    const bad = list.find((p) => !m.safeRelPath(p));
    if (bad !== undefined) return { ok: false, reason: "usage", error: `not a project-relative path: ${escapeControl(bad)}. ${USAGE}` };
    files = list.map((p) => {
      const buf = commit !== null ? m.bytesAtCommit(projectRoot, commit, p) : m.bytesInWorkingTree(projectRoot, p);
      return { path: p, sha256: buf === null ? "absent" : m.sha256Hex(buf), buf };
    });
    // The diff is printed before anything is signed. Control characters are escaped so a change cannot hide lines.
    if (commit !== null) {
      print(escapeControl(git(projectRoot, ["show", "--no-color", "--no-ext-diff", "--no-textconv", "--format=commit %H%n%n%s%n", commit, "--", ...list])));
    } else {
      print(escapeControl(git(projectRoot, ["diff", "--no-color", "--no-ext-diff", "--no-textconv", "HEAD", "--", ...list])));
      for (const f of files) {
        if (changes.untracked.has(f.path) && f.buf !== null) print(escapeControl(`\nnew file ${f.path}\n${f.buf.toString("utf8")}`));
      }
    }
  } catch (err) {
    return { ok: false, reason: "read_failed", error: `The files could not be read (${err?.message || err}). Nothing was signed or recorded.` };
  }
  const message = m.phaseApprovalMessage({ storyId, files: files.map((f) => ({ path: f.path, sha256: f.sha256 })) });
  print(`\nYou are approving these exact bytes for ${storyId}${commit !== null ? ` at commit ${commit}` : " as they are in the working tree"}:`);
  for (const f of files) print(`  ${escapeControl(f.path)}  ${f.sha256}`);
  print("\nEnter your security key PIN and touch the key to approve them.");
  const signature = sign(kv.key || DEFAULT_KEY, message);
  // Early feedback only: the server verifies again, against the anchor as it is then, on every check.
  if (!m.verifyApprovalSignature({ message, armored: signature, anchorKeys })) {
    return { ok: false, reason: "signature_not_enrolled", error: "That signature is not from an enrolled security key with PIN and touch, so nothing was recorded." };
  }
  const body = JSON.stringify({ version: 1, storyId, message, signature, ...(commit !== null ? { commit } : {}), approvedAt: new Date().toISOString() }, null, 2) + "\n";
  try {
    return { ok: true, file: writePhaseApprovalRecord(projectRoot, storyId, body) };
  } catch (err) {
    return { ok: false, reason: "approval_write_failed", error: `The approval was not recorded (${err?.message || err}). Nothing was written.` };
  }
}

/** The line routekit phase approve prints on success: the one record file it wrote, never "undefined". */
export function phaseApprovalRecordedText(res) {
  const file = typeof res?.file === "string" && res.file !== "" ? res.file : "(no record file was reported)";
  return `phase: approval recorded in ${file}`;
}

/**
 * Write <projectRoot>/.rks/state/phase-approvals/<storyId>.json atomically and never through a symlink, the same
 * way guard.js writeApprovalRecord writes a guard approval. Any failure throws and leaves no record or temp file.
 */
export function writePhaseApprovalRecord(projectRoot, storyId, body) {
  if (!STORY_ID.test(String(storyId))) throw new Error(`not a story id: ${JSON.stringify(storyId)}`);
  const realRoot = fs.realpathSync(projectRoot);
  let dir = realRoot;
  for (const part of APPROVALS_PARTS) {
    dir = path.join(dir, part);
    let st = null;
    try {
      st = fs.lstatSync(dir);
    } catch (err) {
      if (err?.code !== "ENOENT") throw err;
      fs.mkdirSync(dir, { mode: 0o755 });
      st = fs.lstatSync(dir);
    }
    if (st.isSymbolicLink()) throw new Error(`${path.relative(realRoot, dir)} is a symlink; refusing to write through it`);
    if (!st.isDirectory()) throw new Error(`${path.relative(realRoot, dir)} is not a folder`);
  }
  const realDir = fs.realpathSync(dir);
  const fromRoot = path.relative(realRoot, realDir);
  if (realDir !== dir || fromRoot.startsWith("..") || path.isAbsolute(fromRoot)) {
    throw new Error(`the approvals folder resolves outside the project root (${realDir})`);
  }
  const file = path.join(realDir, `${storyId}.json`);
  try {
    if (fs.lstatSync(file).isSymbolicLink()) throw new Error(`${path.relative(realRoot, file)} is a symlink; refusing to replace it`);
  } catch (err) {
    if (err?.code !== "ENOENT") throw err;
  }
  const tmp = path.join(realDir, `.${storyId}.${process.pid}.${crypto.randomBytes(8).toString("hex")}.tmp`);
  const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW || 0);
  let fd = null;
  try {
    fd = fs.openSync(tmp, flags, 0o600);
    fs.writeFileSync(fd, body);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(tmp, file);
  } catch (err) {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch { /* already failing */ }
    }
    try { fs.rmSync(tmp, { force: true }); } catch { /* already failing */ }
    throw err;
  }
  return file;
}
