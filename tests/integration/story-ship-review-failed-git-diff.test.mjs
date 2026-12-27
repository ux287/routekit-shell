// backlog.fix.review-failed-git-diff-is-not-a-pass: rks_story_ship stops at the review when the
// review's git diff fails. Real temp git repo and the real review module. The reviewer LLM and every
// delivery route are stubbed, and each delivery route reports to `h.delivered`.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { makeTempDir, initGitRepo, writeFile } from "../helpers/tmp.mjs";

const h = vi.hoisted(() => ({ root: null, match: null, answer: null, hits: 0, chat: null, delivered: [] }));

vi.mock("child_process", async (importOriginal) => {
  const actual = await importOriginal();
  const over = {
    spawnSync: (cmd, args, opts) => {
      const list = Array.isArray(args) ? args : [];
      const reviewDiff = cmd === "git" && list.includes("diff") && list.some((a) => String(a).endsWith("...HEAD"));
      if (h.match && reviewDiff && h.match(list)) {
        h.hits += 1;
        return { status: null, signal: null, stdout: "", stderr: "", ...h.answer };
      }
      return actual.spawnSync(cmd, args, opts);
    },
  };
  return { ...actual, ...over, default: { ...actual, ...over } };
});

vi.mock("../../packages/mcp-rks/src/server/project.mjs", () => ({
  loadContext: async () => ({
    record: { root: h.root, id: "test-project" },
    projectJson: { branches: { working: "staging", integration: "staging", production: "main" } },
  }),
  getBranchConfig: () => ({ working: "staging", integration: "staging", production: "main" }),
  getWorkflowConfig: () => ({ autoMergeIntegration: false }),
}));

vi.mock("../../packages/mcp-rks/src/server/git-tools.mjs", () => {
  const route = (name, result) => async () => {
    h.delivered.push(name);
    return { ok: true, ...result };
  };
  return {
    runGitPR: route("runGitPR", { url: "https://example.com/pr/1", number: 1 }),
    runStagingMerge: route("runStagingMerge", { commitId: "abc123" }),
    runCycleComplete: route("runCycleComplete", { branch: "staging" }),
    runPromote: route("runPromote", {}),
  };
});

vi.mock("../../packages/mcp-rks/src/server/git/branch-delivery.mjs", async (importOriginal) => ({
  ...(await importOriginal()),
  deliverFeatureBranch: () => {
    h.delivered.push("deliverFeatureBranch");
    return { ok: true, mode: "two_branch_local", target: "staging", steps: [] };
  },
}));

vi.mock("../../packages/mcp-rks/src/server/branch-protection.mjs", () => ({ assertNotOnProtectedBranch: () => {} }));

vi.mock("../../packages/mcp-rks/src/llm/clients.mjs", async (importOriginal) => ({
  ...(await importOriginal()),
  loadEnv: () => ({ anthropicKey: "stub" }),
  createAnthropicClient: () => ({ stub: true }),
  callAnthropicChat: (...args) => h.chat(...args),
}));

vi.mock("@routekit/rag", async (importOriginal) => ({
  ...(await importOriginal()),
  runRagQuery: async () => ({ ok: false, matches: [] }),
}));

const { runStoryShipTool } = await import("../../packages/mcp-rks/src/server/story-ship.mjs");

const TEST_TIMEOUT = 120_000;
const EXIT = { answer: { status: 128, stderr: "fatal: injected git failure\n" }, cause: "injected git failure" };
const KILLED = { answer: { signal: "SIGKILL" }, cause: "SIGKILL" };
const BOTH = () => true;
const ONLY_NAMES = (args) => args.includes("--name-only");
const ONLY_DIFF = (args) => !args.includes("--name-only");

const dirs = [];

function git(args) {
  const r = spawnSync("git", args, { cwd: h.root, encoding: "utf8", timeout: 15_000 });
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
  return r.stdout.trim();
}

/** A clean feature branch one commit ahead of staging, so the review has a real diff. */
function makeRepo({ failOpen = false } = {}) {
  h.root = fs.realpathSync(makeTempDir("story-ship-failed-git-diff"));
  dirs.push(h.root);
  initGitRepo(h.root, { branch: "staging" });
  git(["config", "user.email", "fixture@example.com"]);
  git(["config", "user.name", "Fixture"]);
  git(["config", "commit.gpgsign", "false"]);
  git(["config", "core.hooksPath", ".git/hooks"]);
  fs.mkdirSync(path.join(h.root, "notes"), { recursive: true });
  // backlog.fix.ship-refuses-story-changed-since-arch (AC8): runStoryShipTool refuses a story with no note,
  // fail closed. The archived counterpart of backlog.feat.test, with no ARCH approval, passes the check, so
  // every test still reaches the review step it witnesses.
  fs.writeFileSync(
    path.join(h.root, "notes", "backlog.z_implemented.feat.test.md"),
    '---\nid: "backlog.z_implemented.feat.test"\n---\n\nbody\n',
  );
  writeFile(path.join(h.root, "README.md"), "# test\n");
  writeFile(path.join(h.root, ".rks/review-policy.yaml"), `enabled: true\nfailOpen: ${failOpen}\n`);
  git(["add", "-A"]);
  git(["commit", "-q", "-m", "baseline"]);
  git(["checkout", "-q", "-b", "rks/test-branch"]);
  writeFile(path.join(h.root, "feature.md"), "# feature work\n");
  git(["add", "-A"]);
  git(["commit", "-q", "-m", "feature"]);
  return git(["rev-parse", "staging"]);
}

async function ship(match, kind) {
  Object.assign(h, { match, answer: kind?.answer ?? null, hits: 0, delivered: [] });
  h.chat.mockClear();
  try {
    const result = await runStoryShipTool({ projectId: "test-project", problemId: "backlog.feat.test" });
    return { result, review: (result.steps ?? []).find((s) => s.step === "review") };
  } finally {
    h.match = null;
  }
}

beforeEach(() => {
  h.chat = vi.fn(async () => JSON.stringify({
    verdict: "pass", summary: "stubbed review", findings: [], acCoverage: { assessed: false, covered: [], notCovered: [], uncertain: [] },
  }));
});

afterEach(() => {
  h.match = null;
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

describe("rks_story_ship when the review's git diff fails", () => {
  it("stops at the review and delivers nothing", async () => {
    const cases = [
      ["both, exit", BOTH, EXIT],
      ["both, killed", BOTH, KILLED],
      ["only the diff", ONLY_DIFF, EXIT],
      ["only the file list", ONLY_NAMES, EXIT],
    ];
    const rows = [];
    for (const [label, match, kind] of cases) {
      const base = makeRepo();
      const { result, review } = await ship(match, kind);
      rows.push({
        label,
        faulted: h.hits > 0,
        ok: result.ok,
        failedStep: result.failedStep,
        reviewOk: review?.ok,
        passed: review?.verdict === "pass",
        namesCause: String(result.error).includes(kind.cause),
        reviewerCalls: h.chat.mock.calls.length,
        delivered: h.delivered,
        stagingMoved: git(["rev-parse", "staging"]) !== base,
        branch: git(["branch", "--show-current"]),
      });
    }
    expect(rows).toEqual(cases.map(([label]) => ({
      label,
      faulted: true,
      ok: false,
      failedStep: "review",
      reviewOk: false,
      passed: false,
      namesCause: true,
      reviewerCalls: 0,
      delivered: [],
      stagingMoved: false,
      branch: "rks/test-branch",
    })));
  }, TEST_TIMEOUT);

  it("goes past the review when the project has set failOpen, and records that it did not run", async () => {
    makeRepo({ failOpen: true });
    const { result, review } = await ship(BOTH, EXIT);
    expect(h.hits).toBeGreaterThan(0);
    expect(result.failedStep).not.toBe("review");
    expect(review).toMatchObject({ ok: true, degraded: true, failOpen: true, reviewerUnavailable: true });
    expect(review.verdict).not.toBe("pass");
    expect(review.error).toContain(EXIT.cause);
  }, TEST_TIMEOUT);

  it("control: the same fixture is reviewed when git works", async () => {
    makeRepo();
    const { result, review } = await ship(null, null);
    expect(h.chat).toHaveBeenCalledTimes(1);
    expect(review.ok).toBe(true);
    expect(result.failedStep).not.toBe("review");
  }, TEST_TIMEOUT);
});
