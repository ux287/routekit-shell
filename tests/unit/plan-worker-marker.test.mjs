/**
 * backlog.fix.plan-exec-start-phase-write-durability — plan-worker completion marker.
 *
 * MIGRATED from packages/mcp-rks/src/server/__tests__/plan-worker-marker.test.mjs, which
 * NO vitest tier collected (all configs include only `tests/**`) and which used node:test
 * rather than vitest — it had never run. Worse, it asserted against a local SIMULATION of
 * the marker write rather than the real code, and that simulation had already drifted: its
 * own header cited "plan-worker.mjs lines 105-118" for code that had moved to :122-137.
 *
 * This imports the REAL buildMarkerUpdate that bin/plan-worker.mjs calls, so it cannot
 * pass while the shipped path is broken.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  buildMarkerUpdate,
  buildPendingPlanMarker,
  isPendingPlanMarkerOwnedBy,
  applyOwnedMarkerUpdate,
  writeOwnedPendingPlanMarkerUpdate,
  isOwnedDoneResult,
} from "../../packages/mcp-rks/src/server/plan-marker.mjs";
import { classifyMarkerFailure } from "../../packages/mcp-rks/src/server/failure-classification.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

describe("buildMarkerUpdate", () => {
  it("marks a successful run done and ok", () => {
    const m = buildMarkerUpdate({ ok: true, problemId: "backlog.x" }, { now: 111 });
    expect(m).toMatchObject({ done: true, ok: true, completedAt: 111, problemId: "backlog.x" });
  });

  it("preserves structured failure context so plan_review can relay it", () => {
    const m = buildMarkerUpdate({
      ok: false,
      error: "boom",
      errors: ["e1"],
      issues: [{ check: "x" }],
      warnings: [{ check: "w" }],
      hint: "try refine",
      workflow: "plan",
      status: "refinement_required",
      reason: "has_note_steps",
      suggestions: [{ type: "s" }],
    });

    expect(m.ok).toBe(false);
    for (const k of ["error", "errors", "issues", "warnings", "hint", "workflow", "status", "reason", "suggestions"]) {
      expect(m, `failure field ${k} lost at the async boundary`).toHaveProperty(k);
    }
  });

  it("does not smuggle failure fields onto a successful run", () => {
    const m = buildMarkerUpdate({ ok: true, error: "should not appear", status: "nope" });
    expect(m.error).toBeUndefined();
    expect(m.status).toBeUndefined();
  });

  it("carries phaseWrite on the SUCCESS path — the parent net keys on it", () => {
    // The parent-side durability net needs to know whether the detached worker's
    // arch-approved → executing write actually landed. If phaseWrite only rode the
    // failure path it would never reach the parent on the run that matters.
    const m = buildMarkerUpdate({
      ok: true,
      problemId: "backlog.x",
      phaseWrite: { attempted: true, ok: true, from: "arch-approved", to: "executing", verified: true },
    });
    expect(m.phaseWrite).toEqual({
      attempted: true, ok: true, from: "arch-approved", to: "executing", verified: true,
    });
  });

  it("carries phaseWrite on the failure path too", () => {
    const m = buildMarkerUpdate({
      ok: false, status: "phase_write_failed",
      phaseWrite: { attempted: true, from: "arch-approved", to: "executing", error: "phase_write_not_observed" },
    });
    expect(m.phaseWrite.error).toBe("phase_write_not_observed");
    expect(m.status).toBe("phase_write_failed");
  });
});

// backlog.fix.plan-failed-worker-terminals-carry-no-failureclass
describe("failureClass crosses the marker boundary", () => {
  it("a failing result keeps its stamped failureClass", () => {
    const m = buildMarkerUpdate({ ok: false, failureClass: "output_invalid", reason: "x" });
    expect(m.failureClass).toBe("output_invalid");
  });

  it("a successful result never carries failureClass", () => {
    const m = buildMarkerUpdate({ ok: true, failureClass: "output_invalid" });
    expect(m.failureClass).toBeUndefined();
  });

  it("null or undefined failureClass adds no key", () => {
    expect(buildMarkerUpdate({ ok: false, failureClass: null })).not.toHaveProperty("failureClass");
    expect(buildMarkerUpdate({ ok: false, failureClass: undefined })).not.toHaveProperty("failureClass");
  });

  it("the stamp survives the marker and wins over re-derivation", () => {
    const marker = buildMarkerUpdate({
      ok: false, status: "refinement_required", reason: "stale_edits", failureClass: "structural",
    });
    expect(classifyMarkerFailure(marker).failureClass).toBe("structural");
  });
});

// backlog.fix.plan-worker-run-isolation
describe("plan worker run isolation", () => {
  const RUN_A = "run-a-0000";
  const RUN_B = "run-b-1111";
  const launched = (runId) => buildPendingPlanMarker({ planKey: "p:backlog.x", projectId: "p", problemId: "backlog.x", startedAt: 1000, pid: 4242, workerLogPath: "/x.log", runId });
  let dir;
  let markerPath;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "rks-pwri-"));
    markerPath = path.join(dir, "pending-plan.json");
  });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  it("PWRI-3 ownership predicate accepts only the marker's own run identity", () => {
    expect(isPendingPlanMarkerOwnedBy(launched(RUN_A), RUN_A)).toBe(true);
    expect(isPendingPlanMarkerOwnedBy(launched(RUN_B), RUN_A)).toBe(false);
    expect(isPendingPlanMarkerOwnedBy(null, RUN_A)).toBe(false);
    expect(isPendingPlanMarkerOwnedBy(undefined, RUN_A)).toBe(false);
    const { runId, ...noRun } = launched(RUN_A);
    expect(isPendingPlanMarkerOwnedBy(noRun, RUN_A)).toBe(false);
    expect(isPendingPlanMarkerOwnedBy(launched(null), null)).toBe(false);
    expect(isPendingPlanMarkerOwnedBy({ ...noRun, runId: "" }, "")).toBe(false);
    const src = isPendingPlanMarkerOwnedBy.toString();
    expect(src).not.toMatch(/\bprocess\./);
    expect(src).not.toMatch(/\bfs\./);
    expect(src).not.toMatch(/Date\.now\(/);
  });

  it("PWRI-4 a superseded write leaves another run's marker file byte-identical", () => {
    fs.writeFileSync(markerPath, JSON.stringify(launched(RUN_B), null, 2));
    const before = fs.readFileSync(markerPath);
    const update = buildMarkerUpdate({ ok: false, reason: "llm_timeout", error: "LLM request timed out after 900000ms" }, { now: 2000 });
    const res = writeOwnedPendingPlanMarkerUpdate(markerPath, RUN_A, update);
    expect(res).toEqual({ outcome: "superseded", runId: RUN_A, markerRunId: RUN_B });
    expect(fs.readFileSync(markerPath).equals(before)).toBe(true);
    // The pure step agrees and proposes no write.
    expect(applyOwnedMarkerUpdate(launched(RUN_B), RUN_A, update)).toEqual({ owned: false, markerRunId: RUN_B, next: null });
  });

  it("PWRI-5 an owning write merges the done result into its own marker", () => {
    fs.writeFileSync(markerPath, JSON.stringify(launched(RUN_A), null, 2));
    const update = buildMarkerUpdate({ ok: false, reason: "llm_timeout", error: "boom" }, { now: 2000 });
    const res = writeOwnedPendingPlanMarkerUpdate(markerPath, RUN_A, update);
    expect(res).toEqual({ outcome: "written", runId: RUN_A, markerRunId: RUN_A });
    const onDisk = JSON.parse(fs.readFileSync(markerPath, "utf8"));
    expect(onDisk).toEqual({ ...launched(RUN_A), ...update, resultRunId: RUN_A });
    expect(onDisk.workerLogPath).toBe("/x.log");
    expect(isOwnedDoneResult(onDisk)).toBe(true);
    // No marker file: nothing is created.
    fs.rmSync(markerPath);
    expect(writeOwnedPendingPlanMarkerUpdate(markerPath, RUN_A, update)).toEqual({ outcome: "no_marker", runId: RUN_A, markerRunId: null });
    expect(fs.existsSync(markerPath)).toBe(false);
  });

  it("PWRI-14 a non-worker done record written through the shared helper carries resultRunId and passes isOwnedDoneResult", () => {
    fs.writeFileSync(markerPath, JSON.stringify(launched(RUN_A), null, 2));
    const res = writeOwnedPendingPlanMarkerUpdate(markerPath, RUN_A, { done: true, ok: false, failureClass: "session_ended", completedAt: 3000 });
    expect(res.outcome).toBe("written");
    const onDisk = JSON.parse(fs.readFileSync(markerPath, "utf8"));
    expect(onDisk.resultRunId).toBe(onDisk.runId);
    expect(onDisk.resultRunId).toBe(RUN_A);
    expect(isOwnedDoneResult(onDisk)).toBe(true);
    const { resultRunId, ...unstamped } = onDisk;
    expect(isOwnedDoneResult(unstamped)).toBe(false);
    expect(isOwnedDoneResult({ ...onDisk, resultRunId: RUN_B })).toBe(false);
    // A progress write through the helper (no done flag) is not a done result.
    expect(isOwnedDoneResult({ ...launched(RUN_A), resultRunId: RUN_A })).toBe(false);
    expect(isOwnedDoneResult(null)).toBe(false);
  });
});

describe("the worker actually uses the shared helper", () => {
  it("PWRI-6 superseded writes are logged as plan-worker superseded and emitted as telemetry", () => {
    const src = fs.readFileSync(path.join(ROOT, "packages/mcp-rks/bin/plan-worker.mjs"), "utf8");
    expect(src).toMatch(/import \{[^}]*writeOwnedPendingPlanMarkerUpdate[^}]*\} from '\.\.\/src\/server\/plan-marker\.mjs'/);
    expect(src).toContain("params._runId");
    const start = src.indexOf("function updateMarker(");
    expect(start).toBeGreaterThan(-1);
    const body = src.slice(start, src.indexOf("\n}\n", start));
    expect(body).toContain("writeOwnedPendingPlanMarkerUpdate(markerPath, runId, updates)");
    // The unchecked read-merge-write is gone.
    expect(body).not.toContain("fs.writeFileSync(markerPath");
    expect(body).toContain("'superseded'");
    expect(body).toMatch(/console\.error\(`\[plan-worker\] superseded[^`]*\$\{written\.markerRunId\}[^`]*\$\{written\.runId\}/);
    expect(body).toMatch(/emitTelemetry\('plan\.worker\.superseded', \{[^}]*runId: written\.runId[^}]*markerRunId: written\.markerRunId/);
    // Success and crash paths both write through updateMarker.
    const afterDef = src.slice(start + body.length);
    expect(afterDef.match(/updateMarker\(/g)?.length).toBe(2);
  });


  it("bin/plan-worker.mjs calls buildMarkerUpdate rather than rebuilding the shape", () => {
    // Anti-vacuity guard. Without this the helper could be perfect and unused, which is
    // precisely the state the migrated simulation was in.
    const src = fs.readFileSync(path.join(ROOT, "packages/mcp-rks/bin/plan-worker.mjs"), "utf8");
    expect(src).toContain("buildMarkerUpdate");
    expect(src).toContain("plan-marker.mjs");
    // The inlined re-implementation must be gone, not merely bypassed.
    expect(src).not.toContain("if (res.suggestions) markerUpdate.suggestions");
  });

  it("the dead colocated spec that no tier collected is gone", () => {
    const dead = path.join(ROOT, "packages/mcp-rks/src/server/__tests__/plan-worker-marker.test.mjs");
    expect(fs.existsSync(dead), "the uncollected duplicate must not survive alongside this file").toBe(false);
  });
});
