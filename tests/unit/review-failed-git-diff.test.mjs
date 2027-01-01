// backlog.fix.review-failed-git-diff-is-not-a-pass: a review whose git diff failed is not a pass.
// Real temp git repo. child_process is a pass-through that fails the review's own two diff calls
// (the only ones with a `<ref>...HEAD` argument) while `h.match` is set. The reviewer LLM is stubbed.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { makeTempDir, initGitRepo, writeFile } from "../helpers/tmp.mjs";

const h = vi.hoisted(() => ({ root: null, match: null, answer: null, hits: 0, chat: null }));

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

vi.mock("../../packages/mcp-rks/src/server/project.mjs", async (importOriginal) => ({
  ...(await importOriginal()),
  loadContext: async () => ({ record: { id: "test-project", root: h.root }, projectJson: {} }),
}));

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

const { getDiff, getChangedFiles, runReview, loadReviewPolicy } = await import("../../packages/mcp-rks/src/server/review.mjs");
const { createHandlerRegistry } = await import("../../packages/mcp-rks/src/server/handlers/registry.mjs");
const { registerPlannerHandlers } = await import("../../packages/mcp-rks/src/server/handlers/planner.mjs");

const TEST_TIMEOUT = 60_000;
const PARTIAL = "partial output\n";
const EDIT = "edited on the branch";
const spawnError = (code) => Object.assign(new Error(`spawnSync git ${code}`), { code });

// How git fails, and what the error must say about it. Output printed before the failure is not a diff.
const FAILURES = [
  { label: "exit", answer: { status: 128, stdout: PARTIAL, stderr: "fatal: injected git failure\n" }, cause: /injected git failure/ },
  { label: "silent exit", answer: { status: 3 }, cause: /\b3\b/ },
  { label: "killed", answer: { signal: "SIGKILL", stdout: PARTIAL }, cause: /SIGKILL/ },
  { label: "not started", answer: { error: spawnError("ENOENT") }, cause: /ENOENT/ },
  { label: "too large", answer: { signal: "SIGTERM", stdout: PARTIAL, error: spawnError("ENOBUFS") }, cause: /ENOBUFS/ },
];

const BOTH = () => true;
const ONLY_NAMES = (args) => args.includes("--name-only");
const ONLY_DIFF = (args) => !args.includes("--name-only");

function git(args) {
  const r = spawnSync("git", args, { cwd: h.root, encoding: "utf8", timeout: 15_000 });
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
  return r.stdout;
}

function commitAll(message) {
  git(["add", "-A"]);
  git(["commit", "-q", "-m", message]);
}

const failWith = (match, answer) => Object.assign(h, { match, answer, hits: 0 });

function messageOf(fn) {
  try {
    return { threw: false, message: JSON.stringify(fn()) };
  } catch (err) {
    return { threw: true, message: err.message };
  }
}

/** One row per failure: did fn throw, and does the error name the command and the cause. */
const throwRows = (fn) =>
  FAILURES.map(({ label, answer, cause }) => {
    failWith(BOTH, answer);
    const { threw, message } = messageOf(() => fn(h.root, "staging"));
    return { label, threw, faulted: h.hits, namesCommand: message.includes("git diff"), namesCause: cause.test(message) };
  });
const THROWS = FAILURES.map(({ label }) => ({ label, threw: true, faulted: 1, namesCommand: true, namesCause: true }));

async function reviewRows(match) {
  const rows = [];
  for (const { label, answer, cause } of FAILURES) {
    failWith(match, answer);
    h.chat.mockClear();
    const result = await runReview({ projectId: "test-project", targetBranch: "staging" });
    rows.push({
      label,
      faulted: h.hits > 0,
      ok: result.ok,
      passed: result.verdict === "pass",
      saysNoChanges: JSON.stringify(result).includes("No changes to review"),
      namesCause: cause.test(String(result.error)),
      reviewerCalls: h.chat.mock.calls.length,
    });
  }
  return rows;
}
const NOT_REVIEWED = FAILURES.map(({ label }) => ({
  label, faulted: true, ok: false, passed: false, saysNoChanges: false, namesCause: true, reviewerCalls: 0,
}));

beforeEach(() => {
  h.root = fs.realpathSync(makeTempDir("review-failed-git-diff"));
  h.match = null;
  h.hits = 0;
  h.chat = vi.fn(async () => JSON.stringify({
    verdict: "pass", summary: "stubbed review", findings: [], acCoverage: { assessed: false, covered: [], notCovered: [], uncertain: [] },
  }));
  initGitRepo(h.root, { branch: "staging" });
  git(["config", "user.email", "fixture@example.com"]);
  git(["config", "user.name", "Fixture"]);
  git(["config", "commit.gpgsign", "false"]);
  git(["config", "core.hooksPath", ".git/hooks"]);
  writeFile(path.join(h.root, "a.txt"), "original\n");
  commitAll("baseline");
  git(["checkout", "-q", "-b", "feature"]);
  writeFile(path.join(h.root, "a.txt"), `${EDIT}\n`);
  writeFile(path.join(h.root, "dir/b.txt"), "new file\n");
  commitAll("feature");
});

afterEach(() => {
  h.match = null;
  fs.rmSync(h.root, { recursive: true, force: true });
});

describe("a review whose git diff failed is not a pass", () => {
  it("getDiff throws on every git failure and names the command and the cause", () => {
    expect(throwRows(getDiff)).toEqual(THROWS);
  }, TEST_TIMEOUT);

  it("getChangedFiles throws on every git failure and names the command and the cause", () => {
    expect(throwRows(getChangedFiles)).toEqual(THROWS);
  }, TEST_TIMEOUT);

  it("both throw when real git does not know the target branch", () => {
    expect(() => getDiff(h.root, "no-such-branch")).toThrow(/git diff[\s\S]*no-such-branch/);
    expect(() => getChangedFiles(h.root, "no-such-branch")).toThrow(/git diff[\s\S]*no-such-branch/);
  }, TEST_TIMEOUT);

  it("runReview returns ok false with the cause and does not call the reviewer", async () => {
    expect(await reviewRows(BOTH)).toEqual(NOT_REVIEWED);
  }, TEST_TIMEOUT);

  it("runReview returns ok false when only one of the two calls fails", async () => {
    expect(await reviewRows(ONLY_DIFF)).toEqual(NOT_REVIEWED);
    expect(await reviewRows(ONLY_NAMES)).toEqual(NOT_REVIEWED);
  }, TEST_TIMEOUT);

  it("rks_review returns ok false with the cause", async () => {
    const registry = createHandlerRegistry();
    registerPlannerHandlers(registry, {}, {});
    const args = { projectId: "test-project" };
    failWith(BOTH, FAILURES[0].answer);
    const res = await registry.lookupHandler("rks_review")(args, { tool: "rks_review", args });
    const result = JSON.parse(res.content[0].text);
    expect(h.hits).toBeGreaterThan(0);
    expect(result.ok).toBe(false);
    expect(result.verdict).not.toBe("pass");
    expect(result.error).toMatch(FAILURES[0].cause);
  }, TEST_TIMEOUT);

  it("a branch with no changes gives the same result as before", async () => {
    git(["checkout", "-q", "staging"]);
    expect(getDiff(h.root, "staging")).toBe("");
    expect(getChangedFiles(h.root, "staging")).toEqual([]);
    expect(await runReview({ projectId: "test-project", targetBranch: "staging" })).toEqual({
      ok: true, verdict: "pass", summary: "No changes to review", findings: [],
    });
    expect(h.chat).not.toHaveBeenCalled();
  }, TEST_TIMEOUT);

  it("a branch with changes gives git's own diff and file list to the reviewer", async () => {
    // backlog.fix.review-pattern-scan-file-attribution: getDiff pins its prefixes and unquoted paths, so git's own
    // diff is read with the same pins and the comparison holds whatever diff.noprefix or diff.mnemonicPrefix say.
    expect(getDiff(h.root, "staging")).toBe(git(["-c", "core.quotePath=false", "diff", "staging...HEAD", "--unified=5", "--src-prefix=a/", "--dst-prefix=b/"]));
    expect(getChangedFiles(h.root, "staging")).toEqual(["a.txt", "dir/b.txt"]);
    const result = await runReview({ projectId: "test-project", targetBranch: "staging" });
    expect(result.ok).toBe(true);
    expect(result.summary).toBe("stubbed review");
    expect(result.changedFiles).toEqual(["a.txt", "dir/b.txt"]);
    expect(h.chat).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(h.chat.mock.calls)).toContain(EDIT);
  }, TEST_TIMEOUT);

  it("the review policy defaults are unchanged", () => {
    const policy = loadReviewPolicy(h.root);
    expect(policy).toMatchObject({ enabled: true, failOpen: false, verdictMode: "warn", advancePhaseOnUnassessedAC: false });
    expect(policy).not.toHaveProperty("offRail");
  });
});
