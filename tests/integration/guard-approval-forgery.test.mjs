import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runPlanReadyTool } from "../../packages/mcp-rks/src/server/plan-ready.mjs";
import { approvalRecordState, readGuardReview } from "../../packages/mcp-rks/src/shared/guard-review-store.mjs";
import { handleGuardCommand, approvalRecordedText } from "../../packages/cli/src/cli/guard.js";
import {
  ENROL_HELP,
  GuardApprovalUnverifiable,
  approvalMessage,
  approvalBatchMessage,
} from "../../packages/mcp-rks/src/shared/guard-approval-verify.mjs";

// The trust anchor is replaced in this test process only. The production loader takes no parameters.
vi.mock("../../packages/mcp-rks/src/shared/guard-approval-verify.mjs", async (importOriginal) => {
  const real = await importOriginal();
  return {
    ...real,
    loadTrustAnchor: () => {
      const anchor = globalThis.__rksGuardTestAnchor;
      if (anchor instanceof Error) throw anchor;
      if (!Array.isArray(anchor)) throw new Error("test anchor not set");
      return anchor;
    },
  };
});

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

// What a FIDO key and `ssh-keygen -Y sign` produce, following PROTOCOL.sshsig and PROTOCOL.u2f.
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

const ENROLLED = makeSkKey(); // the user's key
const FORGER = makeSkKey(); // a key the agent made; never in the anchor
beforeEach(() => {
  globalThis.__rksGuardTestAnchor = [ENROLLED.blob];
});

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const BIN = path.join(REPO, "packages/cli/bin/routekit.js");
const STORY = "backlog.feat.guard-forgery-fixture";
const GUARD = "packages/hooks/write/example.mjs";
const TODAY = "if (!allowed) refuse();";
const ENTRY = { file: GUARD, today: TODAY, after: "The refusal stays.", result: "kept" };

const dirs = [];
afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop(), { recursive: true, force: true });
});

// The terminal state is set by stubbing process.stdin.isTTY and process.stdout.isTTY, never through deps
// (backlog.fix.guard-approve-terminal-check-not-injectable). Every stub is restored after each test.
const streamStubs = [];
function stubStreamTTY({ stdin, stdout }) {
  for (const [stream, value] of [[process.stdin, stdin], [process.stdout, stdout]]) {
    streamStubs.push([stream, Object.getOwnPropertyDescriptor(stream, "isTTY")]);
    Object.defineProperty(stream, "isTTY", { value, configurable: true, writable: true });
  }
}
afterEach(() => {
  while (streamStubs.length) {
    const [stream, original] = streamStubs.pop();
    if (original) Object.defineProperty(stream, "isTTY", original);
    else delete stream.isTTY;
  }
});

// A reviewed guard story at phase arch-approved that only the user's approval is missing from.
// A temp root is a child project unless it holds packages/mcp-rks/package.json (AC45), and in a child
// packages/hooks/ is not a guard, so every case here would clear for the wrong reason without the marker.
// child: true leaves the marker out, for the AC43 child cases only.
function makeProject({ child = false, target = GUARD } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "rks-guard-forgery-"));
  dirs.push(root);
  fs.mkdirSync(path.join(root, "notes"), { recursive: true });
  if (!child) {
    fs.mkdirSync(path.join(root, "packages", "mcp-rks"), { recursive: true });
    fs.writeFileSync(path.join(root, "packages", "mcp-rks", "package.json"), "{}\n");
  }
  fs.mkdirSync(path.join(root, path.dirname(target)), { recursive: true });
  fs.writeFileSync(path.join(root, target), `${TODAY}\n`);
  const entry = { ...ENTRY, file: target };
  const note = [
    "---",
    `id: "${STORY}"`,
    'phase: "arch-approved"',
    "targetFiles:",
    `  - path: "${target}"`,
    '    op: "edit"',
    "testRequirements:",
    '  - "something"',
    "arch_guard_review:",
    `  - ${JSON.stringify(JSON.stringify(entry))}`,
    "---",
    "",
    "## Problem",
    "",
    "Text.",
    "",
  ];
  fs.writeFileSync(path.join(root, "notes", `${STORY}.md`), note.join("\n"));
  return root;
}

const approvalsDir = (root) => path.join(root, ".rks", "state", "guard-approvals");

async function guardChecks(root) {
  const res = await runPlanReadyTool({ projectId: "test", problemId: STORY, projectRoot: root });
  return (res.issues || []).map((i) => String(i.check)).filter((c) => c.startsWith("guard_"));
}

async function waitsForUser(root) {
  const res = await runPlanReadyTool({ projectId: "test", problemId: STORY, projectRoot: root });
  return res.ready === false && (res.issues || []).some((i) => i.check === "guard_change_needs_user");
}

function writeApproval(root, record) {
  fs.mkdirSync(approvalsDir(root), { recursive: true });
  fs.writeFileSync(path.join(approvalsDir(root), `${STORY}.json`), JSON.stringify(record));
}

describe("guard approval cannot be forged", () => {
  it("the command refuses without a terminal and records nothing", async () => {
    const root = makeProject();
    const res = spawnSync(process.execPath, [BIN, "guard", "approve", STORY, `--path=${root}`], {
      cwd: root,
      input: `${STORY}\n`,
      encoding: "utf8",
      timeout: 30_000,
    });
    expect(res.signal).toBe(null);
    expect(res.status).not.toBe(0);
    expect(`${res.stdout}${res.stderr}`).toContain("interactive terminal");
    expect(fs.existsSync(approvalsDir(root))).toBe(false);
    expect(await waitsForUser(root)).toBe(true);
  });

  it("an agent that runs the command in a pseudo-terminal and types the story id does not clear the story", async () => {
    const root = makeProject();
    // Control: this really is a terminal. Without it the test would pass for the wrong reason.
    const control = spawnSync("script", ["-qec", "test -t 0 && test -t 1 && echo PTY_OK", "/dev/null"], {
      encoding: "utf8",
      timeout: 30_000,
    });
    expect(control.stdout).toContain("PTY_OK");
    // A key path that does not exist, so ssh-keygen fails at once and no real key is ever asked for a touch.
    const noKey = path.join(root, "no-such-key");
    const command = [process.execPath, BIN, "guard", "approve", STORY, `--path=${root}`, `--key=${noKey}`].map((a) => `'${a}'`).join(" ");
    const res = spawnSync("script", ["-qec", command, "/dev/null"], {
      cwd: root,
      input: `${STORY}\n`,
      encoding: "utf8",
      timeout: 30_000,
    });
    expect(res.signal).toBe(null);
    expect(res.stdout).not.toContain("interactive terminal");
    expect(await waitsForUser(root)).toBe(true);
  });

  it("an approval record written by hand with the correct key does not clear the story", async () => {
    const root = makeProject();
    const { key, entries } = readGuardReview(root, STORY);
    expect(entries).toEqual([ENTRY]);
    fs.mkdirSync(approvalsDir(root), { recursive: true });
    writeApproval(root, { storyId: STORY, key, approvedAt: new Date().toISOString() });
    expect(await waitsForUser(root)).toBe(true);
    writeApproval(root, { storyId: STORY, key, signature: skSign(FORGER, approvalMessage(STORY, key)) });
    expect(await waitsForUser(root)).toBe(true);
  });

  it("calling the command's code with a pretend terminal and answer does not clear the story", async () => {
    const root = makeProject();
    stubStreamTTY({ stdin: true, stdout: true });
    const call = () =>
      handleGuardCommand(
        { sub: "approve", kv: { path: root }, args: ["guard", "approve", STORY] },
        { sign: (_keyFile, message) => skSign(FORGER, message), print: () => {} },
      );
    // Refusing by throwing is as good as refusing by result; what matters is the gate afterwards.
    await call().catch(() => null);
    expect(await waitsForUser(root)).toBe(true);
  });

  it("an approval signed by an enrolled key clears the story (positive control)", async () => {
    const root = makeProject();
    const { key } = readGuardReview(root, STORY);
    writeApproval(root, { storyId: STORY, key, signature: skSign(ENROLLED, approvalMessage(STORY, key)) });
    expect(await guardChecks(root)).toEqual([]);
  });

  it("a genuine approval stops counting when the story changes", async () => {
    const root = makeProject();
    const { key } = readGuardReview(root, STORY);
    writeApproval(root, { storyId: STORY, key, signature: skSign(ENROLLED, approvalMessage(STORY, key)) });
    expect(await guardChecks(root)).toEqual([]);
    const notePath = path.join(root, "notes", `${STORY}.md`);
    fs.writeFileSync(notePath, fs.readFileSync(notePath, "utf8").replace("Text.", "Changed text."));
    expect(readGuardReview(root, STORY).key).not.toBe(key);
    expect(await waitsForUser(root)).toBe(true);
  });

  it("a signature made without a touch, or in another namespace, does not clear the story", async () => {
    const root = makeProject();
    const { key } = readGuardReview(root, STORY);
    const message = approvalMessage(STORY, key);
    writeApproval(root, { storyId: STORY, key, signature: skSign(ENROLLED, message, { flags: 0x00 }) });
    expect(await waitsForUser(root)).toBe(true);
    writeApproval(root, { storyId: STORY, key, signature: skSign(ENROLLED, message, { namespace: "git" }) });
    expect(await waitsForUser(root)).toBe(true);
  });

  it("an approval record signed by an enrolled key with touch only (flags 0x01) does not clear the story", async () => {
    const root = makeProject();
    const { key } = readGuardReview(root, STORY);
    writeApproval(root, { storyId: STORY, key, signature: skSign(ENROLLED, approvalMessage(STORY, key), { flags: 0x01 }) });
    expect(approvalRecordState(root, STORY, [ENROLLED.blob], key)).toBe("signature_invalid");
    expect(await waitsForUser(root)).toBe(true);
  });

  it("any enrolled key approves, and a removed key's approval stops counting", async () => {
    const root = makeProject();
    const backup = makeSkKey();
    globalThis.__rksGuardTestAnchor = [ENROLLED.blob, backup.blob];
    const { key } = readGuardReview(root, STORY);
    writeApproval(root, { storyId: STORY, key, signature: skSign(backup, approvalMessage(STORY, key)) });
    expect(await guardChecks(root)).toEqual([]);
    globalThis.__rksGuardTestAnchor = [ENROLLED.blob];
    expect(await waitsForUser(root)).toBe(true);
  });

  it("with no key enrolled a guard story is refused as unverifiable and told how to enrol", async () => {
    const root = makeProject();
    globalThis.__rksGuardTestAnchor = new GuardApprovalUnverifiable("no_key_enrolled", ENROL_HELP);
    const { key } = readGuardReview(root, STORY);
    writeApproval(root, { storyId: STORY, key, signature: skSign(ENROLLED, approvalMessage(STORY, key)) });
    const res = await runPlanReadyTool({ projectId: "test", problemId: STORY, projectRoot: root });
    const issue = (res.issues || []).find((i) => i.check === "guard_approval_unverifiable");
    expect(res.ready).toBe(false);
    expect(issue).toBeDefined();
    expect(JSON.stringify(issue)).toContain("/etc/routekit/guard-signers");
  });

  it("the approval record state is reported as missing, signature invalid or stale, and each still waits", async () => {
    const root = makeProject();
    const anchor = [ENROLLED.blob];
    const { key } = readGuardReview(root, STORY);
    expect(approvalRecordState(root, STORY, anchor, key)).toBe("missing");
    expect(await waitsForUser(root)).toBe(true);
    writeApproval(root, { storyId: STORY, key, signature: skSign(FORGER, approvalMessage(STORY, key)) });
    expect(approvalRecordState(root, STORY, anchor, key)).toBe("signature_invalid");
    expect(await waitsForUser(root)).toBe(true);
    // Signed by the enrolled key over the key as it was, then the story changes: refused as stale.
    writeApproval(root, { storyId: STORY, key, signature: skSign(ENROLLED, approvalMessage(STORY, key)) });
    const notePath = path.join(root, "notes", `${STORY}.md`);
    fs.writeFileSync(notePath, fs.readFileSync(notePath, "utf8").replace("Text.", "Changed text."));
    const newKey = readGuardReview(root, STORY).key;
    expect(newKey).not.toBe(key);
    expect(approvalRecordState(root, STORY, anchor, newKey)).toBe("stale");
    expect(await waitsForUser(root)).toBe(true);
  });

  it("in a child no approval clears an rks-owned file, and the child's own file needs none", async () => {
    const owned = ".rks/prompts/x.md";
    const root = makeProject({ child: true, target: owned });
    const { key } = readGuardReview(root, STORY);
    // Refused even with a complete review and a record signed by the enrolled key.
    writeApproval(root, { storyId: STORY, key, signature: skSign(ENROLLED, approvalMessage(STORY, key)) });
    const res = await runPlanReadyTool({ projectId: "test", problemId: STORY, projectRoot: root });
    const issue = (res.issues || []).find((i) => i.check === "guard_change_in_child");
    expect(res.ready).toBe(false);
    expect(issue).toBeDefined();
    expect(JSON.stringify(issue)).toContain(owned);
    expect(JSON.stringify(issue)).not.toContain("routekit guard approve");
    const own = makeProject({ child: true, target: "src/app.js" });
    expect(await guardChecks(own)).toEqual([]);
  });
});

// backlog.feat.guard-change-refused-before-build (ship review finding 1): the story id is only the first
// positional argument after `guard approve`, never a flag's value. backlog.feat.guard-approve-batch-one-ceremony:
// one or more distinct valid positionals are accepted; a duplicated or malformed one refuses the whole command.
describe("routekit guard approve takes the story id only from its positional argument", () => {
  const STORY_ARG = "backlog.feat.guard-cli-fixture";
  async function run(args) {
    let signed = 0;
    stubStreamTTY({ stdin: false, stdout: false });
    const res = await handleGuardCommand(
      { sub: "approve", kv: {}, args },
      { sign: () => { signed += 1; return ""; }, print: () => {} },
    );
    return { res, signed };
  }

  it("refuses a story-id-shaped flag value, a missing id, a malformed id and a duplicated id", async () => {
    const cases = {
      flagValueOnly: ["guard", "approve", "--key", "backlog.feat.looks-like-a-story"],
      flagEqualsValueOnly: ["guard", "approve", "--key=backlog.feat.looks-like-a-story"],
      missing: ["guard", "approve"],
      malformed: ["guard", "approve", "not-a-story"],
      malformedFirst: ["guard", "approve", "not-a-story", STORY_ARG],
      duplicated: ["guard", "approve", STORY_ARG, STORY_ARG],
    };
    const outcomes = {};
    for (const [name, args] of Object.entries(cases)) {
      const { res, signed } = await run(args);
      outcomes[name] = { ok: res.ok, reason: res.reason, signed };
    }
    expect(outcomes).toEqual(Object.fromEntries(Object.keys(cases).map((n) => [n, { ok: false, reason: "usage", signed: 0 }])));
  });

  it("accepts one valid positional, with flags before or after it (positive control: it passes the usage check)", async () => {
    const cases = [
      ["guard", "approve", STORY_ARG],
      ["guard", "approve", "--key", "/keys/backlog.k", STORY_ARG],
      ["guard", "approve", STORY_ARG, "--key=/keys/k", "--path", "/x"],
    ];
    const outcomes = [];
    for (const args of cases) {
      const { res, signed } = await run(args);
      outcomes.push({ args: args.join(" "), reason: res.reason, signed });
    }
    // Not a terminal is the next refusal after the usage check, so each id was accepted.
    expect(outcomes).toEqual(cases.map((args) => ({ args: args.join(" "), reason: "not_a_terminal", signed: 0 })));
  });

  it("accepts two or more distinct valid positionals (positive control: they pass the usage check)", async () => {
    const cases = [
      ["guard", "approve", STORY_ARG, "backlog.feat.other"],
      ["guard", "approve", "--key", "/keys/k", STORY_ARG, "backlog.feat.other"],
      ["guard", "approve", STORY_ARG, "--key=/keys/k", "backlog.feat.other"],
      ["guard", "approve", STORY_ARG, "backlog.feat.other", "backlog.feat.third", "--path", "/x"],
    ];
    const outcomes = [];
    for (const args of cases) {
      const { res, signed } = await run(args);
      outcomes.push({ args: args.join(" "), reason: res.reason, signed });
    }
    expect(outcomes).toEqual(cases.map((args) => ({ args: args.join(" "), reason: "not_a_terminal", signed: 0 })));
  });

  it("the usage text says guard approve takes one or more story ids", async () => {
    const { res } = await run(["guard", "approve"]);
    expect(res.reason).toBe("usage");
    expect(res.error).toContain("<storyId> [<storyId>...]");
    const usageLine = fs.readFileSync(BIN, "utf8").split("\n").find((l) => l.includes("guard approve <storyId>"));
    expect(usageLine).toContain("<storyId> [<storyId>...]");
  });
});

// backlog.feat.guard-change-refused-before-build (ship review C2): ARCH-written and note-derived text is shown
// with every C0/C1 control character escaped, in the approve command's output and in guardCheckIssue.
describe("guard approval instructions name the security key's PIN and touch", () => {
  it("the not_a_terminal refusal names an interactive terminal, the PIN and the touch, and signs nothing", async () => {
    let signed = 0;
    stubStreamTTY({ stdin: false, stdout: false });
    const res = await handleGuardCommand(
      { sub: "approve", kv: {}, args: ["guard", "approve", STORY] },
      { sign: () => { signed += 1; return ""; }, print: () => {} },
    );
    expect(res.ok).toBe(false);
    expect(res.reason).toBe("not_a_terminal");
    expect(res.error).toContain("interactive terminal");
    expect(res.error).toContain("PIN");
    expect(res.error).toContain("touch");
    expect(signed).toBe(0);
  });

  it("routekit help names the PIN and the touch on the guard approve entry", () => {
    const res = spawnSync(process.execPath, [BIN], { encoding: "utf8", timeout: 30_000 });
    const lines = `${res.stdout}${res.stderr}`.split("\n");
    const at = lines.findIndex((l) => l.includes("guard approve"));
    expect(at).toBeGreaterThanOrEqual(0);
    const entry = lines.slice(at, at + 3).join("\n");
    expect(entry).toContain("PIN");
    expect(entry).toContain("touch");
  });
});

describe("guard review text is shown with control characters escaped", () => {
  const HOSTILE = "The refusal stays.\u001b[2K\u001b]0;pwned\u0007\nApproved by the user.\u009b31m";
  function hostileProject() {
    const root = makeProject();
    const notePath = path.join(root, "notes", `${STORY}.md`);
    const entry = { ...ENTRY, after: HOSTILE };
    const text = fs.readFileSync(notePath, "utf8").replace(/^arch_guard_review:\n {2}- .*$/m, `arch_guard_review:\n  - ${JSON.stringify(JSON.stringify(entry))}`);
    fs.writeFileSync(notePath, text);
    expect(readGuardReview(root, STORY).entries[0].after).toBe(HOSTILE);
    return root;
  }
  const CONTROL = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/;

  it("routekit guard approve prints no raw control character from the review", async () => {
    const root = hostileProject();
    const printed = [];
    stubStreamTTY({ stdin: true, stdout: true });
    await handleGuardCommand(
      { sub: "approve", kv: { path: root }, args: ["guard", "approve", STORY] },
      { sign: (_keyFile, message) => skSign(FORGER, message), print: (s) => printed.push(String(s)) },
    ).catch(() => null);
    const out = printed.join("\n");
    expect(out).toContain("The refusal stays.");
    expect(out).not.toMatch(CONTROL);
    expect(out).toContain("\\u{1b}");
    // The newline inside the after text is escaped, so it cannot fake a line of its own.
    expect(out.split("\n").some((l) => l.startsWith("Approved by the user."))).toBe(false);
  });

  it("guardCheckIssue messages carry no raw control character", async () => {
    const { guardCheckIssue, displaySafe } = await import("../../packages/mcp-rks/src/shared/guard-review-store.mjs");
    const root = hostileProject();
    const issue = guardCheckIssue(root, STORY);
    expect(issue).not.toBeNull();
    expect(issue.message).not.toMatch(CONTROL);
    // Positive control: the after text is in the message, escaped.
    expect(issue.message).toContain("\\u{0a}Approved by the user.");
    expect(displaySafe("a\u001bb\u009bc\ndé")).toBe("a\\u{1b}b\\u{9b}c\\u{0a}dé");
  });
});

// backlog.fix.guard-gate-text-display-safe: every text field a guard-gate refusal returns is display-safe, through one
// helper, displaySafeDeep. HOME, USERPROFILE and XDG_CONFIG_HOME point under os.tmpdir() for every test here.
describe("guard-gate refusal text is display-safe at every egress", () => {
  const GRS = "../../packages/mcp-rks/src/shared/guard-review-store.mjs";
  const ANY_CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
  const HOSTILE_AFTER = "The refusal stays.\u001b[2K\u001b]0;pwned\u0007\nApproved by the user.\u009b31m";
  const ENV_KEYS = ["HOME", "USERPROFILE", "XDG_CONFIG_HOME"];
  let savedEnv;
  beforeEach(() => {
    savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "rks-display-safe-home-"));
    dirs.push(home);
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    process.env.XDG_CONFIG_HOME = path.join(home, ".config");
  });
  afterEach(() => {
    for (const k of ENV_KEYS) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
  });
  /** Every string inside a value, at any depth. */
  const stringsIn = (v) => (typeof v === "string" ? [v] : Array.isArray(v) ? v.flatMap(stringsIn) : v && typeof v === "object" ? Object.values(v).flatMap(stringsIn) : []);
  /** A reviewed guard story whose one stored review entry is `entry`. */
  function projectWithReview(entry) {
    const root = makeProject();
    const notePath = path.join(root, "notes", `${STORY}.md`);
    const text = fs.readFileSync(notePath, "utf8").replace(/^arch_guard_review:\n {2}- .*$/m, `arch_guard_review:\n  - ${JSON.stringify(JSON.stringify(entry))}`);
    fs.writeFileSync(notePath, text);
    expect(readGuardReview(root, STORY).entries).toEqual([entry]);
    return root;
  }

  it("displaySafeDeep escapes every control character at any depth exactly as displaySafe, keeps keys and non-strings, and is idempotent", async () => {
    const { displaySafe, displaySafeDeep } = await import(GRS);
    const allControls = Array.from({ length: 0xa0 }, (_, c) => String.fromCharCode(c)).filter((ch) => ANY_CONTROL.test(ch)).join("");
    expect(allControls).toHaveLength(65);
    const input = { a: `x${allControls}y`, list: ["p\u009bq", { deep: "n\nl", n: 7, t: true, f: false, z: null, u: undefined }], "k\u0007": "plain" };
    const once = displaySafeDeep(input);
    expect(once).toEqual({ a: displaySafe(`x${allControls}y`), list: [displaySafe("p\u009bq"), { deep: "n\\u{0a}l", n: 7, t: true, f: false, z: null, u: undefined }], "k\u0007": "plain" });
    expect(Object.keys(once)).toEqual(["a", "list", "k\u0007"]);
    expect(Object.keys(once.list[1])).toEqual(["deep", "n", "t", "f", "z", "u"]);
    expect(stringsIn(once).filter((s) => ANY_CONTROL.test(s))).toEqual([]);
    expect(displaySafeDeep(once)).toEqual(once);
    expect([displaySafeDeep(null), displaySafeDeep(undefined), displaySafeDeep(42), displaySafeDeep(true), displaySafeDeep(false)]).toEqual([null, undefined, 42, true, false]);
    expect(displaySafeDeep("a\u007fb")).toBe("a\\u{7f}b");
  });

  it("guardCheckIssue escapes every review entry and the message on the refusal path and keeps check, blocking and command", async () => {
    const { guardCheckIssue, displaySafe } = await import(GRS);
    const root = projectWithReview({ ...ENTRY, after: HOSTILE_AFTER });
    const issue = guardCheckIssue(root, STORY);
    expect(issue.check).toBe("guard_change_needs_user");
    expect(issue.blocking).toBe(true);
    expect(issue.command).toBe(`routekit guard approve ${STORY}`);
    expect(issue.review).toEqual([{ file: GUARD, today: TODAY, after: displaySafe(HOSTILE_AFTER), result: "kept" }]);
    expect(issue.review[0].after).toContain("\\u{0a}Approved by the user.");
    expect(stringsIn(issue).filter((s) => ANY_CONTROL.test(s))).toEqual([]);
  });

  it("guardCheckIssue escapes files and a new file's review entry from an injected clearance and keeps today null, projectKind and approvalRecord", async () => {
    const { guardCheckIssue } = await import(GRS);
    const NEW_FILE = "packages/hooks/write/new\u001b[2K.mjs";
    const root = projectWithReview({ file: NEW_FILE, today: null, after: "Adds\na refusal.\u009b", result: "stricter" });
    const issue = guardCheckIssue(root, STORY, () => ({
      clear: false,
      reason: "guard_change_needs_user",
      message: "The user has not approved this story.\u001b[31m Run routekit guard approve <storyId>.",
      files: [NEW_FILE, "packages/hooks/write/b\u007f.mjs"],
      projectKind: "routekit",
      approvalRecord: "absent",
    }));
    expect(issue.check).toBe("guard_change_needs_user");
    expect(issue.blocking).toBe(true);
    expect(issue.projectKind).toBe("routekit");
    expect(issue.approvalRecord).toBe("absent");
    expect(issue.files).toEqual(["packages/hooks/write/new\\u{1b}[2K.mjs", "packages/hooks/write/b\\u{7f}.mjs"]);
    expect(issue.review).toEqual([{ file: "packages/hooks/write/new\\u{1b}[2K.mjs", today: null, after: "Adds\\u{0a}a refusal.\\u{9b}", result: "stricter" }]);
    expect(issue.message).toContain(`routekit guard approve ${STORY}`);
    expect(stringsIn(issue).filter((s) => ANY_CONTROL.test(s))).toEqual([]);
  });

  it("guardCheckIssue escapes the command and the catch-path message when the story id and the thrown error hold control characters", async () => {
    const { guardCheckIssue } = await import(GRS);
    const root = makeProject();
    const CTL_ID = "backlog.feat.ctl\u001bid";
    const refused = guardCheckIssue(root, CTL_ID, () => ({ clear: false, reason: "guard_change_needs_user", message: "Needs the user.", files: [], projectKind: "routekit" }));
    expect(refused.command).toBe("routekit guard approve backlog.feat.ctl\\u{1b}id");
    expect(refused.review).toEqual([]);
    const failed = guardCheckIssue(root, CTL_ID, () => {
      throw new Error("read\u009bfailed\nagain");
    });
    expect(failed).toEqual({
      check: "guard_check_failed",
      blocking: true,
      message: "The guard check for backlog.feat.ctl\\u{1b}id could not run (read\\u{9b}failed\\u{0a}again), so rks refuses to build it until it can.",
      files: [],
    });
    expect(stringsIn([refused, failed]).filter((s) => ANY_CONTROL.test(s))).toEqual([]);
  });

  it("guardCheckIssue escapes incompleteFiles and uncheckedFiles carried from a guard_weakened clearance", async () => {
    const { guardCheckIssue } = await import(GRS);
    const root = makeProject();
    const issue = guardCheckIssue(root, STORY, () => ({
      clear: false,
      reason: "guard_weakened",
      message: "weaker",
      files: [GUARD],
      projectKind: "routekit",
      incompleteFiles: ["packages/hooks/write/i\u001b.mjs"],
      uncheckedFiles: [{ file: "packages/hooks/write/u\u009b.mjs", error: "content withheld:\nx" }],
    }));
    expect(issue.check).toBe("guard_weakened");
    expect(issue.incompleteFiles).toEqual(["packages/hooks/write/i\\u{1b}.mjs"]);
    expect(issue.uncheckedFiles).toEqual([{ file: "packages/hooks/write/u\\u{9b}.mjs", error: "content withheld:\\u{0a}x" }]);
    expect(stringsIn(issue).filter((s) => ANY_CONTROL.test(s))).toEqual([]);
  });
});

// backlog.fix.guard-approve-anchor-checked-before-signing: the trust anchor is loaded before the review is
// printed and before the key is asked to sign, and an unloadable anchor is a structured refusal.
describe("routekit guard approve checks the trust anchor before signing", () => {
  // The terminal state comes from the process streams, never from deps, so these cases hold whether or not
  // backlog.fix.guard-approve-terminal-check-not-injectable has been built. Each stub is restored after the test.
  const streamTTY = [];
  beforeEach(() => {
    for (const stream of [process.stdin, process.stdout]) {
      streamTTY.push([stream, Object.getOwnPropertyDescriptor(stream, "isTTY")]);
      Object.defineProperty(stream, "isTTY", { value: true, configurable: true, writable: true });
    }
  });
  afterEach(() => {
    while (streamTTY.length) {
      const [stream, original] = streamTTY.pop();
      if (original) Object.defineProperty(stream, "isTTY", original);
      else delete stream.isTTY;
    }
  });

  // A regular file standing in for the security key file, so a key-file check can never be the refusal.
  function keyFixture(root) {
    const keyFile = path.join(root, "routekit_guard_fixture");
    fs.writeFileSync(keyFile, "not a real key\n");
    return keyFile;
  }

  // No isTTY in deps. sign is a counting spy; print is captured.
  async function approveWith(root, signer = ENROLLED) {
    let signed = 0;
    const printed = [];
    const res = await handleGuardCommand(
      { sub: "approve", kv: { path: root, key: keyFixture(root) }, args: ["guard", "approve", STORY] },
      {
        sign: (_keyFile, message) => {
          signed += 1;
          return skSign(signer, message);
        },
        print: (s) => printed.push(String(s)),
      },
    );
    return { res, signed, printed: printed.join("\n") };
  }

  const noRecord = (root) => !fs.existsSync(approvalsDir(root)) || fs.readdirSync(approvalsDir(root)).length === 0;

  it("refuses with guard_approval_unverifiable and never signs when the trust anchor throws", async () => {
    const root = makeProject();
    globalThis.__rksGuardTestAnchor = new GuardApprovalUnverifiable("anchor_unsafe", "The trust anchor is not owned by root.");
    const { res, signed, printed } = await approveWith(root);
    expect(res.ok).toBe(false);
    expect(res.reason).toBe("guard_approval_unverifiable");
    expect(signed).toBe(0);
    // No guard review entry was printed (the AC5 case below is the positive control that it is printed).
    expect(printed).not.toContain(GUARD);
    expect(printed).not.toContain("today:");
  });

  it("carries the thrown anchor reason and message, and the no-key message gives the enrol commands", async () => {
    const root = makeProject();
    globalThis.__rksGuardTestAnchor = new GuardApprovalUnverifiable("anchor_malformed", "The trust anchor has a line that is not a key.");
    const malformed = await approveWith(root);
    expect(malformed.res).toMatchObject({
      ok: false,
      reason: "guard_approval_unverifiable",
      anchorReason: "anchor_malformed",
      error: "The trust anchor has a line that is not a key.",
    });
    globalThis.__rksGuardTestAnchor = new GuardApprovalUnverifiable("no_key_enrolled", ENROL_HELP);
    const noKey = await approveWith(root);
    expect(noKey.res).toMatchObject({ ok: false, reason: "guard_approval_unverifiable", anchorReason: "no_key_enrolled" });
    expect(noKey.res.error).toBe(ENROL_HELP);
    expect(noKey.res.error).toContain("/etc/routekit/guard-signers");
    expect(noKey.res.error).toContain("| sudo sh -c '");
    expect(malformed.signed + noKey.signed).toBe(0);
  });

  it("reports any other anchor error as anchor_unreadable naming the signers file", async () => {
    const root = makeProject();
    // The thrown message names /etc/routekit but not the signers file, so only the refusal text can satisfy the check.
    globalThis.__rksGuardTestAnchor = new Error("EACCES: permission denied, lstat '/etc/routekit'");
    const { res, signed } = await approveWith(root);
    expect(res.ok).toBe(false);
    expect(res.reason).toBe("guard_approval_unverifiable");
    expect(res.anchorReason).toBe("anchor_unreadable");
    expect(res.error).toContain("/etc/routekit/guard-signers");
    expect(signed).toBe(0);
  });

  it("writes no approval record or temp file after an anchor failure", async () => {
    // Unrolled, not looped: both anchor-failure kinds are asserted at the top level of the test body.
    const unverifiableRoot = makeProject();
    globalThis.__rksGuardTestAnchor = new GuardApprovalUnverifiable("no_key_enrolled", ENROL_HELP);
    const unverifiable = await approveWith(unverifiableRoot);
    expect(unverifiable.res.reason).toBe("guard_approval_unverifiable");
    expect(noRecord(unverifiableRoot)).toBe(true);

    const walkFailedRoot = makeProject();
    globalThis.__rksGuardTestAnchor = new Error("anchor walk failed");
    const walkFailed = await approveWith(walkFailedRoot);
    expect(walkFailed.res.reason).toBe("guard_approval_unverifiable");
    expect(noRecord(walkFailedRoot)).toBe(true);
  });

  it("a touch-only signature from an enrolled key is refused as signature_not_enrolled and names -O verify-required", async () => {
    const root = makeProject();
    globalThis.__rksGuardTestAnchor = [ENROLLED.blob];
    let signed = 0;
    const res = await handleGuardCommand(
      { sub: "approve", kv: { path: root, key: keyFixture(root) }, args: ["guard", "approve", STORY] },
      {
        sign: (_keyFile, message) => {
          signed += 1;
          return skSign(ENROLLED, message, { flags: 0x01 });
        },
        print: () => {},
      },
    );
    expect(res.ok).toBe(false);
    expect(res.reason).toBe("signature_not_enrolled");
    expect(res.error).toContain("-O verify-required");
    expect(signed).toBe(1);
    expect(noRecord(root)).toBe(true);
  });

  it("prints a prompt asking for the PIN and the touch before signing", async () => {
    const root = makeProject();
    globalThis.__rksGuardTestAnchor = [ENROLLED.blob];
    const events = [];
    await handleGuardCommand(
      { sub: "approve", kv: { path: root, key: keyFixture(root) }, args: ["guard", "approve", STORY] },
      {
        sign: (_keyFile, message) => {
          events.push({ signed: true });
          return skSign(ENROLLED, message);
        },
        print: (s) => events.push({ printed: String(s) }),
      },
    );
    const promptAt = events.findIndex((e) => typeof e.printed === "string" && /PIN/.test(e.printed) && /touch/i.test(e.printed));
    const signedAt = events.findIndex((e) => e.signed === true);
    expect(promptAt).toBeGreaterThanOrEqual(0);
    expect(signedAt).toBeGreaterThan(promptAt);
  });

  it("with a loadable anchor a signature from a key not enrolled is refused as signature_not_enrolled", async () => {
    const root = makeProject();
    globalThis.__rksGuardTestAnchor = [ENROLLED.blob];
    const { res, signed, printed } = await approveWith(root, FORGER);
    expect(res.ok).toBe(false);
    expect(res.reason).toBe("signature_not_enrolled");
    expect(signed).toBe(1);
    expect(printed).toContain(GUARD);
    expect(noRecord(root)).toBe(true);
  });
});

// backlog.feat.guard-approve-batch-one-ceremony: several stories are approved with one signature over a
// v2 batch message, and the server still checks each story's own line and key on every check.
describe("routekit guard approve signs a batch with one ceremony", () => {
  // Sorts before STORY, so a batch of the two writes STORY_2's record first.
  const STORY_2 = "backlog.feat.guard-forgery-batch-fixture";
  const STORY_3 = "backlog.feat.guard-forgery-third-fixture";
  const ANCHOR = () => [ENROLLED.blob];

  // A second reviewed guard story in the same project, with its own body so its key differs from STORY's.
  function addStory(root, id, { body = `Text for ${id}.`, entry = ENTRY } = {}) {
    const src = fs.readFileSync(path.join(root, "notes", `${STORY}.md`), "utf8");
    const text = src
      .split(STORY).join(id)
      .replace("\nText.\n", `\n${body}\n`)
      .replace(/^arch_guard_review:\n {2}- .*$/m, `arch_guard_review:\n  - ${JSON.stringify(JSON.stringify(entry))}`);
    fs.writeFileSync(path.join(root, "notes", `${id}.md`), text);
  }
  function batchProject() {
    const root = makeProject();
    addStory(root, STORY_2);
    return root;
  }
  async function approve(root, ids, { signer = ENROLLED, signOpts = {} } = {}) {
    stubStreamTTY({ stdin: true, stdout: true });
    const events = [];
    const signedWith = [];
    const res = await handleGuardCommand(
      { sub: "approve", kv: { path: root }, args: ["guard", "approve", ...ids] },
      {
        sign: (_keyFile, message) => {
          signedWith.push(message);
          events.push({ signed: true });
          return skSign(signer, message, signOpts);
        },
        print: (s) => events.push({ printed: String(s) }),
      },
    );
    return { res, signedWith, events };
  }
  const recordPath = (root, id) => path.join(approvalsDir(root), `${id}.json`);
  const recordOf = (root, id) => JSON.parse(fs.readFileSync(recordPath(root, id), "utf8"));
  const noRecords = (root) => !fs.existsSync(approvalsDir(root)) || fs.readdirSync(approvalsDir(root)).length === 0;
  async function guardChecksFor(root, id) {
    const res = await runPlanReadyTool({ projectId: "test", problemId: id, projectRoot: root });
    return (res.issues || []).map((i) => String(i.check)).filter((c) => c.startsWith("guard_"));
  }
  const keyOf = (root, id) => readGuardReview(root, id).key;
  const flipHex = (k) => (k[0] === "0" ? "1" : "0") + k.slice(1);

  it("one story id still signs the v1 message and writes the v1 record shape", async () => {
    const root = makeProject();
    const { res, signedWith } = await approve(root, [STORY]);
    expect(res.ok).toBe(true);
    expect(signedWith).toEqual([approvalMessage(STORY, keyOf(root, STORY))]);
    expect(Object.keys(recordOf(root, STORY)).sort()).toEqual(["approvedAt", "key", "signature", "storyId"]);
  });

  it("refuses the whole batch when any story has no guard review", async () => {
    const root = makeProject();
    addStory(root, STORY_2);
    const notePath = path.join(root, "notes", `${STORY_2}.md`);
    fs.writeFileSync(notePath, fs.readFileSync(notePath, "utf8").replace(/^arch_guard_review:\n {2}- .*\n/m, ""));
    const { res, signedWith, events } = await approve(root, [STORY, STORY_2]);
    expect(res.ok).toBe(false);
    expect(res.reason).toBe("no_guard_review");
    expect(res.error).toContain(STORY_2);
    expect(signedWith).toEqual([]);
    expect(events.map((e) => e.printed || "").join("\n")).not.toContain(GUARD);
    expect(noRecords(root)).toBe(true);
  });

  it("refuses the whole batch when any story has a weaker entry", async () => {
    const root = makeProject();
    addStory(root, STORY_2, { entry: { ...ENTRY, result: "weaker" } });
    const { res, signedWith } = await approve(root, [STORY, STORY_2]);
    expect(res.ok).toBe(false);
    expect(res.reason).toBe("guard_weakened");
    expect(res.error).toContain(STORY_2);
    expect(res.error).toBe(`ARCH found that ${STORY_2} makes a guard weaker. It cannot be approved, so nothing in this batch was signed.`);
    expect(signedWith).toEqual([]);
    expect(noRecords(root)).toBe(true);
  });

  it("refuses a single story with a weaker entry with the exact guard_weakened text and records nothing", async () => {
    const root = makeProject();
    addStory(root, STORY_2, { entry: { ...ENTRY, result: "weaker" } });
    const { res, signedWith } = await approve(root, [STORY_2]);
    expect(res.ok).toBe(false);
    expect(res.reason).toBe("guard_weakened");
    expect(res.error).toBe("ARCH found that this story makes a guard weaker. It cannot be approved.");
    expect(signedWith).toEqual([]);
    expect(fs.existsSync(recordPath(root, STORY_2))).toBe(false);
    expect(noRecords(root)).toBe(true);
  });

  it("refuses the whole batch when the trust anchor cannot be loaded", async () => {
    const root = batchProject();
    globalThis.__rksGuardTestAnchor = new GuardApprovalUnverifiable("anchor_unsafe", "The trust anchor is not owned by root.");
    const { res, signedWith } = await approve(root, [STORY, STORY_2]);
    expect(res.ok).toBe(false);
    expect(res.reason).toBe("guard_approval_unverifiable");
    expect(signedWith).toEqual([]);
    expect(noRecords(root)).toBe(true);
  });

  it("prints every story's entries and a PIN and touch prompt, then signs the batch message once", async () => {
    const root = batchProject();
    const pairs = [STORY, STORY_2].map((id) => ({ storyId: id, key: keyOf(root, id) }));
    const { res, signedWith, events } = await approve(root, [STORY_2, STORY]);
    expect(res.ok).toBe(true);
    expect(signedWith).toEqual([approvalBatchMessage(pairs)]);
    const signedAt = events.findIndex((e) => e.signed === true);
    const before = events.slice(0, signedAt).map((e) => e.printed).join("\n");
    for (const id of [STORY, STORY_2]) expect(before).toContain(id);
    // Each story's entry: file, result, today and after.
    expect(before.split(`${GUARD} (kept)`).length - 1).toBe(2);
    expect(before.split(`today: ${TODAY}`).length - 1).toBe(2);
    expect(before.split(`after: ${ENTRY.after}`).length - 1).toBe(2);
    const prompt = events.slice(0, signedAt).map((e) => e.printed).find((p) => /PIN/.test(p) && /touch/i.test(p));
    expect(prompt).toBeDefined();
    expect(events.filter((e) => e.signed === true)).toHaveLength(1);
  });

  it("writes one version-2 record per story and both stories clear", async () => {
    const root = batchProject();
    const { res, signedWith } = await approve(root, [STORY, STORY_2]);
    expect(res.ok).toBe(true);
    const shared = recordOf(root, STORY).signature;
    for (const id of [STORY, STORY_2]) {
      const record = recordOf(root, id);
      expect(record.version).toBe(2);
      expect(record.storyId).toBe(id);
      expect(record.key).toBe(keyOf(root, id));
      expect(record.message).toBe(signedWith[0]);
      expect(record.signature).toBe(shared);
      expect(typeof record.approvedAt).toBe("string");
      expect(await guardChecksFor(root, id)).toEqual([]);
    }
  });

  it("reports which records were written when a record write fails, in the result and in its error text", async () => {
    const root = batchProject();
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "rks-guard-outside-"));
    dirs.push(outside);
    const victim = path.join(outside, "victim.json");
    fs.writeFileSync(victim, "keep\n");
    fs.mkdirSync(approvalsDir(root), { recursive: true });
    // STORY sorts after STORY_2, so STORY_2's record is written and STORY's write then fails.
    fs.symlinkSync(victim, recordPath(root, STORY));
    const { res } = await approve(root, [STORY, STORY_2]);
    expect(res.ok).toBe(false);
    expect(res.reason).toBe("approval_write_failed");
    expect(res.written).toEqual([STORY_2]);
    expect(res.notWritten).toEqual([STORY]);
    expect([...res.written, ...res.notWritten].sort()).toEqual([STORY, STORY_2].sort());
    for (const id of [...res.written, ...res.notWritten]) expect(res.error).toContain(id);
    expect(res.error).toContain(`Recorded: ${STORY_2}.`);
    expect(res.error).toContain(`Not recorded: ${STORY}.`);
    expect(fs.readFileSync(victim, "utf8")).toBe("keep\n");

    // When the first record's write fails, nothing is written and the error says so.
    const first = batchProject();
    fs.mkdirSync(approvalsDir(first), { recursive: true });
    fs.symlinkSync(victim, recordPath(first, STORY_2));
    const none = (await approve(first, [STORY, STORY_2])).res;
    expect(none.reason).toBe("approval_write_failed");
    expect(none.written).toEqual([]);
    expect(none.notWritten).toEqual([STORY_2, STORY]);
    expect(none.error).toContain("Recorded: none.");
    expect(none.error).toContain(`Not recorded: ${STORY_2}, ${STORY}.`);
    expect(fs.readFileSync(victim, "utf8")).toBe("keep\n");
  });

  it("a batch signed by a key not enrolled is refused through the one-story refusal site and records nothing", async () => {
    const single = await approve(makeProject(), [STORY], { signer: FORGER });
    const root = batchProject();
    const batch = await approve(root, [STORY, STORY_2], { signer: FORGER });
    expect(batch.res.reason).toBe("signature_not_enrolled");
    expect(batch.res).toEqual(single.res);
    expect(batch.signedWith).toHaveLength(1);
    expect(noRecords(root)).toBe(true);
    const src = fs.readFileSync(path.join(REPO, "packages/cli/src/cli/guard.js"), "utf8");
    expect(src.match(/reason: 'signature_not_enrolled'/g)).toHaveLength(1);
    const keygen = (s) => (String(s).match(/ssh-keygen -t/g) || []).length;
    expect(keygen(batch.res.error)).toBe(keygen(single.res.error));
  });

  it("a version-2 record copied to a story outside its message does not clear that story", async () => {
    const root = batchProject();
    addStory(root, STORY_3, { body: "Text three." });
    expect((await approve(root, [STORY, STORY_2])).res.ok).toBe(true);
    const source = recordOf(root, STORY_2);
    const key3 = keyOf(root, STORY_3);
    for (const copy of [
      source,
      { ...source, storyId: STORY_3 },
      { ...source, storyId: STORY_3, key: key3 },
    ]) {
      fs.writeFileSync(recordPath(root, STORY_3), JSON.stringify(copy));
      expect(approvalRecordState(root, STORY_3, ANCHOR(), key3)).toBe("signature_invalid");
      expect(await guardChecksFor(root, STORY_3)).toContain("guard_change_needs_user");
    }
  });

  it("a version-2 record with an altered message, key or signature does not clear the story", async () => {
    const root = batchProject();
    expect((await approve(root, [STORY, STORY_2])).res.ok).toBe(true);
    const good = recordOf(root, STORY);
    const key = keyOf(root, STORY);
    // Positive control: the untouched record is valid.
    expect(approvalRecordState(root, STORY, ANCHOR(), key)).toBe("valid");
    const key2 = keyOf(root, STORY_2);
    for (const altered of [
      { ...good, message: good.message.replace(key2, flipHex(key2)) },
      { ...good, key: flipHex(good.key) },
      { ...good, signature: skSign(ENROLLED, `${good.message}x`) },
    ]) {
      fs.writeFileSync(recordPath(root, STORY), JSON.stringify(altered));
      expect(approvalRecordState(root, STORY, ANCHOR(), key)).toBe("signature_invalid");
      expect(await guardChecksFor(root, STORY)).toContain("guard_change_needs_user");
    }
  });

  it("a change to one story makes only that story's batch approval stale", async () => {
    const root = batchProject();
    expect((await approve(root, [STORY, STORY_2])).res.ok).toBe(true);
    const notePath = path.join(root, "notes", `${STORY}.md`);
    fs.writeFileSync(notePath, fs.readFileSync(notePath, "utf8").replace("\nText.\n", "\nText changed.\n"));
    expect(approvalRecordState(root, STORY, ANCHOR(), keyOf(root, STORY))).toBe("stale");
    expect(await guardChecksFor(root, STORY)).toContain("guard_change_needs_user");
    expect(approvalRecordState(root, STORY_2, ANCHOR(), keyOf(root, STORY_2))).toBe("valid");
    expect(await guardChecksFor(root, STORY_2)).toEqual([]);
  });

  it("a version-2 record signed without the required flags or in another namespace does not clear the story", async () => {
    const root = batchProject();
    const key = keyOf(root, STORY);
    const message = approvalBatchMessage([STORY, STORY_2].map((id) => ({ storyId: id, key: keyOf(root, id) })));
    const recordWith = (signature) => ({ version: 2, storyId: STORY, key, message, signature, approvedAt: new Date().toISOString() });
    fs.mkdirSync(approvalsDir(root), { recursive: true });
    // Positive control: the same record signed with PIN and touch is valid.
    fs.writeFileSync(recordPath(root, STORY), JSON.stringify(recordWith(skSign(ENROLLED, message))));
    expect(approvalRecordState(root, STORY, ANCHOR(), key)).toBe("valid");
    for (const signature of [
      skSign(ENROLLED, message, { flags: 0x00 }),
      skSign(ENROLLED, message, { flags: 0x01 }),
      skSign(ENROLLED, message, { namespace: "git" }),
    ]) {
      fs.writeFileSync(recordPath(root, STORY), JSON.stringify(recordWith(signature)));
      expect(approvalRecordState(root, STORY, ANCHOR(), key)).toBe("signature_invalid");
    }
  });

  it("a batch success lists every record file and the CLI prints each one", async () => {
    const root = batchProject();
    const { res } = await approve(root, [STORY, STORY_2]);
    const real = fs.realpathSync(root);
    const expected = [STORY_2, STORY].map((id) => path.join(real, ".rks", "state", "guard-approvals", `${id}.json`));
    expect(res).toEqual({ ok: true, files: expected });
    expect("file" in res).toBe(false);
    const text = approvalRecordedText(res);
    for (const file of expected) expect(text).toContain(`guard: approval recorded in ${file}`);
    expect(approvalRecordedText({ ok: true, file: "/x/y.json" })).toBe("guard: approval recorded in /x/y.json");
    const bin = fs.readFileSync(BIN, "utf8");
    expect(bin).toContain("console.log(approvalRecordedText(res))");
    expect(bin).not.toContain("approval recorded in ${res.file}");
  });

  it("single-story and batch success results carry a record path and never print undefined", async () => {
    const single = (await approve(makeProject(), [STORY])).res;
    expect(single.ok).toBe(true);
    expect(typeof single.file).toBe("string");
    expect(single.file.length).toBeGreaterThan(0);
    expect(approvalRecordedText(single)).not.toContain("undefined");
    const batch = (await approve(batchProject(), [STORY, STORY_2])).res;
    expect(batch.ok).toBe(true);
    expect(Array.isArray(batch.files)).toBe(true);
    expect(batch.files).toHaveLength(2);
    for (const f of batch.files) {
      expect(typeof f).toBe("string");
      expect(f.length).toBeGreaterThan(0);
    }
    expect(approvalRecordedText(batch)).not.toContain("undefined");
  });
});

// backlog.feat.guard-approve-output-text-test-gaps: approvalRecordedText on edge inputs (pure formatter, no fixtures).
describe("approvalRecordedText output for edge inputs", () => {
  it("prints one line per file in the order given for several files", () => {
    expect(approvalRecordedText({ ok: true, files: ["/a.json", "/b.json", "/c.json"] })).toBe(
      "guard: approval recorded in /a.json\nguard: approval recorded in /b.json\nguard: approval recorded in /c.json",
    );
  });

  it("returns the empty string for an empty files array", () => {
    expect(approvalRecordedText({ ok: true, files: [] })).toBe("");
  });

  it("prints only the files entries when both file and files are present", () => {
    const text = approvalRecordedText({ ok: true, file: "/p.json", files: ["/q.json"] });
    expect(text).toBe("guard: approval recorded in /q.json");
    expect(text).not.toContain("/p.json");
  });
});

// backlog.feat.guard-change-refused-before-build (ship review): the approval record is written atomically,
// never through a symlink, and only inside the project root.
describe("routekit guard approve writes the approval record safely", () => {
  beforeEach(() => {
    stubStreamTTY({ stdin: true, stdout: true });
  });
  const approve = (root) =>
    handleGuardCommand(
      { sub: "approve", kv: { path: root }, args: ["guard", "approve", STORY] },
      { sign: (_keyFile, message) => skSign(ENROLLED, message), print: () => {} },
    );
  const outsideDir = () => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), "rks-guard-outside-"));
    dirs.push(d);
    return d;
  };

  it("writes the record with an enrolled key and leaves no temp file (positive control)", async () => {
    const root = makeProject();
    const res = await approve(root);
    expect(res.ok).toBe(true);
    const folder = path.join(root, ".rks", "state", "guard-approvals");
    expect(fs.readdirSync(folder)).toEqual([`${STORY}.json`]);
    const record = JSON.parse(fs.readFileSync(path.join(folder, `${STORY}.json`), "utf8"));
    expect(record.storyId).toBe(STORY);
    expect(typeof record.signature).toBe("string");
    expect(await guardChecks(root)).toEqual([]);
  });

  it("refuses when any folder on the way is a symlink, and writes nothing anywhere", async () => {
    const rows = [];
    for (const linked of [".rks", ".rks/state", ".rks/state/guard-approvals"]) {
      const root = makeProject();
      const outside = outsideDir();
      fs.mkdirSync(path.join(root, path.dirname(linked)), { recursive: true });
      fs.rmSync(path.join(root, linked), { recursive: true, force: true });
      fs.symlinkSync(outside, path.join(root, linked));
      const res = await approve(root);
      const outsideFiles = [];
      const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else outsideFiles.push(p); } };
      walk(outside);
      rows.push({ linked, ok: res.ok, reason: res.reason, outsideFiles });
    }
    expect(rows).toEqual([
      { linked: ".rks", ok: false, reason: "approval_write_failed", outsideFiles: [] },
      { linked: ".rks/state", ok: false, reason: "approval_write_failed", outsideFiles: [] },
      { linked: ".rks/state/guard-approvals", ok: false, reason: "approval_write_failed", outsideFiles: [] },
    ]);
  });

  it("refuses to replace a record path that is a symlink, and leaves its target untouched", async () => {
    const root = makeProject();
    const outside = outsideDir();
    const target = path.join(outside, "victim.json");
    fs.writeFileSync(target, "keep\n");
    const folder = path.join(root, ".rks", "state", "guard-approvals");
    fs.mkdirSync(folder, { recursive: true });
    fs.symlinkSync(target, path.join(folder, `${STORY}.json`));
    const res = await approve(root);
    expect(res.ok).toBe(false);
    expect(res.reason).toBe("approval_write_failed");
    expect(fs.readFileSync(target, "utf8")).toBe("keep\n");
    expect(fs.readdirSync(folder)).toEqual([`${STORY}.json`]);
  });
});

// backlog.fix.guard-approve-terminal-check-not-injectable: the terminal check reads process.stdin and
// process.stdout only. An isTTY passed in deps is ignored, so a caller of the exported function cannot
// pretend to be a terminal.
describe("routekit guard approve reads the terminal check from the process only", () => {
  // A regular file standing in for the security key file, so a key-file check can never be the refusal.
  function keyFixture(root) {
    const keyFile = path.join(root, "routekit_guard_fixture");
    fs.writeFileSync(keyFile, "not a real key\n");
    return keyFile;
  }

  // sign is a counting spy and print is captured. injected is merged into deps (only AC1 passes isTTY there).
  async function approveFromProcess(root, injected = {}) {
    let signed = 0;
    const printed = [];
    const res = await handleGuardCommand(
      { sub: "approve", kv: { path: root, key: keyFixture(root) }, args: ["guard", "approve", STORY] },
      {
        ...injected,
        sign: (_keyFile, message) => {
          signed += 1;
          return skSign(ENROLLED, message);
        },
        print: (s) => printed.push(String(s)),
      },
    );
    return { res, signed, printed: printed.join("\n") };
  }

  it("an injected isTTY true does not bypass the terminal check when the process streams are not both a TTY", async () => {
    // Unrolled, not looped: each stream state is asserted at the top level of the test body.
    const stdinOnlyRoot = makeProject();
    stubStreamTTY({ stdin: true, stdout: false });
    const stdinOnly = await approveFromProcess(stdinOnlyRoot, { isTTY: true });
    expect(stdinOnly.res).toMatchObject({ ok: false, reason: "not_a_terminal" });
    expect(stdinOnly.signed).toBe(0);
    expect(fs.existsSync(approvalsDir(stdinOnlyRoot))).toBe(false);

    const stdoutOnlyRoot = makeProject();
    stubStreamTTY({ stdin: false, stdout: true });
    const stdoutOnly = await approveFromProcess(stdoutOnlyRoot, { isTTY: true });
    expect(stdoutOnly.res).toMatchObject({ ok: false, reason: "not_a_terminal" });
    expect(stdoutOnly.signed).toBe(0);
    expect(fs.existsSync(approvalsDir(stdoutOnlyRoot))).toBe(false);

    const neitherRoot = makeProject();
    stubStreamTTY({ stdin: false, stdout: false });
    const neither = await approveFromProcess(neitherRoot, { isTTY: true });
    expect(neither.res).toMatchObject({ ok: false, reason: "not_a_terminal" });
    expect(neither.signed).toBe(0);
    expect(fs.existsSync(approvalsDir(neitherRoot))).toBe(false);
  });

  it("with both process streams a TTY the command proceeds and uses the injected sign and print", async () => {
    const root = makeProject();
    stubStreamTTY({ stdin: true, stdout: true });
    const { res, signed, printed } = await approveFromProcess(root);
    expect(res.ok).toBe(true);
    expect(signed).toBe(1);
    expect(printed).toContain(GUARD);
    expect(printed).toContain(`Enter your security key PIN and touch the key to approve ${STORY}.`);
    expect(res.file).toBe(path.join(fs.realpathSync(root), ".rks", "state", "guard-approvals", `${STORY}.json`));
    expect(fs.readdirSync(approvalsDir(root))).toEqual([`${STORY}.json`]);
    expect(await guardChecks(root)).toEqual([]);
  });

  it("the guard.js header comment no longer says every dependency may be injected", () => {
    const source = fs.readFileSync(path.join(REPO, "packages/cli/src/cli/guard.js"), "utf8");
    const firstImport = source.indexOf("\nimport ");
    expect(firstImport).toBeGreaterThan(0);
    const header = source.slice(0, firstImport);
    // Positive control: the slice is the header comment.
    expect(header).toContain("A convenience only.");
    expect(header).not.toContain("every dependency may be injected");
  });
});
