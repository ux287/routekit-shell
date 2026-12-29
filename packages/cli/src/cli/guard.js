// `routekit guard approve <storyId>`: the user signs an approval with their enrolled FIDO security key.
// A convenience only. The server trusts the signature, never this command, its terminal check or the
// file it writes, so nothing here is a security boundary. Only sign and print may be injected: the
// terminal check reads process.stdin and process.stdout and nothing else.
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const STORY_ID = /^backlog\.[A-Za-z0-9._-]+$/;
const DEFAULT_KEY = path.join(os.homedir(), '.ssh', 'routekit_guard_1');

// The review store and the verifier, from the MCP server package. Any failure throws.
async function loadGuardModules() {
  const store = await import('../../../mcp-rks/src/shared/guard-review-store.mjs');
  const verify = await import('../../../mcp-rks/src/shared/guard-approval-verify.mjs');
  return { readGuardReview: store.readGuardReview, displaySafe: store.displaySafe, ...verify };
}

// Signs message with the security key at keyFile. The key asks the user for a touch.
function sshSign(keyFile, message) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rks-guard-sign-'));
  try {
    const msg = path.join(dir, 'approval.txt');
    fs.writeFileSync(msg, message);
    const res = spawnSync('ssh-keygen', ['-Y', 'sign', '-n', 'routekit-guard-approval', '-f', keyFile, msg], {
      stdio: 'inherit',
      timeout: 120_000,
    });
    if (res.status !== 0) throw new Error(`ssh-keygen -Y sign failed (${res.error?.message || res.signal || `status ${res.status}`}).`);
    return fs.readFileSync(`${msg}.sig`, 'utf8');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * The positional arguments after `guard <sub>` in `args` (process.argv.slice(2) form: [cmd, sub, ...rest]),
 * skipping flags exactly as routekit.js parseArgs does: `--k=v` is one token, and `--k v` consumes the next
 * token when it does not start with `--`. A flag's value is therefore never taken as a positional.
 */
export function guardPositionals(args = []) {
  const parts = Array.isArray(args) ? args.map(String) : [];
  let idx = 1;
  if (parts[idx] && !parts[idx].startsWith('--')) idx += 1; // the subcommand
  const out = [];
  while (idx < parts.length) {
    const token = parts[idx];
    if (!token.startsWith('--')) {
      out.push(token);
      idx += 1;
      continue;
    }
    const eq = token.indexOf('=');
    const value = eq === -1 ? '' : token.slice(eq + 1);
    const next = parts[idx + 1];
    idx += value === '' && next !== undefined && !next.startsWith('--') ? 2 : 1;
  }
  return out;
}

export async function handleGuardCommand({ sub, kv = {}, args = [] } = {}, deps = {}) {
  // The terminal check is never taken from deps, so a caller cannot pretend to be a terminal.
  const isTTY = Boolean(process.stdin.isTTY && process.stdout.isTTY);
  const { sign = sshSign, print = console.log } = deps;
  // The story ids are the positionals after the subcommand, never a flag's value: one or more, each a
  // well-formed story id and none repeated. Anything else refuses the whole command.
  const positionals = guardPositionals(args);
  const storyId = positionals.length === 1 && STORY_ID.test(positionals[0]) ? positionals[0] : null;
  const storyIds = positionals.length > 0 && positionals.every((p) => STORY_ID.test(p)) && new Set(positionals).size === positionals.length
    ? positionals
    : null;
  if (sub !== 'approve' || !storyIds) {
    return { ok: false, reason: 'usage', error: 'Usage: routekit guard approve <storyId> [<storyId>...] [--key=<your security key file>]' };
  }
  const batch = storyIds.length > 1;
  if (!isTTY) {
    return { ok: false, reason: 'not_a_terminal', error: 'Run this yourself in an interactive terminal, with your security key plugged in. The key will ask for its PIN and a touch.' };
  }
  const projectRoot = path.resolve(kv.path || process.cwd());
  const {
    readGuardReview, displaySafe, approvalMessage, approvalBatchMessage, loadTrustAnchor, verifyApprovalSignature,
    GuardApprovalUnverifiable, TRUST_ANCHOR_PATH,
  } = await loadGuardModules();
  // Every story's review is read and checked before anything is printed or signed: one story that
  // cannot be approved refuses the whole batch, and costs no touch.
  const reviews = [];
  for (const id of [...storyIds].sort(byStoryId)) {
    const { key, entries } = readGuardReview(projectRoot, id);
    if (!key || !Array.isArray(entries) || entries.length === 0) {
      return { ok: false, reason: 'no_guard_review', error: `${id} has no guard review. Run /arch first.` };
    }
    if (entries.some((e) => e.result === 'weaker')) {
      const error = batch
        ? `ARCH found that ${id} makes a guard weaker. It cannot be approved, so nothing in this batch was signed.`
        : 'ARCH found that this story makes a guard weaker. It cannot be approved.';
      return { ok: false, reason: 'guard_weakened', error };
    }
    reviews.push({ storyId: id, key, entries });
  }
  // The trust anchor is loaded before anything is printed or signed, so an unverifiable anchor costs no touch.
  let anchorKeys;
  try {
    anchorKeys = loadTrustAnchor();
  } catch (err) {
    if (err instanceof GuardApprovalUnverifiable) {
      return { ok: false, reason: 'guard_approval_unverifiable', anchorReason: err.reason, error: err.message };
    }
    return {
      ok: false,
      reason: 'guard_approval_unverifiable',
      anchorReason: 'anchor_unreadable',
      error: `The trust anchor at ${TRUST_ANCHOR_PATH} could not be read (${err?.message || err}). Nothing was signed or recorded.`,
    };
  }
  for (const r of reviews) {
    if (batch) print(`\n== ${displaySafe(r.storyId)} ==`);
    for (const e of r.entries) {
      // ARCH-written text: control characters (ESC and the rest) are shown escaped, never sent raw.
      print(`\n${displaySafe(e.file)} (${displaySafe(e.result)})\n  today: ${e.today ? displaySafe(e.today) : '(new file)'}\n  after: ${displaySafe(e.after)}`);
    }
  }
  // One story signs the v1 message, byte-identical to before; two or more sign one v2 batch message.
  const message = batch
    ? approvalBatchMessage(reviews.map(({ storyId: id, key }) => ({ storyId: id, key })))
    : approvalMessage(storyId, reviews[0].key);
  const approving = batch ? `these ${reviews.length} stories: ${reviews.map((r) => r.storyId).join(', ')}` : storyId;
  print(`\nEnter your security key PIN and touch the key to approve ${approving}.`);
  const signature = sign(kv.key || DEFAULT_KEY, message);
  // Early feedback only: the server verifies again, against the anchor as it is then, on every check.
  // The one refusal site for both a single story and a batch.
  if (!verifyApprovalSignature({ message, armored: signature, anchorKeys })) {
    return { ok: false, reason: 'signature_not_enrolled', error: 'That signature is not from an enrolled security key with PIN and touch, so nothing was recorded. A guard key must be generated with: ssh-keygen -t ed25519-sk -O verify-required' };
  }
  if (batch) return writeBatchRecords(projectRoot, reviews, message, signature);
  const { key } = reviews[0];
  const body = JSON.stringify({ storyId, key, signature, approvedAt: new Date().toISOString() }, null, 2) + '\n';
  try {
    const file = writeApprovalRecord(projectRoot, storyId, body);
    return { ok: true, file };
  } catch (err) {
    return { ok: false, reason: 'approval_write_failed', error: `The approval was not recorded (${err?.message || err}). Nothing was written.` };
  }
}

function byStoryId(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * One version-2 record per story of a signed batch, each holding the whole signed message and the shared
 * signature. Writing stops at the first failure. written and notWritten come from what writeApprovalRecord
 * actually did, never from the input list, and every story of the batch is in exactly one of them.
 */
function writeBatchRecords(projectRoot, reviews, message, signature) {
  const approvedAt = new Date().toISOString();
  const written = [];
  const files = [];
  let failure = null;
  for (const r of reviews) {
    if (failure) break;
    const body = JSON.stringify({ version: 2, storyId: r.storyId, key: r.key, message, signature, approvedAt }, null, 2) + '\n';
    try {
      files.push(writeApprovalRecord(projectRoot, r.storyId, body));
      written.push(r.storyId);
    } catch (err) {
      failure = { storyId: r.storyId, error: err?.message || String(err) };
    }
  }
  if (!failure) return { ok: true, files };
  const notWritten = reviews.map((r) => r.storyId).filter((id) => !written.includes(id));
  const error =
    `The batch approval was not fully recorded (${failure.storyId}: ${failure.error}). ` +
    `Recorded: ${written.length ? written.join(', ') : 'none'}. ` +
    `Not recorded: ${notWritten.join(', ')}. Approve the stories not recorded again.`;
  return { ok: false, reason: 'approval_write_failed', written, notWritten, error };
}

/** The success line(s) the CLI prints: one `guard: approval recorded in <file>` per record written. */
export function approvalRecordedText(res) {
  const files = Array.isArray(res?.files) ? res.files : [res?.file];
  return files.map((file) => `guard: approval recorded in ${file}`).join('\n');
}

const APPROVALS_PARTS = ['.rks', 'state', 'guard-approvals'];

/**
 * Write the approval record at <projectRoot>/.rks/state/guard-approvals/<storyId>.json, atomically and
 * never through a symlink: each folder from the project root down is created one level at a time, must
 * not be a symlink and must be a real folder, and the approvals folder must resolve (realpath) inside the
 * resolved project root. The record is written to a new temp file in that folder (O_CREAT|O_EXCL, and
 * O_NOFOLLOW where the platform has it), flushed, then renamed into place. Any failure throws and leaves
 * no record and no temp file behind.
 */
export function writeApprovalRecord(projectRoot, storyId, body) {
  if (!STORY_ID.test(String(storyId))) throw new Error(`not a story id: ${JSON.stringify(storyId)}`);
  const realRoot = fs.realpathSync(projectRoot);
  let dir = realRoot;
  for (const part of APPROVALS_PARTS) {
    dir = path.join(dir, part);
    let st = null;
    try {
      st = fs.lstatSync(dir);
    } catch (err) {
      if (err?.code !== 'ENOENT') throw err;
      fs.mkdirSync(dir, { mode: 0o755 });
      st = fs.lstatSync(dir);
    }
    if (st.isSymbolicLink()) throw new Error(`${path.relative(realRoot, dir)} is a symlink; refusing to write through it`);
    if (!st.isDirectory()) throw new Error(`${path.relative(realRoot, dir)} is not a folder`);
  }
  const realDir = fs.realpathSync(dir);
  const fromRoot = path.relative(realRoot, realDir);
  if (realDir !== dir || fromRoot.startsWith('..') || path.isAbsolute(fromRoot)) {
    throw new Error(`the approvals folder resolves outside the project root (${realDir})`);
  }
  const file = path.join(realDir, `${storyId}.json`);
  try {
    if (fs.lstatSync(file).isSymbolicLink()) throw new Error(`${path.relative(realRoot, file)} is a symlink; refusing to replace it`);
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err;
  }
  const tmp = path.join(realDir, `.${storyId}.${process.pid}.${crypto.randomBytes(8).toString('hex')}.tmp`);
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
