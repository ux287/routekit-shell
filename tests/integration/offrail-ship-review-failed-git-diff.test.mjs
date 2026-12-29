// backlog.fix.review-failed-git-diff-is-not-a-pass: rks_guardrails_on when the review's git diff
// fails. Real temp git repo with a bare origin and the real review module; the reviewer LLM is stubbed.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { makeTempDir, initGitRepo, writeFile } from "../helpers/tmp.mjs";
import { approvedEditBlocks } from "../helpers/approved-edit-block.mjs";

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

const { guardrailsOff, guardrailsOn } = await import("../../packages/mcp-rks/src/server/guardrails-audit.mjs");

const TEST_TIMEOUT = 120_000;
const STORY_ID = "backlog.fix.fixture";
// backlog.feat.guard-change-refused-before-build: the fixture target moved off packages/mcp-rks/, which is
// rks-owned in a child fixture (AC43, guard_change_in_child), to a path in neither guard list.
const IN_SCOPE = "packages/app/src/example.mjs";
const EDITED = "edited in the session";
const EXIT = { answer: { status: 128, stderr: "fatal: injected git failure\n" }, cause: "injected git failure" };
const KILLED = { answer: { signal: "SIGKILL" }, cause: "SIGKILL" };
const BOTH = () => true;
const ONLY_NAMES = (args) => args.includes("--name-only");
const ONLY_DIFF = (args) => !args.includes("--name-only");

const dirs = [];

function git(cwd, args) {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", timeout: 15_000 });
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
  return r.stdout.trim();
}

function tempDir(tag) {
  const dir = fs.realpathSync(makeTempDir(tag));
  dirs.push(dir);
  return dir;
}

/** A repo on staging with a bare origin, and an open off-rail session with one in-scope edit. */
async function openSession(posture) {
  const dir = tempDir("offrail-ship-failed-git-diff");
  const bare = tempDir("offrail-ship-failed-git-diff-origin");
  const put = (rel, body) => writeFile(path.join(dir, rel), body);
  put(".gitignore", ".rks/\n.routekit/hooks.bak/\n");
  put(".routekit/hooks/write/w.mjs", "export default {};\n");
  put(".routekit/hooks/read/r.mjs", "export default {};\n");
  put(".routekit/hooks/system/s.mjs", "export default {};\n");
  put(".routekit/hooks-manifest.json", JSON.stringify({
    hooks: [{ name: "w", tier: "write" }, { name: "r", tier: "read" }, { name: "s", tier: "system" }],
  }));
  put(".rks/review-policy.yaml", `enabled: true\noffRail: ${posture}\n`);
  put(IN_SCOPE, "original\n");
  put(`notes/${STORY_ID}.md`, [
    "---", `id: "${STORY_ID}"`, 'phase: "arch-approved"', "targetFiles:", `  - path: "${IN_SCOPE}"`, '    op: "edit"', "---", "", "## Problem", "",
    // backlog.fix.offrail-fixture-approved-blocks-integration: the note approves exactly the edit the session writes.
    approvedEditBlocks([{ path: IN_SCOPE, base: "original\n", written: `${EDITED}\n` }]),
  ].join("\n"));
  initGitRepo(bare, { branch: "staging", bare: true });
  initGitRepo(dir, { branch: "staging" });
  git(dir, ["config", "user.email", "fixture@example.com"]);
  git(dir, ["config", "user.name", "Fixture"]);
  git(dir, ["config", "commit.gpgsign", "false"]);
  git(dir, ["config", "core.hooksPath", ".git/hooks"]);
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "-m", "baseline"]);
  git(dir, ["remote", "add", "origin", bare]);
  git(dir, ["push", "-q", "-u", "origin", "staging"]);
  const base = git(dir, ["rev-parse", "HEAD"]);
  const off = await guardrailsOff(dir, "t", "all", STORY_ID, "test-project");
  if (!off.ok) throw new Error(`fixture could not open a session: ${JSON.stringify(off)}`);
  put(IN_SCOPE, `${EDITED}\n`);
  h.root = dir;
  return { dir, bare, base };
}

async function ship(repo, match, kind) {
  Object.assign(h, { match, answer: kind?.answer ?? null, hits: 0 });
  h.chat.mockClear();
  try {
    const res = await guardrailsOn(repo.dir, {}, "test-project");
    return { res, review: (res.shipSteps ?? []).find((s) => s.step === "review") };
  } finally {
    h.match = null;
  }
}

const CASES = [
  ["both, exit", BOTH, EXIT],
  ["both, killed", BOTH, KILLED],
  ["only the diff", ONLY_DIFF, EXIT],
  ["only the file list", ONLY_NAMES, EXIT],
];

beforeEach(() => {
  h.chat = vi.fn(async () => JSON.stringify({
    verdict: "pass", summary: "stubbed review", findings: [], acCoverage: { assessed: false, covered: [], notCovered: [], uncertain: [] },
  }));
});

afterEach(() => {
  h.match = null;
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

describe("rks_guardrails_on when the review's git diff fails", () => {
  it("halts with review_unavailable before the merge under offRail block", async () => {
    const rows = [];
    for (const [label, match, kind] of CASES) {
      const repo = await openSession("block");
      const { res, review } = await ship(repo, match, kind);
      rows.push({
        label,
        faulted: h.hits > 0,
        haltReason: res.haltReason,
        autoShipped: res.autoShipped,
        reviewed: res.reviewed,
        namesCause: String(review?.error).includes(kind.cause),
        reviewerCalls: h.chat.mock.calls.length,
        stagingMoved: git(repo.dir, ["rev-parse", "staging"]) !== repo.base,
        originMoved: git(repo.bare, ["rev-parse", "staging"]) !== repo.base,
      });
    }
    expect(rows).toEqual(CASES.map(([label]) => ({
      label,
      faulted: true,
      haltReason: "review_unavailable",
      autoShipped: false,
      reviewed: false,
      namesCause: true,
      reviewerCalls: 0,
      stagingMoved: false,
      originMoved: false,
    })));
  }, TEST_TIMEOUT);

  it("ships under offRail advisory and says the change was not reviewed", async () => {
    const rows = [];
    for (const [label, match, kind] of CASES) {
      const repo = await openSession("advisory");
      const { res, review } = await ship(repo, match, kind);
      rows.push({
        label,
        faulted: h.hits > 0,
        autoShipped: res.autoShipped,
        reviewed: res.reviewed,
        saysNotReviewed: String(res.reviewNotice).includes("NOT reviewed"),
        passed: res.reviewVerdict === "pass",
        namesCause: String(review?.error).includes(kind.cause),
      });
    }
    expect(rows).toEqual(CASES.map(([label]) => ({
      label, faulted: true, autoShipped: true, reviewed: false, saysNotReviewed: true, passed: false, namesCause: true,
    })));
  }, TEST_TIMEOUT);

  it("control: the same fixture is reviewed and ships under offRail block when git works", async () => {
    const repo = await openSession("block");
    const { res } = await ship(repo, null, null);
    expect(h.chat).toHaveBeenCalledTimes(1);
    expect(res.haltReason).toBeUndefined();
    expect(res.autoShipped).toBe(true);
    expect(git(repo.bare, ["show", `staging:${IN_SCOPE}`])).toBe(EDITED);
  }, TEST_TIMEOUT);
});
