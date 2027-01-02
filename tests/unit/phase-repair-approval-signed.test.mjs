// backlog.feat.phase-repair-enforcement-approval-signed: the signed phase approval. The message and its parser,
// verifyPhaseApproval over injected bytes and anchor keys, phaseApprovalFor and previewPhaseApproval through the
// test-replaced trust anchor, routekit phase approve, its usage text and the governance record text.
// Signatures are made in software in the sk-ssh-ed25519 form, as in
// tests/integration/guard-approval-forgery.test.mjs. Every git spawn passes an explicit timeout.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  PHASE_APPROVAL_HEADER,
  phaseApprovalMessage,
  parsePhaseApprovalMessage,
  sha256Hex,
  verifyPhaseApproval,
  phaseApprovalFor,
  previewPhaseApproval,
  phaseApproveCommand,
} from "../../packages/mcp-rks/src/shared/phase-repair-approval.mjs";
import { GuardApprovalUnverifiable, approvalMessage, approvalBatchMessage } from "../../packages/mcp-rks/src/shared/guard-approval-verify.mjs";
import { handlePhaseCommand, phaseApprovalRecordedText } from "../../packages/cli/src/cli/phase-approval.js";

// The trust anchor is replaced in this test process only: it is globalThis.__rksPhaseTestAnchor. The production
// loader takes no parameters, and phaseApprovalFor, previewPhaseApproval and the CLI all reach it through this mock.
vi.mock("../../packages/mcp-rks/src/shared/guard-approval-verify.mjs", async (importOriginal) => {
  const real = await importOriginal();
  return {
    ...real,
    loadTrustAnchor: () => {
      const anchor = globalThis.__rksPhaseTestAnchor;
      if (anchor instanceof Error) throw anchor;
      if (!Array.isArray(anchor)) throw new real.GuardApprovalUnverifiable("anchor_missing", "test anchor not set");
      return anchor;
    },
  };
});

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const readRepo = (rel) => fs.readFileSync(path.join(REPO_ROOT, rel), "utf8");
const GIT_TIMEOUT_MS = 60_000;
const STORY = "backlog.feat.phase-approval-fixture";
const HOOK = ".routekit/hooks/x.mjs";
const HOOK_2 = ".routekit/hooks/y.mjs";

function sshStr(value) {
  const b = Buffer.isBuffer(value) ? value : Buffer.from(value, "latin1");
  const len = Buffer.alloc(4);
  len.writeUInt32BE(b.length);
  return Buffer.concat([len, b]);
}

// An sk-ssh-ed25519 key made in software. What counts as enrolled is decided only by the trust anchor.
function makeSkKey(application = "ssh:routekit-guard") {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
  const raw = Buffer.from(publicKey.export({ format: "jwk" }).x, "base64url");
  return { blob: Buffer.concat([sshStr("sk-ssh-ed25519@openssh.com"), sshStr(raw), sshStr(application)]), privateKey, application };
}

// What a FIDO key and ssh-keygen -Y sign produce, following PROTOCOL.sshsig and PROTOCOL.u2f.
function skSign(k, message, { flags = 0x05, namespace = "routekit-guard-approval" } = {}) {
  const digest = crypto.createHash("sha512").update(Buffer.from(message, "utf8")).digest();
  const signed = Buffer.concat([Buffer.from("SSHSIG"), sshStr(namespace), sshStr(""), sshStr("sha512"), sshStr(digest)]);
  const counter = Buffer.alloc(4);
  counter.writeUInt32BE(1);
  const toSign = Buffer.concat([
    crypto.createHash("sha256").update(Buffer.from(k.application, "latin1")).digest(),
    Buffer.from([flags]),
    counter,
    crypto.createHash("sha256").update(signed).digest(),
  ]);
  const sig = crypto.sign(null, toSign, k.privateKey);
  const sigBlob = Buffer.concat([sshStr("sk-ssh-ed25519@openssh.com"), sshStr(sig), Buffer.from([flags]), counter]);
  const version = Buffer.alloc(4);
  version.writeUInt32BE(1);
  const blob = Buffer.concat([Buffer.from("SSHSIG"), version, sshStr(k.blob), sshStr(namespace), sshStr(""), sshStr("sha512"), sshStr(sigBlob)]);
  return `-----BEGIN SSH SIGNATURE-----\n${blob.toString("base64").match(/.{1,76}/g).join("\n")}\n-----END SSH SIGNATURE-----\n`;
}

const fingerprintOf = (k) => `SHA256:${crypto.createHash("sha256").update(k.blob).digest("base64").replace(/=+$/, "")}`;
const ENROLLED = makeSkKey(); // the user's key, the only key in the anchor
const FORGER = makeSkKey(); // a key an agent made; never in the anchor

const dirs = [];
const tmpRoot = (prefix) => {
  const r = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  dirs.push(r);
  return r;
};
const streamStubs = [];
function stubStreamTTY(value) {
  for (const stream of [process.stdin, process.stdout]) {
    streamStubs.push([stream, Object.getOwnPropertyDescriptor(stream, "isTTY")]);
    Object.defineProperty(stream, "isTTY", { value, configurable: true, writable: true });
  }
}
beforeEach(() => {
  globalThis.__rksPhaseTestAnchor = [ENROLLED.blob];
});
afterEach(() => {
  delete globalThis.__rksPhaseTestAnchor;
  while (streamStubs.length) {
    const [stream, original] = streamStubs.pop();
    if (original) Object.defineProperty(stream, "isTTY", original);
    else delete stream.isTTY;
  }
  while (dirs.length) fs.rmSync(dirs.pop(), { recursive: true, force: true });
});

const git = (cwd, args) => execFileSync("git", args, { cwd, encoding: "utf8", timeout: GIT_TIMEOUT_MS, stdio: ["ignore", "pipe", "pipe"] });
/** A repository whose one commit holds HOOK as "// hook\n". */
function makeRepo(prefix) {
  const root = tmpRoot(prefix);
  git(root, ["init", "-q", "-b", "staging"]);
  git(root, ["config", "user.email", "t@t"]);
  git(root, ["config", "user.name", "t"]);
  git(root, ["config", "commit.gpgsign", "false"]);
  fs.mkdirSync(path.join(root, ".routekit", "hooks"), { recursive: true });
  fs.writeFileSync(path.join(root, HOOK), "// hook\n");
  git(root, ["add", "-A"]);
  git(root, ["commit", "-q", "-m", "base"]);
  return { root, sha: git(root, ["rev-parse", "HEAD"]).trim() };
}

const digestOf = (text) => sha256Hex(Buffer.from(text));
const recordFile = (root, storyId = STORY) => path.join(root, ".rks", "state", "phase-approvals", `${storyId}.json`);
function writeRecord(root, storyId, message, signature) {
  fs.mkdirSync(path.dirname(recordFile(root, storyId)), { recursive: true });
  fs.writeFileSync(recordFile(root, storyId), JSON.stringify({ version: 1, storyId, message, signature }));
}
/** Store a phase approval for storyId over [path, text-or-null] pairs, signed by key. */
function signRecord(root, storyId, pairs, key = ENROLLED) {
  const message = phaseApprovalMessage({ storyId, files: pairs.map(([p, text]) => ({ path: p, sha256: text === null ? "absent" : digestOf(text) })) });
  writeRecord(root, storyId, message, skSign(key, message));
  return message;
}
const bytesFrom = (map) => (p) => (Object.hasOwn(map, p) && map[p] !== null ? Buffer.from(map[p]) : null);
const verify = (root, files, map, extra = {}) =>
  verifyPhaseApproval({ projectRoot: root, storyId: STORY, files, bytesOf: bytesFrom(map), loadAnchor: () => [ENROLLED.blob], ...extra });
const approve = (root, extraArgs = [], kv = {}, deps = {}) =>
  handlePhaseCommand({ sub: "approve", kv: { path: root, ...kv }, args: ["phase", "approve", STORY, ...extraArgs, `--path=${root}`] }, deps);

describe("phase approval message", () => {
  it("round-trips through the parser and sorts file lines by path whatever the input order", () => {
    const b = "b".repeat(64);
    const message = phaseApprovalMessage({ storyId: STORY, files: [{ path: HOOK_2, sha256: b }, { path: HOOK, sha256: "absent" }] });
    expect(message).toBe(`${PHASE_APPROVAL_HEADER}story ${STORY}\nfile ${HOOK} absent\nfile ${HOOK_2} ${b}\n`);
    const parsed = parsePhaseApprovalMessage(message);
    expect(parsed.storyId).toBe(STORY);
    expect([...parsed.files.entries()]).toEqual([[HOOK, "absent"], [HOOK_2, b]]);
  });

  it("the parser refuses guard v1 and v2 messages, unsorted or repeated file lines, a malformed digest and a missing trailing newline", () => {
    const d = "a".repeat(64);
    const good = phaseApprovalMessage({ storyId: STORY, files: [{ path: HOOK, sha256: d }] });
    const texts = [
      approvalMessage(STORY, d),
      approvalBatchMessage([{ storyId: STORY, key: d }]),
      `${PHASE_APPROVAL_HEADER}story ${STORY}\nfile ${HOOK_2} ${d}\nfile ${HOOK} ${d}\n`,
      `${PHASE_APPROVAL_HEADER}story ${STORY}\nfile ${HOOK} ${d}\nfile ${HOOK} ${d}\n`,
      `${PHASE_APPROVAL_HEADER}story ${STORY}\nfile ${HOOK} ${"A".repeat(64)}\n`,
      good.slice(0, -1),
    ];
    expect(texts.map((t) => parsePhaseApprovalMessage(t))).toEqual(Array(texts.length).fill(null));
    expect(parsePhaseApprovalMessage(good)).not.toBeNull();
  });
});

describe("verifyPhaseApproval", () => {
  it("returns verified with the signer's SHA256 fingerprint when record, signature, story and every digest match", () => {
    const root = tmpRoot("phase-verify-ok-");
    signRecord(root, STORY, [[HOOK, "// hook\n"], [HOOK_2, null]]);
    const res = verify(root, [HOOK, HOOK_2], { [HOOK]: "// hook\n", [HOOK_2]: null });
    expect(res.status).toBe("verified");
    expect(res.fingerprint).toBe(fingerprintOf(ENROLLED));
    expect(res.files).toEqual([{ path: HOOK, sha256: digestOf("// hook\n") }, { path: HOOK_2, sha256: "absent" }]);
  });

  it("never returns verified for a missing record, another story, a forged signature, a guard message, an unsigned file, a one-byte change or an unsafe path", () => {
    const bytes = { [HOOK]: "// hook\n", [HOOK_2]: "// two\n" };
    const statuses = {};
    statuses.noRecord = verify(tmpRoot("phase-verify-none-"), [HOOK], bytes).status;
    const other = tmpRoot("phase-verify-other-");
    const otherMessage = phaseApprovalMessage({ storyId: "backlog.feat.someone-else", files: [{ path: HOOK, sha256: digestOf(bytes[HOOK]) }] });
    writeRecord(other, STORY, otherMessage, skSign(ENROLLED, otherMessage));
    statuses.otherStory = verify(other, [HOOK], bytes).status;
    const forged = tmpRoot("phase-verify-forged-");
    signRecord(forged, STORY, [[HOOK, bytes[HOOK]]], FORGER);
    statuses.forged = verify(forged, [HOOK], bytes).status;
    const guardV1 = tmpRoot("phase-verify-v1-");
    const v1 = approvalMessage(STORY, "c".repeat(64));
    writeRecord(guardV1, STORY, v1, skSign(ENROLLED, v1));
    statuses.guardV1 = verify(guardV1, [HOOK], bytes).status;
    const guardV2 = tmpRoot("phase-verify-v2-");
    const v2 = approvalBatchMessage([{ storyId: STORY, key: "d".repeat(64) }]);
    writeRecord(guardV2, STORY, v2, skSign(ENROLLED, v2));
    statuses.guardV2 = verify(guardV2, [HOOK], bytes).status;
    const signedOne = tmpRoot("phase-verify-one-");
    signRecord(signedOne, STORY, [[HOOK, bytes[HOOK]]]);
    statuses.unsignedFile = verify(signedOne, [HOOK, HOOK_2], bytes).status;
    statuses.oneByte = verify(signedOne, [HOOK], { [HOOK]: "// hooK\n" }).status;
    statuses.absolute = verify(signedOne, ["/etc/passwd"], bytes).status;
    statuses.dotdot = verify(signedOne, ["../x.mjs"], bytes).status;
    expect(statuses).toEqual({
      noRecord: "missing",
      otherStory: "invalid",
      forged: "invalid",
      guardV1: "invalid",
      guardV2: "invalid",
      unsignedFile: "invalid",
      oneByte: "invalid",
      absolute: "invalid",
      dotdot: "invalid",
    });
  });

  it("returns unverifiable with the loader's reason when the trust-anchor loader throws", () => {
    const root = tmpRoot("phase-verify-anchor-");
    signRecord(root, STORY, [[HOOK, "// hook\n"]]);
    const loadAnchor = () => {
      throw new GuardApprovalUnverifiable("anchor_unsafe", "the anchor is group-writable");
    };
    const res = verify(root, [HOOK], { [HOOK]: "// hook\n" }, { loadAnchor });
    expect(res.status).toBe("unverifiable");
    expect(res.reason).toBe("anchor_unsafe");
  });

  it("reports an unsafe path as unsafe_path and says it can never be signed", () => {
    const root = tmpRoot("phase-verify-unsafe-");
    signRecord(root, STORY, [[HOOK, "// hook\n"]]);
    const spaced = ".routekit/hooks/a b.mjs";
    const res = verify(root, [spaced], { [HOOK]: "// hook\n" });
    expect(res.status).toBe("invalid");
    expect(res.mismatched).toEqual([{ path: spaced, problem: "unsafe_path" }]);
    expect(res.message).toContain("can never be signed");
    const oneByte = verify(root, [HOOK], { [HOOK]: "// hooK\n" });
    expect(oneByte.status).toBe("invalid");
    expect(oneByte.message).not.toContain("can never be signed");
  });
});

describe("phaseApprovalFor and previewPhaseApproval", () => {
  it("phaseApprovalFor returns null with no enforcement files and unverifiable for an evidence commit that is not a full sha", () => {
    const root = tmpRoot("phase-for-");
    expect(phaseApprovalFor(root, STORY, { enforcementFiles: [] }, "a".repeat(40))).toBeNull();
    const res = phaseApprovalFor(root, STORY, { enforcementFiles: [HOOK] }, "abc1234");
    expect(res.status).toBe("unverifiable");
    expect(res.approveCommand).toBe(`routekit phase approve ${STORY} ${HOOK}`);
  });

  it("phaseApprovalFor verifies against the bytes at the evidence commit, not the working tree", () => {
    const { root, sha } = makeRepo("phase-for-commit-");
    fs.writeFileSync(path.join(root, HOOK), "// edited after the commit\n");
    signRecord(root, STORY, [[HOOK, "// hook\n"]]);
    const atCommit = phaseApprovalFor(root, STORY, { enforcementFiles: [HOOK] }, sha);
    const inTree = previewPhaseApproval(root, STORY, [HOOK]);
    expect([atCommit.status, atCommit.fingerprint, inTree.status]).toEqual(["verified", fingerprintOf(ENROLLED), "invalid"]);
  });

  it("previewPhaseApproval verifies the working-tree bytes and stops verifying after a one-byte edit", () => {
    const root = tmpRoot("phase-preview-");
    fs.mkdirSync(path.join(root, ".routekit", "hooks"), { recursive: true });
    fs.writeFileSync(path.join(root, HOOK), "// hook\n");
    signRecord(root, STORY, [[HOOK, "// hook\n"]]);
    const before = previewPhaseApproval(root, STORY, [HOOK]);
    fs.writeFileSync(path.join(root, HOOK), "// hooK\n");
    const after = previewPhaseApproval(root, STORY, [HOOK]);
    expect([before.status, before.fingerprint, after.status]).toEqual(["verified", fingerprintOf(ENROLLED), "invalid"]);
  });
});

// backlog.fix.phase-repair-approve-command-names-files-and-commit: the command handed out names the files the
// check compares and, for rks_phase_repair, the evidence commit, so following it satisfies the check.
const ENF_1 = ".routekit/hooks/system/x.mjs";
const ENF_2 = "packages/hooks/system/x.mjs";
const FULL = "c".repeat(40);
/** A repository whose one commit holds ENF_1 as "// one\n" and ENF_2 as "// two\n". */
function makeEnforcementRepo(prefix) {
  const root = tmpRoot(prefix);
  git(root, ["init", "-q", "-b", "staging"]);
  git(root, ["config", "user.email", "t@t"]);
  git(root, ["config", "user.name", "t"]);
  git(root, ["config", "commit.gpgsign", "false"]);
  for (const [p, text] of [[ENF_1, "// one\n"], [ENF_2, "// two\n"]]) {
    fs.mkdirSync(path.dirname(path.join(root, p)), { recursive: true });
    fs.writeFileSync(path.join(root, p), text);
  }
  git(root, ["add", "-A"]);
  git(root, ["commit", "-q", "-m", "base"]);
  return { root, sha: git(root, ["rev-parse", "HEAD"]).trim() };
}

describe("phaseApproveCommand names the enforcement files and the evidence commit", () => {
  it("AC1: names the files sorted and de-duplicated, then --at for a full sha", () => {
    const cmd = phaseApproveCommand("backlog.fix.x", { files: ["b/two.mjs", "a/one.mjs", "a/one.mjs"], commit: FULL });
    expect(cmd).toBe(`routekit phase approve backlog.fix.x a/one.mjs b/two.mjs --at=${FULL}`);
  });

  it("AC2: is the bare command with no file, and names the files with no --at for a commit that is not a full sha", () => {
    const results = [
      phaseApproveCommand("backlog.fix.x"),
      phaseApproveCommand("backlog.fix.x", { files: [], commit: FULL }),
      phaseApproveCommand("backlog.fix.x", { files: ["a/one.mjs"], commit: "HEAD" }),
      phaseApproveCommand("backlog.fix.x", { files: ["a/one.mjs"], commit: "abc1234" }),
    ];
    expect(results).toEqual([
      "routekit phase approve backlog.fix.x",
      "routekit phase approve backlog.fix.x",
      "routekit phase approve backlog.fix.x a/one.mjs",
      "routekit phase approve backlog.fix.x a/one.mjs",
    ]);
  });

  it("AC3: leaves out every path safeRelPath refuses", () => {
    const backslashed = ["a", "b.mjs"].join(String.fromCharCode(92));
    const files = ["a b.mjs", backslashed, "/etc/passwd", "../x.mjs", "a/../x.mjs", "a/one.mjs"];
    const cmd = phaseApproveCommand("backlog.fix.x", { files, commit: FULL });
    expect(cmd).toBe(`routekit phase approve backlog.fix.x a/one.mjs --at=${FULL}`);
  });

  it("AC4: phaseApprovalFor with no stored record returns missing with the command naming both files and the evidence commit", () => {
    const { root, sha } = makeEnforcementRepo("phase-cmd-missing-");
    const res = phaseApprovalFor(root, STORY, { enforcementFiles: [ENF_1, ENF_2] }, sha);
    const expected = `routekit phase approve ${STORY} ${ENF_1} ${ENF_2} --at=${sha}`;
    expect(res.status).toBe("missing");
    expect(res.approveCommand).toBe(expected);
    expect(res.message).toContain(expected);
  });

  it("AC5: phaseApprovalFor with a record signing one of the two files returns invalid, the same command and not_signed for the other", () => {
    const { root, sha } = makeEnforcementRepo("phase-cmd-one-signed-");
    signRecord(root, STORY, [[ENF_1, "// one\n"]]);
    const res = phaseApprovalFor(root, STORY, { enforcementFiles: [ENF_1, ENF_2] }, sha);
    expect(res.status).toBe("invalid");
    expect(res.approveCommand).toBe(`routekit phase approve ${STORY} ${ENF_1} ${ENF_2} --at=${sha}`);
    expect(res.mismatched).toEqual([{ path: ENF_2, problem: "not_signed" }]);
  });

  it("AC6: phaseApprovalFor with an evidence commit that is not a full sha names the files with no --at", () => {
    const root = tmpRoot("phase-cmd-no-commit-");
    const res = phaseApprovalFor(root, STORY, { enforcementFiles: [ENF_2, ENF_1] }, "HEAD");
    expect(res.status).toBe("unverifiable");
    expect(res.reason).toBe("no_evidence_commit");
    expect(res.approveCommand).toBe(`routekit phase approve ${STORY} ${ENF_1} ${ENF_2}`);
  });

  it("AC7: previewPhaseApproval names the files with no --at and its outcomes are unchanged", () => {
    const root = tmpRoot("phase-cmd-preview-");
    for (const [p, text] of [[ENF_1, "// one\n"], [ENF_2, "// two\n"]]) {
      fs.mkdirSync(path.dirname(path.join(root, p)), { recursive: true });
      fs.writeFileSync(path.join(root, p), text);
    }
    const none = previewPhaseApproval(root, STORY, [ENF_2, ENF_1]);
    signRecord(root, STORY, [[ENF_1, "// one\n"], [ENF_2, "// two\n"]]);
    const signed = previewPhaseApproval(root, STORY, [ENF_2, ENF_1]);
    fs.writeFileSync(path.join(root, ENF_2), "// twO\n");
    const edited = previewPhaseApproval(root, STORY, [ENF_2, ENF_1]);
    const expected = `routekit phase approve ${STORY} ${ENF_1} ${ENF_2}`;
    expect([none.status, signed.status, signed.fingerprint, edited.status]).toEqual(["missing", "verified", fingerprintOf(ENROLLED), "invalid"]);
    expect([none.approveCommand, signed.approveCommand, edited.approveCommand]).toEqual([expected, expected, expected]);
  });

  it("AC8: following the handed-out command makes phaseApprovalFor return verified", async () => {
    const { root, sha } = makeEnforcementRepo("phase-cmd-follow-");
    const handed = phaseApprovalFor(root, STORY, { enforcementFiles: [ENF_1, ENF_2] }, sha);
    const tokens = String(handed.approveCommand).split(" ");
    const rest = tokens.slice(4);
    const atToken = rest.find((t) => t.startsWith("--at=")) ?? "";
    stubStreamTTY(true);
    const sign = (keyFile, message) => skSign(ENROLLED, message);
    const res = await approve(root, rest, { at: atToken.slice("--at=".length) }, { print: () => {}, sign });
    const after = phaseApprovalFor(root, STORY, { enforcementFiles: [ENF_1, ENF_2] }, sha);
    expect(tokens.slice(0, 4)).toEqual(["routekit", "phase", "approve", STORY]);
    expect(atToken).toBe(`--at=${sha}`);
    expect(res.ok).toBe(true);
    expect([handed.status, after.status, after.fingerprint]).toEqual(["missing", "verified", fingerprintOf(ENROLLED)]);
  });
});

describe("routekit phase approve", () => {
  it("refuses outside an interactive terminal and writes no record", async () => {
    const { root } = makeRepo("phase-cli-tty-");
    fs.writeFileSync(path.join(root, HOOK), "// hook changed\n");
    stubStreamTTY(false);
    const sign = vi.fn();
    const res = await approve(root, [], {}, { sign, print: () => {} });
    expect(res).toMatchObject({ ok: false, reason: "not_a_terminal" });
    expect(sign).not.toHaveBeenCalled();
    expect(fs.existsSync(recordFile(root))).toBe(false);
  });

  it("refuses --at without paths and a malformed --at", async () => {
    const { root, sha } = makeRepo("phase-cli-at-");
    stubStreamTTY(true);
    const sign = vi.fn();
    const noPaths = await approve(root, [`--at=${sha}`], { at: sha }, { sign, print: () => {} });
    const malformed = await approve(root, [HOOK, "--at=HEAD~1"], { at: "HEAD~1" }, { sign, print: () => {} });
    expect([noPaths.reason, malformed.reason]).toEqual(["usage", "usage"]);
    expect(noPaths.error).toContain("--at needs the paths");
    expect(malformed.error).toContain("--at takes a commit sha");
    expect(sign).not.toHaveBeenCalled();
    expect(fs.existsSync(recordFile(root))).toBe(false);
  });

  it("prints the diff before signing, signs one message covering every changed path and stores a verified record", async () => {
    const { root } = makeRepo("phase-cli-ok-");
    fs.writeFileSync(path.join(root, HOOK), "// hook changed\n");
    fs.writeFileSync(path.join(root, HOOK_2), "// new hook\n");
    stubStreamTTY(true);
    const events = [];
    const signed = [];
    const print = (text) => events.push(["print", String(text)]);
    const sign = (keyFile, message) => {
      events.push(["sign", ""]);
      signed.push(message);
      return skSign(ENROLLED, message);
    };
    const res = await approve(root, [], {}, { sign, print });
    expect(res.ok).toBe(true);
    expect(signed).toHaveLength(1);
    const parsed = parsePhaseApprovalMessage(signed[0]);
    expect([...parsed.files.entries()]).toEqual([[HOOK, digestOf("// hook changed\n")], [HOOK_2, digestOf("// new hook\n")]]);
    const diffAt = events.findIndex(([kind, text]) => kind === "print" && text.includes("+// hook changed"));
    const signAt = events.findIndex(([kind]) => kind === "sign");
    expect(diffAt).toBeGreaterThan(-1);
    expect(diffAt).toBeLessThan(signAt);
    expect(previewPhaseApproval(root, STORY, [HOOK, HOOK_2]).status).toBe("verified");
  });

  it("writes no record when signing throws or the signature is not from an enrolled key", async () => {
    const { root } = makeRepo("phase-cli-fail-");
    fs.writeFileSync(path.join(root, HOOK), "// hook changed\n");
    stubStreamTTY(true);
    const print = () => {};
    const failing = () => {
      throw new Error("touch timed out");
    };
    await expect(approve(root, [HOOK], {}, { print, sign: failing })).rejects.toThrow("touch timed out");
    const forged = await approve(root, [HOOK], {}, { print, sign: (keyFile, message) => skSign(FORGER, message) });
    expect(forged).toMatchObject({ ok: false, reason: "signature_not_enrolled" });
    expect(fs.existsSync(recordFile(root))).toBe(false);
  });

  it("routekit.js imports handlePhaseCommand, lists phase approve in its usage and dispatches the phase command", () => {
    const bin = readRepo("packages/cli/bin/routekit.js");
    expect(bin).toContain('import { handlePhaseCommand, phaseApprovalRecordedText } from "../src/cli/phase-approval.js";');
    expect(bin).toContain("console.log(phaseApprovalRecordedText(res))");
    expect(bin).not.toContain("approval recorded in ${res.file}");
    expect(bin).toContain("phase approve <storyId> [<path>...] [--at=<commit>]");
    expect(bin).toContain('if (cmd === "phase") {');
  });
});

describe("the repair record names the key", () => {
  it("governance.mjs writes no self-reported user approval", () => {
    const src = readRepo("packages/mcp-rks/src/server/handlers/governance.mjs");
    expect(src).not.toContain("self-reported by the rks_phase_repair caller");
    expect(src).not.toContain('approvedBy: "user"');
    expect(src).toContain("verified security-key signature");
    expect(src).not.toContain("selfReported: true");
    expect(src).toContain("signature: res.enforcementApproval.signature ?? null,");
  });

  it("phaseApprovalRecordedText names the one record file and never prints undefined", () => {
    expect(phaseApprovalRecordedText({ ok: true, file: "/x/.rks/state/phase-approvals/s.json" })).toBe("phase: approval recorded in /x/.rks/state/phase-approvals/s.json");
    expect(phaseApprovalRecordedText({ ok: true })).not.toContain("undefined");
    expect(phaseApprovalRecordedText({ ok: true, file: "" })).not.toContain("undefined");
  });
});
