import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// backlog.fix.system-file-rail-link-and-temp-hardening: routekit system-file apply on a mid-sequence failure and the
// post-rename read-back. guard-approval-verify.mjs, checkGuardClearance and findIncompleteRuns are replaced
// in-process with vi.mock; the mocked verifier accepts exactly "SIGNED:" + message against the mocked key list.
const m = vi.hoisted(() => ({ clearance: null, incomplete: [], keys: null }));
vi.mock("../../packages/mcp-rks/src/shared/guard-approval-verify.mjs", async (importOriginal) => ({
  ...(await importOriginal()),
  loadTrustAnchorKeys: vi.fn(() => m.keys),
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

const { proposeSystemFile, APPROVALS_DIR, recordName } = await import("../../packages/mcp-rks/src/shared/system-file-proposals.mjs");
const { runSystemFileApply } = await import("../../packages/cli/src/cli/system-file.js");

const STORY = "backlog.feat.sfa-sequence-fixture";
const NESTED = "docs/nested/CLAUDE.md";
const args = ["system-file", "apply", STORY];
const temps = [];

function tempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

function capture() {
  const events = [];
  return { out: { write: (t) => { events.push(String(t)); return true; } }, text: () => events.join("") };
}

function signer(onSign) {
  return vi.fn(async ({ message }) => {
    if (onSign) onSign(message);
    return `SIGNED:${message}`;
  });
}

function fixture(targets) {
  const root = tempDir("sfa-seq-");
  fs.mkdirSync(path.join(root, ".rks"), { recursive: true });
  fs.writeFileSync(path.join(root, ".rks", "project.json"), "{}\n");
  fs.mkdirSync(path.join(root, "notes"), { recursive: true });
  const list = targets.map((t) => `  - path: "${t}"\n    op: "edit"`).join("\n");
  fs.writeFileSync(path.join(root, "notes", `${STORY}.md`), `---\nid: "${STORY}"\nphase: "arch-approved"\narch_verdict: "approved"\ntargetFiles:\n${list}\n---\n\nbody\n`);
  fs.writeFileSync(path.join(root, "CLAUDE.md"), "# rules\n");
  return root;
}

function propose(root, rel, content) {
  const res = proposeSystemFile({ projectRoot: root, storyId: STORY, filePath: rel, content });
  expect(res.ok, JSON.stringify(res)).toBe(true);
}

const approvalFor = (root, rel) => path.join(root, APPROVALS_DIR, STORY, recordName(rel));
const approvalsExist = (root) => fs.existsSync(path.join(root, APPROVALS_DIR, STORY));
const routekitApproved = (files) => ({ clear: true, reason: "user_approved", files, projectKind: "routekit" });

beforeEach(() => {
  m.clearance = routekitApproved(["CLAUDE.md", NESTED]);
  m.incomplete = [];
  m.keys = Object.freeze(["fixture-key"]);
  vi.clearAllMocks();
});
afterEach(() => {
  for (const p of temps.splice(0)) fs.rmSync(p, { recursive: true, force: true });
});

describe("routekit system-file apply on a mid-sequence failure", () => {
  it("a later file refused after the earlier one is written leaves the earlier file applied and approved and names both", async () => {
    const root = fixture(["CLAUDE.md", NESTED]);
    propose(root, "CLAUDE.md", "# signed rules\n");
    propose(root, NESTED, "# nested rules\n");
    // The second signature turns docs into a file, so the write loop refuses the nested file after CLAUDE.md is written.
    const sign = signer((message) => {
      if (message.includes(`path ${NESTED}\n`)) fs.writeFileSync(path.join(root, "docs"), "not a directory\n");
    });
    const c = capture();
    const { exitCode } = await runSystemFileApply({ args, cwd: root, sign, out: c.out });
    const text = c.text();
    expect({
      exitCode,
      signed: sign.mock.calls.length,
      appliedFirst: text.includes("Applied CLAUDE.md."),
      refusedSecond: text.includes(`${NESTED} refused (parent_not_directory)`),
      namesApplied: text.includes("Already applied and approved: CLAUDE.md."),
      first: fs.readFileSync(path.join(root, "CLAUDE.md"), "utf8"),
      firstApproved: fs.existsSync(approvalFor(root, "CLAUDE.md")),
      secondApproved: fs.existsSync(approvalFor(root, NESTED)),
      docsKept: fs.readFileSync(path.join(root, "docs"), "utf8"),
    }).toEqual({
      exitCode: 1,
      signed: 2,
      appliedFirst: true,
      refusedSecond: true,
      namesApplied: true,
      first: "# signed rules\n",
      firstApproved: true,
      secondApproved: false,
      docsKept: "not a directory\n",
    });
  });

  it("a first file that fails names the files not written and no applied file", async () => {
    const root = fixture(["CLAUDE.md", NESTED]);
    propose(root, "CLAUDE.md", "# signed rules\n");
    propose(root, NESTED, "# nested rules\n");
    // The first signature swaps CLAUDE.md for a directory, so its write fails before anything is written.
    const sign = signer((message) => {
      if (message.includes("path CLAUDE.md\n")) {
        fs.rmSync(path.join(root, "CLAUDE.md"), { force: true });
        fs.mkdirSync(path.join(root, "CLAUDE.md"));
      }
    });
    const c = capture();
    const { exitCode } = await runSystemFileApply({ args, cwd: root, sign, out: c.out });
    const text = c.text();
    expect({
      exitCode,
      notWritten: text.includes(`Not written: ${NESTED}.`),
      namesApplied: text.includes("Already applied"),
      nested: fs.existsSync(path.join(root, NESTED)),
      approvals: approvalsExist(root),
    }).toEqual({ exitCode: 1, notWritten: true, namesApplied: false, nested: false, approvals: false });
  });
});

describe("routekit system-file apply post-rename read-back", () => {
  async function applyWithRename(root, onTargetRename) {
    const target = path.join(root, "CLAUDE.md");
    const realRename = fs.renameSync;
    const spy = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      if (String(to) !== target) return realRename(from, to);
      return onTargetRename(from, to, realRename);
    });
    const c = capture();
    try {
      const { exitCode } = await runSystemFileApply({ args, cwd: root, sign: signer(), out: c.out });
      return { exitCode, text: c.text() };
    } finally {
      spy.mockRestore();
    }
  }

  it("a target replaced after the rename by another file holding the signed bytes is written_unrecorded", async () => {
    const root = fixture(["CLAUDE.md"]);
    m.clearance = routekitApproved(["CLAUDE.md"]);
    propose(root, "CLAUDE.md", "# signed rules\n");
    const side = path.join(root, "side.md");
    const { exitCode, text } = await applyWithRename(root, (from, to, realRename) => {
      realRename(from, to);
      // Another file, created while the written one still exists, so it cannot share its inode.
      fs.writeFileSync(side, "# signed rules\n");
      realRename(side, to);
    });
    expect({ exitCode, unrecorded: text.includes("written_unrecorded"), applied: text.includes("Applied CLAUDE.md."), approvals: approvalsExist(root) })
      .toEqual({ exitCode: 1, unrecorded: true, applied: false, approvals: false });
  });

  it("a target replaced after the rename by a link to a file holding the signed bytes is written_unrecorded and the link is not read through", async () => {
    const root = fixture(["CLAUDE.md"]);
    m.clearance = routekitApproved(["CLAUDE.md"]);
    propose(root, "CLAUDE.md", "# signed rules\n");
    const outside = tempDir("sfa-outside-");
    const decoy = path.join(outside, "decoy.md");
    fs.writeFileSync(decoy, "# signed rules\n");
    const { exitCode, text } = await applyWithRename(root, (from, to, realRename) => {
      realRename(from, to);
      fs.rmSync(to, { force: true });
      fs.symlinkSync(decoy, to);
    });
    expect({
      exitCode,
      unrecorded: text.includes("written_unrecorded"),
      approvals: approvalsExist(root),
      link: fs.lstatSync(path.join(root, "CLAUDE.md")).isSymbolicLink(),
      decoy: fs.readFileSync(decoy, "utf8"),
    }).toEqual({ exitCode: 1, unrecorded: true, approvals: false, link: true, decoy: "# signed rules\n" });
  });

  it("a link placed at the target between the last check and the rename is replaced by the signed file and nothing is written through it", async () => {
    const root = fixture(["CLAUDE.md"]);
    m.clearance = routekitApproved(["CLAUDE.md"]);
    propose(root, "CLAUDE.md", "# signed rules\n");
    const outside = tempDir("sfa-outside-");
    const decoy = path.join(outside, "decoy.md");
    fs.writeFileSync(decoy, "# decoy\n");
    const { exitCode } = await applyWithRename(root, (from, to, realRename) => {
      fs.rmSync(to, { force: true });
      fs.symlinkSync(decoy, to);
      realRename(from, to);
    });
    const target = path.join(root, "CLAUDE.md");
    expect({
      exitCode,
      regular: fs.lstatSync(target).isFile(),
      bytes: fs.readFileSync(target, "utf8"),
      decoy: fs.readFileSync(decoy, "utf8"),
      approved: fs.existsSync(approvalFor(root, "CLAUDE.md")),
    }).toEqual({ exitCode: 0, regular: true, bytes: "# signed rules\n", decoy: "# decoy\n", approved: true });
  });
});
