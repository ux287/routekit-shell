/**
 * backlog.fix.pending-plan-marker-liveness-expiry
 *
 * Pure pending-plan marker helpers in plan-marker.mjs: read-time expiry (decidePendingPlanMarker),
 * worker liveness with the PID-reuse ceiling (isPendingPlanWorkerLive) and story attribution
 * (pendingPlanMarkerAppliesTo). Plus source wiring checks on server.mjs readPendingPlanMarker and
 * on the rks_plan_review handler imports. Handler behavior is in tests/unit/server-handler-planner.test.mjs.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it, expect, vi } from "vitest";
import { readServerSurfaceSource } from "../_helpers/server-source.mjs";
import {
  PENDING_PLAN_LIVE_CEILING_MS,
  decidePendingPlanMarker,
  isPastLiveCeiling,
  isPendingPlanWorkerLive,
  pendingPlanMarkerAppliesTo,
} from "../../packages/mcp-rks/src/server/plan-marker.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const PLANNER_HANDLER = path.join(REPO_ROOT, "packages/mcp-rks/src/server/handlers/planner.mjs");

const MIN = 60_000;
const MAX_AGE = 5 * MIN;
const CEIL = PENDING_PLAN_LIVE_CEILING_MS;
const NOW = 1_800_000_000_000;
const STORY = "backlog.fix.x";
const BASE = { planKey: "p:x", projectId: "p", problemId: STORY };
const aged = (ms, extra = {}) => ({ ...BASE, startedAt: NOW - ms, ...extra });
const decide = (marker) => decidePendingPlanMarker(marker, { now: NOW, maxAgeMs: MAX_AGE });
const live = (marker, isAlive) => isPendingPlanWorkerLive(marker, { now: NOW, isAlive, liveCeilingMs: CEIL });

describe("pending-plan marker helpers exports and purity", () => {
  it("exports a 60-minute PENDING_PLAN_LIVE_CEILING_MS and the three helper functions", () => {
    expect(PENDING_PLAN_LIVE_CEILING_MS).toBe(3_600_000);
    expect(typeof decidePendingPlanMarker).toBe("function");
    expect(typeof isPendingPlanWorkerLive).toBe("function");
    expect(typeof pendingPlanMarkerAppliesTo).toBe("function");
  });

  it("performs no process, fs or clock access and does not mutate a frozen marker", () => {
    const sources = [decidePendingPlanMarker, isPendingPlanWorkerLive, pendingPlanMarkerAppliesTo].map((fn) => fn.toString());
    const impure = sources.filter((s) => /\bprocess\./.test(s) || /\bfs\./.test(s) || /Date\.now\(/.test(s));
    expect(impure).toEqual([]);
    const marker = Object.freeze(aged(6 * MIN, { pid: 4242 }));
    const before = { ...marker };
    expect(decide(marker)).toBe("keep");
    expect(live(marker, () => true)).toBe(true);
    expect(pendingPlanMarkerAppliesTo(marker, { projectId: "p", problemId: STORY })).toBe(true);
    expect(marker).toEqual(before);
  });
});

describe("decidePendingPlanMarker", () => {
  it("keeps a done ok:true marker older than 5 minutes", () => {
    expect(decide(aged(6 * MIN, { pid: 4242, done: true, ok: true }))).toBe("keep");
    expect(decide(aged(6 * MIN, { done: true, ok: true }))).toBe("keep");
  });

  it("keeps a done ok:false marker older than the live ceiling", () => {
    expect(decide(aged(CEIL + MIN, { pid: 4242, done: true, ok: false, error: "boom" }))).toBe("keep");
    expect(decide(aged(CEIL + MIN, { done: true, ok: false, error: "boom" }))).toBe("keep");
  });

  it("keeps a not-done marker with a pid at any age without a liveness probe", () => {
    expect(decide(aged(6 * MIN, { pid: 4242 }))).toBe("keep");
    expect(decide(aged(CEIL + MIN, { pid: 4242 }))).toBe("keep");
    expect(decidePendingPlanMarker.toString()).not.toMatch(/isAlive|liveCeilingMs/);
  });

  it("expires a not-done marker with no pid older than maxAgeMs", () => {
    expect(decide(aged(MAX_AGE + MIN))).toBe("expire");
    expect(decide(aged(MAX_AGE + 1))).toBe("expire");
  });

  it("keeps a not-done marker with no pid younger than maxAgeMs", () => {
    expect(decide(aged(MIN))).toBe("keep");
    expect(decide(aged(MAX_AGE - 1))).toBe("keep");
  });
});

describe("isPendingPlanWorkerLive", () => {
  it("is true for a pid below the ceiling that isAlive reports alive and probes that pid once", () => {
    const isAlive = vi.fn(() => true);
    expect(live(aged(6 * MIN, { pid: 4242 }), isAlive)).toBe(true);
    expect(isAlive.mock.calls).toEqual([[4242]]);
  });

  it("is false for a pid below the ceiling that isAlive reports dead", () => {
    const isAlive = vi.fn(() => false);
    expect(live(aged(6 * MIN, { pid: 4242 }), isAlive)).toBe(false);
    expect(isAlive.mock.calls).toEqual([[4242]]);
  });

  it("is false without probing when the marker age is at or past the ceiling", () => {
    const isAlive = vi.fn(() => true);
    expect(live(aged(CEIL, { pid: 4242 }), isAlive)).toBe(false);
    expect(live(aged(CEIL + MIN, { pid: 4242 }), isAlive)).toBe(false);
    expect(isAlive).not.toHaveBeenCalled();
  });

  it("is false without probing when the marker has no pid", () => {
    const isAlive = vi.fn(() => true);
    expect(live(aged(MIN), isAlive)).toBe(false);
    expect(isAlive).not.toHaveBeenCalled();
  });
});

// backlog.fix.pending-plan-live-ceiling-ssot
describe("isPastLiveCeiling", () => {
  const past = (marker) => isPastLiveCeiling(marker, { now: NOW, liveCeilingMs: CEIL });

  it("is false for a marker with no pid and for a null or undefined marker", () => {
    expect(past(aged(CEIL + MIN))).toBe(false);
    expect(past(aged(CEIL + MIN, { pid: 0 }))).toBe(false);
    expect(past(null)).toBe(false);
    expect(past(undefined)).toBe(false);
  });

  it("is false below the ceiling and true exactly at and past it", () => {
    expect(past(aged(CEIL - 1, { pid: 4242 }))).toBe(false);
    expect(past(aged(CEIL, { pid: 4242 }))).toBe(true);
    expect(past(aged(CEIL + MIN, { pid: 4242 }))).toBe(true);
  });

  it("is pure: no process, fs or clock access", () => {
    const s = isPastLiveCeiling.toString();
    expect(s).not.toMatch(/\bprocess\./);
    expect(s).not.toMatch(/\bfs\./);
    expect(s).not.toMatch(/Date\.now\(/);
  });
});

describe("isPendingPlanWorkerLive delegates the ceiling", () => {
  it("contains no inline age arithmetic and calls isPastLiveCeiling", () => {
    const s = isPendingPlanWorkerLive.toString();
    expect(s).not.toContain("now - marker.startedAt");
    expect(s).toContain("isPastLiveCeiling(");
  });
});

describe("pendingPlanMarkerAppliesTo", () => {
  it("requires a matching problemId when the review names one", () => {
    expect(pendingPlanMarkerAppliesTo(aged(MIN), { projectId: "p", problemId: STORY })).toBe(true);
    expect(pendingPlanMarkerAppliesTo(aged(MIN), { projectId: "p", problemId: "backlog.fix.other" })).toBe(false);
    expect(pendingPlanMarkerAppliesTo(aged(MIN, { problemId: undefined }), { projectId: "p", problemId: STORY })).toBe(false);
    expect(pendingPlanMarkerAppliesTo(aged(MIN), { projectId: "q", problemId: STORY })).toBe(false);
  });

  it("matches on projectId alone when the review names no problemId", () => {
    expect(pendingPlanMarkerAppliesTo(aged(MIN), { projectId: "p" })).toBe(true);
    expect(pendingPlanMarkerAppliesTo(aged(MIN), { projectId: "p", problemId: null })).toBe(true);
    expect(pendingPlanMarkerAppliesTo(aged(MIN), { projectId: "p", problemId: "" })).toBe(true);
    expect(pendingPlanMarkerAppliesTo(aged(MIN, { problemId: undefined }), { projectId: "p" })).toBe(true);
    expect(pendingPlanMarkerAppliesTo(aged(MIN), { projectId: "q" })).toBe(false);
  });
});

describe("server.mjs readPendingPlanMarker wiring", () => {
  const src = readServerSurfaceSource();
  const start = src.indexOf("function readPendingPlanMarker(");
  const end = src.indexOf("function removePendingPlanMarker(", start);
  const body = start === -1 || end === -1 ? "" : src.slice(start, end);

  it("imports decidePendingPlanMarker from ./server/plan-marker.mjs", () => {
    expect(src).toMatch(/import \{[^}]*decidePendingPlanMarker[^}]*\} from "\.\/server\/plan-marker\.mjs"/);
    expect(src).toMatch(/import \{[^}]*buildPendingPlanMarker[^}]*\} from "\.\/server\/plan-marker\.mjs"/);
  });

  it("delegates expiry to decidePendingPlanMarker with Date.now() and PENDING_PLAN_MAX_AGE_MS and no liveness probe", () => {
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    expect(body).toMatch(/decidePendingPlanMarker\(/);
    expect(body).toContain("Date.now()");
    expect(body).toContain("PENDING_PLAN_MAX_AGE_MS");
    expect(body).toMatch(/["']expire["']/);
    expect(body).not.toContain("isProcessAlive");
    expect(body).not.toContain("Date.now() - data.startedAt > PENDING_PLAN_MAX_AGE_MS");
  });
});

describe("rks_plan_review handler wiring", () => {
  const src = fs.readFileSync(PLANNER_HANDLER, "utf8");

  it("imports the liveness and attribution helpers from ../plan-marker.mjs and drops the inline checks", () => {
    expect(src).toMatch(/import \{[^}]*isPendingPlanWorkerLive[^}]*\} from "\.\.\/plan-marker\.mjs"/);
    expect(src).toMatch(/import \{[^}]*pendingPlanMarkerAppliesTo[^}]*\} from "\.\.\/plan-marker\.mjs"/);
    expect(src).toMatch(/import \{[^}]*PENDING_PLAN_LIVE_CEILING_MS[^}]*\} from "\.\.\/plan-marker\.mjs"/);
    expect(src).not.toContain("marker.pid && isProcessAlive(marker.pid)");
    expect(src).not.toContain("marker.projectId === input.projectId");
  });

  it("computes liveCeilingExceeded through isPastLiveCeiling imported from ../plan-marker.mjs", () => {
    expect(src).toMatch(/import \{[^}]*isPastLiveCeiling[^}]*\} from "\.\.\/plan-marker\.mjs"/);
    expect(src).toMatch(/const liveCeilingExceeded = isPastLiveCeiling\(/);
    expect(src).not.toContain("Date.now() - marker.startedAt) >= PENDING_PLAN_LIVE_CEILING_MS");
  });
});
