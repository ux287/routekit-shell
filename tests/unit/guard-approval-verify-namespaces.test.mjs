import { describe, it, expect } from "vitest";
import crypto from "node:crypto";
import fs from "node:fs";
import {
  ENROL_HELP,
  GuardApprovalUnverifiable,
  KNOWN_NAMESPACES,
  SIG_NAMESPACE,
  SK_ED25519,
  TRUST_ANCHOR_PATH,
  loadTrustAnchor,
  loadTrustAnchorKeys,
  parseTrustAnchor,
  trustAnchorKeys,
  verifyApprovalSignature,
} from "../../packages/mcp-rks/src/shared/guard-approval-verify.mjs";

// backlog.feat.system-file-signed-apply-rail: namespace-aware anchor lines in guard-approval-verify.mjs.
// Fixture keys are software sk-ssh-ed25519 keys laid out as in tests/unit/guard-approval-verify.test.mjs.
const VERIFY_SRC = new URL("../../packages/mcp-rks/src/shared/guard-approval-verify.mjs", import.meta.url);
const SYSTEM_FILE = "routekit-system-file";
const SHIP = "routekit-ship-approval";
const PHASE = "routekit-phase-approval";
const SYS_MSG = `routekit-system-file v1\nstory backlog.feat.x\npath CLAUDE.md\nbefore absent\nafter ${"a".repeat(64)}\n`;
const GUARD_MSG = `routekit-guard-approval v1\nstory backlog.feat.x\nkey ${"b".repeat(64)}\n`;

function sshStr(value) {
  const b = Buffer.isBuffer(value) ? value : Buffer.from(value, "latin1");
  const len = Buffer.alloc(4);
  len.writeUInt32BE(b.length);
  return Buffer.concat([len, b]);
}

// An sk-ssh-ed25519 key made in software, as PROTOCOL.u2f lays out the public key.
function makeSkKey(application = "ssh:routekit-guard") {
  const pair = crypto.generateKeyPairSync("ed25519");
  const raw = Buffer.from(pair.publicKey.export({ format: "jwk" }).x, "base64url");
  return { blob: Buffer.concat([sshStr(SK_ED25519), sshStr(raw), sshStr(application)]), signer: pair.privateKey, application };
}

function plainEd25519Blob() {
  const pair = crypto.generateKeyPairSync("ed25519");
  const raw = Buffer.from(pair.publicKey.export({ format: "jwk" }).x, "base64url");
  return Buffer.concat([sshStr("ssh-ed25519"), sshStr(raw)]);
}

function armor(blob) {
  return `-----BEGIN SSH SIGNATURE-----\n${blob.toString("base64").match(/.{1,76}/g).join("\n")}\n-----END SSH SIGNATURE-----\n`;
}

// What a FIDO key and `ssh-keygen -Y sign` produce, following PROTOCOL.sshsig and PROTOCOL.u2f.
function sign(k, message, { flags = 0x05, namespace = SIG_NAMESPACE, hash = "sha512", sigType = SK_ED25519 } = {}) {
  const digest = crypto.createHash(hash).update(Buffer.from(message, "utf8")).digest();
  const signed = Buffer.concat([Buffer.from("SSHSIG"), sshStr(namespace), sshStr(""), sshStr(hash), sshStr(digest)]);
  const counter = Buffer.alloc(4);
  counter.writeUInt32BE(7);
  const toSign = Buffer.concat([
    crypto.createHash("sha256").update(Buffer.from(k.application, "latin1")).digest(),
    Buffer.from([flags]),
    counter,
    crypto.createHash("sha256").update(signed).digest(),
  ]);
  const sig = crypto.sign(null, toSign, k.signer);
  const sigBlob = Buffer.concat([sshStr(sigType), sshStr(sig), Buffer.from([flags]), counter]);
  const version = Buffer.alloc(4);
  version.writeUInt32BE(1);
  return armor(Buffer.concat([Buffer.from("SSHSIG"), version, sshStr(k.blob), sshStr(namespace), sshStr(""), sshStr(hash), sshStr(sigBlob)]));
}

const anchorLine = (blob, namespaces, comment = "routekit guard key") =>
  `routekit-guard namespaces="${namespaces}" ${SK_ED25519} ${blob.toString("base64")} ${comment}`;

const b64 = (list) => list.map((x) => x.toString("base64"));

function errorOf(fn) {
  try {
    fn();
  } catch (err) {
    return err;
  }
  return null;
}

function reasonOf(fn) {
  const err = errorOf(fn);
  if (err === null) return null;
  return err instanceof GuardApprovalUnverifiable ? err.reason : `other: ${err?.message}`;
}

describe("namespace-aware trust anchor", () => {
  it("a multi-namespace line approves a routekit-system-file signature", () => {
    const k = makeSkKey();
    const text = anchorLine(k.blob, `${SIG_NAMESPACE},${SYSTEM_FILE}`);
    const sysKeys = trustAnchorKeys(text, SYSTEM_FILE);
    expect(verifyApprovalSignature({ message: SYS_MSG, armored: sign(k, SYS_MSG, { namespace: SYSTEM_FILE }), anchorKeys: sysKeys, namespace: SYSTEM_FILE })).toBe(true);
    expect(verifyApprovalSignature({ message: GUARD_MSG, armored: sign(k, GUARD_MSG), anchorKeys: parseTrustAnchor(text) })).toBe(true);
  });

  it("a guard-approval-only line does not approve a system-file signature and still approves a guard approval", () => {
    const k = makeSkKey();
    const text = anchorLine(k.blob, SIG_NAMESPACE);
    expect(reasonOf(() => trustAnchorKeys(text, SYSTEM_FILE))).toBe("no_key_enrolled");
    const guardKeys = parseTrustAnchor(text);
    const sysSig = sign(k, SYS_MSG, { namespace: SYSTEM_FILE });
    expect(verifyApprovalSignature({ message: SYS_MSG, armored: sysSig, anchorKeys: guardKeys, namespace: SYSTEM_FILE })).toBe(false);
    expect(verifyApprovalSignature({ message: SYS_MSG, armored: sysSig, anchorKeys: [...guardKeys], namespace: SYSTEM_FILE })).toBe(false);
    expect(verifyApprovalSignature({ message: SYS_MSG, armored: sysSig, anchorKeys: [k.blob], namespace: SYSTEM_FILE })).toBe(false);
    expect(verifyApprovalSignature({ message: GUARD_MSG, armored: sign(k, GUARD_MSG), anchorKeys: guardKeys })).toBe(true);
    expect(verifyApprovalSignature({ message: GUARD_MSG, armored: sign(k, GUARD_MSG), anchorKeys: [k.blob] })).toBe(true);
  });

  it("single-namespace anchors parse to the same key list as before", () => {
    const a = makeSkKey();
    const b = makeSkKey();
    const text = ["# enrolled keys", anchorLine(a.blob, SIG_NAMESPACE, "key 1"), "", anchorLine(b.blob, SIG_NAMESPACE, "key 2")].join("\n");
    expect(b64(parseTrustAnchor(text))).toEqual([a.blob.toString("base64"), b.blob.toString("base64")]);
    expect(b64(trustAnchorKeys(text, SIG_NAMESPACE))).toEqual(b64(parseTrustAnchor(text)));
    expect(reasonOf(() => parseTrustAnchor(""))).toBe("no_key_enrolled");
    expect(errorOf(() => parseTrustAnchor("# only a comment\n")).message).toBe(ENROL_HELP);
  });

  it("KNOWN_NAMESPACES is frozen and holds at least the four known namespaces, other namespaces authorise nothing here, and a bad namespace list distrusts the whole anchor", () => {
    expect(Object.isFrozen(KNOWN_NAMESPACES)).toBe(true);
    for (const name of [SIG_NAMESPACE, SYSTEM_FILE, SHIP, PHASE]) expect(KNOWN_NAMESPACES).toContain(name);
    const k = makeSkKey();
    const shipOnly = anchorLine(k.blob, `${SHIP},${PHASE}`);
    expect(reasonOf(() => parseTrustAnchor(shipOnly))).toBe("no_key_enrolled");
    expect(reasonOf(() => trustAnchorKeys(shipOnly, SYSTEM_FILE))).toBe("no_key_enrolled");
    const shipKeys = trustAnchorKeys(shipOnly, SHIP);
    expect(verifyApprovalSignature({ message: GUARD_MSG, armored: sign(k, GUARD_MSG), anchorKeys: shipKeys })).toBe(false);
    expect(verifyApprovalSignature({ message: SYS_MSG, armored: sign(k, SYS_MSG, { namespace: SYSTEM_FILE }), anchorKeys: shipKeys, namespace: SYSTEM_FILE })).toBe(false);
    const good = anchorLine(makeSkKey().blob, `${SIG_NAMESPACE},${SYSTEM_FILE}`);
    const badLists = ["", `${SIG_NAMESPACE},`, `,${SYSTEM_FILE}`, `${SIG_NAMESPACE},,${SYSTEM_FILE}`, `${SIG_NAMESPACE},routekit-unknown`, `${SIG_NAMESPACE}, ${SYSTEM_FILE}`, "other"];
    const results = {};
    for (const list of badLists) {
      const text = `${good}\n${anchorLine(k.blob, list)}\n`;
      results[list] = KNOWN_NAMESPACES.map((ns) => reasonOf(() => trustAnchorKeys(text, ns)));
    }
    expect(results).toEqual(Object.fromEntries(badLists.map((list) => [list, KNOWN_NAMESPACES.map(() => "anchor_malformed")])));
  });

  it("an anchor whose only line lists routekit-system-file has no guard-approval key but verifies a system-file signature", () => {
    const k = makeSkKey();
    const text = anchorLine(k.blob, SYSTEM_FILE);
    expect(reasonOf(() => parseTrustAnchor(text))).toBe("no_key_enrolled");
    expect(errorOf(() => parseTrustAnchor(text)).message).toBe(ENROL_HELP);
    const sysKeys = trustAnchorKeys(text, SYSTEM_FILE);
    expect(verifyApprovalSignature({ message: SYS_MSG, armored: sign(k, SYS_MSG, { namespace: SYSTEM_FILE }), anchorKeys: sysKeys, namespace: SYSTEM_FILE })).toBe(true);
  });

  it("system-file verification refuses wrong namespace, non-sk, no user presence and unenrolled keys", () => {
    const k = makeSkKey();
    const stranger = makeSkKey();
    const sysKeys = trustAnchorKeys(anchorLine(k.blob, `${SIG_NAMESPACE},${SYSTEM_FILE}`), SYSTEM_FILE);
    const check = (armored) => verifyApprovalSignature({ message: SYS_MSG, armored, anchorKeys: sysKeys, namespace: SYSTEM_FILE });
    expect(check(sign(k, SYS_MSG, { namespace: SYSTEM_FILE }))).toBe(true);
    const refused = {
      guardNamespace: check(sign(k, SYS_MSG, { namespace: SIG_NAMESPACE })),
      shipNamespace: check(sign(k, SYS_MSG, { namespace: SHIP })),
      nonSkSignature: check(sign(k, SYS_MSG, { namespace: SYSTEM_FILE, sigType: "ssh-ed25519" })),
      noUserPresence: check(sign(k, SYS_MSG, { namespace: SYSTEM_FILE, flags: 0x04 })),
      noUserVerification: check(sign(k, SYS_MSG, { namespace: SYSTEM_FILE, flags: 0x01 })),
      unenrolledKey: check(sign(stranger, SYS_MSG, { namespace: SYSTEM_FILE })),
      otherMessage: check(sign(k, `${SYS_MSG}x`, { namespace: SYSTEM_FILE })),
    };
    expect(refused).toEqual(Object.fromEntries(Object.keys(refused).map((name) => [name, false])));
    expect(reasonOf(() => trustAnchorKeys(anchorLine(plainEd25519Blob(), SYSTEM_FILE), SYSTEM_FILE))).toBe("anchor_malformed");
  });

  it("trustAnchorKeys refuses unknown and unenrolled namespaces and returns a frozen list", () => {
    const k = makeSkKey();
    const text = anchorLine(k.blob, `${SIG_NAMESPACE},${SYSTEM_FILE}`);
    for (const ns of ["routekit-unknown", "", undefined, null, 7, `${SIG_NAMESPACE},${SYSTEM_FILE}`]) {
      expect(reasonOf(() => trustAnchorKeys(text, ns)), String(ns)).toBe("namespace_unknown");
    }
    const err = errorOf(() => trustAnchorKeys(text, SHIP));
    expect(err).toBeInstanceOf(GuardApprovalUnverifiable);
    expect(err.reason).toBe("no_key_enrolled");
    expect(err.message).toContain(SHIP);
    expect(err.message).toContain(TRUST_ANCHOR_PATH);
    expect(err.message).toContain(`namespaces="${SIG_NAMESPACE},${SHIP}"`);
    const keys = trustAnchorKeys(text, SYSTEM_FILE);
    expect(b64(keys)).toEqual([k.blob.toString("base64")]);
    expect(Object.isFrozen(keys)).toBe(true);
    expect(() => keys.push(makeSkKey().blob)).toThrow(TypeError);
    expect(keys.length).toBe(1);
  });

  it("parseTrustAnchor is the routekit-guard-approval wrapper of trustAnchorKeys", () => {
    const a = makeSkKey();
    const b = makeSkKey();
    const text = [anchorLine(a.blob, SYSTEM_FILE), anchorLine(b.blob, `${SYSTEM_FILE},${SIG_NAMESPACE}`)].join("\n");
    expect(b64(parseTrustAnchor(text))).toEqual([b.blob.toString("base64")]);
    expect(b64(parseTrustAnchor(text))).toEqual(b64(trustAnchorKeys(text, SIG_NAMESPACE)));
    expect(parseTrustAnchor.length).toBe(1);
    const guardKeys = parseTrustAnchor(text);
    expect(Object.isFrozen(guardKeys)).toBe(true);
    expect(verifyApprovalSignature({ message: GUARD_MSG, armored: sign(b, GUARD_MSG), anchorKeys: guardKeys })).toBe(true);
    expect(verifyApprovalSignature({ message: SYS_MSG, armored: sign(b, SYS_MSG, { namespace: SYSTEM_FILE }), anchorKeys: guardKeys, namespace: SYSTEM_FILE })).toBe(false);
    expect(reasonOf(() => parseTrustAnchor("not an anchor line"))).toBe("anchor_malformed");
    expect(errorOf(() => parseTrustAnchor("")).message).toBe(ENROL_HELP);
    const src = fs.readFileSync(VERIFY_SRC, "utf8");
    expect(src).toMatch(/export function parseTrustAnchor\(text\) \{\n  return trustAnchorKeys\(text, SIG_NAMESPACE\);\n\}/);
  });

  it("loadTrustAnchorKeys takes only a namespace and reads the fixed anchor path, and loadTrustAnchor wraps it", () => {
    expect(loadTrustAnchorKeys.length).toBe(1);
    expect(loadTrustAnchor.length).toBe(0);
    expect(TRUST_ANCHOR_PATH).toBe("/etc/routekit/guard-signers");
    for (const ns of ["routekit-unknown", undefined]) expect(reasonOf(() => loadTrustAnchorKeys(ns))).toBe("namespace_unknown");
    const src = fs.readFileSync(VERIFY_SRC, "utf8");
    expect(src).toMatch(/export function loadTrustAnchor\(\) \{\n  return loadTrustAnchorKeys\(SIG_NAMESPACE\);\n\}/);
    const start = src.indexOf("export function loadTrustAnchorKeys(namespace) {");
    const end = src.indexOf("export function loadTrustAnchor() {");
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const body = src.slice(start, end);
    expect(body).toContain("fs.realpathSync(path.dirname(TRUST_ANCHOR_PATH))");
    expect(body).toContain("assertAnchorSafe(");
    expect(body).toContain("return trustAnchorKeys(fs.readFileSync(file, 'utf8'), namespace);");
    expect(src).not.toMatch(/process\.env/);
  });

  it("a key list minted for one namespace verifies nothing for another", () => {
    const k = makeSkKey();
    const text = anchorLine(k.blob, `${SIG_NAMESPACE},${SYSTEM_FILE},${SHIP}`);
    const guardKeys = trustAnchorKeys(text, SIG_NAMESPACE);
    const sysKeys = trustAnchorKeys(text, SYSTEM_FILE);
    const shipKeys = trustAnchorKeys(text, SHIP);
    const guardSig = sign(k, GUARD_MSG);
    const sysSig = sign(k, SYS_MSG, { namespace: SYSTEM_FILE });
    const results = {
      sysListForGuard: verifyApprovalSignature({ message: GUARD_MSG, armored: guardSig, anchorKeys: sysKeys }),
      shipListForGuard: verifyApprovalSignature({ message: GUARD_MSG, armored: guardSig, anchorKeys: shipKeys, namespace: SIG_NAMESPACE }),
      guardListForSys: verifyApprovalSignature({ message: SYS_MSG, armored: sysSig, anchorKeys: guardKeys, namespace: SYSTEM_FILE }),
      shipListForSys: verifyApprovalSignature({ message: SYS_MSG, armored: sysSig, anchorKeys: shipKeys, namespace: SYSTEM_FILE }),
      plainCopyForSys: verifyApprovalSignature({ message: SYS_MSG, armored: sysSig, anchorKeys: [...sysKeys], namespace: SYSTEM_FILE }),
      unknownNamespace: verifyApprovalSignature({ message: SYS_MSG, armored: sysSig, anchorKeys: sysKeys, namespace: "routekit-unknown" }),
    };
    expect(results).toEqual(Object.fromEntries(Object.keys(results).map((name) => [name, false])));
    expect(verifyApprovalSignature({ message: GUARD_MSG, armored: guardSig, anchorKeys: guardKeys })).toBe(true);
    expect(verifyApprovalSignature({ message: SYS_MSG, armored: sysSig, anchorKeys: sysKeys, namespace: SYSTEM_FILE })).toBe(true);
    expect(() => sysKeys.push(makeSkKey().blob)).toThrow(TypeError);
  });
});
