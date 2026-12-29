// backlog.fix.story-ship-stops-when-review-step-throws: an exception inside the review step of
// rks_story_ship stops the ship. The real runStoryShipTool runs in a temp git repo. The delivery
// functions are spies, so "nothing was delivered" is read from them and from the repo.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ensureTelemetryStorage } from "@routekit/telemetry";

const h = vi.hoisted(() => {
  const state = {
    root: null,
    runReview: null,
    loadReviewPolicy: null,
    redactReview: null,
    localMerge: vi.fn(),
    deliverFeatureBranch: vi.fn(),
    pushWorkingBranch: vi.fn(),
    runCycleComplete: vi.fn(),
  };
  state.reviewModule = () => ({
    runReview: (...args) => state.runReview(...args),
    loadReviewPolicy: (...args) => state.loadReviewPolicy(...args),
    redactReview: (...args) => state.redactReview(...args),
  });
  return state;
});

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

// Synchronous: runStoryShipTool does not await localMerge.
vi.mock("../../packages/mcp-rks/src/server/git/local-merge.mjs", () => ({
  localMerge: (...args) => h.localMerge(...args),
}));

// Partial: the real topology check decides which delivery arm runs.
vi.mock("../../packages/mcp-rks/src/server/git/branch-delivery.mjs", async (importOriginal) => ({
  ...(await importOriginal()),
  deliverFeatureBranch: (...args) => h.deliverFeatureBranch(...args),
  pushWorkingBranch: (...args) => h.pushWorkingBranch(...args),
}));

vi.mock("../../packages/mcp-rks/src/server/review.mjs", () => h.reviewModule());

import { runStoryShipTool } from "../../packages/mcp-rks/src/server/story-ship.mjs";

const STORY = "backlog.feat.test";
const FEATURE = "rks/test-branch";
const BOOM = "injected review step failure";
const TELEMETRY_BOOM = "injected telemetry failure";
const RAW = "raw-finding-marker";
const FINDINGS = [{ severity: "block", category: "security", file: "src/a.js", line: RAW, message: RAW, suggestion: "fix it" }];

const PASS = { ok: true, verdict: "pass", summary: "clean", findings: [] };
const WARN = { ok: true, verdict: "warn", summary: "look", findings: FINDINGS };
const BLOCK = { ok: true, verdict: "block", summary: "blocked", findings: FINDINGS };
const UNAVAILABLE = { ok: true, verdict: "unavailable", reviewerUnavailable: true, cause: "call_failed", error: "no reviewer", findings: [] };

const CLOSED = { enabled: true, failOpen: false };
const OPEN = { enabled: true, failOpen: true };

const NOTHING_DELIVERED = { merges: 0, deliveries: 0, pushes: 0, cycles: 0, noteInPlace: true, archived: false, branch: FEATURE };
/** Stands for a field that is not there at all. toEqual would accept a field set to undefined. */
const ABSENT = "absent";
/** A stop without a review outcome, or after a review that reported its reviewer as unavailable. */
const STOPPED = {
  rejected: null,
  ok: false,
  failedStep: "review",
  reviewerUnavailable: true,
  stepReviewerUnavailable: true,
  namesCause: true,
  reviewSteps: 1,
  stepOk: false,
  stepSkipped: false,
  delivered: NOTHING_DELIVERED,
};
/** A stop after a review that ran: nothing says that the reviewer was unavailable. */
const STOPPED_AFTER_REVIEW = { ...STOPPED, reviewerUnavailable: ABSENT, stepReviewerUnavailable: ABSENT };

const reviewCompleted = (type, payload) => type === "story_ship.step.completed" && payload.step === "review";
const reviewSkipped = (type, payload) => type === "story_ship.step.skipped" && payload.step === "review";
const reviewStarted = (type, payload) => type === "story_ship.step.started" && payload.step === "review";
const shipFailed = (type) => type === "story_ship.failed";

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

/** `staging` carries the story commit; `branch` is what is checked out when the ship starts. */
function makeRepo({ branch, remote }) {
  const root = tempDir("rks-ship-review-throws-");
  fs.mkdirSync(path.join(root, "notes"));
  fs.mkdirSync(path.join(root, ".rks"));
  fs.writeFileSync(path.join(root, "README.md"), "# test\n");
  fs.writeFileSync(path.join(root, "notes", `${STORY}.md`), `---\nid: "${STORY}"\nphase: "executed"\n---\n\nbody\n`);
  git(root, "init", "-q");
  git(root, "checkout", "-q", "-b", "staging");
  git(root, "config", "user.name", "test");
  git(root, "config", "user.email", "test@example.com");
  git(root, "config", "commit.gpgsign", "false");
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", `feat(exec): ${STORY}`);
  if (remote) {
    const bare = tempDir("rks-ship-review-throws-remote-");
    git(bare, "init", "-q", "--bare");
    git(root, "remote", "add", "origin", bare);
    git(root, "push", "-q", "origin", "staging");
  }
  if (branch !== "staging") git(root, "checkout", "-q", "-b", branch);
  return root;
}

function emitMock() {
  return ensureTelemetryStorage(h.root).emit;
}

function resetTelemetry() {
  emitMock().mockReset();
  emitMock().mockImplementation(() => {});
}

/** Make the first matching emit throw, and with `everyLaterCall` each emit after it too. */
function failTelemetry({ matches, everyLaterCall = false }) {
  let failures = 0;
  emitMock().mockImplementation((type, _projectId, payload) => {
    const fails = failures > 0 ? everyLaterCall : matches(type, payload || {});
    if (!fails) return;
    failures += 1;
    throw new Error(TELEMETRY_BOOM);
  });
  return () => failures;
}

function observeDelivery() {
  return {
    merges: h.localMerge.mock.calls.length,
    deliveries: h.deliverFeatureBranch.mock.calls.length,
    pushes: h.pushWorkingBranch.mock.calls.length,
    cycles: h.runCycleComplete.mock.calls.length,
    noteInPlace: fs.existsSync(path.join(h.root, "notes", `${STORY}.md`)),
    archived: fs.existsSync(path.join(h.root, "notes", "backlog.z_implemented.feat.test.md")),
    branch: git(h.root, "branch", "--show-current"),
  };
}

/** One ship in a fresh repo. An Error given as `review`, `policy` or `redact` is thrown there. */
async function ship({ review = PASS, policy = CLOSED, redact = null, telemetry = null, remote = false, branch = FEATURE, tool = runStoryShipTool } = {}) {
  h.root = makeRepo({ branch, remote });
  for (const spy of [h.localMerge, h.deliverFeatureBranch, h.pushWorkingBranch, h.runCycleComplete]) spy.mockClear();
  h.runReview = vi.fn(async () => {
    if (review instanceof Error) throw review;
    return structuredClone(review);
  });
  h.loadReviewPolicy = () => {
    if (policy instanceof Error) throw policy;
    return policy;
  };
  h.redactReview = (value) => {
    if (redact instanceof Error) throw redact;
    return value;
  };
  resetTelemetry();
  const telemetryFailures = telemetry ? failTelemetry(telemetry) : () => 0;
  let result = {};
  let rejected = null;
  try {
    result = await tool({ projectId: "test-project", problemId: STORY });
  } catch (err) {
    rejected = err.message;
  }
  return { result, rejected, delivered: observeDelivery(), reviewCalls: h.runReview.mock.calls.length, telemetryFailures: telemetryFailures() };
}

/** One ship through a fresh story-ship.mjs whose import of review.mjs fails. */
async function shipWithoutReviewModule() {
  vi.resetModules();
  vi.doMock("../../packages/mcp-rks/src/server/review.mjs", () => {
    throw new Error(BOOM);
  });
  try {
    const fresh = await import("../../packages/mcp-rks/src/server/story-ship.mjs");
    return await ship({ tool: fresh.runStoryShipTool });
  } finally {
    vi.doMock("../../packages/mcp-rks/src/server/review.mjs", () => h.reviewModule());
    vi.resetModules();
  }
}

function reviewStepsOf(run) {
  return (run.result.steps || []).filter((s) => s.step === "review");
}

function reported(object, field) {
  return field in object ? object[field] : ABSENT;
}

/** What the hint of a stopped ship tells the caller to do. Only the hint field is read. */
function hintOf(run) {
  const hint = String(run.result.hint);
  return {
    fix: /\bfix\b/i.test(hint),
    retry: /\bretry\b/i.test(hint),
    addressFindings: /\baddress\b[^.]*\bfindings\b/i.test(hint),
    loosensGate: /fail[ _-]?open|enabled:\s*false|api[ _-]?key/i.test(hint),
  };
}

/** The fields every stopped ship must agree on, in the shape of STOPPED. */
function outcome(run, cause) {
  const reviewSteps = reviewStepsOf(run);
  const step = reviewSteps[0] || {};
  return {
    rejected: run.rejected,
    ok: run.result.ok,
    failedStep: run.result.failedStep,
    reviewerUnavailable: reported(run.result, "reviewerUnavailable"),
    stepReviewerUnavailable: reported(step, "reviewerUnavailable"),
    namesCause: String(run.result.error).includes(cause),
    reviewSteps: reviewSteps.length,
    stepOk: step.ok,
    stepSkipped: "skipped" in step,
    delivered: run.delivered,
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
  resetTelemetry();
  while (tempDirs.length) fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
  h.root = null;
});

describe("rks_story_ship when its review step throws", () => {
  it("stops without merging, pushing or archiving when runReview throws", async () => {
    const local = await ship({ review: new Error(BOOM) });
    expect(local.reviewCalls).toBe(1);
    expect(outcome(local, BOOM)).toEqual(STOPPED);

    const withRemote = await ship({ review: new Error(BOOM), remote: true });
    expect(withRemote.reviewCalls).toBe(1);
    expect(outcome(withRemote, BOOM)).toEqual(STOPPED);
  }, 60_000);

  it("stops when review.mjs cannot be imported", async () => {
    const run = await shipWithoutReviewModule();
    expect(run.reviewCalls).toBe(0);
    // vitest wraps an error thrown by a mock factory, so the cause text is not compared here.
    expect(run.result.error).toBeTruthy();
    expect({ ...outcome(run, BOOM), namesCause: true }).toEqual(STOPPED);
  }, 60_000);

  it("stops when the review policy cannot be loaded", async () => {
    const thrown = await ship({ policy: new Error(BOOM) });
    expect(thrown.reviewCalls).toBe(0);
    expect(outcome(thrown, BOOM)).toEqual(STOPPED);

    const missing = await ship({ policy: null });
    expect(missing.reviewCalls).toBe(0);
    expect({ ...outcome(missing, BOOM), namesCause: true }).toEqual(STOPPED);
  }, 60_000);

  it("stops when a later statement throws, whatever the review returned", async () => {
    const cases = [
      { name: "pass", expected: STOPPED_AFTER_REVIEW, review: PASS, telemetry: { matches: reviewCompleted }, cause: TELEMETRY_BOOM },
      { name: "warn", expected: STOPPED_AFTER_REVIEW, review: WARN, telemetry: { matches: reviewCompleted }, cause: TELEMETRY_BOOM },
      { name: "block, at its stop event", expected: STOPPED_AFTER_REVIEW, review: BLOCK, telemetry: { matches: shipFailed }, cause: TELEMETRY_BOOM },
      { name: "pass, at redaction", expected: STOPPED_AFTER_REVIEW, review: PASS, redact: new Error(BOOM), cause: BOOM },
      { name: "unavailable, at its skip event", expected: STOPPED, review: UNAVAILABLE, telemetry: { matches: reviewSkipped }, cause: TELEMETRY_BOOM },
      { name: "unavailable, at its stop event", expected: STOPPED, review: UNAVAILABLE, telemetry: { matches: shipFailed }, cause: TELEMETRY_BOOM },
      { name: "unavailable, at redaction", expected: STOPPED, review: UNAVAILABLE, redact: new Error(BOOM), cause: BOOM },
    ];
    const seen = {};
    for (const { name, cause, expected, ...options } of cases) seen[name] = outcome(await ship(options), cause);
    expect(seen).toEqual(Object.fromEntries(cases.map(({ name, expected }) => [name, expected])));
  }, 120_000);

  it("stops when runReview returns nothing", async () => {
    const run = await ship({ review: null });
    expect(run.reviewCalls).toBe(1);
    expect({ ...outcome(run, BOOM), namesCause: true }).toEqual(STOPPED);
  }, 60_000);

  it("stops on a block verdict under failOpen when a later statement throws", async () => {
    const cases = [
      { name: "completed event", telemetry: { matches: reviewCompleted } },
      { name: "stop event", telemetry: { matches: shipFailed } },
      { name: "redaction", redact: new Error(BOOM) },
    ];
    const seen = {};
    for (const { name, ...options } of cases) {
      const run = await ship({ review: BLOCK, policy: OPEN, ...options });
      const step = reviewStepsOf(run)[0] || {};
      seen[name] = { rejected: run.rejected, ok: run.result.ok, stepOk: step.ok, degraded: "degraded" in step, delivered: run.delivered };
    }
    const stopped = { rejected: null, ok: false, stepOk: false, degraded: false, delivered: NOTHING_DELIVERED };
    expect(seen).toEqual({ "completed event": stopped, "stop event": stopped, redaction: stopped });
  }, 120_000);

  it("keeps the findings in the one review step", async () => {
    const run = await ship({ review: BLOCK, telemetry: { matches: shipFailed } });
    const steps = reviewStepsOf(run);
    expect(run.telemetryFailures).toBe(1);
    expect(steps).toHaveLength(1);
    expect(steps[0].ok).toBe(false);
    expect(steps[0]).not.toHaveProperty("skipped");
    expect(steps[0].verdict).toBe("block");
    expect(steps[0].findings).toEqual(FINDINGS);
    expect(steps[0]).not.toHaveProperty("findingsWithheld");
  }, 60_000);

  it("does not return unredacted findings when redaction throws", async () => {
    const blocked = await ship({ review: BLOCK, redact: new Error(BOOM) });
    expect(blocked.rejected).toBeNull();
    expect(blocked.result.ok).toBe(false);
    expect(JSON.stringify(blocked.result)).not.toContain(RAW);
    expect(reviewStepsOf(blocked)).toHaveLength(1);
    expect(reviewStepsOf(blocked)[0]).toMatchObject({ ok: false, verdict: "block", findingsWithheld: true, findingCount: 1 });

    // Two findings, so that a fixed count of 1 fails, in a ship that goes on.
    const warned = await ship({ review: { ...WARN, findings: [...FINDINGS, ...FINDINGS] }, policy: OPEN, redact: new Error(BOOM) });
    expect(warned.rejected).toBeNull();
    expect(JSON.stringify(warned.result)).not.toContain(RAW);
    expect(reviewStepsOf(warned)).toHaveLength(1);
    expect(reviewStepsOf(warned)[0]).toMatchObject({ ok: true, verdict: "warn", findingsWithheld: true, findingCount: 2 });

    // A review without findings has nothing to withhold.
    const passed = await ship({ review: PASS, redact: new Error(BOOM) });
    expect(reviewStepsOf(passed)).toHaveLength(1);
    expect(reviewStepsOf(passed)[0]).toMatchObject({ ok: false, verdict: "pass" });
    expect(reviewStepsOf(passed)[0]).not.toHaveProperty("findingsWithheld");
  }, 120_000);

  it("gives a hint that says to fix the error and retry, and never offers to loosen the gate", async () => {
    const hints = {
      "runReview throws": hintOf(await ship({ review: new Error(BOOM) })),
      "review.mjs cannot be imported": hintOf(await shipWithoutReviewModule()),
      "the policy cannot be loaded": hintOf(await ship({ policy: new Error(BOOM) })),
      "pass": hintOf(await ship({ review: PASS, telemetry: { matches: reviewCompleted } })),
      "unavailable, at its stop event": hintOf(await ship({ review: UNAVAILABLE, telemetry: { matches: shipFailed } })),
      "block, at its stop event": hintOf(await ship({ review: BLOCK, telemetry: { matches: shipFailed } })),
      "block, at redaction": hintOf(await ship({ review: BLOCK, redact: new Error(BOOM) })),
      "block, under failOpen": hintOf(await ship({ review: BLOCK, policy: OPEN, telemetry: { matches: reviewCompleted } })),
    };
    const withoutBlock = { fix: true, retry: true, addressFindings: false, loosensGate: false };
    const afterBlock = { ...withoutBlock, addressFindings: true };
    expect(hints).toEqual({
      "runReview throws": withoutBlock,
      "review.mjs cannot be imported": withoutBlock,
      "the policy cannot be loaded": withoutBlock,
      "pass": withoutBlock,
      "unavailable, at its stop event": withoutBlock,
      "block, at its stop event": afterBlock,
      "block, at redaction": afterBlock,
      "block, under failOpen": afterBlock,
    });
  }, 120_000);

  it("continues under failOpen without a block verdict and marks the step degraded", async () => {
    const cases = [
      { name: "runReview throws", unavailable: true, review: new Error(BOOM), cause: BOOM },
      { name: "pass", unavailable: ABSENT, review: PASS, telemetry: { matches: reviewCompleted }, cause: TELEMETRY_BOOM },
      { name: "unavailable", unavailable: true, review: UNAVAILABLE, telemetry: { matches: reviewSkipped }, cause: TELEMETRY_BOOM },
      { name: "before the review", unavailable: true, review: PASS, telemetry: { matches: reviewStarted }, cause: TELEMETRY_BOOM },
    ];
    const seen = {};
    for (const { name, cause, unavailable, ...options } of cases) {
      const run = await ship({ policy: OPEN, ...options });
      const steps = reviewStepsOf(run);
      const step = steps[0] || {};
      seen[name] = {
        rejected: run.rejected,
        failedStep: run.result.failedStep ?? null,
        merges: run.delivered.merges,
        reviewSteps: steps.length,
        ok: step.ok,
        degraded: step.degraded,
        failOpen: step.failOpen,
        reviewerUnavailable: reported(step, "reviewerUnavailable"),
        keepsError: String(step.error).includes(cause),
      };
    }
    const degraded = { rejected: null, failedStep: null, merges: 1, reviewSteps: 1, ok: true, degraded: true, failOpen: true, keepsError: true };
    expect(seen).toEqual(Object.fromEntries(cases.map(({ name, unavailable }) => [name, { ...degraded, reviewerUnavailable: unavailable }])));
  }, 120_000);

  it("stops when every telemetry call from the review step on throws", async () => {
    const thrown = await ship({ telemetry: { matches: reviewStarted, everyLaterCall: true } });
    expect(thrown.telemetryFailures).toBeGreaterThan(0);
    expect(outcome(thrown, TELEMETRY_BOOM)).toEqual(STOPPED);

    const blocked = await ship({ review: BLOCK, policy: OPEN, telemetry: { matches: reviewCompleted, everyLaterCall: true } });
    expect(blocked.rejected).toBeNull();
    expect(blocked.result.ok).toBe(false);
    expect(blocked.delivered).toEqual(NOTHING_DELIVERED);
  }, 60_000);

  it("emits story_ship.failed for the review step and no success event", async () => {
    const run = await ship({ review: new Error(BOOM) });
    const events = emitMock().mock.calls.map(([type, , payload]) => ({ type, payload }));
    const failed = events.filter((e) => e.type === "story_ship.failed");
    expect(run.result.ok).toBe(false);
    expect(failed).toHaveLength(1);
    expect(failed[0].payload).toMatchObject({ storyId: STORY, failedStep: "review", worktreeBranch: FEATURE });
    expect(events.filter((e) => e.type === "story_ship.success")).toHaveLength(0);
  }, 60_000);

  it("leaves a ship from the working branch as it was", async () => {
    const run = await ship({ branch: "staging", policy: new Error(BOOM) });
    expect(run.rejected).toBeNull();
    expect(run.reviewCalls).toBe(0);
    expect(run.result.failedStep).toBeUndefined();
    expect(reviewStepsOf(run)).toEqual([{ step: "review", skipped: true, reason: BOOM }]);
    expect(run.result.steps.find((s) => s.step === "local_merge")).toMatchObject({ skipped: true, reason: "already_on_working_branch" });
  }, 60_000);

  it("gives the same result as before when nothing throws", async () => {
    const passed = await ship({ review: PASS });
    expect(passed.delivered.merges).toBe(1);
    expect(reviewStepsOf(passed)).toEqual([{ step: "review", ok: true, verdict: "pass", summary: "clean", findingCount: 0 }]);

    const passedWithRemote = await ship({ review: PASS, remote: true });
    expect(passedWithRemote.delivered.deliveries).toBe(1);

    const warned = await ship({ review: WARN });
    expect(warned.delivered.merges).toBe(1);
    expect(reviewStepsOf(warned)[0]).toMatchObject({ ok: true, verdict: "warn", findings: FINDINGS });

    const blocked = await ship({ review: BLOCK });
    expect(blocked.result.error).toBe("Code review blocked merge");
    expect(blocked.result).not.toHaveProperty("reviewerUnavailable");
    expect(blocked.delivered).toEqual(NOTHING_DELIVERED);

    const unavailable = await ship({ review: UNAVAILABLE });
    expect(unavailable.result).toMatchObject({ ok: false, failedStep: "review", reviewerUnavailable: true, cause: "call_failed", error: "Code review did not run: no reviewer" });
    expect(unavailable.delivered).toEqual(NOTHING_DELIVERED);

    const disabled = await ship({ policy: { enabled: false } });
    expect(disabled.reviewCalls).toBe(0);
    expect(disabled.delivered.merges).toBe(1);
    expect(reviewStepsOf(disabled)).toEqual([{ step: "review", skipped: true, reason: "disabled_in_policy" }]);
  }, 120_000);
});
