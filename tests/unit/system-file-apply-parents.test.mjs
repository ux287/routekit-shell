import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";

// backlog.feat.system-file-signed-apply-rail, QA for the aborted build of 2026-12-29: routekit system-file apply
// and parent directories, the exclusive temp-file open and the read-back. Split out of
// tests/unit/system-file-apply-cli.test.mjs (same mocks). guard-approval-verify.mjs, checkGuardClearance and
// findIncompleteRuns are replaced in-process with vi.mock, so no case reads the real trust anchor; every fixture is
// a temporary directory holding .rks/project.json. The mocked verifier accepts exactly "SIGNED:" + message
// against the KEYS list the mocked loader returns. No case spawns a process.
const m = vi.hoisted(() => ({ clearance: null, incomplete: [], keys: null }));
vi.mock("../../packages/mcp-rks/src/shared/guard-approval-verify.mjs", async (importOriginal) => ({
  ...(await importOriginal()),
  loadTrustAnchorKeys: vi.fn(() => m.keys),
  loadTrustAnchor: vi.fn(() => { throw new Error("loadTrustAnchor must not be called"); }),
  parseTrustAnchor: vi.fn(() => { throw new Error("parseTrustAnchor must not be called"); }),
  verifyApprovalSignature: vi.fn(({ message, armored, anchorKeys, namespace }) =>
    namespace === "routekit-system-file" && anchorKeys === m.keys && armored === `SIGNED:${message}`),
}));
vi.mock("../../packages/mcp-rks/src/shared/guard-review-store.mjs", async (importOriginal) => ({
  ...(await importOriginal()),
  checkGuardClearance: vi.fn(() => m.clearance),
}));
vi.mock("../../packages/mcp-rks/src/workflow/exec-state.mjs", async (importOriginal) => ({
  ...(await importOriginal()),
  findIncompleteRuns: vi.fn(() => m.incomplete),
}));
vi.mock("../../packages/mcp-rks/src/dendron.mjs", async (importOriginal) => ({
  ...(await importOriginal()),
  resolveNotesDir: vi.fn((root) => path.join(root, "notes")),
}));

const { proposeSystemFile, APPROVALS_DIR, PROPOSALS_DIR, recordName } = await import("../../packages/mcp-rks/src/shared/system-file-proposals.mjs");
const { runSystemFileApply, parentRefusal, parentRefusalMessage } = await import("../../packages/cli/src/cli/system-file.js");

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");
const STORY = "backlog.feat.sfa-parents-fixture";
const temps = [];

function capture() {
  const events = [];
  return { events, out: { write: (t) => { events.push(["out", String(t)]); return true; } }, text: () => events.filter((e) => e[0] === "out").map((e) => e[1]).join("") };
}

function signer(events) {
  return vi.fn(async ({ message }) => {
    events.push(["sign", message]);
    return `SIGNED:${message}`;
  });
}

function tempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

function fixture({ targets = ["CLAUDE.md"] } = {}) {
  const root = tempDir("sfa-parents-");
  fs.mkdirSync(path.join(root, ".rks"), { recursive: true });
  fs.writeFileSync(path.join(root, ".rks", "project.json"), "{}\n");
  fs.mkdirSync(path.join(root, "notes"), { recursive: true });
  const list = targets.map((t) => `  - path: "${t}"\n    op: "edit"`).join("\n");
  fs.writeFileSync(path.join(root, "notes", `${STORY}.md`), `---\nid: "${STORY}"\nphase: "arch-approved"\narch_verdict: "approved"\ntargetFiles:\n${list}\n---\n\nbody\n`);
  fs.writeFileSync(path.join(root, "CLAUDE.md"), "# rules\n");
  return root;
}

function propose(root, content, rel = "CLAUDE.md") {
  const res = proposeSystemFile({ projectRoot: root, storyId: STORY, filePath: rel, content });
  expect(res.ok, JSON.stringify(res)).toBe(true);
  return res.proposal;
}

const sha = (s) => crypto.createHash("sha256").update(s).digest("hex");

// A proposal record written by hand, for a target whose parent the fixture has already made unusual.
function handProposal(root, rel, content, before = "absent") {
  const dir = path.join(root, PROPOSALS_DIR, STORY);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, recordName(rel)), JSON.stringify({ storyId: STORY, path: rel, before, after: sha(content), content }));
}

const args = ["system-file", "apply", STORY];
const approvalsExist = (root) => fs.existsSync(path.join(root, APPROVALS_DIR, STORY));
const routekitApproved = (files = ["CLAUDE.md"]) => ({ clear: true, reason: "user_approved", files, projectKind: "routekit" });

beforeEach(() => {
  m.clearance = routekitApproved();
  m.incomplete = [];
  m.keys = Object.freeze(["fixture-key"]);
  vi.clearAllMocks();
});
afterEach(() => {
  for (const p of temps.splice(0)) fs.rmSync(p, { recursive: true, force: true });
});

describe("routekit system-file apply", () => {
  it("refuses a target whose parent directory is a symbolic link or not a directory before any diff or signer", async () => {
    const outside = tempDir("sfa-outside-");
    const cases = [
      { name: "symlink_parent", make: (root) => fs.symlinkSync(outside, path.join(root, ".claude"), "dir"), kept: (st) => st.isSymbolicLink() },
      { name: "parent_not_directory", make: (root) => fs.writeFileSync(path.join(root, ".claude"), "not a directory\n"), kept: (st) => st.isFile() },
    ];
    const results = [];
    for (const kase of cases) {
      const root = fixture({ targets: ["CLAUDE.md", ".claude/settings.json"] });
      kase.make(root);
      handProposal(root, ".claude/settings.json", "{}\n");
      m.clearance = routekitApproved([".claude/settings.json"]);
      const c = capture();
      const sign = signer(c.events);
      const { exitCode } = await runSystemFileApply({ args, cwd: root, sign, out: c.out });
      results.push({
        name: kase.name,
        exitCode,
        reason: c.text().includes(`.claude/settings.json refused (${kase.name})`),
        editor: c.text().includes("own editor"),
        diff: c.text().includes("+++ b/"),
        signed: sign.mock.calls.length,
        kept: kase.kept(fs.lstatSync(path.join(root, ".claude"))),
        approvals: approvalsExist(root),
      });
    }
    expect(results).toEqual(cases.map((k) => ({ name: k.name, exitCode: 1, reason: true, editor: true, diff: false, signed: 0, kept: true, approvals: false })));
    expect(fs.readdirSync(outside)).toEqual([]);
  });

  it("parentRefusal names a linked, non-directory, unreadable or outside parent and passes real or missing parents", () => {
    const root = fixture();
    const outside = tempDir("sfa-outside-");
    fs.mkdirSync(path.join(root, "real", "dir"), { recursive: true });
    fs.symlinkSync(outside, path.join(root, "linked"), "dir");
    fs.writeFileSync(path.join(root, "afile"), "x\n");
    // A component longer than NAME_MAX makes lstat fail with ENAMETOOLONG, an error other than ENOENT,
    // whatever user runs the test.
    const long = "a".repeat(300);
    const reasonOf = (rel) => {
      const r = parentRefusal(root, rel);
      return r === null ? null : r.reason;
    };
    expect({
      real: reasonOf("real/dir/CLAUDE.md"),
      missing: reasonOf("missing/deeper/CLAUDE.md"),
      top: reasonOf("CLAUDE.md"),
      linked: reasonOf("linked/CLAUDE.md"),
      notDir: reasonOf("afile/CLAUDE.md"),
      unreadable: reasonOf(`${long}/CLAUDE.md`),
      dots: reasonOf("../elsewhere/CLAUDE.md"),
      absolute: reasonOf(path.join(outside, "CLAUDE.md")),
    }).toEqual({
      real: null,
      missing: null,
      top: null,
      linked: "symlink_parent",
      notDir: "parent_not_directory",
      unreadable: "parent_unreadable",
      dots: "parent_outside_root",
      absolute: "parent_outside_root",
    });
    const words = ["symlink_parent", "parent_not_directory", "parent_unreadable", "parent_outside_root"].map((reason) =>
      parentRefusalMessage("x/CLAUDE.md", { reason, component: "x" }).includes(`x/CLAUDE.md refused (${reason})`)
    );
    expect(words).toEqual([true, true, true, true]);
    expect(fs.readdirSync(outside)).toEqual([]);
  });

  it("refuses a parent swapped for a symbolic link during signing and writes nothing through it", async () => {
    const outside = tempDir("sfa-outside-");
    const root = fixture({ targets: ["CLAUDE.md", ".claude/settings.json"] });
    fs.mkdirSync(path.join(root, ".claude"));
    handProposal(root, ".claude/settings.json", "{}\n");
    m.clearance = routekitApproved([".claude/settings.json"]);
    const c = capture();
    // The signer runs after every check and before the write: it swaps the parent, then signs validly.
    const sign = vi.fn(async ({ message }) => {
      fs.rmSync(path.join(root, ".claude"), { recursive: true, force: true });
      fs.symlinkSync(outside, path.join(root, ".claude"), "dir");
      return `SIGNED:${message}`;
    });
    const { exitCode } = await runSystemFileApply({ args, cwd: root, sign, out: c.out });
    expect({
      exitCode,
      signed: sign.mock.calls.length,
      reason: c.text().includes(".claude/settings.json refused (symlink_parent)"),
      stillLink: fs.lstatSync(path.join(root, ".claude")).isSymbolicLink(),
      throughLink: fs.readdirSync(outside),
      approvals: approvalsExist(root),
    }).toEqual({ exitCode: 1, signed: 1, reason: true, stillLink: true, throughLink: [], approvals: false });
  });

  it("creates missing parents one level at a time and never creates directories recursively in the write loop", async () => {
    const rel = "docs/nested/CLAUDE.md";
    const root = fixture({ targets: ["CLAUDE.md", rel] });
    m.clearance = routekitApproved([rel]);
    propose(root, "# nested rules\n", rel);
    const docs = path.join(root, "docs");
    const mkdirSpy = vi.spyOn(fs, "mkdirSync");
    const c = capture();
    let exitCode;
    let underDocs = [];
    try {
      ({ exitCode } = await runSystemFileApply({ args, cwd: root, sign: signer(c.events), out: c.out }));
      underDocs = mkdirSpy.mock.calls
        .filter((call) => String(call[0]).startsWith(docs))
        .map((call) => ({ dir: path.relative(root, String(call[0])), recursive: Boolean(call[1] && call[1].recursive) }));
    } finally {
      mkdirSpy.mockRestore();
    }
    expect(exitCode).toBe(0);
    expect(underDocs).toEqual([
      { dir: "docs", recursive: false },
      { dir: path.join("docs", "nested"), recursive: false },
    ]);
    expect(fs.readFileSync(path.join(root, rel), "utf8")).toBe("# nested rules\n");
    expect(approvalsExist(root)).toBe(true);
    const src = fs.readFileSync(path.join(REPO_ROOT, "packages/cli/src/cli/system-file.js"), "utf8");
    const start = src.indexOf("export async function runSystemFileApply(");
    expect(start).toBeGreaterThan(0);
    expect(src.slice(start)).not.toMatch(/recursive\s*:\s*true/);
  });

  it("removes nothing when the exclusive temp-file open fails because the temp path is already taken", async () => {
    const FIXED = 1_700_000_000_000;
    const outside = tempDir("sfa-outside-");
    const decoy = path.join(outside, "decoy.md");
    fs.writeFileSync(decoy, "# decoy\n");
    const kinds = [
      { name: "file", make: (p) => fs.writeFileSync(p, "# someone else's file\n"), kept: (p) => fs.readFileSync(p, "utf8") === "# someone else's file\n" },
      { name: "link", make: (p) => fs.symlinkSync(decoy, p), kept: (p) => fs.lstatSync(p).isSymbolicLink() && fs.readlinkSync(p) === decoy },
    ];
    const results = [];
    for (const kind of kinds) {
      const root = fixture();
      propose(root, "# signed rules\n");
      // Date.now is fixed, and process.pid is the real pid the code also reads, so the temp path is known.
      const tmp = `${path.join(root, "CLAUDE.md")}.${process.pid}.${FIXED}.tmp`;
      kind.make(tmp);
      const nowSpy = vi.spyOn(Date, "now").mockReturnValue(FIXED);
      const c = capture();
      let exitCode;
      try {
        ({ exitCode } = await runSystemFileApply({ args, cwd: root, sign: signer(c.events), out: c.out }));
      } finally {
        nowSpy.mockRestore();
      }
      results.push({
        name: kind.name,
        exitCode,
        kept: kind.kept(tmp),
        target: fs.readFileSync(path.join(root, "CLAUDE.md"), "utf8"),
        approvals: approvalsExist(root),
      });
    }
    expect(results).toEqual(kinds.map((k) => ({ name: k.name, exitCode: 1, kept: true, target: "# rules\n", approvals: false })));
    expect(fs.readFileSync(decoy, "utf8")).toBe("# decoy\n");
  });

  it("a read-back that does not hold the signed bytes records no approval and reports written_unrecorded", async () => {
    const realRename = fs.renameSync;
    const tampers = [
      { name: "changed", after: (p) => fs.writeFileSync(p, "# tampered\n") },
      { name: "unreadable", after: (p) => { fs.rmSync(p, { force: true }); fs.mkdirSync(p); } },
    ];
    const results = [];
    for (const t of tampers) {
      const root = fixture();
      propose(root, "# signed rules\n");
      // The spy renames for real, then changes what the target holds before apply reads it back.
      const renameSpy = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
        realRename(from, to);
        t.after(to);
      });
      const c = capture();
      let exitCode;
      try {
        ({ exitCode } = await runSystemFileApply({ args, cwd: root, sign: signer(c.events), out: c.out }));
      } finally {
        renameSpy.mockRestore();
      }
      const text = c.text();
      results.push({
        name: t.name,
        exitCode,
        reason: text.includes("written_unrecorded"),
        notApproved: text.includes("not approved"),
        editor: text.includes("own editor"),
        applied: text.includes("Applied CLAUDE.md."),
        approvals: approvalsExist(root),
      });
    }
    expect(results).toEqual(tampers.map((t) => ({ name: t.name, exitCode: 1, reason: true, notApproved: true, editor: true, applied: false, approvals: false })));
  });
});
