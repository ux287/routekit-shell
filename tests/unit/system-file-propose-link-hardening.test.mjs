import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";

// backlog.fix.system-file-rail-link-and-temp-hardening: rks_system_file_propose never reads or records through a
// link, and the proposal store writes through an exclusively created temp. checkGuardClearance and
// storyChangedSinceArch are replaced in-process; the notes directory of every fixture is <root>/notes.
const m = vi.hoisted(() => ({ clearance: null, arch: null }));
vi.mock("../../packages/mcp-rks/src/shared/guard-review-store.mjs", async (importOriginal) => ({
  ...(await importOriginal()),
  checkGuardClearance: vi.fn(() => m.clearance),
}));
vi.mock("../../packages/mcp-rks/src/workflow/arch-verdict.mjs", async (importOriginal) => ({
  ...(await importOriginal()),
  storyChangedSinceArch: vi.fn(() => m.arch),
}));
vi.mock("../../packages/mcp-rks/src/dendron.mjs", async (importOriginal) => ({
  ...(await importOriginal()),
  resolveNotesDir: vi.fn((root) => path.join(root, "notes")),
}));

const { PROPOSALS_DIR, proposeSystemFile, listProposals, readCurrentBytes, linkRefusal, recordName } = await import(
  "../../packages/mcp-rks/src/shared/system-file-proposals.mjs"
);

const STORY = "backlog.feat.sfp-link-fixture";
const temps = [];

function tempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

function fixture({ targets = ["CLAUDE.md"], claude = "# rules\n" } = {}) {
  const root = tempDir("sfp-link-");
  fs.mkdirSync(path.join(root, ".rks"), { recursive: true });
  fs.writeFileSync(path.join(root, ".rks", "project.json"), "{}\n");
  fs.mkdirSync(path.join(root, "notes"), { recursive: true });
  const list = targets.map((t) => `  - path: "${t}"\n    op: "edit"`).join("\n");
  fs.writeFileSync(path.join(root, "notes", `${STORY}.md`), `---\nid: "${STORY}"\nphase: "arch-approved"\narch_verdict: "approved"\ntargetFiles:\n${list}\n---\n\nbody\n`);
  if (claude !== null) fs.writeFileSync(path.join(root, "CLAUDE.md"), claude);
  return root;
}

const proposalDir = (root) => path.join(root, PROPOSALS_DIR, STORY);
const hasProposals = (root) => fs.existsSync(proposalDir(root)) && fs.readdirSync(proposalDir(root)).some((n) => n.endsWith(".json"));
const tmpNames = (root) => (fs.existsSync(proposalDir(root)) ? fs.readdirSync(proposalDir(root)).filter((n) => n.endsWith(".tmp")) : []);
const routekitApproved = (files) => ({ clear: true, reason: "user_approved", files, projectKind: "routekit" });

beforeEach(() => {
  m.clearance = routekitApproved(["CLAUDE.md"]);
  m.arch = { changed: false, gated: true, failedClosed: false };
});
afterEach(() => {
  for (const p of temps.splice(0)) fs.rmSync(p, { recursive: true, force: true });
});

describe("rks_system_file_propose never reads or records through a link", () => {
  it("refuses a symlink, a dangling symlink or a directory target with its reason, names the user's own editor and records nothing", () => {
    const outside = tempDir("sfp-outside-");
    const decoy = path.join(outside, "decoy.md");
    fs.writeFileSync(decoy, "# decoy\n");
    const cases = [
      { name: "symlink", reason: "symlink_target", make: (p) => fs.symlinkSync(decoy, p) },
      { name: "dangling", reason: "symlink_target", make: (p) => fs.symlinkSync(path.join(outside, "missing.md"), p) },
      { name: "directory", reason: "not_regular_file", make: (p) => fs.mkdirSync(p) },
    ];
    const results = cases.map((kase) => {
      const root = fixture({ claude: null });
      kase.make(path.join(root, "CLAUDE.md"));
      const res = proposeSystemFile({ projectRoot: root, storyId: STORY, filePath: "CLAUDE.md", content: "# new rules\n" });
      return { name: kase.name, ok: res.ok, reason: res.reason, editor: String(res.message).includes("own editor"), recorded: hasProposals(root) };
    });
    expect(results).toEqual(cases.map((k) => ({ name: k.name, ok: false, reason: k.reason, editor: true, recorded: false })));
    expect(fs.readFileSync(decoy, "utf8")).toBe("# decoy\n");
    expect(fs.existsSync(path.join(outside, "missing.md"))).toBe(false);
  });

  it("refuses a target under a linked or non-directory parent before reading it", () => {
    const outside = tempDir("sfp-outside-");
    fs.writeFileSync(path.join(outside, "settings.json"), "{}\n");
    const rel = ".claude/settings.json";
    const cases = [
      { name: "symlink_parent", make: (root) => fs.symlinkSync(outside, path.join(root, ".claude"), "dir") },
      { name: "parent_not_directory", make: (root) => fs.writeFileSync(path.join(root, ".claude"), "not a directory\n") },
    ];
    const results = cases.map((kase) => {
      const root = fixture({ targets: ["CLAUDE.md", rel] });
      kase.make(root);
      m.clearance = routekitApproved([rel]);
      const res = proposeSystemFile({ projectRoot: root, storyId: STORY, filePath: rel, content: "{ }\n" });
      return { name: kase.name, ok: res.ok, reason: res.reason, recorded: hasProposals(root) };
    });
    expect(results).toEqual(cases.map((k) => ({ name: k.name, ok: false, reason: k.name, recorded: false })));
    expect(fs.readdirSync(outside)).toEqual(["settings.json"]);
    expect(fs.readFileSync(path.join(outside, "settings.json"), "utf8")).toBe("{}\n");
  });

  it("in a child refuses a linked CLAUDE.md with symlink_target before the managed-block comparison reads it", () => {
    const outside = tempDir("sfp-outside-");
    const decoy = path.join(outside, "decoy.md");
    fs.writeFileSync(decoy, "# decoy\n");
    const root = fixture({ claude: null });
    fs.symlinkSync(decoy, path.join(root, "CLAUDE.md"));
    m.clearance = { clear: true, reason: "no_guard_files", files: [], projectKind: "child" };
    const res = proposeSystemFile({ projectRoot: root, storyId: STORY, filePath: "CLAUDE.md", content: "# decoy, edited\n" });
    expect({ ok: res.ok, reason: res.reason, recorded: hasProposals(root) }).toEqual({ ok: false, reason: "symlink_target", recorded: false });
    expect(fs.readFileSync(decoy, "utf8")).toBe("# decoy\n");
  });

  it("readCurrentBytes never reads through a final link and linkRefusal names each kind by lstat alone", () => {
    const root = tempDir("sfp-read-");
    const outside = tempDir("sfp-outside-");
    const decoy = path.join(outside, "decoy.md");
    fs.writeFileSync(decoy, "# decoy\n");
    fs.writeFileSync(path.join(root, "real.md"), "real\n");
    fs.symlinkSync(decoy, path.join(root, "link.md"));
    fs.symlinkSync(path.join(outside, "missing.md"), path.join(root, "dangling.md"));
    fs.mkdirSync(path.join(root, "dir.md"));
    fs.symlinkSync(outside, path.join(root, "linked"), "dir");
    expect(readCurrentBytes(root, "real.md").toString("utf8")).toBe("real\n");
    expect(readCurrentBytes(root, "missing.md")).toBe(null);
    expect(() => readCurrentBytes(root, "link.md")).toThrow();
    expect(() => readCurrentBytes(root, "dangling.md")).toThrow();
    const reasonOf = (rel) => {
      const r = linkRefusal(root, rel);
      return r === null ? null : r.reason;
    };
    expect({
      real: reasonOf("real.md"),
      missing: reasonOf("missing.md"),
      missingParent: reasonOf("missing/deeper/x.md"),
      link: reasonOf("link.md"),
      dangling: reasonOf("dangling.md"),
      dir: reasonOf("dir.md"),
      linkedParent: reasonOf("linked/decoy.md"),
      fileParent: reasonOf("real.md/x.md"),
    }).toEqual({
      real: null,
      missing: null,
      missingParent: null,
      link: "symlink_target",
      dangling: "symlink_target",
      dir: "not_regular_file",
      linkedParent: "symlink_parent",
      fileParent: "parent_not_directory",
    });
    expect(fs.readFileSync(decoy, "utf8")).toBe("# decoy\n");
  });
});

describe("the proposal store writes through an exclusive temp", () => {
  it("records the proposal through a fresh temp and never writes through a link pre-placed at the old pid and timestamp temp path", () => {
    const FIXED = 1_700_000_000_000;
    const outside = tempDir("sfp-outside-");
    const decoy = path.join(outside, "decoy.json");
    fs.writeFileSync(decoy, "decoy\n");
    const root = fixture();
    fs.mkdirSync(proposalDir(root), { recursive: true });
    const record = path.join(proposalDir(root), recordName("CLAUDE.md"));
    const oldTmp = `${record}.${process.pid}.${FIXED}.tmp`;
    fs.symlinkSync(decoy, oldTmp);
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(FIXED);
    let res;
    try {
      res = proposeSystemFile({ projectRoot: root, storyId: STORY, filePath: "CLAUDE.md", content: "# new rules\n" });
    } finally {
      nowSpy.mockRestore();
    }
    expect(res.ok).toBe(true);
    expect(fs.readFileSync(decoy, "utf8")).toBe("decoy\n");
    expect(fs.lstatSync(record).isFile()).toBe(true);
    expect(fs.lstatSync(oldTmp).isSymbolicLink()).toBe(true);
    expect(listProposals(root, STORY).map((r) => r.content)).toEqual(["# new rules\n"]);
    expect(tmpNames(root)).toEqual([path.basename(oldTmp)]);
  });

  it("refuses with proposal_write_failed, keeping a file that already holds the temp path and removing its own temp when the rename fails", () => {
    const root = fixture();
    fs.mkdirSync(proposalDir(root), { recursive: true });
    const record = path.join(proposalDir(root), recordName("CLAUDE.md"));
    const fixedBytes = Buffer.alloc(8, 0xab);
    const taken = `${record}.${process.pid}.${fixedBytes.toString("hex")}.tmp`;
    fs.writeFileSync(taken, "someone else's file\n");
    const randomSpy = vi.spyOn(crypto, "randomBytes").mockReturnValue(fixedBytes);
    let takenRes;
    try {
      takenRes = proposeSystemFile({ projectRoot: root, storyId: STORY, filePath: "CLAUDE.md", content: "# new rules\n" });
    } finally {
      randomSpy.mockRestore();
    }
    expect({ ok: takenRes.ok, reason: takenRes.reason }).toEqual({ ok: false, reason: "proposal_write_failed" });
    expect(fs.readFileSync(taken, "utf8")).toBe("someone else's file\n");
    expect(fs.existsSync(record)).toBe(false);
    fs.rmSync(taken);

    const renameSpy = vi.spyOn(fs, "renameSync").mockImplementationOnce(() => {
      throw new Error("rename fault injected by test");
    });
    let renameRes;
    try {
      renameRes = proposeSystemFile({ projectRoot: root, storyId: STORY, filePath: "CLAUDE.md", content: "# new rules\n" });
    } finally {
      renameSpy.mockRestore();
    }
    expect({ ok: renameRes.ok, reason: renameRes.reason }).toEqual({ ok: false, reason: "proposal_write_failed" });
    expect(renameRes.message).toContain("rename fault injected by test");
    expect(tmpNames(root)).toEqual([]);
    expect(fs.existsSync(record)).toBe(false);
  });
});
