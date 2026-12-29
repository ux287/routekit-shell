const PLANNER_DEBUG = process.env.ROUTEKIT_PLANNER_DEBUG === "1";
const MAX_NOTE_ONLY_RETRIES = 2; // Retry up to 2 times when LLM produces only note steps

// Canonical list of step types that rks_exec can execute.
// Both the planner (validateStep) and exec (note-step safety net) reference this constant
// so the two cannot diverge silently.
export const VALID_STEP_TYPES = ['search_replace', 'create_file', 'edit_file', 'delete_file', 'run_command'];
// getCodeSnippets now accessed via planner-context.mjs (fetchCodeSnippets/getCodeContext)
import { reviewPlan, computePlanHash, checkOpMatch, isSynthesizedBody } from "./plan-quality.mjs";
import { createTargetPathsMatch } from "../shared/create-target-path-match.mjs";
import { classifyMarkerFailure } from "./failure-classification.mjs";
import { getLastEmbedTime, ensureRagIndex, runRagEmbed } from "@routekit/rag";
import { runRefineTool, classifyStoryTdd } from "./refine.mjs";
import { runPlanReadyTool } from "./plan-ready.mjs";
import { checkGuardClearance, displaySafeDeep, guardCheckIssue } from "../shared/guard-review-store.mjs";
import { updateField, resolveNotesDir } from "../dendron.mjs";
import { validateTransition, getValidNextPhases } from "../workflow/state-machine.mjs";
import { PLANNABLE_PHASES } from "../workflow/phases.mjs";
import {
  truncateText,
  extractSectionLines,
  detectFileMetadata,
  guessFilePath,
  buildContentForPath,
  parseListAndTables,
  isParserWork,
  isTestWork,
  isDocWork,
  summarizeProblemNote,
  readPackageScripts,
  formatScriptsForPrompt,
  readSnippet,
  extractSnippet,
  readSnippetForTarget,
  normalizeRagPath,
  getCodemapPath,
  getAnalysisPath,
  readCodemap,
  readAnalysis,
  classifyPlanStatus,
  runsRoot,
  detectFrameworkFromFiles,
  writeJson,
} from "./planner-prompts.mjs";
import { loadStory } from "../shared/story-loader.mjs";
import { fetchCodeSnippets, injectCodeSnippetsIntoPrompt, extractKeywordsFromStory, getCodeContext, isRagIndexFresh, getChangedNotesSinceEmbed, gatherTargetContext, hasRagTruncation, extractSearchReplaceBlocks } from "./planner-context.mjs";

/**
 * Normalize targetFiles from frontmatter to a consistent object format.
 * Supports both string format and object format:
 * - String: "src/foo.ts" → { path: "src/foo.ts", action: "EDIT" }
 * - Object: { path: "src/foo.ts", action: "CREATE" } → unchanged
 * - Legacy: { path: "src/foo.ts", create: true } → { path: "src/foo.ts", action: "CREATE" }
 *
 * @param {Array<string|object>} targetFiles - Array of targetFiles from frontmatter
 * @returns {Array<{path: string, action: string, reason?: string}>}
 */
// Re-export from shared module — single source of truth for targetFiles normalization
export { normalizeTargetFiles } from "../shared/normalize-target-files.mjs";

// fetchCodeSnippets, injectCodeSnippetsIntoPrompt extracted to ./planner-context.mjs
// plannerDebug defined in planner-context.mjs

// extractKeywordsFromStory extracted to ./planner-context.mjs

import fs from "fs";
import path from "path";
import { spawnSync } from "child_process";
import yaml from "js-yaml";
import matter from "gray-matter";
import { isRequirementCoverageComplete } from "../exec/test-results.mjs";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import { loadNoteContent, resolveNotePath } from "../dendron-notes.mjs";
import { getRagContext } from "../rag-context.mjs";
import { runLlmPlanner, llmTimeoutEvidence, validateSearchReplacePatterns as validateSearchPatternsFromPlanner, extractMustEditPaths } from "../llm/planner.mjs";
import { isImplementationReady, runReviewerMode } from "../llm/reviewer.mjs";
import { parseTargetsFromMarkdown, loadEditableTargets, resolveTargetPaths, looksLikeGlob, parseImplementationCodeBlocks } from "../llm/targets.mjs";
import { validateSearchReplacePatterns, autoCorrectSearchPatterns, isIdentityHunk } from "../validation/search-replace.mjs";
import { extractCreateFileBlocks } from "./planner-utils.mjs";
import { detectCreateFileDirective, countAcceptanceCriteria, CREATE_FILE_MAX_AC, orchestrateLlmPlanning } from "./planner-llm.mjs";
import { persistAndFinalize } from "./planner-persistence.mjs";
import {
  repoRoot,
  ensureDir,
  slugify,
  pascalCase,
  listRelativeFiles,
  extractPageName,
  buildPageContent,
  loadContext,
  enforceGuardrail,
  isProtectedPath,
} from "./project.mjs";
import { execSync } from "child_process";
import { getCurrentBranch, isWorkingTreeClean, getUncommittedFiles, commitFiles, findLatestRunDir, getStagingSyncStatus, isRuntimeArtifact } from "../utils/git.mjs";
import { getTelemetryCollector } from "@routekit/telemetry";


// isRagIndexFresh, getChangedNotesSinceEmbed extracted to ./planner-context.mjs

import { MAX_SNIPPET_LINES } from "./planner-utils.mjs";

// truncateText extracted to ./planner-prompts.mjs

// extractSectionLines extracted to ./planner-prompts.mjs

// detectFileMetadata extracted to ./planner-prompts.mjs

// guessFilePath extracted to ./planner-prompts.mjs

// buildContentForPath extracted to ./planner-prompts.mjs

// parseListAndTables, isParserWork, isTestWork, isDocWork extracted to ./planner-prompts.mjs

import { resolveTarget } from "./planner-note-steps.mjs";

// Re-export extractMustEditPaths so consumers can import it from this module
export { extractMustEditPaths } from "../llm/planner.mjs";

/**
 * Post-generation filter: remove any create_file steps whose path is in mustEditPaths.
 * Provides a belt-and-suspenders guard against LLM ignoring prompt instructions.
 * @param {Array} steps - Plan steps from LLM output
 * @param {string[]} mustEditPaths - Paths that must use search_replace, never create_file
 * @returns {Array} Filtered steps
 */
export function filterMustEditSteps(steps, mustEditPaths) {
  if (!Array.isArray(steps) || !mustEditPaths?.length) return steps;
  const mustEditSet = new Set(mustEditPaths);
  const filtered = steps.filter(s => {
    if (s.action !== 'create_file') return true;
    const p = s.path || s.target;
    return !mustEditSet.has(p);
  });
  if (filtered.length < steps.length) {
    const stripped = steps
      .filter(s => s.action === 'create_file' && mustEditSet.has(s.path || s.target))
      .map(s => s.path || s.target);
    console.error(`[planner] mustEdit guard: stripped ${steps.length - filtered.length} create_file step(s) for op:edit/@@SEARCH target(s): ${stripped.join(', ')}`);
  }
  return filtered;
}

/**
 * Build the LOUD structural-failure signal for an un-authorable create-only target: the
 * planner has NO model-escalation ladder, so when the LLM returns no usable content for an
 * op:create target we must FAIL LOUD, not stub-and-succeed (a placeholder file would ship).
 * Carries a machine-readable discriminator (failureClass:'structural') the outer refine→plan
 * loop keys on to short-circuit, plus a message NAMING the target(s) and stating the failure
 * is NOT refinable — distinct from the generic refinable "run rks_refine" hint.
 * PARTs A/B of backlog.fix.planner-note-step-degeneracy.
 * @param {string[]} uncoveredCreateTargets
 * @returns {{ failureClass:string, uncoveredCreateTargets:string[], refinable:false, message:string }}
 */
/**
 * backlog.fix.planner-llm-timeout-terminal-and-diagnosable: a planner LLM call that exceeded
 * RKS_LLM_TIMEOUT_MS is terminal. Returns the failure payload runPlanTool returns before the
 * create-unauthorable check and the note-only retry, or null when llmDebug carries no
 * llm_timeout reason. Pure; compares against the literal so this module gains no import.
 * The claude child's observed state on llmDebug (backlog.fix.planner-llm-call-progress-and-timeout-evidence.
 * heartbeat-and-timeout-state) is copied onto the failure, each field only when present.
 */
const LLM_TIMEOUT_OBSERVED_FIELDS = [
  "childSpawned", "stdoutBytes", "stderrBytes", "msSinceLastOutput", "lastEventType", "stderrTail", "elapsedMs", "noSpawnPath",
];

export function buildLlmTimeoutFailure({ llmStatus, llmDebug } = {}) {
  if (!llmDebug || llmDebug.reason !== "llm_timeout") return null;
  const error = llmDebug.error || null;
  return {
    ok: false,
    status: "refinement_required",
    reason: "llm_timeout",
    error,
    llmStatus,
    llmError: error,
    ...Object.fromEntries(LLM_TIMEOUT_OBSERVED_FIELDS.filter((k) => llmDebug[k] !== undefined).map((k) => [k, llmDebug[k]])),
    hint: "The planner's LLM call timed out. Raise RKS_LLM_TIMEOUT_MS in the rks MCP server env and restart the MCP server, or reduce the story's size, then re-plan.",
  };
}

export function buildStructuralFailure(uncoveredCreateTargets) {
  const targets = Array.isArray(uncoveredCreateTargets) ? uncoveredCreateTargets.filter(Boolean) : [];
  const named = targets.join(", ") || "(unnamed create target)";
  return {
    failureClass: "structural",
    uncoveredCreateTargets: targets,
    refinable: false,
    // ADDITIVE reword only. tests/unit/planner-note-step-degeneracy.test.mjs pins
    // /no usable content/i, /hand-author/i, /escalate to a stronger model/i and
    // /will not help/i, and pins that this message must NOT say "run rks_refine".
    // The added sentence names the concrete fix, which plan-ready now catches up front.
    message: `planner could not author create-only target(s) ${named} — the model returned no usable content. Add a fenced code block containing real file content immediately after the "// CREATE FILE:" directive for each target, then re-plan. Hand-author the file(s) or escalate to a stronger model; decompose/analyze will not help.`,
  };
}

function validateStep(step, allowedTargets = null, projectRoot = repoRoot) {
  if (!step || typeof step !== "object") return null;
  if (step.action === "note") return step;
  const containsDiffMarkers = (text) => {
    if (!text || typeof text !== "string") return false;
    if (/diff --git/i.test(text)) return true;
    if (/^@@/m.test(text)) return true;
    if (/^\+\+\+ /m.test(text) || /^--- /m.test(text)) return true;
    const lines = text.split("\n");
    return lines.some((line) => {
      if (/^---\s*$/.test(line) || /^\+\+\+\s*$/.test(line)) return false;
      return /^\+[^\s]/.test(line) || /^-[^\s]/.test(line);
    });
  };
  const hasMergeMarkers = (text) => {
    if (!text || typeof text !== "string") return false;
    // Match actual git merge markers (at line start with proper context)
    // Avoids false positives on visual separators like "===================="
    return /^<<<<<<<\s|^=======\s*$|^>>>>>>>\s/m.test(text);
  };
  if (step.action === "run_command") {
    if (!step.command || !step.command.trim()) return { _invalid: true, _invalidReason: "empty command", title: step.title, order: step.order };
    return step;
  }
  if (step.action === "search_replace") {
    if (!step.path || typeof step.path !== "string" || !step.path.trim() || step.path.includes("..")) {
      return { _invalid: true, _invalidReason: "missing or invalid path", title: step.title, description: step.description, order: step.order };
    }
    if (!Array.isArray(step.edits) || step.edits.length === 0) {
      return { _invalid: true, _invalidReason: "missing edits array", title: step.title, description: step.description, order: step.order };
    }
    for (const edit of step.edits) {
      if (!edit || typeof edit !== "object") {
        return { _invalid: true, _invalidReason: "invalid edit object", title: step.title, description: step.description, order: step.order };
      }
      if (!edit.search || typeof edit.search !== "string" || !edit.search.trim()) {
        return { _invalid: true, _invalidReason: "invalid edit: missing search string", title: step.title, description: step.description, order: step.order };
      }
      if (typeof edit.replace !== "string") {
        return { _invalid: true, _invalidReason: "invalid edit: missing replace string", title: step.title, description: step.description, order: step.order };
      }
    }
    // Validate file exists for search_replace
    const abs = path.join(projectRoot, step.path);
    if (!fs.existsSync(abs)) {
      return { _invalid: true, _invalidReason: "file not found for search_replace", title: step.title, description: step.description, order: step.order };
    }
    return step;
  }
  if (step.action === "edit_file" || step.action === "create_file" || step.action === "delete_file") {
    const isNotesPath = typeof step.path === "string" && step.path.startsWith("notes/");
    const isMarkdown = typeof step.path === "string" && step.path.endsWith(".md");
    if (
      !step.path ||
      typeof step.path !== "string" ||
      step.path.includes("\n") ||
      !step.path.trim() ||
      step.path.includes("..")
    ) {
      return { _invalid: true, _invalidReason: "missing or invalid path", title: step.title, description: step.description, order: step.order };
    }
    const allowedFiles = allowedTargets?.allowFiles ? new Set(allowedTargets.allowFiles) : null;
    const allowedPatterns = allowedTargets?.allowPatterns || null;
    const allowedMatch = !allowedTargets
      ? true
      : step.action === "create_file"
        ? Boolean(allowedPatterns && isProtectedPath(step.path, allowedPatterns))
        : Boolean(allowedFiles && allowedFiles.has(step.path));
    if (allowedTargets && !allowedMatch) {
      // backlog.fix.planner-note-step-false-rejection: REJECT the step — do not disguise it as a
      // note. This used to return `{action:"note", title: step.title, ...}` with NO `path` key, so
      // a step that arrived without a title (the old About-page injection did) became a note with
      // neither path nor title. hasNoteSteps then killed the whole plan, and every diagnostic —
      // which renders `path || title` — named it as the empty string. A step outside the story's
      // targets is INVALID, not documentation: drop it and record WHY, with its identity intact so
      // it can always be named.
      return {
        _invalid: true,
        _invalidReason: "path not in editable targets",
        action: step.action,
        path: step.path ?? null,
        title: step.title || step.path || `${step.action} step`,
        description: `${step.description || ""} (path not in Targets)`.trim(),
        order: step.order,
      };
    }
    if (step.action === "edit_file" && !isNotesPath && !isMarkdown) {
      const abs = path.join(projectRoot, step.path);
      if (!fs.existsSync(abs)) {
        return { _invalid: true, _invalidReason: "file not found for edit_file", title: step.title, description: step.description, order: step.order };
      }
    }
    if (step.action === "delete_file") return step;
    if (!step.content || !String(step.content).trim()) {
      return { _invalid: true, _invalidReason: "missing content", title: step.title, description: step.description, order: step.order };
    }
    if (containsDiffMarkers(step.content)) {
      return { _invalid: true, _invalidReason: "diff-style content rejected", title: step.title, description: step.description, order: step.order };
    }
    if (hasMergeMarkers(step.content)) {
      return { _invalid: true, _invalidReason: "merge markers detected", title: step.title, description: step.description, order: step.order };
    }
    return step;
  }
  return { _invalid: true, _invalidReason: "unrecognized action type", title: step.title, description: step.description, order: step.order };
}

/**
 * backlog.fix.planner-note-step-false-rejection: the single place that turns raw candidate steps
 * into a classified plan. Extracted from an inline map inside runPlanTool so it can be exercised
 * directly — the previous inline version was only reachable through a live LLM call, which is why
 * no test ever caught that it manufactured a nameless note step and threw away a valid plan.
 *
 * Returns BOTH halves deliberately:
 *   - `steps`      — everything that survived, notes included (diagnostics read this)
 *   - `noteSteps`  — the notes on their own, each ALWAYS nameable (see describeStep)
 *   - `executable` — notes stripped. THIS is what may be persisted and handed to exec.
 *
 * The split matters: exec (exec.mjs, the "safety net") throws a hard, unrefinable McpError on ANY
 * note step it finds in plan.json. So a note must never ride into the persisted plan — but it must
 * still be visible to the retry logic and the failure payload, or we are back to blaming the model
 * for steps it never wrote.
 */
export function classifySteps({ rawSteps, allowedTargets = null, projectRoot = repoRoot }) {
  const rejectionReasons = [];
  // backlog.fix.planner-dropped-step-diagnostics: the ONLY place the raw step and the reason it was
  // dropped are both in hand. Keyed on the RAW STEP OBJECT REFERENCE, so a later consumer can name a
  // drop without joining on `label`/`path` — two different steps can share a path (a kept one and a
  // dropped one), and a label-keyed join silently attributes the wrong reason to the wrong step.
  // Additive: it does not change the meaning of any existing field. See computeDroppedSteps.
  const rejectionByStep = new Map();
  const reject = (rawStep, descriptor) => {
    rejectionReasons.push(descriptor);
    rejectionByStep.set(rawStep, descriptor);
  };

  const steps = (rawSteps || [])
    .map((s) => {
      if (!s) return null;

      // backlog.fix.planner-greenfield-body-synthesis: ONE shared predicate decides "is this a
      // real body?" — the same one the create-coverage gate uses, so the two can never disagree
      // again (that divergence is what dumped greenfield plans into an unwinnable loop). It is a
      // WHOLE-BODY test: a real 200-line component containing one `// TODO:` stays executable;
      // only a body that is ONLY placeholder/comment is downgraded.
      if (s.content !== undefined && s.content !== null && !isSynthesizedBody(s.content, s.path)) {
        reject(s, describeStep(s, "placeholder content"));
        return { ...s, action: "note" };
      }

      const validated = validateStep(s, allowedTargets, projectRoot);
      if (!validated) {
        reject(s, describeStep(s, "failed validation"));
        return null;
      }
      if (validated._invalid) {
        reject(s, describeStep({ ...s, ...validated }, validated._invalidReason || "validation failed"));
        return null;
      }
      if (validated._invalidReason) {
        // NOT a drop: the step survives and stays executable. Advisory only — deliberately NOT
        // recorded in rejectionByStep, or it would be named as dropped work it never was.
        rejectionReasons.push(describeStep({ ...s, ...validated }, validated._invalidReason));
      }
      return validated;
    })
    .filter(Boolean);

  const noteSteps = steps.filter((s) => s?.action === "note");
  const executable = steps.filter((s) => s?.action && s.action !== "note");

  return {
    steps,
    noteSteps,
    executable,
    rejectionReasons,
    rejectionByStep,
    hasExecutableSteps: executable.length > 0,
  };
}

/**
 * backlog.fix.planner-dropped-step-diagnostics: the dropped-step set — the work the LLM MEANT to be
 * executable that never made it into the plan.
 *
 *   { rawSteps the LLM authored as executable }  MINUS  { classified.executable }
 *
 * Two properties are load-bearing, and both were learned the hard way:
 *
 * 1. It is an IDENTITY-keyed set difference (object reference), never label- or path-keyed.
 *    `validateStep` returns the SAME object reference for every survivor, so identity is exact.
 *    A label-keyed difference computes {P} \ {P} = ∅ when a KEPT step and a DROPPED step share path
 *    P — it loses the drop entirely, which is worse than naming it wrong.
 *
 * 2. It NEVER gates on `rejectionReasons`. That array is a SUPERSET of the drops: runPlanTool pushes
 *    advisory "missing paired test/doc" descriptors into it for steps that were KEPT and are still
 *    executable — and it pushes them into the SAME array object classifySteps returned, mutating it
 *    in place. A guard keyed on it would fire on almost every ordinary plan, and a diagnostic sourced
 *    from it would scold the LLM for steps it never got wrong. Reasons are JOINED (by identity, via
 *    rejectionByStep) onto members already established as dropped — never the other way round.
 *
 * Pure, order-independent, and total over its inputs, so it can be witnessed directly.
 */
export function computeDroppedSteps({ rawSteps = [], classified = {} }) {
  const survived = new Set(classified.executable || []);
  const reasons = classified.rejectionByStep instanceof Map ? classified.rejectionByStep : new Map();
  return (rawSteps || [])
    .filter((s) => s && s.action && s.action !== "note")
    .filter((s) => !survived.has(s))
    .map((s) => reasons.get(s) || describeStep(s, "dropped from the executable plan"));
}

// backlog.fix.plan-duplicate-create-file-steps: story-block create steps (automatedSteps) and
// reviewer create_file_block steps (llmActions) can name the same path. exec applies every
// create_file in order, so the later, trimEnd()'d copy would silently win. One create per path.
function normalizeCreatePath(s) {
  const p = s?.path || s?.target;
  return p ? path.posix.normalize(String(p).replace(/\\/g, "/")) : null;
}

/** Pure: one { path, keptId, discardedIds } per normalized path carried by 2+ create_file steps. */
export function findDuplicateCreateFileSteps(steps) {
  const byPath = new Map();
  for (const s of steps || []) {
    if (!s || s.action !== "create_file") continue;
    const key = normalizeCreatePath(s);
    if (!key) continue;
    if (!byPath.has(key)) byPath.set(key, []);
    byPath.get(key).push(s.id ?? null);
  }
  const out = [];
  for (const [p, ids] of byPath) {
    if (ids.length > 1) out.push({ path: p, keptId: ids[0], discardedIds: ids.slice(1) });
  }
  return out;
}

/** Pure (apart from the log line): keep the FIRST create_file per normalized path; other steps untouched, in order. */
export function dedupeCreateFileSteps(steps) {
  const kept = new Map();
  const out = [];
  for (const s of steps || []) {
    const key = s && s.action === "create_file" ? normalizeCreatePath(s) : null;
    if (key && kept.has(key)) {
      console.error(`[rks.plan] discarded duplicate create_file step ${s.id} for ${key} (kept ${kept.get(key).id})`);
      continue;
    }
    if (key) kept.set(key, s);
    out.push(s);
  }
  return out;
}

/**
 * backlog.fix.planner-dropped-step-diagnostics: the plan guard, as ONE pure exported decision.
 *
 * It takes RAW inputs and computes `taskMode` and `hasTargetCoverageGap` ITSELF. That is deliberate
 * and it is the whole reason the mode gate is testable: if this function were handed a pre-gated
 * `droppedWork` boolean, a caller could OR the dropped-step arm in unconditionally and nothing here
 * — and therefore no test — would be able to see it.
 *
 * THE MODE GATE: the dropped-step arm is TASK-MODE-ONLY.
 *   - Story mode (the story declares editable targets): COVERAGE governs, and nothing else. A step
 *     outside the story's targets is hard-rejected, lands in the dropped set, and MUST NOT fire the
 *     guard — otherwise one stray out-of-target step discards an otherwise-perfect, fully-covered
 *     plan. That is exactly the v0.27.0 P0 (the injected About.tsx step), and this gate is the only
 *     thing keeping it dead.
 *   - Task mode (no targets, so coverage is not computable): DROPPED WORK governs. Without this arm
 *     a task-mode plan silently ships minus every step that was dropped, and says nothing about it.
 *
 * LLM-authored `note` steps are never dropped work — commentary is not lost work, and must not cost
 * the user a build.
 */
export function evaluatePlanGuard({ combinedSteps = [], enhancedEditableTargets = null, droppedSteps = [] }) {
  const steps = combinedSteps || [];
  const targets = enhancedEditableTargets || [];
  const dropped = droppedSteps || [];

  const hasExecutableSteps = steps.some((s) => s?.action && s.action !== "note");
  const executablePaths = steps
    .filter((s) => s?.action && s.action !== "note" && s.path)
    .map((s) => s.path);
  const uncoveredTargets = targets.filter(
    (t) => !executablePaths.some((p) => p === t.path || p?.endsWith(t.path) || t.path?.endsWith(p)),
  );
  const hasTargetCoverageGap = uncoveredTargets.length > 0;

  const taskMode = targets.length === 0;
  const hasDroppedWork = taskMode && dropped.length > 0;

  const fire = !hasExecutableSteps || hasTargetCoverageGap || hasDroppedWork;
  const reason = !hasExecutableSteps
    ? "note_only"
    : hasTargetCoverageGap
      ? "coverage_gap"
      : hasDroppedWork
        ? "dropped_work"
        : null;

  return {
    fire,
    reason,
    hasExecutableSteps,
    hasTargetCoverageGap,
    taskMode,
    uncoveredTargets,
    droppedLabels: dropped.map((d) => d.label),
  };
}

/**
 * backlog.fix.planner-dropped-step-diagnostics: the retry prompt's guidance, extracted so it can be
 * witnessed. The original bug was invisible precisely because this text was built inline inside a
 * function no test could drive: it rendered "The following steps were converted to non-executable
 * notes: ." — naming nothing — and no test could see it.
 *
 * Every dropped step is named with action + path/label + title + reason. Never an empty list.
 */
export function buildRetryGuidance({ noteLabels = [], droppedSteps = [], uncoveredTargets = [] }) {
  const noteGuidance = noteLabels.length
    ? `\nThe following steps were converted to non-executable notes: ${noteLabels.join(", ")}. Rewrite them as executable create_file or search_replace actions with actual code content.`
    : "";
  const droppedGuidance = droppedSteps.length
    ? `\nThe following generated steps were DROPPED from the plan and will NOT run: ${droppedSteps
      .map((d) => {
        const named = d.title && d.title !== d.label ? `${d.label} ("${d.title}")` : d.label;
        return `${d.action || "unknown"} ${named} — ${d.reason}`;
      })
      .join("; ")}. Re-author them as valid executable steps, or leave them out deliberately.`
    : "";
  const coverageGuidance = uncoveredTargets.length
    ? `\nEnsure ALL target files have executable steps: ${uncoveredTargets.map((t) => t.path).join(", ")}`
    : "";
  return { noteGuidance, droppedGuidance, coverageGuidance, text: `${noteGuidance}${droppedGuidance}${coverageGuidance}` };
}

/**
 * backlog.fix.planner-dropped-step-diagnostics: the "No executable actions generated" description,
 * extracted so it can be witnessed.
 *
 * Renders each rejection by its `label`, NOT its `path`. `path` is `step?.path ?? null` — a step that
 * arrived without one used to render as the literal string "null: <reason>". `label` exists precisely
 * so that no step is ever unnameable (it falls back path → title → <action step>).
 */
export function buildNoExecutableDescription({ llmActions = undefined, llmDebug = null, rejectionReasons = [] }) {
  if (llmActions === null) {
    return `LLM call failed: ${llmDebug?.error || "no response received"}. ${
      llmDebug?.error === "parse failed"
        ? "Review llm-output.json - LLM response couldn't be parsed."
        : llmDebug?.error === "raw empty"
          ? "LLM returned empty response. Check API key, model limits, or prompt size."
          : llmDebug?.error === "no_api_key"
            ? "No API key configured. Set OPENAI_API_KEY or ANTHROPIC_API_KEY in .env"
            : llmDebug?.error?.includes?.("timed out")
              ? "Request timed out. Consider reducing context size or increasing RKS_LLM_TIMEOUT_MS."
              : llmDebug?.rawPreview
                ? `Raw preview: ${llmDebug.rawPreview}`
                : "Check API key/provider configuration."
    }`.trim();
  }
  if (rejectionReasons.length) {
    return `All actions failed validation. Rejections: ${rejectionReasons
      .map((r) => `${r.label}: ${r.reason}`)
      .join("; ")}${llmDebug?.rawPreview ? ` | LLM raw preview: ${llmDebug.rawPreview}` : ""}`;
  }
  return `All actions failed validation (paths/content). Review llm-output.json and snippets.${llmDebug?.rawPreview ? ` Raw: ${llmDebug.rawPreview}` : ""}`;
}

/**
 * backlog.fix.reviewer-anchor-only-targets-get-no-llm-pass: compose the raw plan step list.
 *
 * Extracted from runPlanTool (the refinement-note construction plus the combination that declares
 * `rawCombined`) so the story-mode / task-mode split can be witnessed behaviorally.
 *
 *   - LLM actions present            → [...automatedSteps, ...llmActions]
 *   - automated non-note actions     → [...automatedSteps]
 *   - otherwise, task mode           → [...automatedSteps, ...noteDrivenSteps, ...refinementNotes]
 *   - otherwise, story mode          → [...automatedSteps, ...refinementNotes]
 *
 * Story mode (the story declares editable targets) never includes the guessed note-driven steps
 * (AC-checklist lines mapped to guessed paths) nor the four boilerplate notes. The
 * llmDebug.error-keyed hints are kept in both modes.
 */
export function composePlanSteps({
  automatedSteps = [],
  llmActions = null,
  llmDebug = null,
  noteDrivenSteps = [],
  planningText = "",
  suppressScaffoldNotes = false,
  storyMode = false,
}) {
  const refinementNotes = [];
  if ((!llmActions || llmActions.length === 0) && !suppressScaffoldNotes) {
    const needsRunCommand = /run_command|whitelist|exec/i.test(planningText || "");
    if (storyMode) {
      // Story mode: no boilerplate notes — they are not read from the story and only mask the
      // real authoring cause.
    } else if (needsRunCommand) {
      refinementNotes.push(
        {
          title: "Clarify run_command whitelist",
          description: "List allowed commands (e.g., npm run test:unit, npm run lint, node scripts/...).",
          order: 900,
          action: "note",
        },
        {
          title: "Define run_command safety",
          description: "Confirm timeout, logging path, repo-root cwd, and --run-commands opt-in behavior.",
          order: 901,
          action: "note",
        },
        {
          title: "Add exec coverage",
          description: "Identify tests/docs for run_command flow (exec apply and failure logging).",
          order: 902,
          action: "note",
        }
      );
    } else {
      refinementNotes.push({
        title: "Specify actionable targets",
        description: "Add explicit files/commands or acceptance criteria so planner can emit code edits.",
        order: 900,
        action: "note",
      });
    }
    // Add error-specific refinement hints based on llmDebug.error
    const errorType = llmDebug?.error || "";
    if (errorType === "no_api_key") {
      refinementNotes.push({
        title: "Configure API key",
        description: "Set OPENAI_API_KEY or ANTHROPIC_API_KEY in your .env file.",
        order: 901,
        action: "note",
      });
    } else if (errorType === "parse failed") {
      refinementNotes.push({
        title: "Review LLM output",
        description: "Check .rks/runs/*/llm-output.json. Consider simplifying requirements or adding explicit code snippets.",
        order: 901,
        action: "note",
      });
    } else if (errorType === "raw empty") {
      refinementNotes.push({
        title: "LLM returned empty",
        description: "Possible causes: rate limiting, context too long, model unavailable. Reduce prompt size or check provider status.",
        order: 901,
        action: "note",
      });
    } else if (errorType.includes?.("timed out")) {
      refinementNotes.push({
        title: "Request timed out",
        description: "LLM request exceeded timeout. Consider increasing RKS_LLM_TIMEOUT_MS or reducing context size.",
        order: 901,
        action: "note",
      });
    }
  }

  // Combine steps: prioritize LLM actions, fall back to note-driven steps
  // Only add noteDrivenSteps/refinementNotes if we have NO actionable steps from any source
  const steps = automatedSteps || [];
  const hasLlmActions = llmActions && llmActions.length > 0;
  const hasAutomatedActions = steps.some(s => s.action !== "note");

  return hasLlmActions
    ? [...steps, ...llmActions]
    : hasAutomatedActions
      ? [...steps] // Have automated actions, skip note-driven fallbacks entirely
      : storyMode
        ? [...steps, ...refinementNotes] // Story mode: no guessed note-driven steps
        : [...steps, ...(noteDrivenSteps || []), ...refinementNotes]; // No actions, add fallback guidance
}

/**
 * backlog.fix.planner-dropped-step-diagnostics: the exhausted-retry payload, extracted so it can be
 * witnessed BEHAVIORALLY.
 *
 * It used to be built inline, and the only "test" of it was a readFileSync grep of this file's own
 * source asserting the literal text `noteSteps: combinedSteps.filter`. That grep asserted nothing
 * about behavior, broke on any refactor, and pinned a contorted expression in place — production
 * code was written the long way ROUND to keep the grep green. The field is now `noteSteps: noteLabels`
 * and this function is what the test drives.
 */
export function buildExhaustedPayload({
  combinedSteps = [],
  verdict,
  droppedSteps = [],
  rejectionReasons = [],
  frontmatterCreateFiles = [],
  llmStatus = null,
  llmError = null,
}) {
  const noteSteps = (combinedSteps || []).filter((s) => s?.action === "note");
  const noteLabels = noteSteps.map((s) => s.path || s.title || `<${s.action || "unknown"} step>`);

  // PART B (backlog.fix.planner-note-step-degeneracy): an uncovered op:create target means the plan
  // is STRUCTURALLY unauthorable — refine/decompose/analyze cannot help. Attach a loud,
  // machine-readable discriminator ADDITIVELY on top of the still-valid pinned fields.
  const createStepPaths = new Set(
    (combinedSteps || []).filter((s) => s?.action === "create_file").map((s) => s.path).filter(Boolean),
  );
  const uncoveredCreates = Array.from(frontmatterCreateFiles || [])
    .filter((p) => ![...createStepPaths].some((s) => createTargetPathsMatch(s, p)));
  const structural = uncoveredCreates.length > 0 ? buildStructuralFailure(uncoveredCreates) : null;

  return {
    payload: {
      ok: false,
      status: "refinement_required",
      reason: verdict?.reason ?? null,
      // Every entry is nameable by construction — the `<action step>` fallback is what makes the old
      // empty-string render impossible.
      noteSteps: noteLabels,
      // The steps the LLM authored as executable that never reached the plan, each carrying
      // action + path + title + reason. When something was dropped, this is NEVER empty.
      droppedSteps,
      uncoveredTargets: (verdict?.uncoveredTargets || []).map((t) => t.path),
      rejectionReasons,
      // backlog.fix.reviewer-anchor-only-targets-get-no-llm-pass: the authoring cause, under
      // distinct top-level keys. `error` is NOT reused — it is already relayed as response.error.
      ...(llmStatus !== null && llmStatus !== undefined ? { llmStatus } : {}),
      ...(typeof llmError === "string" && llmError.length > 0 ? { llmError } : {}),
      ...(structural
        ? {
          failureClass: structural.failureClass,
          uncoveredCreateTargets: structural.uncoveredCreateTargets,
          refinable: structural.refinable,
          message: structural.message,
        }
        : {}),
    },
    structural,
    noteLabels,
  };
}

/**
 * A step descriptor that can ALWAYS be named. The bug this story fixes surfaced as a diagnostic
 * that rendered `path || title` over a step carrying neither, producing the empty string — so the
 * planner told the LLM "these steps became notes:" and then listed nothing, three times, while the
 * LLM's plan was perfect. Never emit an unnameable step again: fall back through path → title →
 * action, and always carry the reason.
 */
function describeStep(step, reason) {
  const label = step?.path || step?.title || (step?.action ? `<${step.action} step>` : "<unknown step>");
  return {
    label,
    path: step?.path ?? null,
    title: step?.title ?? null,
    action: step?.action ?? null,
    reason,
  };
}

function buildNoteDrivenSteps(markdown, projectRoot = repoRoot) {
  if (!markdown) return [];
  const sectionPatterns = [
    /^#{1,6}\s+requirements/i,
    /^#{1,6}\s+acceptance/i,
    /^#{1,6}\s+implementation tasks/i,
    /^#{1,6}\s+implementation steps/i,
    /^#{1,6}\s+constraints/i,
  ];
  const sectionLines = sectionPatterns.flatMap((pattern) => extractSectionLines(markdown, pattern));
  const items = parseListAndTables(sectionLines);

  const toAction = (item, index) => {
    const normalized = (item.text || "").replace(/\s+/g, " ").trim();
    const base = {
      title: truncateText(normalized, 120) || `Requirement ${index + 1}`,
      description: item.text || "",
      order: index + 1,
    };
    const mapped = resolveTarget(item, normalized, projectRoot);
    if (mapped) return { ...base, ...mapped };
    return { ...base, action: "note" };
  };

  const steps = items.map((item, idx) => {
    if (item.type === "table") {
      return toAction(item, idx);
    }
    return toAction(item, idx);
  });

  // Use arrow function to avoid .map() passing (element, index, array) as arguments
  // which would make projectRoot receive the array instead of the string
  const validated = steps.map((s) => validateStep(s, null, projectRoot)).filter(Boolean);
  if (validated.length) return validated;
  const fallback = truncateText(markdown, 240);
  return fallback
    ? [
      {
        action: "note",
        title: "Review problem note",
        description: fallback,
        order: 1,
      },
    ]
    : [];
}

// summarizeProblemNote, getCodemapPath, getAnalysisPath, readCodemap, readAnalysis extracted to ./planner-prompts.mjs

/**
 * Read package.json from projectRoot and return the scripts object, or null.
 */
// readPackageScripts extracted to ./planner-prompts.mjs

// formatScriptsForPrompt extracted to ./planner-prompts.mjs

// readSnippet, extractSnippet, readSnippetForTarget, normalizeRagPath extracted to ./planner-prompts.mjs

// classifyPlanStatus, runsRoot, detectFrameworkFromFiles extracted to ./planner-prompts.mjs

function buildCodemap({ projectRoot, projectId, kg } = {}) {
  const framework = kg?.framework || detectFrameworkFromFiles(projectRoot);
  const kgCodeRoots = Array.isArray(kg?.code_roots) && kg.code_roots.length
    ? kg.code_roots
    : framework === "eleventy-nunjucks"
      ? ["src", "notes"]
      : framework === "astro"
        ? ["src", "public", "notes"]
        : [path.join("src", "pages"), path.join("src", "components")];

  const codeMaps = {};
  for (const root of kgCodeRoots) {
    codeMaps[root] = listRelativeFiles(projectRoot, root);
  }

  const pageRoots = Array.isArray(kg?.codemap?.page_roots) && kg.codemap.page_roots.length
    ? kg.codemap.page_roots
    : framework === "eleventy-nunjucks"
      ? ["src"]
      : framework === "astro"
        ? [path.join("src", "pages")]
        : [path.join("src", "pages")];

  const componentRoots = Array.isArray(kg?.codemap?.component_roots) && kg.codemap.component_roots.length
    ? kg.codemap.component_roots
    : framework === "eleventy-nunjucks"
      ? [path.join("src", "_includes", "components"), path.join("src", "_includes", "layouts")]
      : [path.join("src", "components")];

  const collectRoots = (roots) =>
    Array.from(
      new Set(
        (roots || []).flatMap((root) => codeMaps[root] || listRelativeFiles(projectRoot, root))
      )
    ).sort();

  const pages = collectRoots(pageRoots);
  const components = collectRoots(componentRoots);
  const codemap = {
    projectId,
    generatedAt: new Date().toISOString(),
    framework,
    kg,
    pages,
    components,
    codeRoots: codeMaps,
  };

  return { framework, pages, components, codeMaps, codemap };
}

async function runAnalyzeTool({ projectId }) {
  const context = await loadContext(projectId);
  const projectRoot = context.record.root;
  console.error(`[rks.analyze] project=${projectId} root=${projectRoot}`);
  const { framework, pages, components, codeMaps, codemap } = buildCodemap({
    projectRoot,
    projectId,
    kg: context.kg,
  });
  const codemapPath = getCodemapPath(projectRoot, projectId);
  ensureDir(path.dirname(codemapPath));
  fs.writeFileSync(codemapPath, JSON.stringify(codemap, null, 2));

  let scripts = [];
  const pkgPath = path.join(projectRoot, "package.json");
  if (fs.existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
      scripts = Object.keys(pkg.scripts || {});
    } catch {
      scripts = [];
    }
  }
  const analysis = {
    projectId,
    generatedAt: new Date().toISOString(),
    framework,
    codeRoots: Object.keys(codeMaps),
    scripts,
  };
  const analysisPath = getAnalysisPath(projectRoot, projectId);
  ensureDir(path.dirname(analysisPath));
  fs.writeFileSync(analysisPath, JSON.stringify(analysis, null, 2));

  return {
    ok: true,
    projectId,
    codemapPath,
    pages,
    components,
    analysisPath,
    scripts,
  };
}

/**
 * Entry point for rks_plan: reads story frontmatter and gates on decomposed phase
 * before proceeding to full planning.
 *
 * @param {string} projectRoot - Absolute path to the project root
 * @param {string} problemId   - Story ID (e.g. "backlog.feat.my-story")
 * @returns {Promise<object>}  - { ok, error?, ... }
 */
export async function planProblem(projectRoot, problemId) {
  const notePath = path.join(projectRoot, 'notes', problemId + '.md');
  let frontmatter = {};
  try {
    const raw = fs.readFileSync(notePath, 'utf8');
    const parsed = matter(raw);
    frontmatter = parsed.data || {};
  } catch (e) {
    return { ok: false, error: 'note_not_found', message: `Could not read story note: ${e.message}` };
  }

  // Decomposed gate: story has been split into child stories — cannot plan the parent directly.
  // This gate runs before any RAG or LLM invocation.
  if (frontmatter.phase === 'decomposed') {
    const children = frontmatter.children;
    return {
      ok: false,
      error: 'story_decomposed',
      message: `Story ${problemId} is decomposed into child stories. Build each child story instead of the parent.`,
      childStories: Array.isArray(children) ? children : [],
    };
  }

  // Not decomposed — return a placeholder error since full planning requires loadContext(projectId)
  return { ok: false, error: 'no_project_context', message: 'planProblem requires a full project context; call runPlanTool with a projectId instead.' };
}

// checkRepoState is a second argument so tool input can never set it. Only bin/plan-worker.mjs passes false.
async function runPlanTool({ projectId, task, problemId, label, autoEmbed = true, _noteOnlyRetryCount = 0, _enhancedContext = null }, { checkRepoState = true } = {}) {
  let normalizedTask = task?.trim() ? task.trim() : null;
  let normalizedProblem = problemId?.trim() ? problemId.trim() : null;

  // Auto-resolve task to problemId if it looks like a note path and the note exists
  if (normalizedTask && !normalizedProblem && /^[a-z0-9._-]+$/i.test(normalizedTask)) {
    const context = await loadContext(projectId);
    const resolved = resolveNotePath(context.record.root, normalizedTask);
    if (resolved) {
      normalizedProblem = normalizedTask;
      normalizedTask = null; // Clear task so planningText uses note content
    }
  }

  // When both task and problemId are provided, problemId takes precedence
  if (normalizedTask && normalizedProblem) {
    normalizedTask = null;
  }

  if (!normalizedTask && !normalizedProblem) {
    throw new McpError(ErrorCode.InvalidParams, "rks.plan requires either a task or a problemId.");
  }
  const planStartMs = Date.now();
  const context = await loadContext(projectId);
  const projectRoot = context.record.root;

  // plan.start — emitted once per invocation, after input validation, before expensive operations
  try { getTelemetryCollector().emit("plan.start", projectId, { problemId: normalizedProblem, task: normalizedTask ? normalizedTask.slice(0, 120) : null }); } catch (e) { /* telemetry is best-effort */ }

  // backlog.feat.guard-change-refused-before-build (AC10, AC22, AC43): the guard check runs for
  // every story plan, before the readiness and phase conditions below. No environment variable
  // skips it. A check that throws refuses (guardCheckIssue reports it as an issue).
  if (normalizedProblem) {
    const guardIssue = guardCheckIssue(projectRoot, normalizedProblem, checkGuardClearance);
    if (guardIssue) {
      console.error(`[rks.plan] BLOCKED: guard check refused ${normalizedProblem}: ${guardIssue.check}`);
      try { getTelemetryCollector().emit("plan.failed", projectId, { problemId: normalizedProblem, reason: guardIssue.check, durationMs: Date.now() - planStartMs }); } catch (e) { /* telemetry is best-effort */ }
      return {
        ok: false,
        status: "guard_refused",
        error: guardIssue.message,
        // backlog.fix.guard-gate-text-display-safe: the caller's problemId is echoed escaped, like every field of guardIssue.
        problemId: displaySafeDeep(normalizedProblem),
        issues: [guardIssue],
        hint: "The guard check refused this story. Planning cannot clear it; do not refine around it.",
      };
    }
  }

  // If using task mode with a label, check if a matching backlog note exists
  let taskModeSuggestion = null;
  if (normalizedTask && label) {
    const candidateId = `backlog.${slugify(label.trim()).replace(/-/g, '.')}`;
    const candidateNote = resolveNotePath(projectRoot, candidateId);
    if (candidateNote) {
      taskModeSuggestion = `A backlog note "${candidateId}" exists. Consider using problemId instead of task for full quality gate validation.`;
      console.error(`[rks.plan] WARNING: ${taskModeSuggestion}`);
    }
  }

  let autoEmbedded = false;
  await ensureRagIndex(projectRoot);
  let codemap = readCodemap(projectRoot, projectId);
  if (!codemap) {
    // F1: the codemap (analyze) is a plan precondition. Rather than require the operator
    // to run rks.analyze first, auto-run it once here, then re-read. Bounded to a SINGLE
    // attempt — if the codemap is still absent afterward, fail with a clear error (no loop).
    // RKS_NO_AUTO_ANALYZE=1 preserves the legacy require-analyze-first behavior.
    if (process.env.RKS_NO_AUTO_ANALYZE === "1") {
      throw new McpError(ErrorCode.InvalidParams, "Run rks.analyze before planning.");
    }
    console.error(`[rks.plan] codemap missing for ${projectId} — auto-running rks.analyze once`);
    await runAnalyzeTool({ projectId });
    codemap = readCodemap(projectRoot, projectId);
    if (!codemap) {
      throw new McpError(
        ErrorCode.InvalidParams,
        "Codemap still missing after auto-analyze. Run rks.analyze manually and check the project's code roots (kg.yaml).",
      );
    }
  }

  // Pre-plan readiness gate: validate story has required fields BEFORE expensive operations
  // This BLOCKS planning if story is not ready. No environment variable skips it.
  // IMPORTANT: This runs BEFORE auto-embed/pre-flight to fail fast on incomplete stories
  if (normalizedProblem) {
    try {
      const readinessResult = await runPlanReadyTool({
        projectId,
        problemId: normalizedProblem,
        projectRoot,
      });

      // BLOCK if story is not ready (issues found)
      if (!readinessResult.ready) {
        console.error(`[rks.plan] BLOCKED: story not ready: ${normalizedProblem} - ${readinessResult.issues?.length || 0} issues`);

        try { getTelemetryCollector().emit("plan.failed", projectId, { problemId: normalizedProblem, reason: "not_ready", durationMs: Date.now() - planStartMs }); } catch (e) { /* telemetry is best-effort */ }
        return {
          ok: false,
          error: "Story not ready for planning - refinement required",
          problemId: normalizedProblem,
          currentPhase: readinessResult.currentPhase,
          issues: readinessResult.issues,
          warnings: readinessResult.warnings,
          hint: "REQUIRED: Fix the issues listed above, then retry rks_plan. Use rks_refine to get suggestions.",
          workflow: [
            "1. Run rks_refine to get specific suggestions",
            "2. Run rks_refine_apply to apply fixes",
            "3. Run rks_plan_ready to verify",
            "4. Retry rks_plan"
          ]
        };
      }

      // Log warnings but don't block
      if (readinessResult.warnings?.length > 0) {
        console.error(`[rks.plan] ${readinessResult.warnings.length} warnings (non-blocking): ${readinessResult.warnings.map(w => w.check).join(", ")}`);
      }
    } catch (e) {
      console.error(`[rks.plan] readiness check failed: ${e?.message}`);
      // Don't block on readiness check failure - let planning proceed
    }
  }

  // Pre-flight checks: branch, origin sync, clean tree, search index
  if (checkRepoState) {
    const baseBranch = context.projectJson?.baseBranch || "staging";
    const currentBranch = getCurrentBranch(projectRoot, { throwOnError: false });
    if (currentBranch !== baseBranch) {
      try { getTelemetryCollector().emit("plan.failed", projectId, { problemId: normalizedProblem, reason: "wrong_branch", durationMs: Date.now() - planStartMs }); } catch (e) { /* telemetry is best-effort */ }
      return {
        ok: false,
        error: `Plan from base branch '${baseBranch}', not '${currentBranch}'`,
        hint: `git checkout ${baseBranch}`,
      };
    }
    // Check if staging is synced with origin
    const syncStatus = getStagingSyncStatus(projectRoot);
    if (syncStatus.behindBy > 0) {
      return {
        ok: false,
        error: `Branch is ${syncStatus.behindBy} commit(s) behind origin`,
        hint: "Run rks_sync_staging first to sync with origin",
        behindBy: syncStatus.behindBy,
        aheadBy: syncStatus.aheadBy,
        diverged: syncStatus.diverged
      };
    }
    if (!isWorkingTreeClean(projectRoot, { filterRks: false, throwOnError: false })) {
      const dirtyFiles = getUncommittedFiles(projectRoot, { filterRks: false });
      const noteFiles = dirtyFiles.filter(f => f.startsWith("notes/") && f.endsWith(".md"));
      const nonNoteFiles = dirtyFiles.filter(f => !f.startsWith("notes/") || !f.endsWith(".md"));
      // Filter out known RKS/Dendron runtime artifacts from non-note files
      const blockingFiles = nonNoteFiles.filter(f => !isRuntimeArtifact(f));

      if (noteFiles.length > 0) {
        console.error(`[rks.plan] Auto-committing ${noteFiles.length} note file(s) before planning...`);
        if (nonNoteFiles.length > 0) {
          console.error(`[rks.plan] ${nonNoteFiles.length} non-note file(s) found: ${nonNoteFiles.length - blockingFiles.length} runtime artifact(s) filtered, ${blockingFiles.length} blocking`);
        }
        try {
          commitFiles(projectRoot, noteFiles, "docs(backlog): update notes for planning");
          console.error("[rks.plan] Auto-commit completed");
        } catch (commitErr) {
          return {
            ok: false,
            error: "Failed to auto-commit notes",
            hint: commitErr.message || "Commit notes manually",
          };
        }
      }

      if (blockingFiles.length > 0) {
        try { getTelemetryCollector().emit("plan.failed", projectId, { problemId: normalizedProblem, reason: "dirty_tree", durationMs: Date.now() - planStartMs }); } catch (e) { /* telemetry is best-effort */ }
        return {
          ok: false,
          error: `Working tree has ${blockingFiles.length} uncommitted non-note file(s)`,
          hint: "Commit or stash changes before planning",
          dirtyFiles: blockingFiles.slice(0, 10),
        };
      }
    }
    const notesDir = path.join(projectRoot, "notes");
    if (!isRagIndexFresh(projectRoot, notesDir)) {
      if (autoEmbed) {
        const changedNotes = getChangedNotesSinceEmbed(projectRoot, notesDir);
        if (changedNotes && changedNotes.length > 0) {
          console.error(`[rks.plan] RAG index stale - incrementally embedding ${changedNotes.length} changed notes...`);
          try {
            await runRagEmbed(projectRoot, { files: changedNotes });
            autoEmbedded = true;
            console.error("[rks.plan] incremental auto-embed completed");
          } catch (embedErr) {
            console.error(`[rks.plan] incremental auto-embed failed: ${embedErr?.message}`);
            return {
              ok: false,
              error: "RAG index is stale and incremental auto-embed failed",
              hint: "Run rag_embed manually to refresh context",
            };
          }
        } else {
          // No previous embed or can't determine changes - full re-embed
          console.error("[rks.plan] RAG index stale - full auto-embedding notes...");
          try {
            await runRagEmbed(projectRoot, { glob: "notes/**/*.md" });
            autoEmbedded = true;
            console.error("[rks.plan] full auto-embed completed");
          } catch (embedErr) {
            console.error(`[rks.plan] auto-embed failed: ${embedErr?.message}`);
            return {
              ok: false,
              error: "RAG index is stale and auto-embed failed",
              hint: "Run rag_embed manually to refresh context",
            };
          }
        }
      } else {
        try { getTelemetryCollector().emit("plan.failed", projectId, { problemId: normalizedProblem, reason: "rag_stale", durationMs: Date.now() - planStartMs }); } catch (e) { /* telemetry is best-effort */ }
        return {
          ok: false,
          error: "RAG index is stale - notes modified since last embed",
          hint: "Run rag_embed to refresh context",
        };
      }
    }
  }

  // Phase enforcement: story must be phase: ready (or higher) to plan
  // Auto-promote draft stories that passed readiness checks above
  let autoPromoted = false;
  if (normalizedProblem) {
    try {
      const notesDir = resolveNotesDir(projectRoot);
      const storyPath = path.join(notesDir, `${normalizedProblem}.md`);
      let storyContent = fs.readFileSync(storyPath, "utf8");
      const phaseMatch = storyContent.match(/^phase:\s*["']?([\w-]+)["']?/m);
      const currentPhase = phaseMatch ? phaseMatch[1] : "draft";
      if (!PLANNABLE_PHASES.includes(currentPhase)) {
        // Auto-promote from draft to ready if we passed readiness checks
        if (currentPhase === "draft") {
          console.error(`[rks.plan] auto-promoting story from draft to ready: ${normalizedProblem}`);
          storyContent = storyContent.replace(/^phase:\s*["']?draft["']?/m, 'phase: ready');
          fs.writeFileSync(storyPath, storyContent);
          autoPromoted = true;
        } else {
          return {
            ok: false,
            error: "Story not ready for planning",
            problemId: normalizedProblem,
            currentPhase,
            hint: "Update story phase to 'ready' before planning",
          };
        }
      }
    } catch (e) {
      console.error(`[rks.plan] phase check failed: ${e?.message}`);
    }
  }

  const analysis = readAnalysis(projectRoot, projectId);
  const sourceTask = normalizedTask || normalizedProblem || "";
  const slugSource = normalizedTask || normalizedProblem || "plan";
  const normalizedLabel = label?.trim() ? slugify(label.trim()) : null;
  const finalSlug = normalizedLabel || slugify(slugSource);
  const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
  const runFolder = path.join(runsRoot(projectRoot), `${timestamp}_${finalSlug}`);
  ensureDir(runFolder);
  
  // Determine plan mode for telemetry and warnings
  const planMode = normalizedProblem ? "problemId" : "task";

  // Initialize correlation tracking for telemetry
  const collector = getTelemetryCollector();
  const correlationId = collector.startCorrelation();
  const runIdValue = path.basename(runFolder);

  // Phase 2: Gather target context (extracted to planner-context.mjs)
  const targetCtx = await gatherTargetContext({
    projectRoot, projectId, normalizedProblem, normalizedTask,
    context, finalSlug, _enhancedContext,
  });
  if (targetCtx.skipped) {
    return { ok: true, skipped: true, reason: targetCtx.reason, projectId, problemId: normalizedProblem };
  }
  const {
    problemNote, planningText, planningSource, planSummary, ragContext, pkgScripts,
    frontmatterTargets, frontmatterCreateFiles, editableTargetPaths, resolvedTargets,
    enhancedEditableTargets, automatedSteps, storyMeta, targetFilesFormat,
  } = targetCtx;

  const requirementSummary = planSummary || truncateText(planningText, 240);
  // backlog.fix.exec-test-requirements-coverage-gate: testRequirements and any story-authored map.
  const storyRequirementInputs = readStoryRequirementCoverage(problemNote?.content);
  // Written onto both plan objects below; rks_exec hands it to the QA agent.
  const tddField = planTddField(normalizedProblem, problemNote?.content);

  // backlog.fix.planner-note-step-false-rejection: the legacy "About page automation" that used to
  // live here is DELETED. It fired on /about page/i against the story PROSE and pushed a hardcoded
  // web-agency About.tsx ("About Our Studio", HeroSection/CTASection) into automatedSteps — a file
  // the story never asked for, with NO title. automatedSteps are merged ahead of llmActions below,
  // so it rode along on plans the LLM had authored perfectly. Its path was not in the story's
  // targets, so the allowed-targets gate downgraded it to a note carrying neither path nor title;
  // hasNoteSteps then discarded the entire plan, and the retry prompt — which renders
  // `path || title` — told the LLM it had produced notes and named NONE of them. That is how a
  // valid 7-step calculator plan died three times in a row, and why the failure looked like model
  // non-determinism: the trigger was whether the story's prose happened to contain "about page".
  const plannerMode = process.env.RKS_PLANNER_MODE || "full";
  const noteDrivenSteps = buildNoteDrivenSteps(problemNote?.content || planningText, projectRoot);

  const contextualRefs = [];
  const ragCodeHits = ragContext.code?.slice(0, 5) || [];
  for (const hit of ragCodeHits) {
    const rel = normalizeRagPath(projectRoot, hit.path);
    if (!rel || rel.includes("\n")) continue;
    if (hit.text && hit.text.trim()) {
      contextualRefs.push({
        path: rel,
        note: "RAG code (read-only)",
        snippet: hit.text.split("\n").slice(0, MAX_SNIPPET_LINES).join("\n"),
      });
    }
  }
  const ragNoteHits = ragContext.notes?.slice(0, 3) || [];
  for (const hit of ragNoteHits) {
    contextualRefs.push({
      path: hit.path || hit.slug || "(note)",
      note: "RAG note (read-only)",
      snippet: truncateText(hit.text),
    });
  }
  const ragKgHits = ragContext.kg?.slice(0, 3) || [];
  for (const hit of ragKgHits) {
    if (hit.key && hit.value) {
      contextualRefs.push({
        path: `KG: ${hit.key}`,
        note: "Knowledge Graph (read-only)",
        snippet: typeof hit.value === 'string' ? hit.value : JSON.stringify(hit.value, null, 2),
      });
    } else {
      contextualRefs.push({
        path: hit.path || "(kg)",
        note: "RAG kg (read-only)",
        snippet: truncateText(hit.text || ""),
      });
    }
  }

  // Compute which op:create targets have no pre-extracted content in automatedSteps
  const automatedStepPaths = new Set((automatedSteps || []).map(s => s.path).filter(Boolean));
  const uncoveredCreatePaths = Array.from(frontmatterCreateFiles || [])
    .filter(p => ![...automatedStepPaths].some(s => createTargetPathsMatch(s, p)));
  if (uncoveredCreatePaths.length) {
    console.error(`[planner] ${uncoveredCreatePaths.length} op:create path(s) have no pre-extracted content — injecting create_file instruction:`, uncoveredCreatePaths);
  }

  // Phase 2.5: Early-exit if all op:edit targets have pre-injected @@SEARCH/@@REPLACE blocks.
  //
  // When add_search_pattern has fully populated the story with anchors for every op:edit target,
  // we bypass LLM generation entirely and convert those blocks directly to search_replace steps.
  // This is the reliable path for 3+ file stories where the LLM fails to generate SEARCH blocks.
  //
  // All-or-nothing gate: if ANY op:edit target is missing blocks, fall through to the LLM.
  // Partial coverage would create a split execution model (some steps verbatim, others LLM-
  // synthesized) which is harder to reason about and debug. Full LLM fallthrough for partial
  // coverage ensures consistent, predictable behavior.
  //
  // NOTE: Intentional tactical debt. Long-term home is plan-normalizer.mjs
  // (see notes/design.arch-planner-refactor.md). This is a third implementation of the
  // search_replace/op:edit guard alongside buildPrompt's CRITICAL block and filterMustEditSteps.
  if (editableTargetPaths && editableTargetPaths.length > 0) {
    // backlog.fix.identity-hunk-passes-as-change-spec: this loop was lifted VERBATIM
    // into the exported computeEarlyExitCoverage (beside shouldEarlyExitToSteps) so the
    // unit suite can EXECUTE it instead of re-implementing it. The rationale comment
    // above stays here, at the gate it explains.
    const { allCovered, steps: earlyExitSteps } = computeEarlyExitCoverage(problemNote?.content || planningText, editableTargetPaths);
    // op:create guard (backlog.fix.planner-drops-create-file-steps): the early-exit emits ONLY
    // search_replace steps, so taking it while op:create targets remain uncovered would silently
    // DROP those creates. Bypass the LLM only when there are zero uncovered creates; otherwise
    // fall through to LLM planning (which receives uncoveredCreatePaths below).
    // backlog.fix.exec-test-requirements-coverage-gate (AC6): a story with testRequirements may take
    // the early-exit only when it carries its own complete requirementCoverage map; the early plan
    // then copies that map. Without one, fall through to the LLM path, which is asked for the map.
    const earlyExitDecision = decideEarlyExit({
      allCovered,
      earlyExitStepCount: earlyExitSteps.length,
      uncoveredCreateCount: uncoveredCreatePaths.length,
      testRequirements: storyRequirementInputs.testRequirements,
      requirementCoverage: storyRequirementInputs.requirementCoverage,
    });
    if (earlyExitDecision.refusedReason) {
      console.error(`[planner] early-exit refused: the story has testRequirements but no complete requirementCoverage map — falling through to LLM planning`);
    }
    if (earlyExitDecision.earlyExit) {
      console.error(`[planner] early-exit: all ${editableTargetPaths.length} op:edit target(s) have @@SEARCH/@@REPLACE blocks and no uncovered op:create targets — bypassing LLM`);
      // Classify by the actual steps so the deterministic early-exit gets the same
      // "executable" status the LLM path would (search_replace with edits => executable),
      // advancing arch-approved->executing instead of dead-ending at the inert 'ready'.
      const earlyExitStatus = classifyPlanStatus({ steps: earlyExitSteps });
      const earlyPlan = {
        projectId,
        task: normalizedTask,
        problemId: normalizedProblem,
        problemPath: problemNote?.path || null,
        acCoverage: null,
        ragContextSummary: {
          notesHitCount: ragContext.notes.length,
          codeHitCount: ragContext.code.length,
          kgHitCount: ragContext.kg.length,
        },
        ragContextPreview: {
          notes: ragContext.notes.slice(0, 3).map(item => ({ path: item.path, title: item.title, snippet: truncateText(item.text) })),
          code: ragContext.code.slice(0, 3).map(item => ({ path: item.path, title: item.title, snippet: truncateText(item.text) })),
          kg: ragContext.kg.slice(0, 3).map(item => ({ path: item.path, title: item.title, snippet: truncateText(item.text) })),
        },
        planSummary,
        guardrail: null,
        slug: finalSlug,
        generatedAt: new Date().toISOString(),
        codemapPath: codemap.path,
        status: earlyExitStatus,
        steps: earlyExitSteps,
        ...tddField,
        ...(Array.isArray(earlyExitDecision.requirementCoverage) ? { requirementCoverage: earlyExitDecision.requirementCoverage } : {}),
      };
      // Deterministic early-exit is a SUCCESS path (status 'executable') that bypasses the LLM and
      // therefore emits no plan.complete via orchestrateLlmPlanning — emit it here so successful
      // early-exit plans register in operations.plan. See backlog.feat.plan-exec-telemetry-lifecycle-events.
      try { getTelemetryCollector().emit("plan.complete", projectId, { problemId: normalizedProblem, slug: finalSlug, steps: earlyExitSteps, status: earlyExitStatus, durationMs: Date.now() - planStartMs }); } catch (e) { /* telemetry is best-effort */ }
      return persistAndFinalize({
        plan: earlyPlan, planStatus: earlyExitStatus, projectRoot, projectId,
        normalizedProblem, normalizedTask, normalizedLabel, finalSlug,
        runFolder, planningText, storyMeta, frontmatterTargets, frontmatterCreateFiles,
        autoEmbedded, taskModeSuggestion, combinedSteps: earlyExitSteps,
      });
    }
  }

  // Phase 3: LLM planning (extracted to planner-llm.mjs)
  const llmOrchResult = await orchestrateLlmPlanning({
    planningText,
    planningSource,
    requirementSummary,
    enhancedEditableTargets,
    contextualRefs,
    frontmatterTargets,
    plannerMode,
    runFolder,
    projectRoot,
    slug: finalSlug,
    projectId,
    uncoveredCreatePaths,
    testRequirements: storyRequirementInputs.testRequirements,
  });

  // Handle early returns from LLM orchestration
  if (llmOrchResult.refinementRequired) {
    const failReason = llmOrchResult.reason || "refinement_required";
    // Classified OUTSIDE the best-effort try: a throwing collector must not cost the
    // returned result its class. One derivation feeds both the emit and the return.
    const refineClass = classifyMarkerFailure({ status: "refinement_required", reason: failReason }).failureClass;
    try { getTelemetryCollector().emit("plan.failed", projectId, { problemId: normalizedProblem, slug: finalSlug, reason: failReason, failureClass: refineClass, durationMs: Date.now() - planStartMs }); } catch (e) { /* telemetry is best-effort */ }
    // (N2 Option 1) The create_file_complexity early-return is gone — the gate no
    // longer forces decompose on AC count, so reason is never "create_file_complexity"
    // here. Other refinement reasons (e.g. stale_edits) flow to the generic arm below.
    return {
      ok: false,
      status: "refinement_required",
      error: llmOrchResult.error,
      staleEdits: llmOrchResult.staleEdits,
      refinementRequired: true,
      failureClass: refineClass,
      hint: "Run rks_refine to update stale SEARCH patterns",
    };
  }

  const { llmActions, llmStatus, llmDebug } = llmOrchResult;

  // A timed-out planner call is terminal: no structural misclassification, no note-only retry.
  const llmTimeoutFailure = buildLlmTimeoutFailure({ llmStatus, llmDebug });
  if (llmTimeoutFailure) {
    console.error(`[rks.plan] LLM timeout: ${llmTimeoutFailure.error} observed=${JSON.stringify(llmTimeoutEvidence(llmTimeoutFailure))}`);
    try { getTelemetryCollector().emit("plan.failed", projectId, { problemId: normalizedProblem, slug: finalSlug, reason: "llm_timeout", durationMs: Date.now() - planStartMs, ...llmTimeoutEvidence(llmTimeoutFailure) }); } catch (e) { /* telemetry is best-effort */ }
    return llmTimeoutFailure;
  }

  // PART A (backlog.fix.planner-note-step-degeneracy): a create-only target the planner
  // cannot author must FAIL LOUD — NEVER a silent stub. The planner has no model-escalation
  // ladder, so stub-and-succeed would ship a placeholder file. When the LLM produced a REAL
  // create_file step for an op:create target, it passes through unchanged below (authorable
  // creates still work). When it produced NO usable content for an uncovered op:create target,
  // route IMMEDIATELY to the loud structural failure — no loop, no stub.
  //
  // backlog.fix.planner-greenfield-body-synthesis: coverage is judged by isSynthesizedBody — a
  // REAL BODY — not by "non-empty string". Prose ("create a Calculator component that...") is
  // non-empty, so the old rule counted it as covered, skipped this loud failure, and let the
  // plan fall into a soft retry loop it could never escape. The body-synthesis enricher runs
  // UPSTREAM of here (in the LLM worker), so by this point a prose body means synthesis itself
  // could not author the file — which is exactly when we want to fail loud.
  const llmCreatePaths = new Set(
    (llmActions || [])
      .filter(a => a?.action === "create_file" && isSynthesizedBody(a?.content, a?.path))
      .map(a => a.path).filter(Boolean)
  );
  const uncoveredCreatesAfterLlm = Array.from(frontmatterCreateFiles || [])
    .filter(p => ![...automatedStepPaths].some(s => createTargetPathsMatch(s, p))
      && ![...llmCreatePaths].some(s => createTargetPathsMatch(s, p)));
  if (uncoveredCreatesAfterLlm.length > 0) {
    const structural = buildStructuralFailure(uncoveredCreatesAfterLlm);
    console.error(`[rks.plan] STRUCTURAL create-unauthorable: ${structural.message}`);
    // Structural telemetry, additive: reuse plan.retry.exhausted discriminator shape so the
    // operations rollup buckets it with the exhausted-degeneracy case, plus the lifecycle
    // plan.failed terminal. No retry is consumed — this is a deterministic, unrefinable fail.
    try {
      getTelemetryCollector().emit("plan.retry.exhausted", projectId, {
        attempts: _noteOnlyRetryCount || 0,
        slug: finalSlug,
        failureClass: structural.failureClass,
        uncoveredCreateTargets: structural.uncoveredCreateTargets,
      });
    } catch (e) { /* telemetry is best-effort */ }
    try { getTelemetryCollector().emit("plan.failed", projectId, { problemId: normalizedProblem, slug: finalSlug, reason: "structural_create_unauthorable", failureClass: structural.failureClass, durationMs: Date.now() - planStartMs }); } catch (e) { /* telemetry is best-effort */ }
    return {
      ok: false,
      status: "refinement_required",
      reason: "has_note_steps",
      failureClass: structural.failureClass,
      uncoveredCreateTargets: structural.uncoveredCreateTargets,
      refinable: structural.refinable,
      message: structural.message,
      noteSteps: [],
      rejectionReasons: [],
    };
  }
  // Boilerplate scaffold-note suppression stays for create stories so a story with uncovered
  // creates never trips has_note_steps into the retry loop. With the immediate structural
  // return above, this path is now defense-in-depth for the mixed/covered case.
  const suppressScaffoldNotes = uncoveredCreatesAfterLlm.length > 0;

  const deterministicPhase2 =
    normalizedProblem === "backlog.ape-llm-implementation.phase-2"
      ? [
        {
          title: "Add LLM planner regression test",
          description: "Create planner.llm.spec.mjs to validate LLM planner outputs are structured and non-empty.",
          order: 100,
          action: "create_file",
          path: "packages/mcp-rks/__tests__/planner.llm.spec.mjs",
          content: [
            "import assert from \"node:assert\";",
            "import { runLlmPlanner } from \"../src/llm/planner.mjs\";",
            "import { buildNoteDrivenSteps } from \"../src/server.mjs\";",
            "",
            "describe(\"LLM planner\", () => {",
            "  it(\"returns null without keys\", async () => {",
            "    const res = await runLlmPlanner({ requirements: \"test\", context: \"\", targets: [], runFolder: null, useReplay: false });",
            "    assert.strictEqual(res, null);",
            "  });",
            "",
            "  it(\"keeps deterministic fallback valid\", () => {",
            "    const note = `# Requirements\\n- Parse numbered lists\\n- Add table support\\n- Add planner docs`;",
            "    const steps = buildNoteDrivenSteps(note);",
            "    assert.ok(steps.length > 0, \"expected steps\");",
            "    steps.forEach((s) => {",
            "      if (s.action === \"note\") return;",
            "      assert.ok(s.path && s.path.trim().length > 0, \"path present\");",
            "      if (s.action === \"edit_file\" || s.action === \"create_file\") {",
            "        assert.ok(s.content && s.content.trim().length > 0, \"content present\");",
            "      }",
            "    });",
            "  });",
            "});",
            "",
          ].join("\n"),
        },
        {
          title: "Document LLM planning workflow",
          description: "Add how-to.llm-planning.md describing inputs, outputs, validation, and replay.",
          order: 101,
          action: "create_file",
          path: "notes/how-to.llm-planning.md",
          content: [
            "---",
            "id: how-to.llm-planning",
            "title: LLM-Assisted Planning Workflow",
            "desc: How to run rks.plan with LLM, validation, and replay",
            "created: 2025-11-28",
            "updated: 2025-11-28",
            "tags: [how-to, llm, planner]",
            "---",
            "",
            "## Inputs",
            "- Requirements note (problemId/task)",
            "- RAG/KG/codemap context",
            "- Candidate targets (parser/tests/docs) with excerpts",
            "- Guardrails: allowed actions/paths, no TODOs/placeholders",
            "- Credentials in `.env` (provider/model/api key)",
            "",
            "## Outputs",
            "- Actions using anchored patches or full files for small targets",
            "- Non-empty content; invalid items downgraded to notes",
            "- Caching: LLM I/O stored in run folder; replay supported",
            "",
            "## Validation",
            "- Path allowlist and existence checks",
            "- Non-empty content for file actions",
            "- Downgrade unsafe/invalid to notes",
            "",
            "## Replay",
            "- Use stored `llm-output.json` to avoid re-calling LLM",
          ].join("\n"),
        },
      ]
      : [];

  // Combine steps (composePlanSteps): prioritize LLM actions; in task mode fall back to
  // note-driven steps + refinement notes. Story mode (the story declares editable targets — the
  // same predicate that selects allowedTargets for classifySteps below) never falls back to
  // guessed note-driven steps or boilerplate notes.
  const rawCombined = composePlanSteps({ automatedSteps, llmActions, llmDebug, noteDrivenSteps, planningText, suppressScaffoldNotes, storyMode: Boolean(editableTargetPaths && editableTargetPaths.length) });
  // One create_file per path (backlog.fix.plan-duplicate-create-file-steps). The DEDUPED list
  // feeds both classifySteps and computeDroppedSteps: a discarded duplicate is not dropped work.
  const collapsedDuplicateCreates = findDuplicateCreateFileSteps(rawCombined);
  const dedupedCombined = dedupeCreateFileSteps(rawCombined);
  const classified = classifySteps({
    rawSteps: dedupedCombined,
    allowedTargets: editableTargetPaths && editableTargetPaths.length ? resolvedTargets : null,
    projectRoot,
  });
  const rejectionReasons = classified.rejectionReasons;
  let combinedSteps = classified.steps;
  // backlog.fix.planner-dropped-step-diagnostics: the work the LLM authored as executable that never
  // survived classification. Computed HERE, from `classified`, by identity — NOT from
  // `rejectionReasons`, which the advisory loop below mutates IN PLACE (it is the same array object)
  // and which carries entries for steps that were KEPT.
  let droppedSteps = computeDroppedSteps({ rawSteps: dedupedCombined, classified });

  // Post-generation mustEdit guard: strip stray create_file steps for op:edit / @@SEARCH targets
  const mustEditPathsForFilter = extractMustEditPaths(planningText || '');
  if (mustEditPathsForFilter.length > 0) {
    combinedSteps = filterMustEditSteps(combinedSteps, mustEditPathsForFilter);
  }

  // Op:edit safety filter — remove create_file steps targeting op:edit files to prevent destructive overwrites.
  // This happens BEFORE search-pattern validation so the plan is clean going into further checks.
  const runRes = { plan: { steps: combinedSteps } };
  const opViolations = checkOpMatch(runRes.plan.steps, resolvedTargets || []);
  if (opViolations.length > 0) {
    const violatingPaths = new Set(opViolations.map(v => v.step.path || v.step.target));
    console.error(`[rks.plan] filtering ${opViolations.length} create_file step(s) targeting op:edit files: ${[...violatingPaths].join(', ')}`);
    runRes.plan.steps = runRes.plan.steps.filter(s => !violatingPaths.has(s.path || s.target));
    combinedSteps = runRes.plan.steps;
  }
  // Paths this plan's create_file steps will produce — a search_replace targeting
  // one can't be validated on disk yet (the file is written at apply time, before
  // its edit), so exempt those paths from the on-disk anchor checks below. (N2 Option 1)
  const createdPaths = new Set(
    (runRes.plan.steps || [])
      .filter((s) => s && s.action === "create_file")
      .map((s) => s.path || s.target)
      .filter(Boolean),
  );
  // Validate search/replace patterns from planner output after the op:edit filter is applied
  validateSearchPatternsFromPlanner(runRes.plan.steps, projectRoot);

  // Full validation with auto-correction for whitespace mismatches
  let srValidationErrors = [];
  validateSearchReplacePatterns(runRes.plan, projectRoot, createdPaths);
  {
    const allErrors = runRes.plan.validationErrors || [];
    if (allErrors.length > 0) {
      const allWhitespace = allErrors.every(e => e.refinementType === "whitespace_mismatch");
      if (allWhitespace) {
        autoCorrectSearchPatterns(runRes.plan, projectRoot);
        const corrections = runRes.plan._whitespaceCorrections || [];
        for (const c of corrections) {
          console.error(`[rks.plan] autocorrected whitespace mismatch in ${c.target}`);
        }
        if (corrections.length > 0) {
          runRes.plan.validationErrors = [];
          delete runRes.plan._whitespaceCorrections;
          validateSearchReplacePatterns(runRes.plan, projectRoot, createdPaths);
        }
      }
      srValidationErrors = runRes.plan.validationErrors || [];
    }
  }

  const isHelloApply =
    normalizedProblem === "backlog.scratch.hello-note" ||
    /notes\/hello-apply\.md/i.test(planningText || "") ||
    /hello-apply|hello-note/i.test(normalizedTask || "");
  if (isHelloApply && llmStatus !== "error") {
    combinedSteps = [
      {
        id: "step-001",
        action: "create_file",
        path: "notes/hello-apply.md",
        content: "Hello from apply\n",
        title: "Create hello apply note",
        description: "Create a tiny note to verify rks.apply end-to-end.",
        order: 1,
      },
    ];
    // The plan was replaced wholesale, so nothing the LLM authored was "dropped" — clearing this
    // keeps the task-mode guard from firing on steps that are no longer part of the plan at all.
    droppedSteps = [];
  }

  const isCodeEdit = (step) =>
    step &&
    (step.action === "edit_file" || step.action === "create_file") &&
    /\.(mjs|js|ts|tsx)$/.test(step.path || "") &&
    !step.path.startsWith("notes/") &&
    !/__tests__|\.spec\./.test(step.path || "");
  const hasTest = combinedSteps.some((s) => /\.spec\./.test(s?.path || "") || (s?.path || "").includes("__tests__/"));
  const hasDoc = combinedSteps.some((s) => (s?.path || "").startsWith("notes/"));
  combinedSteps.forEach((s) => {
    if (isCodeEdit(s) && (!hasTest || !hasDoc)) {
      // Same nameable shape as classifySteps' describeStep — every rejection must identify itself.
      rejectionReasons.push({
        label: s.path || s.title || `<${s.action || "unknown"} step>`,
        path: s.path ?? null,
        title: s.title ?? null,
        action: s.action ?? null,
        reason: "missing paired test/doc",
      });
    }
  });

  const hasActionable = combinedSteps.some((s) => s.action && s.action !== "note");
  // backlog.fix.planner-note-step-false-rejection (ARCH D1): STRIP note steps from the plan that
  // gets persisted. `finalSteps` is what lands in plan.json (planner-persistence) and exec re-reads
  // it FROM DISK — and exec.mjs throws a hard, unrefinable McpError on any note step it finds. So a
  // note must never ride into the persisted plan.
  //
  // Note the asymmetry, and keep it: `combinedSteps` (notes included) still feeds the diagnostics
  // and the retry logic below, so we can still SAY what was rejected and why. Stripping the wrong
  // array — combinedSteps — would silence the diagnostics AND still ship the note to exec.
  const executableSteps = combinedSteps.filter((s) => s.action && s.action !== "note");
  const finalSteps =
    combinedSteps.length > 0 && hasActionable
      ? executableSteps
      : [
        {
          action: "note",
          title: "No executable actions generated",
          description: buildNoExecutableDescription({ llmActions, llmDebug, rejectionReasons }),
          order: 1,
        },
      ];
  const planStatus = classifyPlanStatus({ steps: combinedSteps, llmStatus });
  const effectivePlanStatus = (srValidationErrors.length > 0 && planStatus === "executable")
    ? "needs_refinement" : planStatus;
  // Note-only retry logic: if LLM produced no executable steps, retry with enhanced prompt
  const retryCount = _noteOnlyRetryCount || 0;
  const skipLlm = process.env.RKS_SKIP_LLM === "1";
  const noteSteps = combinedSteps.filter(s => s?.action === "note");
  const hasNoteSteps = noteSteps.length > 0;
  // Every note is nameable now — `describeStep` falls back path → title → <action step>, so the
  // diagnostics below can never render the empty string that made this bug undebuggable.
  const noteLabels = noteSteps.map(s => s.path || s.title || `<${s.action || "unknown"} step>`);

  // backlog.fix.planner-dropped-step-diagnostics: ONE decision, computed by ONE pure exported
  // function. Both guard sites below are pure delegations to `verdict.fire` — neither may add a
  // disjunct of its own. The mode gate (dropped work counts in task mode only) lives INSIDE
  // evaluatePlanGuard, which is what makes it testable.
  const verdict = evaluatePlanGuard({ combinedSteps, enhancedEditableTargets, droppedSteps });
  const { hasTargetCoverageGap, uncoveredTargets } = verdict;

  if (hasTargetCoverageGap) {
    console.error(`[rks.plan] WARNING: ${uncoveredTargets.length} targetFile(s) have no executable steps: ${uncoveredTargets.map(t => t.path).join(', ')}`);
  }
  if (hasNoteSteps) {
    console.error(`[rks.plan] note step(s) stripped from the executable plan: ${noteLabels.join(', ')}`);
  }
  if (droppedSteps.length) {
    console.error(`[rks.plan] step(s) dropped from the executable plan: ${droppedSteps.map(d => `${d.label} (${d.reason})`).join(', ')}`);
  }

  // backlog.fix.planner-note-step-false-rejection: a note step is NO LONGER fatal on its own.
  //
  // It used to be: `hasNoteSteps` alone discarded the entire plan, so ONE junk step could throw
  // away six perfect ones. That is what killed the calculator plan — a foreign About.tsx step the
  // planner itself injected turned into a note, and took the LLM's flawless work down with it.
  //
  // Notes are now STRIPPED from the persisted plan (see finalSteps), so exec never sees one.
  //
  // backlog.fix.planner-dropped-step-diagnostics: coverage alone was not enough either. It is
  // computable ONLY in story mode — a task-mode plan has no targets, so the coverage gate is
  // permanently false there and a task-mode plan shipped silently minus every step that was
  // dropped. `evaluatePlanGuard` asks both questions, each in the mode where it means something.
  if (verdict.fire && retryCount < MAX_NOTE_ONLY_RETRIES && !skipLlm) {
    const retryReason = verdict.reason;
    console.error(`[rks.plan] LLM produced ${retryReason} plan, retrying (${retryCount + 1}/${MAX_NOTE_ONLY_RETRIES})`);

    // Emit telemetry for retry
    try {
      const collector = getTelemetryCollector();
      collector.emit("plan.retry", projectId, {
        reason: retryReason,
        attempt: retryCount + 1,
        maxAttempts: MAX_NOTE_ONLY_RETRIES,
        slug: finalSlug,
        uncoveredTargets: hasTargetCoverageGap ? uncoveredTargets.map(t => t.path) : undefined,
        noteSteps: hasNoteSteps ? noteLabels : undefined,
        droppedSteps: droppedSteps.length ? droppedSteps : undefined,
        rejectionReasons: rejectionReasons.length ? rejectionReasons : undefined,
      });
    } catch (e) {
      console.error(`[rks.plan] telemetry emit failed: ${e?.message}`);
    }

    // Enhance context with stronger directive.
    //
    // backlog.fix.planner-note-step-false-rejection: this prompt used to render
    // `combinedSteps.filter(note).map(s => s.path || s.title)` — and when the offending note had
    // NEITHER (the injected About step), it produced:
    //     "The following steps were converted to non-executable notes: ."
    // The planner scolded the LLM for steps it never wrote and named none of them, so no retry
    // could ever converge. Only mention notes when we can actually NAME them, and never emit an
    // empty list.
    //
    // backlog.fix.planner-dropped-step-diagnostics: and SAY WHAT WAS DROPPED. A step hard-rejected
    // as _invalid never becomes a note, so it used to vanish from this prompt entirely — the retry
    // asked the LLM to fix something it was never told about.
    const { text: retryGuidance } = buildRetryGuidance({ noteLabels, droppedSteps, uncoveredTargets });
    const enhancedRetryContext = `
IMPORTANT: Previous attempt generated ${retryReason} plan. You MUST generate executable search_replace or create_file actions.
Do NOT generate note steps. Produce actual code changes with search and replace patterns.${retryGuidance}
If you cannot produce executable actions, explain why in the error field.
`;

    return runPlanTool({
      projectId,
      task: normalizedTask ? normalizedTask + enhancedRetryContext : null,
      problemId: normalizedProblem,
      label: label || finalSlug,
      autoEmbed: false,
      _noteOnlyRetryCount: retryCount + 1,
      _enhancedContext: enhancedRetryContext,
    }, { checkRepoState });
  }

  // After max retries, return refinement_required rather than shipping a plan that cannot succeed.
  //
  // backlog.fix.planner-note-step-false-rejection: the condition was `!hasExecutableSteps ||
  // hasNoteSteps` — it failed on the mere PRESENCE of a note while never checking whether the
  // story's targets were actually covered. Both halves were wrong. A note is no longer fatal (it is
  // stripped from the persisted plan), and coverage is the thing that actually matters: if a target
  // has no executable step, the file never gets written and the AC silently fails. So the guards
  // now agree — this mirrors the retry condition above.
  if (verdict.fire && retryCount >= MAX_NOTE_ONLY_RETRIES && !skipLlm) {
    const exhaustedReason = verdict.reason;
    console.error(`[rks.plan] LLM refused to generate clean plan (${exhaustedReason}) after ${MAX_NOTE_ONLY_RETRIES} retries`);

    // PART B (backlog.fix.planner-note-step-degeneracy): when an op:create target remains uncovered,
    // this is a STRUCTURAL failure — refine/decompose/analyze cannot help (proven deterministic).
    // buildExhaustedPayload attaches the LOUD, machine-readable discriminator
    // (failureClass:"structural") naming the uncovered create target(s), ADDITIVELY on top of the
    // still-valid fields (status/reason/noteSteps/rejectionReasons), so the outer refine→plan loop
    // can short-circuit.
    const { payload, structural } = buildExhaustedPayload({
      combinedSteps,
      verdict,
      droppedSteps,
      rejectionReasons,
      frontmatterCreateFiles,
      llmStatus,
      llmError: llmDebug?.error ?? null,
    });
    if (structural) {
      console.error(`[rks.plan] STRUCTURAL plan degeneracy: ${structural.message}`);
    }

    // SSOT: one class, computed once, carried on BOTH the marker and the emitted payload.
    // Previously `failureClass` was spread only when `structural` was set, so a NON-structural
    // retry-exhausted run emitted `payload.failureClass === undefined` and the Governor view
    // re-derived a class independently — two answers to one question. classifyMarkerFailure
    // returns the stamped class verbatim when present (structural) and otherwise derives it
    // from status/reason, so both paths agree by construction rather than by coincidence.
    const exhaustedClass = classifyMarkerFailure(payload).failureClass;

    // Emit telemetry for max retries exhausted
    try {
      const collector = getTelemetryCollector();
      collector.emit("plan.retry.exhausted", projectId, {
        attempts: retryCount,
        slug: finalSlug,
        failureClass: exhaustedClass,
        ...(structural ? { uncoveredCreateTargets: structural.uncoveredCreateTargets } : {}),
      });
    } catch (e) {
      console.error(`[rks.plan] telemetry emit failed: ${e?.message}`);
    }

    // Return refinement_required — prevents plan reaching exec where it would throw McpError
    payload.failureClass = exhaustedClass;
    return payload;
  }

  // Acceptance Criteria Matching: validate plan coverage
  let acCoverage = null;
  try {
    // Count acceptance criteria from story (- [ ] or - [x] patterns)
    const acPattern = /- \[[ x]\]/g;
    const storyContent = problemNote?.content || planningText || "";
    const acMatches = storyContent.match(acPattern) || [];
    const acCount = acMatches.length;

    // Count executable steps (non-note actions)
    const executableSteps = combinedSteps.filter(s => s.action && s.action !== "note");
    const execCount = executableSteps.length;

    // Calculate coverage ratio
    const ratio = acCount > 0 ? execCount / acCount : 1;
    const isSuspicious = acCount > 0 && ratio < 0.5;

    acCoverage = {
      acceptanceCriteriaCount: acCount,
      executableStepCount: execCount,
      ratio: Math.round(ratio * 100) / 100,
      isSuspicious,
    };

    // Emit telemetry for AC coverage
    const collector = getTelemetryCollector();
    collector.emit("plan.ac.coverage", projectId, {
      ...acCoverage,
      slug: finalSlug,
    });

    // Log warning if suspicious
    if (isSuspicious) {
      console.error(`[planner] WARNING: Low AC coverage - ${acCount} acceptance criteria but only ${execCount} executable steps (ratio: ${ratio.toFixed(2)})`);
    }
  } catch (e) {
    console.error(`[planner] AC coverage check failed: ${e?.message}`);
  }

  // Phase 4: Persist and finalize (extracted to planner-persistence.mjs)
  const guardrailPlan = enforceGuardrail("rks.plan", {
    projectRoot,
    slug: normalizedLabel || finalSlug,
  });

  // Finalize-time op:create coverage diagnostic (backlog.fix.planner-drops-create-file-steps):
  // surface any op:create target the LLM path still failed to cover. The hard re-plan trigger is
  // reviewPlan's target-coverage check in persistAndFinalize; this is the loud planner-side notice.
  const finalCreateStepPaths = new Set((finalSteps || []).filter(s => s.action === 'create_file').map(s => s.path).filter(Boolean));
  const stillUncoveredCreates = Array.from(frontmatterCreateFiles || [])
    .filter(p => ![...finalCreateStepPaths].some(s => createTargetPathsMatch(s, p)));
  if (stillUncoveredCreates.length) {
    console.error(`[planner] WARNING: ${stillUncoveredCreates.length} op:create target(s) uncovered after planning — reviewPlan will block this plan:`, stillUncoveredCreates);
  }

  const planRequirementCoverage = selectPlanRequirementCoverage({
    testRequirements: storyRequirementInputs.testRequirements,
    storyRequirementCoverage: storyRequirementInputs.requirementCoverage,
    llmRequirementCoverage: llmOrchResult.requirementCoverage,
  });
  const plan = {
    projectId,
    task: normalizedTask,
    problemId: normalizedProblem,
    problemPath: problemNote?.path || null,
    acCoverage,
    ragContextSummary: {
      notesHitCount: ragContext.notes.length,
      codeHitCount: ragContext.code.length,
      kgHitCount: ragContext.kg.length,
    },
    ragContextPreview: {
      notes: ragContext.notes.slice(0, 3).map((item) => ({ path: item.path, title: item.title, snippet: truncateText(item.text) })),
      code: ragContext.code.slice(0, 3).map((item) => ({ path: item.path, title: item.title, snippet: truncateText(item.text) })),
      kg: ragContext.kg.slice(0, 3).map((item) => ({ path: item.path, title: item.title, snippet: truncateText(item.text) })),
    },
    planSummary,
    guardrail: guardrailPlan?.scenario ? { id: guardrailPlan.scenario.id } : null,
    slug: finalSlug,
    generatedAt: new Date().toISOString(),
    codemapPath: codemap.path,
    status: effectivePlanStatus,
    ...tddField,
    steps: finalSteps,
    ...(collapsedDuplicateCreates.length ? { collapsedDuplicateCreates } : {}),
    ...(srValidationErrors.length > 0 ? { validationErrors: srValidationErrors } : {}),
    // backlog.fix.exec-test-requirements-coverage-gate: the map the rks_exec coverage gate resolves.
    ...(planRequirementCoverage ? { requirementCoverage: planRequirementCoverage } : {}),
  };

  const planResult = await persistAndFinalize({
    plan, planStatus: effectivePlanStatus, projectRoot, projectId, normalizedProblem, normalizedTask,
    normalizedLabel, finalSlug, runFolder, planningText, storyMeta,
    frontmatterTargets, frontmatterCreateFiles, autoEmbedded, taskModeSuggestion, combinedSteps,
  });
  // Stamped only for a status the classifier actually names. persistAndFinalize also fails
  // with phase_write_failed or phase_immutable_plan_rejected; the classifier's fallback arm
  // would call those a crash nobody observed, so they carry no class at all. Computed
  // OUTSIDE the best-effort try so a collector throw cannot skip the stamp.
  let persistClass = null;
  if (planResult.status === "quality_failed") {
    persistClass = classifyMarkerFailure(planResult).failureClass;
    planResult.failureClass = persistClass;
  }
  try {
    const collector = getTelemetryCollector();
    if (planResult.ok) {
      collector.emit("plan.complete", projectId, { problemId: normalizedProblem, slug: finalSlug, steps: planResult.steps, durationMs: Date.now() - planStartMs });
    } else {
      collector.emit("plan.failed", projectId, { problemId: normalizedProblem, slug: finalSlug, reason: planResult.status || "quality_failed", durationMs: Date.now() - planStartMs, ...(persistClass ? { failureClass: persistClass } : {}) });
    }
  } catch (e) { /* telemetry is best-effort */ }
  if (collapsedDuplicateCreates.length) planResult.collapsedDuplicateCreates = collapsedDuplicateCreates;
  return planResult;
}

/**
 * Gate for the deterministic LLM-bypassing early-exit. Bypass the LLM only when every op:edit
 * target is covered by @@SEARCH blocks AND there are zero uncovered op:create targets —
 * otherwise the step-only early-exit would silently drop the creates.
 * See backlog.fix.planner-drops-create-file-steps.
 */
/**
 * Coverage pass for the deterministic LLM-bypassing early-exit.
 *
 * Lifted verbatim out of runPlanTool so tests can EXECUTE it rather than re-implement
 * it: the previous local mirror in tests/unit/planner-early-exit.test.mjs had already
 * drifted from this loop silently, and could not observe changes to it at all.
 *
 * Identity hunks are dropped BEFORE coverage is judged. An identity hunk is an ANCHOR,
 * not a change (see validation/search-replace.mjs isIdentityHunk). Counting one as
 * coverage made the early-exit bypass the LLM and emit a no-op plan classified
 * 'executable' — the exact opposite of the anchor's stated purpose ("anchor the
 * PLANNER to a location"). Dropping them routes an anchors-only target through the
 * zero-blocks branch below, which already falls through to the LLM.
 *
 * Semantics preserved exactly, including accumulate-then-break: on the uncovered path
 * the steps accumulated so far are RETURNED, not discarded. shouldEarlyExitToSteps is
 * what actually gates the bypass.
 *
 * @param {string} planningText
 * @param {string[]} editableTargetPaths
 * @returns {{ allCovered: boolean, steps: object[] }}
 */
export function computeEarlyExitCoverage(planningText, editableTargetPaths) {
  const steps = [];
  let allCovered = true;
  for (const targetPath of editableTargetPaths) {
    const blocks = extractSearchReplaceBlocks(planningText || '', targetPath)
      .filter((b) => !isIdentityHunk(b.search, b.replace));
    if (blocks.length === 0) {
      allCovered = false;
      console.error(`[planner] early-exit: no non-identity @@SEARCH blocks for ${targetPath} — falling through to LLM`);
      break;
    }
    steps.push({
      action: 'search_replace',
      path: targetPath,
      edits: blocks.map(b => ({ search: b.search, replace: b.replace })),
      source: 'search_replace_block',
    });
  }
  return { allCovered, steps };
}

export function shouldEarlyExitToSteps(allCovered, earlyExitStepCount, uncoveredCreateCount) {
  return Boolean(allCovered) && earlyExitStepCount > 0 && uncoveredCreateCount === 0;
}

/**
 * The plan's `tddApplicable` field, from the classifier rks_refine uses
 * (backlog.fix.exec-qa-agent-unrendered-prompt-empty-artifacts). Empty when there is no story to
 * classify (a free-text task) or its note does not parse, so the QA agent is told "unknown".
 * @returns {{ tddApplicable?: string }}
 */
function planTddField(problemId, noteContent) {
  if (!problemId || !noteContent) return {};
  try {
    const { data, content: body } = matter(String(noteContent));
    return { tddApplicable: classifyStoryTdd({ storyType: data?.storyType, problemId, body: body || "" }).tddApplicable };
  } catch {
    return {};
  }
}

/**
 * backlog.fix.exec-test-requirements-coverage-gate (Solution step 2): read the story's
 * testRequirements and its story-authored requirementCoverage map from the raw note text.
 * Never throws; an unparseable note yields empty values.
 * @returns {{ testRequirements: string[]|null, requirementCoverage: object[]|null }}
 */
export function readStoryRequirementCoverage(noteContent) {
  let data = {};
  try {
    data = noteContent ? (matter(String(noteContent)).data || {}) : {};
  } catch {
    data = {};
  }
  const tr = typeof data.testRequirements === "string" ? [data.testRequirements] : data.testRequirements;
  return {
    testRequirements: Array.isArray(tr) && tr.length > 0 ? tr : null,
    requirementCoverage: Array.isArray(data.requirementCoverage) ? data.requirementCoverage : null,
  };
}

/**
 * The early-exit (block-copy) decision with the requirement-coverage rule (AC6). With empty or
 * absent testRequirements it is exactly shouldEarlyExitToSteps. With non-empty testRequirements
 * the early-exit is taken only when the STORY itself carries a complete requirementCoverage map
 * (every non-process index has an entry with non-empty testFile and path); the early plan then
 * copies that map. Otherwise planning falls through to the LLM, which is asked for the map.
 * @returns {{ earlyExit: boolean, requirementCoverage: object[]|null, refusedReason: string|null }}
 */
export function decideEarlyExit({ allCovered, earlyExitStepCount, uncoveredCreateCount, testRequirements = null, requirementCoverage = null }) {
  const base = shouldEarlyExitToSteps(allCovered, earlyExitStepCount, uncoveredCreateCount);
  const hasRequirements = Array.isArray(testRequirements) && testRequirements.length > 0;
  if (!hasRequirements) return { earlyExit: base, requirementCoverage: null, refusedReason: null };
  if (!base) return { earlyExit: false, requirementCoverage: null, refusedReason: null };
  const { complete } = isRequirementCoverageComplete(testRequirements, requirementCoverage);
  if (!complete) return { earlyExit: false, requirementCoverage: null, refusedReason: "requirement_coverage_incomplete" };
  return { earlyExit: true, requirementCoverage, refusedReason: null };
}

/**
 * The requirementCoverage the LLM plan carries: a complete story-authored map wins (it is the
 * person's or QA's claim); otherwise the map the LLM planner emitted; otherwise none.
 */
export function selectPlanRequirementCoverage({ testRequirements = null, storyRequirementCoverage = null, llmRequirementCoverage = null }) {
  if (Array.isArray(testRequirements) && testRequirements.length > 0 && Array.isArray(storyRequirementCoverage)
    && isRequirementCoverageComplete(testRequirements, storyRequirementCoverage).complete) {
    return storyRequirementCoverage;
  }
  if (Array.isArray(llmRequirementCoverage)) return llmRequirementCoverage;
  return null;
}

/**
 * Check whether a decomposed child story has complete test coverage for its scope.
 * Applies only to child stories (frontmatter has a `parent` field).
 * Non-child stories return ok: true immediately (gate is scoped to decomposed children only).
 *
 * Called after exec to detect deferred test debt before a child is shipped.
 * Reuses analyzeTestQuality from test-static-analysis.mjs — no duplicate logic.
 *
 * @param {string} projectRoot
 * @param {object} story - Parsed frontmatter of the story being checked
 * @returns {{ ok: boolean, error?: string, message?: string, deferredFiles?: string[], issues?: object[] }}
 */
export async function checkDecomposedChildTestCoverage(projectRoot, story) {
  // Only applies to child stories
  if (!story || !story.parent) {
    return { ok: true };
  }

  const testRequirements = story.testRequirements;
  const targetFiles = Array.isArray(story.targetFiles)
    ? story.targetFiles.map(f => (typeof f === 'string' ? f : f.path)).filter(Boolean)
    : [];

  // Child story must have testRequirements defined and non-empty
  if (!Array.isArray(testRequirements) || testRequirements.length === 0) {
    return {
      ok: false,
      error: 'deferred_test_coverage',
      message: `Child story '${story.id || 'unknown'}' has no testRequirements. ` +
        `Each decomposed child must carry complete test coverage for what it implements. ` +
        `Add testRequirements before shipping — do not defer to a sibling.`,
      deferredFiles: targetFiles,
    };
  }

  // Use existing test-static-analysis on any test files in targetFiles
  const testFiles = targetFiles.filter(f => /\.(test|spec)\.(mjs|js|ts)$/.test(f));
  if (testFiles.length > 0) {
    try {
      const { analyzeTestQuality } = await import('./test-static-analysis.mjs');
      const staticResult = analyzeTestQuality(projectRoot, testFiles);
      const staticVerdict = readStaticVerdict(staticResult);
      if (staticVerdict !== 'pass') {
        const staticIssues = readStaticIssues(staticResult);
        const childId = safeScalarText(story, 'id') ?? 'unknown';
        return {
          ok: false,
          error: 'deferred_test_coverage',
          message: staticVerdict === 'fail'
            ? `Child story '${childId}' has test files with insufficient assertions: ` +
              formatStaticAnalysisIssues(staticIssues) +
              '. Each decomposed child must ship with complete test coverage — no deferred test debt.'
            : `Child story '${childId}' was refused because static analysis returned no usable verdict for its test files ` +
              '(the result was missing, or its ok field could not be read or was not exactly true or false).' +
              ' Each decomposed child must ship with complete test coverage — no deferred test debt.',
          deferredFiles: testFiles,
          issues: staticIssues,
        };
      }
    } catch { /* best-effort — don't block on import failure */ }
  }

  return { ok: true };
}

/**
 * Read one field of an object as display text, or null when it is absent or not a scalar.
 * Total: never throws (a throwing getter, a Symbol or an object value all yield null), so the
 * deferred_test_coverage refusal built from it can never be lost to the caller's catch.
 */
function safeScalarText(obj, key) {
  try {
    if (obj === null || (typeof obj !== 'object' && typeof obj !== 'function')) return null;
    const value = obj[key];
    if (typeof value === 'string') return value.length > 0 ? value : null;
    if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') return String(value);
    return null;
  } catch {
    return null;
  }
}

/**
 * The analyzer result's verdict: 'pass' only when ok is exactly true, 'fail' only when ok is
 * exactly false, 'none' for anything else (missing or non-object result, non-boolean ok, a
 * throwing ok getter or Proxy trap). Reads ok once. Never throws.
 */
function readStaticVerdict(staticResult) {
  try {
    if (staticResult === null || typeof staticResult !== 'object') return 'none';
    const ok = staticResult.ok;
    if (ok === true) return 'pass';
    if (ok === false) return 'fail';
    return 'none';
  } catch {
    return 'none';
  }
}

/**
 * A plain-Array copy of the analyzer result's issues, or [] when it carries none or reading or
 * copying throws. The copy keeps an Array subclass (e.g. a Symbol.species override) away from
 * map/join. Never throws.
 */
function readStaticIssues(staticResult) {
  try {
    if (staticResult === null || typeof staticResult !== 'object') return [];
    const issues = staticResult.issues;
    return Array.isArray(issues) ? Array.from(issues) : [];
  } catch {
    return [];
  }
}

/**
 * Render one analyzeTestQuality issue from the fields the analyzer sets (type, file, line,
 * message). A missing field renders as a visible placeholder, never as undefined. Never throws.
 */
function formatStaticAnalysisIssue(issue) {
  const type = safeScalarText(issue, 'type') ?? '(no rule id)';
  const file = safeScalarText(issue, 'file') ?? '(no file)';
  const line = safeScalarText(issue, 'line') ?? '(no line)';
  const message = safeScalarText(issue, 'message') ?? '(no message)';
  return '[' + type + '] ' + file + ':' + line + ' — ' + message;
}

/** Render every issue joined by '; '. Total: any failure yields a fixed fallback text. */
function formatStaticAnalysisIssues(issues) {
  try {
    if (!Array.isArray(issues) || issues.length === 0) {
      return '(the analyzer reported a failure without issue detail)';
    }
    const rendered = issues.map(formatStaticAnalysisIssue).join('; ');
    return typeof rendered === 'string' ? rendered : '(the analyzer issues could not be rendered)';
  } catch {
    return '(the analyzer issues could not be rendered)';
  }
}

// Re-export extracted functions for backward compatibility
export {
  truncateText, extractSectionLines, detectFileMetadata,
  guessFilePath, buildContentForPath, parseListAndTables, isParserWork,
  isTestWork, isDocWork, summarizeProblemNote, readSnippet, extractSnippet,
  readSnippetForTarget, normalizeRagPath, readPackageScripts, formatScriptsForPrompt,
  getCodemapPath, getAnalysisPath, readCodemap, readAnalysis,
} from "./planner-prompts.mjs";
export { MAX_SNIPPET_LINES } from "./planner-utils.mjs";
export { classifyPlanStatus, runsRoot } from "./planner-prompts.mjs";
export { findLatestRunDir } from "../utils/git.mjs";

export {
  validateStep,
  buildNoteDrivenSteps,
  buildCodemap,
  runAnalyzeTool,
  runPlanTool,
};
