// backlog.feat.exec-plan-commit-linkage — AC8, AC9, AC11, AC12, AC13.
// Structural half: enumerate every non-success return in runExecToolInner and classify it with the
// real isResumablePause. Behavioral half: drive the terminal-outcome seam emitTerminalOutcome
// directly with a recording collector. This file makes no subprocess call.
import { describe, it, expect, vi, afterEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { emitTerminalOutcome } from "../../packages/mcp-rks/src/server/exec-provenance.mjs";

// AC12 carve-out: a throw before loadContext returned leaves ctx.projectRoot null. loadContext is
// replaced so runExecTool can be driven down that path without ever resolving a real project.
const { loadContextMock } = vi.hoisted(() => ({ loadContextMock: vi.fn() }));
vi.mock("../../packages/mcp-rks/src/server/project.mjs", async (orig) => ({ ...(await orig()), loadContext: loadContextMock }));

import { isResumablePause, resolveTerminalCollector, runExecTool } from "../../packages/mcp-rks/src/server/exec.mjs";

const REPO_ROOT = path.resolve(fileURLToPath(new URL("../../", import.meta.url)));
const EXEC_SRC = fs.readFileSync(path.join(REPO_ROOT, "packages/mcp-rks/src/server/exec.mjs"), "utf8");
const PROV_SRC = fs.readFileSync(path.join(REPO_ROOT, "packages/mcp-rks/src/server/exec-provenance.mjs"), "utf8");
const RUNNER_SRC = fs.readFileSync(path.join(REPO_ROOT, "packages/mcp-rks/src/server/test-runner.mjs"), "utf8");

/** Index of the brace that closes the one opening at `open` (skips comments and string/template contents). */
function matchBrace(src, open) {
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    const ch = src[i];
    if (ch === "/" && src[i + 1] === "/") {
      i = src.indexOf("\n", i);
      continue;
    }
    if (ch === "/" && src[i + 1] === "*") {
      i = src.indexOf("*/", i) + 1;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      i = src.indexOf(ch, i + 1);
      continue;
    }
    if (ch === "{" || ch === "(" || ch === "[") depth++;
    else if (ch === "}" || ch === ")" || ch === "]") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

// The function is bounded by the next top-level declaration (runApplyTool), and its body ends at
// the last column-0 closing brace before it.
const INNER_START = EXEC_SRC.indexOf("async function runExecToolInner(");
const INNER_BODY_OPEN = EXEC_SRC.indexOf(") {", EXEC_SRC.indexOf("}, ctx)", INNER_START)) + 2;
const INNER_END = EXEC_SRC.lastIndexOf("\n}", EXEC_SRC.indexOf("\nasync function runApplyTool(", INNER_START)) + 1;
const INNER = EXEC_SRC.slice(INNER_BODY_OPEN, INNER_END + 1);

/** Every `return` statement in runExecToolInner, with the returned expression's text. */
function enumerateReturns(body) {
  const out = [];
  const re = /\breturn\b\s*/g;
  let m;
  while ((m = re.exec(body)) !== null) {
    const at = m.index + m[0].length;
    if (body[at] === "{") {
      const close = matchBrace(body, at);
      out.push({ kind: "object", text: body.slice(at, close + 1), index: m.index });
    } else {
      const semi = body.indexOf(";", at);
      out.push({ kind: "expr", text: body.slice(at, semi).trim(), index: m.index });
    }
  }
  return out;
}

/** The checkForIncompletePreviousStory blocked reason, read from source (not restated). */
const INCOMPLETE_FN = EXEC_SRC.slice(EXEC_SRC.indexOf("async function checkForIncompletePreviousStory("), EXEC_SRC.indexOf("export function compareGitAnchors("));
const INCOMPLETE_REASON = /blocked:\s*true,\s*reason:\s*"([^"]+)"/.exec(INCOMPLETE_FN)?.[1];

/**
 * Build the synthetic result a return produces, from its literal fields, so the REAL
 * isResumablePause classifies it. null = a success return (ok: true, or the dry-run preview).
 */
function syntheticResult(ret) {
  if (ret.kind === "expr") {
    if (ret.text === "baseline.refusal") return { ok: false, reason: "baseline_failed" };
    if (ret.text === "applyResult") return { ok: false, error: "exec.diverged" };
    return undefined; // unknown expression: neither class
  }
  const t = ret.text;
  // Only the TOP-LEVEL keys matter; nested objects in these returns carry no ok/status/reason.
  if (/^\{\s*ok:\s*true\b/.test(t) || /\bok:\s*true,/.test(t)) return null;
  if (!/\bok:\s*false\b/.test(t)) {
    if (/status:\s*"dry_run"/.test(t)) return null;
    return undefined;
  }
  const lit = (k) => new RegExp(`\\b${k}:\\s*["']([^"']+)["']`).exec(t)?.[1];
  const result = { ok: false };
  const status = lit("status");
  if (status) result.status = status;
  let reason = lit("reason");
  if (!reason && /\breason:\s*incompleteCheck\.reason\b/.test(t)) reason = INCOMPLETE_REASON;
  if (reason) result.reason = reason;
  const error = lit("error");
  if (error) result.error = error;
  return result;
}

function classify(ret) {
  const r = syntheticResult(ret);
  if (r === null) return "success";
  if (r === undefined) return "unclassified";
  return isResumablePause(r) ? "paused" : "failed";
}

/** Comments removed (block and line), so a `return` mentioned in prose is never enumerated. */
const stripComments = (src) => src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`\\])\/\/[^\n]*/g, "$1");
const RETURNS = enumerateReturns(stripComments(INNER));
const CLASSIFIED = RETURNS.map((r) => ({ ...r, cls: classify(r), synthetic: syntheticResult(r) }));
const NON_SUCCESS = CLASSIFIED.filter((r) => r.cls !== "success");

describe("every non-success return in runExecToolInner is classified failed or paused (AC9)", () => {
  it("the enumeration instrument is live (it finds returns, a success return, and the function bounds)", () => {
    expect(INNER_START).toBeGreaterThan(-1);
    expect(INNER_END).toBeGreaterThan(INNER_BODY_OPEN);
    expect(INNER).toContain("const collector = ensureTelemetryStorage(projectRoot);");
    // runApplyTool's divergence return is NOT inside runExecToolInner.
    expect(INNER).not.toContain("async function runApplyTool(");
    expect(CLASSIFIED.filter((r) => r.cls === "success").length).toBeGreaterThanOrEqual(2);
    expect(INCOMPLETE_REASON).toBe("incomplete_previous_story");
  });

  it("enumerates ok:false returns, returned refusals and divergence returns; pins the count per class; nothing is unclassified", () => {
    const unclassified = CLASSIFIED.filter((r) => r.cls === "unclassified").map((r) => r.text.slice(0, 120));
    expect(unclassified).toEqual([]);
    expect(NON_SUCCESS.filter((r) => r.kind === "expr").map((r) => r.text).sort()).toEqual(["applyResult", "baseline.refusal"]);
    const failed = NON_SUCCESS.filter((r) => r.cls === "failed");
    const paused = NON_SUCCESS.filter((r) => r.cls === "paused");
    expect(paused).toHaveLength(2);
    // backlog.fix.exec-test-requirements-coverage-gate added five failed-class returns, deliberately:
    // story_missing and story_unreadable (story load fails closed), skip_tests (refused before apply),
    // and the coverage gate's test_requirements_uncovered and test_requirements_unverifiable.
    // 16 -> 19, deliberately (backlog.fix.command-policy-integrity-across-runs): the capture-point
    // mismatch refusal, the post-preCommands check and the pre-commit check, each command_policy_changed.
    // 19 -> 20, deliberately (backlog.fix.exec-commit-set-protected-paths): the commit-boundary
    // check's protected_path_in_commit refusal.
    // 20 -> 21, deliberately (backlog.fix.exec-pending-ship-reported-when-commit-failed): the
    // exec_commit_failed return when the exec commit was attempted and did not land.
    // 21 -> 22, deliberately (backlog.fix.exec-refuse-plan-without-requirement-coverage-map): the
    // plan-admission plan_requirement_coverage_incomplete refusal, returned before apply.
    // 22 -> 23, deliberately (backlog.fix.stash-ref-read-error-not-absent): the
    // backup_stash_unreadable refusal after createBackup, returned before any preCommand or plan step.
    // 23 -> 24, deliberately (backlog.fix.rungit-and-backup-git-spawns-unbounded): the
    // backup_stash_timed_out refusal after createBackup, returned before any preCommand or plan step.
    // 24 -> 25, deliberately (backlog.fix.exec-stops-when-qa-review-crashes): the qa_review_failed
    // return when the QA review of the planned tests gave no verdict, returned before apply.
    // 25 -> 26, deliberately (backlog.fix.exec-staging-failure-refuses-commit): the staging_failed
    // refusal when exec's staging of commitFiles fails, returned before the commit-boundary check.
    // 26 -> 33, deliberately (backlog.feat.guard-change-refused-before-build): the guard clearance refusal, the
    // AC42 baseline refusal, the AC41 apply pre-flight refusal, the after-apply, after-fix-plan and final AC42
    // points, and the AC54 completion point.
    // 33 -> 34, deliberately (backlog.feat.offrail-scope-enforced-both-ends, AC10): the invalid_scope stop
    // when guardrailsOff refuses the story's write scope, returned before any plan step.
    // 34 -> 35, deliberately (backlog.fix.unobservable-test-file-refused-before-build): the test_file_unobservable
    // stop when guardrailsOff refuses the story's testFiles, returned before any plan step.
    // 35 -> 37, deliberately (backlog.fix.exec-verifies-what-its-commits-landed): the post-commit governance
    // refusal (protected_path_after_commit) and the post-commit AC42 guard-write refusal, each stage post_commit.
    expect(failed).toHaveLength(37);
    expect(failed.length + paused.length).toBe(NON_SUCCESS.length);
  });

  it("[command-policy-integrity] every command_policy_changed return in runExecToolInner has a literal ok false and status, classifies failed, and derives rolledBack", () => {
    const policyReturns = CLASSIFIED.filter((r) => r.kind === "object" && /command_policy_changed/.test(r.text));
    expect(policyReturns).toHaveLength(3);
    for (const r of policyReturns) {
      expect(r.text).toMatch(/\bok:\s*false\b/);
      expect(r.text).toMatch(/\bstatus:\s*"command_policy_changed"/);
      expect(r.synthetic.status).toBe("command_policy_changed");
      expect(r.cls).toBe("failed");
      expect(r.text).not.toMatch(/\brolledBack:\s*true\b/);
    }
    expect(isResumablePause({ ok: false, status: "command_policy_changed" })).toBe(false);
    expect(isResumablePause({ ok: false, error: "exec.command_policy_changed" })).toBe(false);
  });

  it("exactly the needs_approval and incomplete_previous_story returns are classified paused", () => {
    const paused = NON_SUCCESS.filter((r) => r.cls === "paused").map((r) => r.synthetic.status ?? r.synthetic.reason).sort();
    expect(paused).toEqual(["incomplete_previous_story", "needs_approval"]);
    const failedKeys = NON_SUCCESS.filter((r) => r.cls === "failed").map((r) => r.synthetic.status ?? r.synthetic.reason ?? r.synthetic.error);
    for (const k of failedKeys) expect(["needs_approval", "incomplete_previous_story"]).not.toContain(k);
  });
});

// A recording collector stands in for telemetry: emit(type, projectId, payload, options),
// startCorrelation() and flush() are recorded, so no telemetry mock escape is needed.
function recorder({ emitThrows = null, flushThrows = null } = {}) {
  const rec = {
    events: [],
    minted: [],
    flushes: 0,
    emit(type, projectId, payload, options) {
      if (emitThrows) throw new Error(emitThrows);
      rec.events.push({ type, projectId, payload, options });
    },
    startCorrelation() {
      const id = `minted-${rec.minted.length + 1}`;
      rec.minted.push(id);
      return id;
    },
    async flush() {
      rec.flushes++;
      if (flushThrows) throw new Error(flushThrows);
    },
  };
  return rec;
}

const ctxOf = (over = {}) => ({ runId: "run-1", planHash: "a".repeat(64), correlationId: "corr-1", terminalDetail: null, terminalEmitted: false, ...over });
const ofType = (rec, t) => rec.events.filter((e) => e.type === t);

describe("emitTerminalOutcome seam (behavioral)", () => {
  let errSpy;
  afterEach(() => errSpy?.mockRestore());
  const spyErr = () => { errSpy = vi.spyOn(console, "error").mockImplementation(() => {}); return errSpy; };

  it("a synthetic ok:false failure yields exactly one exec.failed (runId, planHash, reason; { correlationId } 4th arg; no resumable, no correlationId in payload) and zero exec.paused", async () => {
    const rec = recorder();
    const ctx = ctxOf();
    const out = await emitTerminalOutcome({ collector: rec, projectId: "p", ctx, result: { ok: false, status: "scope_violation_x", error: "e" }, isPause: isResumablePause });
    expect(ofType(rec, "exec.failed")).toHaveLength(1);
    expect(ofType(rec, "exec.paused")).toHaveLength(0);
    const [ev] = ofType(rec, "exec.failed");
    expect(ev.projectId).toBe("p");
    expect(ev.payload).toMatchObject({ runId: "run-1", planHash: "a".repeat(64), reason: "scope_violation_x" });
    expect(ev.payload).not.toHaveProperty("resumable");
    expect(ev.payload).not.toHaveProperty("correlationId");
    expect(ev.options).toEqual({ correlationId: "corr-1" });
    expect(out).toEqual({ event: "exec.failed", emitted: true, flushed: true, error: null });
  });

  it("reason falls back result.reason, then result.status, then result.error", async () => {
    for (const [result, reason] of [
      [{ ok: false, reason: "r1", status: "s1", error: "e1" }, "r1"],
      [{ ok: false, status: "s1", error: "e1" }, "s1"],
      [{ ok: false, error: "e1" }, "e1"],
    ]) {
      const rec = recorder();
      await emitTerminalOutcome({ collector: rec, projectId: "p", ctx: ctxOf(), result, isPause: isResumablePause });
      expect(ofType(rec, "exec.failed")[0].payload.reason).toBe(reason);
    }
  });

  it("a synthetic throw yields exactly one exec.failed with reason exec_threw: <msg>, zero exec.paused, does not throw, and leaves err.message untouched", async () => {
    const rec = recorder();
    const err = new Error("boom at step 3");
    const out = await emitTerminalOutcome({ collector: rec, projectId: "p", ctx: ctxOf(), err, isPause: isResumablePause });
    expect(ofType(rec, "exec.failed")).toHaveLength(1);
    expect(ofType(rec, "exec.paused")).toHaveLength(0);
    expect(ofType(rec, "exec.failed")[0].payload.reason).toBe("exec_threw: boom at step 3");
    expect(err.message).toBe("boom at step 3");
    expect(out.event).toBe("exec.failed");
  });

  it("ctx.terminalDetail fields are carried, its reason wins, and ctx runId/planHash override same-named detail keys", async () => {
    const rec = recorder();
    const ctx = ctxOf({ terminalDetail: { reason: "tests_exhausted", testsFailed: true, attempts: 3, runId: "detail-run", planHash: "detail-hash" } });
    await emitTerminalOutcome({ collector: rec, projectId: "p", ctx, result: { ok: false, testsFailed: true, reason: "other" }, isPause: isResumablePause });
    const [ev] = ofType(rec, "exec.failed");
    expect(ev.payload).toMatchObject({ reason: "tests_exhausted", testsFailed: true, attempts: 3, runId: "run-1", planHash: "a".repeat(64) });
    // Detail reason wins over a throw's exec_threw reason too.
    const rec2 = recorder();
    await emitTerminalOutcome({ collector: rec2, projectId: "p", ctx: ctxOf({ terminalDetail: { reason: "dirty_tree" } }), err: new Error("x"), isPause: isResumablePause });
    expect(ofType(rec2, "exec.failed")[0].payload.reason).toBe("dirty_tree");
  });

  it("durationMs is derived from ctx.execStartMs when set, else null (and a detail durationMs wins)", async () => {
    const rec = recorder();
    await emitTerminalOutcome({ collector: rec, projectId: "p", ctx: ctxOf({ execStartMs: Date.now() - 50 }), result: { ok: false, error: "e" }, isPause: isResumablePause });
    expect(ofType(rec, "exec.failed")[0].payload.durationMs).toBeGreaterThanOrEqual(0);
    const rec2 = recorder();
    await emitTerminalOutcome({ collector: rec2, projectId: "p", ctx: ctxOf(), result: { ok: false, error: "e" }, isPause: isResumablePause });
    expect(ofType(rec2, "exec.failed")[0].payload.durationMs).toBeNull();
  });

  it("AC11: a synthetic needs_approval result yields exactly one exec.paused and zero exec.failed; planHash is ctx.planHash, not the result's approval-flow planHash", async () => {
    const rec = recorder();
    const ctxHash = "c".repeat(64);
    const result = { ok: false, status: "needs_approval", planHash: "f".repeat(64), planId: "run-1" };
    const out = await emitTerminalOutcome({ collector: rec, projectId: "p", ctx: ctxOf({ planHash: ctxHash }), result, isPause: isResumablePause });
    expect(ofType(rec, "exec.paused")).toHaveLength(1);
    expect(ofType(rec, "exec.failed")).toHaveLength(0);
    const [ev] = ofType(rec, "exec.paused");
    expect(ev.payload).toEqual({ runId: "run-1", planHash: ctxHash, reason: "needs_approval" });
    expect(ev.payload.planHash).not.toBe(result.planHash);
    expect(ev.options).toEqual({ correlationId: "corr-1" });
    expect(out).toEqual({ event: "exec.paused", emitted: true, flushed: true, error: null });
  });

  it("AC11: a synthetic incomplete_previous_story result with null ctx runId/planHash/correlationId yields exactly one exec.paused with nulls and a minted correlationId, and zero exec.failed", async () => {
    const rec = recorder();
    const ctx = ctxOf({ runId: null, planHash: null, correlationId: null });
    await emitTerminalOutcome({ collector: rec, projectId: "p", ctx, result: { ok: false, reason: "incomplete_previous_story", error: "blocked" }, isPause: isResumablePause });
    expect(ofType(rec, "exec.paused")).toHaveLength(1);
    expect(ofType(rec, "exec.failed")).toHaveLength(0);
    const [ev] = ofType(rec, "exec.paused");
    expect(ev.payload).toEqual({ runId: null, planHash: null, reason: "incomplete_previous_story" });
    expect(rec.minted).toHaveLength(1);
    expect(ev.options).toEqual({ correlationId: rec.minted[0] });
  });

  it("a second call on the same ctx (terminalEmitted true) emits nothing; an ok result emits nothing; both return null", async () => {
    const rec = recorder();
    const ctx = ctxOf();
    await emitTerminalOutcome({ collector: rec, projectId: "p", ctx, result: { ok: false, error: "e" }, isPause: isResumablePause });
    expect(ctx.terminalEmitted).toBe(true);
    expect(await emitTerminalOutcome({ collector: rec, projectId: "p", ctx, err: new Error("again"), isPause: isResumablePause })).toBeNull();
    expect(rec.events).toHaveLength(1);
    const rec2 = recorder();
    expect(await emitTerminalOutcome({ collector: rec2, projectId: "p", ctx: ctxOf(), result: { ok: true }, isPause: isResumablePause })).toBeNull();
    expect(await emitTerminalOutcome({ collector: rec2, projectId: "p", ctx: ctxOf(), result: { status: "dry_run" }, isPause: isResumablePause })).toBeNull();
    expect(await emitTerminalOutcome({ collector: null, projectId: "p", ctx: ctxOf(), result: { ok: false }, isPause: isResumablePause })).toBeNull();
    expect(rec2.events).toHaveLength(0);
    expect(rec2.flushes).toBe(0);
  });

  it("a successful emit sets ctx.terminalEmitted, flushes, and writes no console.error line", async () => {
    const spy = spyErr();
    const rec = recorder();
    const ctx = ctxOf();
    const out = await emitTerminalOutcome({ collector: rec, projectId: "p", ctx, result: { ok: false, error: "e" }, isPause: isResumablePause });
    expect(out).toEqual({ event: "exec.failed", emitted: true, flushed: true, error: null });
    expect(ctx.terminalEmitted).toBe(true);
    expect(rec.flushes).toBe(1);
    expect(spy).not.toHaveBeenCalled();
  });

  it.each([
    [{ ok: false, error: "e" }, "exec.failed"],
    [{ ok: false, status: "needs_approval" }, "exec.paused"],
  ])("a collector whose emit throws: no throw, emitted false, error is the message, terminalEmitted stays false, one console.error (%o)", async (result, event) => {
    const spy = spyErr();
    const rec = recorder({ emitThrows: "disk full" });
    const ctx = ctxOf();
    const out = await emitTerminalOutcome({ collector: rec, projectId: "p", ctx, result, isPause: isResumablePause });
    expect(out).toEqual({ event, emitted: false, flushed: true, error: "disk full" });
    expect(ctx.terminalEmitted).toBe(false);
    expect(spy).toHaveBeenCalledTimes(1);
    const line = String(spy.mock.calls[0][0]);
    expect(line).toContain("emitTerminalOutcome");
    expect(line).toContain(event);
    expect(line).toContain("disk full");
  });

  it("a collector whose flush throws: no throw, emitted true, flushed false, error is the flush message, one console.error naming the flush", async () => {
    const spy = spyErr();
    const rec = recorder({ flushThrows: "flush exploded" });
    const ctx = ctxOf();
    const out = await emitTerminalOutcome({ collector: rec, projectId: "p", ctx, result: { ok: false, error: "e" }, isPause: isResumablePause });
    expect(out).toEqual({ event: "exec.failed", emitted: true, flushed: false, error: "flush exploded" });
    expect(ctx.terminalEmitted).toBe(true);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(String(spy.mock.calls[0][0])).toMatch(/flush/);
    expect(String(spy.mock.calls[0][0])).toContain("flush exploded");
  });
});

describe("runExecTool wiring (structural, AC12/AC13)", () => {
  const TOOL_START = EXEC_SRC.indexOf("async function runExecTool(");
  const TOOL = EXEC_SRC.slice(TOOL_START, EXEC_SRC.indexOf("\nexport async function recoverExecFailure(", TOOL_START));

  it("runExecToolInner assigns ctx.collector, ctx.execStartMs, ctx.correlationId, ctx.runId and ctx.planHash after const runIdValue =", () => {
    const decl = INNER.indexOf("const runIdValue =");
    expect(decl).toBeGreaterThan(INNER.indexOf("const collector = ensureTelemetryStorage(projectRoot);"));
    expect(decl).toBeGreaterThan(INNER.indexOf("const correlationId = collector.startCorrelation();"));
    expect(decl).toBeGreaterThan(INNER.indexOf("loadPlan(projectRoot, slug)"));
    for (const line of [
      "ctx.collector = collector;",
      "ctx.execStartMs = execStartMs;",
      "ctx.correlationId = correlationId;",
      "ctx.runId = runIdValue;",
      "ctx.planHash = planHashFor(plan);",
    ]) {
      const at = INNER.indexOf(line);
      expect(at, line).toBeGreaterThan(decl);
    }
  });

  it("the ctx literal starts the seam fields at null / false", () => {
    for (const k of ["collector: null", "correlationId: null", "runId: null", "planHash: null", "execStartMs: null", "terminalDetail: null", "terminalEmitted: false"]) {
      expect(TOOL, k).toContain(k);
    }
  });

  it("calls emitTerminalOutcome on the return path and, on the throw path, before const phaseReset = await recoverExecFailure(ctx, err);", () => {
    const calls = [...TOOL.matchAll(/await emitTerminalOutcome\(\{([^;]*)\}\);/g)];
    expect(calls).toHaveLength(2);
    const [ret, thr] = calls;
    expect(ret[1]).toMatch(/\bresult\b/);
    expect(ret[1]).toMatch(/isPause:\s*isResumablePause/);
    expect(ret.index).toBeGreaterThan(TOOL.indexOf("const result = await runExecToolInner(params, ctx);"));
    expect(thr[1]).toMatch(/\berr\b/);
    expect(thr[1]).toMatch(/isPause:\s*isResumablePause/);
    const reset = TOOL.indexOf("const phaseReset = await recoverExecFailure(ctx, err);");
    expect(thr.index).toBeGreaterThan(TOOL.indexOf("} catch (err) {"));
    expect(thr.index).toBeLessThan(reset);
    // Nothing is inserted between the reset line and the err.message suffix (900-char window witness).
    expect(TOOL.slice(reset, TOOL.indexOf("err.message +=", reset))).not.toContain("emitTerminalOutcome");
  });

  it("[command-policy-integrity] the exit-seam policy check sits before the terminal emit and phase reset on the return path, and before recoverExecFailure (with err.commandPolicyRestored) on the throw path", () => {
    const innerCall = "const result = await runExecToolInner(params, ctx);";
    expect(TOOL).toContain(innerCall);
    const calls = [...TOOL.matchAll(/await emitTerminalOutcome\(\{([^;]*)\}\);/g)];
    expect(calls).toHaveLength(2);
    const [ret, thr] = calls;
    expect(ret[1]).toMatch(/\bresult\b/);
    const at = TOOL.indexOf(innerCall);
    const retSeam = TOOL.indexOf("settleCommandPolicyAtExit(ctx, { result })", at);
    expect(retSeam).toBeGreaterThan(at);
    expect(retSeam).toBeLessThan(ret.index);
    expect(retSeam).toBeLessThan(TOOL.indexOf("resetStalePhaseToArchApproved(ctx.projectRoot, ctx.storyId);", at));
    const catchAt = TOOL.indexOf("} catch (err) {");
    const reset = TOOL.indexOf("const phaseReset = await recoverExecFailure(ctx, err);");
    const thrSeam = TOOL.indexOf("settleCommandPolicyAtExit(ctx, { thrown: true })");
    const attach = TOOL.indexOf("err.commandPolicyRestored =");
    expect(thrSeam).toBeGreaterThan(catchAt);
    expect(thrSeam).toBeLessThan(reset);
    expect(thrSeam).toBeLessThan(thr.index);
    expect(attach).toBeGreaterThan(catchAt);
    expect(attach).toBeLessThan(reset);
    const between = TOOL.slice(reset, TOOL.indexOf("err.message +=", reset));
    expect(between).not.toContain("emitTerminalOutcome");
    expect(between).not.toContain("commandPolicyRestored");
  });

  it("resolves the collector as ctx.collector, else ensureTelemetryStorage(ctx.projectRoot), else logs the missing project root", () => {
    expect(TOOL).toContain("resolveTerminalCollector(ctx)");
    const fnStart = EXEC_SRC.indexOf("export function resolveTerminalCollector(ctx) {");
    expect(fnStart).toBeGreaterThan(-1);
    const fn = EXEC_SRC.slice(fnStart, matchBrace(EXEC_SRC, EXEC_SRC.indexOf("{", fnStart)) + 1);
    expect(fn).toMatch(/if \(ctx\?\.collector\) return ctx\.collector;/);
    expect(fn).toMatch(/if \(ctx\?\.projectRoot\)[\s\S]*ensureTelemetryStorage\(ctx\.projectRoot\)/);
    expect(fn).toMatch(/console\.error\([^)]*no project root/);
  });

  it("exec.mjs has zero collector.emit(\"exec.failed\" calls and thirteen ctx.terminalDetail assignments; exec-provenance.mjs has exactly one exec.failed and one exec.paused emit site", () => {
    expect(EXEC_SRC).not.toMatch(/collector\.emit\(\s*"exec\.failed"/);
    expect(EXEC_SRC).not.toMatch(/emit\(\s*["']exec\.paused["']/);
    // 8 -> 13, deliberately (backlog.fix.exec-test-requirements-coverage-gate): story_missing,
    // story_unreadable, skip_tests, test_requirements_uncovered and test_requirements_unverifiable.
    // 13 -> 14, deliberately (backlog.fix.exec-pending-ship-reported-when-commit-failed): commit_failed.
    // 14 -> 15, deliberately (backlog.fix.exec-refuse-plan-without-requirement-coverage-map): plan_requirement_coverage_incomplete.
    // 15 -> 16, deliberately (backlog.fix.exec-stops-when-qa-review-crashes): qa_review_failed.
    // 16 -> 17, deliberately (backlog.fix.exec-staging-failure-refuses-commit): staging_failed.
    // 17 -> 24, deliberately (backlog.feat.guard-change-refused-before-build): the seven guard refusals in
    // runExecToolInner (GUARD_TERMINAL_DETAILS_ADDED = 7).
    // 24 -> 26, deliberately (backlog.fix.exec-verifies-what-its-commits-landed): the two post-commit refusals.
    expect([...EXEC_SRC.matchAll(/ctx\.terminalDetail = \{/g)]).toHaveLength(26);
    for (const reason of ["dirty_tree", "integrity_failed", "anchor_mismatch", "qa_blocked", "qa_review_failed", "quality_failed", "no_tests_found", "tests_exhausted", "story_missing", "story_unreadable", "skip_tests", "test_requirements_uncovered", "test_requirements_unverifiable", "commit_failed", "plan_requirement_coverage_incomplete", "staging_failed"]) {
      expect(EXEC_SRC, reason).toMatch(new RegExp(`ctx\\.terminalDetail = \\{[^;]*reason: "${reason}"`));
    }
    expect(EXEC_SRC).toMatch(/ctx\.terminalDetail = \{[^;]*reason: baseline\.refusal\.reason/);
    expect([...PROV_SRC.matchAll(/emit\(\s*"exec\.failed"/g)]).toHaveLength(1);
    expect([...PROV_SRC.matchAll(/emit\(\s*"exec\.paused"/g)]).toHaveLength(1);
    // Every terminal detail precedes a return or throw (it is the last statement before the exit).
    for (const m of EXEC_SRC.matchAll(/ctx\.terminalDetail = \{/g)) {
      const close = matchBrace(EXEC_SRC, m.index + "ctx.terminalDetail = ".length);
      expect(EXEC_SRC.slice(close + 1, close + 200)).toMatch(/^;\s*(return\b|throw\b)/);
    }
  });

  // backlog.feat.guard-change-refused-before-build (TR149, TR177, TR196).
  const GUARD_EMIT = 'collector.emit("exec.guard_write_left_behind", projectId, {';
  /** The module-level function whose body holds the exec.guard_write_left_behind emit. */
  function guardEventHelper() {
    const emitAt = EXEC_SRC.indexOf(GUARD_EMIT);
    const decls = [...EXEC_SRC.slice(0, emitAt).matchAll(/^(?:export )?(?:async )?function (\w+)\(/gm)];
    const last = decls[decls.length - 1];
    const paramsClose = matchBrace(EXEC_SRC, EXEC_SRC.indexOf("(", last.index));
    const open = EXEC_SRC.indexOf("{", paramsClose);
    return { name: last[1], body: EXEC_SRC.slice(open, matchBrace(EXEC_SRC, open) + 1), emitAt };
  }

  it("the guard exit check follows the policy settle on the return and throw paths", () => {
    const innerCall = "const result = await runExecToolInner(params, ctx);";
    const at = TOOL.indexOf(innerCall);
    const catchAt = TOOL.indexOf("} catch (err) {");
    const retSettle = TOOL.indexOf("settleCommandPolicyAtExit(ctx, { result })", at);
    const thrSettle = TOOL.indexOf("settleCommandPolicyAtExit(ctx, { thrown: true })");
    const reset = TOOL.indexOf("const phaseReset = await recoverExecFailure(ctx, err);");
    const annotate = TOOL.indexOf("phaseResetAnnotation(", reset);
    const rethrow = TOOL.lastIndexOf("throw err;");
    const phaseResetCall = TOOL.indexOf("resetStalePhaseToArchApproved(ctx.projectRoot, ctx.storyId);", at);
    expect([at, catchAt, retSettle, thrSettle, reset, annotate, rethrow, phaseResetCall].filter((i) => i < 0)).toEqual([]);
    const emits = [...TOOL.matchAll(/await emitTerminalOutcome\(\{([^;]*)\}\);/g)];
    expect(emits).toHaveLength(2);
    const [ret, thr] = emits;

    const checks = [...TOOL.matchAll(/\brunGuardExitCheck\(/g)].map((m) => m.index);
    expect(checks).toHaveLength(2);
    const [retCheck, thrCheck] = checks;
    // Return path: after the settle, before the terminal emit (and so before the phase reset).
    expect(retCheck).toBeGreaterThan(retSettle);
    expect(retCheck).toBeLessThan(ret.index);
    expect(retCheck).toBeLessThan(phaseResetCall);
    expect(retCheck).toBeLessThan(catchAt);
    // Throw path: after recoverExecFailure and its phaseResetAnnotation( call, before the rethrow.
    expect(thrCheck).toBeGreaterThan(reset);
    expect(thrCheck).toBeGreaterThan(annotate);
    expect(thrCheck).toBeLessThan(rethrow);
    expect(TOOL.slice(thrSettle, reset)).not.toContain("runGuardExitCheck(");

    // The existing seam-order pins still hold.
    expect(thr.index).toBeLessThan(reset);
    const between = TOOL.slice(reset, TOOL.indexOf("err.message +=", reset));
    expect(between).not.toContain("emitTerminalOutcome");
    expect(between).not.toContain("commandPolicyRestored");

    // The event helper is called exactly once on each path, after the exit check.
    const helper = guardEventHelper();
    expect(helper.emitAt).toBeGreaterThan(-1);
    const calls = [...TOOL.matchAll(new RegExp(`\\b${helper.name}\\(`, "g"))].map((m) => m.index);
    expect(calls).toHaveLength(2);
    expect(calls[0]).toBeGreaterThan(retCheck);
    expect(calls[0]).toBeLessThan(ret.index);
    expect(calls[1]).toBeGreaterThan(annotate);
    expect(calls[1]).toBeGreaterThan(thrCheck);
    expect(calls[1]).toBeLessThan(rethrow);
  });

  it("the guard exit check event has one literal emit and touches no terminal outcome state", () => {
    const sites = [...EXEC_SRC.matchAll(/collector\.emit\(\s*"exec\.guard_write_left_behind"/g)];
    expect(sites).toHaveLength(1);
    const { body, emitAt } = guardEventHelper();
    expect(emitAt).toBe(sites[0].index);
    const open = EXEC_SRC.indexOf("(", emitAt);
    const call = EXEC_SRC.slice(emitAt, matchBrace(EXEC_SRC, open) + 1);
    expect(call.startsWith(GUARD_EMIT)).toBe(true);
    expect(call).toMatch(/,\s*\{\s*correlationId\s*\}\s*\)$/);
    for (const banned of ["emitTerminalOutcome", "terminalEmitted", "ctx.terminalDetail", "commandPolicyRestored", "startCorrelation", '"exec.failed"', '"exec.paused"']) {
      expect(body, banned).not.toContain(banned);
    }
  });

  it("the guard clearance runs after the anchor assertion outside the phase-check block, and the AC42 baseline after the base-commit read", () => {
    const phaseIf = "if (problemId) ";
    const phaseOpen = INNER.lastIndexOf(phaseIf, INNER.indexOf("currentPhase !== PHASE_GATE_EXEC"));
    const phaseClose = matchBrace(INNER, phaseOpen + phaseIf.length);
    const anchorIf = "if (expectedAnchor) ";
    const anchorOpen = INNER.indexOf(anchorIf);
    const anchorClose = matchBrace(INNER, anchorOpen + anchorIf.length);
    const hasTestSteps = INNER.indexOf("const hasTestSteps = ");
    expect([phaseOpen, phaseClose, anchorOpen, anchorClose, hasTestSteps].filter((i) => i < 0)).toEqual([]);
    const clearances = [...INNER.matchAll(/\bcheckGuardClearance\(/g)].map((m) => m.index);
    expect(clearances.length).toBeGreaterThan(0);
    expect(clearances[0]).toBeGreaterThan(anchorClose);
    expect(clearances[0]).toBeLessThan(hasTestSteps);
    expect(clearances.filter((i) => i > phaseOpen && i < phaseClose)).toEqual([]);

    const baseCommit = INNER.indexOf('ctx.execBaseCommit = runGit(projectRoot, ["rev-parse", "HEAD"]) || null;');
    const preCommands = INNER.indexOf("runStoryPreCommands(");
    expect(baseCommit).toBeGreaterThan(-1);
    expect(preCommands).toBeGreaterThan(baseCommit);
    const baselines = [...INNER.matchAll(/\bcaptureGuardWriteBaseline\(/g)].map((m) => m.index);
    expect(baselines).toHaveLength(1);
    expect(baselines[0]).toBeGreaterThan(baseCommit);
    expect(baselines[0]).toBeLessThan(preCommands);
  });

  // backlog.feat.guard-change-refused-before-build, ARCH post-build round 1 (TR213, TR214). Names pinned in the
  // exec-story-load-fail-closed section: the completion point passes the point literal "completion", the only one
  // in exec.mjs; the AC42 restore is restoreGuardWritesToBaseline from backup.mjs.
  it("the completion point sits between the shouldCommit line and the exec.complete block", () => {
    const shouldAt = INNER.indexOf("const shouldCommit = ");
    const blockAt = INNER.indexOf("if (!shouldCommit || commitResult?.ok === true) {");
    const emitAt = INNER.indexOf('collector.emit("exec.complete", projectId, {');
    const innerStart = EXEC_SRC.indexOf(INNER);
    expect([shouldAt, blockAt, emitAt, innerStart].filter((i) => i < 0)).toEqual([]);
    const literals = [...EXEC_SRC.matchAll(/"completion"/g)].map((m) => m.index - innerStart);
    expect(literals).toHaveLength(1);
    expect(literals[0]).toBeGreaterThan(shouldAt);
    expect(literals[0]).toBeLessThan(blockAt);
    expect(blockAt).toBeLessThan(emitAt);
  });

  it("each AC42 restore call follows its rollback and precedes its deriveRolledBack", () => {
    const at = (re) => [...EXEC_SRC.matchAll(re)].map((m) => m.index);
    const restores = at(/\brestoreGuardWritesToBaseline\(/g);
    const rollbacks = at(/\bawait rollback\(/g);
    const derives = at(/\bderiveRolledBack\(/g);
    expect(restores.length).toBeGreaterThan(0);
    const placement = restores.map((r) => {
      const rb = rollbacks.filter((i) => i < r).at(-1);
      const dv = derives.find((i) => i > r);
      return {
        rollbackBefore: rb !== undefined,
        deriveAfter: dv !== undefined,
        deriveBetweenRollbackAndRestore: rb !== undefined && derives.some((i) => i > rb && i < r),
        rollbackBetweenRestoreAndDerive: dv !== undefined && rollbacks.some((i) => i > r && i < dv),
      };
    });
    const expected = { rollbackBefore: true, deriveAfter: true, deriveBetweenRollbackAndRestore: false, rollbackBetweenRestoreAndDerive: false };
    expect(placement).toEqual(restores.map(() => expected));
    expect(EXEC_SRC).not.toMatch(/function restoreGuardWritesToBaseline\(/);

    // TR214, ARCH round 1 of the version after the post-build revision, finding 2: a restore follows the
    // commit-boundary rollback and precedes its deriveRolledBack.
    const reasonAt = EXEC_SRC.indexOf("reason: 'commit_boundary_governance_path'");
    const boundaryDerive = EXEC_SRC.indexOf("const protectedRolledBack = deriveRolledBack(rb);", reasonAt);
    expect(reasonAt).toBeGreaterThan(-1);
    expect(boundaryDerive).toBeGreaterThan(reasonAt);
    const boundaryRollback = rollbacks.filter((i) => i < reasonAt).at(-1);
    expect(boundaryRollback).toBeDefined();
    const boundaryRestores = restores.filter((r) => r > boundaryRollback && r < boundaryDerive);
    expect(boundaryRestores.length).toBeGreaterThan(0);
    expect(derives.filter((i) => i > boundaryRollback && i < boundaryDerive)).toEqual([]);
    expect(at(/\brollback\(/g).filter((i) => i > reasonAt && i < boundaryDerive)).toEqual([]);
  });

  it("a failed AC42 baseline refuses between the baseline call and the preCommands, after a rollback and its deriveRolledBack", () => {
    // TR221, ARCH round 1 of the version after the post-build revision, finding 3.
    const baselineAt = INNER.indexOf("captureGuardWriteBaseline(");
    const preAt = INNER.indexOf("runStoryPreCommands(");
    expect(baselineAt).toBeGreaterThan(-1);
    expect(preAt).toBeGreaterThan(baselineAt);
    const span = INNER.slice(baselineAt, preAt);
    const rollbackAt = span.indexOf("await rollback(");
    expect(rollbackAt).toBeGreaterThan(-1);
    const deriveAt = span.indexOf("deriveRolledBack(", rollbackAt);
    expect(deriveAt).toBeGreaterThan(rollbackAt);
    const returns = [...span.matchAll(/\breturn\s*\{/g)].map((m) => m.index).filter((i) => i > deriveAt);
    const literals = returns.map((i) => {
      const open = span.indexOf("{", i);
      return span.slice(open, matchBrace(span, open) + 1);
    });
    const refusal = literals.filter((l) => l.includes('status: "guard_write_not_cleared"') && l.includes("guardCheckError"));
    expect(refusal).toHaveLength(1);
    expect(span).toContain("ctx.terminalDetail = {");
  });

  it("a failed commit-boundary read clears cleaned between the boundary rollback and its deriveRolledBack", () => {
    // TR225, ARCH verdict c34d0080d finding 1 (extends TR214). Name pinned here; Build uses it: the boundary's
    // rollback result is rb, and the step is the assignment rb.cleaned = false, guarded by boundaryError.
    const reasonAt = EXEC_SRC.indexOf("reason: 'commit_boundary_governance_path'");
    const deriveAt = EXEC_SRC.indexOf("const protectedRolledBack = deriveRolledBack(rb);", reasonAt);
    expect(reasonAt).toBeGreaterThan(-1);
    expect(deriveAt).toBeGreaterThan(reasonAt);
    const span = EXEC_SRC.slice(reasonAt, deriveAt);
    const cleanedAt = span.search(/\brb\.cleaned\s*=\s*false\b/);
    expect(cleanedAt).toBeGreaterThan(-1);
    const guardAt = span.indexOf("boundaryError");
    expect(guardAt).toBeGreaterThan(-1);
    expect(guardAt).toBeLessThan(cleanedAt);
    expect(span).not.toMatch(/\brollback\(/);
    expect(span).not.toMatch(/\bderiveRolledBack\(/);
    expect(span).not.toContain("ctx.terminalDetail = {");
    expect(span).not.toMatch(/^\s*return\b/m);
  });

  /** The innermost `try {` block of src that encloses index at: { open, close, catchBody } or null. */
  function enclosingTry(src, at) {
    const tries = [...src.slice(0, at).matchAll(/\btry\s*\{/g)].map((m) => m.index + m[0].length - 1).reverse();
    for (const open of tries) {
      const close = matchBrace(src, open);
      if (close > at) {
        const after = src.slice(close + 1);
        const c = after.match(/^\s*catch\s*(?:\([^)]*\))?\s*\{/);
        if (!c) return { open, close, catchBody: null };
        const catchOpen = close + 1 + c[0].length - 1;
        return { open, close, catchBody: src.slice(catchOpen, matchBrace(src, catchOpen) + 1) };
      }
    }
    return null;
  }

  it("each AC55 refusal awaits rollback inside a try that sets rollbackError, and no Object.assign(rb remains", () => {
    // TR232 (AC55).
    expect(INNER).not.toContain("Object.assign(rb");
    const cleanedLines = INNER.split("\n").filter((l) => /\brb\.cleaned\s*=(?!=)/.test(l));
    expect(cleanedLines.length).toBeGreaterThan(0);
    for (const line of cleanedLines) expect(line).toContain('typeof rb === "object"');

    const baselineAt = INNER.indexOf("captureGuardWriteBaseline(");
    const preAt = INNER.indexOf("runStoryPreCommands(");
    const baselineRollback = INNER.indexOf("await rollback(", baselineAt);
    expect(baselineAt).toBeGreaterThan(-1);
    expect(baselineRollback).toBeGreaterThan(baselineAt);
    expect(baselineRollback).toBeLessThan(preAt);

    const preflightIf = INNER.indexOf("if (applyResult?.guardPreflightRefusal) {");
    expect(preflightIf).toBeGreaterThan(-1);
    const preflightClose = matchBrace(INNER, preflightIf + "if (applyResult?.guardPreflightRefusal) ".length);
    const preflightRollback = INNER.indexOf("await rollback(", preflightIf);
    expect(preflightRollback).toBeGreaterThan(preflightIf);
    expect(preflightRollback).toBeLessThan(preflightClose);

    const boundaryReason = INNER.indexOf("reason: 'commit_boundary_governance_path'");
    expect(boundaryReason).toBeGreaterThan(-1);
    const boundaryRollback = INNER.lastIndexOf("await rollback(", boundaryReason);
    expect(boundaryRollback).toBeGreaterThan(-1);
    expect(INNER.slice(boundaryRollback, boundaryReason)).not.toContain(");");

    for (const site of [baselineRollback, preflightRollback, boundaryRollback]) {
      const t = enclosingTry(INNER, site);
      expect(t, `try around rollback at ${site}`).not.toBeNull();
      expect(INNER.slice(t.open, site)).toMatch(/const rb = $/);
      expect(t.catchBody).not.toBeNull();
      expect(t.catchBody).toMatch(/\brollbackError\s*=/);
    }
  });

  it("the exit check and its event are guarded at their return-path and throw-path call sites", () => {
    // TR234 (AC55, AC54).
    const helper = guardEventHelper();
    const checks = [...TOOL.matchAll(/\brunGuardExitCheck\(/g)].map((m) => m.index);
    const events = [...TOOL.matchAll(new RegExp(`\\b${helper.name}\\(`, "g"))].map((m) => m.index);
    expect(checks).toHaveLength(2);
    expect(events).toHaveLength(2);
    const collectorLookups = [...TOOL.matchAll(new RegExp(`\\b${helper.name}\\(resolveTerminalCollector\\(ctx\\)`, "g"))].map((m) => m.index);
    expect(collectorLookups).toEqual(events);
    // Statements only: string and template literal contents (log text) are blanked before the checks.
    const code = (src) => src.replace(/`[^`]*`|"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'/g, '""');
    const guarded = [...checks, ...events].map((at) => {
      const t = enclosingTry(TOOL, at);
      const body = t?.catchBody ? code(t.catchBody) : null;
      return {
        inTry: Boolean(t),
        logs: Boolean(body && /\bconsole\.error\(/.test(body)),
        noThrow: Boolean(body && !/\bthrow\b/.test(body)),
        noReturn: Boolean(body && !/\breturn\b/.test(body)),
      };
    });
    expect(guarded).toEqual([...checks, ...events].map(() => ({ inTry: true, logs: true, noThrow: true, noReturn: true })));
    // Each path's check and event share one try; the throw path's rethrow lies after it.
    const [retCheck, thrCheck] = checks;
    expect(enclosingTry(TOOL, events[0]).open).toBe(enclosingTry(TOOL, retCheck).open);
    const thrTry = enclosingTry(TOOL, thrCheck);
    expect(enclosingTry(TOOL, events[1]).open).toBe(thrTry.open);
    const rethrow = TOOL.lastIndexOf("throw err;");
    expect(rethrow).toBeGreaterThan(thrTry.close);
    expect(enclosingTry(TOOL, rethrow)?.open).not.toBe(thrTry.open);
  });
});

describe("exits before the collector exists (AC12, behavioral)", () => {
  let errSpy;
  afterEach(() => { errSpy?.mockRestore(); loadContextMock.mockReset(); });

  it("resolveTerminalCollector prefers ctx.collector, and with neither collector nor project root returns null and logs the missing root once", () => {
    errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const c = { emit() {} };
    expect(resolveTerminalCollector({ collector: c, projectRoot: "/x" })).toBe(c);
    expect(errSpy).not.toHaveBeenCalled();
    expect(resolveTerminalCollector({ collector: null, projectRoot: null })).toBeNull();
    expect(errSpy).toHaveBeenCalledTimes(1);
    expect(String(errSpy.mock.calls[0][0])).toMatch(/no project root/);
  });

  it("a throw before loadContext returned emits no terminal event, logs one missing-root line, and the original throw propagates unchanged", async () => {
    errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const original = new Error("project context unavailable");
    loadContextMock.mockImplementation(async () => { throw original; });
    let caught = null;
    try {
      await runExecTool({ projectId: "no-such-project" });
    } catch (e) {
      caught = e;
    }
    expect(caught).toBe(original);
    expect(caught.message).toBe("project context unavailable");
    const rootLines = errSpy.mock.calls.map((c) => String(c[0])).filter((l) => /no project root/.test(l));
    expect(rootLines).toHaveLength(1);
    expect(errSpy.mock.calls.map((c) => String(c[0])).filter((l) => /emitTerminalOutcome/.test(l))).toHaveLength(0);
  });
});

describe("exec.rollback carries runId and correlationId (AC8)", () => {
  it("every await rollback( call in exec.mjs passes correlationId; recoverExecFailure passes ctx.correlationId with a null fallback", () => {
    const calls = [...EXEC_SRC.matchAll(/await rollback\(([^;]*)\);/g)].map((m) => m[1]);
    expect(calls.length).toBeGreaterThanOrEqual(7);
    for (const c of calls) expect(c).toMatch(/\bcorrelationId\b/);
    const recover = EXEC_SRC.slice(EXEC_SRC.indexOf("export async function recoverExecFailure("), EXEC_SRC.indexOf("async function runExecToolInner("));
    expect(recover).toMatch(/correlationId:\s*ctx\.correlationId\s*\?\?\s*null/);
  });

  it("[command-policy-integrity] no returned object literal in exec.mjs pairs command_policy_changed with a literal rolledBack true", () => {
    const src = stripComments(EXEC_SRC);
    const objects = enumerateReturns(src).filter((r) => r.kind === "object" && /command_policy_changed/.test(r.text));
    expect(objects.length).toBeGreaterThanOrEqual(4);
    for (const o of objects) expect(o.text).not.toMatch(/\brolledBack:\s*true\b/);
  });

  it("rollback() in test-runner.mjs takes correlationId and emits exec.rollback with runId and { correlationId } as the options argument", () => {
    expect(RUNNER_SRC).toMatch(/export async function rollback\(projectRoot, \{[^}]*\bcorrelationId = null\b[^}]*\} = \{\}\)/);
    const at = RUNNER_SRC.indexOf("collector.emit('exec.rollback', projectId, {");
    expect(at).toBeGreaterThan(-1);
    const close = matchBrace(RUNNER_SRC, RUNNER_SRC.indexOf("(", at));
    const call = RUNNER_SRC.slice(at, close + 1);
    expect(call).toMatch(/runId:\s*runDir \? path\.basename\(runDir\) : null/);
    expect(call).toMatch(/\},\s*\{\s*correlationId:\s*correlationId \?\? null\s*\}\)$/);
  });
});
