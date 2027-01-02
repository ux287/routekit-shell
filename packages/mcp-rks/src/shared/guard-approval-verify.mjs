// Verifies a guard approval: an SSH signature (PROTOCOL.sshsig) made by a FIDO security key
// (sk-ssh-ed25519@openssh.com, PROTOCOL.u2f) whose public key is in the root-owned trust anchor.
// Plain Node; never shells out. Every doubt answers "not verified" or "untrusted", never "allow".
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const TRUST_ANCHOR_PATH = '/etc/routekit/guard-signers';
export const SIG_NAMESPACE = 'routekit-guard-approval';
export const SK_ED25519 = 'sk-ssh-ed25519@openssh.com';
export const FLAG_USER_PRESENT = 0x01;
export const FLAG_USER_VERIFIED = 0x04;
export const FLAG_EXTENSIONS = 0x80;

// backlog.feat.system-file-signed-apply-rail: every namespace an anchor line may list and a verifier may
// ask for. Closed: a name not here is refused wherever it appears. Listing a name authorises nothing by
// itself, because a key counts for a namespace only when its own anchor line lists that namespace.
export const KNOWN_NAMESPACES = Object.freeze([
  SIG_NAMESPACE,
  'routekit-system-file',
  'routekit-ship-approval',
  'routekit-phase-approval',
]);

export class GuardApprovalUnverifiable extends Error {
  constructor(reason, message) {
    super(message);
    this.reason = reason;
  }
}

export const ENROL_HELP =
  `No security key is enrolled in ${TRUST_ANCHOR_PATH}, so no guard approval can be verified. Enrol each key with: ` +
  'printf \'routekit-guard namespaces="routekit-guard-approval" %s\\n\' "$(cat ~/.ssh/routekit_guard_1.pub)" | sudo sh -c \'export LC_ALL=C && line=$(cat) && test "$(printf "%s\\n" "$line" | grep -c "")" = 1 && printf "%s\\n" "$line" | grep -Eqx "routekit-guard namespaces=\\"routekit-guard-approval\\" sk-ssh-ed25519@openssh[.]com [ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/]+={0,2}( [ ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789@._+-]*)?" && ' +
  'umask 022 && mkdir -p -m 0755 /etc/routekit && test ! -L /etc/routekit && test -n "$(find /etc/routekit -prune -type d -user 0 ! -perm -020 ! -perm -002)" && chown 0:0 /etc/routekit && chmod 0755 /etc/routekit && ' +
  '{ { test ! -e /etc/routekit/guard-signers && test ! -L /etc/routekit/guard-signers; } || test -n "$(find /etc/routekit/guard-signers -prune -type f -user 0 -links 1 ! -perm -020 ! -perm -002)"; } && printf "%s\\n" "$line" >> /etc/routekit/guard-signers && chown 0:0 /etc/routekit/guard-signers && chmod 0644 /etc/routekit/guard-signers || { echo "enrolment stopped: a step failed, or /etc/routekit or its guard-signers is not root-owned and closed to group and other writes" >&2; exit 1; }\'';

/** The exact text a user signs to approve one story at one approval key. */
export function approvalMessage(storyId, key) {
  return `routekit-guard-approval v1\nstory ${storyId}\nkey ${key}\n`;
}

// The v2 batch message: a header that differs from v1, so a signature over one version can never be
// read as the other, then one `story <id> key <key>` line per story, sorted by id, each id once.
const BATCH_HEADER = 'routekit-guard-approval v2\n';
const BATCH_LINE = /^story (backlog\.[A-Za-z0-9._-]+) key ([0-9a-f]{64})$/;
const BATCH_STORY_ID = /^backlog\.[A-Za-z0-9._-]+$/;
const BATCH_KEY = /^[0-9a-f]{64}$/;

/**
 * The exact text a user signs to approve several stories with one signature. pairs is an array of
 * { storyId, key }. Throws on an empty list, a malformed story id, a key that is not 64 lowercase hex
 * characters, or a story id given twice. Lines are sorted by story id (code-unit order) whatever the input order.
 */
export function approvalBatchMessage(pairs) {
  if (!Array.isArray(pairs) || pairs.length === 0) throw new Error('approvalBatchMessage needs at least one story');
  const seen = new Set();
  const lines = [];
  for (const pair of pairs) {
    const storyId = pair?.storyId;
    const key = pair?.key;
    if (typeof storyId !== 'string' || !BATCH_STORY_ID.test(storyId)) throw new Error(`not a story id: ${JSON.stringify(storyId)}`);
    if (typeof key !== 'string' || !BATCH_KEY.test(key)) throw new Error(`not an approval key for ${storyId}`);
    if (seen.has(storyId)) throw new Error(`story id given twice: ${storyId}`);
    seen.add(storyId);
    lines.push({ storyId, key });
  }
  lines.sort((a, b) => (a.storyId < b.storyId ? -1 : a.storyId > b.storyId ? 1 : 0));
  return BATCH_HEADER + lines.map(({ storyId, key }) => `story ${storyId} key ${key}\n`).join('');
}

/**
 * The story id -> key mapping of a v2 batch message, or null for anything that is not exactly what
 * approvalBatchMessage builds: the header, then at least one well-formed line, ids strictly ascending
 * (so none repeats), every line newline-terminated, and nothing else.
 */
export function parseApprovalBatchMessage(text) {
  if (typeof text !== 'string' || !text.startsWith(BATCH_HEADER) || !text.endsWith('\n')) return null;
  const lines = text.slice(BATCH_HEADER.length).split('\n');
  lines.pop(); // the empty string after the final newline
  if (lines.length === 0) return null;
  const out = {};
  let prev = null;
  for (const line of lines) {
    const m = BATCH_LINE.exec(line);
    if (!m) return null;
    if (prev !== null && !(m[1] > prev)) return null;
    out[m[1]] = m[2];
    prev = m[1];
  }
  return out;
}

function reader(buf) {
  let off = 0;
  const need = (n) => {
    if (off + n > buf.length) throw new Error('truncated');
  };
  return {
    u8() { need(1); return buf[off++]; },
    u32() { need(4); const v = buf.readUInt32BE(off); off += 4; return v; },
    bytes(n) { need(n); const b = buf.subarray(off, off + n); off += n; return b; },
    string() { return this.bytes(this.u32()); },
    done() { return off === buf.length; },
  };
}

function sshString(b) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(b.length);
  return Buffer.concat([len, b]);
}

/** An sk-ssh-ed25519 public key blob as { raw, application }, or throw. */
export function parseSkEd25519Key(blob) {
  const r = reader(blob);
  if (r.string().toString('latin1') !== SK_ED25519) throw new Error('not an sk-ssh-ed25519 key');
  const raw = r.string();
  const application = r.string().toString('latin1');
  if (raw.length !== 32 || !application.startsWith('ssh:') || !r.done()) throw new Error('malformed sk-ssh-ed25519 key');
  return { raw, application };
}

// The namespaces value is a comma-separated list. Every element must be in KNOWN_NAMESPACES; an empty
// list, an empty element or an unknown name makes the whole file untrusted (anchor_malformed).
const ANCHOR_LINE = /^routekit-guard namespaces="([^"\r\n]*)" sk-ssh-ed25519@openssh\.com ([A-Za-z0-9+/]+={0,2})(?: [^\r\n]*)?$/;

// Each key list trustAnchorKeys returns, against the namespace it was minted for. Module-private, so only
// this module mints a list, and verifyApprovalSignature can tell which namespace a list serves.
const MINTED_FOR = new WeakMap();

function unknownNamespace(namespace) {
  return new GuardApprovalUnverifiable(
    'namespace_unknown',
    `${String(namespace).slice(0, 80)} is not a known routekit signature namespace (${KNOWN_NAMESPACES.join(', ')}), so no key can approve it.`,
  );
}

/** The no_key_enrolled text for a namespace: ENROL_HELP itself for SIG_NAMESPACE, else the same steps for a line that also lists it. */
function enrolHelpFor(namespace) {
  if (namespace === SIG_NAMESPACE) return ENROL_HELP;
  return ENROL_HELP.replace(
    `No security key is enrolled in ${TRUST_ANCHOR_PATH}, so no guard approval can be verified.`,
    `No security key is enrolled for ${namespace} in ${TRUST_ANCHOR_PATH}, so no ${namespace} signature can be verified.`,
  )
    .split(SIG_NAMESPACE)
    .join(`${SIG_NAMESPACE},${namespace}`);
}

/**
 * Pure: the frozen list of key blobs, in file order, whose own anchor line lists `namespace`. Throws
 * namespace_unknown for a namespace not in KNOWN_NAMESPACES. The whole text is checked, whatever namespace
 * is asked for: a line not in the accepted form makes the file untrusted (anchor_malformed). Throws
 * no_key_enrolled, naming the namespace, when no line lists it, so it never returns an empty list.
 */
export function trustAnchorKeys(text, namespace) {
  if (!KNOWN_NAMESPACES.includes(namespace)) throw unknownNamespace(namespace);
  const keys = [];
  for (const line of String(text).split('\n')) {
    const t = line.trim();
    if (t === '' || t.startsWith('#')) continue;
    const m = ANCHOR_LINE.exec(t);
    if (!m) throw new GuardApprovalUnverifiable('anchor_malformed', `${TRUST_ANCHOR_PATH} has a line that is not an enrolled security key: ${t.slice(0, 80)}`);
    const listed = m[1].split(',');
    if (listed.some((name) => !KNOWN_NAMESPACES.includes(name))) {
      throw new GuardApprovalUnverifiable(
        'anchor_malformed',
        `${TRUST_ANCHOR_PATH} has a line whose namespaces list is empty, has an empty element or names an unknown namespace: ${t.slice(0, 80)}`,
      );
    }
    const blob = Buffer.from(m[2], 'base64');
    try {
      parseSkEd25519Key(blob);
    } catch (err) {
      throw new GuardApprovalUnverifiable('anchor_malformed', `${TRUST_ANCHOR_PATH} has a key that is not a valid sk-ssh-ed25519 key: ${err.message}`);
    }
    if (listed.includes(namespace)) keys.push(blob);
  }
  if (keys.length === 0) throw new GuardApprovalUnverifiable('no_key_enrolled', enrolHelpFor(namespace));
  const minted = Object.freeze(keys);
  MINTED_FOR.set(minted, namespace);
  return minted;
}

/** Pure: the routekit-guard-approval keys, trustAnchorKeys(text, SIG_NAMESPACE). Signature, results and errors as before. */
export function parseTrustAnchor(text) {
  return trustAnchorKeys(text, SIG_NAMESPACE);
}

/** Pure: may the anchor be trusted, given lstat of the file and of each real folder above it? */
export function assertAnchorSafe({ fileStat, dirStats, euid }) {
  const unsafe = (why) => {
    throw new GuardApprovalUnverifiable('anchor_unsafe', `${TRUST_ANCHOR_PATH} cannot be trusted: ${why}`);
  };
  if (typeof euid !== 'number') unsafe('this platform does not report a user id');
  if (euid === 0) unsafe('the server runs as root, so root ownership proves nothing');
  if (!fileStat || fileStat.isSymbolicLink() || !fileStat.isFile()) unsafe('it is not a regular file');
  if (!Array.isArray(dirStats) || dirStats.length === 0) unsafe('the folders above it were not checked');
  for (const s of [fileStat, ...dirStats]) {
    if (s.uid !== 0) unsafe('it or a folder above it is not owned by root');
    if ((s.mode & 0o022) !== 0) unsafe('it or a folder above it is writable by a group or other users');
  }
}

/**
 * The production loader for one namespace: the fixed TRUST_ANCHOR_PATH and no path parameter. Realpaths the
 * folder, lstats the file and every folder above it, checks assertAnchorSafe, then returns
 * trustAnchorKeys(fileText, namespace). Throws GuardApprovalUnverifiable.
 */
export function loadTrustAnchorKeys(namespace) {
  if (!KNOWN_NAMESPACES.includes(namespace)) throw unknownNamespace(namespace);
  let realDir;
  try {
    realDir = fs.realpathSync(path.dirname(TRUST_ANCHOR_PATH));
  } catch (err) {
    if (err && err.code === 'ENOENT') throw new GuardApprovalUnverifiable('no_key_enrolled', enrolHelpFor(namespace));
    throw new GuardApprovalUnverifiable('anchor_unreadable', `${TRUST_ANCHOR_PATH} cannot be read: ${err?.message}`);
  }
  const file = path.join(realDir, path.basename(TRUST_ANCHOR_PATH));
  let fileStat;
  try {
    fileStat = fs.lstatSync(file);
  } catch (err) {
    if (err && err.code === 'ENOENT') throw new GuardApprovalUnverifiable('no_key_enrolled', enrolHelpFor(namespace));
    throw new GuardApprovalUnverifiable('anchor_unreadable', `${TRUST_ANCHOR_PATH} cannot be read: ${err?.message}`);
  }
  const dirStats = [];
  for (let dir = realDir; ; dir = path.dirname(dir)) {
    dirStats.push(fs.lstatSync(dir));
    if (dir === path.dirname(dir)) break;
  }
  assertAnchorSafe({ fileStat, dirStats, euid: typeof process.geteuid === 'function' ? process.geteuid() : undefined });
  return trustAnchorKeys(fs.readFileSync(file, 'utf8'), namespace);
}

/** The production loader for routekit-guard-approval: loadTrustAnchorKeys(SIG_NAMESPACE). No parameters. */
export function loadTrustAnchor() {
  return loadTrustAnchorKeys(SIG_NAMESPACE);
}

/**
 * Pure: true only for a valid, user-present and user-verified (touch and PIN) signature of message by one of
 * anchorKeys under `namespace` (default SIG_NAMESPACE). A list trustAnchorKeys minted for another namespace
 * verifies nothing, and a namespace other than SIG_NAMESPACE verifies only against a list minted for it, so a
 * key enrolled for one approval type never satisfies another. A plain array verifies only SIG_NAMESPACE.
 */
export function verifyApprovalSignature({ message, armored, anchorKeys, namespace: wanted = SIG_NAMESPACE }) {
  try {
    if (!KNOWN_NAMESPACES.includes(wanted)) return false;
    const mintedFor = MINTED_FOR.get(anchorKeys);
    if (mintedFor !== undefined ? mintedFor !== wanted : wanted !== SIG_NAMESPACE) return false;
    const head = '-----BEGIN SSH SIGNATURE-----';
    const foot = '-----END SSH SIGNATURE-----';
    const text = String(armored).trim();
    if (!text.startsWith(head) || !text.endsWith(foot)) return false;
    const blob = Buffer.from(text.slice(head.length, -foot.length).replace(/\s+/g, ''), 'base64');
    const r = reader(blob);
    if (r.bytes(6).toString('latin1') !== 'SSHSIG' || r.u32() !== 1) return false;
    const publicKey = r.string();
    const namespace = r.string();
    const reserved = r.string();
    const hashAlg = r.string().toString('latin1');
    const signature = r.string();
    if (!r.done()) return false;
    if (!Array.isArray(anchorKeys) || !anchorKeys.some((k) => Buffer.isBuffer(k) && k.equals(publicKey))) return false;
    if (namespace.toString('latin1') !== wanted) return false;
    if (hashAlg !== 'sha256' && hashAlg !== 'sha512') return false;
    const { raw, application } = parseSkEd25519Key(publicKey);
    const s = reader(signature);
    if (s.string().toString('latin1') !== SK_ED25519) return false;
    const sig = s.string();
    const flags = s.u8();
    const counter = s.bytes(4);
    if (!s.done() || sig.length !== 64) return false;
    if ((flags & FLAG_USER_PRESENT) === 0 || (flags & FLAG_USER_VERIFIED) === 0 || (flags & FLAG_EXTENSIONS) !== 0) return false;
    const signedData = Buffer.concat([
      Buffer.from('SSHSIG', 'latin1'),
      sshString(namespace),
      sshString(reserved),
      sshString(Buffer.from(hashAlg, 'latin1')),
      sshString(crypto.createHash(hashAlg).update(Buffer.from(String(message), 'utf8')).digest()),
    ]);
    const toVerify = Buffer.concat([
      crypto.createHash('sha256').update(Buffer.from(application, 'latin1')).digest(),
      Buffer.from([flags]),
      counter,
      crypto.createHash('sha256').update(signedData).digest(),
    ]);
    const key = crypto.createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: raw.toString('base64url') }, format: 'jwk' });
    return crypto.verify(null, toVerify, key, sig) === true;
  } catch {
    return false;
  }
}
