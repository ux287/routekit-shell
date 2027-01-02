// backlog.fix.review-policy-verdict-mode-block: with a verdictMode block review policy that this test writes into a
// temp git repo under os.tmpdir(), a reviewer block verdict stops rks_story_ship at the review step and nothing is
// merged. The repo's own .rks/review-policy.yaml is never read. Only runReview is replaced: it returns what the real
// computeFinalVerdict decides under the real loadReviewPolicy (reading the temp repo's policy) for a reviewer block
// whose one finding is a block-severity test_coverage finding. Delivery functions are spies.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const h = vi.hoisted(() => ({
  root: null,
  runReview: vi.fn(),
  localMerge: vi.fn(),
  deliverFeatureBranch: vi.fn(),
  pushWorkingBranch: vi.fn(),
  runCycleComplete: vi.fn(),
}));

vi.mock("../../packages/mcp-rks/src/server/project.mjs", () => {
  const branches = { working: "staging", integration: "staging", production: "main" };
  return {
    loadContext: async () => ({ record: { root: h.root, id: "test-project" }, projectJson: { branches } }),
    getBranchConfig: () => branches,
    getWorkflowConfig: () => ({ autoMergeIntegration: false }),
  };
});

vi.mock("../../packages/mcp-rks/src/server/git-tools.mjs", () => ({
  runCycleComplete: (...args) => h.runCycleComplete(...args),
  runPromote: async () => ({ ok: true }),
}));

vi.mock("../../packages/mcp-rks/src/server/branch-protection.mjs", () => ({
  assertNotOnProtectedBranch: () => {},
}));

vi.mock("../../packages/mcp-rks/src/server/git/local-merge.mjs", () => ({
  localMerge: (...args) => h.localMerge(...args),
}));

vi.mock("../../packages/mcp-rks/src/server/git/branch-delivery.mjs", async (importOriginal) => ({
  ...(await importOriginal()),
  deliverFeatureBranch: (...args) => h.deliverFeatureBranch(...args),
  pushWorkingBranch: (...args) => h.pushWorkingBranch(...args),
}));

vi.mock("../../packages/mcp-rks/src/server/review.mjs", async (importOriginal) => ({
  ...(await importOriginal()),
  runReview: (...args) => h.runReview(...args),
}));

import { runStoryShipTool } from "../../packages/mcp-rks/src/server/story-ship.mjs";
import { loadReviewPolicy, computeFinalVerdict } from "../../packages/mcp-rks/src/server/review.mjs";

const STORY = "backlog.feat.test";
const FEATURE = "rks/test-branch";
const FINDINGS = [{ severity: "block", category: "test_coverage", file: "src/a.mjs", message: "no test for the new branch", suggestion: "add a test" }];
const NOTHING_DELIVERED = { merges: 0, deliveries: 0, pushes: 0, cycles: 0, branch: FEATURE };

const tempDirs = [];

function tempDir(prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

function git(cwd, ...args) {
  const res = spawnSync("git", args, { cwd, encoding: "utf8", timeout: 15_000 });
  if (res.error || res.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${res.error?.message || res.stderr}`);
  return res.stdout.trim();
}

/** The test's own policy text: only verdictMode differs between the block case and the warn control. */
function policyText(mode) {
  return [
    "enabled: true",
    `verdictMode: ${mode}`,
    "blockCategories:",
    "  - enforcement_modification",
    "  - security_issue",
    "",
  ].join("\n");
}

/** `staging` carries the story commit and the policy file; the feature branch is checked out. */
function makeRepo(policyText) {
  const root = tempDir("rks-ship-verdict-mode-");
  fs.mkdirSync(path.join(root, "notes"));
  fs.mkdirSync(path.join(root, ".rks"));
  fs.writeFileSync(path.join(root, "README.md"), "# test\n");
  fs.writeFileSync(path.join(root, ".rks", "review-policy.yaml"), policyText);
  fs.writeFileSync(path.join(root, "notes", `${STORY}.md`), `---\nid: "${STORY}"\nphase: "executed"\n---\n\nbody\n`);
  git(root, "init", "-q");
  git(root, "checkout", "-q", "-b", "staging");
  git(root, "config", "user.name", "test");
  git(root, "config", "user.email", "test@example.com");
  git(root, "config", "commit.gpgsign", "false");
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", `feat(exec): ${STORY}`);
  git(root, "checkout", "-q", "-b", FEATURE);
  return root;
}

async function shipUnder(policyText) {
  h.root = makeRepo(policyText);
  for (const spy of [h.localMerge, h.deliverFeatureBranch, h.pushWorkingBranch, h.runCycleComplete, h.runReview]) spy.mockClear();
  h.runReview.mockImplementation(async () => {
    const policy = loadReviewPolicy(h.root);
    const final = computeFinalVerdict({ llmVerdict: "block", allFindings: FINDINGS, policy });
    return {
      ok: true,
      verdict: final.verdict,
      downgradedFrom: final.downgradedFrom,
      downgradeReason: final.downgradeReason,
      summary: "reviewer returned block",
      findings: structuredClone(FINDINGS),
    };
  });
  let result = {};
  let rejected = null;
  try {
    result = await runStoryShipTool({ projectId: "test-project", problemId: STORY });
  } catch (err) {
    rejected = err.message;
  }
  return {
    result,
    rejected,
    reviewCalls: h.runReview.mock.calls.length,
    delivered: {
      merges: h.localMerge.mock.calls.length,
      deliveries: h.deliverFeatureBranch.mock.calls.length,
      pushes: h.pushWorkingBranch.mock.calls.length,
      cycles: h.runCycleComplete.mock.calls.length,
      branch: git(h.root, "branch", "--show-current"),
    },
  };
}

beforeEach(() => {
  h.localMerge.mockReturnValue({ ok: true, commitId: "merged1" });
  h.deliverFeatureBranch.mockReturnValue({
    ok: true,
    mode: "two_branch_local",
    target: "staging",
    steps: [
      { kind: "local_merge", ok: true, from: FEATURE, to: "staging" },
      { kind: "delete_branch", ok: true, branch: FEATURE },
      { kind: "push_working", ok: true, branch: "staging", remote: "origin" },
    ],
  });
  h.pushWorkingBranch.mockReturnValue({ ok: true });
  h.runCycleComplete.mockResolvedValue({ ok: true, branch: "staging" });
});

afterEach(() => {
  while (tempDirs.length) fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
  h.root = null;
});

describe("rks_story_ship under a verdictMode block review policy", () => {
  it("stops at the review step without merging on a reviewer block verdict", async () => {
    const run = await shipUnder(policyText("block"));
    const review = (run.result.steps || []).find((s) => s && s.step === "review") || {};
    expect(run.rejected).toBeNull();
    expect(run.reviewCalls).toBe(1);
    expect(run.result.ok).toBe(false);
    expect(run.result.error).toBe("Code review blocked merge");
    expect(review.verdict).toBe("block");
    expect(run.delivered).toEqual(NOTHING_DELIVERED);
  }, 60_000);

  it("merges the same review once when the policy's verdictMode is warn", async () => {
    const run = await shipUnder(policyText("warn"));
    const review = (run.result.steps || []).find((s) => s && s.step === "review") || {};
    expect(run.rejected).toBeNull();
    expect(run.reviewCalls).toBe(1);
    expect(run.result.error).not.toBe("Code review blocked merge");
    expect(review.verdict).toBe("warn");
    expect(run.delivered.merges).toBe(1);
  }, 60_000);
});
