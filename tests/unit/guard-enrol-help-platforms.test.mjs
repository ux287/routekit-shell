import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import crypto from "node:crypto";

// Every node:fs call loadTrustAnchor makes is answered from these tables, so no test reads
// the real /etc/routekit or ~/.ssh, and nothing runs sudo, chown, mkdir or any process.
const fake = vi.hoisted(() => {
  const enoent = (p) => Object.assign(new Error(`ENOENT: no such file or directory, '${p}'`), { code: "ENOENT" });
  return { enoent, realpath: new Map(), lstat: new Map(), files: new Map(), lstatCalls: [] };
});

vi.mock("node:fs", () => {
  const answer = (table, p) => {
    const v = table.get(String(p));
    if (v === undefined) throw fake.enoent(p);
    if (v instanceof Error) throw v;
    return v;
  };
  const api = {
    realpathSync: (p) => answer(fake.realpath, p),
    lstatSync: (p) => {
      fake.lstatCalls.push(String(p));
      return answer(fake.lstat, p);
    },
    readFileSync: (p) => answer(fake.files, p),
  };
  return { default: api, ...api };
});

import {
  ENROL_HELP,
  GuardApprovalUnverifiable,
  TRUST_ANCHOR_PATH,
  assertAnchorSafe,
  loadTrustAnchor,
  parseTrustAnchor,
} from "../../packages/mcp-rks/src/shared/guard-approval-verify.mjs";

function sshStr(value) {
  const b = Buffer.isBuffer(value) ? value : Buffer.from(value, "latin1");
  const len = Buffer.alloc(4);
  len.writeUInt32BE(b.length);
  return Buffer.concat([len, b]);
}

// An sk-ssh-ed25519 public key blob made in software, as PROTOCOL.u2f lays it out.
function makeSkKeyBlob() {
  const { publicKey } = crypto.generateKeyPairSync("ed25519");
  const raw = Buffer.from(publicKey.export({ format: "jwk" }).x, "base64url");
  return Buffer.concat([sshStr("sk-ssh-ed25519@openssh.com"), sshStr(raw), sshStr("ssh:routekit-guard")]);
}

const anchorLine = (blob) =>
  `routekit-guard namespaces="routekit-guard-approval" sk-ssh-ed25519@openssh.com ${blob.toString("base64")} routekit guard key 1\n`;

const fileStat = ({ uid = 0, gid = 0, mode = 0o100644, link = false, file = !link } = {}) =>
  ({ uid, gid, mode, isFile: () => file, isSymbolicLink: () => link });
const dirStat = ({ uid = 0, gid = 0, mode = 0o040755 } = {}) =>
  ({ uid, gid, mode, isFile: () => false, isSymbolicLink: () => false });

const reasonOf = (fn) => {
  try {
    fn();
    return "trusted";
  } catch (err) {
    return err instanceof GuardApprovalUnverifiable ? err.reason : `other:${err?.message}`;
  }
};

const MAC_DIRS = ["/private/etc/routekit", "/private/etc", "/private", "/"];
const LINUX_DIRS = ["/etc/routekit", "/etc", "/"];

function resetFake() {
  fake.realpath.clear();
  fake.lstat.clear();
  fake.files.clear();
  fake.lstatCalls.length = 0;
}

// Enrols one key in the mocked anchor at <realDir>/guard-signers and returns its blob.
function enrol({ realDir, dirs, file = fileStat(), dirOverrides = {} }) {
  const blob = makeSkKeyBlob();
  const anchor = `${realDir}/guard-signers`;
  fake.realpath.set("/etc/routekit", realDir);
  fake.lstat.set(anchor, file);
  for (const d of dirs) fake.lstat.set(d, dirOverrides[d] ?? dirStat());
  fake.files.set(anchor, anchorLine(blob));
  return blob;
}

const b64 = (keys) => keys.map((k) => k.toString("base64"));

beforeEach(() => {
  resetFake();
  vi.spyOn(process, "geteuid").mockReturnValue(1000);
});

afterEach(() => {
  vi.restoreAllMocks();
});

// The recipe's parts, as ENROL_HELP holds them at run time (AC1, AC2, AC9).
const FOLDER_STEPS = [
  "umask 022 && mkdir -p -m 0755 /etc/routekit && ",
  'test ! -L /etc/routekit && test -n "$(find /etc/routekit -prune -type d -user 0 ! -perm -020 ! -perm -002)" && ',
  "chown 0:0 /etc/routekit && chmod 0755 /etc/routekit && ",
];
// The root shell's first step (AC10): read the piped line and require exactly one line of the
// ANCHOR_LINE shape before anything is created or written. WRITE is the only append (AC2, AC10).
const LINE_CHECK = String.raw`export LC_ALL=C && line=$(cat) && test "$(printf "%s\n" "$line" | grep -c "")" = 1 && printf "%s\n" "$line" | grep -Eqx "routekit-guard namespaces=\"routekit-guard-approval\" sk-ssh-ed25519@openssh[.]com [ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/]+={0,2}( [ ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789@._+-]*)?" && `;
const WRITE = String.raw`printf "%s\n" "$line" >> /etc/routekit/guard-signers && `;
const FILE_STEPS = [
  "umask 022 && ",
  '{ { test ! -e /etc/routekit/guard-signers && test ! -L /etc/routekit/guard-signers; } || test -n "$(find /etc/routekit/guard-signers -prune -type f -user 0 -links 1 ! -perm -020 ! -perm -002)"; } && ',
  WRITE,
  "chown 0:0 /etc/routekit/guard-signers && chmod 0644 /etc/routekit/guard-signers",
];
const STOP =
  '|| { echo "enrolment stopped: a step failed, or /etc/routekit or its guard-signers is not root-owned and closed to group and other writes" >&2; exit 1; }\'';
// Offset of each part in ENROL_HELP; -1 when a part is absent.
const offsets = (parts) => parts.map((p) => ENROL_HELP.indexOf(p));
const ascendingCopy = (xs) => [...xs].sort((a, b) => a - b);

describe("ENROL_HELP recipe", () => {
  it("creates the folder under umask 022 and refuses an unsafe folder before any chown or chmod", () => {
    const forbidden = ["root:root", "-g root", "-o root", "install -d", "sudo mkdir"];
    expect(forbidden.filter((s) => ENROL_HELP.includes(s))).toEqual([]);
    expect(ENROL_HELP).toContain(TRUST_ANCHOR_PATH);
    const at = offsets(FOLDER_STEPS);
    expect(at.filter((i) => i < 0)).toEqual([]);
    expect(ascendingCopy(at)).toEqual(at);
    expect(ENROL_HELP.indexOf("chown")).toBeGreaterThan(at[1]);
    expect(ENROL_HELP.indexOf("chmod")).toBeGreaterThan(at[1]);
  });

  it("reads only the public key in the user shell and writes guard-signers only after the absent-or-root-only check", () => {
    expect(ENROL_HELP).not.toMatch(/pin/i);
    expect(ENROL_HELP).not.toMatch(/passphrase/i);
    expect(ENROL_HELP).not.toMatch(/private key/i);
    expect(ENROL_HELP).not.toMatch(/\btee\b/);
    expect(ENROL_HELP.match(/~\/\.ssh\/[^\s"')]+/g)).toEqual(["~/.ssh/routekit_guard_1.pub"]);
    expect(ENROL_HELP.split("sudo").length - 1).toBe(1);
    const keyPipe = String.raw`printf 'routekit-guard namespaces="routekit-guard-approval" %s\n' "$(cat ~/.ssh/routekit_guard_1.pub)" | sudo sh -c '`;
    expect(ENROL_HELP).toContain(keyPipe);
    const at = offsets(FILE_STEPS);
    expect(at.filter((i) => i < 0)).toEqual([]);
    expect(ascendingCopy(at)).toEqual(at);
  });
});

describe("ENROL_HELP stops on a failed step", () => {
  it("joins every root-shell step with && and ends with the stop message and exit 1", () => {
    const open = "| sudo sh -c '";
    const start = ENROL_HELP.indexOf(open);
    expect(start).toBeGreaterThan(-1);
    expect(ENROL_HELP.endsWith(STOP)).toBe(true);
    // The single-quoted argument of sh -c: no quote inside it, so the final ' closes it.
    const script = ENROL_HELP.slice(start + open.length, -1);
    expect(script).not.toContain("'");
    expect(script).not.toContain("\n");
    // Every "; " closes a { ...; } group or the stop handler; none separates two recipe steps.
    // Splitting on "; " cuts the stop handler's ">&2; exit 1; }" into a piece that is exactly
    // "exit 1" followed by a final piece that is exactly "}".
    const afterSemis = script.split("; ").slice(1);
    expect(afterSemis).toHaveLength(4);
    expect(afterSemis.filter((rest) => !rest.startsWith("}") && rest !== "exit 1")).toEqual([]);
    expect(afterSemis.slice(-2)).toEqual(["exit 1", "}"]);
    expect(script).toContain("chmod 0644 /etc/routekit/guard-signers || { echo");
  });
});

describe("ENROL_HELP checks the key line first", () => {
  it("refuses a missing, multi-line or malformed key line before creating or writing anything", () => {
    const open = "| sudo sh -c '";
    const start = ENROL_HELP.indexOf(open);
    expect(start).toBeGreaterThan(-1);
    const script = ENROL_HELP.slice(start + open.length, -1);
    // 1. The root shell script starts with the whole line check.
    expect(script.startsWith(LINE_CHECK)).toBe(true);
    // 2. The check ends before the folder is created.
    expect(script.indexOf("umask 022 && mkdir -p -m 0755 /etc/routekit")).toBeGreaterThanOrEqual(LINE_CHECK.length);
    // 3. The only write is the printf of the checked line; cat >> is gone.
    expect(ENROL_HELP).not.toContain("cat >>");
    expect(ENROL_HELP.split(">>").length - 1).toBe(1);
    expect(ENROL_HELP).toContain(WRITE);
    // 4. Locale-independent: the root shell pins the C locale first, and the grep -Eqx pattern has no
    //    POSIX class and no range. Each bracket lists its characters one by one; a - placed last,
    //    right before ], is a literal hyphen, not a range.
    expect(script.startsWith("export LC_ALL=C && ")).toBe(true);
    const head = 'grep -Eqx "';
    const from = script.indexOf(head) + head.length;
    const ere = script.slice(from, script.indexOf('" && umask 022', from));
    expect(ere).not.toContain("[:");
    const brackets = [...ere.matchAll(/\[([^\]]*)\]/g)].map((m) => m[1]);
    const upper = String.fromCharCode(...Array.from({ length: 26 }, (_, i) => 65 + i));
    const alnum = `${upper}${upper.toLowerCase()}0123456789`;
    expect(brackets).toEqual([".", `${alnum}+/`, ` ${alnum}@._+-`]);
    expect(brackets.filter((body) => body.replace(/-$/, "").includes("-"))).toEqual([]);
    // 5. No looser than ANCHOR_LINE: the grep -Eqx pattern, read back as a whole-line JS RegExp,
    //    accepts no sample line that parseTrustAnchor refuses.
    const shellLine = new RegExp(`^(?:${ere.replaceAll('\\"', '"')})$`);
    const key = makeSkKeyBlob().toString("base64");
    const prefix = 'routekit-guard namespaces="routekit-guard-approval" ';
    const samples = {
      withComment: `${prefix}sk-ssh-ed25519@openssh.com ${key} routekit guard key 1`,
      noComment: `${prefix}sk-ssh-ed25519@openssh.com ${key}`,
      keyless: prefix,
      otherKeyType: `${prefix}ssh-ed25519 ${key}`,
      otherNamespace: `routekit-guard namespaces="other" sk-ssh-ed25519@openssh.com ${key}`,
      extraPadding: `${prefix}sk-ssh-ed25519@openssh.com ${key}=`,
      tabComment: `${prefix}sk-ssh-ed25519@openssh.com ${key} a\tb`,
      parenComment: `${prefix}sk-ssh-ed25519@openssh.com ${key} a(b`,
      sshKeygenDefaultComment: `${prefix}sk-ssh-ed25519@openssh.com ${key} user@host-name.example`,
    };
    const anchorAccepts = (line) => reasonOf(() => parseTrustAnchor(`${line}\n`)) === "trusted";
    const outcomes = Object.fromEntries(
      Object.entries(samples).map(([name, line]) => [name, [shellLine.test(line), anchorAccepts(line)]]),
    );
    expect(outcomes).toEqual({
      withComment: [true, true],
      noComment: [true, true],
      keyless: [false, false],
      otherKeyType: [false, false],
      otherNamespace: [false, false],
      extraPadding: [false, false],
      tabComment: [false, true],
      parenComment: [false, true],
      sshKeygenDefaultComment: [true, true],
    });
    expect(Object.values(outcomes).filter(([shell, anchor]) => shell && !anchor)).toEqual([]);
  });
});

describe("assertAnchorSafe outcomes", () => {
  it("keeps every existing safe and unsafe outcome", () => {
    const safe = { fileStat: fileStat(), dirStats: [dirStat(), dirStat()], euid: 1000 };
    const cases = {
      safe,
      euidUndefined: { ...safe, euid: undefined },
      euidRoot: { ...safe, euid: 0 },
      symlinkFile: { ...safe, fileStat: fileStat({ link: true, mode: 0o120755 }) },
      notRegularFile: { ...safe, fileStat: fileStat({ file: false }) },
      noFileStat: { ...safe, fileStat: undefined },
      emptyDirStats: { ...safe, dirStats: [] },
      noDirStats: { ...safe, dirStats: undefined },
      nonRootFile: { ...safe, fileStat: fileStat({ uid: 1000 }) },
      nonRootFolder: { ...safe, dirStats: [dirStat(), dirStat({ uid: 1000 })] },
      groupWritableFile: { ...safe, fileStat: fileStat({ mode: 0o100664 }) },
      otherWritableFile: { ...safe, fileStat: fileStat({ mode: 0o100646 }) },
      groupWritableFolder: { ...safe, dirStats: [dirStat({ mode: 0o040775 }), dirStat()] },
      otherWritableFolder: { ...safe, dirStats: [dirStat(), dirStat({ mode: 0o041777 })] },
    };
    const outcomes = Object.fromEntries(Object.entries(cases).map(([name, input]) => [name, reasonOf(() => assertAnchorSafe(input))]));
    expect(outcomes).toEqual({
      safe: "trusted",
      euidUndefined: "anchor_unsafe",
      euidRoot: "anchor_unsafe",
      symlinkFile: "anchor_unsafe",
      notRegularFile: "anchor_unsafe",
      noFileStat: "anchor_unsafe",
      emptyDirStats: "anchor_unsafe",
      noDirStats: "anchor_unsafe",
      nonRootFile: "anchor_unsafe",
      nonRootFolder: "anchor_unsafe",
      groupWritableFile: "anchor_unsafe",
      otherWritableFile: "anchor_unsafe",
      groupWritableFolder: "anchor_unsafe",
      otherWritableFolder: "anchor_unsafe",
    });
  });
});

describe("loadTrustAnchor on a macOS-shaped chain", () => {
  it("admits a uid-0 anchor under /private/etc/routekit and lstat-s exactly the four resolved folders", () => {
    // gid 20 on the anchor folder: the group is not checked, only uid 0 and no group/other write.
    const blob = enrol({ realDir: "/private/etc/routekit", dirs: MAC_DIRS, dirOverrides: { "/private/etc/routekit": dirStat({ gid: 20 }) } });
    expect(b64(loadTrustAnchor())).toEqual([blob.toString("base64")]);
    expect(fake.lstatCalls).toEqual(["/private/etc/routekit/guard-signers", ...MAC_DIRS]);
  });

  it("refuses a non-root /private, a group-writable /private/etc and a symlinked anchor file", () => {
    const variants = {
      control: {},
      nonRootPrivate: { dirOverrides: { "/private": dirStat({ uid: 501 }) } },
      groupWritablePrivateEtc: { dirOverrides: { "/private/etc": dirStat({ mode: 0o040775 }) } },
      symlinkedFile: { file: fileStat({ link: true, mode: 0o120755 }) },
    };
    const outcomes = Object.fromEntries(
      Object.entries(variants).map(([name, over]) => {
        resetFake();
        enrol({ realDir: "/private/etc/routekit", dirs: MAC_DIRS, ...over });
        return [name, reasonOf(() => loadTrustAnchor())];
      }),
    );
    expect(outcomes).toEqual({
      control: "trusted",
      nonRootPrivate: "anchor_unsafe",
      groupWritablePrivateEtc: "anchor_unsafe",
      symlinkedFile: "anchor_unsafe",
    });
  });
});

describe("loadTrustAnchor on a Linux-shaped chain", () => {
  it("admits a uid-0 anchor under /etc/routekit", () => {
    const blob = enrol({ realDir: "/etc/routekit", dirs: LINUX_DIRS });
    expect(b64(loadTrustAnchor())).toEqual([blob.toString("base64")]);
  });
});

describe("loadTrustAnchor with no anchor folder", () => {
  it("reports no_key_enrolled with ENROL_HELP as the message", () => {
    fake.realpath.set("/etc/routekit", fake.enoent("/etc/routekit"));
    let caught;
    try {
      loadTrustAnchor();
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(GuardApprovalUnverifiable);
    expect(caught.reason).toBe("no_key_enrolled");
    expect(caught.message).toBe(ENROL_HELP);
    expect(caught.message).toContain(FOLDER_STEPS[2]);
    expect(fake.lstatCalls).toEqual([]);
  });
});

describe("Windows stays tabled", () => {
  it("assertAnchorSafe still refuses a non-numeric euid and ENROL_HELP adds no Windows recipe", () => {
    const safe = { fileStat: fileStat(), dirStats: [dirStat()], euid: 1000 };
    const outcomes = [safe, { ...safe, euid: "1000" }, { ...safe, euid: undefined }, { ...safe, euid: null }].map((input) =>
      reasonOf(() => assertAnchorSafe(input)),
    );
    expect(outcomes).toEqual(["trusted", "anchor_unsafe", "anchor_unsafe", "anchor_unsafe"]);
    expect(ENROL_HELP).not.toMatch(/icacls|powershell|ProgramData/i);
  });
});
