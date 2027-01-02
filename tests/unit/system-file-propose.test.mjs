import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";

// backlog.feat.system-file-signed-apply-rail: proposal store and rks_system_file_propose.
// checkGuardClearance and storyChangedSinceArch are replaced in-process; the notes directory of every
// fixture is <root>/notes.
const m = vi.hoisted(() => ({ clearance: null, arch: null }));
vi.mock("../../packages/mcp-rks/src/shared/guard-review-store.mjs", async (importOriginal) => ({
  ...(await importOriginal()),
  checkGuardClearance: vi.fn(() => {
    if (m.clearance instanceof Error) throw m.clearance;
    return m.clearance;
  }),
}));
vi.mock("../../packages/mcp-rks/src/workflow/arch-verdict.mjs", async (importOriginal) => ({
  ...(await importOriginal()),
  storyChangedSinceArch: vi.fn(() => m.arch),
}));
vi.mock("../../packages/mcp-rks/src/dendron.mjs", async (importOriginal) => ({
  ...(await importOriginal()),
  resolveNotesDir: vi.fn((root) => path.join(root, "notes")),
}));

const {
  APPROVAL_NAMESPACE,
  PROPOSALS_DIR,
  approvalMessage,
  sha256OrAbsent,
  proposeSystemFile,
  listProposals,
} = await import("../../packages/mcp-rks/src/shared/system-file-proposals.mjs");
const { MANAGED_BEGIN, MANAGED_END, SECTION_LOCK_MESSAGE } = await import("../../packages/mcp-rks/src/shared/guard-surface.mjs");
const { COMMON_TOOL_NAMES, STATE_BYPASS_TOOL_NAMES, UNPROTECTED_TOOL_NAMES } = await import("../../packages/mcp-rks/src/shared/admission-table.mjs");
const { REMOTE_LANE_TOOLS } = await import("../../packages/mcp-rks/src/shared/lane-policy.mjs");

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");
const STORY = "backlog.feat.sfp-fixture";
const temps = [];

function fixture({ targets = ["CLAUDE.md"], claude = "# rules\n", verdict = "approved" } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sfp-"));
  temps.push(root);
  fs.mkdirSync(path.join(root, ".rks"), { recursive: true });
  fs.writeFileSync(path.join(root, ".rks", "project.json"), "{}\n");
  fs.mkdirSync(path.join(root, "notes"), { recursive: true });
  const list = targets.map((t) => `  - path: "${t}"\n    op: "edit"`).join("\n");
  fs.writeFileSync(path.join(root, "notes", `${STORY}.md`), `---\nid: "${STORY}"\nphase: "arch-approved"\narch_verdict: "${verdict}"\ntargetFiles:\n${list}\n---\n\nbody\n`);
  if (claude !== null) fs.writeFileSync(path.join(root, "CLAUDE.md"), claude);
  return root;
}

const proposalDir = (root) => path.join(root, PROPOSALS_DIR, STORY);
const hasProposals = (root) => fs.existsSync(proposalDir(root)) && fs.readdirSync(proposalDir(root)).length > 0;
const routekitApproved = (files) => ({ clear: true, reason: "user_approved", files, projectKind: "routekit" });

beforeEach(() => {
  m.clearance = null;
  m.arch = { changed: false, gated: true, failedClosed: false };
});
afterEach(() => {
  for (const p of temps.splice(0)) fs.rmSync(p, { recursive: true, force: true });
});

describe("system-file proposals", () => {
  it("approvalMessage, APPROVAL_NAMESPACE and sha256OrAbsent are exact", () => {
    expect(APPROVAL_NAMESPACE).toBe("routekit-system-file");
    expect(approvalMessage({ storyId: "backlog.a", relPath: "CLAUDE.md", before: "absent", after: "ab" })).toBe(
      "routekit-system-file v1\nstory backlog.a\npath CLAUDE.md\nbefore absent\nafter ab\n"
    );
    expect(sha256OrAbsent(null)).toBe("absent");
    expect(sha256OrAbsent(undefined)).toBe("absent");
    expect(sha256OrAbsent(Buffer.from("x"))).toBe(crypto.createHash("sha256").update("x").digest("hex"));
  });

  it("in a routekit copy rks_system_file_propose refuses out-of-scope paths and every clearance but user_approved with the path, without writing", () => {
    const root = fixture({ targets: ["CLAUDE.md", "src/app.js"] });
    m.clearance = routekitApproved(["CLAUDE.md"]);
    const cases = [
      [{ filePath: "docs/CLAUDE.md" }, "path_not_in_target_files"],
      [{ filePath: "src/app.js" }, "not_user_only_system_file"],
      [{ filePath: ".env" }, "environment_file"],
      [{ filePath: "/abs/CLAUDE.md" }, "invalid_path"],
      [{ filePath: "CLAUDE*.md" }, "invalid_path"],
    ];
    for (const [args, reason] of cases) {
      const res = proposeSystemFile({ projectRoot: root, storyId: STORY, content: "new\n", ...args });
      expect(res.ok, args.filePath).toBe(false);
      expect(res.reason, args.filePath).toBe(reason);
    }
    for (const clearance of [
      { clear: false, reason: "guard_review_missing", files: ["CLAUDE.md"], projectKind: "routekit" },
      { clear: true, reason: "no_guard_files", files: [], projectKind: "routekit" },
      routekitApproved(["other.md"]),
      new Error("unreadable"),
    ]) {
      m.clearance = clearance;
      const res = proposeSystemFile({ projectRoot: root, storyId: STORY, filePath: "CLAUDE.md", content: "new\n" });
      expect(res.ok).toBe(false);
      expect(res.message).toContain("CLAUDE.md");
    }
    expect(hasProposals(root)).toBe(false);
    expect(fs.readFileSync(path.join(root, "CLAUDE.md"), "utf8")).toBe("# rules\n");
  });

  it("in a routekit copy a user_approved clearance holding the path records before, after and content and never writes the target", () => {
    const root = fixture();
    m.clearance = routekitApproved(["CLAUDE.md"]);
    const res = proposeSystemFile({ projectRoot: root, storyId: STORY, filePath: "CLAUDE.md", content: "# new rules\n" });
    expect(res.ok).toBe(true);
    expect(res.proposal.before).toBe(sha256OrAbsent(Buffer.from("# rules\n")));
    expect(res.proposal.after).toBe(sha256OrAbsent(Buffer.from("# new rules\n")));
    const [rec] = listProposals(root, STORY);
    expect(rec).toEqual({ storyId: STORY, path: "CLAUDE.md", before: res.proposal.before, after: res.proposal.after, content: "# new rules\n" });
    expect(fs.readFileSync(path.join(root, "CLAUDE.md"), "utf8")).toBe("# rules\n");
  });

  it("in a child rks_system_file_propose refuses settings with guard_change_in_child and any rks-managed block change with guard_section_locked", () => {
    const managed = `# mine\n${MANAGED_BEGIN}\nrks rules\n${MANAGED_END}\n`;
    const root = fixture({ targets: ["CLAUDE.md", ".claude/settings.json"], claude: managed });
    m.clearance = { clear: false, reason: "guard_change_in_child", message: "owned", files: [".claude/settings.json"], projectKind: "child" };
    const settings = proposeSystemFile({ projectRoot: root, storyId: STORY, filePath: ".claude/settings.json", content: "{}\n" });
    expect(settings.ok).toBe(false);
    expect(settings.reason).toBe("guard_change_in_child");
    m.clearance = { clear: true, reason: "no_guard_files", files: [], projectKind: "child" };
    const changed = proposeSystemFile({ projectRoot: root, storyId: STORY, filePath: "CLAUDE.md", content: `# mine\n${MANAGED_BEGIN}\nchanged\n${MANAGED_END}\n` });
    expect(changed.ok).toBe(false);
    expect(changed.reason).toBe("guard_section_locked");
    expect(changed.message).toBe(SECTION_LOCK_MESSAGE);
    const removed = proposeSystemFile({ projectRoot: root, storyId: STORY, filePath: "CLAUDE.md", content: "# mine\n" });
    expect(removed.reason).toBe("guard_section_locked");
    expect(hasProposals(root)).toBe(false);
  });

  it("rks_system_file_propose refuses an environment file with environment_file in every project kind before reading the story note", async () => {
    const store = await import("../../packages/mcp-rks/src/shared/guard-review-store.mjs");
    const envs = [".env", ".env.local", "config/.env.production"];
    const root = fixture({ targets: ["CLAUDE.md", ...envs] });
    for (const rel of envs) {
      fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
      fs.writeFileSync(path.join(root, rel), "# local settings\n");
    }
    // A fixture whose story note does not exist: the refusal comes before the note is read.
    const noNote = fixture();
    fs.rmSync(path.join(noNote, "notes", `${STORY}.md`));
    const clearances = [
      routekitApproved(["CLAUDE.md", ...envs]),
      { clear: true, reason: "no_guard_files", files: [], projectKind: "child" },
    ];
    vi.mocked(store.checkGuardClearance).mockClear();
    const reasons = [];
    for (const clearance of clearances) {
      m.clearance = clearance;
      for (const projectRoot of [root, noNote]) {
        for (const rel of envs) {
          reasons.push(proposeSystemFile({ projectRoot, storyId: STORY, filePath: rel, content: "# changed\n" }).reason);
        }
      }
    }
    expect(reasons).toEqual(new Array(clearances.length * 2 * envs.length).fill("environment_file"));
    expect(store.checkGuardClearance).not.toHaveBeenCalled();
    m.clearance = routekitApproved(["CLAUDE.md"]);
    expect(proposeSystemFile({ projectRoot: root, storyId: STORY, filePath: ".env.example", content: "# x\n" }).reason).toBe("not_user_only_system_file");
    expect(hasProposals(root)).toBe(false);
    expect(hasProposals(noNote)).toBe(false);
    expect(envs.map((rel) => fs.readFileSync(path.join(root, rel), "utf8"))).toEqual(envs.map(() => "# local settings\n"));
  });

  it("in a child content outside the managed block is admitted only for an ARCH-approved unchanged story", () => {
    const managed = `# mine\n${MANAGED_BEGIN}\nrks rules\n${MANAGED_END}\n`;
    const next = `# mine, edited\n${MANAGED_BEGIN}\nrks rules\n${MANAGED_END}\n`;
    const root = fixture({ claude: managed });
    m.clearance = { clear: true, reason: "no_guard_files", files: [], projectKind: "child" };
    m.arch = { changed: true, gated: true, failedClosed: false };
    expect(proposeSystemFile({ projectRoot: root, storyId: STORY, filePath: "CLAUDE.md", content: next }).reason).toBe("story_not_arch_approved");
    m.arch = { changed: false, gated: false, failedClosed: false };
    expect(proposeSystemFile({ projectRoot: root, storyId: STORY, filePath: "CLAUDE.md", content: next }).reason).toBe("story_not_arch_approved");
    expect(hasProposals(root)).toBe(false);
    m.arch = { changed: false, gated: true, failedClosed: false };
    const ok = proposeSystemFile({ projectRoot: root, storyId: STORY, filePath: "CLAUDE.md", content: next });
    expect(ok.ok).toBe(true);
    expect(ok.projectKind).toBe("child");
    const notApproved = fixture({ claude: managed, verdict: "needs-revision" });
    expect(proposeSystemFile({ projectRoot: notApproved, storyId: STORY, filePath: "CLAUDE.md", content: next }).reason).toBe("story_not_arch_approved");
  });

  it("rks_system_file_propose without a governor token is refused", () => {
    expect(UNPROTECTED_TOOL_NAMES).not.toContain("rks_system_file_propose");
    const golden = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "tests/integration/fixtures/mcp-surface.golden.json"), "utf8"));
    const text = JSON.stringify(golden);
    expect(text).toContain("rks_system_file_propose");
    const corpus = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "tests/integration/fixtures/admission-conformance.corpus.json"), "utf8"));
    const cases = JSON.stringify(corpus);
    expect(cases).toContain("ide-tokenless:rks_system_file_propose");
  });

  it("rks_system_file_propose is not admitted on the remote lane", () => {
    expect(REMOTE_LANE_TOOLS.has("rks_system_file_propose")).toBe(false);
    expect(REMOTE_LANE_TOOLS.has("rks_guardrails_review_preview")).toBe(false);
  });

  it("rks_system_file_propose registers in the governance family and is admitted like rks_guardrails_review_preview", () => {
    const gov = fs.readFileSync(path.join(REPO_ROOT, "packages/mcp-rks/src/server/handlers/governance.mjs"), "utf8");
    expect(gov).toContain('registerHandler("rks_system_file_propose", async (cleanArgs) => {');
    for (const list of [COMMON_TOOL_NAMES, STATE_BYPASS_TOOL_NAMES]) {
      expect(list).toContain("rks_guardrails_review_preview");
      expect(list).toContain("rks_system_file_propose");
    }
    expect(UNPROTECTED_TOOL_NAMES).not.toContain("rks_guardrails_review_preview");
    const server = fs.readFileSync(path.join(REPO_ROOT, "packages/mcp-rks/src/server.mjs"), "utf8");
    expect(server).toContain("rks_system_file_propose: systemFileProposeSchema,");
    expect(server).toContain('name: "rks_system_file_propose",');
  });
});
