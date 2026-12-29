// backlog.fix.story-phase-executing-before-plan-review-passes: the story phase follows the
// rks_plan_review verdict. Real temp git repo, because the handler commits the note with git;
// reviewPlan is stubbed so each case picks the verdict. Every phase assertion reads the note from disk.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

const h = vi.hoisted(() => {
  // The handler module reaches @routekit/rag; keep it on its stub embedder.
  process.env.ROUTEKIT_RAG_EMBEDDINGS_MODE = "stub";
  return {
    root: null,
    reviewPlan: vi.fn(),
    validateToken: vi.fn(),
    advanceStateOnResult: vi.fn(),
    emit: vi.fn(),
  };
});

vi.mock("../../packages/mcp-rks/src/server/project.mjs", async (io) => ({ ...(await io()), loadContext: async (projectId) => ({ record: { id: projectId, root: h.root }, projectJson: {} }) }));
vi.mock("../../packages/mcp-rks/src/server/plan-quality.mjs", async (io) => ({ ...(await io()), reviewPlan: h.reviewPlan }));
vi.mock("../../packages/mcp-rks/src/shared/governor-token.mjs", async (io) => ({ ...(await io()), validateToken: h.validateToken, advanceStateOnResult: h.advanceStateOnResult }));
vi.mock("@routekit/telemetry/collector", async (io) => ({ ...(await io()), getTelemetryCollector: () => ({ emit: h.emit }) }));

import { createHandlerRegistry } from "../../packages/mcp-rks/src/server/handlers/registry.mjs";
import { registerPlannerHandlers } from "../../packages/mcp-rks/src/server/handlers/planner.mjs";
import { slugify } from "../../packages/mcp-rks/src/server/project.mjs";
import { buildMarkerUpdate } from "../../packages/mcp-rks/src/server/plan-marker.mjs";
import { PLANNABLE_PHASES, PHASE_GATE_EXEC } from "../../packages/mcp-rks/src/workflow/phases.mjs";

const PROJECT_ID = "phase-follows-verdict";
const TOKEN = "phase-follows-verdict-token";
const STORY = "backlog.fix.phase-follows-verdict-fixture";
const ABSENT = "backlog.fix.phase-follows-verdict-absent";
const TEST_TIMEOUT = 60_000;
const STEPS = [{ action: "create_file", path: "src/fixture.txt", content: "fixture\n" }];

function git(args) {
  const r = spawnSync("git", args, { cwd: h.root, encoding: "utf8", timeout: 15_000 });
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
  return r.stdout;
}

const notePath = (id = STORY) => path.join(h.root, "notes", `${id}.md`);
const phaseOnDisk = () => fs.readFileSync(notePath(), "utf8").match(/^phase:\s*"?([^"\n]+)"?/m)?.[1]?.trim();
const headSubject = () => git(["log", "-1", "--format=%s"]).trim();
const commitCount = () => Number(git(["rev-list", "--count", "HEAD"]).trim());
const noteStatus = () => git(["status", "--porcelain", "--", `notes/${STORY}.md`]).trim();

function seedNote(phase, { approved }) {
  const lines = ["---", `id: "${STORY}"`, 'title: "Phase follows verdict fixture"', `phase: "${phase}"`];
  if (approved) lines.push('arch_verdict: "approved"');
  lines.push("---", "", "## Problem", "", "Fixture story.", "");
  fs.writeFileSync(notePath(), lines.join("\n"));
  git(["add", `notes/${STORY}.md`]);
  git(["commit", "-q", "-m", `fixture: seed ${STORY} at ${phase}`]);
}

function writeRun(id = STORY) {
  const dir = path.join(h.root, ".rks", "runs", `2026-12-27T00-00-00-000Z_${slugify(id)}`);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "plan.json"), JSON.stringify({ problemId: id, steps: STEPS }, null, 2));
  return dir;
}

function makeHelpers(overrides = {}) {
  return {
    pendingPlans: new Map(),
    getPollHintMs: vi.fn(() => 1000),
    getPendingPlanPath: vi.fn((root) => path.join(root, ".rks", "pending-plan.json")),
    writePendingPlanMarker: vi.fn(),
    isProcessAlive: vi.fn(() => false),
    readPendingPlanMarker: vi.fn(() => null),
    removePendingPlanMarker: vi.fn(),
    ...overrides,
  };
}

async function review({ problemId = STORY, verdict, helpers = makeHelpers(), onReview = () => {}, callArgs = null }) {
  h.reviewPlan.mockImplementation(async () => {
    onReview();
    return { ok: verdict };
  });
  const registry = createHandlerRegistry();
  registerPlannerHandlers(registry, { planReviewSchema: z.object({ projectId: z.string() }).passthrough() }, helpers);
  const args = callArgs ?? { projectId: PROJECT_ID, problemId };
  const res = await registry.lookupHandler("rks_plan_review")(args, { tool: "rks_plan_review", args, governorToken: TOKEN });
  return JSON.parse(res.content[0].text);
}

beforeEach(() => {
  for (const fn of [h.reviewPlan, h.validateToken, h.advanceStateOnResult, h.emit]) fn.mockReset();
  h.validateToken.mockReturnValue(true);
  h.advanceStateOnResult.mockReturnValue({ transitioned: false });
  vi.stubEnv("DENDRON_VAULT_PATH", "");
  vi.stubEnv("ROUTEKIT_NOTES_DIR", "");
  h.root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "rks-plan-review-phase-")));
  git(["init", "-q"]);
  git(["config", "user.email", "fixture@example.com"]);
  git(["config", "user.name", "Fixture"]);
  git(["config", "commit.gpgsign", "false"]);
  git(["config", "core.hooksPath", ".git/hooks"]);
  fs.mkdirSync(path.join(h.root, "notes"), { recursive: true });
  fs.writeFileSync(path.join(h.root, ".gitignore"), ".rks/\n");
  git(["add", ".gitignore"]);
  git(["commit", "-q", "-m", "fixture: baseline"]);
});

afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(h.root, { recursive: true, force: true });
});

describe("rks_plan_review story phase follows the review verdict", () => {
  it("a failed review resets an unconsumed executing story with an approved verdict to arch-approved and commits it", async () => {
    seedNote("executing", { approved: true });
    writeRun();
    const p = await review({ verdict: false });
    expect(p.ok).toBe(false);
    expect(p.phaseReset).toMatchObject({ attempted: true, ok: true, from: "executing", to: "arch-approved", verified: true, committed: true });
    expect(phaseOnDisk()).toBe("arch-approved");
    expect(headSubject()).toBe(`docs(backlog): mark ${STORY} as arch-approved`);
    expect(noteStatus()).toBe("");
    expect(h.emit.mock.calls.filter(([event]) => event === "story.phase.changed")).toEqual([
      ["story.phase.changed", PROJECT_ID, { storyId: STORY, from: "executing", to: "arch-approved", reason: "plan_review_failed" }],
    ]);
    expect(h.advanceStateOnResult.mock.calls).toEqual([[TOKEN, "plan.failed"]]);
  }, TEST_TIMEOUT);

  it("after a failed review the committed phase admits a re-plan while the failed run's plan.json is on disk", async () => {
    seedNote("executing", { approved: true });
    const runDir = writeRun();
    await review({ verdict: false });
    expect(fs.existsSync(path.join(runDir, "plan.json"))).toBe(true);
    expect(fs.existsSync(path.join(runDir, "exec-state.json"))).toBe(false);
    expect(phaseOnDisk()).not.toBe(PHASE_GATE_EXEC);
    expect(PLANNABLE_PHASES).toContain(phaseOnDisk());
    expect(noteStatus()).toBe("");
  }, TEST_TIMEOUT);

  it("a failed review resets an executing story with no approved arch_verdict to ready, not arch-approved", async () => {
    seedNote("executing", { approved: false });
    writeRun();
    const p = await review({ verdict: false });
    expect(p.ok).toBe(false);
    expect(p.phaseReset).toMatchObject({ attempted: true, ok: true, from: "executing", to: "ready", verified: true, committed: true });
    expect(phaseOnDisk()).toBe("ready");
    expect(headSubject()).toBe(`docs(backlog): mark ${STORY} as ready`);
    expect(noteStatus()).toBe("");
    expect(PLANNABLE_PHASES).toContain("ready");
  }, TEST_TIMEOUT);

  it("a failed review leaves an executing story whose run holds exec-state.json unchanged and reports run_consumed_by_exec", async () => {
    seedNote("executing", { approved: true });
    const runDir = writeRun();
    fs.writeFileSync(path.join(runDir, "exec-state.json"), JSON.stringify({ status: "running" }));
    const before = commitCount();
    const p = await review({ verdict: false });
    expect(p.ok).toBe(false);
    expect(p.phaseReset).toEqual({ attempted: false, ok: true, from: "executing", to: "executing", skipped: "run_consumed_by_exec" });
    expect(phaseOnDisk()).toBe("executing");
    expect(commitCount()).toBe(before);
  }, TEST_TIMEOUT);

  it("a passing review advances an approved arch-approved story to executing, verified on disk and committed before the governor transition", async () => {
    seedNote("arch-approved", { approved: true });
    writeRun();
    const atTransition = [];
    h.advanceStateOnResult.mockImplementation((token, key) => {
      atTransition.push([key, phaseOnDisk(), noteStatus()]);
      return { transitioned: false };
    });
    const p = await review({ verdict: true });
    expect(p.ok).toBe(true);
    expect(p.phaseWrite).toMatchObject({ ok: true, attempted: true, from: "arch-approved", to: "executing", verified: true, committed: true });
    expect(phaseOnDisk()).toBe(PHASE_GATE_EXEC);
    expect(headSubject()).toBe(`docs(backlog): mark ${STORY} as executing`);
    expect(atTransition).toEqual([["plan.ok", PHASE_GATE_EXEC, ""]]);
  }, TEST_TIMEOUT);

  it("a passing review whose executing write is not ok returns phase_write_failed and advances plan.failed", async () => {
    seedNote("released", { approved: true });
    writeRun();
    const before = commitCount();
    const p = await review({ verdict: true });
    expect(p.ok).toBe(false);
    expect(p.status).toBe("phase_write_failed");
    expect(p.phaseWrite).toMatchObject({ ok: false, to: "executing", rejected: true, error: "phase_immutable" });
    expect(p).not.toHaveProperty("phaseReset");
    expect(h.advanceStateOnResult.mock.calls).toEqual([[TOKEN, "plan.failed"]]);
    expect(phaseOnDisk()).toBe("released");
    expect(commitCount()).toBe(before);
  }, TEST_TIMEOUT);

  it("the pending-marker done-ok branch writes no story phase before reviewPlan runs", async () => {
    seedNote("arch-approved", { approved: true });
    writeRun();
    const marker = {
      planKey: `${PROJECT_ID}:${STORY}`, projectId: PROJECT_ID, problemId: STORY, startedAt: Date.now() - 5_000, pid: 4242, runId: "pfv-run",
      ...buildMarkerUpdate({ ok: true, problemId: STORY }), resultRunId: "pfv-run",
    };
    const helpers = makeHelpers({ readPendingPlanMarker: vi.fn(() => marker) });
    const atReview = [];
    const before = commitCount();
    const p = await review({ verdict: false, helpers, onReview: () => atReview.push(phaseOnDisk()) });
    expect(atReview).toEqual(["arch-approved"]);
    expect(helpers.removePendingPlanMarker.mock.calls).toEqual([[h.root]]);
    expect(p.ok).toBe(false);
    expect(p).not.toHaveProperty("phaseReset");
    expect(phaseOnDisk()).toBe("arch-approved");
    expect(commitCount()).toBe(before);
  }, TEST_TIMEOUT);

  it("a passing review never moves a planned story with no arch_verdict to executing, on a second review too", async () => {
    seedNote("planned", { approved: false });
    writeRun();
    const before = commitCount();
    const first = await review({ verdict: true });
    const second = await review({ verdict: true });
    const skipped = { ok: true, attempted: false, from: "planned", to: "planned", skipped: "no_arch_approval" };
    expect(first.phaseWrite).toEqual(skipped);
    expect(second.phaseWrite).toEqual(skipped);
    expect([first.ok, second.ok]).toEqual([true, true]);
    expect(phaseOnDisk()).toBe("planned");
    expect(commitCount()).toBe(before);
    expect(h.advanceStateOnResult.mock.calls).toEqual([[TOKEN, "plan.ok"], [TOKEN, "plan.ok"]]);
  }, TEST_TIMEOUT);

  it("an absent story note leaves the verdict unchanged and reports story_note_absent on a pass and on a failure", async () => {
    writeRun(ABSENT);
    const before = commitCount();
    const passed = await review({ problemId: ABSENT, verdict: true });
    const failed = await review({ problemId: ABSENT, verdict: false });
    expect(passed.ok).toBe(true);
    expect(passed.phaseWrite).toEqual({ ok: true, attempted: false, from: null, to: null, skipped: "story_note_absent" });
    expect(failed.ok).toBe(false);
    expect(failed.phaseReset).toEqual({ attempted: false, ok: true, from: null, to: null, skipped: "story_note_absent" });
    expect(h.advanceStateOnResult.mock.calls).toEqual([[TOKEN, "plan.ok"], [TOKEN, "plan.failed"]]);
    expect(fs.existsSync(notePath(ABSENT))).toBe(false);
    expect(commitCount()).toBe(before);
  }, TEST_TIMEOUT);

  it("a story note that exists but cannot be read fails a passing review with phase_write_failed", async () => {
    // A directory at the note path: it exists, and reading it throws.
    fs.mkdirSync(notePath(), { recursive: true });
    writeRun();
    const p = await review({ verdict: true });
    expect(p.ok).toBe(false);
    expect(p.status).toBe("phase_write_failed");
    expect(p.phaseWrite).toMatchObject({ ok: false, attempted: false, to: "executing" });
    expect(p.phaseWrite.error).toMatch(/^phase read failed: /);
    expect(h.advanceStateOnResult.mock.calls).toEqual([[TOKEN, "plan.failed"]]);
  }, TEST_TIMEOUT);

  it("a review identified by label, or unidentified (latest run), resets the story the reviewed plan names", async () => {
    seedNote("executing", { approved: true });
    writeRun();
    const byLabel = await review({ verdict: false, callArgs: { projectId: PROJECT_ID, label: STORY } });
    expect(byLabel.phaseReset).toMatchObject({ attempted: true, ok: true, from: "executing", to: "arch-approved", verified: true, committed: true });
    expect(phaseOnDisk()).toBe("arch-approved");
    seedNote("executing", { approved: true });
    const latest = await review({ verdict: false, callArgs: { projectId: PROJECT_ID } });
    expect(latest.phaseReset).toMatchObject({ attempted: true, ok: true, from: "executing", to: "arch-approved", verified: true, committed: true });
    expect(phaseOnDisk()).toBe("arch-approved");
    expect(headSubject()).toBe(`docs(backlog): mark ${STORY} as arch-approved`);
    expect(noteStatus()).toBe("");
    expect(h.advanceStateOnResult.mock.calls).toEqual([[TOKEN, "plan.failed"], [TOKEN, "plan.failed"]]);
  }, TEST_TIMEOUT);

  it("a failed review whose reset commit fails reports committed false with the commit error and logs it", async () => {
    seedNote("executing", { approved: true });
    writeRun();
    const hooksDir = path.join(h.root, ".git", "hooks");
    fs.mkdirSync(hooksDir, { recursive: true });
    fs.writeFileSync(path.join(hooksDir, "pre-commit"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const p = await review({ verdict: false });
      expect(p.ok).toBe(false);
      expect(p.phaseReset).toMatchObject({ attempted: true, ok: true, from: "executing", to: "arch-approved", verified: true, committed: false });
      expect(p.phaseReset.commitError).toMatchObject({ status: 1 });
      expect(p.phaseReset.commitError.command).toMatch(/^git commit /);
      expect(phaseOnDisk()).toBe("arch-approved");
      expect(headSubject()).toBe(`fixture: seed ${STORY} at executing`);
      const logged = errSpy.mock.calls
        .map(([line]) => String(line))
        .filter((line) => line.startsWith(`[rks.plan_review] phase reset commit FAILED for ${STORY}: `));
      expect(logged).toHaveLength(1);
    } finally {
      errSpy.mockRestore();
    }
  }, TEST_TIMEOUT);

  it("a failed review whose story note cannot be read reports phaseReset ok false and logs it", async () => {
    // A directory at the note path: it exists, and reading it throws.
    fs.mkdirSync(notePath(), { recursive: true });
    writeRun();
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const p = await review({ verdict: false });
      expect(p.ok).toBe(false);
      expect(p.phaseReset).toMatchObject({ attempted: false, ok: false, from: null, to: null });
      expect(p.phaseReset.error).toMatch(/^phase read failed: /);
      expect(h.advanceStateOnResult.mock.calls).toEqual([[TOKEN, "plan.failed"]]);
      const logged = errSpy.mock.calls
        .map(([line]) => String(line))
        .filter((line) => line.startsWith(`[rks.plan_review] phase reset FAILED for ${STORY}: `));
      expect(logged).toHaveLength(1);
    } finally {
      errSpy.mockRestore();
    }
  }, TEST_TIMEOUT);
});
