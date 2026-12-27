import { describe, it, expect } from "vitest";
import crypto from "node:crypto";
import fs from "node:fs";
import {
  ENROL_HELP,
  GuardApprovalUnverifiable,
  SIG_NAMESPACE,
  TRUST_ANCHOR_PATH,
  approvalMessage,
  assertAnchorSafe,
  loadTrustAnchor,
  FLAG_USER_VERIFIED,
  parseTrustAnchor,
  verifyApprovalSignature,
  approvalBatchMessage,
  parseApprovalBatchMessage,
} from "../../packages/mcp-rks/src/shared/guard-approval-verify.mjs";

const VERIFY_SRC = new URL("../../packages/mcp-rks/src/shared/guard-approval-verify.mjs", import.meta.url);

function sshStr(value) {
  const b = Buffer.isBuffer(value) ? value : Buffer.from(value, "latin1");
  const len = Buffer.alloc(4);
  len.writeUInt32BE(b.length);
  return Buffer.concat([len, b]);
}

// An sk-ssh-ed25519 key made in software, as PROTOCOL.u2f lays out the public key.
function makeSkKey(application = "ssh:routekit-guard") {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
  const raw = Buffer.from(publicKey.export({ format: "jwk" }).x, "base64url");
  return { blob: Buffer.concat([sshStr("sk-ssh-ed25519@openssh.com"), sshStr(raw), sshStr(application)]), privateKey, application };
}

function plainEd25519Blob() {
  const { publicKey } = crypto.generateKeyPairSync("ed25519");
  const raw = Buffer.from(publicKey.export({ format: "jwk" }).x, "base64url");
  return Buffer.concat([sshStr("ssh-ed25519"), sshStr(raw)]);
}

function armor(blob) {
  return `-----BEGIN SSH SIGNATURE-----\n${blob.toString("base64").match(/.{1,76}/g).join("\n")}\n-----END SSH SIGNATURE-----\n`;
}

// What a FIDO key and `ssh-keygen -Y sign` produce, following PROTOCOL.sshsig and PROTOCOL.u2f.
function sign(k, message, { flags = 0x05, namespace = SIG_NAMESPACE, hash = "sha512", keyType = "sk-ssh-ed25519@openssh.com", corrupt = false } = {}) {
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
  const sig = crypto.sign(null, toSign, k.privateKey);
  if (corrupt) sig[0] ^= 0xff;
  const sigBlob = Buffer.concat([sshStr(keyType), sshStr(sig), Buffer.from([flags]), counter]);
  const version = Buffer.alloc(4);
  version.writeUInt32BE(1);
  return armor(Buffer.concat([Buffer.from("SSHSIG"), version, sshStr(k.blob), sshStr(namespace), sshStr(""), sshStr(hash), sshStr(sigBlob)]));
}

const line = (blob, comment = "routekit guard key 1") =>
  `routekit-guard namespaces="routekit-guard-approval" sk-ssh-ed25519@openssh.com ${blob.toString("base64")} ${comment}`;

const reasonOf = (fn) => {
  try {
    fn();
    return "trusted";
  } catch (err) {
    return err instanceof GuardApprovalUnverifiable ? err.reason : `other:${err?.message}`;
  }
};

describe("approvalMessage", () => {
  it("is the exact signed text", () => {
    expect(approvalMessage("backlog.feat.x", "abc")).toBe("routekit-guard-approval v1\nstory backlog.feat.x\nkey abc\n");
  });
});

describe("approval batch message v2", () => {
  const K1 = "a".repeat(64);
  const K2 = "0123456789abcdef".repeat(4);
  const pairs = [
    { storyId: "backlog.feat.zeta", key: K1 },
    { storyId: "backlog.feat.alpha", key: K2 },
  ];
  const HEADER = "routekit-guard-approval v2\n";

  it("builds the v2 header and sorted story lines", () => {
    expect(approvalBatchMessage(pairs)).toBe(`${HEADER}story backlog.feat.alpha key ${K2}\nstory backlog.feat.zeta key ${K1}\n`);
    // Input order does not matter.
    expect(approvalBatchMessage([...pairs].reverse())).toBe(approvalBatchMessage(pairs));
  });

  it("the builder refuses a duplicated story id and a malformed key", () => {
    expect(() => approvalBatchMessage([{ storyId: "backlog.feat.a", key: K1 }, { storyId: "backlog.feat.a", key: K2 }])).toThrow(/twice/);
    for (const bad of ["A".repeat(64), "a".repeat(63), "a".repeat(65), "g".repeat(64)]) {
      expect(() => approvalBatchMessage([{ storyId: "backlog.feat.a", key: bad }]), bad).toThrow(/approval key/);
    }
    // Positive control: the same shapes with a valid key build.
    expect(approvalBatchMessage([{ storyId: "backlog.feat.a", key: K1 }])).toBe(`${HEADER}story backlog.feat.a key ${K1}\n`);
  });

  it("the parser round-trips the builder output", () => {
    expect(parseApprovalBatchMessage(approvalBatchMessage(pairs))).toEqual({ "backlog.feat.alpha": K2, "backlog.feat.zeta": K1 });
  });

  it("the parser returns null for every malformed message", () => {
    const good = approvalBatchMessage(pairs);
    const cases = {
      v1: approvalMessage("backlog.feat.alpha", K2),
      wrongHeader: good.replace("v2", "v3"),
      badLine: good.replace("story backlog.feat.alpha key", "story backlog.feat.alpha  key"),
      shortKey: `${HEADER}story backlog.feat.alpha key ${"a".repeat(63)}\n`,
      upperKey: `${HEADER}story backlog.feat.alpha key ${"A".repeat(64)}\n`,
      outOfOrder: `${HEADER}story backlog.feat.zeta key ${K1}\nstory backlog.feat.alpha key ${K2}\n`,
      duplicated: `${HEADER}story backlog.feat.alpha key ${K2}\nstory backlog.feat.alpha key ${K1}\n`,
      noFinalNewline: good.slice(0, -1),
      trailingContent: `${good}extra`,
      trailingLine: `${good}\n`,
      headerOnly: HEADER,
    };
    const results = Object.fromEntries(Object.entries(cases).map(([name, text]) => [name, parseApprovalBatchMessage(text)]));
    expect(results).toEqual(Object.fromEntries(Object.keys(cases).map((name) => [name, null])));
  });
});

describe("parseTrustAnchor", () => {
  it("accepts only the one line form and distrusts the whole file otherwise", () => {
    const a = makeSkKey();
    const b = makeSkKey();
    const keys = parseTrustAnchor(["# enrolled keys", "", line(a.blob), line(b.blob, "routekit guard key 2"), ""].join("\n"));
    expect(keys.map((k) => k.toString("base64"))).toEqual([a.blob.toString("base64"), b.blob.toString("base64")]);
    const bad = [
      `ssh-ed25519 ${plainEd25519Blob().toString("base64")} plain key`,
      `routekit-guard sk-ssh-ed25519@openssh.com ${a.blob.toString("base64")}`,
      `someone-else namespaces="routekit-guard-approval" sk-ssh-ed25519@openssh.com ${a.blob.toString("base64")}`,
      `routekit-guard namespaces="routekit-guard-approval" sk-ssh-ed25519@openssh.com ${plainEd25519Blob().toString("base64")}`,
      `routekit-guard namespaces="routekit-guard-approval" sk-ssh-ed25519@openssh.com ${makeSkKey("not-ssh").blob.toString("base64")}`,
    ];
    const reasons = bad.map((extra) => reasonOf(() => parseTrustAnchor([line(a.blob), extra].join("\n"))));
    expect(reasons).toEqual(bad.map(() => "anchor_malformed"));
  });

  it("an anchor with no key reports no key enrolled and how to enrol", () => {
    const errors = ["", "# nothing yet\n\n"].map((text) => {
      try {
        parseTrustAnchor(text);
        return null;
      } catch (err) {
        return err;
      }
    });
    expect(errors.every((e) => e instanceof GuardApprovalUnverifiable)).toBe(true);
    expect(errors.map((e) => e.reason)).toEqual(["no_key_enrolled", "no_key_enrolled"]);
    expect(errors[0].message).toBe(ENROL_HELP);
    expect(ENROL_HELP).toContain(TRUST_ANCHOR_PATH);
    expect(ENROL_HELP).toContain("sudo");
  });
});

describe("assertAnchorSafe", () => {
  const stat = ({ uid = 0, mode = 0o100644, file = true, link = false } = {}) => ({ uid, mode, isFile: () => file, isSymbolicLink: () => link });
  const dir = (over = {}) => stat({ mode: 0o040755, file: false, ...over });

  it("trusts only a root-owned, non-writable regular file under root-owned folders, for a non-root server", () => {
    const safe = { fileStat: stat(), dirStats: [dir(), dir()], euid: 1000 };
    expect(() => assertAnchorSafe(safe)).not.toThrow();
    const unsafe = [
      { ...safe, euid: undefined },
      { ...safe, euid: 0 },
      { ...safe, fileStat: stat({ link: true }) },
      { ...safe, fileStat: stat({ file: false }) },
      { ...safe, fileStat: undefined },
      { ...safe, dirStats: [] },
      { ...safe, dirStats: undefined },
      { ...safe, fileStat: stat({ uid: 1000 }) },
      { ...safe, dirStats: [dir(), dir({ uid: 1000 })] },
      { ...safe, fileStat: stat({ mode: 0o100664 }) },
      { ...safe, fileStat: stat({ mode: 0o100646 }) },
      { ...safe, dirStats: [dir({ mode: 0o040775 }), dir()] },
      { ...safe, dirStats: [dir(), dir({ mode: 0o041777 })] },
    ];
    const reasons = unsafe.map((input) => reasonOf(() => assertAnchorSafe(input)));
    expect(reasons).toEqual(unsafe.map(() => "anchor_unsafe"));
  });
});

describe("verifyApprovalSignature", () => {
  it("accepts only a user-present and user-verified sk-ssh-ed25519 signature by an anchor key", () => {
    const k = makeSkKey();
    const other = makeSkKey();
    const message = approvalMessage("backlog.feat.x", "abc");
    const anchorKeys = [k.blob];
    expect(verifyApprovalSignature({ message, armored: sign(k, message), anchorKeys })).toBe(true);
    expect(verifyApprovalSignature({ message, armored: sign(k, message, { hash: "sha256" }), anchorKeys })).toBe(true);
    const refused = {
      noTouch: sign(k, message, { flags: 0x00 }),
      extensions: sign(k, message, { flags: 0x85 }),
      otherNamespace: sign(k, message, { namespace: "git" }),
      notInAnchor: sign(other, message),
      plainKeyType: sign(k, message, { keyType: "ssh-ed25519" }),
      otherHash: sign(k, message, { hash: "sha1" }),
      otherMessage: sign(k, approvalMessage("backlog.feat.x", "def")),
      tampered: sign(k, message, { corrupt: true }),
      notArmoured: "not a signature",
      emptyArmour: "-----BEGIN SSH SIGNATURE-----\n-----END SSH SIGNATURE-----\n",
    };
    const results = Object.fromEntries(Object.entries(refused).map(([name, armored]) => [name, verifyApprovalSignature({ message, armored, anchorKeys })]));
    expect(results).toEqual(Object.fromEntries(Object.keys(refused).map((name) => [name, false])));
    expect(verifyApprovalSignature({ message, armored: sign(k, message), anchorKeys: [] })).toBe(false);
    expect(verifyApprovalSignature({ message, armored: sign(k, message), anchorKeys: undefined })).toBe(false);
  });
});

describe("verifyApprovalSignature requires PIN and touch", () => {
  const k = makeSkKey();
  const message = approvalMessage("backlog.feat.x", "abc");
  const anchorKeys = [k.blob];
  const verifyAt = (flags, hash = "sha512") => verifyApprovalSignature({ message, armored: sign(k, message, { flags, hash }), anchorKeys });

  it("exports FLAG_USER_VERIFIED as 0x04", () => {
    expect(FLAG_USER_VERIFIED).toBe(0x04);
  });

  it("refuses a touch-only signature (flags 0x01)", () => {
    expect(verifyAt(0x01)).toBe(false);
  });

  it("refuses a PIN-only signature (flags 0x04)", () => {
    expect(verifyAt(0x04)).toBe(false);
  });

  it("refuses flags 0x00 and flags 0x85", () => {
    expect(verifyAt(0x00)).toBe(false);
    expect(verifyAt(0x85)).toBe(false);
  });

  it("accepts flags 0x05 with sha512 and sha256", () => {
    expect(verifyAt(0x05, "sha512")).toBe(true);
    expect(verifyAt(0x05, "sha256")).toBe(true);
  });
});

describe("loadTrustAnchor", () => {
  it("reads only the fixed path and takes no parameters", () => {
    expect(TRUST_ANCHOR_PATH).toBe("/etc/routekit/guard-signers");
    expect(loadTrustAnchor.length).toBe(0);
    const src = fs.readFileSync(VERIFY_SRC, "utf8");
    expect(src).not.toMatch(/process\.env/);
    expect(src).not.toMatch(/project\.json/);
    expect(src).not.toMatch(/child_process/);
  });
});
