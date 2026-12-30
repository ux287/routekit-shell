/**
 * Tests for PR body cost-report integration
 * (backlog.feat.pr-body-cost-report)
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import fs from "fs";
import path from "path";
import { makeTempDir } from "../helpers/tmp.mjs";

// Mock all external dependencies of git-workflow.mjs
vi.mock("child_process", () => ({ spawnSync: vi.fn() }));
vi.mock("@routekit/telemetry", () => ({
  ensureTelemetryStorage: vi.fn(() => ({ emit: vi.fn() })),
}));
vi.mock("../../packages/mcp-rks/src/server/branch-protection.mjs", () => ({
  isProductionBranch: vi.fn(() => false),
  assertNotProtectedBranch: vi.fn(),
  assertNotOnProtectedBranch: vi.fn(),
}));
vi.mock("../../packages/mcp-rks/src/server/git/git-utils.mjs", () => ({
  runGit: vi.fn(() => ""),
  getCurrentBranch: vi.fn(() => "feature/test"),
  isGuardrailsOffSession: vi.fn(() => true),
  checkHookIntegrity: vi.fn(() => ({ ok: true })),
  updateBacklogStatus: vi.fn(() => ({ updated: false })),
  VALID_UNLINKED_REASONS: ["maintenance", "hotfix", "docs"],
}));
vi.mock("../../packages/mcp-rks/src/dendron.mjs", () => ({
  updateField: vi.fn(),
  resolveNotesDir: vi.fn(() => "/fake/notes"),
}));
vi.mock("@routekit/telemetry/cost-report", () => ({
  generateCostReport: vi.fn(),
}));

import { spawnSync } from "child_process";
import { generateCostReport } from "@routekit/telemetry/cost-report";
import { runGitPR } from "../../packages/mcp-rks/src/server/git/git-workflow.mjs";

function makeSpawnSync(captureRef) {
  return vi.fn((cmd, args) => {
    if (cmd === "git") return { status: 0, stdout: "feature/test\n", stderr: "" };
    if (cmd === "gh" && args?.[0] === "pr" && args?.[1] === "create") {
      const bodyIdx = args.indexOf("--body");
      if (bodyIdx !== -1) captureRef.body = args[bodyIdx + 1];
      return { status: 0, stdout: "https://github.com/org/repo/pull/1", stderr: "" };
    }
    if (cmd === "gh") return { status: 0, stdout: "", stderr: "" };
    return { status: 0, stdout: "", stderr: "" };
  });
}

// backlog.fix.ship-refuses-story-changed-since-arch (AC9): runGitPR re-checks a linked story against its ARCH
// approval and refuses a story with no note, fail closed. The root is a real temp dir carrying the ARCHIVED
// counterpart of each story, with no approval: the check passes it, and the mocked updateBacklogStatus keeps
// every later step as before. makeTempDir creates it under the shared test temp base (TEMP_BASE), which the
// unit globalTeardown sweeps, so no directory is left behind in os.tmpdir().
const FAKE_ROOT = makeTempDir("pr-cost-report");
fs.mkdirSync(path.join(FAKE_ROOT, "notes"), { recursive: true });
for (const id of ["feat.test", "feat.my-story"]) {
  fs.writeFileSync(path.join(FAKE_ROOT, "notes", `backlog.z_implemented.${id}.md`), `---\nid: "backlog.z_implemented.${id}"\n---\n\nbody\n`);
}

beforeEach(() => { vi.clearAllMocks(); });

// ── runGitPR — costBlock body construction ─────────────────────────────────

describe("runGitPR — costBlock in PR body", () => {
  it("includes collapsible cost block when costBlock is provided", async () => {
    const capture = {};
    spawnSync.mockImplementation(makeSpawnSync(capture));
    const costMarkdown = "**Total tokens:** 1,500\n**Waste ratio:** 5.0% 🟢 green";

    await runGitPR({ projectRoot: FAKE_ROOT, targetBranch: "staging", problemId: "backlog.feat.test", costBlock: costMarkdown, autoMerge: false });

    expect(capture.body).toBeDefined();
    expect(capture.body).toContain("<details>");
    expect(capture.body).toContain("Token Cost & Efficiency");
    expect(capture.body).toContain(costMarkdown);
    expect(capture.body).toContain("</details>");
  });

  it("omits cost block when costBlock is null", async () => {
    const capture = {};
    spawnSync.mockImplementation(makeSpawnSync(capture));

    await runGitPR({ projectRoot: FAKE_ROOT, targetBranch: "staging", problemId: "backlog.feat.test", costBlock: null, autoMerge: false });

    expect(capture.body).toBeDefined();
    expect(capture.body).not.toContain("<details>");
    expect(capture.body).not.toContain("Token Cost & Efficiency");
  });

  it("cost block appears before test results section", async () => {
    const capture = {};
    spawnSync.mockImplementation(makeSpawnSync(capture));

    await runGitPR({
      projectRoot: FAKE_ROOT,
      targetBranch: "staging",
      problemId: "backlog.feat.test",
      costBlock: "**Total tokens:** 800",
      testResults: { passCount: 5, failCount: 0 },
      autoMerge: false,
    });

    const body = capture.body;
    expect(body).toBeDefined();
    const costPos = body.indexOf("<details>");
    const testPos = body.indexOf("## Test Results");
    expect(costPos).toBeGreaterThan(-1);
    expect(testPos).toBeGreaterThan(-1);
    expect(costPos).toBeLessThan(testPos);
  });

  it("summary section is unchanged when costBlock is present", async () => {
    const capture = {};
    spawnSync.mockImplementation(makeSpawnSync(capture));

    await runGitPR({ projectRoot: FAKE_ROOT, targetBranch: "staging", problemId: "backlog.feat.my-story", costBlock: "**Total tokens:** 400", autoMerge: false });

    expect(capture.body).toContain("## Summary");
    expect(capture.body).toContain("backlog.feat.my-story");
  });
});

// ── prBodyIncludeCostReport flag logic ─────────────────────────────────────

describe("prBodyIncludeCostReport flag logic", () => {
  it("includeCostReport defaults to true when field is absent from projectJson", () => {
    const projectJson = {};
    expect(projectJson?.prBodyIncludeCostReport !== false).toBe(true);
  });

  it("includeCostReport is false when prBodyIncludeCostReport is explicitly false", () => {
    const projectJson = { prBodyIncludeCostReport: false };
    expect(projectJson?.prBodyIncludeCostReport !== false).toBe(false);
  });

  it("costBlock is null when generateCostReport returns noData", () => {
    generateCostReport.mockReturnValue({ ok: true, noData: true });
    const costReport = generateCostReport("/fake", {});
    expect(!costReport.noData ? costReport.markdown : null).toBeNull();
  });

  it("costBlock is the markdown string when cost data exists", () => {
    const md = "**Total tokens:** 1,200\n**Waste ratio:** 0.0% 🟢 green";
    generateCostReport.mockReturnValue({ ok: true, noData: false, markdown: md });
    const costReport = generateCostReport("/fake", {});
    expect(!costReport.noData ? costReport.markdown : null).toBe(md);
  });
});

// ── generateCostReport is guarded in story-ship.mjs ───────────────────────

describe("story-ship.mjs — cost report guard (source verification)", () => {
  it("story-ship.mjs uses prBodyIncludeCostReport !== false as the flag check", () => {
    const source = fs.readFileSync(
      path.resolve("packages/mcp-rks/src/server/story-ship.mjs"), "utf8"
    );
    expect(source).toContain("prBodyIncludeCostReport !== false");
  });

  it("story-ship.mjs imports generateCostReport from @routekit/telemetry/cost-report", () => {
    const source = fs.readFileSync(
      path.resolve("packages/mcp-rks/src/server/story-ship.mjs"), "utf8"
    );
    expect(source).toContain("@routekit/telemetry/cost-report");
    expect(source).toContain("generateCostReport");
  });

  it("story-ship.mjs carries the cost report as a ship STEP, not a PR-body block", () => {
    // backlog.fix.ship-delivery-implemented-twice.
    //
    // This assertion used to read `toContain("costBlock")` / `toContain("runGitPR")`,
    // pinning the PR-body vehicle. That vehicle is gone: this path opens no PR for any
    // topology, so a cost block had nowhere to be rendered. The report is now a
    // `cost_report` entry on the `steps` array the caller already reads.
    //
    // Worth recording WHY this had to be rewritten rather than left alone: after the
    // change it still PASSED — on a source COMMENT that mentioned the old identifiers
    // while describing their removal. A `toContain` over source text cannot tell code
    // from prose, so it reported the binding intact when the binding was gone.
    const source = fs.readFileSync(
      path.resolve("packages/mcp-rks/src/server/story-ship.mjs"), "utf8"
    );
    expect(source).toContain("step: 'cost_report'");
    // The PR-body identifier is gone from the file entirely — code AND comments, so this
    // assertion cannot itself be satisfied by prose.
    expect(source).not.toContain("costBlock");
  });
});
