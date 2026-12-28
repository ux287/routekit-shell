/**
 * Planner LLM Module
 *
 * Handles LLM orchestration for plan generation including:
 * - Pre-LLM validation (snippet presence, prompt readiness)
 * - Reviewer mode detection and invocation
 * - LLM planner invocation with timing telemetry
 * - Result processing and prompt persistence
 */

import fs from "fs";
import path from "path";
import { runLlmPlanner } from "../llm/planner.mjs";
import { isImplementationReady, runReviewerMode } from "../llm/reviewer.mjs";
import { getTelemetryCollector } from "@routekit/telemetry";
import { truncateText } from "./planner-note-steps.mjs";
import { extractCreateFileDirectives } from "./planner-utils.mjs";
import { splitNoteFrontmatter, joinNoteFrontmatter } from "../shared/frontmatter.mjs";

// CREATE FILE complexity gate threshold
export const CREATE_FILE_MAX_AC = 4;

/**
 * The planner LLM call's observed-state fields
 * (backlog.fix.planner-llm-call-progress-and-timeout-evidence.heartbeat-and-timeout-state).
 * Defined here, not imported from ../llm/planner.mjs, because several tests mock that module with a
 * factory that would lack a new name.
 */
export const LLM_OBSERVED_STATE_FIELDS = Object.freeze([
  "childSpawned", "stdoutBytes", "stderrBytes", "msSinceLastOutput", "lastEventType", "stderrTail", "elapsedMs", "noSpawnPath",
]);

/** Exactly those observed-state fields whose value on result is not undefined ({} for a non-object). */
export function pickLlmObservedState(result) {
  if (!result || typeof result !== "object") return {};
  const out = {};
  for (const key of LLM_OBSERVED_STATE_FIELDS) {
    if (result[key] !== undefined) out[key] = result[key];
  }
  return out;
}

/**
 * Emit telemetry event (best-effort, never throws)
 */
function emitTelemetry(event, projectId, data) {
  try {
    const collector = getTelemetryCollector();
    collector.emit(event, projectId, data);
  } catch (e) {
    // Telemetry is best-effort
  }
}

/**
 * Validate prompt readiness before LLM invocation
 * @param {Object} options
 * @param {number} options.totalSnippetChars - Total characters of snippets
 * @param {boolean} options.hasSnippets - Whether any targets have snippets
 * @param {boolean} options.hasTargetFiles - Whether targetFiles are specified
 * @param {string[]} options.frontmatterTargets - Target files from frontmatter
 * @param {string} options.planningText - Full planning text
 * @param {string} options.planningSource - Planning source context
 * @param {string} options.slug - Run slug for telemetry
 * @param {string} options.projectId - Project ID for telemetry
 * @returns {Object} { enhancedRequirements, warnings }
 */
export function validatePromptReadiness({
  totalSnippetChars,
  hasSnippets,
  hasTargetFiles,
  frontmatterTargets,
  planningText,
  planningSource,
  requirementSummary,
  slug,
  projectId,
  uncoveredCreatePaths = [],
}) {
  const warnings = [];
  let enhancedRequirements = requirementSummary || planningText;

  // Emit pre-flight validation telemetry
  emitTelemetry("plan.prompt.validated", projectId, {
    promptLength: (planningText || "").length + (planningSource || "").length + totalSnippetChars,
    hasSnippetSection: hasSnippets,
    hasTargetFiles,
    targetFilesCount: frontmatterTargets?.length || 0,
    snippetSectionLength: totalSnippetChars,
    slug,
  });

  // Warn if targetFiles specified but no snippets fetched
  if (hasTargetFiles && !hasSnippets) {
    console.error(`[planner] WARNING: targetFiles specified (${frontmatterTargets?.length || 0} files) but no snippets in prompt`);

    // reason: 'rag_miss' = targets exist but RAG returned no snippets;
    // 'query_empty' = no targets to query (can't distinguish file_not_indexed from rag_miss at this layer)
    emitTelemetry("plan.prompt.snippets_missing", projectId, {
      targetFiles: frontmatterTargets,
      promptLength: (planningText || "").length,
      reason: frontmatterTargets?.length > 0 ? 'rag_miss' : 'query_empty',
      slug,
    });

    warnings.push("targetFiles specified but no snippets fetched");

    // Add enhanced directive asking LLM to generate executable actions anyway
    enhancedRequirements += `

IMPORTANT: Code snippets could not be fetched for the target files. You MUST still generate executable search_replace actions based on the file paths and story requirements. If you cannot determine the exact code patterns, make reasonable assumptions based on:
1. Common code patterns for the file type
2. Function/class names mentioned in the story
3. The structure described in acceptance criteria

Do NOT generate only note steps. Generate actual search_replace or create_file actions.`;
  }

  // op:create carve-out (backlog.fix.planner-note-step-degeneracy) — ADDITIVE, does NOT alter
  // the op:edit rag_miss directive above nor the pinned reason ternary. A create target with no
  // RAG snippet is EXPECTED to be empty (the file does not exist yet), so rag_miss must NOT
  // suppress create-step generation for it. Explicitly instruct the LLM to emit a create_file
  // step with non-empty content for each uncovered op:create path.
  if (Array.isArray(uncoveredCreatePaths) && uncoveredCreatePaths.length > 0) {
    enhancedRequirements += `

CREATE TARGETS (op:create — brand-new files, missing RAG snippet is EXPECTED and must NOT block generation): You MUST emit a "create_file" step with complete, non-empty content for EACH of these paths:
${uncoveredCreatePaths.map(p => `- ${p}`).join('\n')}`;
  }

  // Emit telemetry for prompt assembly
  emitTelemetry("plan.prompt.assembled", projectId, {
    promptLength: (planningText || "").length + (planningSource || "").length + totalSnippetChars,
    hasSnippetSection: hasSnippets,
    targetFilesCount: frontmatterTargets?.length || 0,
    slug,
  });

  return { enhancedRequirements, warnings };
}

/**
 * Check if story is implementation-ready (has SEARCH/REPLACE blocks)
 * @param {string} planningText - Full planning text
 * @returns {Object} { useReviewerMode, debugInfo }
 */
export function checkReviewerMode(planningText) {
  const _isReady = isImplementationReady(planningText);
  const debugInfo = {
    isImplementationReady: _isReady,
    planningTextLength: planningText?.length || 0,
    hasSearchBlock: /SEARCH:\s*```/i.test(planningText || "") || /^#{3,4}\s+SEARCH\s*$/m.test(planningText || ""),
    hasReplaceBlock: /```\s*\n\s*REPLACE:/i.test(planningText || "") || /^#{3,4}\s+REPLACE\s*$/m.test(planningText || ""),
  };

  console.error("[rks.plan] Reviewer mode check:", debugInfo);

  return {
    useReviewerMode: _isReady,
    debugInfo,
  };
}

/**
 * Run reviewer mode for implementation-ready stories
 * @param {Object} options
 * @param {string} options.planningText - Full planning text
 * @param {string} options.projectRoot - Project root path
 * @param {string[]} options.frontmatterTargets - Target files from frontmatter
 * @param {string} options.runFolder - Run folder path
 * @param {string} options.slug - Run slug for telemetry
 * @param {string} options.projectId - Project ID for telemetry
 * @returns {Promise<Object>} LLM result
 */
export async function invokeReviewerMode({
  planningText,
  projectRoot,
  frontmatterTargets,
  runFolder,
  slug,
  projectId,
}) {
  console.error("[rks.plan] Story is implementation-ready, using reviewer mode");

  emitTelemetry("plan.reviewer_mode.start", projectId, {
    slug,
    storyLength: planningText?.length || 0,
  });

  const llmResult = await runReviewerMode({
    storyContent: planningText,
    projectRoot,
    targetFiles: frontmatterTargets,
    runFolder,
    checkCompleteness: true,
  });

  console.error("[rks.plan] Reviewer mode completed", {
    status: llmResult?.status,
    editsExtracted: llmResult?.validation?.editsExtracted,
    validationPassed: llmResult?.validation?.passed,
  });

  emitTelemetry("plan.reviewer_mode.complete", projectId, {
    slug,
    status: llmResult?.status,
    editsExtracted: llmResult?.validation?.editsExtracted || 0,
    editsValid: llmResult?.validation?.editsValid || 0,
    elapsedMs: llmResult?.meta?.elapsedMs || 0,
  });

  return llmResult;
}

// installIsoTimestamps lives in the dependency-free shared module so bin/plan-worker.mjs can install
// it before any other statement (backlog.fix.plan-worker-timestamps-before-first-log). Re-exported
// here so existing importers keep working.
export { installIsoTimestamps } from "../shared/iso-timestamps.mjs";

/**
 * The worker-log line reporting runLlmPlanner completion: the status and, when the status is
 * error, the error text (AC8).
 */
export function formatRunLlmPlannerCompletion(llmResult) {
  const status = llmResult?.status ?? "unknown";
  let line = `[rks.plan] runLlmPlanner completed: status=${status}`;
  if (status === "error") {
    const err = llmResult?.error;
    const text = err instanceof Error
      ? err.message
      : (typeof err === "string" ? err : (err == null ? "" : JSON.stringify(err)));
    line += ` error=${text || "(no error text)"}`;
  }
  return line;
}

/**
 * Run LLM planner with timing telemetry
 * @param {Object} options
 * @param {string} options.enhancedRequirements - Enhanced requirements text
 * @param {string} options.planningText - Full planning text
 * @param {string} options.planningSource - Planning source context
 * @param {Array} options.enhancedEditableTargets - Targets with RAG snippets
 * @param {Array} options.contextualRefs - Contextual references
 * @param {string} options.plannerMode - Planner mode (full, etc.)
 * @param {string} options.runFolder - Run folder path
 * @param {string} options.slug - Run slug for telemetry
 * @param {string} options.projectId - Project ID for telemetry
 * @returns {Promise<Object>} LLM result
 */
export async function invokeLlmPlanner({
  enhancedRequirements,
  planningText,
  planningSource,
  enhancedEditableTargets,
  contextualRefs,
  plannerMode,
  runFolder,
  slug,
  projectId,
  uncoveredCreatePaths = [],
  testRequirements = null,
}) {
  console.error("[rks.plan] runLlmPlanner starting");

  // Add LLM timing telemetry
  let llmTimer = null;
  try {
    const collector = getTelemetryCollector();
    llmTimer = collector.startTimer("mcp.llm.call", projectId, {
      tool: "rks_plan",
      slug,
      mode: plannerMode,
    });
    collector.emit("mcp.llm.start", projectId, {
      tool: "rks_plan",
      slug,
      promptLength: (enhancedRequirements || "").length,
      targetCount: enhancedEditableTargets?.length || 0,
    });
  } catch (e) { /* telemetry is best-effort */ }

  const llmResult = await runLlmPlanner({
    requirements: enhancedRequirements,
    fullRequirements: planningText,
    context: planningSource,
    editableTargets: enhancedEditableTargets,
    contextualRefs,
    plannerMode,
    runFolder,
    useReplay: true,
    uncoveredCreatePaths,
    // backlog.fix.exec-test-requirements-coverage-gate: indexed into the prompt for requirementCoverage.
    // Passed only when present, so a story without testRequirements calls runLlmPlanner exactly as before.
    ...(Array.isArray(testRequirements) && testRequirements.length > 0 ? { testRequirements } : {}),
    // Thread attribution onto the hot path. runLlmPlanner forwards llmContext as the LLM
    // client `context` (planner.mjs:1407), where the token-usage emitter reads problemId
    // and projectId (clients.mjs). Without this, the token event carries no problemId —
    // it buckets to '(off-rail)' in both readers — and no projectId, so it lands outside
    // the project's telemetry dir. slug === problemId (used as such at L390).
    llmContext: { problemId: slug, projectId },
  });

  // Complete LLM timing telemetry
  try {
    if (llmTimer) {
      llmTimer.complete({
        status: llmResult?.status || "unknown",
        stepsGenerated: llmResult?.actions?.length || 0,
      });
    }
    const collector = getTelemetryCollector();
    collector.emit("mcp.llm.complete", projectId, {
      tool: "rks_plan",
      slug,
      status: llmResult?.status || "unknown",
      stepsGenerated: llmResult?.actions?.length || 0,
    });
  } catch (e) { /* telemetry is best-effort */ }

  console.error(formatRunLlmPlannerCompletion(llmResult));

  return llmResult;
}

/**
 * Detect if story has CREATE FILE directive
 * @param {string} planningText - Full planning text
 * @param {string[]} frontmatterTargets - Target files from frontmatter
 * @returns {boolean}
 */
export function detectCreateFileDirective(planningText, frontmatterTargets) {
  // Body: ONLY the directive grammar plan_ready binds (extractCreateFileDirectives — the colon
  // comment form and the line-anchored colon heading form). Headings such as `### path (create)`,
  // `(new file)` or a bare `### path` bind blocks but are never create declarations, and neither
  // is a bullet, a colon-less comment or a bare "(CREATE FILE)" mention.
  // backlog.fix.create-target-grammar-drift-refine-and-po-prompt
  if (planningText && extractCreateFileDirectives(planningText).length > 0) return true;
  // Check frontmatter targets for a create marker. `op: "create"` is the DOCUMENTED
  // convention and normalizeTargetFiles / planner-context both honour it, so recognising
  // only `create: true` here left create-file stories written the documented way
  // undetected. The `typeof t === "object"` guard must survive: frontmatterTargets is a
  // plain string array on some call paths.
  if (Array.isArray(frontmatterTargets)) {
    for (const t of frontmatterTargets) {
      if (typeof t === "object" && (t?.create === true || t?.op === "create")) return true;
    }
  }
  return false;
}

/**
 * Count acceptance criteria in story
 * @param {string} planningText - Full planning text
 * @returns {number}
 */
export function countAcceptanceCriteria(planningText) {
  if (!planningText) return 0;
  const matches = planningText.match(/- \[[ x]\]/g);
  return matches ? matches.length : 0;
}

/**
 * Save prompt to run folder for debugging
 * @param {Object} llmResult - LLM result with prompt
 * @param {string} runFolder - Run folder path
 * @param {string} slug - Run slug for telemetry
 * @param {string} projectId - Project ID for telemetry
 */
export function savePromptToRunFolder(llmResult, runFolder, slug, projectId) {
  if (!llmResult?.prompt || !runFolder) return;

  try {
    const promptPath = path.join(runFolder, "prompt.txt");
    fs.writeFileSync(promptPath, llmResult.prompt);

    emitTelemetry("plan.prompt.saved", projectId, {
      path: promptPath,
      size: llmResult.prompt.length,
      slug,
    });

    console.error(`[planner] Saved prompt to ${promptPath} (${llmResult.prompt.length} chars)`);
  } catch (e) {
    console.error(`[planner] Failed to save prompt: ${e?.message}`);
  }
}

/**
 * Process LLM result into actions array
 * @param {Object} llmResult - Raw LLM result
 * @returns {Object} { actions, status, debug }
 */
export function processLlmResult(llmResult) {
  if (!llmResult) {
    return { actions: null, status: "error", debug: null };
  }

  const status = llmResult.status || "note_only";
  const debug = {
    promptPreview: llmResult.prompt ? truncateText(llmResult.prompt, 320) : null,
    rawPreview: llmResult.raw ? truncateText(llmResult.raw, 320) : null,
    error: llmResult.error || null,
    // backlog.fix.planner-llm-timeout-terminal-and-diagnosable: the planner's reason (for example
    // "llm_timeout") and its sizing cross into the server. Added only when present, so every
    // existing debug shape is unchanged.
    ...(llmResult.reason ? { reason: llmResult.reason } : {}),
    ...(Number.isFinite(llmResult.timeoutMs) ? { timeoutMs: llmResult.timeoutMs } : {}),
    ...(Number.isFinite(llmResult.promptLength) ? { promptLength: llmResult.promptLength } : {}),
    // The child's observed state, only the fields present (a parse failure carries none).
    ...pickLlmObservedState(llmResult),
  };

  let actions = null;
  if (llmResult.actions && Array.isArray(llmResult.actions) && llmResult.actions.length) {
    actions = llmResult.actions.map((action, idx) => {
      const content = Array.isArray(action.content) ? action.content.join("\n") : action.content;
      return {
        title: action.title || truncateText(content || action.command || action.path || `LLM action ${idx + 1}`, 120),
        description: action.description || action.title || "",
        order: idx + 1,
        ...action,
        ...(content !== undefined ? { content } : {}),
      };
    });
  }

  // backlog.fix.exec-test-requirements-coverage-gate: the plan's requirement map rides through
  // unchanged (present only when the planner emitted one, so the result shape is otherwise as before).
  return {
    actions,
    status,
    debug,
    ...(Array.isArray(llmResult.requirementCoverage) ? { requirementCoverage: llmResult.requirementCoverage } : {}),
  };
}

/**
 * Path match used for target coverage — the same rule as evaluatePlanGuard (planner.mjs):
 * equal, or either path endsWith the other.
 */
function targetPathsMatch(a, b) {
  if (!a || !b) return false;
  return a === b || a.endsWith(b) || b.endsWith(a);
}

/**
 * Heading token of a `### <token>` heading line, or null when the line is not such a heading.
 * Accepts an optional "Target:" prefix, backticks/quotes, a trailing colon and trailing text.
 * The token is NOT classified by shape: whether it names a target section is decided by
 * membership in the story's known target paths (isKnownPath), so an extensionless target
 * (Makefile) can be dropped and a dotted non-target heading (v1.2) is never dropped
 * (backlog.fix.reviewer-supplement-heading-classification-by-known-targets).
 */
function headingSectionPath(line) {
  const m = /^###\s+(?:Target:\s*)?(\S+)/.exec(line);
  if (!m) return null;
  const token = m[1].replace(/^[`"']+|[`"':]+$/g, "");
  return token || null;
}

const keepsPath = (keepPaths, p) => keepPaths.some((k) => targetPathsMatch(k, p));

/**
 * Whether a heading token names a known target path, matched on a path-segment boundary so a
 * short heading cannot match by accident ("pha.mjs" does not name "src/alpha.mjs").
 */
const isKnownPath = (knownPaths, token) => knownPaths.some(
  (k) => token === k || k.endsWith("/" + token) || token.endsWith("/" + k),
);

/**
 * Drop `targetFiles` entries whose path is not kept from a leading YAML frontmatter block.
 * Every other frontmatter line is kept verbatim.
 */
function scopeFrontmatterTargets(text, keepPaths) {
  return filterFrontmatterTargets(text, (p) => keepsPath(keepPaths, p));
}

/**
 * Paths of the `targetFiles` entries of a leading YAML frontmatter block (read with the same
 * path rule scopeFrontmatterTargets applies), or [] when there is no frontmatter.
 */
function frontmatterTargetPaths(text) {
  const paths = [];
  if (typeof text !== "string" || text === "") return paths;
  filterFrontmatterTargets(text, (p) => { paths.push(p); return true; });
  return paths;
}

/**
 * Keep the `targetFiles` entries of a leading YAML frontmatter block for which keepItem(path)
 * is true; entries with no readable path are kept. Every other frontmatter line is kept verbatim.
 */
function filterFrontmatterTargets(text, keepItem) {
  const { frontmatter, body } = splitNoteFrontmatter(text);
  if (frontmatter === null) return text;
  const lines = frontmatter.split("\n");
  const out = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    const key = /^(\s*)targetFiles:\s*$/.exec(line);
    out.push(line);
    i++;
    if (!key) continue;
    const baseIndent = key[1].length;
    let item = null;
    const flush = () => {
      if (!item) return;
      const pathLine = item.find((l) => /\bpath:\s*/.test(l));
      const scalar = /^\s*-\s+["']?([^"'\s]+)["']?\s*$/.exec(item[0]);
      const p = pathLine
        ? (/\bpath:\s*["']?([^"'\s,]+)["']?/.exec(pathLine) || [])[1]
        : scalar ? scalar[1] : null;
      if (!p || keepItem(p)) out.push(...item);
      item = null;
    };
    while (i < lines.length) {
      const l = lines[i];
      const indent = l.length - l.trimStart().length;
      const isItemStart = /^\s*-\s/.test(l) || /^\s*-$/.test(l);
      if (l.trim() !== "" && (indent < baseIndent || (indent === baseIndent && !isItemStart))) break;
      if (isItemStart && (!item || indent <= (item[0].length - item[0].trimStart().length))) {
        flush();
        item = [l];
      } else if (item) {
        item.push(l);
      } else {
        out.push(l);
      }
      i++;
    }
    flush();
  }
  if (out.length === lines.length) return text;
  return joinNoteFrontmatter(out.join("\n"), body);
}

/**
 * Remove every `### <path>` section (heading through the next `##`/`###` heading outside a
 * code fence) whose heading names a known target path (knownPaths) that matches no keepPaths
 * entry, and drop frontmatter targetFiles entries for removed paths. A heading that names no
 * known target is kept with its body, so with no known paths no section is dropped.
 * Story-level text outside those sections is kept verbatim.
 */
function scopeRequirementsText(text, keepPaths, knownPaths = []) {
  if (typeof text !== "string" || text === "") return text;
  const lines = scopeFrontmatterTargets(text, keepPaths).split("\n");
  const out = [];
  let dropping = false;
  let inFence = false;
  for (const line of lines) {
    if (!inFence && /^#{2,3}\s/.test(line)) {
      const p = headingSectionPath(line);
      dropping = p !== null && isKnownPath(knownPaths, p) && !keepsPath(keepPaths, p);
    }
    if (/^\s*(```|~~~)/.test(line)) inFence = !inFence;
    if (!dropping) out.push(line);
  }
  return out.join("\n");
}

/**
 * Scope a CREATE TARGETS directive (appended by validatePromptReadiness) to the kept paths;
 * the directive is removed when none of its paths is kept.
 */
function scopeDirectiveSuffix(suffix, keepPaths) {
  const marker = "\n\nCREATE TARGETS (op:create";
  const at = suffix.indexOf(marker);
  if (at === -1) return suffix;
  const head = suffix.slice(0, at);
  const blockLines = suffix.slice(at).split("\n");
  const kept = [];
  let listed = 0;
  for (const l of blockLines) {
    const m = /^- (\S+)$/.exec(l);
    if (m) {
      if (keepsPath(keepPaths, m[1])) { kept.push(l); listed++; }
    } else {
      kept.push(l);
    }
  }
  return listed > 0 ? head + kept.join("\n") : head;
}

/**
 * Scope a reviewer-mode supplement's inputs to keepPaths
 * (backlog.fix.reviewer-supplement-prompt-scoped-to-uncovered-targets).
 *
 * - planningText: `### <path>` sections naming a known target path that is not in keepPaths
 *   are removed, and so are their frontmatter targetFiles entries; the rest of the story text
 *   (including headings that name no known target) is kept verbatim. The known target paths are
 *   the paths of enhancedEditableTargets, contextualRefs and planningText's frontmatter
 *   targetFiles.
 * - enhancedRequirements: when it extends planningText (the usual case), the planningText
 *   prefix is scoped the same way and any appended directive is kept, with a CREATE TARGETS
 *   list narrowed to keepPaths; otherwise (a requirementSummary) it is scoped as text.
 * - contextualRefs / enhancedEditableTargets: only entries whose path matches a keepPaths
 *   entry under targetPathsMatch are kept.
 *
 * Pure: the inputs are not mutated.
 */
export function scopeSupplementInputs({
  enhancedRequirements,
  planningText,
  contextualRefs,
  enhancedEditableTargets,
  keepPaths,
}) {
  const keep = (Array.isArray(keepPaths) ? keepPaths : []).filter(Boolean);
  const entryPaths = (list) => (Array.isArray(list) ? list : [])
    .map((e) => e && e.path)
    .filter((p) => typeof p === "string" && p !== "");
  const knownPaths = [...new Set([
    ...entryPaths(enhancedEditableTargets),
    ...entryPaths(contextualRefs),
    ...frontmatterTargetPaths(planningText),
  ])];
  const scopedPlanningText = scopeRequirementsText(planningText, keep, knownPaths);
  let scopedRequirements;
  if (typeof enhancedRequirements !== "string") {
    scopedRequirements = enhancedRequirements;
  } else if (typeof planningText === "string" && planningText !== "" && enhancedRequirements.startsWith(planningText)) {
    scopedRequirements = scopedPlanningText
      + scopeDirectiveSuffix(enhancedRequirements.slice(planningText.length), keep);
  } else {
    scopedRequirements = scopeRequirementsText(enhancedRequirements, keep, knownPaths);
  }
  const byPath = (list) => (Array.isArray(list)
    ? list.filter((e) => e && e.path && keepsPath(keep, e.path))
    : list);
  return {
    enhancedRequirements: scopedRequirements,
    planningText: scopedPlanningText,
    contextualRefs: byPath(contextualRefs),
    enhancedEditableTargets: byPath(enhancedEditableTargets),
  };
}

/**
 * Edit-target supplement for reviewer mode.
 *
 * Computes the uncovered edit targets — entries of enhancedEditableTargets with a truthy
 * liveContent whose path matches no executable (non-note) reviewer action — and, when there
 * are any, runs invokeLlmPlanner ONCE scoped to them. Only supplemental actions whose path is
 * one of those uncovered edit paths are kept (appended after the reviewer actions); every
 * other supplemental action is discarded.
 *
 * When the supplement runs, the returned status/error describe the supplement, never the
 * reviewer's no_explicit_edits text:
 *   - every uncovered target has a kept action → supplement status / supplement error (or null)
 *   - resolves null/undefined → status "error", "edit-target supplement returned no result"
 *   - some uncovered target has no kept action → supplement status unless absent or
 *     "executable" (then "note_only"); supplement error, else
 *     "edit-target supplement returned no actions for: <paths>"
 *   - rejects → reviewer actions unchanged, status "error",
 *     "edit-target supplement failed: <message>" (never throws)
 *
 * When no target is uncovered, no call is made and llmResult is returned unchanged.
 *
 * testRequirements (backlog.fix.reviewer-mode-plan-drops-requirement-coverage) is forwarded to
 * invokeLlmPlanner, which passes it on only when non-empty. When the supplement returns a
 * requirementCoverage array it is appended after any array already on llmResult (the create-file
 * supplement's map); otherwise llmResult's requirementCoverage, if any, rides through unchanged.
 *
 * @returns {Promise<Object>} the (possibly merged) llmResult
 */
export async function supplementUncoveredEditTargets({
  llmResult,
  enhancedRequirements,
  planningText,
  planningSource,
  enhancedEditableTargets,
  contextualRefs,
  plannerMode,
  slug,
  projectId,
  testRequirements = null,
}) {
  const reviewerActions = Array.isArray(llmResult?.actions) ? llmResult.actions : [];
  const coveredPaths = reviewerActions
    .filter((a) => a && a.action !== "note" && a.path)
    .map((a) => a.path);
  const uncoveredEditTargets = (enhancedEditableTargets || []).filter(
    (t) => t && t.liveContent && t.path && !coveredPaths.some((p) => targetPathsMatch(p, t.path)),
  );
  if (uncoveredEditTargets.length === 0) return llmResult;

  const uncoveredEditPaths = uncoveredEditTargets.map((t) => t.path);
  console.error(`[rks.plan] Reviewer mode: supplementing with LLM for ${uncoveredEditPaths.length} uncovered edit target(s):`, uncoveredEditPaths);

  // backlog.fix.reviewer-supplement-prompt-scoped-to-uncovered-targets: send only the
  // uncovered targets' sections, frontmatter entries and refs, not the whole story.
  const scoped = scopeSupplementInputs({
    enhancedRequirements,
    planningText,
    contextualRefs,
    enhancedEditableTargets: uncoveredEditTargets,
    keepPaths: uncoveredEditPaths,
  });

  let editResult;
  try {
    editResult = await invokeLlmPlanner({
      enhancedRequirements: scoped.enhancedRequirements,
      planningText: scoped.planningText,
      planningSource,
      enhancedEditableTargets: uncoveredEditTargets,
      contextualRefs: scoped.contextualRefs,
      plannerMode,
      runFolder: null, // don't overwrite reviewer replay
      slug,
      projectId,
      uncoveredCreatePaths: [],
      testRequirements,
    });
  } catch (e) {
    const message = e?.message ?? String(e);
    console.error("[rks.plan] Edit-target supplement failed:", message);
    return {
      ...llmResult,
      actions: reviewerActions,
      status: "error",
      error: `edit-target supplement failed: ${message}`,
    };
  }

  if (editResult === null || editResult === undefined) {
    return {
      ...llmResult,
      actions: reviewerActions,
      status: "error",
      error: "edit-target supplement returned no result",
    };
  }

  const keptActions = (Array.isArray(editResult.actions) ? editResult.actions : [])
    .filter((a) => a && a.path && uncoveredEditPaths.includes(a.path));
  const missingPaths = uncoveredEditPaths.filter(
    (p) => !keptActions.some((a) => a.path === p),
  );

  if (keptActions.length > 0) {
    console.error(`[rks.plan] Edit-target supplement: merging ${keptActions.length} step(s)`);
  }

  const supplementError = editResult.error || null;
  let status;
  let error;
  if (missingPaths.length === 0) {
    status = editResult.status;
    error = supplementError;
  } else {
    status = editResult.status && editResult.status !== "executable" ? editResult.status : "note_only";
    error = supplementError || `edit-target supplement returned no actions for: ${missingPaths.join(", ")}`;
  }

  // Carry the supplement's requirement map, after any map already on llmResult (create-file supplement).
  // Absent when neither emitted one, so the result shape is unchanged.
  const priorCoverage = Array.isArray(llmResult?.requirementCoverage) ? llmResult.requirementCoverage : null;
  const editCoverage = Array.isArray(editResult.requirementCoverage) ? editResult.requirementCoverage : null;
  const mergedCoverage = priorCoverage || editCoverage
    ? [...(priorCoverage || []), ...(editCoverage || [])]
    : null;

  // A timed-out supplement carries its reason and sizing so the server can treat it as terminal.
  const timeoutFields = editResult.reason === "llm_timeout"
    ? {
        reason: editResult.reason,
        ...(Number.isFinite(editResult.timeoutMs) ? { timeoutMs: editResult.timeoutMs } : {}),
        ...(Number.isFinite(editResult.promptLength) ? { promptLength: editResult.promptLength } : {}),
        ...pickLlmObservedState(editResult),
      }
    : {};

  return {
    ...llmResult,
    actions: [...reviewerActions, ...keptActions],
    status,
    error,
    ...timeoutFields,
    ...(mergedCoverage ? { requirementCoverage: mergedCoverage } : {}),
  };
}

/**
 * Orchestrate full LLM planning flow
 * @param {Object} options - All options needed for planning
 * @returns {Promise<Object>} { llmActions, llmStatus, llmDebug, refinementRequired? }
 */
export async function orchestrateLlmPlanning({
  planningText,
  planningSource,
  requirementSummary,
  enhancedEditableTargets,
  contextualRefs,
  frontmatterTargets,
  plannerMode,
  runFolder,
  projectRoot,
  slug,
  projectId,
  uncoveredCreatePaths = [],
  testRequirements = null,
}) {
  // plan.* lifecycle telemetry (plan.start / plan.complete / plan.failed) is owned by the OUTER
  // orchestrator (runPlanTool in planner.mjs) so every plan path — including the LLM-bypassing
  // early-exit and the pre-flight/readiness failures — emits exactly one start + one terminal.
  // Emitting here too would double-count every run in the operations rollup once the detached
  // plan worker actually persists telemetry. See backlog.feat.plan-exec-telemetry-lifecycle-events.

  // CREATE FILE complexity advisory (N2 Option 1) — a high acceptance-criteria count
  // on a create-file story is NO LONGER a hard block. create+update-same-file is now
  // supported (backlog.feat.search-replace-same-plan-created-path-exemption), so a
  // create story may legitimately create AND edit its file; and the decompose decision
  // is owned by the grounded PO concern-separation review (how many INDEPENDENT
  // concerns, not a raw AC count). We emit the gate event as a NON-BLOCKING advisory
  // for observability, but never force refinement on the count.
  const hasCreateFile = detectCreateFileDirective(planningText, frontmatterTargets);
  const acCount = countAcceptanceCriteria(planningText);

  if (hasCreateFile) {
    emitTelemetry("planner.create_file_gate", projectId, {
      problemId: slug,
      hasCreateFile: true,
      acCount,
      threshold: CREATE_FILE_MAX_AC,
      overThreshold: acCount > CREATE_FILE_MAX_AC,
      // advisory only — planning is NOT blocked on the AC count (N2 Option 1)
      gateTriggered: false,
    });
  }

  // Calculate snippet stats
  const hasSnippets = enhancedEditableTargets?.some(t => t.ragSnippets?.length > 0);
  const totalSnippetChars = enhancedEditableTargets?.reduce((sum, t) =>
    sum + (t.ragSnippets || []).reduce((s, snip) => s + (snip?.length || 0), 0), 0) || 0;
  const hasTargetFiles = frontmatterTargets?.length > 0;

  // Validate prompt readiness
  const { enhancedRequirements } = validatePromptReadiness({
    totalSnippetChars,
    hasSnippets,
    hasTargetFiles,
    frontmatterTargets,
    planningText,
    planningSource,
    requirementSummary,
    slug,
    projectId,
    uncoveredCreatePaths,
  });

  // Check if story is implementation-ready
  const { useReviewerMode } = checkReviewerMode(planningText);

  let llmResult = null;

  if (useReviewerMode) {
    llmResult = await invokeReviewerMode({
      planningText,
      projectRoot,
      frontmatterTargets,
      runFolder,
      slug,
      projectId,
    });

    // Check if refinement is required due to stale patterns
    if (llmResult.refinementRequired) {
      return {
        llmActions: null,
        llmStatus: "refinement_required",
        llmDebug: null,
        refinementRequired: true,
        reason: "stale_edits",
        error: llmResult.error,
        staleEdits: llmResult.staleEdits,
      };
    }

    // Reviewer mode DOES synthesize create_file steps, from create blocks it extracted
    // (reviewer.mjs editsToSteps turns an action:create edit into a create_file step).
    // The supplement pass below covers only the paths left UNCOVERED by those steps.
    // If there are uncovered op:create paths that are genuinely NEW (no liveContent),
    // call the LLM now to get those steps. Paths with liveContent are existing files —
    // never supplement for them, as that would prompt the LLM to generate create_file
    // for a file that already exists on disk.
    const existingLivePaths = new Set(
      (enhancedEditableTargets || []).filter(t => t.liveContent).map(t => t.path).filter(Boolean)
    );
    const filteredSupplementPaths = uncoveredCreatePaths.filter(p => !existingLivePaths.has(p));
    let createSupplementTimedOut = false;
    if (filteredSupplementPaths.length > 0) {
      console.error(`[rks.plan] Reviewer mode: supplementing with LLM for ${filteredSupplementPaths.length} uncovered create path(s):`, filteredSupplementPaths);
      // backlog.fix.reviewer-supplement-prompt-scoped-to-uncovered-targets: scope the
      // create supplement to the uncovered create paths.
      const scopedCreate = scopeSupplementInputs({
        enhancedRequirements,
        planningText,
        contextualRefs,
        enhancedEditableTargets,
        keepPaths: filteredSupplementPaths,
      });
      try {
        const createResult = await invokeLlmPlanner({
          enhancedRequirements: scopedCreate.enhancedRequirements,
          planningText: scopedCreate.planningText,
          planningSource,
          enhancedEditableTargets: scopedCreate.enhancedEditableTargets,
          contextualRefs: scopedCreate.contextualRefs,
          plannerMode,
          runFolder: null, // don't overwrite reviewer replay
          slug,
          projectId,
          uncoveredCreatePaths: filteredSupplementPaths,
          testRequirements,
        });
        if (createResult?.reason === "llm_timeout") {
          // A timed-out create supplement is terminal: stamp it onto the result and skip the
          // edit-target supplement (a second full-size call doomed to the same limit).
          createSupplementTimedOut = true;
          llmResult = {
            ...llmResult,
            status: "error",
            error: createResult.error || null,
            reason: createResult.reason,
            ...(Number.isFinite(createResult.timeoutMs) ? { timeoutMs: createResult.timeoutMs } : {}),
            ...(Number.isFinite(createResult.promptLength) ? { promptLength: createResult.promptLength } : {}),
            ...pickLlmObservedState(createResult),
          };
        }
        // A timed-out supplement contributes nothing: skip its merges explicitly rather than
        // relying on the timeout outcome happening to carry empty actions.
        const createActions = createSupplementTimedOut
          ? []
          : (createResult?.actions || []).filter(a => a.action === 'create_file');
        if (createActions.length > 0) {
          console.error(`[rks.plan] Reviewer mode supplement: merging ${createActions.length} create_file step(s)`);
          llmResult = {
            ...llmResult,
            actions: [...(llmResult.actions || []), ...createActions],
          };
        }
        // backlog.fix.reviewer-mode-plan-drops-requirement-coverage: the map names tests, not steps,
        // so it is kept whenever it is an array, even when no create_file action was kept.
        if (!createSupplementTimedOut && Array.isArray(createResult?.requirementCoverage)) {
          llmResult = { ...llmResult, requirementCoverage: createResult.requirementCoverage };
        }
      } catch (e) {
        console.error('[rks.plan] Reviewer mode supplement failed — proceeding with reviewer edits only:', e?.message);
      }
    }

    // Edit-target supplement (backlog.fix.reviewer-anchor-only-targets-get-no-llm-pass).
    // Reviewer mode skips identity anchors (SEARCH === REPLACE), so an existing op:edit
    // target whose only blocks are location anchors gets no executable reviewer step and,
    // before this pass, never reached an LLM. Give exactly those targets one scoped LLM pass.
    if (!createSupplementTimedOut) llmResult = await supplementUncoveredEditTargets({
      llmResult,
      enhancedRequirements,
      planningText,
      planningSource,
      enhancedEditableTargets,
      contextualRefs,
      plannerMode,
      slug,
      projectId,
      testRequirements,
    });
  } else {
    llmResult = await invokeLlmPlanner({
      enhancedRequirements,
      planningText,
      planningSource,
      enhancedEditableTargets,
      contextualRefs,
      plannerMode,
      runFolder,
      slug,
      projectId,
      uncoveredCreatePaths,
      testRequirements,
    });
  }

  // Save prompt to run folder
  savePromptToRunFolder(llmResult, runFolder, slug, projectId);

  // Process result
  const { actions, status, debug, requirementCoverage } = processLlmResult(llmResult);

  return {
    llmActions: actions,
    llmStatus: status,
    llmDebug: debug,
    ...(Array.isArray(requirementCoverage) ? { requirementCoverage } : {}),
  };
}

export default {
  validatePromptReadiness,
  checkReviewerMode,
  invokeReviewerMode,
  invokeLlmPlanner,
  scopeSupplementInputs,
  savePromptToRunFolder,
  processLlmResult,
  orchestrateLlmPlanning,
};
