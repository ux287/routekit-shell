/**
 * Planner/exec handler family (S8 of research.2026.10.05.server-mjs-safe-decomposition).
 *
 * Bodies moved verbatim from server.mjs. Handler contract: see ./registry.mjs.
 * rks_plan names its second parameter handlerCtx because its body declares a local `ctx`.
 * Pending-plan helpers stay in server.mjs and arrive as the third argument.
 */
import fs from "fs";
import path from "path";
import { execSync, spawnSync, spawn } from "child_process";
import { fileURLToPath } from "url";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { resolveNotesDir, readNote, updateField } from "../../dendron.mjs";
import { runAnalyzeTool, runPlanTool, findLatestRunDir } from "../planner.mjs";
import { reviewPlan, resolvedPlanIdentity, describePlanContents, isStatePreservingCall, buildPlanReviewArgs, formatPlanReviewBlockLog } from "../plan-quality.mjs";
import { runExecTool, runApplyTool, runExecAbortTool } from "../exec.mjs";
import { loadContext, simulateGuardrailPolicy, slugify, getBranchConfig, getWorkflowConfig } from "../project.mjs";
import { ensureExecStartPhase } from "../exec-start-durability.mjs";
import { LOADED_RKS_VERSION, readDiskRksVersion, checkGitReadiness, checkSecretScanPosture, buildCredentialCheck } from "../preflight.mjs";
import { buildTestRunnerCheck } from "../../shared/test-runner-detection.mjs";
import { resolveInitCredential } from "../../llm/claude-cli/subscription-status.mjs";
import { getTelemetryCollector } from "@routekit/telemetry/collector";
import { validateStory } from "../story-validator-v2.mjs";
import { classifyMarkerFailure, buildPlanReviewFailureResponse } from "../failure-classification.mjs";
import { isPastLiveCeiling, isPendingPlanWorkerLive, pendingPlanMarkerAppliesTo, PENDING_PLAN_LIVE_CEILING_MS } from "../plan-marker.mjs";
import { validateToken, advanceStateOnResult, getSession, setProjectRoot } from "../../shared/governor-token.mjs";
import { runRefineTool, runRefineApplyTool } from "../refine.mjs";
import { runPlanReadyTool, isPlanReadyReadOnly } from "../plan-ready.mjs";
import { provenanceTrailerLine } from "../../shared/commit-provenance.mjs";
import { commitAndEmbedNote } from "../../shared/commit-and-embed-note.mjs";
import { buildDendronCommitMessage } from "../../shared/dendron-commit-message.mjs";
import { plannerNoteSectionLabel } from "../../shared/planner-note.mjs";
// backlog.fix.planner-handler-helpers-move-out: the restore helpers live in their own module, because
// a handler family file may declare one named function (PL-TR16).
import { plannerNoteHookReadBack, commitRestoredStory } from "../planner-note-commit.mjs";

export function registerPlannerHandlers({ registerHandler }, {
  analyzeSchema,
  planSchema,
  planReviewSchema,
  validateStorySchema,
  planReadySchema,
  execSchema,
  applySchema,
  guardrailSimSchema,
  refineSchema,
  refineApplySchema,
}, {
  pendingPlans,
  getPollHintMs,
  getPendingPlanPath,
  writePendingPlanMarker,
  isProcessAlive,
  readPendingPlanMarker,
  removePendingPlanMarker,
}) {
  registerHandler("rks_analyze", async (cleanArgs, ctx) => {
    const input = analyzeSchema.parse(cleanArgs);
    const res = await runAnalyzeTool(input);
    return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
  });

  registerHandler("rks_plan", async (cleanArgs, handlerCtx) => {
    const tool = handlerCtx.tool;
    const _governorToken = handlerCtx.governorToken;
    const input = planSchema.parse(cleanArgs);
    // Accept maxRefinements (number of refinements to attempt). Default: 2
    const maxRefinements = (cleanArgs && typeof cleanArgs.maxRefinements === "number") ? cleanArgs.maxRefinements : 2;
    input.maxRefinements = (input.maxRefinements !== undefined) ? input.maxRefinements : maxRefinements;

    // ── Pre-spawn readiness gate (backlog.fix.rks-plan.not-ready-short-circuit) ──────
    // A story that is not ready to plan must NOT spawn the detached worker (which would die
    // with worker_crashed). Reuse runPlanReadyTool — the same predicate rks_plan_ready uses —
    // as the single source of truth, and return a structured `not_ready` result instead. Only
    // applies to story-based plans (skip ad-hoc task plans with no problemId). RKS_SKIP_READINESS=1
    // bypasses the gate; a readiness-check exception is tolerated so planning is never blocked
    // by a gate error (defense-in-depth with the in-worker gate, which still catches the rest).
    if (input.problemId && process.env.RKS_SKIP_READINESS !== "1") {
      try {
        const readyCtx = await loadContext(input.projectId);
        const readiness = await runPlanReadyTool({
          projectId: input.projectId,
          problemId: input.problemId,
          projectRoot: readyCtx.record.root,
        });
        if (readiness && readiness.ready === false) {
          return { content: [{ type: "text", text: JSON.stringify({
            ok: false,
            status: "not_ready",
            projectId: input.projectId,
            problemId: input.problemId,
            issues: readiness.issues || [],
            warnings: readiness.warnings || [],
            message: "Story is not ready to plan — no worker was spawned. Resolve the issues below, then re-run rks_plan.",
            requiredNext: `rks_plan_ready { "projectId": "${input.projectId}", "problemId": "${input.problemId}" }`,
          }, null, 2) }] };
        }
      } catch { /* readiness check failed — do not block; let planning proceed */ }
    }

    // ── Async plan: kick off in background, return immediately ──────
    // The MCP SDK has a 60-second client-side request timeout.
    // runPlanTool makes LLM calls that take > 60s, causing "Connection closed".
    // Solution: start planning in background, return a ticket, poll via rks_plan_review.
    //
    // Sync fallback: when RKS_SKIP_LLM=1 or RKS_SKIP_PREFLIGHT=1 (test/CI),
    // the LLM call is skipped and the whole operation is fast — run synchronously.
    const _syncPlan = process.env.RKS_SKIP_LLM === "1" || process.env.RKS_SKIP_PREFLIGHT === "1";

    if (_syncPlan) {
      // Synchronous path for tests/CI
      const res = await runPlanTool(input);
      // Commit the phase change that runPlanTool already wrote to disk.
      // Do NOT call advancePhase — runPlanTool handles phase advancement internally.
      if (res.ok && res.problemId) {
        try {
          const context = await loadContext(input.projectId);
          // backlog.feat.commit-provenance-trailer-remaining-sites AC5: argv, not a shell string,
          // and the commit carries the Rks-Provenance line as its own paragraph.
          const cwd = context.record.root;
          const added = spawnSync("git", ["add", `notes/${res.problemId}.md`], { cwd, encoding: "utf8" });
          if (added.status !== 0) throw new Error(added.stderr || "git add failed");
          const committed = spawnSync("git", ["commit", "-m", `chore(backlog): advance ${res.problemId} to planned`, "-m", provenanceTrailerLine({ defaultTool: "rks_plan" })], { cwd, encoding: "utf8" });
          if (committed.status !== 0) throw new Error(committed.stderr || "git commit failed");
          res.phaseCommitted = true;
        } catch { /* Non-fatal: runPlanTool may have already committed */ }
      }
      if (_governorToken && validateToken(_governorToken)) {
        const resultKey = res.ok ? 'plan.ok' : 'plan.failed';
        const resultTransition = advanceStateOnResult(_governorToken, resultKey);
        if (resultTransition?.transitioned) {
          res._governorState = { from: resultTransition.previousState, to: resultTransition.newState };
          try {
            getTelemetryCollector().emit('governor.state.transition', input.projectId, {
              tool, resultKey,
              from: resultTransition.previousState,
              to: resultTransition.newState,
              trigger: 'tool_result',
            });
          } catch { /* telemetry is best-effort */ }
        }
      }
      return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
    }

    // Async path for production — detached child process
    // The MCP server process can be killed/restarted by Claude Code during
    // Task agent lifecycle. A background Promise would die with the server.
    // Instead, spawn a detached worker process that survives server restarts
    // and writes results to disk. plan_review checks disk + worker liveness.
    const planKey = `${input.projectId}:${input.problemId || input.task || "plan"}`;
    const startedAt = Date.now();

    const ctx = await loadContext(input.projectId);

    // Write plan params to temp file for the worker to read
    const paramsFile = path.join(ctx.record.root, ".rks", `plan-params-${startedAt}.json`);
    const markerPath = getPendingPlanPath(ctx.record.root);
    try {
      const dir = path.dirname(paramsFile);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(paramsFile, JSON.stringify({
        input,
        _markerPath: markerPath,
      }, null, 2));
    } catch (err) {
      throw new McpError(ErrorCode.InternalError, `Failed to write plan params: ${err.message}`);
    }

    // Spawn detached worker
    const workerScript = path.join(
      path.dirname(fileURLToPath(import.meta.url)),
      '..', '..', '..', 'bin', 'plan-worker.mjs'
    );
    // Capture the worker's stderr. It was `'ignore'`, so every `[planner]` and
    // `[plan-worker]` diagnostic was discarded by the OS — including the one line
    // that would have explained a silent phase-write failure. That turned a
    // deterministic bug into a multi-session investigation.
    //
    // The run folder does not exist yet at spawn time, so the log is keyed by
    // startedAt under a stable directory. Failure to open it must NEVER stop a
    // plan: fall back to 'ignore' and carry on.
    const workerLogPath = path.join(ctx.record.root, '.rks', 'plan-logs', `${startedAt}.log`);
    let workerLogFd = null;
    try {
      fs.mkdirSync(path.dirname(workerLogPath), { recursive: true });
      workerLogFd = fs.openSync(workerLogPath, 'a');
    } catch (err) {
      console.error(`[rks.plan] worker log unavailable (${err?.message}); continuing without capture`);
      workerLogFd = null;
    }

    const child = spawn('node', [workerScript, paramsFile], {
      detached: true,
      stdio: ['ignore', 'ignore', workerLogFd ?? 'ignore'],
      // The worker resolves its project root from this env var; pass the planned
      // project's root so a child is never resolved to the install dir.
      env: { ...process.env, ROUTEKIT_PROJECT_ROOT: ctx.record.root },
      cwd: ctx.record.root,
    });
    // The child holds its own dup of the fd; the parent's copy is dead weight.
    if (workerLogFd !== null) { try { fs.closeSync(workerLogFd); } catch { /* best-effort */ } }

    // Guard: spawn failure
    if (!child.pid) {
      try { fs.unlinkSync(paramsFile); } catch { /* best-effort */ }
      throw new McpError(ErrorCode.InternalError, "Failed to spawn plan worker process");
    }

    // Brief error listener before unref (catches async spawn errors)
    child.on('error', (err) => {
      try {
        if (fs.existsSync(markerPath)) {
          const marker = JSON.parse(fs.readFileSync(markerPath, 'utf8'));
          fs.writeFileSync(markerPath, JSON.stringify({
            ...marker, done: true, ok: false,
            error: `Worker spawn error: ${err.message}`,
            completedAt: Date.now(),
          }, null, 2));
        }
      } catch { /* best-effort */ }
    });
    child.unref();

    // Write marker with WORKER PID (not server PID)
    writePendingPlanMarker(ctx.record.root, {
      planKey, projectId: input.projectId, problemId: input.problemId,
      startedAt, pid: child.pid, workerLogPath: workerLogFd !== null ? workerLogPath : null,
    });

    return { content: [{ type: "text", text: JSON.stringify({
      ok: true,
      status: "planning",
      planKey,
      workerPid: child.pid,
      projectId: input.projectId,
      problemId: input.problemId || null,
      message: "Plan generation started in detached worker. Poll with rks_plan_review to get the result.",
      requiredNext: `rks_plan_review { "projectId": "${input.projectId}" }`,
    }, null, 2) }] };
  });

  // backlog.fix.plan-review-cross-story-bleed-and-silent-transition: every governor state
  // transition made by rks_plan_review is reported. Null-safe: a missing or non-transitioning
  // advanceStateOnResult return reports nothing.
  const governorStateOf = (transition) => (transition?.transitioned
    ? { from: transition.previousState, to: transition.newState }
    : null);
  const governorStateSuffix = (transition) => {
    const st = governorStateOf(transition);
    return st ? ` Governor state: ${st.from} -> ${st.to} (plan.failed).` : '';
  };

  registerHandler("rks_plan_review", async (cleanArgs, ctx) => {
    const _governorToken = ctx.governorToken;
    const input = planReviewSchema.parse(cleanArgs);

    // ── Check for pending async plan ────────────────────────────────
    // Find any pending plan for this project (by projectId prefix match).
    let pendingEntry = null;
    let pendingKey = null;
    for (const [key, val] of pendingPlans) {
      if (key.startsWith(input.projectId + ":")) {
        pendingEntry = val;
        pendingKey = key;
        break;
      }
    }

    // If no in-memory entry, check disk marker (detached worker or legacy server)
    if (!pendingEntry) {
      try {
        const ctx = await loadContext(input.projectId);
        const marker = readPendingPlanMarker(ctx.record.root);
        if (marker && pendingPlanMarkerAppliesTo(marker, { projectId: input.projectId, problemId: input.problemId })) {
          const elapsed = Math.round((Date.now() - marker.startedAt) / 1000);

          // Case 1: Worker explicitly signaled completion (done flag)
          if (marker.done === true && marker.ok === true) {
            // PARENT-SIDE DURABILITY NET. The planner runs in a DETACHED worker whose
            // stderr we only started capturing today; if its arch-approved → executing
            // write failed there, nothing surfaced it — rks_exec then refused the story
            // forever, and rks_plan_ready's stale-executing self-heal undid any hand-set
            // value. Land the transition here, in the server's own known-good context,
            // and VERIFY it on disk rather than trusting a return value.
            // Idempotent: a worker that already landed it makes this a no-op.
            if (marker.problemId) {
              const phaseRes = await ensureExecStartPhase({
                projectRoot: ctx.record.root,
                problemId: marker.problemId,
                projectId: input.projectId,
                allowNoopWhenExecuting: true,
              });
              if (!phaseRes.ok) {
                removePendingPlanMarker(ctx.record.root);
                return { content: [{ type: "text", text: JSON.stringify({
                  ok: false,
                  status: "phase_write_failed",
                  projectId: input.projectId,
                  problemId: marker.problemId,
                  phaseWrite: {
                    attempted: phaseRes.attempted, from: phaseRes.from ?? null,
                    to: phaseRes.to, observed: phaseRes.observed ?? null, error: phaseRes.error,
                  },
                  workerPhaseWrite: marker.phaseWrite ?? null,
                  workerLogPath: marker.workerLogPath ?? null,
                  message: `Plan completed and is on disk, but the story phase could not be advanced to 'executing': ${phaseRes.error}. rks_exec will refuse this story until that is resolved.`,
                }, null, 2) }] };
              }
            }
            // Plan completed — remove marker and fall through to disk review path
            removePendingPlanMarker(ctx.record.root);
            // (falls through to disk review below)
          } else if (marker.done === true && marker.ok === false) {
            // Plan failed — remove marker and return failure
            removePendingPlanMarker(ctx.record.root);
            let failedTransition = null;
            if (_governorToken && validateToken(_governorToken)) {
              failedTransition = advanceStateOnResult(_governorToken, 'plan.failed');
            }
            // Propagate structured error context from marker (readiness issues,
            // workflow hints) so the Governor can act on them (e.g., loop back to refine).
            // F3: classify the failure so the operator learns WHY, not just THAT, it failed.
            //   worker_crashed   — uncaught worker exception (marker.failureClass stamped)
            //   story_unplannable — create_file_complexity / AC-cap reject
            //   output_invalid    — note_only / has_note_steps / quality_failed
            // `reason` is the discriminator within the shared "refinement_required" status.
            // SSOT: the classifier and its operator message live in
            // server/failure-classification.mjs. This site previously re-derived the class
            // inline AND had no `structural` message branch, so a structural marker — which
            // DOES carry a stamped class — fell through to the worker-crashed message and
            // told the operator to re-run a plan that deterministically cannot succeed.
            // The payload (incl. uncoveredTargets / droppedSteps / workerLogPath and a
            // reason-matched message) is built by a pure helper so it is testable.
            const failureResponse = buildPlanReviewFailureResponse(marker, elapsed, classifyMarkerFailure(marker));
            // backlog.fix.plan-review-cross-story-bleed-and-silent-transition: report the transition.
            const failedState = governorStateOf(failedTransition);
            if (failedState) failureResponse._governorState = failedState;
            return { content: [{ type: "text", text: JSON.stringify(failureResponse, null, 2) }] };
          }
          // Case 2: Worker still alive (no done flag yet)
          // backlog.fix.pending-plan-marker-liveness-expiry: past the 60-minute PID-reuse ceiling a
          // recorded pid is no longer trusted, so it never reports "planning" (falls to Case 3).
          else if (isPendingPlanWorkerLive(marker, { now: Date.now(), isAlive: isProcessAlive, liveCeilingMs: PENDING_PLAN_LIVE_CEILING_MS })) {
            const pollHintMs = getPollHintMs(elapsed);
            return { content: [{ type: "text", text: JSON.stringify({
              ok: true,
              status: "planning",
              elapsedSeconds: elapsed,
              workerPid: marker.pid,
              recommendedNextPollMs: pollHintMs,
              message: `Plan is still generating (${elapsed}s elapsed). Poll again in ~${pollHintMs / 1000}s.`,
            }, null, 2) }] };
          }
          // Case 3: No done flag + worker dead — check disk for plan.json
          else {
            const slug = input.label ? slugify(input.label) : (input.problemId ? slugify(input.problemId) : null);
            const runDir = findLatestRunDir(ctx.record.root, slug);
            const planPath = runDir ? path.join(runDir, "plan.json") : null;
            if (planPath && fs.existsSync(planPath)) {
              // Plan completed on disk — remove marker and fall through
              removePendingPlanMarker(ctx.record.root);
            } else {
              // Worker is dead and no plan.json — orphaned
              removePendingPlanMarker(ctx.record.root);
              let orphanTransition = null;
              if (_governorToken && validateToken(_governorToken)) {
                orphanTransition = advanceStateOnResult(_governorToken, 'plan.failed');
              }
              const orphanState = governorStateOf(orphanTransition);
              const workerLogPath = marker.workerLogPath ?? null;
              const liveCeilingExceeded = isPastLiveCeiling(marker, { now: Date.now(), liveCeilingMs: PENDING_PLAN_LIVE_CEILING_MS });
              const logSuffix = workerLogPath ? ` Worker log: ${workerLogPath}.` : "";
              // Evidence-bound: past the ceiling the server has not observed a death, only that
              // the pid is no longer trusted as the plan worker.
              const orphanMessage = liveCeilingExceeded
                ? `Plan worker (pid: ${marker.pid}) did not complete within the 60-minute liveness ceiling; its pid is no longer treated as the plan worker.${logSuffix} Re-run rks_plan.`
                : `Plan worker (pid: ${marker.pid || 'unknown'}) died without completing.${logSuffix} Re-run rks_plan.`;
              return { content: [{ type: "text", text: JSON.stringify({
                ok: false,
                status: "failed",
                elapsedSeconds: elapsed,
                orphanedPlan: true,
                workerLogPath,
                liveCeilingExceeded,
                message: orphanMessage,
                ...(orphanState ? { _governorState: orphanState } : {}),
              }, null, 2) }] };
            }
          }
        }
      } catch { /* best-effort — fall through to disk review */ }
    }

    if (pendingEntry && !pendingEntry.done) {
      // Plan still running — tell caller to poll again
      const elapsed = Math.round((Date.now() - pendingEntry.startedAt) / 1000);
      const pollHintMs = getPollHintMs(elapsed);
      return { content: [{ type: "text", text: JSON.stringify({
        ok: true,
        status: "planning",
        elapsedSeconds: elapsed,
        recommendedNextPollMs: pollHintMs,
        message: `Plan is still generating (${elapsed}s elapsed). Poll again in ~${pollHintMs / 1000}s.`,
      }, null, 2) }] };
    }

    if (pendingEntry?.done) {
      // Plan completed — return result and clean up
      pendingPlans.delete(pendingKey);

      if (pendingEntry.error) {
        // Governor state: plan.failed
        let errorTransition = null;
        if (_governorToken && validateToken(_governorToken)) {
          const resultTransition = advanceStateOnResult(_governorToken, 'plan.failed');
          errorTransition = resultTransition;
          if (resultTransition?.transitioned) {
            try {
              getTelemetryCollector().emit('governor.state.transition', input.projectId, {
                tool: 'rks_plan', resultKey: 'plan.failed',
                from: resultTransition.previousState,
                to: resultTransition.newState,
                trigger: 'tool_result',
              });
            } catch { /* telemetry is best-effort */ }
          }
        }
        const errorState = governorStateOf(errorTransition);
        return { content: [{ type: "text", text: JSON.stringify({
          ok: false,
          status: "failed",
          error: pendingEntry.error,
          message: "Plan generation failed",
          ...(errorState ? { _governorState: errorState } : {}),
        }, null, 2) }] };
      }

      const res = pendingEntry.result;
      // Governor state: plan.ok or plan.failed based on result
      if (_governorToken && validateToken(_governorToken)) {
        const resultKey = res.ok ? 'plan.ok' : 'plan.failed';
        const resultTransition = advanceStateOnResult(_governorToken, resultKey);
        if (resultTransition?.transitioned) {
          res._governorState = { from: resultTransition.previousState, to: resultTransition.newState };
          try {
            getTelemetryCollector().emit('governor.state.transition', input.projectId, {
              tool: 'rks_plan', resultKey,
              from: resultTransition.previousState,
              to: resultTransition.newState,
              trigger: 'tool_result',
            });
          } catch { /* telemetry is best-effort */ }
        }
      }
      return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
    }

    // ── No pending plan — review plan from disk ──
    // This path handles two cases:
    //   1. Direct plan_review call (no async plan was started)
    //   2. Server restarted after async plan completed (pendingPlans lost)
    // In case 2, the plan result is on disk and the session was rehydrated.
    const context = await loadContext(input.projectId);
    const projectRoot = context.record.root;
    // Set project root for session persistence (may not have been set if server restarted)
    setProjectRoot(projectRoot);
    // Derive slug from label or problemId (problemId uses same slugify as planner.mjs:1266)
    const slug = input.label ? slugify(input.label) : (input.problemId ? slugify(input.problemId) : null);
    const runDir = findLatestRunDir(projectRoot, slug);
    if (!runDir) {
      // Transition governor state to plan.failed so it's not stuck in 'planning'
      let noRunTransition = null;
      if (_governorToken && validateToken(_governorToken)) {
        noRunTransition = advanceStateOnResult(_governorToken, 'plan.failed');
      }
      const hint = slug
        ? `No plan found for '${slug}'. The plan may not have completed — re-run rks_plan.`
        : "No plans found. Run rks_plan first.";
      // The McpError message is the only channel: the SDK error response carries code and
      // message only, so a `data` argument would never reach a client.
      throw new McpError(ErrorCode.InvalidParams, hint + governorStateSuffix(noRunTransition));
    }
    const planPath = path.join(runDir, "plan.json");
    if (!fs.existsSync(planPath)) {
      // Transition governor state to plan.failed so it's not stuck in 'planning'
      let noPlanTransition = null;
      if (_governorToken && validateToken(_governorToken)) {
        noPlanTransition = advanceStateOnResult(_governorToken, 'plan.failed');
      }
      throw new McpError(ErrorCode.InvalidParams,
        `Plan generation was interrupted (no plan.json in ${path.basename(runDir)}). Re-run rks_plan.`
          + governorStateSuffix(noPlanTransition));
    }
    const plan = JSON.parse(fs.readFileSync(planPath, "utf8"));
    // Read the story's declared targetFiles up front so reviewPlan can validate target
    // coverage (backlog.fix.plan-review-validates-target-coverage). Best-effort: a plan
    // missing a covering step for any declared target (esp. op:create) is rejected; if the
    // note can't be read, the coverage check no-ops.
    let reviewTargetFiles;
    // backlog.fix.plan-review-per-file-block-count-shortfall: note0 and the read error are
    // hoisted so the story body reaches reviewPlan's authored-block check, and an unreadable
    // note with a problemId is recorded as a skip rather than looking like a label-only call.
    let note0 = null;
    let noteReadError = null;
    if (input.problemId) {
      try {
        note0 = readNote(resolveNotesDir(projectRoot), input.problemId);
        reviewTargetFiles = note0?.targetFiles;
      } catch (err) { noteReadError = err; /* coverage check no-ops without targetFiles */ }
    }
    const review = await reviewPlan(buildPlanReviewArgs({
      projectRoot, plan, note: note0, targetFiles: reviewTargetFiles,
      problemId: input.problemId || null, noteReadError,
    }));
    const blockLogLine = formatPlanReviewBlockLog({
      problemId: input.problemId || null,
      unplannedBlocks: review.unplannedBlocks,
      unattributedBlocks: review.unattributedBlocks,
      authoredBlockCheckSkipped: review.authoredBlockCheckSkipped,
    });
    if (blockLogLine) console.error(blockLogLine);

    // backlog.fix.planned-state-plan-contents-disclosure: say WHICH plan this is and WHAT it
    // will do. Strictly additive — no existing field is changed — and attached regardless of
    // review.ok, because a caller debugging a failing review needs the identity just as much.
    // backlog.fix.plan-review-cross-story-bleed-and-silent-transition: an unidentified call
    // reviews the latest run of ANY story, so attribute it from the run actually reviewed —
    // the run dir basename minus its `<timestamp>_` prefix, and plan.problemId when present.
    const identified = Boolean(input.label || input.problemId);
    const runBase = path.basename(runDir);
    const underscoreAt = runBase.indexOf('_');
    const resolvedSlug = identified ? slug : (underscoreAt >= 0 ? runBase.slice(underscoreAt + 1) : runBase);
    const resolvedProblemId = identified
      ? (input.problemId || null)
      : ((typeof plan?.problemId === 'string' && plan.problemId.length > 0) ? plan.problemId : null);
    review.resolved = resolvedPlanIdentity({
      planPath, runDir, slug: resolvedSlug,
      problemId: resolvedProblemId,
      identifiedBy: input.label ? 'label' : (input.problemId ? 'problemId' : 'latest'),
    });
    review.plan = describePlanContents(plan);

    // Advance governor state if a valid token is present (handles server restart recovery)
    if (_governorToken && validateToken(_governorToken)) {
      const resultKey = review.ok ? 'plan.ok' : 'plan.failed';
      const resultTransition = advanceStateOnResult(_governorToken, resultKey);
      if (resultTransition?.transitioned) {
        review._governorState = { from: resultTransition.previousState, to: resultTransition.newState };
        try {
          getTelemetryCollector().emit('governor.state.transition', input.projectId, {
            tool: 'rks_plan', resultKey,
            from: resultTransition.previousState,
            to: resultTransition.newState,
            trigger: 'tool_result_disk_recovery',
          });
        } catch { /* telemetry is best-effort */ }
      }
    }

    // Advance story phase to "planned" if review passed and phase is still "ready"
    // This is the safety net for when the plan worker's phase commit failed
    if (review.ok && input.problemId) {
      try {
        const notesDir = resolveNotesDir(projectRoot);
        const note = readNote(notesDir, input.problemId);
        if (note.phase === 'ready') {
          updateField(notesDir, input.problemId, "phase", "planned");
          // Scoped auto-commit of just the note file
          const noteRelPath = `notes/${input.problemId}.md`;
          spawnSync("git", ["add", noteRelPath], { cwd: projectRoot, encoding: "utf8" });
          const commitMsg = `docs(backlog): mark ${input.problemId} as planned`;
          const commitResult = spawnSync("git", ["commit", "-m", commitMsg, "-m", provenanceTrailerLine({ defaultTool: "rks_plan_review" })], { cwd: projectRoot, encoding: "utf8" });
          if (commitResult.status === 0) {
            console.error(`[rks.plan_review] auto-committed phase change for ${input.problemId}`);
          }
          getTelemetryCollector().emit("story.phase.changed", input.projectId, {
            storyId: input.problemId,
            from: "ready",
            to: "planned",
            reason: "plan_review_safety_net",
          });
        }
      } catch (phaseErr) {
        console.error(`[rks.plan_review] phase advancement failed: ${phaseErr?.message}`);
      }
    }

    return { content: [{ type: "text", text: JSON.stringify(review, null, 2) }] };
  });

  registerHandler("rks_preflight", async (cleanArgs, ctx) => {
    const input = z.object({ projectId: z.string() }).parse(cleanArgs);
    const checks = [];

    // Check 1: Project attached
    let record = null;
    let projectJson = null;
    try {
      const context = await loadContext(input.projectId);
      record = context.record;
      projectJson = context.projectJson;
    } catch (e) {
      // Project not found - record stays null
    }
    checks.push({
      name: "project_attached",
      passed: !!record,
      hint: record ? null : "Run rks_init first"
    });

    // Check 2: Notes directory
    const notesDir = record ? path.join(record.root, "notes") : null;
    const notesExist = notesDir && fs.existsSync(notesDir);
    checks.push({
      name: "notes_directory",
      passed: !!notesExist,
      hint: notesExist ? null : "Create notes/ directory"
    });

    // Check 3: RAG initialized
    const ragPath = record ? path.join(record.root, ".rks/rag") : null;
    const ragExists = ragPath && fs.existsSync(ragPath);
    checks.push({
      name: "rag_initialized",
      passed: !!ragExists,
      hint: ragExists ? null : "Run rks_rag_embed to initialize RAG index"
    });

    // Check 4: credential (name kept as "api_key"). Resolve it the way rks_governor_init does
    // (API key, Claude subscription, or none), so the two tools agree about the same machine.
    // No env is passed, so the opt-in is read exactly as governor init reads it. The check
    // itself is built by the pure buildCredentialCheck in preflight.mjs
    // (backlog.fix.preflight-credential-check-subscription-aware).
    let credentialResolution = null;
    let credentialError = null;
    try {
      credentialResolution = await resolveInitCredential({ projectRoot: record?.root ?? null });
    } catch (err) {
      credentialError = err?.message || String(err);
    }
    checks.push(buildCredentialCheck({
      resolution: credentialResolution,
      error: credentialError,
      hasProject: !!record,
      ragInitialized: !!ragExists,
      env: process.env,
    }));

    // Check 5: git readiness — validity, not mere presence. Validates that
    // origin is real (not a YOUR-ORG/YOUR-REPO placeholder) AND reachable, that
    // the configured working branch is checked out, and that a baseline commit
    // exists. Previously this passed on ANY non-empty `git remote get-url origin`,
    // so a fresh project with a placeholder remote and no branch/baseline read
    // GREEN while build/ship/push would fail (the 2026-06-22 UAT false-green).
    if (record) {
      for (const c of checkGitReadiness({ projectRoot: record.root, projectJson })) {
        checks.push(c);
      }
      // Check 6: secret-scan posture (backlog.feat.preflight-secret-scan-posture) — is the gitleaks
      // pre-commit gate armed, with which scanner, at which version against the pin. Observation only.
      checks.push(checkSecretScanPosture({ projectRoot: record.root }));
      // Check 7: test runner (backlog.feat.detect-project-test-runner). Reports a FRESH detection and
      // never writes: rks_preflight is tokenless and write-free, so write is false (ARCH decision).
      // Advisory: an unsupported, missing or failed detection is reported, never a preflight failure.
      checks.push(buildTestRunnerCheck({ projectRoot: record.root, write: false }));
    } else {
      checks.push({
        name: "github_remote",
        passed: false,
        detail: null,
        hint: "Project not attached — run rks_init first",
      });
    }

    // backlog.fix.child-prompt-drift-check-preflight-and-doctor: a not-applicable row (prompt_drift
    // in the shell itself) is NEUTRAL — it is not a pass, and it must not fail the aggregate either.
    // An advisory row (test_runner) reports guidance; it must not fail the aggregate.
    const allPassed = checks.every(c => c.notApplicable === true || c.advisory === true || c.passed);

    // Build workflow info from branch topology config
    let workflowInfo = null;
    if (record) {
      const branchConfig = getBranchConfig(record, projectJson);
      const workflowConfig = getWorkflowConfig(record, projectJson);
      const isCustomWorkflow = branchConfig.working !== branchConfig.integration;

      workflowInfo = {
        workingBranch: branchConfig.working,
        integrationBranch: branchConfig.integration,
        productionBranch: branchConfig.production,
        workflow: isCustomWorkflow
          ? "plan → exec → promote → ship"
          : "plan → exec → ship",
        notes: []
      };

      if (workflowConfig.workingBranchLocal) {
        workflowInfo.notes.push(`Working branch (${branchConfig.working}) is local-only`);
      }
      if (!workflowConfig.autoMergeIntegration) {
        workflowInfo.notes.push("Auto-merge disabled: call rks_promote from an ops Governor session (/ops skill) to control when builds trigger");
      }
      if (isCustomWorkflow) {
        workflowInfo.notes.push(`Use rks_promote from an ops Governor session (/ops skill) to merge ${branchConfig.working} → ${branchConfig.integration}`);
      }
    }

    // backlog.fix.clean-machine-honesty: report the version we are RUNNING (module-load), beside the
    // version on DISK. This line used to call readRksVersion(), which re-read package.json — so it
    // announced the disk version next to a checks array produced by whatever code Node had loaded
    // at startup. After a `git checkout <newtag>` without a server restart, those are different
    // builds, and the field was confidently naming the wrong one.
    return { content: [{ type: "text", text: JSON.stringify({ ok: allPassed, rksVersion: LOADED_RKS_VERSION, diskRksVersion: readDiskRksVersion(), checks, workflowInfo }, null, 2) }] };
  });

  registerHandler("rks_validate_story", async (cleanArgs, ctx) => {
    const input = validateStorySchema.parse(cleanArgs);
    const context = await loadContext(input.projectId);
    const result = await validateStory({ projectId: input.projectId, problemId: input.problemId, projectRoot: context.record.root });
    return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
  });

  registerHandler("rks_plan_ready", async (cleanArgs, ctx) => {
    const _governorToken = ctx.governorToken;
    const input = planReadySchema.parse(cleanArgs);
    const context = await loadContext(input.projectId);
    const projectRoot = context.record.root;
    // backlog.fix.governor-state-tool-admission-gaps: a non-story caller (open/qa/ship/ops
    // flow) gets the read-only probe — no stale-executing phase write. No token or an
    // invalid token yields session = null and keeps the default healing path.
    const session = _governorToken && validateToken(_governorToken) ? getSession(_governorToken) : null;
    const result = await runPlanReadyTool({
      projectId: input.projectId,
      problemId: input.problemId,
      projectRoot,
      readOnly: isPlanReadyReadOnly(session),
    });
    return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
  });

  registerHandler("rks_exec", async (cleanArgs, ctx) => {
    const tool = ctx.tool;
    const _governorToken = ctx.governorToken;
    const input = execSchema.parse(cleanArgs);
    let res;
    try {
      res = await runExecTool(input);
    } catch (err) {
      // If exec throws before touching any files (e.g. note-step gate, pre-exec validation),
      // roll chain state back to refining (phase is reset to arch-approved) so rks_plan / rks_plan_ready / rks_exec_abort are accessible.
      if (_governorToken && validateToken(_governorToken)) {
        const isPreExecRejection = err instanceof McpError && err.message?.includes('note step');
        const resultKey = isPreExecRejection ? 'exec.no_actions' : 'exec.error';
        advanceStateOnResult(_governorToken, resultKey);
      }
      throw err;  // re-throw so MCP framework surfaces the error to the caller
    }
    // Governor state machine: advance state based on exec result.
    //
    // backlog.fix.planned-state-plan-contents-disclosure: a DRY RUN must not move the chain
    // on this path either. A dry run returns ok:true, so without this guard resultKey is
    // 'exec.ok' and the session advances exactly as if the plan had been applied — leaving
    // the entry-transition guard above a half-fix that silently did nothing.
    if (_governorToken && validateToken(_governorToken) && !isStatePreservingCall(tool, cleanArgs)) {
      const resultKey = res.ok ? 'exec.ok' : 'exec.failed';
      const resultTransition = advanceStateOnResult(_governorToken, resultKey);
      if (resultTransition?.transitioned) {
        res._governorState = { from: resultTransition.previousState, to: resultTransition.newState };
        try {
          getTelemetryCollector().emit('governor.state.transition', input.projectId, {
            tool, resultKey,
            from: resultTransition.previousState,
            to: resultTransition.newState,
            trigger: 'tool_result',
          });
        } catch { /* telemetry is best-effort */ }
      }
    }
    return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
  });

  registerHandler("rks_exec_abort", async (cleanArgs, ctx) => {
    const res = await runExecAbortTool(cleanArgs);
    return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
  });

  registerHandler("rks_apply", async (cleanArgs, ctx) => {
    const input = applySchema.parse(cleanArgs);
    const res = await runApplyTool(input);
    return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
  });

  registerHandler("rks_guardrails_simulate", async (cleanArgs, ctx) => {
    const input = guardrailSimSchema.parse(cleanArgs);
    const context = await loadContext(input.projectId);
    const projectRoot = context.record.root;
    const result = simulateGuardrailPolicy(projectRoot, input.label || "");
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify(result, null, 2),
        },
      ],
    };
  });

  registerHandler("rks_approve", async (cleanArgs, ctx) => {
    const projectId = cleanArgs?.projectId || ctx.args?.projectId;
    const planId = cleanArgs?.planId || ctx.args?.planId;
    const confirm = (cleanArgs?.confirm !== undefined) ? cleanArgs.confirm : ctx.args?.confirm;
    const reason = cleanArgs?.reason || ctx.args?.reason;
    if (!projectId || !planId || typeof confirm !== "boolean") {
      throw new McpError(
        ErrorCode.InvalidParams,
        "rks_approve: required params projectId, planId, confirm"
      );
    }
    const context = await loadContext(projectId);
    const { approve } = await import("../approve.mjs");
    const res = await approve({
      projectRoot: context.record.root,
      planId,
      confirm,
      reason,
    });
    return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
  });

  registerHandler("rks_story_create", async (cleanArgs, ctx) => {
    const STORY_TEMPLATES = {
      "react-component": {
        targetFiles: [
          { path: "src/components/${name}.tsx", op: "create", desc: "${name} component" },
          { path: "src/components/${name}.test.tsx", op: "create", desc: "${name} unit tests" },
        ],
        content: `## Problem

Describe what problem this component solves.

## Goal

A reusable \${name} component that...

## Target Files

- src/components/\${name}.tsx
- src/components/\${name}.test.tsx

## Acceptance Criteria

- [ ] Component renders correctly
- [ ] Props are properly typed
- [ ] Unit tests cover main scenarios
- [ ] Accessibility considerations addressed`
      },
      "api-endpoint": {
        targetFiles: [
          { path: "src/api/${name}.ts", op: "create", desc: "${name} API endpoint" },
          { path: "src/api/${name}.test.ts", op: "create", desc: "${name} integration tests" },
        ],
        content: `## Problem

Describe the API need.

## Goal

A RESTful endpoint for \${name} operations.

## Target Files

- src/api/\${name}.ts
- src/api/\${name}.test.ts

## Acceptance Criteria

- [ ] Endpoint handles GET/POST/PUT/DELETE as needed
- [ ] Input validation implemented
- [ ] Error responses follow API conventions
- [ ] Integration tests verify behavior`
      },
      "cli-command": {
        targetFiles: [
          { path: "packages/cli/src/commands/${name}.mjs", op: "create", desc: "${name} CLI command" },
        ],
        content: `## Problem

Describe the CLI need.

## Goal

A CLI command \`rks \${name}\` that...

## Target Files

- packages/cli/src/commands/\${name}.mjs

## Acceptance Criteria

- [ ] Command registered in CLI
- [ ] Help text describes usage
- [ ] Options/flags implemented
- [ ] Error handling for invalid inputs`
      }
    };

    const input = z.object({
      projectId: z.string(),
      name: z.string(),
      title: z.string().optional(),
      desc: z.string().optional(),
      template: z.string().optional(),
    }).parse(cleanArgs);

    const context = await loadContext(input.projectId);
    const notesDir = path.join(context.record.root, "notes");

    // Build filename
    const filename = `backlog.feat.${input.name}`;
    const notePath = path.join(notesDir, `${filename}.md`);

    if (fs.existsSync(notePath)) {
      throw new McpError(ErrorCode.InvalidRequest, `Story already exists: ${filename}`);
    }

    // Get template or use default
    const template = input.template ? STORY_TEMPLATES[input.template] : null;

    // Substitute variables in template
    const substitute = (str) => str.replace(/\$\{name\}/g, input.name);
    const substituteTarget = (t) => typeof t === 'object' ? { ...t, path: substitute(t.path), desc: substitute(t.desc) } : substitute(t);

    // Build frontmatter
    const frontmatter = {
      id: filename,
      title: input.title || `Add ${input.name}`,
      desc: input.desc || `Story for ${input.name}`,
      created: Date.now(),
      updated: Date.now(),
      status: "not-implemented",
      targetFiles: template ? template.targetFiles.map(substituteTarget) : [],
      phase: "draft",
    };

    // Build body content
    let body = template ? substitute(template.content) : `## Problem

Describe the problem clearly and concisely.

## Goal

Describe the desired outcome.

## Target Files

- (add target files)

## Acceptance Criteria

- [ ] (clear, testable criteria)`;

    // Write the note
    const content = `---
${Object.entries(frontmatter).map(([k, v]) => {
        if (Array.isArray(v)) {
          if (v.length === 0) return `${k}:`;
          if (typeof v[0] === 'object') {
            return `${k}:\n${v.map(item => {
              return Object.entries(item).map(([ik, iv], idx) =>
                `  ${idx === 0 ? '- ' : '  '}${ik}: "${iv}"`
              ).join('\n');
            }).join('\n')}`;
          }
          return `${k}:\n${v.map(item => `  - "${item}"`).join('\n')}`;
        }
        return `${k}: ${typeof v === 'string' ? `"${v}"` : v}`;
      }).join('\n')}
---

${body}
`;
    fs.writeFileSync(notePath, content, "utf8");

    return {
      content: [{
        type: "text",
        text: JSON.stringify({
          ok: true,
          filename,
          path: path.relative(context.record.root, notePath),
          template: input.template || null,
          targetFiles: frontmatter.targetFiles,
        }, null, 2),
      }],
    };
  });

  registerHandler("rks_refine", async (cleanArgs, ctx) => {
    const input = refineSchema.parse(cleanArgs);
    const context = await loadContext(input.projectId);
    const projectRoot = context.record.root;
    const res = await runRefineTool({ projectRoot, ...input });
    return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
  });

  registerHandler("rks_refine_apply", async (cleanArgs, ctx) => {
    const tool = ctx.tool;
    const _governorToken = ctx.governorToken;
    const input = refineApplySchema.parse(cleanArgs);
    const context = await loadContext(input.projectId);
    const projectRoot = context.record.root;
    // backlog.fix.note-write-leaves-stale-index: an ok apply that changed the note commits it, so it
    // does not stay dirty. runRefineApplyTool writes exactly this path.
    const storyRel = path.join("notes", `${input.problemId}.md`);
    const readStoryBytes = () => fs.readFileSync(path.join(projectRoot, storyRel));
    let bytesBefore = null;
    try { bytesBefore = readStoryBytes(); } catch { /* unreadable before: an ok apply still commits */ }
    // backlog.fix.approved-story-refine-to-planner-note: the section heading names the run or the
    // session (by a hash of its token, never the token itself).
    const session = _governorToken && validateToken(_governorToken) ? getSession(_governorToken) : null;
    const sectionLabel = plannerNoteSectionLabel({ runId: session?.runId ?? null, sessionToken: session ? _governorToken : null });
    // The planner note as it was before a restore, so a failed restore commit can put it back.
    let restorePlannerBefore = null;
    if (input.refinements.some((r) => r?.type === "restore_approved_story")) {
      try { restorePlannerBefore = fs.readFileSync(path.join(projectRoot, "notes", `${input.problemId}.planner-note.md`)); } catch { /* no planner note yet */ }
    }
    const res = await runRefineApplyTool({ projectRoot, ...input, sectionLabel });
    // backlog.fix.restore-story-staled-by-refine: restore_approved_story wrote the story AND the
    // planner note. Commit both paths in one commit, and report ok: false unless git holds exactly
    // what restore wrote (see commitRestoredStory).
    if (res?.ok === true && res.storyRestored === true && res.plannerNotePath && bytesBefore) {
      await commitRestoredStory({
        res, projectRoot, storyRel, tool, problemId: input.problemId, storyBefore: bytesBefore, plannerBefore: restorePlannerBefore,
      });
      return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
    }
    // On an approved story the apply wrote only the planner note: commit that path and nothing else.
    const plannerNoteRel = res?.plannerNotePath && res.plannerNoteWritten === true ? res.plannerNotePath : null;
    const noteRel = plannerNoteRel || storyRel;
    let plannerNoteWrittenText = null;
    if (plannerNoteRel) {
      try { plannerNoteWrittenText = fs.readFileSync(path.join(projectRoot, plannerNoteRel), "utf8"); } catch { /* reported by the read-back below */ }
    }
    // backlog.fix.refine-keeps-approved-story-plannable: on an approved story the apply may also have set
    // the story's phase back to arch-approved. Then the story goes in the same commit as the planner note.
    // Decided from the write itself (storyUnchanged false), never from the phase read back.
    const storyWritten = res?.ok === true && Boolean(res.plannerNotePath) && res.storyUnchanged === false;
    // Git calls on the project's own index, never one inherited from a parent git process.
    const projectIndexEnv = { ...process.env };
    delete projectIndexEnv.GIT_INDEX_FILE;
    const gitOpts = { cwd: projectRoot, env: projectIndexEnv, encoding: "utf8", timeout: 30_000 };
    // The story's index entry and HEAD before anything is staged, so a commit that does not land can put
    // back exactly that entry. null means it could not be read: the story is then not staged at all.
    let storyIndexBefore = null;
    let headBefore = null;
    if (storyWritten) {
      const listed = spawnSync("git", ["ls-files", "-s", "-z", "--", storyRel], gitOpts);
      if (!listed.error && listed.status === 0) storyIndexBefore = listed.stdout;
      const head = spawnSync("git", ["rev-parse", "-q", "--verify", "HEAD"], gitOpts);
      if (!head.error && head.status === 0) headBefore = head.stdout.trim();
    }
    let storyStaged = false;
    let commitThrew = false;
    if (res?.ok === true) {
      let committed = null;
      try {
        const changed = plannerNoteRel
          ? true
          : (() => { const bytesAfter = readStoryBytes(); return !bytesBefore || !bytesBefore.equals(bytesAfter); })();
        if (changed) {
          // commitAndEmbedNote stages only notePath: the caller stages its extra paths itself.
          let stageError = null;
          if (storyWritten && plannerNoteRel) {
            if (storyIndexBefore === null) {
              stageError = `the index entry of ${storyRel} could not be read, so it was not staged`;
            } else {
              const staged = spawnSync("git", ["add", "--", storyRel], gitOpts);
              storyStaged = true;
              if (staged.error) stageError = staged.error.message || String(staged.error);
              else if (staged.status !== 0) stageError = `staging ${storyRel} failed: ${(staged.stderr || "").trim() || `exit ${staged.status}`}`;
            }
          }
          if (stageError) {
            res.commitOk = false;
            res.commitError = stageError;
          } else {
            committed = await commitAndEmbedNote({
              projectRoot,
              notePath: noteRel,
              commitMessage: buildDendronCommitMessage(tool, input.problemId),
              provenanceTool: tool,
              ...(storyWritten && plannerNoteRel ? { extraStagePaths: [storyRel] } : {}),
            });
            for (const key of ["commitOk", "commitId", "commitError", "commitWarning", "noteClean", "dirtyPaths"]) {
              if (committed[key] !== undefined) res[key] = committed[key];
            }
          }
        }
      } catch (err) {
        commitThrew = true;
        res.commitOk = false;
        res.commitError = err?.message || String(err);
      }
      // Runs only after a commit that landed, outside the commit's try: a throw here is not a failed commit.
      if (plannerNoteRel && committed?.commitOk === true) {
        try {
          Object.assign(res, plannerNoteHookReadBack(projectRoot, plannerNoteRel, plannerNoteWrittenText));
        } catch (err) {
          res.hookReadBackError = err?.message || String(err);
        }
      }
      // When the commit call threw, decide from git whether a commit holding the story landed anyway:
      // HEAD moved and the story's blob at HEAD differs from its blob at the old HEAD.
      let landed = res.commitOk === true;
      if (!landed && commitThrew && storyWritten && headBefore) {
        const headNow = spawnSync("git", ["rev-parse", "-q", "--verify", "HEAD"], gitOpts);
        const blobNow = spawnSync("git", ["rev-parse", "-q", "--verify", `HEAD:${storyRel}`], gitOpts);
        const blobThen = spawnSync("git", ["rev-parse", "-q", "--verify", `${headBefore}:${storyRel}`], gitOpts);
        landed = !headNow.error && headNow.status === 0 && headNow.stdout.trim() !== headBefore
          && !blobNow.error && blobNow.status === 0
          && blobNow.stdout.trim() !== (blobThen.status === 0 ? blobThen.stdout.trim() : "");
        if (landed) res.commitLanded = true;
      }
      // The commit did not land: put the story back to its bytes from before the apply, and its index
      // entry back to exactly the entry it had (or none). Report the phase read back from that file.
      // The planner note is left as it is.
      // backlog.fix.refine-apply-story-putback-restores-separately: the file half and the index half each
      // run whatever the other did, and each is reported from a read-back, not from the absence of a throw.
      if (storyWritten && !landed && bytesBefore) {
        let fileError = null;
        try {
          fs.writeFileSync(path.join(projectRoot, storyRel), bytesBefore);
        } catch (err) {
          fileError = err?.message || String(err);
        }
        let indexError = null;
        if (storyStaged) {
          const steps = [["rm", "--cached", "-f", "-q", "--ignore-unmatch", "--", storyRel]];
          if (storyIndexBefore) steps.push(["update-index", "-z", "--index-info"]);
          for (const args of steps) {
            try {
              const ran = spawnSync("git", args, { ...gitOpts, input: args[0] === "update-index" ? storyIndexBefore : undefined });
              if (ran.error || ran.status !== 0) {
                indexError = `git ${args[0]} failed while restoring the index entry of ${storyRel}: ${ran.error?.message || (ran.stderr || "").trim() || `exit ${ran.status}`}`;
              }
            } catch (err) {
              indexError = `git ${args[0]} failed while restoring the index entry of ${storyRel}: ${err?.message || String(err)}`;
            }
            if (indexError) break;
          }
        }
        // Read-back of the file half: the story bytes now against the bytes from before the apply.
        let fileNow = null;
        try { fileNow = readStoryBytes(); } catch (err) { fileError = fileError || `reading ${storyRel} back failed: ${err?.message || String(err)}`; }
        const fileRestored = fileNow !== null && bytesBefore.equals(fileNow);
        if (!fileRestored && !fileError) fileError = `${storyRel} does not hold its bytes from before the apply after the restore`;
        // Read-back of the index half: the story's index entry now against the entry from before the apply.
        let indexRestored = null;
        if (storyIndexBefore !== null) {
          const listedNow = spawnSync("git", ["ls-files", "-s", "-z", "--", storyRel], gitOpts);
          const readable = !listedNow.error && listedNow.status === 0;
          indexRestored = readable && listedNow.stdout === storyIndexBefore;
          if (!indexRestored && !indexError) {
            indexError = readable
              ? `the index entry of ${storyRel} does not match its entry from before the apply after the restore`
              : `reading the index entry of ${storyRel} back failed: ${listedNow.error?.message || (listedNow.stderr || "").trim() || `exit ${listedNow.status}`}`;
          }
        }
        res.storyFileRestored = fileRestored;
        res.storyIndexRestored = indexRestored;
        if (fileError) res.storyFileRestoreError = fileError;
        if (indexError) res.storyIndexRestoreError = indexError;
        const restoreErrors = [fileError, indexError].filter(Boolean);
        if (restoreErrors.length) res.storyRestoreError = restoreErrors.join("; ");
        res.storyUnchanged = fileRestored;
        // The phase is read back from the file whenever the file is readable.
        res.phase = null;
        res.phaseChanged = null;
        if (fileNow !== null) {
          try {
            res.phase = readNote(resolveNotesDir(projectRoot), input.problemId).phase ?? null;
            res.phaseChanged = fileRestored ? false : null;
            delete res.phaseError;
          } catch (err) {
            res.phaseError = err?.message || String(err);
          }
        }
      }
    }
    // backlog.fix.build-governor-self-heal: EMIT THE ESCALATION.
    //
    // `advanceStateOnResult` was reachable ONLY on `res.decomposed`, so a refine that changed
    // nothing never emitted a result key at all — and the state machine's `refine_apply.noop`
    // entry would have been unreachable dead code no matter where we put it. The signal has to
    // actually be sent, or the Governor stays in `refining` and re-plans forever.
    // backlog.fix.refine-inapplicable-status: a DISTINCT key for the new status.
    // Emitting 'refine_apply.noop' for it would increment the consecutive-no-op
    // streak; emitting nothing at all would leave the streak neither incremented
    // NOR cleared, so a later genuine no-op would still count as the second. The
    // reset branch in governor-token.mjs fires on any key that is not
    // 'refine_apply.noop', which is what makes a distinct key sufficient here.
    if (_governorToken && validateToken(_governorToken)
        && (res.status === "refine_noop" || res.status === "refine_inapplicable")) {
      const resultKeyForStatus = res.status === "refine_inapplicable"
        ? 'refine_apply.inapplicable'
        : 'refine_apply.noop';
      const resultTransition = advanceStateOnResult(_governorToken, resultKeyForStatus);
      // backlog.fix.refine-noop-escalation-false-positive: this used to be gated on
      // `resultTransition?.transitioned`, which suppressed BOTH the response field and the
      // telemetry emit whenever state did not change. A first no-op now deliberately SELF-LOOPS
      // (refining -> refining), so `transitioned` is false on exactly the case a caller most
      // needs to see — the counter ticked, the run continues, and nothing was reported. Report
      // on any non-null result instead; `transitioned` is still surfaced so a caller can tell a
      // self-loop from a real move. Scoped to this block only: the other advanceStateOnResult
      // call sites in this file keep their original guard.
      if (resultTransition) {
        res._governorState = {
          from: resultTransition.previousState,
          to: resultTransition.newState,
          transitioned: resultTransition.transitioned,
          // The key that actually drove the table lookup. On a repeat this is
          // 'refine_apply.noop_repeated', so the response cannot claim the wrong key.
          resultKey: resultTransition.effectiveResultKey,
        };
        try {
          getTelemetryCollector().emit('governor.state.transition', input.projectId, {
            tool, resultKey: resultTransition.effectiveResultKey,
            from: resultTransition.previousState,
            to: resultTransition.newState,
            transitioned: resultTransition.transitioned,
            trigger: res.status,
          });
        } catch { /* telemetry is best-effort */ }
      }
    }
    return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
  });

  registerHandler("rks_ready", async (cleanArgs, ctx) => {
    const rksReadySchema = z.object({
      projectId: z.string(),
      problemId: z.string(),
    });
    const input = rksReadySchema.parse(cleanArgs);
    const context = await loadContext(input.projectId);
    const projectRoot = context.record.root;
    const { runRksReadyTool } = await import("../refine.mjs");
    const res = await runRksReadyTool({ projectRoot, problemId: input.problemId, projectId: input.projectId });
    return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
  });

  registerHandler("rks_review", async (cleanArgs, ctx) => {
    const input = z.object({
      projectId: z.string(),
      problemId: z.string().optional(),
      targetBranch: z.string().optional(),
    }).parse(cleanArgs);
    const { runReview } = await import('../review.mjs');
    const result = await runReview({
      projectId: input.projectId,
      problemId: input.problemId,
      targetBranch: input.targetBranch || 'staging',
    });
    return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
  });
}
